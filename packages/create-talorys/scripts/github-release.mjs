import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const repo = "rociiu/talorys";
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const run = (command, args, input) => execFileSync(command, args, { encoding: "utf8", input }).trim();

async function npmLatest(version) {
  // The registry may still be serving the previous version immediately after publish.
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt) await delay(5000);
    const response = await fetch("https://registry.npmjs.org/create-talorys/latest", {
      cache: "no-store",
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(`npm registry returned HTTP ${response.status}`);
    const pkg = await response.json();
    if (pkg.version === version && pkg.gitHead) return pkg;
  }
  throw new Error(`Could not verify create-talorys@${version} as latest on npm`);
}

export async function release(version, changelog, { latest = npmLatest, exec = run } = {}) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return "Skipping prerelease";
  const tag = `create-talorys@${version}`;
  const section = changelog.split(/^## /m).find((entry) => entry.split(/\s/)[0] === version);
  const notes = section?.split("\n").slice(1).join("\n").trim();
  if (!notes) throw new Error(`Missing release notes for ${version}`);

  const head = exec("git", ["rev-parse", "HEAD"]);
  const pkg = await latest(version);
  if (pkg.name !== "create-talorys" || pkg.version !== version || pkg.gitHead !== head) {
    throw new Error("Published package does not match this checkout");
  }

  const refs = exec("git", ["ls-remote", `https://github.com/${repo}.git`, `refs/tags/${tag}`, `refs/tags/${tag}^{}`]);
  if (refs) {
    const target = refs.split("\n").at(-1).split("\t")[0];
    if (target !== head) throw new Error(`${tag} already points to a different commit`);
    const tags = exec("gh", ["release", "list", "--repo", repo, "--limit", "100", "--json", "tagName"]);
    if (JSON.parse(tags).some((item) => item.tagName === tag)) return `${tag} already released`;
  }
  return exec("gh", [
    "release", "create", tag, "--repo", repo, "--target", head, "--title", version,
    "--notes-file", "-", "--latest",
  ], notes);
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { version } = JSON.parse(read("../package.json"));
  if (process.env.npm_config_dry_run === "true" || (process.env.npm_config_tag || "latest") !== "latest") {
    console.log("Skipping GitHub release for dry run or non-latest tag");
  } else {
    try {
      console.log(await release(version, read("../../../CHANGELOG.md")));
    } catch (error) {
      console.error(error.message);
      console.error("Check npm before retrying. To retry only GitHub, run npm run postpublish -w create-talorys");
      process.exitCode = 1;
    }
  }
}

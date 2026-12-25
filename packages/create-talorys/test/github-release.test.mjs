import { expect, test, vi } from "vitest";
import { release } from "../scripts/github-release.mjs";

const notes = "# Changelog\n## Unreleased\nFuture\n## 0.6.0 — 2026-12-25\n\n### Added\n\nFiles\n\n## 0.5.0\nPrevious";
const latest = async () => ({ name: "create-talorys", version: "0.6.0", gitHead: "abc" });

test("targets the published commit and extracts only this version's notes", async () => {
  const exec = vi.fn().mockReturnValueOnce("abc").mockReturnValueOnce("");
  await release("0.6.0", notes, { exec, latest });
  expect(exec).toHaveBeenLastCalledWith("gh", [
    "release", "create", "create-talorys@0.6.0", "--repo", "rociiu/talorys", "--target", "abc",
    "--title", "0.6.0", "--notes-file", "-", "--latest",
  ], "### Added\n\nFiles");
});

test("does not replace an existing release or move a conflicting tag", async () => {
  const exec = vi.fn().mockReturnValueOnce("abc").mockReturnValueOnce("abc\trefs/tags/create-talorys@0.6.0")
    .mockReturnValueOnce('[{"tagName":"create-talorys@0.6.0"}]');
  expect(await release("0.6.0", notes, { exec, latest })).toMatch(/already released/);
  expect(exec).toHaveBeenCalledTimes(3);
  exec.mockReturnValueOnce("abc").mockReturnValueOnce("other\trefs/tags/create-talorys@0.6.0");
  await expect(release("0.6.0", notes, { exec, latest })).rejects.toThrow(/different commit/);
});

test("skips prereleases and rejects missing notes or a different npm commit", async () => {
  const exec = vi.fn().mockReturnValue("other");
  expect(await release("0.6.0-beta.1", notes, { exec, latest })).toMatch(/Skipping/);
  await expect(release("0.6.0", "", { exec, latest })).rejects.toThrow(/Missing release notes/);
  await expect(release("0.6.0", notes, { exec, latest })).rejects.toThrow(/does not match/);
  expect(exec).toHaveBeenCalledTimes(1);
});

import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { exclusive } from "../src/lock";

it.each(["", "install", "missing/nested/install"])("locks equivalent absolute, relative and symlink paths for %s", async (suffix) => {
  const root = mkdtempSync(join(tmpdir(), "talorys-lock-"));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  const physical = join(root, "real");
  mkdirSync(physical);
  symlinkSync(physical, join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
  const dir = join(physical, suffix);
  const alias = join(root, "alias", suffix);
  await exclusive(alias + "/", async () => {
    for (const path of [dir, alias, relative(process.cwd(), dir)]) {
      await expect(exclusive(path, async () => null)).rejects.toThrow(/still be running/);
    }
  });
  await expect(exclusive(dir, async () => "released")).resolves.toBe("released");
});

it("preserves a replacement lock and the original failure", async ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), "talorys-lock-"));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  const dir = join(root, "app");
  const lock = dir + ".talorys.lock";
  await expect(exclusive(dir, async () => {
    renameSync(lock, lock + ".old");
    mkdirSync(lock);
    writeFileSync(join(lock, "other"), "busy");
    throw new Error("deployment failed");
  })).rejects.toThrow("deployment failed");
  expect(existsSync(join(lock, "other"))).toBe(true);
});

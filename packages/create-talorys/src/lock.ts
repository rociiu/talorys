import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { CliError } from "./errors";

function physicalTarget(target: string) {
  const missing: string[] = [];
  let current = resolve(target);
  for (;;) {
    try {
      return join(realpathSync.native(current), ...missing);
    } catch (error) {
      const parent = dirname(current);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === current) throw error;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

// Atomic mkdir also excludes legacy lock files. Never remove a replacement
// owner's marker or recursively delete a lock directory.
export async function exclusive<T>(target: string, run: () => Promise<T>): Promise<T> {
  const dir = physicalTarget(target);
  mkdirSync(dirname(dir), { recursive: true });
  const lock = dir + ".talorys.lock";
  const marker = join(lock, randomUUID());
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new CliError("Another Talorys operation may still be running.", `Wait for it to finish. After a crash, confirm no installer or Wrangler process is running before removing ${lock}.`);
  }
  function release() {
    unlinkSync(marker);
    rmdirSync(lock);
  }
  let result: T;
  try {
    writeFileSync(marker, String(process.pid), { flag: "wx", mode: 0o600 });
    result = await run();
  } catch (error) {
    try {
      release();
    } catch {
      // Never obscure a deployment error or remove a different owner's lock.
    }
    throw error;
  }
  try {
    release();
  } catch {
    throw new CliError("Operation completed but the installation lock changed or could not be released.", `Check for active processes before inspecting ${lock}.`);
  }
  return result;
}

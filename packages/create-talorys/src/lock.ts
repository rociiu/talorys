import { existsSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { CliError } from "./errors";

// A sibling lock also covers the period before the first manifest exists.
// Never steal a lock on a timeout: a deploy can outlive its parent process.
export async function exclusive<T>(target: string, run: () => Promise<T>): Promise<T> {
  const dir = existsSync(target) ? realpathSync(target) : resolve(target);
  mkdirSync(dirname(dir), { recursive: true });
  const lock = `${dir}.talorys.lock`;
  try {
    writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new CliError("Another Talorys operation may still be running.", `Wait for it to finish. After a crash, confirm no installer or Wrangler process is running before removing ${lock}.`);
  }
  try {
    return await run();
  } finally {
    unlinkSync(lock);
  }
}

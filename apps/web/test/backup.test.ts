import { expect, it } from "vitest";
import { readBackupFiles } from "../src/lib/backup";

function splitBytes(text: string) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of new TextEncoder().encode(text)) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
}

it("assembles UTF-8 split anywhere and requires a final success marker", async () => {
  const file = JSON.stringify({ data: { notes: ["旅行 🍎\n"] } });
  const files = await readBackupFiles(splitBytes(`${file}\n${file}\ntrue\n`));
  expect(await Promise.all(files!.map((blob) => blob.text()))).toEqual([file, file]);
  await expect(readBackupFiles(splitBytes(`${file}\n`))).rejects.toThrow();
  await expect(readBackupFiles(splitBytes(`${file}\nnull\n`))).resolves.toBeNull();
});

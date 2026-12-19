import { BACKUP_MAX_BYTES } from "@talorys/shared";

/** Keep only the current file's chunks in JS. The browser manages completed
 * blobs. Never expose an interrupted stream as a complete set of downloads. */
export async function readBackupFiles(stream: ReadableStream<Uint8Array>): Promise<Blob[] | null> {
  const reader = stream.getReader();
  const files: Blob[] = [];
  let chunks: BlobPart[] = [];
  let bytes = 0;
  let finished = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      let start = 0;
      while (start < value.length) {
        if (finished) throw new TypeError("Unexpected data after backup");
        const newline = value.indexOf(10, start);
        const chunk = value.slice(start, newline < 0 ? value.length : newline);
        bytes += chunk.length;
        if (bytes > BACKUP_MAX_BYTES) throw new TypeError("Invalid backup size");
        chunks.push(chunk);
        if (newline < 0) break;
        const file = new Blob(chunks, { type: "application/json" });
        if (bytes === 4) {
          const marker = await file.text();
          if (marker === "null") return null;
          if (marker !== "true" || !files.length) throw new TypeError("Invalid backup marker");
          finished = true;
        } else {
          if (bytes < 5) throw new TypeError("Invalid backup file");
          files.push(file);
        }
        chunks = [];
        bytes = 0;
        start = newline + 1;
      }
    }
    if (!finished) throw new TypeError("Incomplete backup");
    return files;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

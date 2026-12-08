import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Replace a regular text file via a flushed temporary file in the same directory. */
export function writeAtomicTextSync(file: string, text: string): void {
  const dir = path.dirname(file);
  let mode: number | undefined;
  try {
    const existing = fs.lstatSync(file);
    if (!existing.isFile()) throw new Error(`Cannot atomically replace a non-regular file: ${file}`);
    mode = existing.mode & 0o7777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.atomic-${randomUUID()}.tmp`);
  const fd = fs.openSync(temp, "wx", mode === undefined ? 0o666 : 0o600);
  try {
    try {
      fs.writeFileSync(fd, text, "utf8");
      if (mode !== undefined) fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch { /* Preserve the original failure. */ }
    throw error;
  }
}

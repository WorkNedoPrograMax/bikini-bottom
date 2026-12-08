// Diagnostic output is disposable. The per-town event log is stored separately
// and never passes through this writer.
import { promises as fs } from "node:fs";
import path from "node:path";

const MAX_BYTES = 16 * 1024 * 1024;
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const ARCHIVES = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

export class RotatingDiagnostics {
  readonly file: string;
  private size: number | null = null;
  private checkedAt: number | null = null;
  private tail = Promise.resolve();

  constructor(dir: string, private readonly maxBytes = MAX_BYTES, private readonly keepMs = KEEP_MS) {
    this.file = path.join(dir, "bikini-current.log");
  }

  append(line: string, now = Date.now()): Promise<void> {
    const bytes = Buffer.byteLength(line);
    if (bytes > this.maxBytes) return Promise.resolve();
    const write = this.tail.then(async () => {
      if (this.size === null || this.checkedAt === null || now - this.checkedAt >= DAY_MS) {
        for (let i = 0; i <= ARCHIVES; i++) {
          const file = this.segment(i);
          try {
            const info = await fs.stat(file);
            const createdAt = Math.min(info.birthtimeMs || info.mtimeMs, info.mtimeMs);
            if (now - createdAt >= this.keepMs) {
              await fs.unlink(file);
              if (!i) this.size = 0;
            } else if (!i) this.size = info.size;
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
            if (!i) this.size = 0;
          }
        }
        this.checkedAt = now;
      }
      if ((this.size ?? 0) + bytes > this.maxBytes) {
        for (let i = ARCHIVES - 1; i >= 0; i--) {
          try { await fs.rename(this.segment(i), this.segment(i + 1)); }
          catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
        }
        this.size = 0;
      }
      await fs.appendFile(this.file, line, "utf8");
      this.size = (this.size ?? 0) + bytes;
    });
    this.tail = write.catch(() => { this.size = null; });
    return write;
  }

  private segment(i: number): string { return i ? `${this.file}.${i}` : this.file; }
}

let diagnostics: RotatingDiagnostics | null = null;
let reportedWriteError = false;

export function initLog(userDataDir: string): string {
  // Leave earlier bikini.log files in place. Rotation owns only its own segments.
  diagnostics = new RotatingDiagnostics(userDataDir);
  log("app", "logging started", { file: diagnostics.file });
  return diagnostics.file;
}

export function log(area: string, msg: string, extra?: unknown): void {
  const line = `${new Date().toISOString()} [${area}] ${msg}${extra !== undefined ? " " + safe(extra) : ""}\n`;
  if (!diagnostics || process.env.BIKINI_LOG_STDOUT === "1") {
    try { process.stdout.write(line); } catch { /* ignore */ }
  }
  if (diagnostics) void diagnostics.append(line).catch(() => {
    if (reportedWriteError) return;
    reportedWriteError = true;
    process.stderr.write("Bikini Bottom could not write its diagnostic log.\n");
  });
}

function safe(x: unknown): string {
  if (typeof x === "string") return x;
  try { return JSON.stringify(x); } catch { return String(x); }
}

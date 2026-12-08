// The event log (AD-2): a SINGLE serialized writer, total order via monotonic
// `seq`, each event persisted (append-only JSONL) BEFORE its effect is
// acknowledged. Concurrent append() calls are queued so two Lanes can never
// interleave and corrupt the log.

import { randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { writeAtomicTextSync } from "./atomicFile";
import type { DomainEvent, NewEvent } from "./events";

export type EventLogLoadResult =
  | { status: "missing" }
  | { status: "loaded" }
  | { status: "repaired"; backupPath: string; lineNumber: number };

export class EventLogLoadError extends Error {
  constructor(
    readonly kind: "read" | "corrupt" | "repair",
    readonly file: string,
    readonly lineNumber?: number,
    readonly cause?: unknown,
  ) {
    const detail = kind === "corrupt" ? "Invalid event in" : `Could not ${kind}`;
    super(`${detail} event log ${file}${lineNumber === undefined ? "" : ` at line ${lineNumber}`}`);
    this.name = "EventLogLoadError";
  }
}

export class EventLog {
  private readonly file: string;
  private seq = 0;
  private events: DomainEvent[] = [];
  private needsLoad = true;
  private needsSeparator = false;
  private tail: Promise<void> = Promise.resolve();

  constructor(dir: string) {
    this.file = path.join(dir, "event-log.jsonl");
  }

  /** Read existing events and repair an incomplete final record when possible. */
  load(): Promise<EventLogLoadResult> {
    return this.enqueue(() => this.loadFromDisk());
  }

  private async loadFromDisk(): Promise<EventLogLoadResult> {
    this.needsLoad = true;
    const existing = await this.read();
    const raw = existing ?? Buffer.alloc(0);
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const events: DomainEvent[] = [];
    let seq = 0;
    let needsSeparator = raw.length > 0 && raw[raw.length - 1] !== 0x0a;
    let result: EventLogLoadResult = { status: existing ? "loaded" : "missing" };

    for (let start = 0, lineNumber = 1; start < raw.length; lineNumber++) {
      const newline = raw.indexOf(0x0a, start);
      const end = newline === -1 ? raw.length : newline;
      let event: DomainEvent | undefined;
      try {
        const line = decoder.decode(raw.subarray(start, end)).trim();
        if (line) event = JSON.parse(line);
      } catch {
        if (newline !== -1) throw new EventLogLoadError("corrupt", this.file, lineNumber);
        const backupPath = await this.backupAndRepair(raw.subarray(0, start), lineNumber);
        result = { status: "repaired", backupPath, lineNumber };
        needsSeparator = false;
        break;
      }
      if (event !== undefined) {
        if (!Number.isSafeInteger(event?.seq) || event.seq < 1) {
          throw new EventLogLoadError("corrupt", this.file, lineNumber);
        }
        events.push(event);
        seq = Math.max(seq, event.seq);
      }
      start = end + 1;
    }

    this.events = events;
    this.seq = seq;
    this.needsSeparator = needsSeparator;
    this.needsLoad = false;
    return result;
  }

  private async read(): Promise<Buffer | undefined> {
    try {
      return await fs.readFile(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new EventLogLoadError("read", this.file, undefined, error);
    }
  }

  private async backupAndRepair(prefix: Buffer, lineNumber: number): Promise<string> {
    const backupPath = `${this.file}.torn-${randomUUID()}.bak`;
    try {
      // Copy the original bytes, including any partial UTF-8 character.
      await fs.copyFile(this.file, backupPath, constants.COPYFILE_EXCL);
      writeAtomicTextSync(this.file, prefix.toString("utf8"));
    } catch (error) {
      throw new EventLogLoadError("repair", this.file, lineNumber, error);
    }
    return backupPath;
  }

  /** Append one event; resolves only after it is durably on disk. */
  append(ev: NewEvent): Promise<DomainEvent> {
    return this.enqueue(async () => {
      if (this.needsLoad) await this.loadFromDisk();
      const stamped = { ...ev, seq: this.seq + 1, at: new Date().toISOString() } as DomainEvent;
      const line = `${this.needsSeparator ? "\n" : ""}${JSON.stringify(stamped)}\n`;
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const file = await fs.open(this.file, "a");
      // A failed write can leave bytes on disk. Reread before the next append.
      this.needsLoad = true;
      try {
        await file.appendFile(line, "utf8");
        await file.sync();
      } finally {
        await file.close();
      }
      this.events.push(stamped);
      this.seq = stamped.seq;
      this.needsSeparator = false;
      this.needsLoad = false;
      return stamped;
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.tail.then(operation);
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  all(): readonly DomainEvent[] {
    return this.events;
  }

  get lastSeq(): number {
    return this.seq;
  }
}

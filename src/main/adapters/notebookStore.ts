import { readFileSync } from "node:fs";
import path from "node:path";
import { log } from "../log";
import { writeAtomicTextSync } from "../domain/atomicFile";
import { EMPTY_NOTEBOOK, parseNotebook, type NotebookState } from "../domain/notebook";

interface NotebookRead {
  state: NotebookState;
  error: string | null;
}

/** Cards and paper lines share one file. Publish new state only after its
 * complete replacement is on disk. A file that could not be read stays intact. */
export class NotebookStore {
  private readonly loaded = new Map<string, NotebookRead>();

  get(townPath: string): NotebookRead {
    const cached = this.loaded.get(townPath);
    if (cached) return cached;
    let result: NotebookRead;
    try {
      const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(this.file(townPath))));
      if (!Array.isArray(raw?.entries) || (raw.pending !== undefined && !Array.isArray(raw.pending))) {
        throw new Error("unrecognized notebook format");
      }
      const state = parseNotebook(raw);
      if (state.entries.length !== raw.entries.length ||
          (raw.pending !== undefined && state.pending.length !== raw.pending.length) ||
          state.entries.some((entry, i) => raw.entries[i]?.card != null && !entry.card)) {
        throw new Error("notebook contains entries that could not be read");
      }
      result = { state, error: null };
    } catch (e) {
      const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
      const error = missing ? null : "The notebook could not be read. Its original file is preserved.";
      if (error) log("notebook", "could not be read", { townPath, error: String(e) });
      result = { state: EMPTY_NOTEBOOK, error };
    }
    this.loaded.set(townPath, result);
    return result;
  }

  save(townPath: string, state: NotebookState): boolean {
    if (this.get(townPath).error) return false;
    try {
      writeAtomicTextSync(this.file(townPath), JSON.stringify(state, null, 2) + "\n");
      this.loaded.set(townPath, { state, error: null });
      return true;
    } catch (e) {
      log("notebook", "not saved", { townPath, error: String(e) });
      return false;
    }
  }

  private file(townPath: string): string { return path.join(townPath, ".bikini", "notebook.json"); }
}

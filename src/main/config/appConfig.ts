// App-level config (which Project, First Run progress) — lives in the app's
// own userData, NOT in the Project (chicken-and-egg: we must remember the
// chosen Project before one exists). The per-Project event log lives in
// <project>/.bikini (AD-9); this store is separate and small.

import { readFileSync } from "node:fs";
import path from "node:path";
import type { FirstRunStep, CharacterId } from "../../shared/ipc";
import { writeAtomicTextSync } from "../domain/atomicFile";

export interface AppConfigData {
  /** The town on screen (the Ferry): one of `towns`. Was "the single project". */
  projectPath: string | null;
  /** Every town (project folder) the app knows. Empty on an old config — load()
   *  migrates the lone projectPath into it. */
  towns: { path: string }[];
  firstRunComplete: boolean;
  /** Where the walkthrough left off, so quitting mid-First-Run resumes. */
  firstRunStep: FirstRunStep;
  /** Whether Maksym opted into notifications (optional; FR-7). */
  notificationsWanted: boolean;
  /** Sound muted? (FR-8) Persists across restarts. */
  muted: boolean;
  /** Calm mode: "auto" (pulses stand still above three working lanes), "on" or "off". */
  calm: "auto" | "on" | "off";
  /** Sleep mode (the moon button): epoch ms it was switched on, or 0 when off. Survives a relaunch. */
  sleepSince: number;
  /** The stand-up card: the Kyiv day ("2026-12-08") he last closed it, or null. */
  standupSeenDay: string | null;
  /** Bypass permissions — characters never stop to ask (Maksym's preference). */
  bypassPermissions: boolean;
  /** Gate S&R serving: when true, finishing only LOGS the push/PR (fires nothing). */
  srDryRun: boolean;
  /** Telegram remote control (FR: answer/drive the town from your phone). Both
   *  must be set for the bridge to run; kept in local config, never in source. */
  telegramToken: string | null;
  telegramChatId: number | null;
  /** The Jira page of the mailbox: Maksym's Atlassian email + API token (read
   *  only; pasted once on the page), and the site. Local config, never source. */
  jiraEmail: string | null;
  jiraToken: string | null;
  jiraSite: string | null;
  /** "Point at it": the last Desktop / Phone choice per lane (desktop when unset). */
  pointerView: Partial<Record<CharacterId, "desktop" | "phone">>;
}

const DEFAULTS: AppConfigData = {
  projectPath: null,
  towns: [],
  firstRunComplete: false,
  firstRunStep: "welcome",
  notificationsWanted: false,
  muted: false,
  calm: "auto",
  sleepSince: 0,
  standupSeenDay: null,
  bypassPermissions: true,
  srDryRun: true,
  telegramToken: null,
  telegramChatId: null,
  jiraEmail: null,
  jiraToken: null,
  jiraSite: null,
  pointerView: {},
};

/** A config from before the Ferry knew one project; now it is the first town.
 *  Silent: saved along with the next save(). Also drops malformed entries. */
export function migrateTowns(data: { projectPath: string | null; towns?: unknown }): { path: string }[] {
  const towns = Array.isArray(data.towns)
    ? (data.towns as unknown[]).filter((t): t is { path: string } => !!t && typeof t === "object" && typeof (t as { path?: unknown }).path === "string")
        .map((t) => ({ path: t.path }))
    : [];
  if (towns.length === 0 && data.projectPath) return [{ path: data.projectPath }];
  return towns;
}

function readConfig(file: string): Record<string, unknown> {
  let raw: Buffer;
  try {
    raw = readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw));
  } catch {
    throw new SyntaxError(`Invalid JSON in app config: ${file}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SyntaxError(`Expected a JSON object in app config: ${file}`);
  }
  return parsed as Record<string, unknown>;
}

export class AppConfig {
  private readonly file: string;
  private tail: Promise<void> = Promise.resolve();
  loadProblem: string | null = null;
  data: AppConfigData = { ...DEFAULTS };

  constructor(userDataDir: string) {
    this.file = path.join(userDataDir, "bikini-config.json");
  }

  load(): Promise<void> {
    return this.enqueue(() => {
      try {
        this.data = { ...DEFAULTS, ...readConfig(this.file) };
        this.loadProblem = null;
      } catch (error) {
        // Keep boot usable. save() must successfully reread the file before writing.
        this.data = { ...DEFAULTS };
        this.loadProblem = String(error);
      }
      this.data.towns = migrateTowns(this.data);
    });
  }

  /** Apply each patch to the latest on-disk config, including keys from newer builds. */
  save(patch: Partial<AppConfigData> | ((current: AppConfigData) => Partial<AppConfigData>)): Promise<void> {
    const changes = typeof patch === "function" ? patch : { ...patch };
    return this.enqueue(() => {
      const current = { ...DEFAULTS, ...readConfig(this.file) };
      current.towns = migrateTowns(current);
      const next = { ...current, ...(typeof changes === "function" ? changes(current) : changes) };
      next.towns = migrateTowns(next);
      writeAtomicTextSync(this.file, JSON.stringify(next, null, 2));
      this.data = next;
      this.loadProblem = null;
    });
  }

  private enqueue(operation: () => void): Promise<void> {
    const run = this.tail.then(operation);
    this.tail = run.catch(() => undefined);
    return run;
  }
}

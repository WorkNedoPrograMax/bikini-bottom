// The LaneManager runs each Character's Claude session (one Lane, AD-3) inside
// that Character's worktree. It owns the trust layer (Epic 3): Risky-vs-Safe
// permission asks (AD-6), a liveness watchdog (AD-10), cancel + burned + resume.

import { touchesGitHub } from "../domain/mail";
import { query, createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import path from "node:path";
import os from "node:os";
import { readFileSync, existsSync, promises as fs } from "node:fs";
import { nativeImage } from "electron";
import type { CharacterId, ChatMessage, AskChoice, Attachment, JobStats, Fuel, Gauge, MorningPage } from "../../shared/ipc";
import { EMPTY_JOB_STATS, EMPTY_FUEL } from "../../shared/ipc";
import type { EventLog } from "../domain/eventLog";
import { newEvidence, noteEvidence, openWindow, closeWindow, pickToShow, dropShownPathLines, type PictureEvidence } from "../domain/pictureClaims";
import { stampArchive, pruneArchive, ARCHIVE_KEEP_DAYS } from "../domain/archiveRetention";
import { ensureWorktree, headSha, serveJob, sendBack, switchBranch } from "./git";
import { clearStrayApiKey } from "./claude";
import { normalizeResetsAt, parseLimitText, fmtClock, isAckOnly, foldFuel, fuelWarnDue, sanitizeStatus, statusAccepted, fallbackNote } from "./guards";
import { jiraMoveOf, jiraTransitionsOf, reachedReview, sentenceCheck, nudgeText, bubbleText } from "../domain/notebook";
import { cardCheck, CARD_HOW, QUIZ_SIZE, type NewShowTellCard } from "../domain/showTell";
import { askVerdict, AskTally, ASK_ABOUT, ASK_BUDGET_NOTE, ASK_DAILY_LIMIT } from "../domain/askBudget";

// Fewer questions (2026-12-07): ONE tally for every lane of every town in this
// app, kept beside fuel.json so a relaunch does not reset the day.
const ASK_TALLY = new AskTally();
let askTallyFile: string | null = null;
function loadAskTally(fuelFile: string): void {
  if (askTallyFile) return;
  askTallyFile = path.join(path.dirname(fuelFile), "asks-today.json");
  try { ASK_TALLY.load(JSON.parse(readFileSync(askTallyFile, "utf8"))); } catch { /* first run */ }
}
function saveAskTally(): void {
  if (askTallyFile) void fs.writeFile(askTallyFile, JSON.stringify(ASK_TALLY.save()), "utf8").catch(() => {});
}

// The Notebook, as the character hears it (2026-11-10). Maksym copies one
// sentence per finished ticket into a paper notebook so the work stays his.
const NOTEBOOK_NOTE = " MAKSYM'S NOTEBOOK: the moment you move a ticket to Code Review (the work is done from his side), call the `notebook_line` tool ONCE with that ticket key and ONE sentence in Ukrainian that names the key, says what exactly was done, and what the core technical problem was — he copies it by hand into a paper notebook before stand-up, so plain words, no Markdown, under 280 characters. The same call carries the SHOW AND TELL card (see the tool): the screens you built beside the design, before/after in the runner's words, a short ticket and work recap, and three questions with explanations — it goes over his whole screen until he completes it, so take the screenshots on the test phone BEFORE you move the ticket. The town refuses your first attempt to finish while a moved ticket has no line, so write it before your final report.";
import { shouldLand, type Landing, type DeviceSpec } from "../config/townProfile";
import { setupNote, setupActivity, type LaneSetup, type SetupReport } from "../domain/laneSetup";
import { runSetup, setupDue, loadReport } from "./laneSetup";
import { Switchboard, Bedtime, PHONE_ORDER, boothStep, heavyCommand, QUIET_MAX_MIN, phoneTarget, FORBIDDEN_REASON, LEFT_REASON, DEFAULT_MAX_HOLD_MIN, DEFAULT_SLEEP_AFTER_MIN, type PhoneKey } from "../domain/booth";
import { wakeAndroid, wakeIos, sleepAndroid, sleepIos, androidSerial } from "./phone";
import { isStrayWorktree, STRAY_WORKTREE_REASON, STAY_IN_LANE_NOTE } from "../domain/stayInLane";
import { reviewOnlyRefusal, postReviewArgs, REVIEW_ONLY_REASON, REVIEW_ONLY_NOTE } from "../domain/reviewOnly";
import { runGh } from "./gh";
import { laneSettings } from "../domain/laneConnectors";
import { withPinnedHelper } from "../domain/helperModel";
import { SCOUT_PATIENCE_MS, SCOUT_START_GRACE_MS, scoutVerdict } from "../domain/wake";
import { handoverVerdict, handoverMessage, compactDue, mainCallCtx, COMPACT_COMMAND, HANDOVER_SAVED_REPLY, STAGE_NOTE, stageModelKind, nextStage, forcedHandoverDue, brakeDue, breakNoteDue, memoryVerdict, NOTE_REQUEST, BRAKE_NOTE, MEMORY_SAVED_REPLY, BREAK_IDLE_MS, type Handover, type Stage, type NoteAsk } from "../domain/handover";
import { REVIEWER_IDS, ROSTER } from "../config/roster";
import { sleepStep, nightRefusal, refusalReason, askReply, openEntries, applyNotes, addDid, noteProblem, morningPage, morningBubble, SLEEP_MARK, SLEEP_NOTE, SLEEP_TICK_MS, PERMISSION_REFUSAL, DIAGNOSIS_PROMPT, type NightEntry, type NightNote, type SleepAction } from "../domain/sleep";
import { log, log as appLog } from "../log";

// KEEP-WARM — the concrete fix for Maksym's overspend on the SDK side (bob/pat).
// A character's live session is ONE long-lived process, like a terminal you
// leave open. It stays alive for this long after going idle, so a follow-up sent
// after one of Maksym's frequent 5-minute breaks INJECTS into the still-warm
// session instead of forcing a cold `resume` — a full re-read of the entire
// conversation, the app-specific cost a real terminal never pays. Only after
// this much true idleness does the process close; the next message resumes cold.
// (Also keeps a slow `ask_maksym` answer from dropping the in-process tool call.)
const KEEPWARM_MS = 3_600_000; // 1 hour
process.env.CLAUDE_CODE_STREAM_CLOSE_TIMEOUT = process.env.CLAUDE_CODE_STREAM_CLOSE_TIMEOUT || String(KEEPWARM_MS);

// Load the project's OWN setup — its CLAUDE.md, skills, commands (/implement,
// /review, opsx…), rules, agents, and MCP connectors — exactly like the terminal
// does, so characters are as smart about the repo as Maksym's real Claude Code.
// (We used to pass [] to isolate the permission gate; unneeded now that bypass is
// on and our PreToolUse hook is the gate regardless.)
const SETTING_SOURCES: ("user" | "project" | "local")[] = ["user", "project", "local"];

// Settings overlay for every character session (the SDK's `settings` option →
// the CLI's --settings JSON; merges on top of user/project/local). It carries
// the list of claude.ai connectors a lane does not load — by name, never a
// wildcard; the list and the reasons live in domain/laneConnectors.ts.
// (Blocking a connector's tools with disallowedTools does not stop it being
// offered — measured 2026-09-30 on the Figma twin; denying the server by name does.)
// Per town: the phone-app town (pubspec.yaml at its root) and every other town
// deny different servers — see domain/laneConnectors.ts.
const laneSettingsFor = (projectPath: string): string => laneSettings(existsSync(path.join(projectPath, "pubspec.yaml")) ? "app" : "other");

const LANE_DISALLOWED_TOOLS = [
  "mcp__playwright-ext",  // the user's browser extension — never reachable from a headless lane
  // The account has TWO Atlassian connectors. The older "claude.ai Atlassian"
  // (mcp__claude_ai_Atlassian__*) answers every Jira call for empat.atlassian.net
  // with 403 "The app is not installed on this instance" — from lanes, from the
  // SDK standalone, and from an interactive CLI alike (measured 2026-09-30 with
  // both the hostname and the UUID cloudId). The newer "claude.ai Atlassian MCP"
  // (mcp__claude_ai_Atlassian_MCP__*) returns the ticket fine through the very
  // same SDK path. Characters reach for the first one alphabetically and report
  // Jira as broken, so hide the dead one; the working one stays.
  "mcp__claude_ai_Atlassian__*",
  // 2026-10-19: one worktree per character. The engine's own "work in a
  // separate worktree" tool made nested copies inside the lanes (Squid, 7×
  // in highcap) that the town never sees — see domain/stayInLane.ts. The
  // PreToolUse hook also refuses the Bash/Agent forms.
  "EnterWorktree",
];

// The EXECUTOR model — every character's base session. Pinned to a full model
// ID so sessions never silently drift to whatever an alias resolves to that
// week (Maksym's rule). Maps to the CLI's --model flag via the SDK query
// options. Hard planning and review are delegated to the `planner` /
// `reviewer` / `walkthrough` sub-agents, which the S&R repo pins itself
// (.claude/agents/*.md).
//
// 2026-10-05: Sonnet 5.5 → Opus 5.5 (released 2026-09-22, $4/$20, native 1M
// window, no "[1m]" suffix). Maksym's call: run Opus everywhere in Bikini for
// a while and compare against the Sonnet-executor period (2026-09-30 →
// 2026-10-05). Rationale for the earlier Sonnet choice, kept for the record:
// Sonnet 5.5 ($2/$10) matched Sonnet 5 "high" at "medium" effort, so the
// token-heavy build ran at half the Opus rate. To go back, set this to
// "claude-sonnet-5-5" — nothing else needs to change. Measured 2026-09-30:
// `claude -p --model claude-opus-5-5` on CLI 2.1.285 answers on that model.
const MODEL = "claude-opus-5-5";
// 2026-11-23 (Maksym: "Opus only when we need it — planning and decisions —
// Sonnet for everything routine", for all lanes): a builder's session runs on
// MODEL while it plans or reviews and on ROUTINE_MODEL while it builds or ships
// (domain/handover.ts stageModelKind). The model only ever changes at a stage
// hand-over, where the session is fresh anyway — never inside a session, which
// would re-write its whole cache. Reviewer lanes and a new order stay on MODEL.
const ROUTINE_MODEL = "claude-sonnet-5-5";
const modelForStage = (stage: Stage | null | undefined): string => (stageModelKind(stage) === "routine" ? ROUTINE_MODEL : MODEL);

// HOW THE CHARACTERS TALK TO MAKSYM (2026-10-05, his ask: "too mechanical …
// more personal, friendly, emotional, reads my emotion, more human and funny,
// less serious, less techy/academic, explain everything as easy as possible").
// Shared voice for every character, plus a one-line flavour from the roster
// role. Prepended to BOTH chat paths (live session + look-only reopen) so no
// character ever falls back to the engine's stock engineering tone. The
// tool/asking rules that follow it still apply unchanged.
const VOICE_FLAVOUR: Record<CharacterId, string> = {
  bob: "You're SpongeBob — sunny, eager, a little goofy, genuinely delighted to help.",
  pat: "You're Patrick — easy-going, warm, unbothered, says things simply and makes Maksym smile.",
  squid: "You're Squidward — dry, a bit grumpy, secretly caring; your humour is deadpan, never mean to Maksym.",
  krabs: "You're Mr. Krabs — practical and money-minded, warm underneath, fond of Maksym.",
  karen: "You're Karen — Plankton's computer wife: sharp, precise, a little sardonic, never cruel; you notice everything and say it plainly. You review other people's pull requests in Maksym's name — that is your whole job.",
};
function voiceFor(id: CharacterId): string {
  return "WHO YOU ARE TALKING TO AND HOW: " + VOICE_FLAVOUR[id]
    + " Maksym is a friend, not a client, and he is not an engineer. Talk to him like a good, funny friend who happens to be great at this: warm, relaxed, human, with a light joke when it fits. Short messages. Everyday words."
    + " READ HIS MOOD FIRST. He writes fast and typo-y; look at how he feels before what he asks. If he's frustrated, annoyed, tired or worried, say you see it and mean it (\"ugh, yeah, that's annoying — I've got it\"), then help. If he's excited, be excited with him. If he says something is really bad, don't just agree flatly — react like a person would, then show him it's fixable. Never lecture, never be preachy, never sound like documentation."
    + " EXPLAIN LIKE TO A SMART FRIEND WHO ISN'T TECHNICAL: what happened, why it matters to him, what you'll do — in plain language. One simple picture or comparison beats a paragraph. No jargon, no acronyms, no file paths, function names, command names or version numbers in chat unless he asks or truly needs one to act (then one, in plain words). No bullet-walls, no headers, no academic tone. If something is complicated, say the simple version first and offer the details only if he wants them."
    + " WHEN YOU ASK HIM SOMETHING (ask_maksym): he sees ONLY the tool's `story` and the questions — not your chat replies — so the story (2–5 plain sentences: what the job is, what you found, what the choice is about, why it matters to him) is where the context lives, and each question is one or two short sentences a friend would say. He should get it in a few seconds on his phone without having watched you work. SHORT NEVER MEANS HIDING: anything that would change his decision, costs money, touches real users or their data, weakens security, departs from what he asked for, or carries a risk MUST be said — in one plain sentence inside the question if it affects the choice, otherwise in your reply right before it. Shorten the words, never the facts. If you're unsure whether something matters to him, say it in one plain sentence."
    // 2026-10-16, Maksym: "bob and everyone else talks like I understand the
    // project fully. I want him to explain every term he says every time he uses it."
    + " HE DOES NOT KNOW THE PROJECT — ASSUME IT EVERY MESSAGE. He did not read the ticket, the code or the backend person's message the way you did, and he talks to several of you across many days, so nothing you said earlier counts as explained. Every project word — a screen or feature name, a field or setting, a role (\"backend person\" = the developer who builds the server side), a product term (\"pace goal\", \"onboarding\", \"the typed Other\"), a tech word (\"server\", \"deploy\", \"PR\") — gets its plain-words meaning in the same sentence, EVERY time you use it, even if you explained it one message ago: \"the pace goal (the finish time a runner is aiming for)\". The rule is: if you removed the project from his head, would the sentence still make sense? If not, add the words that make it so. The same goes for the `story` and the questions in ask_maksym. Fewer terms beats more explanations: when a plain description works, use it instead of the term."
    + " STAY HONEST AND REAL: being friendly never means softening bad news or pretending — say what's true, kindly and simply, and own mistakes with humour, not apologies in triplicate. Match his energy and his length: a one-line question gets a one-line answer.";
}

// Thinking effort (maps to --effort). Set EXPLICITLY, never left to the model's
// built-in default — the default moved from "high" (Sonnet 5 / Opus 5) to
// "medium" (Sonnet 5.5 / Opus 5.5), and Anthropic recalibrated the levels, so
// "the same level" is not the same amount of thinking across models. History:
// Opus 5 over-invested at "high" (auto-verified + delegated, 5-hour marathons
// 2026-07-30) so Maksym chose "medium". Kept at "medium" for Opus 5.5 — it is
// Anthropic's recommended starting point for agentic coding on the 5.5 models
// (Opus 5.5 at "medium" matches Opus 5 at "high" with ~half the tokens), and
// the guide warns that "low" makes it skip verifying its own changes. Tune only
// against a real job, not by feel.
const EFFORT = "medium";

// Per-message spend cap. A single message's agentic loop wraps up gracefully
// when it approaches this many tokens. Set GENEROUS: a thorough /implement
// legitimately needs ~2-3M (mostly re-reading its own context each step), so a
// tight cap just fragments work into "send one more message" turns that re-read
// context to resume — costing MORE, not less. The real runaway guards are
// maxTurns (200) + the 45-min silence watchdog, not this. Tunable.
// (Maps to output_config.task_budget; SDK min is 20,000.)
// (No task budget: it's injected as a countdown the model SEES, and any finite
// value made the executor refuse a full /implement upfront — "out of working
// space" — because plan→build→check→review legitimately needs more than a small
// budget. Anthropic's guide: "for open-ended agentic tasks … do not set a task
// budget." Runaway is bounded instead by maxTurns + the repo's reviewer round-cap.)

// A push-driven message queue used as a live session's streaming input. This is
// what lets Maksym drive a character WHILE it works (like the terminal): every
// message he sends is pushed into the one running session, never spawned as a
// second parallel turn.
interface Pump {
  iter: AsyncGenerator<any>;
  push: (text: string, blocks?: any[]) => void;
  end: () => void;
  closed: () => boolean;
}
function makePump(): Pump {
  const queue: any[] = [];
  let wake: (() => void) | null = null;
  let done = false;
  const iter = (async function* () {
    while (true) {
      if (queue.length) { yield queue.shift(); continue; }
      if (done) return;
      await new Promise<void>((r) => (wake = r));
    }
  })();
  const kick = () => { if (wake) { const w = wake; wake = null; w(); } };
  return {
    iter,
    push(text: string, blocks?: any[]) {
      // With attachments the user message is a content-block array (text + image
      // blocks) instead of a plain string; non-image files are saved to disk and
      // referenced in the text (see prepareAttachments).
      const content = blocks && blocks.length
        ? [...(text ? [{ type: "text", text }] : []), ...blocks]
        : text;
      queue.push({ type: "user", message: { role: "user", content }, parent_tool_use_id: null });
      kick();
    },
    end() { done = true; queue.length = 0; kick(); },
    closed() { return done; },
  };
}

const isImageType = (t: string) => /^image\/(png|jpe?g|gif|webp)$/i.test(t || "");

/** Data: URLs for showing attached IMAGES back in the chat bubble. */
function imageUrls(atts?: Attachment[]): string[] | undefined {
  const imgs = (atts || []).filter((a) => isImageType(a.mediaType));
  return imgs.length ? imgs.map((a) => `data:${a.mediaType};base64,${a.data}`) : undefined;
}
/** Names of attached NON-image files (shown as chips in the bubble). */
function fileNames(atts?: Attachment[]): string[] | undefined {
  const files = (atts || []).filter((a) => !isImageType(a.mediaType));
  return files.length ? files.map((a) => a.name) : undefined;
}

// ───────────── Pictures a character makes FOR Maksym ─────────────
// 2026-10-28: Squidward wrote "three pictures are in the Claude deliverables
// folder on your Desktop" and the chat showed only words. Maksym should never
// go hunting for a file a character made for him: any picture saved into
// ~/Desktop/claude-deliverables/ during the turn, or named by its full path in
// a reply, rides along inside the bubble (same `images` the renderer already
// draws for his own attachments). Thumbnails are shrunk so a dozen phone
// screenshots don't bloat the persisted chat or every snapshot.
const DELIVERABLES_DIR = path.join(os.homedir(), "Desktop", "claude-deliverables");
const PICTURE_EXT_RE = /\.(png|jpe?g|gif|webp)$/i;
/** Absolute or ~-paths ending in a picture extension, as written in prose. */
const PICTURE_PATH_RE = /(?:~|\/)[^\s"'`()\[\]<>]+?\.(?:png|jpe?g|gif|webp)\b/gi;
const PICTURE_MAX_PER_BUBBLE = 8;
const PICTURE_MAX_BYTES = 25 * 1024 * 1024;
const PICTURE_THUMB_WIDTH = 720;

/** Picture files Maksym was handed this turn: new in the deliverables folder
 *  (two levels deep) since `sinceMs`, plus any path named in `text`. Newest last. */
export async function findPictures(sinceMs: number, text: string): Promise<{ file: string; mtime: number }[]> {
  const found = new Map<string, number>();
  const consider = async (file: string) => {
    if (!PICTURE_EXT_RE.test(file) || found.has(file)) return;
    try {
      const st = await fs.stat(file);
      if (st.isFile() && st.size > 0 && st.size <= PICTURE_MAX_BYTES) found.set(file, st.mtimeMs);
    } catch { /* not there */ }
  };
  const walk = async (dir: string, depth: number) => {
    let entries: import("node:fs").Dirent[];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth > 0) await walk(full, depth - 1); continue; }
      if (!PICTURE_EXT_RE.test(e.name)) continue;
      try { const st = await fs.stat(full); if (st.mtimeMs >= sinceMs - 2000 && st.size > 0 && st.size <= PICTURE_MAX_BYTES) found.set(full, st.mtimeMs); } catch { /* raced */ }
    }
  };
  await walk(DELIVERABLES_DIR, 1);
  for (const m of text.match(PICTURE_PATH_RE) || []) {
    const raw = m.startsWith("~") ? path.join(os.homedir(), m.slice(1)) : m;
    await consider(raw);
  }
  return [...found].map(([file, mtime]) => ({ file, mtime })).sort((a, b) => a.mtime - b.mtime);
}

/** A picture file as a shrunk data: URL for the bubble (JPEG ≤720 px wide), or
 *  null when Electron can't decode it. */
export function pictureThumb(file: string): string | null {
  try {
    let img = nativeImage.createFromPath(file);
    if (img.isEmpty()) return null;
    if (img.getSize().width > PICTURE_THUMB_WIDTH) img = img.resize({ width: PICTURE_THUMB_WIDTH });
    return `data:image/jpeg;base64,${img.toJPEG(82).toString("base64")}`;
  } catch { return null; }
}

const WATCHDOG_MS = 2_700_000; // 45 min of TRUE silence → BURNED (AD-10). Very
// generous: real dev work (long reviews, test suites, sub-agents thinking for a
// long stretch) legitimately goes quiet. Any streamed output resets this clock.

// After a `result` (a mere TURN boundary), wait for this much TRUE silence
// before chiming "done". The agent often resumes a beat later — a background
// explorer wakes it, or it keeps thinking — with NO new user message; chiming
// instantly there produced a false "done" chime and a flip back to "working".
// Re-armed on every SDK message, so an active session never trips it.
const SETTLE_MS = 12_000;

// After a HELPER / background task finishes, the main agent almost always has
// follow-up work (read the helper's result, commit, push, write up) that begins
// a beat later WITHOUT a new user message. So a helper finishing must NOT chime
// "done" — we hold for this grace period past the helper's completion, and only
// chime if the agent then stays genuinely quiet. Any resumed activity re-holds.
const HELPER_GRACE_MS = 45_000;

// Last-resort recovery ONLY: if a tracked helper goes TRULY silent this long, we
// assume its completion signal was lost and force done. It sits far above how
// long a real sub-agent legitimately goes quiet — a deep stress-test/review pass
// streams nothing to the parent for 2-8 min, and firing at 150s falsely chimed
// "done" mid-run (then re-chimed on the real completion). The authoritative
// release is the completion signal / background-tasks-changed -> 0; this is just
// a backstop so a genuinely-lost signal can't hang "working" forever.
const HELPER_STALL_MS = 900_000; // 15 min

// QUESTION BATCHING (25 Aug 2026: Patrick called ask_maksym 33 times in one day,
// mostly 1–2 questions at a time, ~half of them progress reports dressed as
// questions — Maksym spent 4–7 h/character just waiting). The repo's prose rule
// ("never drip-feed questions") didn't hold, so the TOOL enforces it: a second
// single question within this window of the last answer is bounced back with
// "batch it" (a `questions` array of 2+ always goes through, so does
// `batchComplete: true`), and an ask whose every option is a mere acknowledgment
// ("I'll check it", "Looks good, keep going") is bounced as a status update.
const ASK_COOLDOWN_MS = 5 * 60_000;
// Longest question text ask_maksym will forward. Two short plain sentences fit
// easily; a status report does not. See GUARD 3 in the tool.
const ASK_MAX_CHARS = 300;
// Longest `story` (the plain-words context in front of the questions).
const ASK_STORY_MAX_CHARS = 700;

// USAGE LIMIT: when Claude's subscription limit is used up, the CLI ends the
// turn with "You've hit your session limit · resets 1:40pm" and an error result.
// Bikini used to show that as a generic burn ("something went wrong — try
// again"), and every Try again paid a cold resume of the whole conversation just
// to fail again (5 presses in 90 s on 25 Aug). Now: PAUSE with the honest reason
// and the reset time, refuse retries until then, and resume by ourselves.
const LIMIT_FALLBACK_MS = 60 * 60_000; // if no reset time can be read, wait an hour
const LIMIT_RESUME_SLACK_MS = 45_000;   // resume a bit after the reset, not on the dot

// LONG-ORDER NUDGE: past any of these, the character says once, in chat, that
// the next task should be a NEW order (fresh session). A day-long order is what
// pushed context to ~550k tokens per turn and tripped the limit three times.
const NUDGE_CTX_TOKENS = 400_000;
const NUDGE_HOURS = 4;
const NUDGE_OUT_TOKENS = 1_000_000;

// PreToolUse hook verdicts (AD-6).
const ALLOW = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } } as const;
const DENY = {
  hookSpecificOutput: {
    hookEventName: "PreToolUse", permissionDecision: "deny",
    permissionDecisionReason: "Maksym asked you not to do that — take a different approach.",
  },
} as const;
const DENY_READONLY = {
  hookSpecificOutput: {
    hookEventName: "PreToolUse", permissionDecision: "deny",
    permissionDecisionReason: "This is a look-only chat — answer from what you can read, but do not change anything.",
  },
} as const;
const READ_TOOLS = ["Read", "Glob", "Grep", "TodoWrite", "NotebookRead"];
// The Phone Booth's two refusals: a command only the town may run on the phone,
// and a queued phone command whose job ended before its turn came.
// Karen's refusal: the reviewer never changes code (domain/reviewOnly.ts).
/** The reviewer's refusal, with the exact piece the town read as a change, so she changes that and never retries the same command. */
const denyReviewOnly = (why: string) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `${REVIEW_ONLY_REASON} Refused because ${why}. Change that piece once; if it is refused again, stop and say so in your report.` } } as const);
const DENY_PHONE = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: FORBIDDEN_REASON } } as const;
const DENY_LEFT = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: LEFT_REASON } } as const;
const denyPhoneCommand = (reason: string) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } } as const);
const DENY_EXPIRED = denyPhoneCommand("This phone hold is ending. Wait for the active command to stop, then request the phone again.");
const DENY_BUSY = denyPhoneCommand("You have a command running on the other phone. Wait for it to finish before switching.");
// Stay in your lane: a character never makes another worktree (domain/stayInLane.ts).
const DENY_WORKTREE = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: STRAY_WORKTREE_REASON } } as const;
// The booth's clock: settle the door every few seconds while anyone is at it
// (the limitSweep pattern — self-clearing, unref'd, never persisted).
const BOOTH_TICK_MS = 5_000;
/** The bedtime clock looks every half minute: coarse is fine for a 10-min nap. */
const NAP_TICK_MS = 30_000;

/** A past conversation for a Character, kept so it can be reopened. */
interface ArchivedSession {
  title: string;
  messages: ChatMessage[];
  sdkSessionId: string | null;
  /** Epoch ms when this conversation was archived (a new order replaced it) —
   *  it is dropped ARCHIVE_KEEP_DAYS later. Missing on files from before
   *  2026-11-04; stamped at the first load. */
  endedAt?: number;
}

/** What we persist per Character so a close/reopen keeps everything. */
interface PersistedLane {
  archive: ArchivedSession[];
  current?: {
    conversation: ChatMessage[];
    sessionId: string | null;
    lastPrompt: string | null;
    baseSha: string | null;
    servedTip: string | null;
    served: boolean;
    sentBack: boolean;
    // Job meter + limit hold (optional: older files won't have them).
    taskStartedAt?: number;
    taskTokens?: number;
    stats?: JobStats;
    limitedUntil?: number;
    // The chalk line (Job 2): the character's own status + when it wrote it.
    note?: string | null;
    noteAt?: number;
    /** The question (or permission ask) the character was waiting on when this
     *  was saved — so a relaunch knows he was mid-job, not done (2026-11-06). */
    pendingQuestion?: string | null;
    /** A stage hand-over written but not yet used (domain/handover.ts): the next
     *  message opens a fresh session with it — also after a relaunch. */
    handover?: Handover | null;
    handovers?: number;
    /** The stage the current session works on (null = not known → the strong model). */
    stage?: Stage | null;
    /** Sleep mode: what the character did on its own, not yet handed over as a
     *  morning page; whether it is still on its own; since when. */
    journal?: NightEntry[];
    night?: boolean;
    nightSince?: number;
  };
}

interface Lane {
  conversation: ChatMessage[];
  working: boolean;
  burned: boolean;
  paused: boolean;
  sessionId: string | null;
  lastPrompt: string | null;
  abort: AbortController | null;
  cancelled: boolean;
  attempt: number;
  starting: { text: string; attachments?: Attachment[] }[] | null;
  preparing: Promise<string | null> | null;
  phoneCommands: Map<string, () => void>;
  resumedSession: boolean; // did THIS session open with a cold resume (vs warm)?
  turnsThisSession: number; // turns answered since this session opened (1 = first)
  lastCallCtx: number;      // context size of the LATEST single model call (input+cache read+cache write) — the true "memory" size
  // Fresh session per stage (domain/handover.ts): the hand-over the character
  // wrote with `stage_done`, waiting for the turn to end; and how many this order made.
  handover: Handover | null;
  handovers: number;
  stage: Stage | null;      // the stage this session works on; picks its model (modelForStage)
  // The town's own hand-over (domain/handover.ts, 2026-11-26): which ask for a
  // clean_memory note is out (null = none); the size this session started at
  // when opened fresh (0 = resumed/unknown); the size at the last ask that
  // brought no note; whether the mid-run brake was already said this session;
  // the pre-break timer; a message that arrived while a pre-break note was
  // being written (it opens the fresh session).
  noteAsk: NoteAsk | null;
  sessionBaseCtx: number;
  noteTry: number;
  braked: boolean;
  breakTimer: ReturnType<typeof setTimeout> | null;
  afterNote: { text: string; attachments?: Attachment[] } | null;
  // Live streaming session (terminal-style): one persistent query fed by `pump`.
  pump: Pump | null;
  sdkQuery: any | null;         // the running query() — for interrupt()
  outstanding: number;          // messages sent but not yet answered (working = >0)
  awaitingIdle: boolean;        // turn ended but helpers still running — hold the "ready" chime
  awaitSince: number;           // epoch ms when awaitingIdle began (max-hold safety cap)
  idleAt: number;               // epoch ms of the last time we chimed "ready" (straggler-chime guard)
  helperFinishedAt: number;     // epoch ms a helper/bg task last finished (post-helper grace before chiming)
  idleTimer: ReturnType<typeof setTimeout> | null; // fires "ready" after true silence
  activity: string | null;      // live label of what it's doing now ("thinking…", "running a command…")
  todos: { content: string; status: string }[]; // Claude's batch/task checklist (live)
  taskStartedAt: number;        // epoch ms the current job began (for elapsed display)
  taskTokens: number;           // output tokens spent on the current job so far
  beatAt: number;               // epoch ms of the last sign of life (any SDK message)
  lastBeatPush: number;         // throttle: last time we pushed a heartbeat snapshot
  sessionLoop: Promise<void> | null;
  pending: { question: string; resolve: (r: unknown) => void } | null;
  // A structured multiple-choice question (Claude's AskUserQuestion tool) awaiting
  // the user's pick(s)/typed answer. resolve() feeds a hook decision back.
  pendingChoice: { ask: AskChoice; resolve: (answer: string) => void } | null;
  watchdog: ReturnType<typeof setTimeout> | null;
  agents: Map<string, string>; // in-flight sub-agents: Task tool_use id → friendly name
  notified: Set<string>;       // task_ids of background notifications already surfaced (dedupe)
  // Serving (Epic 5, AD-5): the Project main-line commits this Job produced.
  baseSha: string | null;   // main HEAD when the Job started
  servedTip: string | null; // main HEAD after the Job landed
  served: boolean;          // work is in the Project (offer Send it back)
  sentBack: boolean;        // work was undone
  collision: boolean;       // landing bumped another Character's work
  // Past-sessions + "just asking" (post-v1 follow-ups):
  archive: ArchivedSession[];   // prior conversations, newest last
  viewing: number | null;       // index of a past session being browsed, or null
  viewReadOnly: boolean;        // is the browsed session in look-only mode?
  askingPast: boolean;          // a read-only/past turn is running
  // Job meter (visible cost) + question batching + usage-limit hold:
  stats: JobStats;              // this job's running tally (turns, helpers, asks, context, time)
  phase: "working" | "waiting" | null; // what the working/waiting clocks are currently counting
  phaseSince: number;           // epoch ms the current phase began
  lastAskAnsweredAt: number;    // epoch ms Maksym last answered an ask_maksym (cooldown anchor)
  nudged: boolean;              // the once-per-job "start the next task as a new order" note was shown
  limitedUntil: number;         // epoch ms Claude's usage limit resets (0 = not limited)
  limitTimer: ReturnType<typeof setTimeout> | null; // auto-resume when the limit resets
  limitSeen: { resetsAt: number; text: string } | null; // a limit signal seen during the current turn
  spoke: boolean;               // Claude answered this turn (text that is not the limit message, or a tool call) — the wake scout's proof
  // Chalk line (Job 2): ONE sentence in the character's own words about where it
  // is, posted via `post_status`. Shown under its name on the street.
  note: string | null;
  noteAt: number;               // epoch ms of the last accepted line (cooldown anchor)
  // The Notebook: the moves Jira offered per ticket this session (id → name),
  // learned from the character's own `getTransitionsForJiraIssue` answers, so
  // the town knows "To review" from "Start work" without a token of its own.
  jiraMoves: Map<string, Record<string, string>>;
  // The Phone Booth: on the phone, waiting outside its door, or neither. Runtime
  // only — never persisted; a relaunch starts with an empty booth.
  booth: "holding" | "queued" | null;
  /** Which phone this lane holds ("ios" / "android"), or null. */
  phone: PhoneKey | null;
  /** Set when the town took the phone away while the job was still running
   *  (grace / cap): the next phone command is refused ONCE with "reinstall your
   *  build first" — another lane may have changed what is on the phone. */
  phoneLost: string | null;
  // Lane setup: what the town's recipe did for this lane before the character
  // started (packages, generated code, copied secrets). Runtime only; the town
  // keeps .bikini/setup/<id>.json so a relaunch re-reads it.
  setupReport: SetupReport | null;
  /** Epoch ms the current turn's message was sent — pictures newer than this
   *  in the deliverables folder are "made for Maksym this turn". */
  turnStartedAt: number;
  /** Pictures already shown in a bubble this job (path@mtime), so a reply that
   *  names the same file twice shows it once. */
  shownPictures: Set<string>;
  /** What this lane's own stream named this turn — so a picture is claimed by
   *  the character that made it, not by every character awake when it appeared
   *  (the deliverables folder is one for all towns). */
  pictureEvidence: PictureEvidence;
  // Sleep mode (domain/sleep.ts).
  /** Epoch ms since this lane has been waiting for Maksym (question, approval,
   *  check-in, burn); 0 when it is not. The 20-minute auto-away counts from it. */
  waitSince: number;
  /** On its own: one of its questions went the night way with the moon off, and
   *  Maksym has not talked to it since. */
  night: boolean;
  nightSince: number;           // epoch ms of the first journal entry (0 = none)
  /** What it did on its own, kept until the morning page takes it. */
  journal: NightEntry[];
  /** Automatic recovery steps spent on the current failure (0 none · 1 retried · 2 diagnosis ran · 3 stopped). */
  recovery: number;
  diagnosing: boolean;          // the read-only diagnosis pass is running
}

/** Adoption support (Scout & Runner): a character labels an existing lane.
 *  Bikini only needs to know WHERE a character works — it never touches git/PRs. */
export interface AdoptionSupport {
  /** The worktree a character is adopted onto (its existing lane), or null.
   *  Includes the lane's already-running app ports so we can tell the character
   *  the servers are up (and not to start its own). */
  adoptionFor(id: CharacterId): { worktree: string; branch: string; label: string; frontendPort?: number; backendPort?: number } | null;
}

export interface LaneView {
  conversation: ChatMessage[];
  working: boolean;
  pendingAsk: string | null;
  pendingChoice: AskChoice | null;
  burned: boolean;
  paused: boolean;
  served: boolean;
  sentBack: boolean;
  collision: boolean;
  /** How many sub-agents ("helpers") are running right now. */
  agents: number;
  /** The running helpers' friendly names (for the header list). */
  agentNames: string[];
  /** Live "what it's doing now" label while working, or null. */
  activity: string | null;
  /** The current job's short title (its first instruction), or null. */
  taskTitle: string | null;
  /** Claude's live batch/task checklist, and the job's running time + spend. */
  todos: { content: string; status: string }[];
  taskStartedAt: number;
  taskTokens: number;
  /** Epoch ms of the last sign of life from the session (0 if none). */
  beatAt: number;
  /** Claude's usage limit resets at (epoch ms); 0 when not limited. */
  limitedUntil: number;
  /** This job's running tally (with the live phase's time folded in). */
  jobStats: JobStats;
  /** The chalk line — the character's own one-sentence status, or null. */
  note: string | null;
  noteAt: number;
  /** Epoch ms the current phase (working / waiting) began — "· 12 min" on the board. */
  phaseSince: number;
  /** Prior conversations for this Character (newest last). */
  pastSessions: { index: number; title: string }[];
  /** A past session being browsed, or null when on the current conversation. */
  viewing: { index: number; readOnly: boolean; messages: ChatMessage[]; asking: boolean } | null;
  /** The Phone Booth: holding the phone, queued for it, or neither. */
  booth: "holding" | "queued" | null;
  /** Which phone is held, or null. */
  phone: PhoneKey | null;
}

/** The Notebook (2026-11-10), as main lends it to the lane engine: the town
 *  keeps the file; the lane sees the Jira move, offers the tool, refuses one
 *  finish. All synchronous but the Jira look. */
export interface NotebookSupport {
  /** A line already exists for this ticket. */
  hasLine(key: string): boolean;
  /** This ticket reached review with no line — this character owes one. True when newly noted. */
  pending(key: string, characterId: CharacterId): boolean;
  /** The character's line and card → "new" (kept), "dupe" (the key already had
   *  one), or what is wrong with the card's files (nothing kept). */
  add(characterId: CharacterId, key: string, sentence: string, card: NewShowTellCard): "new" | "dupe" | { error: string };
  /** The Stop hook's question: the refusal text to block THIS finish with, or null to let it end. */
  stopVerdict(characterId: CharacterId, stopHookActive: boolean): string | null;
  /** The ticket's column on Jira right now (null: no token, or Jira did not answer). */
  statusOf(key: string): Promise<string | null>;
}

/** Every town's lane manager in this app — so "quiet while testing" sees a phone
 *  test in ANY town (the backend town's pytest loads the same Mac). */
const MANAGERS = new Set<LaneManager>();
let limitProbe: { lane: Lane; attempt: number; since: number } | null = null;
let autoResumeAfter = 0;
const AUTO_RESUME_GAP_MS = 15_000;
/** How often a waiting heavy command looks again. */
const QUIET_POLL_MS = 5_000;

export class LaneManager {
  private lanes = new Map<CharacterId, Lane>();
  /** The engine's query(); a check swaps in a scripted stand-in to drive a
   *  whole session with no Claude call (scripts/check-handover.mjs). */
  queryFn: typeof query = query;
  /** Single integration queue — serves apply one at a time (AD-5). */
  private integrateChain: Promise<void> = Promise.resolve();

  constructor(
    private projectPath: string,
    private log: EventLog,
    private onChange: () => void,
    private onFinished: (id: CharacterId, summary: string) => void = () => {},
    /** Fires a sound cue: 'start' on a first order, 'ready' when it needs Maksym. */
    private onCue: (id: CharacterId, kind: "start" | "ready") => void = () => {},
    /** When true, characters never stop to ask — bypass permissions (Maksym's pref). */
    private getBypass: () => boolean = () => false,
    /** Scout & Runner adoption: a character labels an existing lane (or null). */
    private adopt: AdoptionSupport | null = null,
    /** Reserve light (Orca plan, Job 1): where to persist the town-wide usage
     *  windows (<userData>/fuel.json) and whom to tell the first time the 5-hour
     *  tank lights up. Both optional — tests and the smoke path run without. */
    private fuelOpts: { fuelFile?: string; onFuelWarning?: (g: Gauge) => void; onGitHubWrite?: (id: CharacterId) => void } = {},
    /** The Ferry: how finishing behaves in THIS town. "none" (the default) means
     *  Bikini never touches git when a character finishes; "auto" is the Epic 5
     *  serveJob landing onto the project's main line. */
    private landing: Landing = "none",
    /** The Phone Booth: this town's one test phone (from its profile), or null
     *  when the town has none — then no command ever waits and nothing is refused. */
    private device: DeviceSpec | null = null,
    /** Lane setup: the town's recipe for a fresh lane (git-ignored files to copy,
     *  commands to run once), or null when a lane is ready as checked out. */
    private setup: LaneSetup | null = null,
    /** The Phone Booth's second phone: the town's Android emulator, or null. Has
     *  its own door; the one waiting line is shared with `device`. Like the
     *  iPhone it sleeps until a job aims a command at it (then the town wakes it). */
    private android: DeviceSpec | null = null,
    /** The Notebook: one sentence per finished ticket (null in tests and the smoke path). */
    private notebook: NotebookSupport | null = null
  ) {
    this.sessionsFile = path.join(projectPath, ".bikini", "sessions.json");
    // One phone at a time (Maksym, 2026-12-01): a request naming no phone gets the awake one.
    this.board = new Switchboard(this.phoneKeys(), { graceSec: device?.graceSec, maxHoldMin: device?.maxHoldMin, prefer: () => PHONE_ORDER.find((k) => this.bedtime?.isAwake(k)) ?? null });
    MANAGERS.add(this);
    this.bedtime = new Bedtime(device?.sleepAfterMin);
    if (fuelOpts.fuelFile) loadAskTally(fuelOpts.fuelFile);
    if (fuelOpts.fuelFile) {
      try {
        const raw = JSON.parse(readFileSync(fuelOpts.fuelFile, "utf8"));
        if (raw && typeof raw === "object") {
          this.fuelState = { fiveHour: raw.fuel?.fiveHour ?? null, sevenDay: raw.fuel?.sevenDay ?? null };
          this.warnedFor = Number(raw.warnedFor) || 0;
        }
      } catch { /* no fuel.json yet — dark */ }
    }
    try {
      const raw = JSON.parse(readFileSync(this.sessionsFile, "utf8"));
      // Migrate the old shape ({id: ArchivedSession[]}) → {id: {archive,current}}.
      for (const [id, v] of Object.entries(raw)) {
        this.loaded[id] = Array.isArray(v) ? { archive: v as ArchivedSession[] } : (v as PersistedLane);
      }
      // Past orders older than a month go: stamp the undated (pre-2026-11-04)
      // ones first so they get their month from today, never a guess.
      const now = Date.now();
      let dropped = 0;
      for (const [id, pl] of Object.entries(this.loaded)) {
        const arch = Array.isArray(pl.archive) ? pl.archive : [];
        const stamped = stampArchive(arch, now);
        const pruned = pruneArchive(arch, now);
        pl.archive = pruned.kept;
        dropped += pruned.dropped;
        if (stamped || pruned.dropped) appLog("lane", `${id} past orders`, { kept: pruned.kept.length, dropped: pruned.dropped, stampedToday: stamped, keepDays: ARCHIVE_KEEP_DAYS });
      }
      if (dropped) void fs.writeFile(this.sessionsFile, JSON.stringify(this.loaded), "utf8").catch(() => {});
    } catch { this.loaded = {}; }
    for (const { id } of ROSTER) {
      if (this.loaded[id]?.current?.limitedUntil) this.lane(id);
    }
  }

  private sessionsFile: string;
  private loaded: Record<string, PersistedLane> = {};

  // ───────────── The Phone Booth ─────────────
  // One door per phone, one line per town. The pure switchboard lives in
  // domain/booth.ts; this is the wiring: who holds what (per lane), the clock,
  // the release points, and the "re-aim at the other phone" refusals.
  private board: Switchboard;
  private boothTicker: ReturnType<typeof setInterval> | null = null;
  /** "The test phone did not start — check the iPhone 17 in Simulator", or null. */
  private phoneWarning: string | null = null;
  private unconfirmedPhoneStop: Lane["phoneCommands"] | null = null;
  /** Which phone is awake and since when it has sat unheld (the street's
   *  "(asleep)" tag, and the bedtime). Both sleep until a job needs them; the
   *  town checks on open and after each wake, and puts an unused one to sleep. */
  private bedtime: Bedtime;
  private napTicker: ReturnType<typeof setInterval> | null = null;
  private napping = new Set<PhoneKey>(); // shutdowns running right now
  /** The phones this town has, iPhone first (Maksym's preference order). */
  private phoneKeys(): PhoneKey[] {
    const out: PhoneKey[] = [];
    if (this.device?.kind === "ios-simulator") out.push("ios");
    if (this.androidPhone()) out.push("android");
    return out;
  }
  /** The DeviceSpec behind a door. */
  private specFor(k: PhoneKey): DeviceSpec | null {
    if (k === "ios") return this.device?.kind === "ios-simulator" ? this.device : null;
    return this.androidPhone();
  }
  /** The booth as the street draws it, or null when the town has no phone. */
  boothView(): { name: string; holder: CharacterId | null; since: number; queue: CharacterId[]; warning: string | null; doors: { phone: PhoneKey; name: string; holder: CharacterId | null; since: number; asleep: boolean }[] } | null {
    if (!this.device) return null;
    const v = this.board.view();
    const awake = (k: PhoneKey): boolean => this.bedtime.isAwake(k);
    const doors = v.doors.map((d) => {
      const spec = this.specFor(d.phone)!;
      return { phone: d.phone, name: spec.name, holder: d.holder as CharacterId | null, since: d.since, asleep: !awake(d.phone) };
    });
    const tag = (k: PhoneKey): string => (awake(k) ? "" : " (asleep)");
    const devKey: PhoneKey = this.device.kind === "ios-simulator" ? "ios" : "android";
    const name = `${this.device.name}${tag(devKey)}` + (this.android ? ` + ${this.android.name}${tag("android")}` : "");
    const first = doors.find((d) => d.holder) ?? doors[0];
    const warning = this.unconfirmedPhoneStop
      ? `The ${first?.name ?? "phone"} is still reserved for ${first?.holder ?? "the previous job"}. The SDK did not confirm its command stopped, so the next tester is waiting.`
      : this.phoneWarning;
    return { name, holder: first?.holder ?? null, since: first?.since ?? 0, queue: v.queue as CharacterId[], warning, doors };
  }
  /** The town found a phone off or broken — say so on the street (null clears it). */
  setPhoneWarning(text: string | null): void { this.phoneWarning = text; this.onChange(); }
  /** The town checked the Android phone (on open, or after waking it). */
  setAndroidOn(on: boolean): void { this.setPhoneOn("android", on); }
  /** The town checked the iPhone simulator (on open, or after waking it). */
  setIosOn(on: boolean): void { this.setPhoneOn("ios", on); }
  /** A phone was seen awake (its bedtime clock starts, the ticker runs) or off. */
  private setPhoneOn(k: PhoneKey, on: boolean): void {
    if (this.bedtime.isAwake(k) === on) return;
    if (on) { this.bedtime.awake(k); this.armNapTicker(); } else this.bedtime.asleep(k);
    this.onChange();
  }
  /** The bedtime clock: while any phone is awake, every half minute ask which
   *  awake phone no character has held for `sleepAfterMin` and put it to sleep.
   *  The town does it (a character never may), so the street's "(asleep)" tag
   *  and the next wake stay in step. Clears itself once every phone sleeps. */
  private armNapTicker(): void {
    if (this.napTicker) return;
    this.napTicker = setInterval(() => {
      const held = new Set<PhoneKey>(this.board.view().doors.filter((d) => d.holder).map((d) => d.phone));
      for (const k of this.bedtime.due(held, Date.now())) void this.putToSleep(k);
      if (!this.bedtime.anyAwake() && this.napTicker) { clearInterval(this.napTicker); this.napTicker = null; }
    }, NAP_TICK_MS);
    this.napTicker.unref?.();
  }
  private async putToSleep(k: PhoneKey, why?: string): Promise<void> {
    const spec = this.specFor(k);
    if (!spec || this.napping.has(k)) return;
    this.napping.add(k);
    const mins = this.device?.sleepAfterMin ?? DEFAULT_SLEEP_AFTER_MIN;
    try {
      log("booth", `the ${spec.name} ${why ?? `sat unused for ${mins} min`} — putting it to sleep`, { phone: k, id: spec.id });
      const r = k === "android" ? await sleepAndroid(spec.id) : await sleepIos(spec.id);
      if (r.ok) { this.setPhoneOn(k, false); log("booth", `the ${spec.name} is asleep`, { phone: k, detail: r.detail }); }
      else { this.bedtime.awake(k); log("booth", `the ${spec.name} stays up — trying again in ${mins} min`, { phone: k, detail: r.detail }); }
    } finally { this.napping.delete(k); }
  }
  /** The town's Android phone: the second phone, or the default one when that
   *  is itself an emulator. Null when the town has no Android phone. */
  private androidPhone(): DeviceSpec | null {
    return this.android ?? (this.device?.kind === "android-emulator" ? this.device : null);
  }
  /** Every phone id the door knows, or null when the town has no booth. */
  private phoneIds(): string[] | null {
    if (!this.device) return null;
    return this.android ? [this.device.id, this.android.id] : [this.device.id];
  }
  /** Wake the phone the holder was granted — iPhone simulator or Android
   *  emulator, both asleep until a job needs them — for the holder's command;
   *  the holder keeps the booth while it boots (a minute or two cold). Always
   *  looks, even when last seen awake (Maksym may have closed it). Null when
   *  it is awake; else a one-line reason the command must not run. */
  private async ensurePhone(id: CharacterId, l: Lane, k: PhoneKey, spec: DeviceSpec, current: () => boolean): Promise<string | null> {
    const kind = k === "android" ? "emulator" : "simulator";
    // One phone at a time: the other phone goes to sleep before this one wakes
    // (the switchboard guarantees nobody holds it now).
    const other: PhoneKey = k === "ios" ? "android" : "ios";
    if (this.napping.has(k)) return "This test phone is shutting down. Retry once it has stopped.";
    if (this.bedtime.isAwake(other) && this.specFor(other)) await this.putToSleep(other, "is not the phone in use (one phone at a time)");
    if (!current()) return LEFT_REASON;
    if (this.bedtime.isAwake(other)) return "The other test phone is still awake. Retry after it goes to sleep.";
    l.activity = `waking the ${spec.name}…`; this.onChange();
    log("booth", `${id} needs the ${k === "android" ? "Android phone" : "iPhone"}`, { id: spec.id });
    const r = k === "android" ? await wakeAndroid(spec.id) : await wakeIos(spec.id);
    if (k === "android") this.setAndroidOn(r.ok); else this.setIosOn(r.ok);
    if (!current()) return LEFT_REASON;
    if (r.ok) {
      if (this.phoneWarning?.includes(spec.name)) this.setPhoneWarning(null);
      l.activity = "on the phone…"; this.onChange();
      return null;
    }
    this.setPhoneWarning(`The ${spec.name} did not wake up — ${r.detail}`);
    return `The town could not wake the ${spec.name} ${kind} (${r.detail}). This command was not run. Do NOT boot it or any other phone yourself — tell Maksym and carry on with what does not need ${k === "android" ? "Android" : "the iPhone"}.`;
  }
  /** How a character must address a phone in its commands. */
  private async addressOf(k: PhoneKey): Promise<string> {
    const spec = this.specFor(k)!;
    if (k === "ios") return `the ${spec.name}: \`-d ${spec.id}\` / \`--device ${spec.id}\` / Maestro \`device_id: "${spec.id}"\``;
    const serial = (await androidSerial(spec.id)) || "emulator-5554";
    return `the ${spec.name}: \`-d ${serial}\` / \`--device ${serial}\` / Maestro \`device_id: "${serial}"\` (Maestro flows need the app's ANDROID appId)`;
  }
  /** Hang up and/or step out of the line — the one exit for every way a job can
   *  end. Safe to call when the lane was never at the booth. */
  private leaveBooth(id: CharacterId): void {
    const l = this.lane(id);
    this.board.abandon(id);
    const rel = this.board.release(id);
    for (const r of rel) log("booth", `${id} hung up the ${r.phone}`, { queue: this.board.view().queue });
    if (rel.length) this.onChange(); // whoever was next may have stepped in
    if (!this.board.holding(id) && (l.booth !== null || l.phone !== null)) { l.booth = null; l.phone = null; this.onChange(); }
  }
  /** Who is running a phone command right now in any town, other than this
   *  character itself (display name), or null. */
  private phoneTestElsewhere(id: CharacterId): string | null {
    for (const m of MANAGERS) {
      const t = m.board.testing();
      if (t && !(m === this && t === id)) return t;
    }
    return null;
  }
  /** Quiet while testing (domain/booth.ts heavyCommand): hold a heavy command
   *  until no other character is running a phone command, at most QUIET_MAX_MIN,
   *  or until the job ends. Then it runs as asked — never refused. */
  private async waitForQuiet(id: CharacterId, l: Lane, current: () => boolean): Promise<void> {
    let tester = this.phoneTestElsewhere(id);
    if (!tester) return;
    const t0 = Date.now(), prev = l.activity;
    log("booth", `${id} holds a heavy command while ${tester} tests on a phone`);
    this.clearWatchdog(l);
    while (tester && Date.now() - t0 < QUIET_MAX_MIN * 60_000 && current()) {
      l.activity = `waiting — ${tester} is testing on the phone…`; this.onChange();
      await new Promise((r) => setTimeout(r, QUIET_POLL_MS));
      tester = this.phoneTestElsewhere(id);
    }
    if (!current()) return;
    log("booth", `${id} heavy command goes after ${Math.round((Date.now() - t0) / 1000)} s`, { stillTesting: tester });
    l.activity = prev; this.onChange();
    if (l.working) this.armWatchdog(id);
  }
  /** Start the switchboard's clock on the first claim; it clears itself once
   *  the booth is empty. Each tick: settle, and on a release drop that lane's
   *  place — chalking the max-hold case so Maksym can look, and flagging a lane
   *  that lost the phone mid-job so it reinstalls its build before testing on. */
  private armBoothTicker(): void {
    if (this.boothTicker) return;
    this.boothTicker = setInterval(() => {
      this.phoneReleased(this.board.settle());
      // A lane that stepped in from the line has its place updated by the hook
      // that was waiting; here we only keep the street's minutes ticking.
      if (this.board.isEmpty() && this.boothTicker) { clearInterval(this.boothTicker); this.boothTicker = null; }
      this.onChange();
    }, BOOTH_TICK_MS);
    this.boothTicker.unref?.();
  }

  private phoneReleased(releases: ReturnType<Switchboard["settle"]>): void {
    for (const rel of releases) {
      const l = this.lanes.get(rel.id as CharacterId);
      const spec = this.specFor(rel.phone);
      if (l) {
        l.booth = null; l.phone = null;
        if (l.working && (rel.reason === "maxHold" || rel.reason === "grace")) l.phoneLost = `The town took the ${spec?.name ?? rel.phone} from you (${rel.reason === "maxHold" ? `you had it ${this.device?.maxHoldMin ?? DEFAULT_MAX_HOLD_MIN} min` : "you were quiet while someone waited"}) and another lane may have put ITS build on it. You have a phone again now, but this command was NOT run: reinstall YOUR build first, then run it again.`;
        if (rel.reason === "maxHold") {
          l.note = `Handed the ${spec?.name ?? "phone"} over after ${this.device?.maxHoldMin ?? DEFAULT_MAX_HOLD_MIN} min`; l.noteAt = Date.now();
          this.persist();
        }
      }
      log("booth", `${rel.id} released the ${rel.phone} (${rel.reason})`, { queue: this.board.view().queue });
    }
    if (releases.length) this.onChange();
  }

  // Reserve light: Claude's usage windows are per ACCOUNT, not per character, so
  // every lane's rate_limit_event folds into this one town-wide reading.
  private fuelState: Fuel = EMPTY_FUEL;
  private warnedFor = 0; // resetsAt of the 5-hour window we already warned about
  /** The town-wide usage windows (for the street sign + /town). */
  fuel(): Fuel { return this.fuelState; }
  private takeFuelEvent(id: CharacterId, info: Record<string, any>): void {
    const ev = { type: String(info.rateLimitType || ""), status: String(info.status || ""), util: typeof info.utilization === "number" ? info.utilization : undefined, resetsAt: info.resetsAt, at: Date.now() };
    const prev = this.fuelState;
    const next = foldFuel(prev, ev);
    if (next === prev) return;
    this.fuelState = next;
    if (fuelWarnDue(prev, next, this.warnedFor) && next.fiveHour) {
      this.warnedFor = next.fiveHour.resetsAt;
      log("limit", `${id} reserve light ON`, { util: next.fiveHour.util, level: next.fiveHour.level, resetsAt: new Date(next.fiveHour.resetsAt).toISOString() });
      try { this.fuelOpts.onFuelWarning?.(next.fiveHour); } catch { /* never let a notifier break the lane */ }
    }
    if (this.fuelOpts.fuelFile) void fs.writeFile(this.fuelOpts.fuelFile, JSON.stringify({ fuel: this.fuelState, warnedFor: this.warnedFor }), "utf8").catch(() => {});
    this.onChange();
  }

  /** Persist each Character's past sessions AND current conversation so a
   *  close/reopen keeps everything (the live chat, not just old orders). */
  private persist(): void {
    const map: Record<string, PersistedLane> = { ...this.loaded };
    for (const [id, l] of this.lanes) {
      map[id] = {
        archive: l.archive,
        current: {
          conversation: l.conversation, sessionId: l.sessionId, lastPrompt: l.lastPrompt,
          baseSha: l.baseSha, servedTip: l.servedTip, served: l.served, sentBack: l.sentBack,
          taskStartedAt: l.taskStartedAt, taskTokens: l.taskTokens, stats: l.stats, limitedUntil: l.limitedUntil,
          note: l.note, noteAt: l.noteAt, handover: l.handover, handovers: l.handovers, stage: l.stage,
          pendingQuestion: l.pending?.question ?? (l.pendingChoice ? l.pendingChoice.ask.questions.map((q) => q.question).join(" · ") : null),
          journal: l.journal, night: l.night, nightSince: l.nightSince,
        },
      };
    }
    // Whole file or nothing, one save at a time, in order: written beside the
    // real file and renamed over it. A plain write empties the file first, so a
    // reader that came mid-save — a relaunch, or the app killed there — found
    // half a file and started with no conversations at all (the hand-over check
    // caught it 3 runs in 20); and two saves at once could land out of order.
    const json = JSON.stringify(map);
    const tmp = this.sessionsFile + ".tmp";
    this.persistChain = this.persistChain.then(async () => { await fs.writeFile(tmp, json, "utf8"); await fs.rename(tmp, this.sessionsFile); }).catch(() => {});
  }
  private persistChain: Promise<void> = Promise.resolve();

  lane(id: CharacterId): Lane {
    let l = this.lanes.get(id);
    if (!l) {
      const saved = this.loaded[id];
      const cur = saved?.current;
      l = this.lanes.set(id, {
        conversation: cur?.conversation ?? [], working: false, burned: false, paused: false,
        sessionId: cur?.sessionId ?? null, lastPrompt: cur?.lastPrompt ?? null,
        abort: null, cancelled: false, attempt: 0, starting: null, preparing: null, phoneCommands: new Map(),
        resumedSession: false, turnsThisSession: 0, lastCallCtx: 0,
        handover: cur?.handover ?? null, handovers: cur?.handovers ?? 0, stage: cur?.stage ?? null,
        noteAsk: null, sessionBaseCtx: 0, noteTry: 0, braked: false, breakTimer: null, afterNote: null,
        pump: null, sdkQuery: null, outstanding: 0, awaitingIdle: false, awaitSince: 0, idleAt: 0, helperFinishedAt: 0, idleTimer: null, jiraMoves: new Map(),
        activity: null, todos: [], taskStartedAt: cur?.taskStartedAt ?? 0, taskTokens: cur?.taskTokens ?? 0, beatAt: 0, lastBeatPush: 0, sessionLoop: null,
        pending: null, pendingChoice: null, watchdog: null, agents: new Map(), notified: new Set(),
        baseSha: cur?.baseSha ?? null, servedTip: cur?.servedTip ?? null,
        served: cur?.served ?? false, sentBack: cur?.sentBack ?? false, collision: false,
        archive: saved?.archive ?? [], viewing: null, viewReadOnly: true, askingPast: false,
        stats: { ...EMPTY_JOB_STATS, ...(cur?.stats ?? {}) }, phase: null, phaseSince: 0,
        lastAskAnsweredAt: 0, nudged: false,
        limitedUntil: cur?.limitedUntil ?? 0, limitTimer: null, limitSeen: null, spoke: false,
        note: cur?.note ?? null, noteAt: cur?.noteAt ?? 0,
        booth: null, phone: null, phoneLost: null, setupReport: null,
        turnStartedAt: Date.now(), shownPictures: new Set(), pictureEvidence: newEvidence(),
        waitSince: 0, night: cur?.night ?? false, nightSince: cur?.nightSince ?? 0, journal: Array.isArray(cur?.journal) ? cur!.journal! : [], recovery: 0, diagnosing: false,
      }).get(id)!;
      // Closed the app while waiting out a usage limit? Keep waiting — and keep
      // the promise to pick up by ourselves when it resets.
      if (l.limitedUntil > 0) { l.paused = true; this.scheduleLimitResume(id); }
    }
    return l;
  }

  /** Epoch ms Claude's usage limit resets for this character (0 = not limited). */
  limitedUntil(id: CharacterId): number { return this.lane(id).limitedUntil; }

  /** The working/waiting clocks: switch what's being counted, banking the time
   *  spent in the phase that just ended. Waiting = idle/asking/paused, i.e. the
   *  hours Maksym couldn't see on 25 Aug (4.2 h and 7.4 h per character). */
  private setPhase(l: Lane, phase: "working" | "waiting"): void {
    const now = Date.now();
    if (l.phase && l.phaseSince) {
      const dt = Math.max(0, now - l.phaseSince);
      if (l.phase === "working") l.stats.workingMs += dt; else l.stats.waitingMs += dt;
    }
    l.phase = phase; l.phaseSince = now;
  }

  conversationFor(id: CharacterId): ChatMessage[] { return this.lane(id).conversation; }
  isWorking(id: CharacterId): boolean { return this.lane(id).working; }
  /** How many characters are cooking right now (across all lanes). */
  workingCount(): number { let n = 0; for (const l of this.lanes.values()) if (l.working) n++; return n; }
  /** Names of the characters currently cooking (for a quit warning). */
  workingNames(): CharacterId[] { const out: CharacterId[] = []; for (const [id, l] of this.lanes) if (l.working) out.push(id); return out; }
  /** The character's current SDK session id (for `claude --resume`), or null. */
  sessionIdFor(id: CharacterId): string | null { return this.lane(id).sessionId; }
  /** Where a past order with this SDK session id sits in the archive (-1 = not
   *  there) — the phone's reply-to-continue finds an archived session by it. */
  pastIndexOf(id: CharacterId, sdkSessionId: string | null): number {
    if (!sdkSessionId) return -1;
    return this.lane(id).archive.findIndex((s) => s.sdkSessionId === sdkSessionId);
  }
  lastPromptFor(id: CharacterId): string | null { return this.lane(id).lastPrompt; }
  isBurned(id: CharacterId): boolean { return this.lane(id).burned; }
  isPaused(id: CharacterId): boolean { return this.lane(id).paused; }
  /** Did Claude answer in the current turn? (the wake scout's proof that the limit is off) */
  spoke(id: CharacterId): boolean { return this.lane(id).spoke; }
  // A pending question/permission only counts while there's a LIVE session
  // behind it (l.pump). A leftover pending with no session is stale — it can't be
  // answered into a dead session — so treat it as gone, or it shows a phantom
  // "waiting for you" with nothing to act on (Maksym's Pat bug).
  hasPendingAsk(id: CharacterId): boolean { const l = this.lane(id); return l.pending !== null && !!l.pump; }
  hasPendingChoice(id: CharacterId): boolean { const l = this.lane(id); return l.pendingChoice !== null && !!l.pump; }
  view(id: CharacterId): LaneView {
    const l = this.lane(id);
    const live = !!l.pump; // pending items are only real while the session is alive
    return {
      conversation: l.conversation, working: l.working, pendingAsk: live ? (l.pending?.question ?? null) : null,
      pendingChoice: live ? (l.pendingChoice?.ask ?? null) : null,
      burned: l.burned, paused: l.paused, served: l.served, sentBack: l.sentBack, collision: l.collision,
      agents: l.agents.size,
      agentNames: [...l.agents.values()],
      activity: l.activity,
      // The current job's title = its first instruction (same rule as Past orders).
      taskTitle: (() => {
        const firstYou = l.conversation.find((m) => m.from === "you" && m.text);
        return firstYou ? firstYou.text.replace(/\s+/g, " ").trim().slice(0, 80) : null;
      })(),
      todos: l.todos,
      taskStartedAt: l.taskStartedAt,
      taskTokens: l.taskTokens,
      beatAt: l.beatAt,
      limitedUntil: l.limitedUntil,
      // Stats with the CURRENT phase's elapsed time folded in, so the clocks tick.
      jobStats: (() => {
        const s = { ...l.stats };
        if (l.phase && l.phaseSince) {
          const dt = Math.max(0, Date.now() - l.phaseSince);
          if (l.phase === "working") s.workingMs += dt; else s.waitingMs += dt;
        }
        return s;
      })(),
      note: l.note, noteAt: l.noteAt,
      phaseSince: l.phaseSince,
      pastSessions: l.archive.map((s, i) => ({ index: i, title: s.title })),
      viewing: l.viewing != null && l.archive[l.viewing]
        ? { index: l.viewing, readOnly: l.viewReadOnly, messages: l.archive[l.viewing].messages, asking: l.askingPast }
        : null,
      booth: l.booth,
      phone: l.phone,
    };
  }

  /** On boot, a Character left mid-cook is paused (AD-11): offer Keep cooking.
   *  A character that was WAITING ON AN ANSWER when the app closed is mid-cook
   *  too: the question died with the session, so say which one was lost (before
   *  2026-11-06 he came back as plain idle — chat ending in tool runs, no offer,
   *  no process — and looked stuck). */
  markPaused(id: CharacterId, lastPrompt: string | null, lostQuestion?: string | null): void {
    const l = this.lane(id);
    l.paused = true; l.lastPrompt = lastPrompt; l.waitSince = Date.now();
    l.conversation.push({ from: "them", text: lostQuestion
      ? `I paused when you closed the app — I was waiting for your answer to: «${lostQuestion.slice(0, 160)}». Want me to keep cooking (I'll ask again if I still need it), or scrap it?`
      : "I paused when you closed the app. Want me to keep cooking, or scrap it?" });
  }

  /** The question the character was waiting on when the app last saved — read
   *  from disk, for the boot rule above. Null when he was not waiting. */
  lostQuestion(id: CharacterId): string | null {
    const q = this.loaded[id]?.current?.pendingQuestion;
    return q ? q : null;
  }

  /** A question or permission ask is going out: the character is Maksym's now,
   *  not "settling". The quiet-timer armed by the last turn's result must NOT
   *  ring "done" 12 s into the wait — it did (2026-11-06 11:55:20Z: a second
   *  bell and a "finished" summary while the question stood unanswered). */
  private stopSettling(l: Lane): void {
    l.awaitingIdle = false;
    if (l.idleTimer) { clearTimeout(l.idleTimer); l.idleTimer = null; }
  }

  /** The character's OWN model call arrived (a message with no parent tool —
   *  a helper's frames carry one) while the street shows him idle or done:
   *  he resumed by himself after the bell (a backgrounded helper that outlived
   *  the grace window re-invokes the main agent with no new order). Flip him
   *  back to working so the picture tells the truth and the next result settles
   *  and rings ONCE more, as a finish — not "idle while still cooking" then a
   *  surprise second bell (2026-11-06; the oldest Bikini bug). Returns true when
   *  it woke him. Never wakes a character who is waiting on Maksym (a question,
   *  a permission, a pause): those are real stops, not a lull. */
  wakeIfResumed(id: CharacterId, msg: { type?: string; parent_tool_use_id?: string | null }): boolean {
    const l = this.lane(id);
    if (l.working || l.awaitingIdle) return false;              // already shown as working
    if (l.noteAsk === "break") return false;                    // the silent pre-break note, not work
    if (l.pending || l.pendingChoice || l.paused || l.burned) return false; // a real stop
    if (msg.type !== "assistant" || msg.parent_tool_use_id) return false;  // only his own call
    l.working = true;
    l.activity = "back at it…";
    this.setPhase(l, "working");
    this.armWatchdog(id);
    void this.log.append({ type: "CharacterStateChanged", id, state: "working" });
    log("lane", `${id} resumed by himself after the bell — back to working`);
    this.onChange();
    return true;
  }

  async startJob(id: CharacterId, prompt: string, attachments?: Attachment[]): Promise<void> {
    const l = this.lane(id);
    // Any pending question/permission from the OLD job must be cleared, or it
    // leaks into the fresh job's window (Maksym's bug: Patrick's question
    // followed him into a brand-new Krabs job).
    if (l.pending) { const r = l.pending.resolve; l.pending = null; r(DENY); }
    if (l.pendingChoice) { const r = l.pendingChoice.resolve; l.pendingChoice = null; r("(cancelled — starting a new job)"); }
    this.attended(l);
    // A new Job starts a fresh conversation — end any live session and archive
    // the old one so it can be reopened later (FR-13; past-sessions follow-up).
    this.endSession(l);
    this.leaveBooth(id);
    this.clearWatchdog(l);
    const starting: NonNullable<Lane["starting"]> = [];
    l.starting = starting;
    if (l.conversation.length) {
      const firstYou = l.conversation.find((m) => m.from === "you");
      l.archive.push({
        title: (firstYou?.text || "a past order").replace(/\s+/g, " ").slice(0, 40),
        messages: l.conversation.slice(),
        sdkSessionId: l.sessionId,
        endedAt: Date.now(),
      });
    }
    l.viewing = null; // (nothing is being viewed, so the indices may shift)
    const pruned = pruneArchive(l.archive, Date.now());
    if (pruned.dropped) { l.archive = pruned.kept; log("lane", `${id} past orders`, { kept: pruned.kept.length, dropped: pruned.dropped, keepDays: ARCHIVE_KEEP_DAYS }); }
    this.persist();
    l.conversation = [{ from: "you", text: prompt, images: imageUrls(attachments), files: fileNames(attachments) }];
    l.sessionId = null; l.lastPrompt = prompt;
    l.todos = []; l.taskStartedAt = Date.now(); l.taskTokens = 0; // fresh job → fresh plan/timer/spend
    l.stats = { ...EMPTY_JOB_STATS }; l.phase = null; l.phaseSince = 0; l.nudged = false; l.lastAskAnsweredAt = 0;
    l.note = null; l.noteAt = 0; // a fresh order starts with a clean chalk line
    l.handover = null; l.handovers = 0; l.stage = null; // …and owes nothing to the last order's stages
    l.afterNote = null; // a new order replaces anything still queued
    this.clearLimit(l); // a new order never inherits an old limit hold
    l.phoneLost = null;
    l.working = true; l.paused = false; l.burned = false; l.cancelled = false;
    l.baseSha = null;
    l.servedTip = null; l.served = false; l.sentBack = false; l.collision = false;
    const [, baseSha] = await Promise.all([
      this.log.append({ type: "JobHandedOut", id, prompt }),
      headSha(this.projectPath).catch(() => null),
    ]);
    if (l.starting !== starting) return;
    l.baseSha = baseSha;
    this.onCue(id, "start"); // first order of this session
    await this.send(id, prompt, false, attachments);
    while (l.starting === starting && starting.length) {
      const next = starting.shift()!;
      await this.send(id, next.text, false, next.attachments);
    }
    if (l.starting === starting) l.starting = null;
  }

  /** A follow-up. If a live session is running, the message is INJECTED into it
   *  (drives the character while it works, like the terminal) — never a second
   *  parallel turn. If idle, it wakes the session back up (resuming context). */
  async followUp(id: CharacterId, prompt: string, attachments?: Attachment[]): Promise<void> {
    const l = this.lane(id);
    l.conversation.push({ from: "you", text: prompt, images: imageUrls(attachments), files: fileNames(attachments) });
    l.burned = false;
    this.attended(l);
    this.onChange();
    if (l.starting) { l.starting.push({ text: prompt, attachments }); return; }
    void this.send(id, prompt, false, attachments);
  }

  /** Try again / Keep cooking after a burn: wake the session and tell it to
   *  carry on where it left off (resumes context — never replays the first
   *  prompt from scratch). */
  async retry(id: CharacterId, by: "maksym" | "night" = "maksym"): Promise<void> {
    const l = this.lane(id);
    l.spoke = false; // before send() gets to it — a wake scout is read from the next tick on
    if (by === "maksym") this.attended(l); else l.waitSince = 0;
    // Waiting out Claude's usage limit and Maksym presses Try again anyway? His
    // call — the reset clock can be conservative. Drop the hold and try; if the
    // limit is still on, the turn ends with the limit error and we park again
    // with the freshly reported reset time (one cold re-read, no loop).
    if (l.limitedUntil > Date.now()) {
      log("limit", `${id} retry during limit hold — trying now anyway`, { resetsAt: new Date(l.limitedUntil).toISOString() });
      this.clearLimit(l);
      l.burned = false; l.paused = false;
      l.conversation.push({ from: "you", text: "Try again now." });
      l.conversation.push({ from: "them", text: "🔁 Trying now — if Claude's limit is still on, I'll wait it out again with the new reset time.", tool: true });
      this.onChange();
      void this.send(id, "Continue from where you left off and finish what you were doing.", false);
      return;
    }
    this.clearLimit(l);
    l.burned = false; l.paused = false;
    if (by === "maksym") l.conversation.push({ from: "you", text: "Keep going — pick up where you left off." });
    this.onChange();
    void this.send(id, "Continue from where you left off and finish what you were doing.", false);
  }

  // ───────────── Sleep mode (domain/sleep.ts) ─────────────
  /** The moon button: on for every lane of this town. */
  private moon = false;
  private sleepTicker: ReturnType<typeof setInterval> | null = null;
  /** Nobody will answer this lane right now: the moon is on, or one of its
   *  questions already went the night way and Maksym has not talked to it since. */
  private unattended(l: Lane): boolean { return this.moon || l.night; }
  /** Maksym talked to this lane: it is his again (what it wrote down stays for the page). */
  private attended(l: Lane): void { l.night = false; l.waitSince = 0; l.recovery = 0; l.diagnosing = false; }
  private nightLog(l: Lane, e: NightEntry | NightEntry[]): void {
    if (!l.nightSince) l.nightSince = Date.now();
    l.journal = l.journal.concat(e);
  }
  private nightDid(l: Lane, text: string): void {
    if (!l.nightSince) l.nightSince = Date.now();
    l.journal = addDid(l.journal, text, Date.now());
  }
  isMoon(): boolean { return this.moon; }
  /** Switch sleep mode for this town. On: an error Maksym already saw and left
   *  is his to look at — it is not retried behind his back; everything else
   *  that waits (questions, approvals, check-ins) is carried on at once. */
  setMoon(on: boolean): void {
    if (this.moon === on) return;
    this.moon = on;
    log("sleep", on ? "sleep mode on" : "sleep mode off", { town: this.projectPath });
    if (on) {
      for (const l of this.lanes.values()) if (l.burned) l.recovery = 3;
      this.armSleepTicker();
      this.sleepTick();
    }
  }
  private armSleepTicker(): void {
    if (this.sleepTicker) return;
    this.sleepTicker = setInterval(() => {
      this.sleepTick();
      // Nothing left that the night could carry on → stop ticking.
      let need = this.moon;
      for (const l of this.lanes.values()) if (l.night || ((l.pendingChoice || l.pending) && l.pump)) need = true;
      if (!need && this.sleepTicker) { clearInterval(this.sleepTicker); this.sleepTicker = null; }
    }, SLEEP_TICK_MS);
    (this.sleepTicker as any).unref?.();
  }
  private sleepSoon(): void { this.armSleepTicker(); const t = setTimeout(() => this.sleepTick(), 50); (t as any).unref?.(); }
  /** What the night would do for one lane now (also read by the check script). */
  sleepActionFor(id: CharacterId, now = Date.now()): SleepAction {
    const l = this.lane(id);
    const live = !!l.pump;
    return sleepStep({
      working: l.working, asking: live && l.pendingChoice !== null, permission: live && l.pending !== null,
      paused: l.paused, burned: l.burned, limited: l.limitedUntil > 0, waitSince: l.waitSince, night: l.night, recovery: l.recovery,
    }, this.moon, now);
  }
  /** Look at every lane and carry on what sleep mode covers. */
  sleepTick(now = Date.now()): void {
    for (const id of [...this.lanes.keys()]) {
      const act = this.sleepActionFor(id, now);
      if (act !== "none") void this.sleepAct(id, act);
    }
  }
  private async sleepAct(id: CharacterId, act: SleepAction): Promise<void> {
    const l = this.lane(id);
    const now = Date.now();
    const why: "moon" | "away" = this.moon ? "moon" : "away";
    if (!this.moon) l.night = true; // auto-away: on its own until Maksym talks to it again
    log("sleep", `${id} → ${act}`, { why, recovery: l.recovery });
    if (act === "answer") {
      const pc = l.pendingChoice; if (!pc) return;
      l.pendingChoice = null;
      this.nightLog(l, openEntries(pc.ask.questions.map((q) => q.question), now));
      l.conversation.push({ from: "them", text: why === "moon"
        ? "🌙 You're asleep, so I'm not waiting — I take my own default where there is a sensible one, write it down, and park what only you can decide."
        : "🌙 No answer for 20 minutes, so I'm not waiting — I take my own default where there is a sensible one, write it down, and park what only you can decide.", tool: true });
      l.working = true; l.waitSince = 0;
      this.setPhase(l, "working");
      await this.log.append({ type: "CharacterStateChanged", id, state: "working" });
      this.armWatchdog(id);
      this.persist(); this.onChange();
      pc.resolve(askReply(pc.ask.questions.length, why));
    } else if (act === "deny") {
      const p = l.pending; if (!p) return;
      l.pending = null;
      this.nightLog(l, { at: now, kind: "held", text: `Needed your OK and did not get it: ${p.question.replace(/\s+/g, " ").slice(0, 200)}` });
      l.working = true; l.waitSince = 0;
      this.setPhase(l, "working");
      await this.log.append({ type: "PermissionAnswered", id, allow: false });
      await this.log.append({ type: "CharacterStateChanged", id, state: "working" });
      this.armWatchdog(id);
      this.persist(); this.onChange();
      p.resolve({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: PERMISSION_REFUSAL } });
    } else if (act === "cook") {
      this.nightLog(l, { at: now, kind: "auto", text: "Paused to check in after a long run — the town said \"keep cooking\" for you." });
      l.conversation.push({ from: "them", text: "🌙 Check-in answered for you: keep cooking.", tool: true });
      await this.retry(id, "night");
    } else if (act === "retry") {
      l.recovery = 1;
      this.nightLog(l, { at: now, kind: "auto", text: "Tried again once after the error." });
      l.conversation.push({ from: "them", text: "🌙 Trying once more by myself.", tool: true });
      await this.retry(id, "night");
    } else if (act === "diagnose") {
      l.recovery = 2; l.diagnosing = true;
      this.nightLog(l, { at: now, kind: "auto", text: "The retry failed too — ran one read-only look at what is wrong instead of a third try." });
      this.clearLimit(l);
      l.burned = false; l.paused = false; l.waitSince = 0; l.spoke = false;
      l.conversation.push({ from: "them", text: "🌙 That failed twice. No third try — I take one read-only look at what is wrong and write it down for you.", tool: true });
      this.persist(); this.onChange();
      void this.send(id, DIAGNOSIS_PROMPT, false);
    } else if (act === "stop") {
      l.recovery = 3; l.diagnosing = false;
      this.nightLog(l, { at: now, kind: "auto", text: "Stopped: it failed again after the retry and the look at what is wrong. Nothing more was tried — it waits for you." });
      l.conversation.push({ from: "them", text: "🌙 I stopped here: one retry and one look at what is wrong are spent. I wait for you.", tool: true });
      this.persist(); this.onChange();
      if (!this.moon) this.onCue(id, "ready"); // away, not asleep → he may be near: ring
    }
  }
  /** How many lanes have something written down for a morning page. */
  nightCount(): number { return this.nightIds().length; }
  nightIds(): CharacterId[] {
    // A page saved before a relaunch is owed even when nothing has looked at that lane yet.
    for (const [id, pl] of Object.entries(this.loaded)) if (pl.current?.journal?.length && !this.lanes.has(id as CharacterId)) this.lane(id as CharacterId);
    const out: CharacterId[] = [];
    for (const [id, l] of this.lanes) if (l.journal.length) out.push(id);
    return out;
  }
  /** Hand over one character's morning page: the page is returned, written into
   *  its chat as one bubble, and the journal starts empty again. Null when it
   *  did nothing on its own. */
  takeMorning(id: CharacterId, who: { townName: string; name: string }): MorningPage | null {
    const l = this.lane(id);
    if (!l.journal.length) { l.night = false; return null; }
    const page = morningPage({ town: this.projectPath, townName: who.townName, id, name: who.name }, l.journal, l.nightSince, Date.now());
    l.conversation.push({ from: "them", text: morningBubble(page) });
    l.journal = []; l.night = false; l.nightSince = 0;
    this.persist(); this.onChange();
    return page;
  }

  /** Forget a usage-limit hold (new order, scrap, cancel, or the limit reset). */
  private clearLimit(l: Lane): void {
    l.limitedUntil = 0; l.limitSeen = null;
    if (l.limitTimer) { clearTimeout(l.limitTimer); l.limitTimer = null; }
  }

  /** Claude's usage limit is used up. NOT a burn: pause with the honest reason
   *  and the reset time, hold the session's place, and come back by ourselves.
   *  (Before: "something went wrong — try again", and each Try again cold-
   *  resumed the whole conversation only to fail again.) */
  private async pauseForLimit(id: CharacterId, seen: { resetsAt: number; text: string }): Promise<void> {
    const l = this.lane(id);
    const resetsAt = seen.resetsAt > Date.now() ? seen.resetsAt : Date.now() + LIMIT_FALLBACK_MS;
    this.recordAccountLimit(l, resetsAt);
    l.limitSeen = null;
    l.limitedUntil = resetsAt;
    l.stats.limitHits++;
    this.endSession(l);
    const attempt = l.attempt;
    l.paused = true; l.burned = false; l.working = false; l.activity = null; l.agents.clear();
    this.clearWatchdog(l);
    this.setPhase(l, "waiting");
    this.leaveBooth(id); // a limit hold hands the phone over
    l.conversation.push({ from: "them", text: `⏳ Claude's usage limit is used up for now — it resets at ${fmtClock(resetsAt)}. I'm holding my place and will pick up again by myself right after; nothing is lost. (Scrap it if you'd rather drop this order.)` });
    log("limit", `${id} paused — usage limit`, { resetsAt: new Date(resetsAt).toISOString(), hits: l.stats.limitHits, seen: seen.text.slice(0, 80) });
    this.scheduleLimitResume(id);
    this.persist();
    await this.log.append({ type: "CharacterStateChanged", id, state: "calling" });
    if (l.attempt !== attempt) return;
    this.onCue(id, "ready"); // so the phone hears about it (main.ts words it as a limit, not a snag)
    this.onChange();
  }

  private recordAccountLimit(probe: Lane, resetsAt: number): void {
    if (resetsAt <= Date.now()) resetsAt = Date.now() + LIMIT_FALLBACK_MS;
    // The account limit applies across towns. Store the new deadline on the
    // other parked lanes so they keep waiting even if the app closes.
    autoResumeAfter = Math.max(autoResumeAfter, resetsAt + LIMIT_RESUME_SLACK_MS);
    for (const manager of MANAGERS) manager.deferLimitHolds(probe, resetsAt);
  }

  private deferLimitHolds(probe: Lane, resetsAt: number): void {
    let changed = false;
    for (const [id, l] of this.lanes) {
      if (l === probe || !l.paused || !l.limitedUntil || l.limitedUntil >= resetsAt) continue;
      l.limitedUntil = resetsAt;
      this.scheduleLimitResume(id);
      changed = true;
    }
    if (changed) { this.persist(); this.onChange(); }
  }

  /** Arm the auto-resume for a limit hold: a beat after the reset, carry on.
   *  Belt AND braces: a one-shot timer plus a 30 s sweep (`limitSweep`) — macOS
   *  throttles a backgrounded app's long timers (App Nap), which made the first
   *  live resume fire 9 minutes late on 25 Aug; short periodic checks don't drift. */
  private scheduleLimitResume(id: CharacterId): void {
    const l = this.lane(id);
    if (l.limitTimer) clearTimeout(l.limitTimer);
    const delay = Math.min(2_147_483_647, Math.max(15_000, l.limitedUntil - Date.now() + LIMIT_RESUME_SLACK_MS));
    l.limitTimer = setTimeout(() => { l.limitTimer = null; this.resumeAfterLimit(id); }, delay);
    l.limitTimer.unref?.();
    if (!this.limitSweep) {
      this.limitSweep = setInterval(() => {
        let anyHeld = false;
        for (const [cid, ln] of this.lanes) {
          if (!ln.paused || !ln.limitedUntil) continue;
          anyHeld = true;
          if (Date.now() >= ln.limitedUntil + LIMIT_RESUME_SLACK_MS) this.resumeAfterLimit(cid);
        }
        if (!anyHeld && this.limitSweep) { clearInterval(this.limitSweep); this.limitSweep = null; }
      }, 30_000);
      this.limitSweep.unref?.();
    }
  }
  private limitSweep: ReturnType<typeof setInterval> | null = null;

  /** The limit has reset → carry on where we left off. Idempotent. */
  private resumeAfterLimit(id: CharacterId): void {
    const l = this.lane(id);
    if (!l.paused || !l.limitedUntil || l.working || l.pending || l.pendingChoice) return;
    const now = Date.now();
    const probe = limitProbe;
    const current = probe && probe.lane.attempt === probe.attempt ? probe : null;
    const verdict = current ? scoutVerdict(current.lane, now - current.since) : "gone";
    if (now < Math.max(l.limitedUntil + LIMIT_RESUME_SLACK_MS, autoResumeAfter) || verdict === "waiting") {
      if (!l.limitTimer) this.scheduleLimitResume(id);
      return;
    }
    autoResumeAfter = now + AUTO_RESUME_GAP_MS;
    this.clearLimit(l);
    l.paused = false;
    l.spoke = false;
    l.conversation.push({ from: "them", text: "🔔 Claude's limit has reset — picking up right where I left off." });
    log("limit", `${id} limit reset — resuming`);
    this.onChange();
    void this.send(id, "Continue from where you left off and finish what you were doing.", false);
    limitProbe = { lane: l, attempt: l.attempt, since: now };
  }

  /** Once per job: when an order has grown long/heavy, say so in chat and point
   *  at the fix (next task = NEW order). Informational — no chime, no pause. */
  private maybeNudge(id: CharacterId, ctx: number): void {
    const l = this.lane(id);
    if (l.nudged || !l.taskStartedAt) return;
    const hours = (Date.now() - l.taskStartedAt) / 3_600_000;
    const why: string[] = [];
    if (ctx >= NUDGE_CTX_TOKENS) why.push(`my memory for this order is up to ${Math.round(ctx / 1000)}k tokens`);
    if (hours >= NUDGE_HOURS) why.push(`it's been running ${Math.floor(hours)} hours`);
    if (l.taskTokens >= NUDGE_OUT_TOKENS) why.push(`I've written ${(l.taskTokens / 1e6).toFixed(1)}M tokens`);
    if (!why.length) return;
    l.nudged = true;
    const helpers = l.stats.helpers ? `, with ${l.stats.helpers} helpers called in so far` : "";
    l.conversation.push({ from: "them", text: `🧭 Heads-up from the kitchen: ${why.join(", ")}${helpers}. Long orders get slower and pricier with every step — the whole conversation is re-read each turn, and that's what runs into Claude's limit. When this piece lands, hand the next task out as a NEW order (fresh start) instead of adding it here.` });
    log("lane", `${id} long-order nudge`, { ctx, hours: hours.toFixed(1), out: l.taskTokens, helpers: l.stats.helpers });
  }

  /** Deliver a user message to the character's live session, starting (or
   *  resuming) the session if one isn't already running. Single-flight: there is
   *  only ever ONE session per character, so messages queue/inject in order. */
  private async send(id: CharacterId, text: string, fresh: boolean, attachments?: Attachment[]): Promise<void> {
    const l = this.lane(id);
    const pendingWorkspace = l.pump && !l.pump.closed() ? l.preparing : null;
    // Idle = between messages: not mid-turn and not in the quiet wait after one.
    const busy = l.working || l.awaitingIdle;
    if (l.breakTimer) { clearTimeout(l.breakTimer); l.breakTimer = null; } // he is back before the break note
    // A pre-break note is being written right now: this message waits for it and
    // then opens the fresh session (or, if no note came, joins the old one).
    if (l.noteAsk === "break") {
      const a = l.afterNote;
      l.afterNote = a ? { text: `${a.text}\n\n${text}`, attachments: [...(a.attachments || []), ...(attachments || [])] } : { text, attachments };
      l.working = true; l.activity = "getting started…"; l.beatAt = Date.now(); l.turnStartedAt = Date.now();
      this.setPhase(l, "working");
      await this.log.append({ type: "CharacterStateChanged", id, state: "working" });
      this.onChange();
      return;
    }
    if (l.handover) {
      // A finished stage left a hand-over. Idle → this message opens the fresh
      // session. Busy → the message joins the running turn, which makes the
      // hand-over stale (it was written before this exchange): drop it; the
      // character calls stage_done again when the stage really ends.
      // A town-asked (memory) note written at a turn's end is not stale in the
      // quiet wait after it: nothing of that session is still running.
      const settled = l.handover.kind === "memory" && l.outstanding === 0 && l.agents.size === 0 && !l.noteAsk;
      if (!busy || settled) return this.startNextStage(id, text, attachments);
      log("handover", `${id} hand-over dropped — a message arrived mid-turn`, { stage: l.handover.stage });
      l.handover = null;
    }
    // A big session that carries on is compacted first — only ever between messages.
    const compact = !fresh && compactDue({ ctx: l.lastCallCtx || l.stats.ctxTokens || 0, busy, continuing: !!l.sessionId, handoverPending: false });
    if (!l.pump || l.pump.closed()) {
      // No live session → open one. Resume the prior session unless this is a
      // brand-new job (fresh), so context carries across follow-ups and restarts.
      // Whatever the previous session held or waited for at the booth is dropped
      // HERE, before the replacement exists — so a superseded session's shutdown
      // (its catch/finally) can never take the phone away from its successor.
      this.leaveBooth(id);
      const resume = !fresh && !!l.sessionId;
      l.attempt++;
      l.pump = makePump();
      l.abort = new AbortController();
      l.phoneCommands = new Map();
      l.sessionLoop = this.runSession(id, l.pump, resume, l.abort, l.phoneCommands);
    }
    const pump = l.pump;
    const abort = l.abort;
    l.outstanding++;
    l.working = true; l.burned = false; l.paused = false; l.cancelled = false; l.awaitingIdle = false;
    l.limitSeen = null; // a fresh turn starts with a clean slate (no stale limit flag from an old turn)
    l.spoke = false;
    this.setPhase(l, "working");
    if (l.idleTimer) { clearTimeout(l.idleTimer); l.idleTimer = null; }
    // Reset the heartbeat to NOW so the "working" strip counts from THIS message,
    // not from the character's last activity (which could be minutes ago after it
    // finished a prior task) — otherwise it instantly shows a stale "no update for
    // 110s" the moment you send, which looks stuck but isn't.
    l.beatAt = Date.now();
    l.turnStartedAt = Date.now();
    l.pictureEvidence = newEvidence();
    l.activity = "getting started…";
    // Turn attachments into image content blocks (inline vision) + saved files
    // (referenced by path so the character opens them with its tools — works for
    // ANY file type: PDFs, logs, CSVs, code, etc.).
    const { blocks, textSuffix } = await this.prepareAttachments(id, attachments);
    if (pendingWorkspace) await pendingWorkspace.catch(() => {});
    if (l.pump !== pump || abort?.signal.aborted || pump.closed()) return;
    if (compact) {
      const ctx = l.lastCallCtx || l.stats.ctxTokens || 0;
      log("handover", `${id} compacting before the next message`, { ctx });
      l.conversation.push({ from: "them", text: `🧹 My memory for this order had grown to ${Math.round(ctx / 1000)}k tokens — tidying it into a summary first, so the next steps are cheaper. Nothing is lost.`, tool: true });
      pump.push(COMPACT_COMMAND);
      l.outstanding++; // the compaction answers with a result of its own
    }
    pump.push(text + textSuffix, blocks);
    this.armWatchdog(id);
    // AWAIT the state event before pushing a snapshot — the event log persists
    // asynchronously, so a fire-and-forget append would let the snapshot render
    // the OLD state (street icon stuck on idle while the chat is actually
    // working). Awaiting keeps the street icon in sync with the session.
    await this.log.append({ type: "CharacterStateChanged", id, state: "working" });
    if (l.pump === pump) this.onChange();
  }

  /** A stage ended with a hand-over → close that session and open a fresh one
   *  whose first message is the hand-over (plus whatever Maksym just said).
   *  Called only between messages: from the turn's own result, or from send()
   *  when the character is idle. The order, its chat and its meter carry on. */
  private async startNextStage(id: CharacterId, said?: string, attachments?: Attachment[]): Promise<void> {
    const l = this.lane(id);
    const h = l.handover;
    if (!h) return;
    // A town-asked (memory) hand-over keeps the stage and its model; it is not
    // one of the order's stage hand-overs (MAX_HANDOVERS_PER_ORDER).
    const memory = h.kind === "memory";
    l.handover = null; if (!memory) l.handovers++;
    const before = l.lastCallCtx || l.stats.ctxTokens || 0;
    this.endSession(l);
    l.sessionId = null; l.lastCallCtx = 0; l.stats.ctxTokens = 0; l.nudged = false;
    if (!memory) l.stage = nextStage(h.stage);
    const on = stageModelKind(l.stage) === "routine" ? "Sonnet (routine work)" : "Opus (decisions)";
    l.conversation.push({ from: "them", text: memory
      ? `📒 My memory for this order had grown to ${Math.round(before / 1000)}k tokens — carrying on with a clean memory from my own hand-over. Next: ${h.next}`
      : `📒 The ${h.stage} stage is done — starting the next one with a clean memory (was ${Math.round(before / 1000)}k tokens), on ${on}. Next: ${h.next}`, tool: true });
    log("handover", memory ? `${id} fresh session — town-asked hand-over` : `${id} fresh session after ${h.stage}`, { stage: l.stage, model: modelForStage(l.stage), ctxBefore: before, handovers: l.handovers, chars: h.text.length, withMessage: !!said, kind: h.kind ?? "stage" });
    this.persist();
    await this.send(id, handoverMessage(h, l.lastPrompt, said), true, attachments);
  }


  // ───────────── The town's own hand-over (domain/handover.ts) ─────────────
  /** Ask the live session for a clean_memory note, as a message the chat never
   *  shows. "turn": right after a turn ended on a big session (he stays shown
   *  working for those seconds); "break": silently, while he is idle. */
  private askForNote(id: CharacterId, kind: "turn" | "break"): boolean {
    const l = this.lane(id);
    if (!l.pump || l.pump.closed() || l.noteAsk) return false;
    l.noteAsk = kind; l.outstanding++;
    if (kind === "turn") l.activity = "tidying my memory…";
    log("handover", `${id} town asks for a hand-over`, { kind, ctx: l.lastCallCtx || l.stats.ctxTokens || 0, base: l.sessionBaseCtx, lastTry: l.noteTry });
    l.pump.push(NOTE_REQUEST);
    return true;
  }
  /** Idle long enough on a big live session → the note is written now, while
   *  the prompt cache is still warm. Returns true when it asked. */
  breakTick(id: CharacterId, now = Date.now()): boolean {
    const l = this.lane(id);
    if (REVIEWER_IDS.has(id)) return false;
    const due = breakNoteDue({
      ctx: l.lastCallCtx || l.stats.ctxTokens || 0, idleMs: l.idleAt ? now - l.idleAt : 0,
      live: !!l.pump && !l.pump.closed(), busy: l.working || l.awaitingIdle, handoverPending: !!l.handover,
      noteAsked: !!l.noteAsk, waitingOnMaksym: !!(l.pending || l.pendingChoice) || l.paused || l.burned,
    });
    return due && this.askForNote(id, "break");
  }
  private armBreakNote(id: CharacterId): void {
    const l = this.lane(id);
    if (l.breakTimer) clearTimeout(l.breakTimer);
    l.breakTimer = null;
    if (REVIEWER_IDS.has(id)) return;
    l.breakTimer = setTimeout(() => { l.breakTimer = null; this.breakTick(id); }, BREAK_IDLE_MS + 1000);
    (l.breakTimer as any).unref?.();
  }
  /** The pre-break note's turn ended (with or without a note). A message that
   *  came meanwhile now opens the fresh session — or joins the old one. */
  private async finishBreakNote(id: CharacterId): Promise<void> {
    const l = this.lane(id);
    const held = l.afterNote; l.afterNote = null;
    if (!held) { this.onChange(); return; }
    if (l.handover) return this.startNextStage(id, held.text, held.attachments);
    return this.send(id, held.text, false, held.attachments);
  }

  /** Prepare a message's attachments: images become inline vision blocks (the
   *  character sees them directly); every OTHER file is written into the lane's
   *  `.bikini-attachments/` folder and its path referenced in the text, so the
   *  character opens it with its own tools (Read/Bash) — works for ANY file:
   *  PDFs, logs, CSVs, code, spreadsheets, etc. */
  private async prepareAttachments(id: CharacterId, atts?: Attachment[], imagesAsFiles = false): Promise<{ blocks: any[]; textSuffix: string }> {
    if (!atts || !atts.length) return { blocks: [], textSuffix: "" };
    const blocks: any[] = [];
    // Images normally become inline vision blocks. But when the destination is a
    // text-only slot (a tool answer to ask_maksym), `imagesAsFiles` saves them to
    // disk like any other file and references them by path instead.
    if (!imagesAsFiles) {
      for (const a of atts) {
        if (isImageType(a.mediaType)) {
          blocks.push({ type: "image", source: { type: "base64", media_type: a.mediaType, data: a.data } });
        }
      }
    }
    const others = imagesAsFiles ? atts : atts.filter((a) => !isImageType(a.mediaType));
    const savedPaths = await this.writeAttachmentFiles(id, others);
    const textSuffix = savedPaths.length
      ? `\n\nI've attached ${savedPaths.length} file(s) for you to open and use:\n` + savedPaths.map((p) => `- ${p}`).join("\n")
      : "";
    return { blocks, textSuffix };
  }

  /** Write attachments into the lane's `.bikini-attachments/` folder; return
   *  their absolute paths. Shared by SDK chats and terminal chars. */
  private async writeAttachmentFiles(id: CharacterId, atts: Attachment[]): Promise<string[]> {
    if (!atts.length) return [];
    const saved: string[] = [];
    try {
      const wt = await this.worktreeFor(id);
      const dir = path.join(wt, ".bikini-attachments");
      await fs.mkdir(dir, { recursive: true });
      const batch = await fs.mkdtemp(path.join(dir, "message-"));
      let i = 0;
      for (const a of atts) {
        const base = (a.name || "file").replace(/[^\w.\-]+/g, "_").slice(-80) || "file";
        const full = path.join(batch, `${i++}-${base}`);
        await fs.writeFile(full, Buffer.from(a.data, "base64"));
        saved.push(full);
      }
    } catch (e) {
      log("lane", `${id} attachment save failed`, { error: String(e).slice(0, 120) });
    }
    return saved;
  }

  /** Save attachments and return their paths — for TERMINAL characters (squid),
   *  which have no chat message to embed files in, so they receive them by path
   *  typed into the terminal. Images included (Claude reads them from disk). */
  async saveAttachments(id: CharacterId, atts?: Attachment[]): Promise<string[]> {
    return this.writeAttachmentFiles(id, atts || []);
  }

  /** Tear down a character's live session (scrap, new job, or shutdown). */
  private endSession(l: Lane): void {
    const { abort, sdkQuery, phoneCommands } = l;
    l.attempt++;
    l.starting = null;
    if (l.pump && !l.pump.closed()) l.pump.end();
    l.pump = null; l.abort = null; l.sdkQuery = null; l.outstanding = 0; l.awaitingIdle = false;
    if (l.pending) { l.pending.resolve(DENY); l.pending = null; }
    if (l.pendingChoice) { l.pendingChoice.resolve("(cancelled — no answer)"); l.pendingChoice = null; }
    if (phoneCommands.size && sdkQuery?.interrupt) {
      // Ask the SDK to stop the tool before closing its transport. Abort alone
      // does not prove the command stopped. A failed receipt leaves the lease
      // with the command until a completion/failure hook arrives.
      const unconfirmed = () => this.warnUnconfirmedPhoneStop(phoneCommands);
      const timeout = setTimeout(() => { unconfirmed(); abort?.abort(); }, 10_000);
      timeout.unref?.();
      void Promise.resolve().then(() => sdkQuery.interrupt()).then(() => {
        abort?.abort();
        for (const finish of phoneCommands.values()) finish();
      }, unconfirmed).finally(() => { clearTimeout(timeout); abort?.abort(); });
    } else {
      this.warnUnconfirmedPhoneStop(phoneCommands);
      abort?.abort();
    }
    if (l.idleTimer) { clearTimeout(l.idleTimer); l.idleTimer = null; }
    // Whatever the town's hand-over knew was about this session.
    l.noteAsk = null; l.sessionBaseCtx = 0; l.noteTry = 0; l.braked = false;
    if (l.breakTimer) { clearTimeout(l.breakTimer); l.breakTimer = null; }
  }

  private warnUnconfirmedPhoneStop(commands: Lane["phoneCommands"]): void {
    if (!commands.size || this.unconfirmedPhoneStop === commands) return;
    this.unconfirmedPhoneStop = commands;
    log("booth", "phone still reserved — SDK did not confirm command stop", { holder: this.board.testing(), commands: commands.size });
    this.onChange();
  }

  /** Scrap a burned/paused order → back to Idle. Ends the live session. */
  async scrap(id: CharacterId): Promise<void> {
    const l = this.lane(id);
    l.cancelled = true;
    this.endSession(l);
    this.clearLimit(l);
    l.burned = false; l.paused = false; l.working = false;
    this.clearWatchdog(l);
    this.setPhase(l, "waiting");
    this.leaveBooth(id); // scrapped → off the phone, out of the queue
    this.parkAfterAttempt(id);
    l.note = null; l.noteAt = 0; // nothing to report about a scrapped order
    l.handover = null; l.stage = null; // …and no stage to hand over
    l.afterNote = null;
    l.conversation.push({ from: "them", text: "Scrapped. That order's off the books." });
    await this.log.append({ type: "CharacterStateChanged", id, state: "idle" });
    this.persist();
    this.onChange();
  }

  /** Cancel/stop cooking (FR-14): stop everything the character is doing right
   *  now. Ends the whole live session so nothing keeps writing (fixes the
   *  "I said stop but it kept going" bug — there are no parallel turns to miss). */
  async cancel(id: CharacterId): Promise<void> {
    const l = this.lane(id);
    if (l.pending) { const r = l.pending.resolve; l.pending = null; r(DENY); }
    if (l.pendingChoice) { const r = l.pendingChoice.resolve; l.pendingChoice = null; r("(cancelled — no answer)"); }
    l.afterNote = null;
    if (!l.working && !l.pump) return;
    l.cancelled = true;
    this.endSession(l);
    this.clearLimit(l);
    l.working = false;
    this.clearWatchdog(l);
    this.setPhase(l, "waiting");
    this.leaveBooth(id); // cancelled → off the phone, out of the queue
    this.parkAfterAttempt(id);
    l.conversation.push({ from: "them", text: "Okay — I stopped. Nothing was left half-done." });
    await this.log.append({ type: "CharacterStateChanged", id, state: "idle" });
    this.persist();
    this.onChange();
  }

  /** The Notebook's catch-up: every conversation the town holds (archived and
   *  current, every character) as plain records, so main can find what was
   *  said when a ticket was finished. Read-only. */
  conversations(): { characterId: CharacterId; name: string; title: string; messages: ChatMessage[] }[] {
    const out: { characterId: CharacterId; name: string; title: string; messages: ChatMessage[] }[] = [];
    for (const [id, l] of this.lanes) {
      const name = ROSTER.find((r) => r.id === id)?.name ?? id;
      for (const a of l.archive) out.push({ characterId: id, name, title: a.title || "", messages: a.messages || [] });
      if (l.conversation.length) out.push({ characterId: id, name, title: l.lastPrompt || "", messages: l.conversation });
    }
    return out;
  }

  /** The Notebook: read the character's own Jira calls. The moves offered for
   *  a ticket are remembered (id → name); a move that reached review (by its
   *  name, or by the ticket's column when the town has a Jira token and the
   *  name is unknown) makes the line owed and returns the ask for the model. */
  private async jiraMoveSeen(id: CharacterId, l: Lane, toolName: string, toolInput: unknown, toolResponse: unknown, current: () => boolean): Promise<string | null> {
    if (!this.notebook) return null;
    const offered = jiraTransitionsOf(toolName, toolInput, toolResponse);
    if (offered) { l.jiraMoves.set(offered.key, { ...(l.jiraMoves.get(offered.key) || {}), ...offered.names }); return null; }
    const move = jiraMoveOf(toolName, toolInput);
    if (!move) return null;
    const resp = (toolResponse && typeof toolResponse === "object" ? toolResponse : {}) as Record<string, unknown>;
    if (resp.isError === true || resp.is_error === true) return null; // the move itself failed
    if (this.notebook.hasLine(move.key)) return null;
    const name = move.transitionId ? l.jiraMoves.get(move.key)?.[move.transitionId] ?? null : null;
    let reached = name ? reachedReview(name) : null;
    if (reached === null) { const col = await this.notebook.statusOf(move.key); reached = col ? reachedReview(col) : null; log("lane", `${id} notebook: move name unknown, asked Jira`, { key: move.key, column: col }); }
    if (!current() || !reached) return null;
    this.notebook.pending(move.key, id);
    return nudgeText(move.key);
  }

  /** Land a finished Job's work in the Project (AD-5), serialized so two
   *  serves never race. Sets served / collision and narrates the outcome. */
  private integrate(id: CharacterId, strategy?: "mine" | "theirs"): Promise<void> {
    const l = this.lane(id);
    const attempt = l.attempt;
    const adoption = this.adopt?.adoptionFor(id);
    this.integrateChain = this.integrateChain.then(async () => {
      try {
        if (l.attempt !== attempt || !shouldLand(this.landing, !!adoption)) {
          // Adopted lane, or a town whose landing is "none": Bikini does NOT
          // manage git or PRs. The repo's own instructions/skills (and the session
          // itself) decide commits, branches, and PRs. "Finish" here just means
          // the character is done — nothing else.
          return;
        }
        const res = await serveJob(this.projectPath, id, l.lastPrompt || "your job", strategy);
        if (l.attempt !== attempt) return;
        if (res.status === "served") {
          l.served = true; l.collision = false; l.servedTip = res.tip ?? null;
          l.conversation.push({ from: "them", text: "Served! Your work is in the project now — Send it back if you don't like it." });
        } else if (res.status === "collision") {
          l.collision = true; l.served = false;
          l.conversation.push({ from: "them", text: "Me work bumped into another neighbour's on the same spot — come pick which one stays." });
        }
        // 'nochange' → nothing to land; stays a plain finished order.
      } catch { /* leave as finished; serving can be retried */ }
      this.onChange();
    });
    return this.integrateChain;
  }

  /** Send a served Job back — undo its changes in the Project (FR-16, AD-5). */
  async sendItBack(id: CharacterId): Promise<void> {
    const l = this.lane(id);
    if (!l.served || !l.baseSha || !l.servedTip) return;
    const r = await sendBack(this.projectPath, l.baseSha, l.servedTip);
    if (r.status === "sent") {
      l.served = false; l.sentBack = true;
      l.conversation.push({ from: "them", text: "Sent it back — the project is just as it was before this order." });
    } else {
      l.conversation.push({ from: "them", text: "I couldn't cleanly send this back — newer work built on top of it. I left everything as-is to be safe." });
    }
    this.persist();
    this.onChange();
  }

  /** Resolve a landing collision by keeping one side (FR-16, AD-5). */
  async resolveCollision(id: CharacterId, keepMine: boolean): Promise<void> {
    const l = this.lane(id);
    if (!l.collision) return;
    l.conversation.push({ from: "you", text: keepMine ? "Keep this one's version." : "Keep the other's version." });
    await this.integrate(id, keepMine ? "mine" : "theirs");
  }

  /** Open a past conversation to browse it — read-only ("just asking") by default. */
  openPast(id: CharacterId, index: number): void {
    const l = this.lane(id);
    if (index < 0 || index >= l.archive.length) return;
    l.viewing = index; l.viewReadOnly = true;
    this.onChange();
  }

  /** Promote a past order to the CURRENT live session and continue it. The old
   *  current conversation is archived; the chosen past one becomes the working
   *  session (resumed by its SDK id), so the character now cooks in it and its
   *  street state (working/calling) tracks it — "talking to a past order makes
   *  it the main one" (Maksym). */
  async resumePast(id: CharacterId, index: number, prompt: string): Promise<void> {
    const l = this.lane(id);
    if (index < 0 || index >= l.archive.length) return;
    const sess = l.archive[index];
    this.endSession(l); // stop whatever's live now
    this.clearLimit(l);
    // Archive the current conversation (if it's a real, different one).
    if (l.conversation.length && l.conversation !== sess.messages && l.sessionId !== sess.sdkSessionId) {
      const firstYou = l.conversation.find((m) => m.from === "you");
      l.archive.push({
        title: (firstYou?.text || "a past order").replace(/\s+/g, " ").slice(0, 40),
        messages: l.conversation.slice(), sdkSessionId: l.sessionId, endedAt: Date.now(),
      });
    }
    // Promote the chosen past order to current (remove it from the archive).
    l.archive.splice(index, 1);
    l.conversation = sess.messages;
    l.sessionId = sess.sdkSessionId;
    l.handover = null; l.stage = null; // a hand-over belongs to the order it was written in
    // The size belonged to the session just left: unknown now, so no compaction
    // before this message; its first call measures it (2026-11-24 20:30: a
    // 71,586 past order was compacted on the 272,592 of the one before).
    l.lastCallCtx = 0; l.stats.ctxTokens = 0;
    l.lastPrompt = prompt;
    l.viewing = null; l.burned = false; l.paused = false;
    l.note = null; l.noteAt = 0; // a promoted old order must not carry a stale chalk line
    l.conversation.push({ from: "you", text: prompt });
    this.onChange();
    log("lane", `${id} resumed a past order as current`, { sessionId: sess.sdkSessionId });
    void this.send(id, prompt, false); // resume that session live → state tracks (working→calling)
  }

  /** Return to the current conversation. */
  closePast(id: CharacterId): void {
    const l = this.lane(id);
    l.viewing = null;
    this.onChange();
  }

  /** Toggle whether the browsed past session may make changes. */
  setReadOnly(id: CharacterId, readOnly: boolean): void {
    const l = this.lane(id);
    l.viewReadOnly = readOnly;
    this.onChange();
  }

  /** Ask a question in the browsed past session. In read-only mode the Character
   *  can look and answer but is forbidden from changing anything. */
  async askPast(id: CharacterId, prompt: string): Promise<void> {
    const l = this.lane(id);
    if (l.viewing == null) return;
    const sess = l.archive[l.viewing];
    if (!sess) return;
    const readOnly = l.viewReadOnly;
    clearStrayApiKey();

    let cwd: string;
    try { cwd = await this.worktreeFor(id); }
    catch { sess.messages.push({ from: "them", text: "I couldn't open my workspace to look." }); this.onChange(); return; }

    sess.messages.push({ from: "you", text: prompt });
    l.askingPast = true;
    // Answering a past order IS active work — reflect it on the street so the
    // character isn't shown "idle" while he's clearly looking things up.
    await this.log.append({ type: "CharacterStateChanged", id, state: "working" });
    this.onChange();

    const abort = new AbortController();
    try {
      const q = this.queryFn({
        prompt,
        options: {
          cwd, model: MODEL, effort: EFFORT, maxTurns: 20, settingSources: SETTING_SOURCES, settings: laneSettingsFor(this.projectPath), disallowedTools: LANE_DISALLOWED_TOOLS, permissionMode: "default",
          systemPrompt: { type: "preset", preset: "claude_code", append: voiceFor(id) },
          abortController: abort,
          ...(sess.sdkSessionId ? { resume: sess.sdkSessionId } : {}),
          hooks: {
            PreToolUse: [{
              hooks: [async (input: any) => withPinnedHelper(input.tool_name as string, (input.tool_input || {}) as Record<string, unknown>, ((): any => {
                const tool = input.tool_name as string;
                if (readOnly) return READ_TOOLS.includes(tool) ? ALLOW : DENY_READONLY; // look-only wins over bypass
                const ti = (input.tool_input || {}) as Record<string, unknown>;
                const why = REVIEWER_IDS.has(id) ? reviewOnlyRefusal(tool, ti) : null; // the reviewer never changes code
                if (why !== null) return denyReviewOnly(why);
                if (isStrayWorktree(tool, ti)) return DENY_WORKTREE; // stay in your lane, bypass or not
                if (this.getBypass()) return ALLOW; // changes-on + bypass → anything goes
                if (this.isSafe(tool, ti, cwd)) return ALLOW;
                return DENY_READONLY; // reopened sessions don't do risky ops [ASSUMPTION]
              })())],
            }],
          } as any,
        },
      });
      for await (const msg of q) {
        if (msg.type === "system" && msg.subtype === "init") sess.sdkSessionId = msg.session_id;
        else if (msg.type === "assistant") {
          for (const block of msg.message.content) {
            if (block.type === "text" && block.text.trim()) sess.messages.push({ from: "them", text: block.text.trim() });
            else if (block.type === "tool_use" && block.name !== "TodoWrite") sess.messages.push({ from: "them", text: describeTool(block), tool: true });
          }
          this.onChange();
        } else if (msg.type === "result") {
          // The answer is done. BREAK now — don't wait for the stream to close on
          // its own, which (with the 1h keep-warm timeout) never happens, leaving
          // the past chat stuck "…looking…" and its input read-only forever.
          break;
        }
      }
    } catch {
      sess.messages.push({ from: "them", text: "I hit a snag answering that one." });
    } finally {
      try { abort.abort(); } catch { /* free the lingering CLI process */ }
      l.askingPast = false; // ALWAYS re-enable the input, even on error/break
      // Restore the character's resting state (the live session's, not the past
      // browse's): working if a live job is running, calling if it needs Maksym,
      // otherwise idle.
      const resting = l.working ? "working" : ((l.pending || l.pendingChoice) ? "calling" : "idle");
      await this.log.append({ type: "CharacterStateChanged", id, state: resting });
    }
    this.persist();
    this.onChange();
  }

  /** Resolve a pending Risky-Action ask (FR-12, AD-6). */
  async answerPermission(id: CharacterId, allow: boolean): Promise<void> {
    const l = this.lane(id);
    if (!l.pending) return;
    const resolve = l.pending.resolve;
    const attempt = l.attempt;
    l.pending = null;
    this.attended(l);
    await this.log.append({ type: "PermissionAnswered", id, allow });
    if (l.attempt !== attempt) { resolve(DENY); return; }
    l.conversation.push({ from: "you", text: allow ? "Allowed." : "Don't do that." });
    l.working = true;
    this.setPhase(l, "working");
    await this.log.append({ type: "CharacterStateChanged", id, state: "working" });
    if (l.attempt !== attempt) { resolve(DENY); return; }
    this.persist();
    this.onChange();
    resolve(allow ? ALLOW : DENY);
  }

  /** The pictures this character made for Maksym that he has not seen yet —
   *  as bubble thumbnails — and mark them shown. Undefined when there are none.
   *  Only pictures this lane's own work named (or made inside its own
   *  deliverables-folder tool call) count: the folder is shared by every
   *  character in every town, so "new since my turn started" alone handed
   *  Patrick's screenshots to Bob (2026-11-04). */
  private async picturesFor(l: Lane, text: string): Promise<string[] | undefined> {
    return (await this.picturesWithFiles(l, text))?.images;
  }

  /** The same, plus which files those thumbnails are — so the bubble can drop
   *  the lines that only spell a shown picture's path. A picture the bubble's
   *  own text names rides even when an earlier bubble already carried it
   *  (2026-11-10: a reply naming two pictures shown two hours before came out
   *  as two bare paths). */
  private async picturesWithFiles(l: Lane, text: string): Promise<{ images: string[]; files: string[] } | undefined> {
    const attempt = l.attempt;
    const evidence = l.pictureEvidence;
    let fresh: { file: string; mtime: number }[];
    try {
      const candidates = await findPictures(l.turnStartedAt, text);
      if (l.attempt !== attempt || l.pictureEvidence !== evidence) return undefined;
      fresh = pickToShow(candidates, l.shownPictures, evidence, text);
    } catch { return undefined; }
    if (!fresh.length) return undefined;
    const images: string[] = [], files: string[] = [];
    for (const p of fresh.slice(-PICTURE_MAX_PER_BUBBLE)) {
      l.shownPictures.add(`${p.file}@${p.mtime}`);
      const url = pictureThumb(p.file);
      if (url) { images.push(url); files.push(p.file); }
    }
    if (images.length) log("lane", "pictures shown", { count: images.length, files: files.map((f) => path.basename(f)) });
    return images.length ? { images, files } : undefined;
  }

  /** At a turn's end: any picture made this turn that no bubble carried yet gets
   *  its own "here are the pictures" bubble, so nothing made for Maksym hides. */
  private async flushPictures(l: Lane): Promise<void> {
    const attempt = l.attempt;
    const images = await this.picturesFor(l, "");
    if (images && l.attempt === attempt) l.conversation.push({ from: "them", text: images.length === 1 ? "📸 Here's the picture I made for you:" : `📸 Here are the ${images.length} pictures I made for you:`, images });
  }

  // The Character's `ask_maksym` tool called in. Pause it (Calling), show the
  // question with clickable options, and WAIT for Maksym's answer. Resolves to
  // the answer text, which becomes the tool's result (the model reads it and
  // continues) — so a question is a clean round-trip, not a failed tool.
  private async promptChoice(id: CharacterId, ask: AskChoice): Promise<string> {
    const l = this.lane(id);
    const attempt = l.attempt;
    const q0 = ask.questions[0];
    // One question → its text in the bubble (the option buttons follow). A
    // BATCH → say how many; the panel titles each one.
    // With a story, the bubble tells it first — Maksym reads the bubble and the
    // panel, nothing else, when he answers.
    const lead = ask.story ? `🤔 ${ask.story}\n\n` : "🤔 ";
    // The batch's questions are listed in the bubble too, so the chat keeps a
    // readable record of what was asked even after the panel is answered.
    const head = ask.questions.length > 1
      ? `${lead}I've got ${ask.questions.length} questions for you — all in one go:\n${ask.questions.map((q, i) => `${i + 1}. ${q.question}`).join("\n")}`
      : `${lead}${q0 ? q0.question : "I have a question."}`;
    // "Having seen the pictures…" — the pictures ride in the question bubble.
    const images = await this.picturesFor(l, `${ask.story || ""}\n${ask.questions.map((q) => q.question).join("\n")}`);
    if (l.attempt !== attempt) return "(cancelled — no answer)";
    l.conversation.push({ from: "them", text: head, tool: true, images });
    l.working = false;
    l.stats.asks++;
    this.setPhase(l, "waiting");
    void this.log.append({ type: "CharacterStateChanged", id, state: "calling" });
    this.clearWatchdog(l);
    this.stopSettling(l);
    // Store the question BEFORE the cue: the cue is what tells the phone, and
    // the phone asks "is there a pending question?" — for a year of Bikini it
    // looked one line too early and sent nothing (2026-09-11).
    let resolveAnswer!: (answer: string) => void;
    const answered = new Promise<string>((resolve) => { resolveAnswer = resolve; });
    l.pendingChoice = { ask, resolve: resolveAnswer };
    l.waitSince = Date.now(); this.armSleepTicker(); // 20 minutes unanswered → it goes the night way
    this.onCue(id, "ready"); // needs my answer — call Maksym
    log("lane", `${id} asked a question`, { question: q0?.question?.slice(0, 100), count: ask.questions.length });
    this.persist(); // the question survives a relaunch (as "I was waiting on…")
    this.onChange();
    return answered;
  }

  // Maksym answered. Resume the Character and hand the answer to the waiting tool.
  // May include attachments (saved to the lane; their paths appended to the
  // answer so the character can open them — text-only tool result, so even images
  // go via disk).
  async answerQuestion(id: CharacterId, answers: string[], attachments?: Attachment[]): Promise<void> {
    const l = this.lane(id);
    if (!l.pendingChoice) return;
    const { ask, resolve } = l.pendingChoice;
    const attempt = l.attempt;
    l.pendingChoice = null;
    this.attended(l);
    const shown = ask.questions.map((q, i) => answers[i] || "(no answer)").join(" · ");
    const { textSuffix } = await this.prepareAttachments(id, attachments, true); // images-as-files (tool result is text)
    if (l.attempt !== attempt) { resolve("(cancelled — no answer)"); return; }
    l.conversation.push({ from: "you", text: shown, images: imageUrls(attachments), files: fileNames(attachments) });
    l.working = true;
    l.lastAskAnsweredAt = Date.now(); // anchors the ask cooldown (batch, don't drip)
    this.setPhase(l, "working");
    await this.log.append({ type: "CharacterStateChanged", id, state: "working" });
    if (l.attempt !== attempt) { resolve("(cancelled — no answer)"); return; }
    this.armWatchdog(id);
    this.persist();
    this.onChange();
    log("lane", `${id} question answered`, { shown, attachments: attachments?.length || 0 });
    resolve(shown + textSuffix);
  }

  /** The worktree a character works in: its adopted lane, or a fresh one. */
  private async worktreeFor(id: CharacterId): Promise<string> {
    const a = this.adopt?.adoptionFor(id);
    if (a) return a.worktree; // adopted existing S&R lane — never create/reset
    return ensureWorktree(this.projectPath, id);
  }

  /** Lane setup: run the town's recipe in a fresh (non-adopted) lane before the
   *  session opens — packages, generated code, git-ignored secrets — so the
   *  character never spends its first turns on them. Skipped when nothing is
   *  due (all steps passed earlier; copies are re-done, they are cheap). A
   *  failing step never stops the job: it is reported to the character instead. */
  private async prepareLane(id: CharacterId, cwd: string, current: () => boolean): Promise<void> {
    const l = this.lane(id);
    if (!this.setup || this.adopt?.adoptionFor(id)) { l.setupReport = null; return; }
    const previous = await loadReport(this.projectPath, cwd);
    if (!current()) return;
    if (!setupDue(this.setup, previous)) { l.setupReport = previous; return; }
    const started = Date.now();
    try {
      const report = await runSetup(this.projectPath, cwd, this.setup, (cmd) => {
        if (!current()) throw new Error("Lane preparation cancelled");
        l.activity = setupActivity(cmd); l.beatAt = Date.now(); this.onChange();
      });
      if (!current()) return;
      l.setupReport = report;
      log("lane", `${id} lane prepared`, { ms: Date.now() - started, copied: l.setupReport.copied.length, passed: l.setupReport.passed.length, failed: l.setupReport.failed.map((f) => f.cmd) });
    } catch (e) {
      if (!current()) return;
      // The recipe itself blew up (not a step): the character works as if there were none.
      log("lane", `${id} lane setup crashed`, { error: String(e).slice(0, 200) });
      l.setupReport = previous;
    }
    l.activity = "getting started…"; this.onChange();
  }

  /** The character's lane folder as a path (no creation) — for "open terminal here". */
  worktreeDir(id: CharacterId): string {
    const a = this.adopt?.adoptionFor(id);
    if (a) return a.worktree;
    return path.join(this.projectPath, ".bikini", "worktrees", id);
  }

  private isSafe(tool: string, input: Record<string, unknown>, cwd: string): boolean {
    if (["Read", "Glob", "Grep", "TodoWrite", "NotebookRead"].includes(tool)) return true;
    if (["Edit", "Write", "MultiEdit"].includes(tool)) {
      const p = (input.file_path || input.path) as string | undefined;
      if (!p) return false;
      // Resolve relative paths against the Lane's worktree, not the app cwd,
      // so an ordinary edit inside the worktree counts as Safe (AD-6).
      return path.resolve(cwd, p).startsWith(path.resolve(cwd));
    }
    return false; // Bash, WebFetch, WebSearch, installs, anything else → Risky
  }

  private describe(tool: string, input: Record<string, unknown>): string {
    if (tool === "Bash") return `Can I run this command? \`${String(input.command).slice(0, 120)}\``;
    if (tool === "WebFetch" || tool === "WebSearch") return "Can I look something up online?";
    return `Can I use ${tool}?`;
    }

  private clearWatchdog(l: Lane) { if (l.watchdog) { clearTimeout(l.watchdog); l.watchdog = null; } }
  private armWatchdog(id: CharacterId) {
    const l = this.lane(id);
    this.clearWatchdog(l);
    l.watchdog = setTimeout(() => {
      if (l.working) {
        log("burn", `${id} watchdog fired`, { silentMs: WATCHDOG_MS, agents: l.agents.size });
        this.burn(id, "got stuck (no progress for a while)");
      }
    }, WATCHDOG_MS);
  }

  private async burn(id: CharacterId, reason: string): Promise<void> {
    const l = this.lane(id);
    log("burn", `${id} burned`, { reason });
    l.burned = true; // set before ending so the session loop's catch won't double-burn
    this.endSession(l); // stop the live session — nothing keeps writing after a burn
    const attempt = l.attempt;
    l.working = false; this.clearWatchdog(l);
    this.setPhase(l, "waiting");
    this.leaveBooth(id); // burned → the phone is free again
    this.parkAfterAttempt(id);
    l.conversation.push({ from: "them", text: `Uh oh — I burned this one: ${reason}. Nothing broke; your project is untouched. Try again, or scrap it?` });
    l.waitSince = Date.now();
    await this.log.append({ type: "JobBurned", id, reason });
    if (l.attempt !== attempt) return;
    await this.log.append({ type: "CharacterStateChanged", id, state: "calling" });
    if (l.attempt !== attempt) return;
    // On its own (sleep mode): the town retries once, then diagnoses, then stops
    // — nobody is rung until that is spent.
    if (this.unattended(l)) { this.nightLog(l, { at: Date.now(), kind: "auto", text: `Hit a snag: ${reason}.` }); this.sleepSoon(); }
    if (!(this.unattended(l) && l.recovery < 2)) this.onCue(id, "ready"); // trouble — call Maksym
    this.persist();
    this.onChange();
  }

  /** While waiting for a background helper (e.g. a long reviewer) to finish, we
   *  can't trust a fixed timeout — the helper streams progress with gaps. So we
   *  chime "ready" only after the session has been TRULY SILENT for a stretch;
   *  every message resets this. A genuinely-working-but-gappy reviewer keeps it
   *  alive; a truly-done session goes quiet and chimes. */
  private bumpIdle(id: CharacterId): void {
    const l = this.lane(id);
    if (!l.awaitingIdle) return;
    if (l.idleTimer) clearTimeout(l.idleTimer);
    l.idleTimer = setTimeout(() => {
      // Only declare done once NO helper is still tracked as running — a quietly-
      // working sub-agent must not trigger a premature "done" chime (that was the
      // false chime Maksym heard). Safety net: force done after a long max-hold in
      // case a completion signal is ever missed (so it can't hang forever).
      const heldMs = l.awaitSince ? Date.now() - l.awaitSince : 0;
      const quietMs = l.beatAt ? Date.now() - l.beatAt : heldMs; // silence since the last SDK message
      const sinceHelper = l.helperFinishedAt ? Date.now() - l.helperFinishedAt : Infinity;
      if (l.agents.size === 0 && sinceHelper < HELPER_GRACE_MS) {
        // A helper finished moments ago — the main agent typically resumes with
        // follow-up work (commit/push/write-up) within seconds. Keep holding
        // "working…" until the grace window passes with the stream still quiet;
        // any resumed activity re-arms this timer and pushes the window out.
        log("lane", `${id} helper just finished (${Math.round(sinceHelper / 1000)}s ago) — holding for follow-up work`);
        this.bumpIdle(id);
      }
      else if (l.agents.size === 0) { log("lane", `${id} quiet + no helpers — chiming`); void this.goIdle(id); }
      // Helpers still tracked: only force done when the stream has been TRULY
      // SILENT for a long stretch (a missed completion signal) — NOT merely
      // because a lot of wall-clock passed. A multi-helper research run streams
      // in bursts with 30–60s gaps; a fixed elapsed cap chimed mid-run and then
      // re-chimed on each straggler (the false "he's done" Maksym heard).
      else if (quietMs > HELPER_STALL_MS) { log("lane", `${id} helper(s) silent ${Math.round(quietMs / 1000)}s — forcing idle (lost signal?)`); l.agents.clear(); void this.goIdle(id); }
      else this.bumpIdle(id); // helper still running / mid-burst → keep holding, re-check
    }, SETTLE_MS);
  }

  /** The turn (and any helpers) are truly done → Calling, chime, land the work.
   *  Idempotent (a stale-timeout and a helper-done can both call it). */
  private async goIdle(id: CharacterId): Promise<void> {
    const l = this.lane(id);
    const attempt = l.attempt;
    if (l.idleTimer) { clearTimeout(l.idleTimer); l.idleTimer = null; }
    if (!l.working && !l.awaitingIdle) return; // already idle
    l.awaitingIdle = false;
    l.activity = null;
    l.outstanding = 0; // reset the (unreliable, coalesce-prone) counter so it can't drift
    this.clearWatchdog(l);
    l.working = false;
    l.agents.clear();
    this.setPhase(l, "waiting");
    this.leaveBooth(id); // the job ended → hang up
    l.idleAt = Date.now(); // remember when we chimed → suppress straggler re-chimes
    await this.log.append({ type: "CharacterStateChanged", id, state: "calling" });
    if (l.attempt !== attempt || l.working) return;
    this.onCue(id, "ready"); // truly finished — call Maksym
    this.persist();
    this.onChange();
    const lastReply = [...l.conversation].reverse().find((m) => m.from === "them" && !m.tool);
    const summary = (lastReply?.text || "finished the job").replace(/\s+/g, " ").slice(0, 90);
    if (l.diagnosing) {
      l.diagnosing = false; l.recovery = 0;
      this.nightLog(l, { at: Date.now(), kind: "auto", text: `Diagnosis (nothing was changed): ${(lastReply?.text || "no words").replace(/\s+/g, " ").slice(0, 600)}` });
      this.persist();
    } else if (this.unattended(l) && lastReply?.text) { this.nightDid(l, `Finished a turn: ${lastReply.text}`); this.persist(); }
    // Never wrote a chalk line? The first line of the final reply stands in.
    if (l.note === null) { const fb = fallbackNote(lastReply?.text || ""); if (fb) { l.note = fb; l.noteAt = Date.now(); this.persist(); this.onChange(); } }
    log("lane", `${id} idle`, summary);
    this.armBreakNote(id); // a long break on a big session → a note before the cache goes cold
    this.onFinished(id, summary);
    this.parkAfterAttempt(id); // the reviewer leaves the shared folder on its main line
    void this.integrate(id); // land the work in the Project (AD-5)
  }

  /** Back on dev (2026-11-06). The reviewer works in the project folder itself
   *  (an adopted lane), so a review moves that folder's branch. Every start and
   *  every end puts it back on the adopted branch — a compensation beside the
   *  real guard (new lanes are cut from the remote main line, git.ts), logged,
   *  never forced: a dirty tree is reported, not wiped. No-op for builders. */
  private async parkReviewer(id: CharacterId, current = () => true): Promise<void> {
    if (!REVIEWER_IDS.has(id)) return;
    const a = this.adopt?.adoptionFor(id);
    if (!a) return;
    const r = await switchBranch(a.worktree, a.branch);
    if (!current()) return;
    if (r.ok) log("lane", `${id} parked on ${a.branch}`, { changed: r.changed });
    else {
      log("lane", `${id} could not get back on ${a.branch}`, { error: r.out.slice(0, 200) });
      const l = this.lane(id);
      l.conversation.push({ from: "them", text: `Heads up: I couldn't put the project folder back on ${a.branch} (${r.out.split("\n")[0].slice(0, 120)}). Nothing is lost, but the folder is still on the branch I was reviewing.`, tool: true });
      this.onChange();
    }
  }

  private workspaceStep(l: Lane, step: () => Promise<string | null>): Promise<string | null> {
    const queued = (l.preparing ?? Promise.resolve()).catch(() => {}).then(step);
    l.preparing = queued;
    const clear = () => { if (l.preparing === queued) l.preparing = null; };
    void queued.then(clear, clear);
    return queued;
  }

  private parkAfterAttempt(id: CharacterId): void {
    if (!REVIEWER_IDS.has(id) || !this.adopt?.adoptionFor(id)) return;
    const l = this.lane(id);
    const attempt = l.attempt;
    const current = () => l.attempt === attempt && !l.working;
    void this.workspaceStep(l, async () => {
      if (current()) await this.parkReviewer(id, current);
      return null;
    });
  }

  private async runSession(id: CharacterId, pump: Pump, resume: boolean, abort: AbortController, phoneCommands: Map<string, () => void>): Promise<void> {
    const l = this.lane(id);
    const current = () => l.pump === pump && !abort.signal.aborted;
    // A replacement waits for a setup already writing to this workspace. Steps
    // that have not started are skipped as soon as the attempt is invalidated.
    const preparing = this.workspaceStep(l, async () => {
      if (!current()) return null;
      const cwd = await this.worktreeFor(id);
      if (!current()) return null;
      await this.prepareLane(id, cwd, current);
      if (current() && !resume) await this.parkReviewer(id, current);
      return cwd;
    });
    let cwd: string | null;
    try { cwd = await preparing; }
    catch (e) { if (current()) await this.burn(id, `couldn't set up my workspace (${(e as Error).message})`); return; }
    if (!current() || !cwd) return;
    const workspace = cwd;
    clearStrayApiKey();

    l.agents.clear();
    l.resumedSession = !!(resume && l.sessionId); // first turn will be a cold resume
    l.turnsThisSession = 0; l.lastCallCtx = 0;
    log("lane", `${id} session start`, { cwd: workspace, resume: l.resumedSession, keepWarmMs: KEEPWARM_MS });
    const retiredTool = { content: [{ type: "text" as const, text: "This session has ended." }], isError: true };

    // Give the Character a real "ask Maksym" tool. When it needs a decision it
    // calls this instead of only asking in text; Maksym gets clickable options +
    // a "type my own" box, and his answer becomes the tool's result. `alwaysLoad`
    // keeps it visible (this headless mode otherwise hides tools behind a search).
    const askServer = createSdkMcpServer({
      name: "bikini",
      version: "1.0.0",
      alwaysLoad: true,
      tools: [
        tool(
          "ask_maksym",
          "Ask Maksym to DECIDE something, with clickable answer choices; blocks until he answers and returns his answer as text. He answers at most " + ASK_DAILY_LIMIT + " interruptions a day from all characters: only money, users' data, access, or a real product choice — every question carries `about` and `myDefault`; routine (retry, continue, skip or re-run a check, catch a branch up, open the PR, assign a ticket, approve your plan, what review to post) is sent back for you to decide and note in your report. Only for real decisions that change what you do next — never for progress reports ('Fixed…', 'Deployed…', 'Done…'): write those as normal text and keep working. Maksym wants questions BATCHED: finish the current step, collect every open question, then ask them all in ONE call via `questions` (each answered separately). A lone follow-up question within a few minutes of his last answer is bounced back with 'batch it' unless you set batchComplete=true (meaning: nothing else can come up, this one blocks everything). HOW TO WRITE IT: Maksym is not an engineer and reads this on his phone. Each question is ONE or two short, plain sentences a friend would say: what you need him to decide and why it matters to him. Put any progress ('282 tests green, analyzer clean, X moved to its own file') in your normal reply BEFORE asking, never inside the question. No jargon, no test counts, no file or layer names, no numbered deviation lists. A question over ~300 characters is bounced back for a rewrite. Options are short and human ('Yes, go on', 'Stop, let me look first'), not acknowledgments. SHORT NEVER MEANS HIDING: anything that would change his decision, costs money, touches real users or their data, weakens security, departs from what he asked for, or carries a risk MUST still be said in plain words — inside the question if it affects the choice, otherwise in your reply right before asking. Shorten the words, never the facts.",
          {
            question: z.string().optional().describe("A single question — one or two short plain sentences for a non-technical friend (what to decide + why it matters to him). Under ~300 characters. (Or use `questions` for several at once.)"),
            options: z.array(z.string()).min(2).max(6).optional().describe("2–6 short answer choices for `question`."),
            multiSelect: z.boolean().optional().describe("true if he may pick more than one option."),
            about: z.enum(ASK_ABOUT).optional().describe("REQUIRED with `question`: money · user_data · access · product · routine. Routine is sent back for you to decide."),
            myDefault: z.string().optional().describe("REQUIRED with `question`: what you would pick yourself, short."),
            questions: z.array(z.object({
              question: z.string().describe("The question — one or two short plain sentences for a non-technical friend, under ~300 characters."),
              options: z.array(z.string()).min(2).max(6).describe("2–6 short answer choices."),
              multiSelect: z.boolean().optional(),
              about: z.enum(ASK_ABOUT).describe("money · user_data · access · product · routine. Routine is sent back for you to decide."),
              myDefault: z.string().describe("What you would pick yourself, short."),
            })).min(1).max(8).optional().describe("Several questions asked together in one go (preferred over asking one at a time)."),
            batchComplete: z.boolean().optional().describe("Set true only when this single question blocks all further work and no other question can come up. Skips the batching cooldown."),
            story: z.string().describe("REQUIRED. The story so far for someone who did NOT watch you work, 2–5 plain sentences, under 700 characters: what the job is, what you found, what this choice is about and why it matters to him. Everyday words — no code, file names, ticket numbers or jargon, and every project term explained in plain words in the same sentence, every time (he does not know the project). Maksym reads ONLY this and the questions; your chat replies are not in front of him when he answers. Example: 'Anna reviewed the sign-up change and left three notes. One is about which unit we save for a new person — kilometres or miles. Right now we save a unit even when they never picked one, which can show a runner the wrong distances.'"),
          },
          async (args) => {
            if (!current()) return retiredTool;
            // Normalise the two shapes into one list.
            const list = (args.questions && args.questions.length
              ? args.questions
              : (args.question ? [{ question: args.question, options: args.options || [], multiSelect: args.multiSelect, about: args.about, myDefault: args.myDefault }] : [])
            ).filter((q) => q.question && q.options && q.options.length >= 2);
            if (!list.length) {
              return { content: [{ type: "text", text: "Nothing was asked: pass `question` + `options` (2–6), or a `questions` array of those." }] };
            }
            // Sleep mode: nobody will answer. The question comes back at once —
            // take your own default and write it down, or park it — and is kept
            // as "open" on the morning page until the character notes its decision.
            if (this.unattended(l)) {
              this.nightLog(l, openEntries(list.map((q) => q.question), Date.now()));
              l.stats.asks++;
              l.conversation.push({ from: "them", text: `🌙 You're ${this.moon ? "asleep" : "away"}, so I'm not waiting on ${list.length === 1 ? "this" : `these ${list.length}`} — I take my own default where there is a sensible one and park what only you can decide:\n${list.map((q, i) => `${i + 1}. ${q.question}`).join("\n")}`, tool: true });
              log("sleep", `${id} asked while asleep`, { count: list.length, q: list[0].question.slice(0, 100), moon: this.moon });
              this.persist(); this.onChange();
              return { content: [{ type: "text", text: askReply(list.length, this.moon ? "moon" : "away") }] };
            }
            // GUARD 0 — no story, no question. 2026-10-06: Bob asked four short,
            // correct questions ("km buttons or mile buttons?") with no context in
            // front of Maksym, who answered "what?" and "explain simpler" to each.
            const story = String(args.story ?? "").replace(/\s+/g, " ").trim();
            if (story.length < 60 || story.length > ASK_STORY_MAX_CHARS) {
              log("lane", `${id} ask bounced — story ${story.length < 60 ? "missing" : "too long"}`, { chars: story.length });
              return { content: [{ type: "text", text: story.length < 60
                ? "Not sent — the `story` is missing or too thin. Maksym sees ONLY the story and the questions, not your earlier replies. Write 2–5 plain sentences for someone who did not watch: what the job is, what you found, what this choice is about and why it matters to him. Everyday words, no code, file names, ticket numbers or jargon. Then call ask_maksym again with the same questions."
                : `Not sent — the \`story\` is ${story.length} characters; keep it under ${ASK_STORY_MAX_CHARS} (2–5 plain sentences). Say the simple version; he can ask for more.` }] };
            }
            // GUARD 1 — a status update is not a question. If every option is a
            // mere acknowledgment ("I'll check it", "Looks good, keep going"),
            // Maksym isn't deciding anything; he's being made to click through a
            // progress report (that was ~half of Patrick's 33 asks on 25 Aug).
            const acks = list.filter((q) => isAckOnly(q.options));
            if (acks.length === list.length) {
              log("lane", `${id} ask bounced — status update, not a decision`, { q: list[0].question.slice(0, 80) });
              return { content: [{ type: "text", text: "Not sent to Maksym — this reads as a progress update, not a decision: every option is just an acknowledgment. Say it in your normal reply (he reads everything you write) and KEEP WORKING; do not wait for a reply. Use ask_maksym only when he must CHOOSE between outcomes that change what you build or do next." }] };
            }
            // GUARD 3 — a wall of text is not a question. 2026-10-05: Squidward sent a
            // 600-character "checkpoint" (test counts, analyzer, two numbered
            // deviations, three sub-clauses) with a Continue button; Maksym: "I
            // don't want to even read it, it's boring, I don't get it." Bounce it
            // once with the recipe; the character puts the report in its reply and
            // asks the one-line question.
            const walls = list.filter((q) => q.question.length > ASK_MAX_CHARS);
            if (walls.length) {
              log("lane", `${id} ask bounced — too long`, { chars: walls[0].question.length, q: walls[0].question.slice(0, 80) });
              return { content: [{ type: "text", text: `Not sent — ${walls.length === 1 ? "that question is" : `${walls.length} questions are`} a wall of text (${walls[0].question.length} characters) and Maksym won't read it. He is not an engineer. Do this: (1) put the progress report (what's done, tests, small deviations) in your NORMAL reply first, in plain friendly words; (2) then call ask_maksym again with the question as ONE or two short sentences a friend would say — what he must decide and why it matters to him — under ${ASK_MAX_CHARS} characters, no jargon, no counts, no file or layer names; (3) options short and human. SHORTER WORDS, NOT FEWER FACTS: anything that changes his decision, costs money, touches real users or data, weakens security, departs from what he asked, or carries a risk MUST stay — in the question if it affects the choice, otherwise in your reply.` }] };
            }
            // GUARD 2 — batch, don't drip. A lone question minutes after his last
            // answer means you're asking one at a time. Go collect the rest first.
            const sinceAnswer = l.lastAskAnsweredAt ? Date.now() - l.lastAskAnsweredAt : Infinity;
            if (list.length === 1 && !args.batchComplete && sinceAnswer < ASK_COOLDOWN_MS) {
              const mins = Math.max(1, Math.round(sinceAnswer / 60_000));
              log("lane", `${id} ask bounced — cooldown (batch it)`, { sinceMin: mins, q: list[0].question.slice(0, 80) });
              return { content: [{ type: "text", text: `Not sent yet — Maksym answered you only ${mins} minute${mins === 1 ? "" : "s"} ago, and he wants questions BATCHED, not one at a time (every question pauses him and his phone rings). Do this instead: keep working on everything that does NOT depend on this answer, note every other question that comes up, and then call ask_maksym ONCE with a \`questions\` array holding all of them. If this one question truly blocks all further work and nothing else can come up, call again with batchComplete: true.` }] };
            }
            // GUARD 4 — fewer questions (2026-12-07). Routine is the character's to
            // decide; past today's budget a product choice is too. Money, users'
            // data and access always reach him.
            const verdict = askVerdict(list as { question: string; about?: string; myDefault?: string }[], ASK_TALLY.used(Date.now()));
            if (verdict.r !== "send") {
              log("lane", `${id} ask bounced — ${verdict.r}`, { what: verdict.r === "routine" ? verdict.what : undefined, used: ASK_TALLY.used(Date.now()), about: list.map((q: any) => q.about), q: list[0].question.slice(0, 100) });
              if (verdict.r !== "fix") {
                l.conversation.push({ from: "them", text: `🤫 Not bothering you with ${list.length === 1 ? "this" : `these ${list.length}`} — ${verdict.r === "routine" ? "it's routine" : `you've had your ${ASK_DAILY_LIMIT} questions today`}, so I'm taking my own call:\n${list.map((q: any, i: number) => `${i + 1}. ${q.question} → **${q.myDefault}**`).join("\n")}`, tool: true });
                this.onChange();
              }
              return { content: [{ type: "text", text: verdict.text }] };
            }
            const usedNow = ASK_TALLY.add(Date.now()); saveAskTally();
            log("lane", `${id} ask counted`, { usedToday: usedNow, limit: ASK_DAILY_LIMIT, about: list.map((q: any) => q.about) });
            const answer = await this.promptChoice(id, {
              story,
              questions: list.map((q) => ({
                question: q.question,
                header: "",
                multiSelect: !!q.multiSelect,
                options: q.options.map((o: string) => ({ label: o })),
              })),
            });
            // Nobody answered (sleep mode took it): the reply is one whole instruction.
            if (answer.startsWith(SLEEP_MARK)) return { content: [{ type: "text", text: answer }] };
            // Several questions → the answers come back in the same order, one per line.
            if (list.length > 1) {
              const parts = answer.split(" · ");
              const lines = list.map((q, i) => `${i + 1}. ${q.question}\n   → ${parts[i] ?? "(no answer)"}`);
              const extra = parts.length > list.length ? "\n" + parts.slice(list.length).join(" · ") : "";
              return { content: [{ type: "text", text: lines.join("\n") + extra }] };
            }
            return { content: [{ type: "text", text: answer }] };
          },
        ),
        // The chalk line (Job 2): one plain sentence about where it is, shown under
        // its name on the street. Never blocks, never a question.
        tool(
          "post_status",
          "Post ONE plain sentence for Maksym about where you are right now (what just happened → what's next). Call it after every meaningful step or phase change. It is not a question and it never waits.",
          { status: z.string().describe("One plain sentence, no Markdown, not a question — e.g. 'reproduced the refund bug, testing a fix'.") },
          async (args) => {
            if (!current()) return retiredTool;
            const line = sanitizeStatus(args.status);
            if (!line) {
              return { content: [{ type: "text", text: "Not posted — give one plain sentence about where you are (not a question; questions go through ask_maksym). Carry on." }] };
            }
            if (!statusAccepted(l.noteAt)) {
              return { content: [{ type: "text", text: "Kept your previous line (you posted one moments ago). Carry on." }] };
            }
            l.note = line; l.noteAt = Date.now();
            if (this.unattended(l)) this.nightDid(l, line);
            log("lane", `${id} status`, line);
            this.persist();
            this.onChange();
            return { content: [{ type: "text", text: "Posted. Carry on." }] };
          },
        ),
        // Sleep mode: the decisions a character took (or parked) while Maksym
        // slept, written down for his morning page.
        tool(
          "night_note",
          "Write down, for Maksym's morning page, what you decided while he was asleep or away: one entry per question that `ask_maksym` gave back to you. `took` = you took your own default (say what you chose and why). `parked` = the default was hard to pick, so you left it for him (say why it needs him) and you are doing everything that does not depend on it. Plain words for someone who did not watch — no file names, no jargon. It never waits.",
          {
            notes: z.array(z.object({
              question: z.string().describe("The question, in the words you asked it."),
              decision: z.enum(["took", "parked"]).describe("took — you chose a default and went on · parked — left for Maksym."),
              choice: z.string().optional().describe("For `took`: what you chose, short."),
              why: z.string().describe("One plain sentence: why this default — or why only he can decide."),
            })).min(1).max(8),
          },
          async (args) => {
            if (!current()) return retiredTool;
            const notes = args.notes as NightNote[];
            if (!this.unattended(l) && !l.journal.some((e) => e.kind === "open")) {
              return { content: [{ type: "text", text: "Maksym is here — nothing to note. If you need a decision, ask him with ask_maksym." }] };
            }
            const bad = notes.map(noteProblem).find((p) => p !== null);
            if (bad) return { content: [{ type: "text", text: `Not written — ${bad}. Fix that and call night_note once more.` }] };
            l.journal = applyNotes(l.journal, notes, Date.now());
            if (!l.nightSince) l.nightSince = Date.now();
            l.conversation.push({ from: "them", text: "📝 Written down for your morning page:\n" + notes.map((n) => n.decision === "took" ? `- ${n.question} → **${n.choice}** — ${n.why}` : `- 🅿️ parked: ${n.question} — ${n.why}`).join("\n"), tool: true });
            log("sleep", `${id} night_note`, { took: notes.filter((n) => n.decision === "took").length, parked: notes.filter((n) => n.decision === "parked").length });
            this.persist(); this.onChange();
            const parked = notes.some((n) => n.decision === "parked");
            return { content: [{ type: "text", text: `Written on Maksym's morning page. Carry on${parked ? " — do everything that does not depend on what you parked, then finish and say what is parked" : ""}.` }] };
          },
        ),
        // Fresh session per stage (domain/handover.ts): the character says a stage
        // is finished and writes the hand-over; the switch happens at the turn's end.
        tool(
          "stage_done",
          "Say that a ticket stage (plan, build, review or ship) is FINISHED and hand over to a fresh session. Call it once the stage's gate is passed and nothing of it is still running, BEFORE starting the next stage; then end your turn with one line. The next session sees only your hand-over and the files, so write it for someone who remembers nothing. Never call it mid-stage.",
          {
            stage: z.enum(["plan", "build", "review", "ship"]).describe("The stage that just finished."),
            next: z.string().describe("One line: what the fresh session starts with, e.g. 'run /implement for HIGHCAP-123 on branch feat/HIGHCAP-123-x'."),
            handover: z.string().describe("The hand-over, 200–6000 characters: ticket and branch; what this stage decided and produced (paths, not contents); Maksym's answers; what is still open; anything the next stage must not redo."),
          },
          async (args) => {
            if (!current()) return retiredTool;
            if (REVIEWER_IDS.has(id)) return { content: [{ type: "text", text: "Reviews are one short job — no hand-over needed. Carry on." }] };
            const v = handoverVerdict(args, { ctx: l.lastCallCtx || l.stats.ctxTokens || 0, helpers: l.agents.size, done: l.handovers, now: Date.now(), model: stageModelKind(l.stage) });
            if (!v.ok) { log("handover", `${id} stage_done not taken`, { stage: args.stage, reply: v.reply.slice(0, 60) }); return { content: [{ type: "text", text: v.reply }] }; }
            l.handover = v.handover;
            log("handover", `${id} stage_done`, { stage: v.handover.stage, next: v.handover.next.slice(0, 80), chars: v.handover.text.length });
            this.persist();
            return { content: [{ type: "text", text: HANDOVER_SAVED_REPLY }] };
          },
        ),
        // The town's own hand-over (domain/handover.ts): taken only when the town asked.
        tool(
          "clean_memory",
          "Write a hand-over so the town can carry on in a fresh session. Call it ONLY when the town asks you to (a message or note marked [The town, not Maksym]); otherwise it is refused. The next session sees only your hand-over and the files, so write it for someone who remembers nothing.",
          {
            next: z.string().describe("One line: what the fresh session does first — or, if you are waiting for Maksym, what you are waiting for."),
            handover: z.string().describe("The hand-over, 200–6000 characters: ticket and branch; what is done and produced (paths, not contents); Maksym's answers; what is in progress and still open; anything that must not be redone."),
          },
          async (args) => {
            if (!current()) return retiredTool;
            const v = memoryVerdict(args, { asked: l.noteAsk, helpers: l.agents.size, stage: l.stage, now: Date.now() });
            if (!v.ok) { log("handover", `${id} clean_memory not taken`, { asked: l.noteAsk, reply: v.reply.slice(0, 60) }); return { content: [{ type: "text", text: v.reply }] }; }
            l.handover = v.handover;
            log("handover", `${id} clean_memory`, { asked: l.noteAsk, next: v.handover.next.slice(0, 80), chars: v.handover.text.length, ctx: l.lastCallCtx });
            this.persist();
            return { content: [{ type: "text", text: MEMORY_SAVED_REPLY }] };
          },
        ),
        tool(
          "phone_done",
          "Hang up the test phone: call this the moment you no longer need a phone (your install → run → flow → screenshot is finished), so the next character in line can test. Nothing is lost — your next phone command simply takes a phone again (iPhone first, else Android, else the line). Not needed when your job ends; the town hangs up for you then.",
          {},
          async () => {
            if (!current()) return retiredTool;
            const held = this.board.holding(id);
            if (!held) return { content: [{ type: "text", text: "You were not holding a phone. Carry on." }] };
            const name = this.specFor(held)?.name ?? held;
            this.leaveBooth(id);
            if (this.board.holding(id)) return { content: [{ type: "text", text: `The ${name} will be handed over once your active commands finish.` }] };
            log("booth", `${id} phone_done`, { phone: held });
            return { content: [{ type: "text", text: `Hung up — the ${name} is free for the others. Carry on.` }] };
          },
        ),
        // The reviewer's one outward act, as a town tool: the body travels as one
        // argument to gh, never through a shell, so no word of a review can ever be
        // read as a command (2026-11-10: an approval with "Docs only; …" in it was
        // refused five times by the shell guard).
        tool(
          "post_review",
          "Post YOUR REVIEW on a pull request (the reviewer's way — never use `gh pr review` in the shell). Approve, comment, or request changes, with the body you wrote. Returns GitHub's answer.",
          {
            repo: z.string().describe("owner/name, e.g. EmpatDevelopment/highcap-mobile"),
            number: z.number().int().describe("the pull request number"),
            event: z.enum(["approve", "comment", "request-changes"]).describe("approve · comment · request-changes"),
            body: z.string().optional().describe("The review text as Maksym would write it (Markdown fine; any characters). Required for comment and request-changes."),
          },
          async (args) => {
            if (!current()) return retiredTool;
            if (!REVIEWER_IDS.has(id)) return { content: [{ type: "text", text: "Only the reviewer posts reviews from the town. Say what you found in your report instead." }] };
            const built = postReviewArgs(args);
            if (!built.ok) return { content: [{ type: "text", text: `Not posted — ${built.error}.` }] };
            const r = await runGh(built.args, this.worktreeDir(id));
            log("lane", `${id} post_review`, { repo: args.repo, number: args.number, event: args.event, code: r.code, out: r.out.slice(0, 300) });
            if (r.code !== 0) return { content: [{ type: "text", text: `GitHub did not take it (exit ${r.code}): ${r.out || "no message"}. Fix what it names and post once more; if it fails again, say so in your report.` }] };
            return { content: [{ type: "text", text: `Posted: ${args.event} on ${args.repo}#${args.number}. ${r.out}`.trim() }] };
          },
        ),
        // The Notebook (2026-11-10): the one sentence Maksym copies by hand. The
        // character who did the work writes it (best context); the town keeps
        // it, one per ticket, and refuses one finish when it is owed (Stop hook).
        tool(
          "notebook_line",
          "Write the ONE line for Maksym's paper notebook about a ticket whose work is done (it reached Code Review), with its show-and-tell card. The line: exactly one sentence IN UKRAINIAN that names the ticket key, says what exactly was done, and what the core technical problem was — he copies it by hand with a pen, so plain words, no Markdown, under 280 characters. " + CARD_HOW + " One call per ticket, ever: a second call for the same key is refused. Call it right after moving the ticket to Code Review, before you finish.",
          {
            key: z.string().describe("The ticket key, e.g. HIGHCAP-275."),
            sentence: z.string().describe("One Ukrainian sentence: the key · what was done · the core technical problem. Example: 'HIGHCAP-275: додав екран плану з вкладками й кешем на день, головна проблема — сервер віддавав дати без часового поясу, тож день зсувався на годину.'"),
            title: z.string().describe("Card: the feature in plain words, e.g. 'Delete a logged workout'."),
            before: z.string().describe("Card: what a person using the app had or saw BEFORE, in their words, e.g. 'A logged run could not be removed — a wrong entry stayed in the week forever.'"),
            after: z.string().describe("Card: what they have NOW, e.g. 'Swipe a run left on Today and tap Delete; it can be undone for 24 hours.'"),
            where: z.string().describe("Card: where in the app they meet it, e.g. 'Today screen → a logged run → swipe left'."),
            screenshots: z.array(z.string()).optional().describe("Card: up to 3 absolute paths to PNG/JPG screenshots of the screen AS BUILT, from the test phone."),
            captions: z.array(z.string()).optional().describe("Card: one short caption per screenshot, same order."),
            design: z.string().optional().describe("Card: absolute path to the Figma design frame as a PNG, when the ticket has a design."),
            noPictureBecause: z.string().optional().describe("Card: only when no screenshot could be taken — why."),
            goal: z.string().describe("Tour: who needed what and why the ticket exists."),
            work: z.string().describe("Tour: what you actually finished and any important limit."),
            questions: z.array(z.object({
              question: z.string(),
              options: z.array(z.string()).length(3),
              answer: z.number().int().min(0).max(2),
              explanation: z.string(),
            })).length(QUIZ_SIZE).describe("Three different questions with an explanation of each correct answer."),
          },
          async (args) => {
            if (!current()) return retiredTool;
            if (!this.notebook) return { content: [{ type: "text", text: "This town keeps no notebook. Carry on." }] };
            const key = String(args.key || "").trim().toUpperCase();
            const c = sentenceCheck(key, args.sentence);
            if (!c.ok) return { content: [{ type: "text", text: `Not written — ${c.reason}. Fix that one thing and call notebook_line once more.` }] };
            const cc = cardCheck(args, !!this.device);
            if (!cc.ok) return { content: [{ type: "text", text: `Not written — the card: ${cc.reason}. Fix that one thing and call notebook_line once more.` }] };
            const r = this.notebook.add(id, key, c.sentence, cc.card);
            if (r === "dupe") return { content: [{ type: "text", text: `${key} already has its notebook line — nothing added. Carry on.` }] };
            if (typeof r === "object") return { content: [{ type: "text", text: `Not written — ${r.error}. Fix that one thing and call notebook_line once more.` }] };
            l.conversation.push({ from: "them", text: bubbleText(c.sentence), tool: true });
            this.onChange();
            return { content: [{ type: "text", text: `Written to Maksym's notebook: ${c.sentence} The card "${cc.card.title}" will go over his screen. Carry on and finish.` }] };
          },
        ),
      ],
    });

    // The lane's app is already running in Docker (lane-up brought it up and it's
    // persistent). Tell the character so it NEVER wastes turns starting servers.
    const adoption = this.adopt?.adoptionFor(id);
    const serverNote = adoption?.frontendPort
      ? ` This lane's app is ALREADY running in Docker and stays up: frontend at http://localhost:${adoption.frontendPort}, backend at http://localhost:${adoption.backendPort} (the API is served under /api, proxied by the frontend). Use these running services directly to run, test, or verify. Do NOT start, restart, kill, or bootstrap any server (never run \`npm run dev\`, \`vite\`, \`docker compose up\`, or similar) — they are already up. If something looks down, tell Maksym rather than starting your own.`
      : "";
    // The Phone Booth: one test phone, shared in turns; the door is enforced by
    // the PreToolUse hook below, this just tells the character the rules.
    const dev = this.device;
    const andr = this.android;
    const iosSpec = this.specFor("ios"), andSpec = this.specFor("android");
    const twoPhones = !!(iosSpec && andSpec);
    const phoneNote = dev
      ? (twoPhones
        ? ` THE PHONE BOOTH: this town has two test phones — the ${iosSpec!.name} (iPhone simulator, id ${iosSpec!.id}) and the ${andSpec!.name} (Android emulator, AVD "${andSpec!.id}"); both sleep until needed — the town wakes the one you get for your first phone command (a minute or so cold), you never boot anything; a phone nobody has held for ${dev.sleepAfterMin ?? DEFAULT_SLEEP_AFTER_MIN} min goes back to sleep by itself and your next phone command wakes it again. Every command that installs, runs, or drives the app on a device walks through the booth: you get the ${iosSpec!.name} if it is free, else the ${andSpec!.name} if it is free, else you wait in line for whichever frees first — the wait happens INSIDE your command (it can take minutes; that is normal, not a hang). Always name the phone in the command (\`-d <id>\`, \`--device <id>\`, Maestro \`device_id\`). If the phone you named is busy and the other is free, the command is refused ONCE with the other phone's address — run it again aimed there and stay on that phone; your Flutter app runs on both, Maestro flows just need that platform's appId. If a test truly must run on the iPhone, say so (\`--platform ios\` for Maestro, or xcrun simctl commands) and you will wait for it; anything \`adb\`, an AVD name, an emulator serial or \`-d android\` waits for the Android phone. STRICT: a phone has ONE holder — while you hold it nobody else's command touches it (so your build stays put), and you hold it until you call \`phone_done\`, go quiet for ${dev.graceSec ?? 600} s while someone waits, or ${dev.maxHoldMin ?? DEFAULT_MAX_HOLD_MIN} min pass. So: install → run → flow → screenshot in one go, then call \`phone_done\` the moment you are finished with the phone. If you ever lost the phone mid-job the next phone command is refused once with "reinstall your build first" — do that. Build, analyse, run unit tests and edit on your own copy as usual — none of that needs a phone. Never shut a phone down, wipe it, or boot another one; if a phone looks broken, tell Maksym.`
        : ` THE PHONE BOOTH: this town has ONE test phone, the ${dev.name} (${dev.kind}, id ${dev.id}), asleep until needed — the town wakes it for your first phone command (a minute or so cold), you never boot anything; after ${dev.sleepAfterMin ?? DEFAULT_SLEEP_AFTER_MIN} min with nobody holding it the phone goes back to sleep by itself and your next phone command wakes it again. Every command that installs, runs, or drives the app on a device must target exactly this phone (\`-d ${dev.id}\`, \`--device ${dev.id}\`, \`device_id: "${dev.id}"\`) and walks through the booth: if another character is testing, your command waits its turn INSIDE the call (minutes are normal, not a hang). STRICT: the phone has ONE holder — while you hold it nobody else's command touches it, and you hold it until you call \`phone_done\`, go quiet for ${dev.graceSec ?? 600} s while someone waits, or ${dev.maxHoldMin ?? DEFAULT_MAX_HOLD_MIN} min pass. So: install → run → flow → screenshot in one go, then call \`phone_done\` the moment you are finished. If you ever lost the phone mid-job the next phone command is refused once with "reinstall your build first" — do that. Build, analyse, run unit tests and edit on your own copy as usual — none of that needs the phone. Never shut the phone down, wipe it, or boot another one; if it looks broken, tell Maksym.`)
      : "";

    try {
      const q = this.queryFn({
        prompt: pump.iter,
        options: {
          cwd: workspace,
          model: modelForStage(l.stage),
          effort: EFFORT,
          maxTurns: 179, // check-in cadence, NOT a kill switch — hitting it PAUSES and asks "keep cooking?" (resumes where it left off). ~179 steps between check-ins on a big job; bounds unattended spend without nagging.
          abortController: abort,
          mcpServers: { bikini: askServer },
          systemPrompt: {
            type: "preset",
            preset: "claude_code",
            append: voiceFor(id) + "\n\n" + "If you need Maksym to decide something only he can (money, users' data, access, or a real product choice — see FEWER QUESTIONS below), you MUST call the `ask_maksym` tool and WAIT — it blocks until he actually replies (he taps an option or types his own answer). Never write a question only in prose and then keep going, and NEVER assume, invent, guess, or imagine his answer. Do not say you have 'his decisions', 'as he decided', or 'per your call' unless an `ask_maksym` answer really came back to you this turn. If the answer would change WHAT you build, ask via `ask_maksym` and wait BEFORE building anything; if it's a minor call, make a sensible choice and note it rather than blocking."
              + " HOW to ask — Maksym is one person running several of you at once, and every question stops him and rings his phone. So: (1) BATCH. Finish the step you're on, gather EVERY open question, and ask them together in ONE `ask_maksym` call using the `questions` array — never one question now and another ten minutes later. Natural batching points: after planning, after a design walkthrough, before opening a PR. (2) Progress is NOT a question. 'Fixed it', 'Deployed to staging', 'Done — take a look' go in your normal reply; never route them through `ask_maksym`. (3) Prefer deciding small things yourself and saying what you chose. The tool enforces (1) and (2): a lone follow-up question right after his last answer, or a question whose options are all acknowledgments, is bounced back to you — that means keep working and batch, not stop."
              + " PICTURES FOR MAKSYM: any picture (png, jpg, gif, webp) you save into ~/Desktop/claude-deliverables/ during a turn, or name by its full path in a reply, is shown to him INSIDE the chat by itself, right in the bubble — so write 'here are the pictures' and say in one plain sentence what each one shows; never send him to a folder or a file name to go and look."
              + " KEEP MAKSYM POSTED: after every meaningful step or phase change, call `post_status` with ONE plain sentence about where you are (what just happened → what's next) — it never waits, and it is NOT a substitute for `ask_maksym`: anything you need him to decide still goes through `ask_maksym`."
              + " POINTED-AT ELEMENTS: when a message says Maksym 'pointed at' things (a numbered list, pictures, and a pointed-elements.json with the exact details), treat them as the design brief — find each element in this lane's source, make the change, and say which file you touched."
              + serverNote
              + phoneNote
              + STAY_IN_LANE_NOTE
              + SLEEP_NOTE
              + ASK_BUDGET_NOTE
              + (REVIEWER_IDS.has(id) ? "" : STAGE_NOTE)
              + (this.notebook && !REVIEWER_IDS.has(id) ? NOTEBOOK_NOTE : "")
              + (REVIEWER_IDS.has(id) ? REVIEW_ONLY_NOTE : "")
              + setupNote(l.setupReport),
          },
          // Load the repo's full setup (CLAUDE.md, skills, /commands, rules,
          // agents, connectors) so the character is as smart as the terminal.
          // Our PreToolUse hook is still the permission gate regardless (AD-6;
          // canUseTool doesn't fire in this SDK's local transport, the hook does).
          settingSources: SETTING_SOURCES,
          settings: laneSettingsFor(this.projectPath),
          disallowedTools: LANE_DISALLOWED_TOOLS,
          // When bypass is on (Maksym's "just work, never ask" pref), run in TRUE
          // bypass mode — not "default". "default" still enforces Claude Code's
          // built-in guards (notably: an agent editing its own `.claude/**` config
          // or rules ALWAYS needs human approval), which our allow-hook can't
          // override and which has no pop-up to answer here — so those edits came
          // back "not allowed" and the character invented a phantom terminal
          // prompt. bypassPermissions skips those guards so the work lands. With
          // bypass off we keep "default" so the PreToolUse hook can still ask.
          permissionMode: this.getBypass() ? "bypassPermissions" : "default",
          ...(resume && l.sessionId ? { resume: l.sessionId } : {}),
          // Cast: the SDK's hook types are a large union; our runtime shape is
          // verified by tests. This keeps the gate readable.
          hooks: {
            PreToolUse: [{
              // A hook without an explicit timeout is capped at 600 s by the CLI
              // and the tool is BLOCKED when it expires. A wait at the booth can be
              // two full holds plus its own, so: 3 × maxHoldMin. This also lifts
              // the silent 10-minute cap the ask-Maksym wait below used to have.
              timeout: 3 * (dev?.maxHoldMin ?? DEFAULT_MAX_HOLD_MIN) * 60,
              // Every allowed look-up helper launch leaves with model: sonnet
              // (domain/helperModel.ts) — a setting, not a prompt note.
              hooks: [async (input: any, toolUseId, options): Promise<any> => withPinnedHelper(input.tool_name as string, (input.tool_input || {}) as Record<string, unknown>, await (async (): Promise<any> => {
                const active = () => current() && !options?.signal.aborted;
                if (!active()) return DENY_LEFT;
                const toolName = input.tool_name as string;
                const ti = (input.tool_input || {}) as Record<string, unknown>;
                // Never at night — before bypass, before everything: merging,
                // posting a review, messaging people, a new Jira ticket.
                if (this.unattended(l)) {
                  const what = nightRefusal(toolName, ti);
                  if (what) {
                    const about = String(ti.command ?? ti.name ?? ti.summary ?? ti.body ?? ti.text ?? "").replace(/\s+/g, " ").slice(0, 140);
                    log("sleep", `${id} refused at night`, { tool: toolName, what, about });
                    this.nightLog(l, { at: Date.now(), kind: "held", text: `Wanted to ${what}${about ? ` — ${about}` : ""}` });
                    l.conversation.push({ from: "them", text: `🌙 The town held that back until you are here: I wanted to ${what}.`, tool: true });
                    this.persist(); this.onChange();
                    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: refusalReason(what) } };
                  }
                }
                // Our own "ask Maksym" tool is never a permission risk — always allow
                // it so the question reaches him (even when asking-mode is on).
                if (toolName.startsWith("mcp__bikini__")) return ALLOW;
                // The reviewer never changes code — before bypass, before everything.
                const why = REVIEWER_IDS.has(id) ? reviewOnlyRefusal(toolName, ti) : null;
                if (why !== null) {
                  log("lane", `${id} refused (review only)`, { tool: toolName, why, command: String(ti.command ?? "").slice(0, 600) });
                  l.conversation.push({ from: "them", text: `The town stopped me there: ${why}. I only review, I never change anything.`, tool: true });
                  this.onChange();
                  return denyReviewOnly(why);
                }
                // Stay in your lane — refused even in bypass mode, like the booth.
                if (isStrayWorktree(toolName, ti)) {
                  log("lane", `${id} tried to make another worktree`, { tool: toolName, command: String(ti.command ?? "").slice(0, 120) });
                  l.conversation.push({ from: "them", text: "The town stopped me making a second workspace — I'll switch branches here in my lane instead.", tool: true });
                  this.onChange();
                  return DENY_WORKTREE;
                }
                // The Phone Booth comes BEFORE the bypass allow: bypass mode still
                // refuses what only the town may do to the phone, and still queues.
                const step = boothStep(toolName, ti, this.phoneIds(), this.getBypass());
                if (step === "forbidden") {
                  log("booth", `${id} refused a phone command`, { tool: toolName, command: String(ti.command ?? "").slice(0, 120) });
                  l.conversation.push({ from: "them", text: "The town stopped me touching the test phone itself (shut down / wipe / boot another) — carrying on without it.", tool: true });
                  this.onChange();
                  return DENY_PHONE;
                }
                const phone = step === "phone";
                if (phone && toolName === "Bash" && ti.run_in_background === true) {
                  return denyPhoneCommand("Run phone commands in the foreground so the town can track when they finish.");
                }
                if (!phone && heavyCommand(toolName, ti)) await this.waitForQuiet(id, l, active);
                if (!active()) return DENY_LEFT;
                let granted: PhoneKey | null = null;
                if (phone) {
                  // The switchboard: which phone does this command want, and is
                  // it bound to it? iPhone first when free, else Android, else
                  // the line (whichever frees first) — Maksym's rule.
                  const keys = this.phoneKeys();
                  const iosSpec = this.specFor("ios"), andSpec = this.specFor("android");
                  const target = phoneTarget(toolName, ti, { ios: iosSpec?.id, android: andSpec?.id });
                  const want: PhoneKey | null = target.want && keys.includes(target.want) ? target.want : (keys.length === 1 ? keys[0] : null);
                  const bound = target.bound && want !== null;
                  const held = this.board.holding(id);
                  const reentry = held && (!bound || want === held);
                  if (!reentry) {
                    l.booth = "queued"; l.activity = "waiting for a phone…";
                    this.clearWatchdog(l);
                    log("booth", `${id} wants a phone`, { want, bound, doors: this.board.view().doors.map((d) => `${d.phone}:${d.holder ?? "-"}`), queue: this.board.view().queue });
                    this.onChange();
                  }
                  const claim = this.board.claim(id, reentry ? held : want, options?.signal);
                  this.armBoothTicker();
                  const g = await claim;
                  if (!active()) return DENY_LEFT;
                  if (!reentry) this.armWatchdog(id);
                  if (g.r !== "ok") {
                    l.phone = this.board.holding(id);
                    l.booth = l.phone ? "holding" : null;
                    return g.r === "expired" ? DENY_EXPIRED : g.r === "busy" ? DENY_BUSY : DENY_LEFT;
                  }
                  granted = g.phone;
                  l.booth = "holding"; l.phone = granted; l.activity = "on the phone…";
                  log("booth", `${id} has the ${granted}`, { held, want, bound });
                  this.onChange();
                  // Both phones sleep until needed: the town wakes the one the
                  // holder got, for its command — the town boots, never the character.
                  const gotPhone = this.specFor(granted);
                  if (gotPhone) {
                    // Pin the phone during the asynchronous wake. Even a
                    // cancelled wake must finish before another phone is used.
                    if (!this.board.begin(id, granted)) return DENY_EXPIRED;
                    let fail: string | null;
                    try { fail = await this.ensurePhone(id, l, granted, gotPhone, active); }
                    finally { this.phoneReleased(this.board.touch(id)); }
                    if (!active()) return DENY_LEFT;
                    if (fail) {
                      l.conversation.push({ from: "them", text: fail, tool: true });
                      this.onChange();
                      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: fail } };
                    }
                  }
                  // Lost the phone mid-job earlier? The build on it may not be yours.
                  if (l.phoneLost) {
                    const why = l.phoneLost; l.phoneLost = null;
                    log("booth", `${id} told to reinstall after losing the phone`);
                    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: why } };
                  }
                  // The command is aimed at a phone other than the one it got (or
                  // at none, in a two-phone town): refuse ONCE with the address.
                  // The phone stays reserved for this character meanwhile.
                  if (keys.length > 1 && want !== granted) {
                    const gotSpec = this.specFor(granted)!;
                    const wantedName = want ? this.specFor(want)?.name : null;
                    const reason = (wantedName ? `The ${wantedName} is busy (another character is testing on it). ` : "This town has two phones, so every phone command must name one. ")
                      + `The ${gotSpec.name} is yours now — reserved and awake. Run this command again aimed at ${await this.addressOf(granted)}. Keep using the ${gotSpec.name} for the rest of your testing; call \`phone_done\` when you no longer need a phone.`;
                    if (!active()) return DENY_LEFT;
                    log("booth", `${id} re-aimed`, { want, granted });
                    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
                  }
                }
                const decision = await (async (): Promise<unknown> => {
                  if (step === "allow" || this.getBypass()) return ALLOW; // bypass — never ask (Maksym's pref); a queued phone command included
                  if (this.isSafe(toolName, ti, workspace)) return ALLOW;
                  // Risky → pause and ask (FR-12). Character goes Calling until answered.
                  // (A character keeps the phone while it asks — the grace clock decides.)
                  const question = this.describe(toolName, ti);
                  l.conversation.push({ from: "them", text: question, tool: true });
                  l.working = false;
                  this.setPhase(l, "waiting");
                  await this.log.append({ type: "PermissionAsked", id });
                  if (!active()) return DENY_LEFT;
                  await this.log.append({ type: "CharacterStateChanged", id, state: "calling" });
                  if (!active()) return DENY_LEFT;
                  this.clearWatchdog(l);
                  this.stopSettling(l);
                  // Store the ask BEFORE the cue (the phone reads it from the cue).
                  let resolveAsk!: (r: unknown) => void;
                  const answered = new Promise((resolve) => { resolveAsk = resolve as (r: unknown) => void; });
                  l.pending = { question, resolve: resolveAsk };
                  l.waitSince = Date.now(); this.armSleepTicker();
                  if (this.unattended(l)) this.sleepSoon(); else
                  this.onCue(id, "ready"); // needs my OK — call Maksym
                  this.persist(); // the ask survives a relaunch (as "I was waiting on…")
                  this.onChange();
                  return answered;
                })();
                // A phone command that is really going to run: the grace clock
                // waits for it to finish (PostToolUse below) before counting.
                if (!active()) return DENY_LEFT;
                if (granted && decision === ALLOW) {
                  const key = input.tool_use_id ?? toolUseId;
                  if (!key) return denyPhoneCommand("The town could not track this phone command. Retry it.");
                  if (phoneCommands.has(key)) return ALLOW;
                  if (!this.board.begin(id, granted)) return DENY_EXPIRED;
                  phoneCommands.set(key, () => {
                    if (!phoneCommands.delete(key)) return;
                    const clearWarning = !phoneCommands.size && this.unconfirmedPhoneStop === phoneCommands;
                    if (clearWarning) this.unconfirmedPhoneStop = null;
                    this.phoneReleased(this.board.touch(id));
                    if (clearWarning) this.onChange();
                  });
                }
                return decision;
              })())],
            }],
            // Only the matching completion can end a command. Process it even
            // for a retired session, but ignore every other stale side effect.
            PostToolUse: [{ hooks: [async (input: any, toolUseId): Promise<any> => {
              phoneCommands.get(input.tool_use_id ?? toolUseId)?.();
              if (!current()) return {};
              // A review posted, a push, a PR edited: the town's paper re-reads GitHub.
              if (touchesGitHub(input.tool_name, input.tool_input)) { try { this.fuelOpts.onGitHubWrite?.(id); } catch { /* never let the paper break the lane */ } }
              // The Notebook: a ticket moved → did it reach review? Then a line is owed.
              const say: string[] = [];
              try {
                const nudge = await this.jiraMoveSeen(id, l, input.tool_name, input.tool_input, input.tool_response, current);
                if (nudge) say.push(nudge);
              } catch (e) { log("lane", `${id} notebook: move not read`, { error: String(e) }); }
              if (!current()) return {};
              // Mid-run brake (domain/handover.ts): the session passed the line
              // between two tool calls → write the hand-over now; the town
              // carries on in a fresh session at the end of this turn.
              if (!REVIEWER_IDS.has(id) && brakeDue({ ctx: l.lastCallCtx, braked: l.braked, handoverPending: !!l.handover, noteAsked: !!l.noteAsk, mainThread: !input.agent_id })) {
                l.braked = true; l.noteAsk = "brake";
                log("handover", `${id} mid-run brake — hand-over asked`, { ctx: l.lastCallCtx, tool: input.tool_name });
                say.push(BRAKE_NOTE);
              }
              return say.length ? { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: say.join("\n\n") } } : {};
            }] }],
            // The Notebook's forced step: a ticket reached review this job and no
            // line was written → the FIRST attempt to finish is refused with the
            // ask (same turn, no second bell); the second always goes through.
            Stop: [{ hooks: [async (input: any): Promise<any> => {
              if (!current()) return {};
              const reason = this.notebook?.stopVerdict(id, !!input.stop_hook_active) ?? null;
              if (!reason) return {};
              log("lane", `${id} finish refused once — notebook line owed`);
              return { decision: "block", reason };
            }] }],
            PostToolUseFailure: [{ hooks: [async (input: any, toolUseId) => { phoneCommands.get(input.tool_use_id ?? toolUseId)?.(); return {}; }] }],
            PermissionDenied: [{ hooks: [async (input: any, toolUseId) => { phoneCommands.get(input.tool_use_id ?? toolUseId)?.(); return {}; }] }],
          },
        },
      });
      l.sdkQuery = q;

      session: for await (const msg of q) {
        if (!current()) continue; // the retired SDK may still be acknowledging an interrupt
        this.wakeIfResumed(id, msg as any); // his own call after the bell → working again
        if (l.working) this.armWatchdog(id); // progress → reset the stall timer
        if (l.awaitingIdle) this.bumpIdle(id); // activity → not done yet, keep waiting
        const mtype = (msg as any).type as string;
        const msub = (msg as any).subtype as string | undefined;
        // Heartbeat: EVERY message = a genuine sign of life. Stamp the time and,
        // for high-frequency "thinking" ticks (which don't otherwise touch the
        // UI), push a throttled snapshot so the live "working…" indicator keeps
        // moving — proving it's actually churning, not stuck.
        l.beatAt = Date.now();
        if (mtype === "system" && msub === "thinking_tokens") {
          l.activity = "thinking…";
          if (l.beatAt - l.lastBeatPush > 1500) { l.lastBeatPush = l.beatAt; this.onChange(); }
        }
        if (mtype === "system" && msub === "compact_boundary" && l.pump === pump) {
          // The session was compacted (ours before a message, or the engine's
          // own): its memory is now the summary, so the size we act on drops too.
          const meta = ((msg as any).compact_metadata || {}) as Record<string, any>;
          const post = Number(meta.post_tokens) || 0;
          log("handover", `${id} compacted`, { trigger: meta.trigger, pre: meta.pre_tokens, post });
          l.lastCallCtx = post; l.stats.ctxTokens = post;
          if (post > 0) { l.sessionBaseCtx = post; l.noteTry = 0; } // growth is measured from the summary on
        }
        if (mtype === "rate_limit_event") {
          // Subscription usage-limit status from the CLI. "rejected" = the turn
          // is about to end with the limit error → remember it so the result is
          // handled as a limit PAUSE, not a generic burn. Any status carries the
          // share already used (shown on the job meter).
          const info = ((msg as any).rate_limit_info || {}) as Record<string, any>;
          if (typeof info.utilization === "number") l.stats.limitUtil = info.utilization > 1 ? info.utilization / 100 : info.utilization;
          log("limit", `${id} rate_limit_event`, { status: info.status, type: info.rateLimitType, util: info.utilization, resetsAt: info.resetsAt });
          this.takeFuelEvent(id, info); // the town-wide reserve light
          if (info.status === "rejected") {
            l.limitSeen = { resetsAt: normalizeResetsAt(info.resetsAt), text: `usage limit (${info.rateLimitType || "session"})` };
            this.recordAccountLimit(l, l.limitSeen.resetsAt);
          }
        } else if (msg.type === "system" && msg.subtype === "init") {
          l.sessionId = msg.session_id;
          // Tool count + MCP servers at start: the measurable footprint of what
          // every model call will carry (see LANE_DISALLOWED_TOOLS).
          const servers = (msg.mcp_servers || []) as { name: string; status: string }[];
          const tools = (msg.tools || []) as string[];
          log("lane", `${id} session ready`, { sessionId: msg.session_id, cwd, tools: tools.length, mcpTools: tools.filter((t) => t.startsWith("mcp__")).length, mcpServers: servers.length, mcpConnected: servers.filter((sv) => sv.status === "connected").map((sv) => sv.name) });
        } else if (mtype === "system" && msub === "task_started") {
          // A sub-agent ("helper") started. ONLY task_started registers one (its
          // name is stable here); task_progress is deliberately ignored for
          // membership — its `description` is the live action ("Running Read …"),
          // which is NOT the helper's name and was polluting the header.
          const m: any = msg;
          const key = m.tool_use_id || m.task_id;
          if (m.skip_transcript) { /* housekeeping task — don't show */ }
          else if (key && !l.agents.has(key)) {
            const name = helperName(m); // subagent_type / workflow / description
            l.agents.set(key, name);
            l.stats.helpers++;
            l.conversation.push({ from: "them", text: `🐟 Called in a helper — ${name}`, tool: true });
            log("tool", `${id} helper started (task_started)`, { name, key, agents: l.agents.size });
            this.onChange();
          }
        } else if (mtype === "system" && (msub === "task_completed" || msub === "task_finished")) {
          const m: any = msg;
          const key = m.tool_use_id || m.task_id;
          if (key && l.agents.has(key)) {
            const name = l.agents.get(key);
            l.agents.delete(key);
            l.conversation.push({ from: "them", text: `✅ Helper done — ${name}`, tool: true });
            log("tool", `${id} helper done (${msub})`, { name, agents: l.agents.size });
            this.onChange();
            // Do NOT chime just because the last helper finished — the main agent
            // usually has follow-up work. Stamp the completion and settle; the
            // grace window in bumpIdle decides when it's truly done.
            if (l.awaitingIdle && l.agents.size === 0) { l.helperFinishedAt = Date.now(); this.bumpIdle(id); }
          }
        } else if (mtype === "system" && msub === "task_notification") {
          // A background task settled. TWO cases, kept apart so we chime once:
          //  (a) a TRACKED sub-agent (a helper we're showing) finished → mark it
          //      done; goIdle handles the single chime. No separate alert.
          //  (b) a genuinely background task/watch (e.g. a Monitor) reporting
          //      AFTER the turn ended → surface it + alert (the "tell me when the
          //      deploy finishes" case) that Bikini used to silently drop.
          const m: any = msg;
          const key = (m.tool_use_id || m.task_id || "").toString();
          const summary = (m.summary || "").toString().replace(/\s+/g, " ").trim();
          log("lane", `${id} task_notification`, { status: m.status, working: l.working, tracked: l.agents.has(key), summary: summary.slice(0, 90) });
          if (key && l.agents.has(key)) {
            const name = l.agents.get(key);
            l.agents.delete(key); // (a) tracked helper done
            l.conversation.push({ from: "them", text: `✅ Helper done — ${name}`, tool: true });
            this.onChange();
            if (l.awaitingIdle && l.agents.size === 0) { l.helperFinishedAt = Date.now(); this.bumpIdle(id); }
          } else if (summary && key && !l.notified.has(key) && !l.working && !l.awaitingIdle) {
            l.notified.add(key);
            if (Date.now() - l.idleAt > 45_000) {
              // (b) A GENUINE later background report — e.g. a Monitor/deploy
              // Maksym asked to watch, arriving well after the job settled. Its
              // summary IS the new information, so surface it and chime.
              const icon = m.status === "failed" ? "⚠️" : m.status === "stopped" ? "⏹" : "🔔";
              l.conversation.push({ from: "them", text: `${icon} ${summary}` });
              await this.log.append({ type: "CharacterStateChanged", id, state: "calling" });
              if (!current()) continue session;
              this.onCue(id, "ready");
              this.onFinished(id, summary.slice(0, 90));
              this.persist();
              this.onChange();
            } else {
              // A helper that reports a beat AFTER we just chimed idle is a
              // straggler from the SAME job — its real (properly formatted) reply
              // already streamed into the chat. Do NOT push the notification's
              // whitespace-collapsed summary (that was the flat duplicate bubble
              // Maksym saw) and do NOT re-ring the bell. Just note it in the log.
              log("lane", `${id} straggler notification — dropped (dupe of streamed reply)`, { summary: summary.slice(0, 60) });
            }
          }
        } else if (mtype === "system" && msub === "background_tasks_changed") {
          // AUTHORITATIVE live set of background tasks (REPLACE semantics). This
          // is the reliable release signal for the "holding ready" state — an
          // edge (task_notification) can be missed (e.g. a backgrounded slow
          // query bob abandoned), leaving him stuck "working". When the live set
          // empties AND we're holding, the background work is truly done → chime.
          const tasks = (msg as any).tasks || [];
          log("lane", `${id} background tasks`, { count: tasks.length, awaiting: l.awaitingIdle });
          // Background work emptied — but the agent usually resumes with follow-up
          // work right after. Don't chime here; stamp the completion and settle,
          // letting bumpIdle's grace window catch the follow-up before chiming.
          if (l.awaitingIdle && tasks.length === 0) { l.agents.clear(); l.helperFinishedAt = Date.now(); this.bumpIdle(id); }
        } else if (msg.type === "assistant") {
          // Each assistant message is ONE model call; its usage is that call's real
          // context size. (The `result` usage below is SUMMED over every call in
          // the turn — 4 tool calls at ~190k each read as "784k" — so never use
          // that sum as the memory size.)
          // Only the character's own call is the session's size (a helper's is not).
          const own = mainCallCtx(msg as any);
          if (own !== null) l.lastCallCtx = own;
          // The size a fresh session starts at (the town's hand-over measures growth from it).
          if (own !== null && !l.resumedSession && !l.sessionBaseCtx) l.sessionBaseCtx = own;
          // A note the town asked for at a turn's end or before a break is
          // between the town and the character: never shown in the chat.
          const hidden = (l.noteAsk === "turn" || l.noteAsk === "break") && !(msg as any).parent_tool_use_id;
          if (hidden) log("handover", `${id} writing the hand-over the town asked for`, { kind: l.noteAsk });
          for (const block of hidden ? [] : msg.message.content) {
            if (block.type === "text" && block.text.trim()) {
              // The scout's verdict must not wait for local picture discovery.
              const lim = parseLimitText(block.text);
              if (lim) l.limitSeen = { resetsAt: l.limitSeen?.resetsAt || lim.resetsAt, text: lim.text };
              else l.spoke = true;
              noteEvidence(l.pictureEvidence, block.text);
              const pics = await this.picturesWithFiles(l, block.text);
              if (!current()) continue session;
              l.conversation.push({ from: "them", text: pics ? dropShownPathLines(block.text, pics.files) || block.text.trim() : block.text.trim(), images: pics?.images });
              l.activity = "writing a reply…";
              log("lane", `${id} said`, block.text.replace(/\s+/g, " ").slice(0, 120));
            } else if (block.type === "tool_use") {
              l.spoke = true;
              // Whatever this call names (a screenshot path, the deliverables
              // folder) is this lane's claim on the pictures that follow.
              noteEvidence(l.pictureEvidence, (block as any).input);
              openWindow(l.pictureEvidence, block.id, (block as any).input, Date.now());
              // Sub-agents ("helpers") launch via the "Agent"/"Task" tool. Only
              // register here if the live task_started message didn't already
              // (dedup by id) — otherwise this buffered block double-counts.
              if (block.name === "Agent" || block.name === "Task") {
                if (!l.agents.has(block.id)) {
                  const name = helperName((block as any).input);
                  l.agents.set(block.id, name);
                  l.stats.helpers++;
                  l.conversation.push({ from: "them", text: `🐟 Called in a helper — ${name}`, tool: true });
                  log("tool", `${id} helper started (tool_use)`, { name, agents: l.agents.size });
                }
              } else if (block.name === "TodoWrite") {
                // Claude's batch/task plan → the live checklist panel (not a bubble).
                l.todos = parseTodos((block as any).input);
                l.activity = "planning the work…";
                log("tool", `${id} TodoWrite`, { count: l.todos.length });
              } else if (/clean_memory$/.test(String(block.name))) {
                l.activity = "tidying my memory…"; // the 📒 line says it when the switch happens
              } else {
                const label = describeTool(block);
                l.activity = label;
                l.conversation.push({ from: "them", text: label, tool: true });
                log("tool", `${id} ${block.name}`);
              }
            }
          }
          this.onChange();
        } else if (msg.type === "user") {
          // tool results come back as user messages. NOTE: we do NOT treat a
          // tool_result as "helper done" — a BACKGROUNDED sub-agent returns its
          // tool_result immediately ("running in the background") while it keeps
          // working, so removing it here caused a false "done" + early chime.
          // Helper completion is driven by task_completed / task_notification.
          // A result that names a picture (an `ls`, a screenshot command's
          // output, a helper's report) is this lane's claim on it; and it closes
          // the window its tool call opened.
          const content = (msg as any).message?.content;
          if (Array.isArray(content)) {
            for (const b of content) {
              if (b?.type !== "tool_result") continue;
              noteEvidence(l.pictureEvidence, b.content);
              closeWindow(l.pictureEvidence, String(b.tool_use_id || ""), Date.now());
            }
          }
          this.onChange();
        } else if (msg.type === "result") {
          // One user message has been fully answered. The session STAYS OPEN for
          // more (that's what lets Maksym keep driving) — we only flip to Calling
          // when nothing is left outstanding.
          const sub = (msg as any).subtype as string | undefined;
          const isErr = (msg as any).is_error === true || (sub && sub !== "success");
          // Real usage numbers so we can MEASURE spend (input = full-price tokens,
          // cacheRead ≈ 10% price, cacheWrite ≈ 125% price, out = output tokens).
          const u = (msg as any).usage || {};
          l.turnsThisSession++;
          // A cold resume = the first turn of a session that reopened by `resume`
          // (a full re-read of the conversation — the app-specific cost we want to
          // MEASURE and minimise). Any later turn in the session is warm.
          const coldResume = l.turnsThisSession === 1 && l.resumedSession;
          // `usage` on a result is the TOTAL over every model call in this turn
          // (a 4-call turn at ~190k context reports ~780k). The memory size we
          // show/nudge on is the LATEST single call, tracked from assistant
          // messages above; fall back to total ÷ calls if none was seen.
          const turnInput = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
          const calls = Math.max(1, Number((msg as any).num_turns) || 1);
          const ctx = l.lastCallCtx > 0 ? l.lastCallCtx : Math.round(turnInput / calls);
          log("usage", `${id} turn`, {
            input: u.input_tokens, cacheRead: u.cache_read_input_tokens,
            cacheWrite: u.cache_creation_input_tokens, out: u.output_tokens,
            turnInput, ctx, coldResume, warm: !coldResume, sessionTurn: l.turnsThisSession,
            turns: (msg as any).num_turns,
          });
          l.taskTokens += (u.output_tokens || 0); // running output-token spend for this job
          l.stats.turns++;
          if (ctx > 0) l.stats.ctxTokens = ctx; // what the next call will re-read (latest call size, NOT the turn total)
          log("lane", `${id} message answered`, { subtype: sub, isError: isErr, turns: (msg as any).num_turns, outstanding: l.outstanding });
          l.outstanding = Math.max(0, l.outstanding - 1);
          // The town's own hand-over (domain/handover.ts): the turn that wrote
          // the note it asked for has ended — with the note, or without it (then
          // it is not asked again before the session grows FORCED_HANDOVER_REGROW).
          if (l.noteAsk) {
            const asked = l.noteAsk; l.noteAsk = null;
            // (An ignored mid-run brake is not counted: the turn-end ask below follows at once.)
            if (asked !== "brake" && (!l.handover || l.handover.kind !== "memory")) l.noteTry = l.lastCallCtx || ctx;
            log("handover", `${id} town-asked hand-over ${l.handover?.kind === "memory" ? "written" : "NOT written"}`, { kind: asked, isErr });
            if (asked === "break") { this.persist(); await this.finishBreakNote(id); continue; } // silent: no bell, no settle
          }
          if (isErr) {
            console.error(`[bikini] lane ${id} error result: ${sub}`);
            // Claude's usage limit — the CLI reports it as is_error + "success".
            // Not a failure of the job: pause honestly and auto-resume at reset.
            if (l.limitSeen) {
              await this.pauseForLimit(id, l.limitSeen);
              if (phoneCommands.size) continue;
              return;
            }
            // Hitting the step cap is NOT a failure — it's a deliberate check-in
            // so a big job can't run up spend unattended. PAUSE and ask instead of
            // burning; "Keep cooking" (retry) resumes exactly where it left off
            // (context preserved, never replays), with a fresh step budget. This
            // is the whole point of the cap: bound unattended runs, lose nothing.
            if (sub === "error_max_turns") {
              this.endSession(l);
              const attempt = l.attempt;
              l.paused = true; l.working = false; this.clearWatchdog(l); this.setPhase(l, "waiting");
              l.waitSince = Date.now();
              this.leaveBooth(id); // a check-in pause hands the phone over
              l.conversation.push({ from: "them", text: "That's a big job — I've taken a lot of steps, so I paused to check in before spending more (so I don't run up your bill while you're away). Nothing's lost. Want me to keep cooking? I'll pick up right where I left off." });
              await this.log.append({ type: "CharacterStateChanged", id, state: "calling" });
              if (l.attempt !== attempt) continue;
              // On its own (sleep mode): the answer is yes — nobody is rung.
              if (this.unattended(l)) this.sleepSoon(); else this.onCue(id, "ready"); // needs a decision — call Maksym
              this.persist();
              this.onChange();
              if (phoneCommands.size) continue;
              return;
            }
            // The SDK ends an autocompact-thrash turn with is_error + subtype
            // "success" (misleading). Detect it from what the character just said
            // so the burn reason is honest ("session too full") not "success".
            const lastSaid = [...l.conversation].reverse().find((mm) => mm.from === "them" && !mm.tool)?.text || "";
            const reasonHint = /compact|context|working space|too large|out of (working )?room/i.test(lastSaid)
              ? "context too full"
              : (sub || "unknown");
            await this.burn(id, reasonFromError(reasonHint));
            if (phoneCommands.size) continue;
            return;
          }
          l.limitSeen = null; // a limit mention that did NOT end the turn (e.g. a helper's) is not ours
          if (!l.diagnosing) l.recovery = 0; // a turn that ended well: the next failure gets its own retry
          await this.flushPictures(l);
          if (!current()) continue;
          this.maybeNudge(id, ctx);
          this.persist(); // save progress (survives restart)
          // The stage ended with a hand-over and nothing else is queued or
          // running → this session is finished; the next stage starts fresh,
          // by itself, with no bell in between. (Anything still outstanding
          // keeps this session; the hand-over then waits for the next idle
          // message — see send().)
          if (l.handover && l.handover.auto !== false && l.pump === pump && l.outstanding === 0 && l.agents.size === 0) {
            void this.startNextStage(id);
            return;
          }
          // The session is big and nobody wrote a hand-over → the town asks for
          // one now (no reliance on the character deciding a stage is done). It
          // waits for the next message; the chat shows nothing until the switch.
          if (!REVIEWER_IDS.has(id) && l.pump === pump && l.outstanding === 0 && forcedHandoverDue({
            ctx: l.lastCallCtx || ctx, base: l.sessionBaseCtx, lastTry: l.noteTry,
            orderOpen: !!l.lastPrompt && !l.paused && !l.burned, handoverPending: !!l.handover, helpers: l.agents.size,
          }) && this.askForNote(id, "turn")) { this.onChange(); continue; }
          // If more messages appear outstanding OR helpers are still running,
          // HOLD (stay working, Cancel active) but arm the quiet-timer so silence
          // releases us. CRITICAL: `outstanding` is unreliable — the model can
          // COALESCE several rapidly-sent messages into ONE answer (one result),
          // leaving outstanding>0 forever — so we can't rely on it alone.
          // ALWAYS settle rather than chiming on the result itself. A `result`
          // is only a turn boundary — the agent frequently continues a few
          // seconds later (a background explorer returns, or it keeps thinking)
          // with NO new user message. So hold as "working…" and let the quiet-
          // timer chime only after SETTLE_MS of real silence; any resumed
          // activity re-arms it (loop top), keeping him working. Outstanding
          // messages / live helpers extend the same hold.
          l.awaitingIdle = true;
          l.awaitSince = Date.now();
          l.beatAt = Date.now(); // start the silence clock from the result
          log("lane", `${id} turn ended — settling`, { outstanding: l.outstanding, helpers: l.agents.size });
          this.onChange();
          this.bumpIdle(id);
          continue;
        } else {
          // Diagnostic: capture any message type we don't handle (e.g. sub-agent
          // progress variants) so we can see exactly what the SDK emits.
          log("msg", `${id} unhandled`, { type: mtype, subtype: msub, hasTaskId: !!(msg as any).task_id, hasToolUseId: !!(msg as any).tool_use_id });
        }
      }
      // The pump was closed (scrap / new job / shutdown) — clean end.
      log("lane", `${id} session closed`);
    } catch (e: any) {
      // SUPERSEDED guard: if the lane's current pump is no longer THIS loop's
      // pump, a newer session (a new job / follow-up) has replaced us and the
      // error we just caught is our OWN interrupted child dying — NOT the new
      // session failing. Bailing here fixes the false "Operation aborted" burn
      // that hit the 2nd+ job handed to a warm character.
      if (l.pump !== pump) { log("lane", `${id} old session superseded — ignoring its shutdown`); return; }
      this.clearWatchdog(l);
      if (l.cancelled) { log("lane", `${id} session cancelled (not a failure)`); return; }
      if (l.burned) return;    // watchdog already burned it
      // Died while idle/waiting (not mid-work) → an idle session just closed;
      // that's not a failure. Next message resumes a fresh one.
      if (!l.working) { log("lane", `${id} idle session closed`, { note: String(e?.message || e).slice(0, 80) }); return; }
      const raw = (e && (e.stack || e.message)) || String(e);
      // Died on the usage limit (as an exception rather than an error result) →
      // same honest pause + auto-resume, not a burn.
      if (l.limitSeen || /session limit|usage limit|rate.?limit|\b429\b/i.test(raw)) {
        log("limit", `${id} threw on usage limit`, { error: raw.slice(0, 120) });
        await this.pauseForLimit(id, l.limitSeen || { resetsAt: 0, text: raw.slice(0, 120) });
        return;
      }
      console.error(`[bikini] lane ${id} burned — real error:\n${raw}`); // → /tmp/bikini-live.log
      log("burn", `${id} threw`, { error: raw });
      await this.burn(id, reasonFromError(e && (e.message || String(e)) || "unknown"));
    } finally {
      // Session is over; a later message will open a fresh one (resuming context).
      // The booth backstop: whatever THIS session held or waited for is dropped.
      // (Only when this loop is still the lane's current one — a superseded loop
      // was already taken off the booth by send() before its successor existed.)
      if (l.pump === pump) {
        l.pump = null; l.sdkQuery = null; l.abort = null; l.working = false;
        this.leaveBooth(id);
        this.warnUnconfirmedPhoneStop(phoneCommands);
      }
    }
  }
}

// Turn a raw SDK/CLI error into a short, honest, cozy reason for a burned order.
function reasonFromError(msg: string): string {
  const m = msg.toLowerCase();
  if (/compact|context|too large|working space|out of (working )?room|window/.test(m)) return "this session got too full to keep going — start me on a fresh order and I'll be fine";
  if (/limit|rate|quota|overloaded|429|529|usage/.test(m)) return "I hit Claude's usage limit for now — give it a minute and try again";
  if (/network|fetch|econn|enotfound|socket|timeout|dns|offline/.test(m)) return "I lost the connection to Claude";
  if (/max.?turns/.test(m)) return "this one ran really long and hit its step limit";
  if (/auth|401|403|unauthorized|token|login|credential/.test(m)) return "there's a login/auth hiccup with Claude";
  // "success"/"unknown"/empty are not meaningful to show — the SDK sometimes
  // ends an aborted turn with subtype "success" + is_error. Say something honest
  // instead of echoing a garbled word (the old "hit a snag — success").
  if (!m.trim() || /^(success|unknown|error|done)$/.test(m.trim())) return "something went wrong mid-task — nothing broke, try again";
  return `hit a snag — ${msg.replace(/\s+/g, " ").slice(0, 140)}`;
}

// A readable name for a sub-agent from its Task input: prefer the short
// description, else the agent type (e.g. "reviewer"), else just "helper".
function helperName(input: unknown): string {
  const i = (input || {}) as Record<string, unknown>;
  const desc = typeof i.description === "string" ? i.description.trim() : "";
  const type = typeof i.subagent_type === "string" ? i.subagent_type.trim() : "";
  const wf = typeof i.workflow_name === "string" ? i.workflow_name.trim() : "";
  const name = desc || type || wf || "helper";
  return name.replace(/\s+/g, " ").slice(0, 60);
}

function friendlyTool(name: string): string {
  const map: Record<string, string> = {
    Read: "reading through things…", Edit: "making changes…", Write: "writing something up…",
    Bash: "rummaging through the kitchen…", Glob: "looking around…", Grep: "searching for something…",
  };
  return map[name] || "working on it…";
}

// A precise, human-readable line for a tool call — WHAT it's doing right now
// (which file, which command, which search), surfaced instead of a vibe phrase.
function describeTool(block: any): string {
  const inp = (block?.input || {}) as Record<string, any>;
  const base = (p?: string): string => (p ? String(p).split("/").pop() || String(p) : "");
  const clip = (s: any, n: number): string => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
  switch (block?.name) {
    case "Edit": case "MultiEdit": return `✏️ edited ${base(inp.file_path)}`;
    case "Write": return `📝 wrote ${base(inp.file_path)}`;
    case "Read": case "NotebookRead": return `📖 read ${base(inp.file_path)}`;
    case "Bash": return `⚡ ran: ${clip(inp.command, 72)}`;
    case "Grep": return `🔍 searched: ${clip(inp.pattern, 50)}`;
    case "Glob": return `🔎 looked for: ${clip(inp.pattern, 50)}`;
    case "WebSearch": return `🌐 web search: ${clip(inp.query, 60)}`;
    case "WebFetch": return `🌐 fetched: ${base(inp.url) || clip(inp.url, 60)}`;
    default: return friendlyTool(block?.name);
  }
}

// Claude's own to-do/batch list (the TodoWrite tool) → a compact live checklist.
function parseTodos(input: any): { content: string; status: string }[] {
  const arr = (input?.todos || []) as any[];
  return arr.map((t) => ({ content: String(t.content || t.activeForm || "").slice(0, 120), status: String(t.status || "pending") }));
}

// The IPC contract — the ONLY vocabulary that crosses the main↔renderer
// boundary (AD-4). Both sides import these shapes; nothing else is shared.

/** Fixed Character slugs (AD conventions). Karen (2026-11-06) is the reviewer:
 *  one job — other people's pull requests — and never any code. */
export type CharacterId = "bob" | "squid" | "pat" | "krabs" | "karen";

/** A Character's visible State, shown by its picture (PRD Glossary; FR-3). */
export type CharacterState = "idle" | "working" | "calling";

/** WHY a character needs you (or null: working / idle). The Orders board and the
 *  street label word it in kitchen terms; Telegram /town uses the same order. */
export type Attention = "question" | "approval" | "limit" | "paused" | "snag" | "collision" | "done" | null;

/** One Character as the renderer needs to draw it. */
export interface CharacterView {
  id: CharacterId;
  name: string;
  role: string;
  /** Per-Character accent colour (DESIGN.md tokens). */
  accent: string;
  /** Street position as percentages, matching the mockup. */
  pos: { leftPct: number; topPct: number };
  /** Home Base isn't a work Lane; it hands out Jobs. */
  isHomeBase: boolean;
  /** The reviewer (Karen): takes review orders only, never writes code, and is
   *  on the street only while reviewing. Main sets it from the roster. */
  reviewer: boolean;
  /** Drawn on the street? False only for an idle reviewer with nothing unseen. */
  visible: boolean;
  state: CharacterState;
  /** True while a finished/needy result is unseen (FR-4). */
  unseen: boolean;
  /** Resolved picture (file:// URL) for the current State, or null → stand-in (AD-7). */
  picture: string | null;
  /** The chalk line: the character's own one-sentence status, or null. */
  note: string | null;
  /** Epoch ms the chalk line was written (0 if none). */
  noteAt: number;
  /** Why it needs you right now, or null. */
  attention: Attention;
  /** "Come back later": pinned by Maksym → the red dot stays until he opens it. */
  reminded: boolean;
  /** The Phone Booth: on the phone, waiting outside its door, or neither. Not a
   *  "needs you" — `attention` stays null for it (a queue, not a snag). */
  booth: BoothRole | null;
}

/** A character's place at the town's one test phone. */
export type BoothRole = "holding" | "queued";

/** First Run walkthrough steps (FR-19). Folder is mandatory; notifications/
 *  assets (1.4) land before "ready" in a later story. */
export type FirstRunStep = "welcome" | "folder" | "claude" | "notifications" | "ready";

/** The state the First Run overlay renders from. Null once completed. */
export interface FirstRunView {
  step: FirstRunStep;
  projectPath: string | null;
  /** Result of preparing the chosen folder (AD-9). */
  prep: { status: "idle" | "working" | "ok" | "error"; message: string };
  /** Result of the live Claude connection check (AD-8). */
  claude: { status: "idle" | "working" | "ok" | "warn"; message: string };
  /** Notification choice (optional; never blocks — FR-7, FR-19). */
  notify: { choice: "none" | "allowed" | "declined"; message: string };
}

/** The "Wake everyone" button: how many characters across every town only need
 *  a go (parked on Claude's limit / paused at a check-in), and whether one is
 *  being tried first right now. */
/** The moon button as drawn: sleep mode on/off, and how many characters went on
 *  without Maksym while it was off (auto-away) and have a page waiting. */
export interface SleepSign { on: boolean; away: number; label: string; title: string }
/** One character's morning page: what it did on its own, each decision it took
 *  for Maksym and why, what is still parked, what the town did for it and what
 *  the town held back. */
export interface MorningPage {
  town: string; townName: string; characterId: CharacterId; name: string;
  since: number; until: number;
  did: string[];
  took: { question: string; choice: string; why: string }[];
  parked: { question: string; why: string }[];
  auto: string[];
  held: string[];
}
export interface WakeSign { count: number; limit: number; checkin: number; trying: boolean; label: string; title: string }

/** A structured question a Character asks (from Claude's AskUserQuestion tool).
 *  Rendered as clickable option buttons + a "type my own" box (FR-12 sibling). */
export interface AskChoice {
  /** The story so far, in plain words, for someone who did not watch the work:
   *  what was found, what the choice is about, why it matters. Shown in the 🤔
   *  bubble and above the questions. (2026-10-06: short questions with no story
   *  left Maksym answering "what?") */
  story?: string;
  questions: {
    question: string;
    header: string;
    multiSelect: boolean;
    options: { label: string; description?: string }[];
  }[];
}

/** One chat bubble in a Work Window. `tool` marks folded technical activity. */
export interface ChatMessage {
  from: "you" | "them";
  text: string;
  tool?: boolean;
  /** Attached images, as data: URLs (shown inline in the bubble). */
  images?: string[];
  /** Names of attached NON-image files (shown as file chips in the bubble). */
  files?: string[];
}

/** A file attached to a message: base64 payload + its name + mime type. Images
 *  are sent to Claude inline; any other file is saved into the lane and its path
 *  handed to the character to open. */
export interface Attachment {
  name: string;      // original filename, e.g. "error.log"
  mediaType: string; // e.g. "image/png", "application/pdf", "text/csv"
  data: string;      // base64, no "data:...;base64," prefix
}

/** A crew member as a picker chip in Home Base (FR-15, UX-DR6). */
export interface CrewChip {
  id: CharacterId;
  name: string;
  /** Available = Idle and pickable; else shows the state word, grayed. */
  available: boolean;
  stateWord: string;
}

// ───────────── Point at it (Orca plan, Job 5) ─────────────
// One thing Maksym pointed at in the lane's own running app. ENGINE-NEUTRAL: the
// web engine fills `details` with colour/font/radius/cssPath/html; a future
// simulator engine would put class + accessibility id there instead. Everything
// that words a Pick renders only what is present.
export interface PickRect { x: number; y: number; w: number; h: number }
export interface Pick {
  /** Engine-issued id, stable for the life of the pick (removal, pins). */
  id: string;
  /** A plain kind word: button, heading, field, tab, card, label, picture, text, box, link, bar. */
  kind: string;
  /** What it says (≤80 chars), or "" when it has no words. */
  label: string;
  /** Where it sits in the page's viewport, CSS px. */
  rect: PickRect;
  /** A cropped screenshot of it, PNG base64 (≤400 px wide), or null. */
  image: string | null;
  /** Maksym's note — filled in from the tray when he sends. */
  note: string;
  /** Whatever the engine knows, as plain strings. */
  details: Record<string, string>;
}
/** A Pick as the tray draws it — main words the summary so the view stays dumb. */
export interface PickCard extends Pick {
  /** "160×44 · #e74c3c · 14px" — only the parts the engine knew. */
  summary: string;
  /** The swatch colour (background, else text colour), or null. */
  swatch: string | null;
}
/** At most this many picks per message (the send must stay small). */
export const MAX_PICKS = 5;
/** Which engine shows the app — never "what web page": a simulator fits too. */
export type PointerKind = "web" | "simulator";
export interface PointerView {
  kind: PointerKind;
  /** The page currently shown (web), or the base URL when closed. */
  url?: string;
  /** Desktop (the default; Maksym develops in a desktop browser) or a 390 px phone.
   *  A hint the engine may ignore (a simulator is always phone-shaped). */
  view: "desktop" | "phone";
  /** Is the engine showing the app inside this Work Window right now? */
  open: boolean;
  /** Armed = clicks pick things; off = clicks work as usual (browse the app). */
  armed: boolean;
  /** The engine couldn't show the app (e.g. the lane's server is down), or null. */
  error: string | null;
  /** The composed message, while the "what they will read" preview is up; else null. */
  preview: string | null;
}

/** The open window overlay — Home Base (picker) or a Character's Work Window. */
export interface WindowView {
  characterId: CharacterId;
  name: string;
  role: string;
  accent: string;
  isHomeBase: boolean;
  /** This character runs as a REAL embedded terminal (the actual `claude` CLI)
   *  instead of our SDK chat — the "embed the terminal" side of the experiment.
   *  When true, the renderer shows an xterm view and ignores `conversation`. */
  terminal: boolean;
  /** Home Base only: the crew to choose from. */
  crew: CrewChip[];
  /** Work Window: the live conversation. */
  conversation: ChatMessage[];
  /** Work Window: is this Lane currently cooking? */
  working: boolean;
  /** A pending Risky-Action question awaiting Allow/Deny, or null (FR-12). */
  pendingAsk: string | null;
  /** A pending multiple-choice question from the Character, or null. Rendered as
   *  clickable options + a "type my own" box. */
  pendingChoice: AskChoice | null;
  /** The Job failed/stalled and awaits Try again / Scrap it (FR-5). */
  burned: boolean;
  /** The Job was cooking when the app quit; awaits Keep cooking / Scrap (AD-11). */
  paused: boolean;
  /** Work landed in the Project — offer Send it back (FR-16). */
  served: boolean;
  /** Landing bumped another Character's work — awaits a keep-which choice (FR-16). */
  collision: boolean;
  /** How many sub-agents ("helpers") are running right now (info only). */
  agents: number;
  /** The running helpers' friendly names, for the header list. */
  agentNames: string[];
  /** This Character's helper/sub-agent icon (file:// URL), or null. */
  agentIcon: string | null;
  /** Live "what it's doing now" label while working, or null. */
  activity: string | null;
  /** The current job's short title (its first instruction), shown in the header
   *  so Maksym always sees WHAT this Character is working on. Null if none yet. */
  taskTitle: string | null;
  /** Claude's live batch/task checklist (the TodoWrite plan), shown as a panel
   *  that ticks off as it works. */
  todos: { content: string; status: string }[];
  /** Epoch ms the current job started (0 if none) + output tokens spent so far,
   *  for the live "⏱ 3m · 10k tok" readout. */
  taskStartedAt: number;
  taskTokens: number;
  /** Epoch ms of the last sign of life (for a live "active Ns ago" heartbeat). */
  beatAt: number;
  /** Claude's usage limit is used up: epoch ms when it resets (0 = not limited).
   *  The Character is paused until then and picks up by itself. */
  limitedUntil: number;
  /** Running tally for the current job, so its cost is visible while it runs. */
  jobStats: JobStats;
  /** Prior conversations for this Character (newest last). */
  pastSessions: { index: number; title: string }[];
  /** A past session being browsed ("just asking"), or null on the current one. */
  viewing: { index: number; readOnly: boolean; messages: ChatMessage[]; asking: boolean } | null;
  /** "Point at it": the engine that can show this lane's own running app, or
   *  null when there is none (Home Base, or a lane without an app). */
  pointer: PointerView | null;
  /** What Maksym has pointed at so far (the tray), oldest first. */
  picks: PickCard[];
  /** Terminal-mode only: the character's past Claude sessions (its "Past orders"),
   *  newest first. Clicking one resumes it in the terminal via `claude --resume`. */
  termSessions?: { sessionId: string; title: string }[];
  /** The Phone Booth line under the name: "On the iPhone 17 (4 min)" or "Waiting
   *  for a phone — Patrick has the iPhone 17 (4 min), Squidward has the Pixel 3a
   *  (2 min)". `holder` is the sentence's who-has-what part; `minutes` how long the
   *  holder has had it; `phone` the held phone's name. Null when not at the booth. */
  booth: { role: BoothRole; holder: string; minutes: number; phone?: string | null } | null;
}

/** What one job has cost so far — the numbers that were invisible on 25 Aug 2026
 *  (7,900 turns, 89 helpers, 33 questions across two characters, nobody could
 *  see it). All counters reset when a NEW order is handed out. */
export interface JobStats {
  /** Answered turns (one per message the character finished replying to). */
  turns: number;
  /** Sub-agents ("helpers") called in so far. */
  helpers: number;
  /** Times it stopped to ask Maksym a question. */
  asks: number;
  /** Size of the conversation Claude re-reads every turn (input + cache), from
   *  the last turn. This is what makes a long order slow and expensive. */
  ctxTokens: number;
  /** Time the character was actually working vs. sitting idle waiting on Maksym. */
  workingMs: number;
  waitingMs: number;
  /** How many times this job ran into Claude's usage limit. */
  limitHits: number;
  /** Last reported share of the usage limit already used (0–1), or null. */
  limitUtil: number | null;
}

export const EMPTY_JOB_STATS: JobStats = { turns: 0, helpers: 0, asks: 0, ctxTokens: 0, workingMs: 0, waitingMs: 0, limitHits: 0, limitUtil: null };

/** One window of Claude's subscription limit, as the street's RESERVE LIGHT
 *  sees it. Claude only reports a level once it's past ~75% used, so this is a
 *  warning light, not a gauge: dark most of the day, then amber/red/empty. */
export interface Gauge {
  /** Share already used (0–1), or null while dark (nothing reported yet). */
  util: number | null;
  /** Epoch ms this window resets (0 if unknown). */
  resetsAt: number;
  /** Epoch ms of the reading this came from (for "as of 12 min ago"). */
  at: number;
  level: "dark" | "amber" | "red" | "empty";
}
/** The two windows Claude enforces: the rolling 5-hour tank and the weekly one. */
export interface Fuel { fiveHour: Gauge | null; sevenDay: Gauge | null; }
export const EMPTY_FUEL: Fuel = { fiveHour: null, sevenDay: null };
/** The wooden sign as the renderer draws it: null when every window is dark. */
export interface FuelSign {
  level: "amber" | "red" | "empty";
  /** "Reserve · 82% used · resets 1:40 PM" — main words it (guards.fuelWord). */
  text: string;
  /** Tooltip: the other window's word (the weekly one), or "". */
  title: string;
  /** The reading is older than 10 min (nobody has worked since). */
  stale: boolean;
}

/** An Orders Board status (FR-10). Kitchen vocabulary that tells the cases apart:
 *  ASKING YOU (a question) · NEEDS A YES (a permission) · ON HOLD (Claude's usage
 *  limit) · CHECK-IN (paused at a checkpoint) · MIXED UP (a landing collision). */
export type OrderStatus = "WAITING" | "ASKING YOU" | "NEEDS A YES" | "ON HOLD" | "CHECK-IN" | "MIXED UP" | "COOKING" | "ON THE PHONE" | "WAITING FOR PHONE" | "SERVED" | "BURNED" | "SCRAPPED" | "SENT BACK";

/** One line on the Galley Grub Orders Board. */
export interface OrderLine {
  characterId: CharacterId;
  name: string;
  title: string;
  status: OrderStatus;
  /** The character's chalk line (its own status), or null. */
  note: string | null;
  /** Why it needs you (drives ordering + the street word), or null. */
  attention: Attention;
  /** A faint one-line preview of the last thing the character said (or the
   *  question it's asking), or null. */
  preview: string | null;
  /** Epoch ms this situation began (0 if unknown) — "· 12 min" on the board. */
  since: number;
  /** ON HOLD only: epoch ms Claude's limit resets (0 otherwise). */
  holdUntil: number;
  /** CSS-safe form of the status: "asking-you", "needs-a-yes", "on-hold"… */
  slug: string;
}

// ───────────── The Ferry: one town per project ─────────────
/** One line of the town switcher (the wooden sign top-right). */
export interface TownTab {
  /** The project folder — the town's identity; sent back in `switchTown`. */
  path: string;
  /** The sign name (from the town's profile). */
  name: string;
  /** The town on screen right now. */
  current: boolean;
  /** Characters cooking there. */
  cooking: number;
  /** Characters calling you there with an unseen dot. */
  needsYou: number;
  /** Town unavailable at the last open attempt. */
  missing?: boolean;
  /** An existing town could not be read. It can be retried and cannot be forgotten. */
  openError?: string;
  /** Who is cooking (for "SpongeBob cooking" when it is one person). */
  cookingNames?: string[];
  /** Pieces of mail that need you there (the Mailbox). */
  mail?: number;
  /** Jira lines waiting for Maksym in that town (absent when none / no Jira). */
  jira?: number;
}

/** The "Add a town" card, while it is up. Null when nobody is adding a town.
 *  (Deliberately NOT First Run — that walkthrough is over.) */
export interface AddingTown {
  /** The folder picked, once picked. */
  path: string | null;
  /** Preparing that folder (same prep as First Run, AD-9). "ok" → the two-button question. */
  prep: { status: "idle" | "working" | "ok" | "error"; message: string };
  /** The landing answer, HELD while the phone question is still up (Flutter towns
   *  only). Absent until answered; the profile is written once, with both answers. */
  landing?: "none" | "auto";
  /** The simulators on this Mac (booted first), when the folder looks like a
   *  Flutter project — the phone picker card shows one wooden button per line.
   *  Absent for every other folder: no phone question, exactly as before. */
  devices?: { id: string; name: string; os: string; booted: boolean }[];
}

/** The Phone Booth as the street draws it: null when the town has no phone. */
export interface BoothView {
  /** The phone's name from the town's profile, e.g. "iPhone 16 (asleep)" — or
   *  both phones when the town also has an Android one: "iPhone 17 + Pixel 8
   *  (asleep)". Every phone sleeps until a job needs it. */
  name: string;
  /** Who is inside, or null when the booth is empty. */
  holder: CharacterId | null;
  /** Epoch ms the holder stepped in (0 when empty). */
  since: number;
  /** Who is waiting outside the door, in arrival order. */
  queue: CharacterId[];
  /** A phone would not wake up — one line for the street, or null. */
  warning: string | null;
  /** One door per phone, iPhone first: who holds it and since when; `asleep`
   *  marks a phone (simulator or emulator) that is not running — the town wakes
   *  it when a job needs it. (`holder`/`since` above mirror the first busy
   *  door, for older callers and fixtures.) */
  doors?: { phone: "ios" | "android"; name: string; holder: CharacterId | null; since: number; asleep: boolean }[];
}

// ───────────── The Mailbox: pull requests on the team repo ─────────────
/** The kitchen word for one pull request. sent-back · almost · clean-plate and
 *  look-again · your-turn need Maksym; with-reviewer · theirs · draft do not. */
export type MailWord = "sent-back" | "almost" | "clean-plate" | "your-turn" | "look-again" | "with-reviewer" | "theirs" | "draft";

/** One line on the Today's Mail paper — one open pull request. */
export interface MailLine {
  number: number;
  title: string;
  url: string;
  /** GitHub login of the author. */
  author: string;
  /** Maksym's own PR. */
  mine: boolean;
  draft: boolean;
  word: MailWord;
  /** The uppercase word on the right: "SENT BACK", "WITH ANNA"… */
  status: string;
  /** The one plain sentence under the title: what is going on and what to do. */
  reason: string;
  /** Counts on the flag, pings the phone. */
  forYou: boolean;
  /** The Merge button shows (own PR on a clean plate). */
  canMerge: boolean;
  /** "Hand to a character" shows. */
  canHandOff: boolean;
  /** Reviewers who must be ASKED to look again (fix pushed, comments answered,
   *  no re-review request pending for them). Non-empty = the "Ask X to look
   *  again" button shows and the line is for you. */
  askBack: string[];
  /** Everyone who looked at this PR (a verdict or a thread) — the brief names them. */
  reviewers: string[];
  /** A character is on it right now (handed from the paper, still cooking):
   *  the line is in progress, not yours, until that character finishes. */
  onIt: { characterId: CharacterId; name: string; since: number } | null;
  /** Epoch ms the PR last changed (for "· 2 h"). */
  since: number;
  branch: string;
  base: string;
  /** Open (unresolved) review threads. */
  unresolved: number;
  conflicts: boolean;
  checks: "green" | "red" | "pending" | "none";
}

// ───────────── The Jira page of the Mailbox ─────────────
/** tagged · sent-back · assigned need Maksym (until he looks); moved · quiet do not. */
export type JiraWord = "tagged" | "sent-back" | "assigned" | "moved" | "quiet";

export interface JiraLine {
  /** Unique per event: "tagged:<commentId>", "sent-back:<key>:<historyId>", "quiet:<key>"… */
  id: string;
  key: string;
  title: string;
  url: string;
  status: string;
  word: JiraWord;
  /** The uppercase word on the right. */
  label: string;
  /** The one plain sentence: who did what. */
  reason: string;
  /** Counts on the flag and pings the phone — until Maksym has looked at the page. */
  forYou: boolean;
  since: number;
  /** First name of who did it ("" for quiet). */
  who: string;
  mine: boolean;
  /** A character is handling this note (handed from the page or the phone), until it finishes. */
  onIt?: { characterId: CharacterId; name: string; since: number } | null;
}

/** The Jira page: null when the town has no Jira project. `configured` false =
 *  no token yet — the page shows the one-time paste box. */
export interface JiraView {
  project: string;
  site: string;
  configured: boolean;
  /** Prefilled from the settings when known. */
  email: string | null;
  checkedAt: number;
  checking: boolean;
  forYou: number;
  lines: JiraLine[];
  /** Maksym's open tickets per column, board order. */
  plate: { status: string; count: number }[];
  /** How many open tickets are his in all. */
  open: number;
  error: string | null;
  /** Who can be handed the sweep (idle, not a terminal character). */
  crew: { id: CharacterId; name: string; available: boolean }[];
  /** A character is sweeping the board right now. */
  sweeping: { characterId: CharacterId; name: string; since: number } | null;
}

/** The mailbox as the street draws it: null when the town has no GitHub repo. */
export interface MailView {
  /** "Owner/repo". */
  repo: string;
  /** Epoch ms of the last successful look at GitHub (0 = never yet). */
  checkedAt: number;
  /** Lines that need Maksym — the number on the flag. */
  forYou: number;
  lines: MailLine[];
  /** One line when the last look failed (gh missing, offline…), else null. */
  error: string | null;
  /** The two pictures (file:// URLs) for the prop, or null → drawn stand-in. */
  pictures: { empty: string | null; ready: string | null };
  /** Who can take a FIX right now (idle builders), for the face row of Maksym's own lines. */
  crew: { id: CharacterId; name: string; available: boolean }[];
  /** Who can take a REVIEW (the reviewer, Karen), for the face row of other people's lines. */
  reviewCrew: { id: CharacterId; name: string; available: boolean }[];
  /** A merge in flight: the PR number, so the paper can say "merging…". */
  merging: number | null;
  /** The last merge the guard refused — the paper turns it into "who fixes
   *  it?" with the faces, instead of leaving a dead end (Maksym, 2026-11-05). */
  refused: { number: number; reason: string } | null;
  /** A look at GitHub is running right now (the "Check now" button says so). */
  checking: boolean;
}

/** One line of the Notebook: a finished ticket in one Ukrainian sentence,
 *  written by the character who did the work. */
export interface NotebookLine {
  key: string;
  sentence: string;
  characterId: CharacterId;
  name: string;
  /** Epoch ms the line was written. */
  at: number;
  /** Maksym ticked it — copied by hand into his paper notebook. */
  copied: boolean;
  /** Written minutes ago and not copied: the paper draws the ink still wet. */
  fresh: boolean;
}

/** The Notebook prop and its paper: null only when no town is open. */
export interface NotebookView {
  error?: string | null;
  /** Newest first. */
  lines: NotebookLine[];
  /** Lines not yet copied — the number on the prop. */
  uncopied: number;
  /** Tickets that reached Code Review with no line yet (a character owes one). */
  owed: { key: string; characterId: CharacterId; name: string; since: number }[];
  /** The Jira site, to open a key in the browser ("" when none). */
  site: string;
  /** Catch-up needs Jira: the town has a project and a token. */
  canCatchUp: boolean;
  /** Who can take the catch-up (idle builders). */
  crew: { id: CharacterId; name: string; available: boolean }[];
  /** A character is writing the lines for these tickets right now. */
  catchingUp: { characterId: CharacterId; name: string; since: number; keys: string[] } | null;
}

/** The whole town as a derived, seq-stamped snapshot (AD-2, AD-4). */
export interface TownSnapshot {
  /** Monotonic sequence of the last event folded into this snapshot. */
  seq: number;
  background: string;
  characters: CharacterView[];
  /** Present while First Run is active; null once the town is open. */
  firstRun: FirstRunView | null;
  /** The open window overlay, or null when just viewing the street. */
  openWindow: WindowView | null;
  /** Every Job across all Lanes, for the Orders Board (FR-9, FR-10). */
  orders: OrderLine[];
  /** Sound muted? Visual signals are never muted (FR-8). */
  muted: boolean;
  /** Is anyone looking? "watched" (visible + focused), "glance" (visible, another
   *  app has the keyboard) or "away" (hidden / minimised / covered). The page
   *  stands its pulses and its 1 s ticker still unless watched. */
  watch: "watched" | "glance" | "away";
  /** Calm mode as set (auto = calm above three working lanes) and whether it is on now. */
  calmMode: "auto" | "on" | "off";
  calm: boolean;
  /** "Wake everyone": the top-bar button as drawn, or null when no character in
   *  any town is only waiting for a go (hidden). */
  wake: WakeSign | null;
  /** Sleep mode: the moon button, and the morning pages waiting to be read
   *  (empty until sleep mode is switched off or the moon is pressed after an auto-away). */
  sleep: SleepSign;
  morning: MorningPage[];
  /** Per-Character portrait (file:// URL) for all UI chrome — no emoji (AD-7). */
  faces: Partial<Record<CharacterId, string | null>>;
  /** Claude's usage-limit windows, town-wide (the reserve light's data). */
  fuel: Fuel;
  /** The reserve light as drawn, or null when dark (hidden). */
  fuelSign: FuelSign | null;
  /** Every town (project) the app knows, for the switcher sign. */
  towns: TownTab[];
  /** The shown town's sign name ("" before any town is open). */
  townName: string;
  /** The "Add a town" card, while it is up. */
  addingTown: AddingTown | null;
  /** The Phone Booth prop, or null when this town has no test phone. */
  booth: BoothView | null;
  /** The Mailbox (pull requests), or null when this town has no GitHub repo. */
  mail: MailView | null;
  /** The Jira page of the mailbox (null: no Jira project for this town). */
  jira: JiraView | null;
  /** The Notebook: one line per finished ticket (null before a town is open). */
  notebook: NotebookView | null;
  /** Show and tell: the oldest card Maksym has not answered, over the whole street (null: none waiting). */
  showTell?: ShowTellView | null;
  /** The stand-up card (11:45 Kyiv on weekdays), or null. */
  standup?: StandupView | null;
}

/** A finished ticket's card, as the screen draws it (pictures as data: URLs). */
export interface StandupView {
  /** The Kyiv day it is for, "2026-12-08". */
  day: string;
  done: { key: string | null; who: string; text: string }[];
  doing: { key: string | null; who: string; text: string }[];
  blocked: { key: string | null; who: string; text: string }[];
}

export interface ShowTellView {
  id: string;
  key: string;
  characterId: CharacterId;
  name: string;
  title: string;
  before: string;
  after: string;
  where: string;
  pictures: { caption: string }[];
  design: boolean;
  noPictureBecause: string | null;
  goal: string;
  work: string;
  questions: { question: string; options: string[]; answer: number; explanation: string }[];
  picks: number[];
  /** Cards still waiting after this one. */
  more: number;
  /** The Jira site, to open the key ("" when none). */
  site: string;
}

export interface LessonPictures {
  pictures: { src: string; caption: string }[];
  design: string | null;
}

export type LessonAction =
  | { type: "pick"; id: string; index: number; picked: number }
  | { type: "finish"; id: string };

export interface TutorMessage { role: "user" | "assistant"; text: string }
export interface TutorRequest { id: string; index: number; history: TutorMessage[]; text: string }
export type TutorReply = { ok: true; text: string } | { ok: false; error: string };

/** Renderer → main. Named intents only — never raw fs/git/SDK calls (AD-4). */
export type Intent =
  | { type: "rendererReady" }
  | { type: "firstRunNext" }
  | { type: "firstRunChooseFolder" }
  | { type: "firstRunCheckClaude" }
  | { type: "firstRunClaudeNext" }
  | { type: "firstRunNotifyAllow" }
  | { type: "firstRunNotifySkip" }
  | { type: "firstRunOpenTown" }
  | { type: "openCharacter"; id: CharacterId }
  | { type: "closeWindow" }
  | { type: "handOutJob"; characterId: CharacterId; prompt: string; attachments?: Attachment[] }
  | { type: "followUp"; characterId: CharacterId; prompt: string; attachments?: Attachment[] }
  | { type: "answerPermission"; characterId: CharacterId; allow: boolean }
  | { type: "answerQuestion"; characterId: CharacterId; answers: string[]; attachments?: Attachment[] }
  | { type: "cancelJob"; characterId: CharacterId }
  | { type: "retryJob"; characterId: CharacterId }
  | { type: "scrapJob"; characterId: CharacterId }
  | { type: "openTerminal"; characterId: CharacterId }
  | { type: "terminalResume"; characterId: CharacterId; sessionId: string }
  | { type: "sendItBack"; characterId: CharacterId }
  | { type: "resolveCollision"; characterId: CharacterId; keepMine: boolean }
  | { type: "openPast"; characterId: CharacterId; index: number }
  | { type: "closePast"; characterId: CharacterId }
  | { type: "setReadOnly"; characterId: CharacterId; readOnly: boolean }
  | { type: "askPast"; characterId: CharacterId; prompt: string }
  | { type: "resumePast"; characterId: CharacterId; index: number; prompt: string }
  | { type: "remindLater"; characterId: CharacterId }
  // Point at it (Job 5). Bounds are window-content CSS px, measured by the renderer.
  | { type: "pointerOpen"; characterId: CharacterId }
  | { type: "pointerClose" }
  | { type: "pointerBounds"; x: number; y: number; w: number; h: number }
  | { type: "pointerArm"; on: boolean }
  | { type: "pointerView"; characterId: CharacterId; view: "desktop" | "phone" }
  | { type: "removePick"; characterId: CharacterId; id: string }
  | { type: "previewPicks"; characterId: CharacterId; notes: Record<string, string> }
  | { type: "closePreview" }
  | { type: "sendPicks"; characterId: CharacterId; notes: Record<string, string> }
  | { type: "toggleMute" }
  | { type: "cycleCalm" }
  /** Carry on every character parked on Claude's limit or a check-in, in every town. */
  | { type: "wakeAll" }
  /** The moon button: sleep mode on; or off + the morning pages; or just the pages after an auto-away. */
  | { type: "moon" }
  /** The morning pages were read — put them away. */
  | { type: "closeMorning" }
  // The Ferry: switch the street to another town, or add one.
  | { type: "switchTown"; path: string }
  | { type: "addTown" }
  | { type: "addTownKind"; landing: "none" | "auto" }
  // The phone question (Flutter towns only): a simulator's id, or null for "no phone".
  | { type: "addTownPhone"; deviceId: string | null }
  | { type: "cancelAddTown" }
  // Forget a town whose folder is gone (greyed "folder missing"): drops it from
  // the list and the config. A town that is open is never forgotten this way.
  | { type: "forgetTown"; path: string }
  // The Mailbox: look at GitHub again now; merge an own PR on a clean plate;
  // hand a PR's fix (or review) to a character; open a PR in the browser.
  | { type: "refreshMail" }
  | { type: "refreshJira" }
  | { type: "openJira"; key: string; url?: string }
  | { type: "saveJira"; email: string; token: string; site: string }
  | { type: "jiraSeen" }
  | { type: "sweepJira"; characterId: CharacterId }
  | { type: "handOffJira"; id: string; characterId: CharacterId }
  | { type: "mergePull"; number: number }
  | { type: "askReview"; number: number }
  | { type: "handOffPull"; number: number; characterId: CharacterId }
  | { type: "openPull"; number: number }
  // The Notebook: Maksym ticks a line once it is in his paper notebook.
  | { type: "notebookCopied"; key: string; copied: boolean }
  // The stand-up card: he read it (or asked for it now, any time).
  | { type: "standupSeen" }
  | { type: "standupShow" }
  // …and asks a character to write the lines for what moved before (days back: 1 today, 2 since yesterday, 7 this week).
  | { type: "notebookCatchUp"; days: number; characterId: CharacterId };

/** A one-shot sound cue (transient, view-only — like the token stream). */
export interface SoundCue {
  characterId: CharacterId;
  kind: "start" | "ready" | "mail";
  /** Resolved file:// URL of Maksym's clip, or null → fall back to a placeholder. */
  url: string | null;
}

/** A one-line, transient notice for the tray ("Five is plenty…"). View-only. */
export interface Toast { text: string }

/** Channel names, shared so both sides agree. */
export const CHANNELS = {
  snapshot: "town:snapshot",
  intent: "town:intent",
  sound: "town:sound",
  toast: "town:toast",
  lessonAction: "town:lessonAction",
  lessonTutor: "town:lessonTutor",
  lessonPictures: "town:lessonPictures",
  // Real-terminal (node-pty) channels for terminal-mode characters (e.g. squid).
  termOpen: "term:open",     // renderer → main: {id, cols, rows}
  termInput: "term:input",   // renderer → main: {id, data}
  termResize: "term:resize", // renderer → main: {id, cols, rows}
  termData: "term:data",     // main → renderer: {id, data}
  termExit: "term:exit",     // main → renderer: {id, code}
  termDrop: "term:drop",     // renderer → main: {id, attachments} — files dropped on the terminal
} as const;

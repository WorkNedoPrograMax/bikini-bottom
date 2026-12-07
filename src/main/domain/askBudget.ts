// Fewer questions (2026-12-07). Maksym got 6–28 questions a day (12–16 most
// days, bikini.log "asked a question") and answered them at random — most were
// routine: skip or re-run a test, run one more check, catch a branch up, who
// does the catch-up, put the ticket on his name, and Karen's "what do I post?".
// His contract already answers those ("continue / retry is yes", "a teammate's
// PR is reviewed: approve on cosmetic-only, request changes on logic"). So the
// TOOL decides what reaches him:
//   - every question says what it is about and what the character would pick;
//   - routine (by its own label, or by its shape) comes back: decide, note it;
//   - after ASK_DAILY_LIMIT interruptions a day, a product choice comes back:
//     take your default and write it down. Money, users' data and access always
//     reach him. PURE so scripts/check-ask-budget.mjs can test it.

export const ASK_ABOUT = ["money", "user_data", "access", "product", "routine"] as const;
export type AskAbout = typeof ASK_ABOUT[number];

/** Interruptions (ask_maksym calls that reach him) per day, all characters together. */
export const ASK_DAILY_LIMIT = 3;

/** Kinds that always reach him, budget or not. */
const ALWAYS: ReadonlySet<AskAbout> = new Set(["money", "user_data", "access"]);

// Routine shapes, each from a real question in bikini.log (2026-12-02…07).
const ROUTINE: { re: RegExp; what: string }[] = [
  { re: /\b(skip|re-?run|retry|try\b.{0,30}\bagain)\b.{0,60}\b(test|check|run|tap-through|phone|iphone|android|ci)\b|\b(test|check|run|tap-through)\b.{0,40}\b(skip|again)\b|\bone more\b.{0,30}\b(check|run|try)\b/i, what: "skipping, re-running or retrying a check" },
  { re: /\b(catch(es)? up|rebase|update (the |my |that |this )?(earlier |old )?(branch|change|pull request|pr)\b|merge (the )?(main|dev|develop) in)/i, what: "catching a branch up" },
  { re: /\b(keep (going|cooking)|carry on|shall i (continue|go on)|should i (continue|go on|proceed)|can i (continue|go on|proceed))\b/i, what: "whether to continue" },
  { re: /\bwhat (do|should) i post\b|\b(approve|request changes)\b.*\b(post|review)\b|\bpost\b.*\b(approve|request changes)\b/i, what: "what review to post (approve on looks-only, request changes on behaviour — his standing rule)" },
  { re: /\b(on|to|in) your name\b|\bassign\b.*\b(to )?you\b|\binto your name\b/i, what: "putting a ticket on his name" },
  { re: /\b(open|send) (the |a )?(pull request|pr)\b|\bpush (it |this )?now\b/i, what: "opening or pushing the pull request" },
  { re: /\bapprove (the |my |this )?plan\b|\bbuild this plan\b|\bstart building\b/i, what: "approving a plan" },
  { re: /\bwho should (do|take|handle)\b/i, what: "who on the team picks up routine work" },
];

/** The routine shape a question has, or null. */
export function routineShape(question: string): string | null {
  const q = String(question || "");
  for (const r of ROUTINE) if (r.re.test(q)) return r.what;
  return null;
}

export type AskItem = { question: string; about?: string; myDefault?: string };

export type AskVerdict =
  | { r: "send" }
  | { r: "fix"; text: string }                       // missing label/default — rewrite and ask again
  | { r: "routine"; text: string; what: string }      // decide it yourself
  | { r: "budget"; text: string };                    // over today's budget — take your defaults

const NOTE_IT = "Say in your final report, in one plain line, what you chose and why, so Maksym can undo it if he disagrees.";

/** What the town does with one ask_maksym call. `usedToday` = interruptions already sent today. */
export function askVerdict(list: AskItem[], usedToday: number, limit = ASK_DAILY_LIMIT): AskVerdict {
  const bad = list.find((q) => !ASK_ABOUT.includes(String(q.about) as AskAbout) || String(q.myDefault ?? "").trim().length < 2);
  if (bad) {
    return { r: "fix", text: `Not sent — every question needs \`about\` (${ASK_ABOUT.join(" · ")}) and \`myDefault\` (what you would pick yourself, short). Maksym only hears about money, users' data, access, or a real product choice; anything routine you decide yourself. Add both and call again — or, if it is routine, just decide and go on.` };
  }
  // Routine by label, or a "product" question with a routine shape (money/data/access are trusted).
  const routine = list.map((q) => ({ q, what: q.about === "routine" ? "a routine choice" : (q.about === "product" ? routineShape(q.question) : null) }));
  if (routine.every((x) => x.what !== null)) {
    const what = routine[0].what as string;
    return { r: "routine", what, text: `Not sent — that is routine (${what}), and Maksym's standing answer to routine is: you decide. Take your default (${list.map((q) => `"${q.myDefault}"`).join(", ")}) and keep working. ${NOTE_IT} Only money, users' data, access, or a real product choice reach him.` };
  }
  if (list.some((q) => ALWAYS.has(q.about as AskAbout))) return { r: "send" };
  if (usedToday >= limit) {
    return { r: "budget", text: `Not sent — Maksym has already had his ${limit} questions today, and product choices past that are yours. Take your default (${list.map((q) => `"${q.myDefault}"`).join(", ")}), do the work, and keep it easy to change. ${NOTE_IT} (Money, users' data and access still reach him any time.)` };
  }
  return { r: "send" };
}

/** Day key in the Mac's own time zone, e.g. "2026-12-07". */
export function dayKey(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Town-wide tally of interruptions per day (every lane of every town in this app). */
export class AskTally {
  private day = ""; private n = 0;
  used(at: number): number { return dayKey(at) === this.day ? this.n : 0; }
  add(at: number): number { const k = dayKey(at); if (k !== this.day) { this.day = k; this.n = 0; } return ++this.n; }
  /** Restore after a relaunch (the app's own file). */
  load(v: unknown): void { const o = v as { day?: string; n?: number } | null; if (o && typeof o.day === "string" && typeof o.n === "number") { this.day = o.day; this.n = o.n; } }
  save(): { day: string; n: number } { return { day: this.day, n: this.n }; }
}

/** The line in every character's system prompt (the tool enforces it). */
export const ASK_BUDGET_NOTE =
  ` FEWER QUESTIONS: Maksym answers at most ${ASK_DAILY_LIMIT} interruptions a day from ALL characters together. Routine is yours to decide — retry, continue, skip or re-run a check, catch a branch up, open the pull request, assign the ticket, approve your own plan, which of two equal options, and (reviewer) what to post: approve when only looks are off, request changes when behaviour is wrong. Decide it, keep going, and say in your final report in one plain line what you chose and why. Only money, users' data, access, or a real product choice go to \`ask_maksym\`, each question with \`about\` and \`myDefault\`; the tool sends routine back, and past today's budget sends product choices back for you to take your default.`;

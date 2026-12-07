// Show and tell (2026-12-07). Maksym delegated so much to the characters that
// at stand-up he could not say whether a screen the designer showed him was
// done — he never saw the work, and he never opened the notebook ("more text
// doesn't solve it"). So the moment a ticket reaches Code Review, the character
// who did it makes a CARD: the screens it built (beside the design), what the
// runner had before and has now, where in the app it shows, and one question
// about the change. The town puts the card over the whole street and it only
// goes away once he has answered the question — a wrong answer just shows the
// right one. PURE: no fs, no Electron; main copies the pictures and keeps the
// card on the ticket's notebook entry.

/** A card as the town keeps it. Picture paths point at the town's own copies. */
export interface ShowTellCard {
  /** The feature in plain words, "Delete a logged workout". */
  title: string;
  /** What the person using the app had/saw before this ticket. */
  before: string;
  /** What they have/see now. */
  after: string;
  /** Where in the app they meet it. */
  where: string;
  /** The app's screens as built (town copies), with a caption each. */
  pictures: { file: string; caption: string }[];
  /** The design picture (town copy), when the ticket has one. */
  design: string | null;
  /** An app ticket with no screenshot says why — shown in red on the card. */
  noPictureBecause: string | null;
  question: string;
  /** Exactly three. */
  options: string[];
  /** Index of the right option, 0–2. */
  answer: number;
  /** Maksym answered the question (epoch ms); null while the card still waits. */
  seenAt: number | null;
  /** He picked the right answer the first time. */
  right: boolean | null;
}

/** What the character sends (before main copies the files). */
export interface CardInput {
  title?: unknown; before?: unknown; after?: unknown; where?: unknown;
  screenshots?: unknown; captions?: unknown; design?: unknown; noPictureBecause?: unknown;
  question?: unknown; options?: unknown; answer?: unknown;
}

export const MAX_PICTURES = 3;
const PICTURE_RE = /\.(png|jpe?g|webp|gif)$/i;

// Words that mean the text is about the code, not about the runner. The card
// is for a person who did not read the diff; these send it back once.
const JARGON = ["endpoint", "cubit", "widget", "repository", "migration", "schema", "payload", "dto", "enum", "null", "json", "regex", "alembic", "router", "provider", "bloc", "api", "backend", "frontend", "refactor", "pr", "commit", "flag", "async", "nullable", "serializer", "query", "sql"];

const str = (v: unknown) => (typeof v === "string" ? v : "").replace(/\s+/g, " ").trim();

/** Why this text reads as code-speak, or null when it is plain. */
export function codeSpeak(text: string): string | null {
  if (/`/.test(text)) return "it has code in backticks";
  if (/\.(dart|py|ts|tsx|js|json|ya?ml|sql|kt|swift)\b/i.test(text)) return "it names a code file";
  if (/\b[a-z]+_[a-z_]+\b/i.test(text)) return "it uses a code name with underscores";
  if (/\b[a-z]+[A-Z][A-Za-z]*\b/.test(text)) return "it uses a camelCase code name";
  if (/\/(api|v\d)\b/i.test(text)) return "it names a server address";
  const words: string[] = text.toLowerCase().match(/[a-z]+/g) || [];
  const hit = JARGON.find((j) => words.includes(j));
  return hit ? `it uses the developer word "${hit}"` : null;
}

/** The card as sent → a clean card (pictures still the character's paths), or
 *  the ONE thing to fix. `appTown`: the town has a test phone, so the work is
 *  an app the character can photograph. */
export function cardCheck(input: CardInput, appTown: boolean): { ok: true; card: Omit<ShowTellCard, "seenAt" | "right"> } | { ok: false; reason: string } {
  const title = str(input.title), before = str(input.before), after = str(input.after), where = str(input.where);
  if (title.length < 3 || title.length > 70) return { ok: false, reason: "title must be the feature in plain words, 3–70 characters" };
  for (const [name, v, min, max] of [["before", before, 15, 240], ["after", after, 15, 240], ["where", where, 5, 160]] as const) {
    if (v.length < min || v.length > max) return { ok: false, reason: `"${name}" must be ${min}–${max} characters (it is ${v.length})` };
  }
  for (const [name, v] of [["title", title], ["before", before], ["after", after], ["where", where]] as const) {
    const why = codeSpeak(v);
    if (why) return { ok: false, reason: `"${name}" must be in the runner's words, but ${why} — say what a person using the app sees or gets` };
  }
  if (before.toLowerCase() === after.toLowerCase()) return { ok: false, reason: `"before" and "after" are the same — say what changed` };

  const shots = (Array.isArray(input.screenshots) ? input.screenshots : []).map(str).filter(Boolean);
  if (shots.length > MAX_PICTURES) return { ok: false, reason: `at most ${MAX_PICTURES} screenshots — pick the ones that show the change` };
  const bad = shots.find((s) => !PICTURE_RE.test(s));
  if (bad) return { ok: false, reason: `"${bad}" is not a picture file (png, jpg, webp)` };
  const caps = (Array.isArray(input.captions) ? input.captions : []).map(str);
  const design = str(input.design) || null;
  if (design && !PICTURE_RE.test(design)) return { ok: false, reason: `the design "${design}" is not a picture file (png, jpg, webp)` };
  const noPic = str(input.noPictureBecause) || null;
  if (appTown && !shots.length && (!noPic || noPic.length < 15)) return { ok: false, reason: "this is an app — attach at least one screenshot of the screen as built (from the test phone), or say in noPictureBecause why you truly could not" };

  const question = str(input.question);
  if (question.length < 10 || question.length > 160) return { ok: false, reason: "question must be 10–160 characters, about what changed for the runner" };
  const options = (Array.isArray(input.options) ? input.options : []).map(str);
  if (options.length !== 3 || options.some((o) => !o || o.length > 100)) return { ok: false, reason: "options must be exactly three short answers (each under 100 characters)" };
  if (new Set(options.map((o) => o.toLowerCase())).size !== 3) return { ok: false, reason: "the three options must differ" };
  const answer = Number(input.answer);
  if (!Number.isInteger(answer) || answer < 0 || answer > 2) return { ok: false, reason: "answer must be 0, 1 or 2 — the index of the right option" };
  for (const [name, v] of [["question", question], ...options.map((o, i) => [`option ${i + 1}`, o] as const)] as const) {
    const why = codeSpeak(v);
    if (why) return { ok: false, reason: `"${name}" must be in the runner's words, but ${why}` };
  }

  return {
    ok: true,
    card: {
      title, before, after, where,
      pictures: shots.map((file, i) => ({ file, caption: (caps[i] || "").slice(0, 80) })),
      design, noPictureBecause: shots.length ? null : noPic,
      question, options, answer,
    },
  };
}

/** A stored card, however old or broken → a usable card, or null. */
export function parseCard(raw: unknown): ShowTellCard | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const options = Array.isArray(o.options) ? o.options.map(String) : [];
  const answer = Number(o.answer);
  if (!o.title || options.length !== 3 || !(answer >= 0 && answer <= 2)) return null;
  return {
    title: String(o.title), before: String(o.before || ""), after: String(o.after || ""), where: String(o.where || ""),
    pictures: (Array.isArray(o.pictures) ? o.pictures : []).map((p: any) => ({ file: String(p?.file || ""), caption: String(p?.caption || "") })).filter((p) => p.file),
    design: o.design ? String(o.design) : null,
    noPictureBecause: o.noPictureBecause ? String(o.noPictureBecause) : null,
    question: String(o.question || ""), options, answer,
    seenAt: o.seenAt ? Number(o.seenAt) || null : null,
    right: typeof o.right === "boolean" ? o.right : null,
  };
}

/** How the character hears it — the tool's own instructions. */
export const CARD_HOW = "SHOW AND TELL CARD (same call): Maksym does not read code or notes — this card is put over his whole screen and stays until he answers its question, so it is the ONE moment he learns what you built. Fill: `title` (the feature in plain words), `before` and `after` (what a person using the app had, and has now — the runner's words, no code names, no developer words like endpoint/widget/migration/API), `where` (which screen or moment they meet it), `screenshots` (up to 3 absolute paths to PNG/JPG of the screen AS BUILT, taken on the test phone — e.g. Maestro `takeScreenshot` or `xcrun simctl io <id> screenshot <path>`; for a server-only ticket, the app screen that now shows the change if one exists), `captions` (one short line per screenshot), `design` (absolute path to the Figma frame as a PNG when the ticket has a design — export it with the Figma tools), `noPictureBecause` (only when you truly could not take a screenshot, and why), `question` + three `options` + `answer` (index 0–2): one question a person who looked at this card for 30 seconds can answer — about what changed for the runner, never about code.";

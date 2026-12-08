// The author of a finished ticket explains it and writes the quiz in one call.
export interface LessonQuestion {
  question: string;
  options: string[];
  answer: number;
  explanation: string;
}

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
  goal: string;
  work: string;
  questions: LessonQuestion[];
  picks: number[];
  /** Epoch ms the lesson was completed, or null while it waits. */
  seenAt: number | null;
  /** Every first answer was right. */
  right: boolean | null;
}

/** What the character sends (before main copies the files). */
export interface CardInput {
  title?: unknown; before?: unknown; after?: unknown; where?: unknown;
  screenshots?: unknown; captions?: unknown; design?: unknown; noPictureBecause?: unknown;
  goal?: unknown; work?: unknown; questions?: unknown;
}

export type NewShowTellCard = Omit<ShowTellCard, "picks" | "seenAt" | "right">;
export const QUIZ_SIZE = 3;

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
export function cardCheck(input: CardInput, appTown: boolean): { ok: true; card: NewShowTellCard } | { ok: false; reason: string } {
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

  const goal = str(input.goal), work = str(input.work);
  for (const [name, value] of [["goal", goal], ["work", work]] as const) {
    if (value.length < 20 || value.length > 340) return { ok: false, reason: `${name} must be 20–340 characters` };
    const why = codeSpeak(value);
    if (why) return { ok: false, reason: `${name} must be in plain language, but ${why}` };
  }

  if (!Array.isArray(input.questions) || input.questions.length !== QUIZ_SIZE) {
    return { ok: false, reason: `write exactly ${QUIZ_SIZE} different questions` };
  }
  const questions: LessonQuestion[] = [];
  for (const [i, raw] of input.questions.entries()) {
    const q = readQuestion(raw);
    const name = `question ${i + 1}`;
    if (!q || q.question.length < 10 || q.question.length > 200 || q.options.some((o) => o.length > 140)) {
      return { ok: false, reason: `${name} needs a 10–200 character prompt, three different short options and a valid answer index` };
    }
    if (q.explanation.length < 15 || q.explanation.length > 280) {
      return { ok: false, reason: `${name} needs a 15–280 character explanation of why the answer is right` };
    }
    const why = [q.question, ...q.options, q.explanation].map(codeSpeak).find(Boolean);
    if (why) return { ok: false, reason: `${name} must be in plain language, but ${why}` };
    if (questions.some((previous) => previous.question.toLowerCase() === q.question.toLowerCase())) {
      return { ok: false, reason: `${name} repeats an earlier question` };
    }
    questions.push(q);
  }

  return {
    ok: true,
    card: {
      title, before, after, where,
      pictures: shots.map((file, i) => ({ file, caption: (caps[i] || "").slice(0, 80) })),
      design, noPictureBecause: shots.length ? null : noPic,
      goal, work, questions,
    },
  };
}

function readQuestion(raw: unknown): LessonQuestion | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const question = str(o.question);
  const options = Array.isArray(o.options) ? o.options.map(str) : [];
  const answer = o.answer;
  if (!question || options.length !== 3 || options.some((o) => !o) ||
      new Set(options.map((o) => o.toLowerCase())).size !== 3 ||
      typeof answer !== "number" || !Number.isInteger(answer) || answer < 0 || answer > 2) return null;
  return { question, options, answer, explanation: str(o.explanation) };
}

/** Older cards keep their original question and use their before/after for the tour. */
export function parseCard(raw: unknown): ShowTellCard | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const questions = (Array.isArray(o.questions) ? o.questions.slice(0, QUIZ_SIZE) : [o]).map(readQuestion);
  if (!o.title || !questions.length || !questions.every((q): q is LessonQuestion => q !== null)) return null;
  const picks: number[] = [];
  if (Array.isArray(o.picks)) {
    for (const pick of o.picks.slice(0, questions.length)) {
      if (!Number.isInteger(pick) || pick < 0 || pick > 2) break;
      picks.push(pick);
    }
  }
  return {
    title: String(o.title), before: String(o.before || ""), after: String(o.after || ""), where: String(o.where || ""),
    pictures: (Array.isArray(o.pictures) ? o.pictures : []).map((p: any) => ({ file: String(p?.file || ""), caption: String(p?.caption || "") })).filter((p) => p.file),
    design: o.design ? String(o.design) : null,
    noPictureBecause: o.noPictureBecause ? String(o.noPictureBecause) : null,
    goal: str(o.goal), work: str(o.work), questions, picks,
    seenAt: o.seenAt ? Number(o.seenAt) || null : null,
    right: typeof o.right === "boolean" ? o.right : null,
  };
}

export const CARD_HOW = `SHOW AND TELL (same call): assume Maksym has never seen the ticket. Write the card in plain Ukrainian. Fill title (what the feature is), goal (who needed what and why the ticket exists, 1–2 sentences), work (what you actually implemented and any important limit, 1–2 sentences), before, after and where (the user's experience and how to find it). Attach screenshots of what you built (up to 3 absolute PNG/JPG paths from the test phone) with captions, the design image when available, or noPictureBecause if you could not take a screenshot. Write exactly ${QUIZ_SIZE} questions that teach different things: why the ticket matters, how the changed behavior works, and how to check it or understand an important case. Each has question, three distinct plausible options, answer (correct index 0–2), and explanation (one or two sentences explaining why). Use only facts from the ticket and completed work, so the card itself teaches enough to answer all three. No code names or private data.`;

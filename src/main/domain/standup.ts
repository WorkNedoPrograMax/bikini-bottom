// The stand-up card (2026-12-07). Maksym could not answer the designer at
// stand-up: he does not know what the characters built, and he never reads
// long text. HighCap Daily is a spoken Google Meet at 12:00 Kyiv (measured:
// his calendar, recurring " 🏃‍♀️‍➡️ HighCap Daily ", 2026-12-08 12:00+02:00).
// So at 11:45 Kyiv on a weekday the town puts ONE card over everything with
// three short lists he can read out loud — done / doing / blocked — built only
// from what the town already knows: the notebook lines (one Ukrainian sentence
// per finished ticket, every town) and what each character is on right now.
// No AI call, no Slack, no Telegram. PURE so scripts/check-standup.mjs tests it.

export const STANDUP_ZONE = "Europe/Kyiv";
/** The daily starts at 12:00 Kyiv; the card comes 15 minutes before. */
export const STANDUP_AT = { hour: 11, minute: 45 };
/** After this the daily is over: no card for a day he opened the town late. */
export const STANDUP_UNTIL = { hour: 13, minute: 0 };

/** Kyiv wall-clock parts of an instant. */
export function kyivParts(at: number): { day: string; weekday: number; minutes: number } {
  const f = new Intl.DateTimeFormat("en-GB", { timeZone: STANDUP_ZONE, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(new Date(at))) p[x.type] = x.value;
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday);
  return { day: `${p.year}-${p.month}-${p.day}`, weekday, minutes: Number(p.hour) * 60 + Number(p.minute) };
}

/** Is it time to put the card up? `seenDay` = the Kyiv day he last closed it. */
export function standupDue(now: number, seenDay: string | null): boolean {
  const k = kyivParts(now);
  if (k.weekday < 1 || k.weekday > 5) return false;
  if (seenDay === k.day) return false;
  const from = STANDUP_AT.hour * 60 + STANDUP_AT.minute, until = STANDUP_UNTIL.hour * 60 + STANDUP_UNTIL.minute;
  return k.minutes >= from && k.minutes < until;
}

/** "Since the last daily": back to the previous weekday's daily (Monday → Friday). */
export function sinceLastDaily(now: number): number {
  const k = kyivParts(now);
  const back = k.weekday === 1 ? 3 : k.weekday === 0 ? 2 : 1;
  return now - back * 24 * 3600_000;
}

export interface StandupLine { key: string | null; who: string; text: string }
export interface Standup { day: string; done: StandupLine[]; doing: StandupLine[]; blocked: StandupLine[] }

/** One character, as the town sees it right now (any town). */
export interface LaneNow {
  name: string;
  /** The order it was given ("Start HIGHCAP-501 — [FE][Today] How it went…"), or null. */
  order: string | null;
  working: boolean;
  /** It is waiting on Maksym's answer right now. */
  waitingOnYou: boolean;
  /** Claude's usage limit holds it until this epoch ms (0 = no). */
  limitedUntil: number;
  /** Paused (closed mid-job, check-in, error). */
  paused: boolean;
  reviewer: boolean;
}

const KEY_RE = /\b[A-Z][A-Z0-9]+-\d+\b/;

/** The order as a person would say it: no "Start", no [FE][Today] tags, no key. */
export function plainOrder(order: string): { key: string | null; text: string } {
  const key = KEY_RE.exec(order)?.[0] ?? null;
  let t = order.replace(/\s+/g, " ").trim();
  if (key) t = t.replace(key, "");
  t = t.replace(/^(start|continue|finish|fix|review|pick up|resume)\b[:\s—-]*/i, "")
    .replace(/\[[^\]]{1,24}\]/g, "")
    .replace(/^[\s—:–-]+/, "")
    .replace(/\s+/g, " ").trim();
  if (t.length > 90) t = t.slice(0, 88).replace(/\s+\S*$/, "") + "…";
  return { key, text: t || (key ?? "") };
}

/** A notebook sentence said out loud: no leading key, only the "what was done"
 *  half (the "головна проблема — …" half is for the paper notebook). A ticket
 *  with a show-and-tell card says its title and "now" in the runner's words. */
export function doneText(l: { key: string; sentence: string; card?: { title: string; after: string } | null }): string {
  if (l.card && l.card.title && l.card.after) return `${l.card.title}: ${l.card.after}`;
  let t = l.sentence.replace(/\s+/g, " ").trim();
  t = t.replace(new RegExp("^" + l.key.replace(/[-]/g, "\\-") + "\\s*[:—–-]?\\s*"), "");
  t = t.replace(/[,;]?\s*(а\s+)?(головна|основна|ключова)\s+(технічна\s+)?(проблема|складність)(?![а-яіїєґ]).*$/i, "").trim();
  t = t.replace(/[.,;:\s]+$/, "");
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : l.sentence;
}

/** The card's three lists. `lines` = notebook lines from every town. */
export function buildStandup(o: { now: number; lines: { key: string; sentence: string; name: string; at: number; card?: { title: string; after: string } | null }[]; lanes: LaneNow[] }): Standup {
  const from = sinceLastDaily(o.now);
  const done = o.lines.filter((l) => l.at >= from && l.at <= o.now).sort((a, b) => a.at - b.at)
    .map((l) => ({ key: l.key, who: l.name, text: doneText(l) }));
  const doneKeys = new Set(done.map((d) => d.key));
  const doing: StandupLine[] = [], blocked: StandupLine[] = [];
  for (const l of o.lanes) {
    if (!l.order || l.reviewer) continue;
    const p = plainOrder(l.order);
    if (p.key && doneKeys.has(p.key) && !l.working && !l.waitingOnYou) continue; // finished — already in "done"
    const why = l.waitingOnYou ? "чекає на твою відповідь"
      : l.limitedUntil > o.now ? "стоїть: закінчився ліміт Claude"
      : l.paused ? "на паузі" : null;
    if (why) blocked.push({ key: p.key, who: l.name, text: `${p.text} — ${why}` });
    else if (l.working) doing.push({ key: p.key, who: l.name, text: p.text });
  }
  return { day: kyivParts(o.now).day, done, doing, blocked };
}

/** Nothing to say → no card (a quiet day does not cover his screen). */
export function standupEmpty(s: Standup): boolean {
  return !s.done.length && !s.doing.length && !s.blocked.length;
}

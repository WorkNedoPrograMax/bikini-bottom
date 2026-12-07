// Checks the stand-up card (2026-12-07) against dist/, with plain node.
// Run after `npm run build`:  node scripts/check-standup.mjs
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { standupDue, buildStandup, standupEmpty, plainOrder, kyivParts, sinceLastDaily, doneText } = require("../dist/main/domain/standup.js");

let fails = 0;
const ok = (cond, msg) => { if (!cond) { fails++; console.log("  ✗", msg); } else console.log("  ✓", msg); };
// Kyiv is UTC+2 in December.
const kyiv = (iso) => Date.parse(iso + "+02:00");

console.log("when the card comes up (Kyiv time):");
ok(!standupDue(kyiv("2026-12-08T11:44"), null), "Tuesday 11:44 — not yet");
ok(standupDue(kyiv("2026-12-08T11:45"), null), "Tuesday 11:45 — up");
ok(standupDue(kyiv("2026-12-08T12:30"), null), "Tuesday 12:30 — still up (he opened the town late)");
ok(!standupDue(kyiv("2026-12-08T13:00"), null), "Tuesday 13:00 — the daily is over");
ok(!standupDue(kyiv("2026-12-08T11:50"), "2026-12-08"), "closed today → stays closed");
ok(standupDue(kyiv("2026-12-09T11:50"), "2026-12-08"), "closed yesterday → up again today");
ok(!standupDue(kyiv("2026-12-12T11:50"), null), "Saturday — no card");
ok(!standupDue(kyiv("2026-12-13T11:50"), null), "Sunday — no card");
ok(kyivParts(Date.parse("2026-12-07T22:30Z")).day === "2026-12-08", "Kyiv day, not the Mac's UTC day");

console.log("since the last daily:");
ok(kyiv("2026-12-08T11:45") - sinceLastDaily(kyiv("2026-12-08T11:45")) === 24 * 3600_000, "Tuesday → since Monday");
ok(kyiv("2026-12-07T11:45") - sinceLastDaily(kyiv("2026-12-07T11:45")) === 72 * 3600_000, "Monday → since Friday");

console.log("an order as a person says it:");
ok(plainOrder("Start HIGHCAP-501 — [FE][Today] How it went - workout summary").text === "How it went - workout summary", "drops Start, the key and [FE][Today]");
ok(plainOrder("Start HIGHCAP-501 — [FE][Today] How it went").key === "HIGHCAP-501", "keeps the key apart");
ok(plainOrder("Make the reminder sound softer").key === null, "no key → none");
ok(plainOrder("x ".repeat(80)).text.length <= 90, "long orders are cut");

console.log("the three lists:");
const now = kyiv("2026-12-08T11:45");
const s = buildStandup({ now, lines: [
  { key: "HIGHCAP-209", sentence: "HIGHCAP-209: показали «немає активного плану», коли план закінчився.", name: "Bob", at: kyiv("2026-12-07T16:00") },
  { key: "HIGHCAP-100", sentence: "HIGHCAP-100: старий рядок, ще з минулого тижня.", name: "Pat", at: kyiv("2026-12-03T10:00") },
], lanes: [
  { name: "Bob", order: "Start HIGHCAP-209 — [FE] No active plan", working: false, waitingOnYou: false, limitedUntil: 0, paused: false, reviewer: false },
  { name: "Pat", order: "Start HIGHCAP-501 — [FE][Today] How it went", working: true, waitingOnYou: false, limitedUntil: 0, paused: false, reviewer: false },
  { name: "Squidward", order: "Start HIGHCAP-123 — password reset email", working: false, waitingOnYou: true, limitedUntil: 0, paused: false, reviewer: false },
  { name: "Sandy", order: "Start HIGHCAP-77 — offers", working: false, waitingOnYou: false, limitedUntil: now + 3600_000, paused: false, reviewer: false },
  { name: "Karen", order: "Review #172", working: true, waitingOnYou: false, limitedUntil: 0, paused: false, reviewer: true },
  { name: "Gary", order: null, working: false, waitingOnYou: false, limitedUntil: 0, paused: false, reviewer: false },
  { name: "Larry", order: "Start HIGHCAP-55 — old thing", working: false, waitingOnYou: false, limitedUntil: 0, paused: false, reviewer: false },
] });
ok(s.done.length === 1 && s.done[0].key === "HIGHCAP-209", "done = lines since the last daily only");
ok(s.doing.length === 1 && s.doing[0].who === "Pat" && s.doing[0].text === "How it went", "doing = who is working now, in plain words");
ok(s.blocked.some((b) => b.who === "Squidward" && /відповідь/.test(b.text)), "blocked: waiting on your answer");
ok(s.blocked.some((b) => b.who === "Sandy" && /ліміт/.test(b.text)), "blocked: the usage limit");
ok(!s.doing.concat(s.blocked).some((x) => x.who === "Karen"), "the reviewer is not on the stand-up");
ok(!s.doing.concat(s.blocked).some((x) => x.who === "Larry" || x.who === "Gary" || x.who === "Bob"), "idle or finished characters are not listed");
ok(s.day === "2026-12-08", "the card names its Kyiv day");
ok(standupEmpty(buildStandup({ now, lines: [], lanes: [] })), "a quiet day → no card");
ok(!standupEmpty(s), "a day with news → a card");

console.log("a done line said out loud:");
ok(doneText({ key: "HIGHCAP-123", sentence: "HIGHCAP-123: записав у специфікацію правило про пароль, головна проблема — це не вимірюється без Supabase." }) === "Записав у специфікацію правило про пароль", "drops the key and the 'головна проблема' half");
ok(doneText({ key: "HIGHCAP-502", sentence: "HIGHCAP-502: зробив підсумок дня; головна проблема — гонки." }) === "Зробив підсумок дня", "also after a semicolon");
ok(doneText({ key: "HIGHCAP-9", sentence: "HIGHCAP-9 — виправив кнопку на малих екранах." }) === "Виправив кнопку на малих екранах", "a dash after the key");
ok(doneText({ key: "HIGHCAP-9", sentence: "x", card: { title: "Smaller buttons fit", after: "The button sits above the menu on small phones." } }) === "Smaller buttons fit: The button sits above the menu on small phones.", "a show-and-tell card wins");

if (fails) { console.log(`\n${fails} check(s) failed`); process.exit(1); }
console.log("\nstand-up: all checks passed");

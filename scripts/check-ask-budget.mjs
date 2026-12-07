// Checks the question budget (fewer questions, 2026-12-07) against dist/, with
// plain node. Run after `npm run build`:  node scripts/check-ask-budget.mjs
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { askVerdict, routineShape, AskTally, dayKey, ASK_DAILY_LIMIT, ASK_BUDGET_NOTE } = require("../dist/main/domain/askBudget.js");

let fails = 0;
const ok = (cond, msg) => { if (!cond) { fails++; console.log("  ✗", msg); } else console.log("  ✓", msg); };
const q = (question, about = "product", myDefault = "my pick") => ({ question, about, myDefault });

console.log("routine shapes — real questions from bikini.log, 2026-12-02…07, come back:");
for (const t of [
  "Can I skip the iPhone test run for this change and send it to Anna with the Android run plus my iPhone screenshots?",
  "Can I skip the iPhone run of this one test and send the PR back to Anna with the Android run only?",
  "For the accept-or-keep-plan change: I'll try the iPhone test again first. If it still times out, may I go on?",
  "Can I update the earlier step-1 change so it catches up with the main code?",
  "Can I fix this and run one more (fourth) automatic check before sending it to Anna?",
  "What do I post on Anna's fix? I recommend Approve — it works as asked and nothing needs changing.",
  "What do I post?",
  "Should I put all 9 on your name in Jira now?",
  "How do we get the ticket into your name?",
  "Who should do the catch-up on those three other pull requests?",
  "Can I skip the iPhone tap-through for this one and open the pull request?",
]) ok(routineShape(t) !== null && askVerdict([q(t)], 0).r === "routine", t.slice(0, 80));

console.log("real product choices go through:");
for (const t of [
  "When someone deletes a logged session, should we also wipe when it happened and what kind of workout it was?",
  "After someone resets their password, how fast should their other phones be locked out? Up to 1 hour or at once?",
  "Should guests (people using the app without an account yet) get workout reminders too, or only signed-in runners?",
  "For that short first week, which should win? My default: show what's really scheduled (2.2 miles).",
  "What should happen on the tiniest phones, where Build my plan still ends up under the bottom menu?",
  "Should runners be able to skip a workout from the plan screen?",
]) ok(routineShape(t) === null && askVerdict([q(t)], 0).r === "send", t.slice(0, 80));

console.log("labels and defaults:");
ok(askVerdict([{ question: "Guests too?" }], 0).r === "fix", "no about / myDefault → fix");
ok(askVerdict([q("Guests too?", "product", "")], 0).r === "fix", "empty default → fix");
ok(askVerdict([q("Guests too?", "vibes")], 0).r === "fix", "unknown label → fix");
ok(askVerdict([q("Anything", "routine")], 0).r === "routine", "labelled routine → decide yourself");
const r = askVerdict([q("What do I post?", "product", "Approve")], 0);
ok(r.r === "routine" && /Approve/.test(r.text) && /final report/.test(r.text), "the bounce names the default and says to note it");

console.log("the daily budget:");
ok(ASK_DAILY_LIMIT === 3, "three a day");
ok(askVerdict([q("Guests too?")], 2).r === "send", "third product question of the day goes through");
ok(askVerdict([q("Guests too?")], 3).r === "budget", "fourth product question comes back");
ok(askVerdict([q("This costs $40 a month — buy it?", "money")], 9).r === "send", "money always reaches him");
ok(askVerdict([q("Delete the old test runners' data?", "user_data")], 9).r === "send", "users' data always reaches him");
ok(askVerdict([q("Can you give me the store login?", "access")], 9).r === "send", "access always reaches him");
ok(askVerdict([q("Can I skip the iPhone test run?", "access")], 0).r === "send", "money/data/access labels are trusted, not shape-checked");
ok(askVerdict([q("What do I post?", "product"), q("Guests too?", "product")], 0).r === "send", "a batch with one real choice goes through");

console.log("the tally:");
const t = new AskTally();
const d1 = new Date(2026, 11, 7, 9, 0).getTime(), d1b = new Date(2026, 11, 7, 23, 59).getTime(), d2 = new Date(2026, 11, 8, 0, 1).getTime();
ok(t.used(d1) === 0, "starts at zero");
t.add(d1); t.add(d1b);
ok(t.used(d1b) === 2, "counts within the day");
ok(t.used(d2) === 0, "a new day starts at zero");
const t2 = new AskTally(); t2.load(t.save());
ok(t2.used(d1) === 2, "survives a relaunch");
t2.load({ junk: 1 }); ok(t2.used(d1) === 2, "ignores a broken file");
ok(dayKey(d1) === "2026-12-07", "day key in local time");
ok(/FEWER QUESTIONS/.test(ASK_BUDGET_NOTE) && /myDefault/.test(ASK_BUDGET_NOTE), "the prompt note states the rule");

if (fails) { console.log(`\n${fails} check(s) failed`); process.exit(1); }
console.log("\nask budget: all checks passed");

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const require = createRequire(import.meta.url);
const { LaneManager } = require("../dist/main/adapters/lane.js");
const { Switchboard } = require("../dist/main/domain/booth.js");
const git = require("../dist/main/adapters/git.js");
const phone = require("../dist/main/adapters/phone.js");
git.headSha = async () => "stub-head";
git.ensureWorktree = async (dir) => dir;
const phoneCalls = [];
for (const op of ["wakeIos", "wakeAndroid", "sleepIos", "sleepAndroid"]) {
  phone[op] = async () => { phoneCalls.push(op); return { ok: true, detail: "stub" }; };
}

const IOS = { kind: "ios-simulator", id: "AAAA-BBBB", name: "iPhone", maxHoldMin: 30 };
const ANDROID = { kind: "android-emulator", id: "test_avd", name: "Android" };
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const until = async (pred, message) => {
  for (let tries = 0; !pred() && tries < 300; tries++) await wait(10);
  assert.ok(pred(), message);
};
const town = ({ devices = false, saved } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "bikini-cancellation-"));
  mkdirSync(join(dir, ".bikini"));
  if (saved) writeFileSync(join(dir, ".bikini", "sessions.json"), JSON.stringify(saved));
  const events = [], cues = [], finished = [], sessions = [];
  const log = { append: async (event) => { events.push(event); } };
  const manager = new LaneManager(dir, log, () => {}, (...args) => finished.push(args), (...args) => cues.push(args),
    () => true, null, {}, "none", devices ? IOS : null, null, devices ? ANDROID : null);
  manager.picturesWithFiles = async () => undefined;
  manager.queryFn = ({ prompt, options }) => {
    const got = [], messages = [];
    let next;
    const interrupt = deferred();
    const session = {
      options, got, interrupt, stops: 0, read: 0,
      emit(message) { messages.push(message); next?.(); },
    };
    sessions.push(session);
    void (async () => { for await (const m of prompt) got.push(m.message.content); })();
    const stream = (async function* () {
      while (!options.abortController.signal.aborted || messages.length) {
        if (messages.length) {
          session.read++;
          yield messages.shift();
        } else {
          await new Promise((resolve) => { next = resolve; });
        }
      }
    })();
    options.abortController.signal.addEventListener("abort", () => next?.());
    stream.interrupt = () => { session.stops++; return interrupt.promise; };
    return stream;
  };
  return { manager, dir, log, events, sessions, cues, finished };
};
const hasText = (messages, text) => messages.some((m) => m.text.includes(text));
const result = (options = {}) => ({ type: "result", subtype: "success", usage: { output_tokens: 2 }, ...options });
const assistant = (text) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });

{
  const { manager, events, sessions, cues } = town();
  const handingOut = deferred();
  const append = manager.log.append;
  manager.log.append = async (event) => {
    await append(event);
    if (event.type === "JobHandedOut" && event.prompt === "cancel before head") await handingOut.promise;
  };
  const start = manager.startJob("bob", "cancel before head");
  await manager.cancel("bob");
  handingOut.resolve();
  await start;
  assert.equal(sessions.length, 0);
  assert.deepEqual(cues, []);
  assert.equal(events.at(-1).state, "idle");

  const worktree = deferred();
  let worktreeStarted = false;
  manager.worktreeFor = () => { worktreeStarted = true; return worktree.promise; };
  await manager.startJob("bob", "cancel in worktree");
  await until(() => worktreeStarted, "worktree started");
  const lane = manager.lane("bob");
  const stopped = lane.sessionLoop, controller = lane.abort;
  await manager.cancel("bob");
  assert.equal(controller.signal.aborted, true);
  worktree.resolve("/stub");
  await stopped;
  assert.equal(sessions.length, 0, "the SDK never starts after cancellation");
}

{
  const { manager, sessions } = town();
  const prep = deferred();
  let preparations = 0;
  manager.prepareLane = () => ++preparations === 1 ? prep.promise : Promise.resolve();
  await manager.startJob("bob", "old preparation");
  await until(() => preparations === 1, "preparation started");
  await manager.startJob("bob", "replacement preparation");
  await manager.followUp("bob", "replacement follow-up");
  assert.equal(sessions.length, 0, "replacement waits for existing workspace preparation");
  prep.reject(new Error("old preparation failed"));
  await until(() => sessions[0]?.got.length === 2, "replacement received both messages");
  assert.equal(sessions.length, 1);
  assert.deepEqual(sessions[0].got, ["replacement preparation", "replacement follow-up"]);
  assert.equal(manager.isBurned("bob"), false);
  await manager.cancel("bob");
}

{
  const { manager, sessions, finished, cues } = town();
  await manager.startJob("bob", "old session");
  await until(() => sessions.length === 1, "old session started");
  const attach = deferred(), pictures = deferred();
  const prepareAttachments = manager.prepareAttachments.bind(manager);
  manager.prepareAttachments = (id, files) => files ? attach.promise : prepareAttachments(id, files);
  manager.picturesFor = () => pictures.promise;
  await manager.followUp("bob", "stale follow-up", [{ name: "old.txt" }]);
  const old = sessions[0];
  const retired = manager.lane("bob").sessionLoop;
  old.emit(result());
  await until(() => manager.lane("bob").stats.turns === 1, "old result reached picture flush");
  const ownedPictures = manager.lane("bob").shownPictures;
  await manager.startJob("bob", "new session");
  await until(() => sessions[1]?.got.length === 1, "replacement session started");
  old.emit({ type: "system", subtype: "init", session_id: "old-id" });
  old.emit(result({ is_error: true, subtype: "error_max_turns" }));
  attach.resolve({ blocks: [], textSuffix: " old file" });
  pictures.resolve(["stale-image"]);
  await retired;
  assert.equal(old.read, 3, "the retired SDK delivered its late frames");
  assert.deepEqual(sessions[1].got, ["new session"]);
  assert.equal(manager.sessionIdFor("bob"), null);
  assert.equal(manager.isWorking("bob"), true);
  assert.equal(manager.isPaused("bob"), false);
  assert.equal(manager.isBurned("bob"), false);
  assert.equal(manager.lane("bob").stats.turns, 0);
  assert.equal(manager.lane("bob").idleTimer, null);
  assert.equal(ownedPictures.size, 0);
  assert.equal(hasText(manager.conversationFor("bob"), "picture I made"), false);
  assert.deepEqual(finished, []);
  assert.deepEqual(cues, [["bob", "start"], ["bob", "start"]]);
  await manager.cancel("bob");
}

const hook = (session, kind, key, command, flags = {}) => session.options.hooks[kind][0].hooks[0]({
  tool_name: "Bash", tool_use_id: key, tool_input: { command, ...flags },
}, key, { signal: new AbortController().signal });
const accepted = (verdict) => verdict.hookSpecificOutput?.permissionDecision === "allow";
const ios = "xcrun simctl install AAAA-BBBB App.app";
const android = "adb install App.apk";

for (const ending of ["completion", "interrupt", "failed interrupt", "silent interrupt"]) {
  const { manager, sessions } = town({ devices: true });
  let clock = Date.now();
  manager.board = new Switchboard(["ios", "android"], {}, () => clock);
  phoneCalls.length = 0;
  await manager.startJob("bob", "owns iPhone");
  await manager.startJob("pat", "waits for Android");
  await until(() => sessions.length === 2, "both sessions started");
  const [owner, waiter] = sessions;
  assert.equal(accepted(await hook(owner, "PreToolUse", "background", ios, { run_in_background: true })), false);
  assert.ok(accepted(await hook(owner, "PreToolUse", "running", ios)));
  const queued = hook(waiter, "PreToolUse", "waiting", android);
  clock += 30 * 60_000;
  assert.deepEqual(manager.board.settle(), []);
  assert.equal(accepted(await hook(owner, "PreToolUse", "expired", ios)), false);
  assert.deepEqual(phoneCalls, ["wakeIos"]);
  if (ending === "completion") {
    await hook(owner, "PostToolUse", "running", ios);
  } else if (ending === "silent interrupt") {
    const timers = [];
    const originalSet = globalThis.setTimeout;
    globalThis.setTimeout = (callback, ms, ...args) => {
      if (ms === 10_000) { timers.push(callback); return { unref() {} }; }
      return originalSet(callback, ms, ...args);
    };
    try { await manager.cancel("bob"); } finally { globalThis.setTimeout = originalSet; }
    assert.equal(timers.length, 1);
    timers[0]();
    assert.equal(owner.options.abortController.signal.aborted, true);
    assert.match(manager.boothView().warning, /did not confirm/);
    assert.deepEqual(phoneCalls, ["wakeIos"]);
    await hook(owner, "PostToolUseFailure", "running", ios);
  } else {
    await manager.cancel("bob");
    assert.equal(owner.stops, 1);
    assert.equal(manager.board.holding("bob"), "ios");
    assert.equal(owner.options.abortController.signal.aborted, false);
    if (ending === "interrupt") owner.interrupt.resolve();
    else {
      owner.interrupt.reject(new Error("transport lost"));
      await until(() => manager.boothView().warning, "unconfirmed abort is shown on the street");
      assert.match(manager.boothView().warning, /did not confirm/);
      assert.deepEqual(phoneCalls, ["wakeIos"], "unconfirmed abort cannot wake the next phone");
      await hook(owner, "PostToolUseFailure", "wrong-tool", ios);
      assert.equal(manager.board.holding("bob"), "ios");
      await hook(owner, "PostToolUseFailure", "running", ios);
    }
  }
  assert.ok(accepted(await queued), "the next tool starts on the other phone after confirmed completion");
  assert.deepEqual(phoneCalls, ["wakeIos", "sleepIos", "wakeAndroid"]);
  assert.equal(manager.boothView().warning, null);
  await hook(owner, "PostToolUse", "running", ios); // duplicate/late hook
  assert.equal(manager.board.testing(), "pat");
  await hook(waiter, "PostToolUse", "waiting", android);
  await manager.cancel("bob");
  await manager.cancel("pat");
}

{
  const realNow = Date.now;
  let clock = Date.now();
  Date.now = () => clock;
  try {
    const saved = (id) => ({ [id]: { archive: [], current: {
      sessionId: `resume-${id}`, lastPrompt: `job-${id}`, limitedUntil: clock - 60_000,
    } } });
    const one = town({ saved: saved("bob") }), two = town({ saved: saved("pat") }), three = town({ saved: saved("squid") });
    for (const [t, id] of [[one, "bob"], [two, "pat"], [three, "squid"]]) {
      assert.equal(t.manager.isPaused(id), true, "elapsed persisted holds are restored as eligible");
      t.manager.resumeAfterLimit(id);
    }
    await until(() => one.sessions.length === 1, "the first scout starts");
    assert.equal(one.sessions[0].options.resume, "resume-bob");
    assert.equal(two.sessions.length + three.sessions.length, 0);
    clock += 179_000;
    two.manager.resumeAfterLimit("pat");
    assert.equal(two.manager.isWorking("pat"), false, "silent scout retains the slot before the timeout");
    clock += 1_001;
    two.manager.resumeAfterLimit("pat");
    await until(() => two.sessions.length === 1, "next scout progresses after bounded silence");
    assert.equal(two.sessions[0].options.resume, "resume-pat");
    const resetsAt = Math.floor((clock + 300_000) / 1000) * 1000;
    const pat = two.sessions[0];
    pat.emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: resetsAt / 1000 } });
    await until(() => three.manager.limitedUntil("squid") === resetsAt, "confirmed rejection defers other towns before the result");
    pat.emit(result({ is_error: true }));
    await until(() => two.manager.isPaused("pat"), "the rejected scout also parks");
    assert.equal(three.sessions.length, 0);
    clock += 20_000;
    three.manager.resumeAfterLimit("squid");
    assert.equal(three.manager.isWorking("squid"), false, "the next town never makes a provider call during a confirmed hold");
    const savedFile = join(three.dir, ".bikini", "sessions.json");
    await until(() => {
      try { return JSON.parse(readFileSync(savedFile)).squid.current.limitedUntil > clock; } catch { return false; }
    }, "the new hold survives relaunch");
    clock = resetsAt + 46_000;
    two.manager.resumeAfterLimit("pat");
    await until(() => two.sessions.length === 2, "the reset lets one scout retry");
    const slowPictures = deferred();
    two.manager.picturesWithFiles = () => slowPictures.promise;
    two.sessions[1].emit(assistant("I am back."));
    await until(() => two.manager.spoke("pat"), "successful scout response seen before picture discovery finishes");
    three.manager.resumeAfterLimit("squid");
    assert.equal(three.manager.isWorking("squid"), false, "successful resumes are staggered");
    clock += 15_001;
    three.manager.resumeAfterLimit("squid");
    await until(() => three.sessions.length === 1, "the other persisted hold resumes after the scout");
    assert.equal(three.sessions[0].options.resume, "resume-squid");
    slowPictures.resolve();
    await one.manager.cancel("bob"); await two.manager.cancel("pat"); await three.manager.cancel("squid");
  } finally { Date.now = realNow; }
}

console.log("Lane cancellation, SDK hooks, phone handoff, and cross-town limit scouts passed.");

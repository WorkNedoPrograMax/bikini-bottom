import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { NotebookStore } = require("../dist/main/adapters/notebookStore.js");
const { RotatingDiagnostics } = require("../dist/main/log.js");
const temp = await fs.mkdtemp(path.join(os.tmpdir(), "bikini-town-reliability-"));

try {
  // Both quiz progress and paper lines go through this store.
  const file = path.join(temp, ".bikini", "notebook.json");
  const original = '{"entries": [{"key":';
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, original);
  const empty = { entries: [], pending: [] };
  const broken = new NotebookStore();
  assert(broken.get(temp).error);
  assert.equal(broken.save(temp, empty), false);
  assert.equal(await fs.readFile(file, "utf8"), original);

  await fs.writeFile(file, JSON.stringify({
    entries: [{ key: "EXAMPLE-1", sentence: "Completed the ticket." }],
    pending: [],
  }));
  const store = new NotebookStore();
  const initial = store.get(temp);
  const replacement = { ...initial.state, entries: initial.state.entries.map((entry) => ({ ...entry, copied: true })) };
  await fs.rename(file, file + ".backup");
  await fs.mkdir(file);
  assert.equal(store.save(temp, replacement), false);
  assert.equal(store.get(temp), initial);
  await fs.rmdir(file);
  await fs.rename(file + ".backup", file);
  assert.equal(store.save(temp, replacement), true);
  assert.equal(new NotebookStore().get(temp).state.entries[0].copied, true);

  const oldLog = path.join(temp, "bikini.log");
  await fs.writeFile(oldLog, "legacy diagnostic history");
  const journal = new RotatingDiagnostics(temp, 8, 2 * 86400_000);
  const stale = path.join(temp, "bikini-current.log.3");
  const staleTime = new Date(Date.now() - 3 * 86400_000);
  await fs.writeFile(stale, "stale");
  await fs.utimes(stale, staleTime, staleTime);
  await journal.append("aaaa\n");
  await assert.rejects(fs.stat(stale), { code: "ENOENT" });
  await Promise.all(["bbbb\n", "cccc\n", "dddd\n", "eeee\n"].map((line) => journal.append(line)));
  assert.equal(await fs.readFile(journal.file, "utf8"), "eeee\n");
  for (const [i, line] of ["dddd\n", "cccc\n", "bbbb\n"].entries()) {
    assert.equal(await fs.readFile(journal.file + "." + (i + 1), "utf8"), line);
  }
  assert.equal(await fs.readFile(oldLog, "utf8"), "legacy diagnostic history");

  const terminal = await fs.readFile(new URL("../dist/main/adapters/terminal.js", import.meta.url), "utf8");
  let titleReads = 0;
  const list = vm.runInNewContext(
    terminal.slice(terminal.indexOf("const listCache =")) + "\nlistClaudeSessions",
    {
      node_os_1: { default: { homedir: () => temp } }, node_path_1: { default: path }, Buffer,
      node_fs_1: { default: {
        readdirSync: () => Array.from({ length: 400 }, (_, n) => `${n}.jsonl`),
        statSync: (file) => ({ mtimeMs: Number(path.basename(file, ".jsonl")) }),
        openSync: () => { titleReads++; return 1; }, readSync: () => 0, closeSync() {},
      } },
    },
  );
  assert.equal(list("/demo", 1)[0].sessionId, "399");
  assert.equal(titleReads, 1);
  assert.equal(list("/demo", 12).at(-1).sessionId, "388");
  assert.equal(titleReads, 13);
  assert.equal(list("/demo", 3).length, 3);
  assert.equal(titleReads, 13);
} finally {
  await fs.rm(temp, { recursive: true, force: true });
}

// Run the real wiring with clocks, network and Electron replaced, keeping the
// asynchronous order that produced the duplicate board at app startup.
const main = await fs.readFile(new URL("../dist/main/main.js", import.meta.url), "utf8");
const start = main.indexOf("async function startJira(");
const end = main.indexOf("async function moveTicketAfterMerge(", start);
let identityCalls = 0, boardCalls = 0, timers = 0;
let release;
const waiting = new Promise((resolve) => { release = resolve; });
const jiras = new Map();
const client = {
  myself() { identityCalls++; return waiting; },
  async board() { boardCalls++; return { issues: [], comments: {} }; },
};
const context = {
  jiras, townJira: new Map(), jiraClient: client, jiraProjectFor: () => "TEST",
  jiraConfigured: () => true, jiraSite: () => "",
  cfg: { data: { jiraEmail: "demo@example.invalid" } },
  JIRA_EVERY_SEC: 180, loadJiraSet: () => new Set(), loadJiraOnIt: () => new Map(),
  setInterval: () => ++timers, pushSnapshot() {}, jiraLinesOf: () => [],
  lanesOf: (town) => ({ isWorking: (id) => town === "/server" && id === "bob" }),
  log_1: { log() {} },
  jira_2: require("../dist/main/domain/jira.js"),
};
const { startJira, pollJira, jiraViewFor } = vm.runInNewContext(
  main.slice(start, end) + "\n({ startJira, pollJira, jiraViewFor });", context,
);
const first = startJira("/mobile", {});
const second = startJira("/server", {});
release({ accountId: "one-user", displayName: "Demo" });
await Promise.all([first, second]);
assert.deepEqual([identityCalls, boardCalls, timers, jiras.size], [1, 1, 1, 1]);
await pollJira("TEST");
assert.deepEqual([identityCalls, boardCalls, timers], [1, 2, 1]);

const sweep = { townPath: "/server", characterId: "bob", name: "Bob", since: 55 };
jiras.get("TEST").sweeping = sweep;
assert.equal(jiraViewFor("/mobile", []).sweeping?.since, 55);
assert.equal(jiras.get("TEST").sweeping, sweep);

context.jiraProjectFor = () => "NEXT";
let tried = 0;
client.myself = async () => {
  if (++tried === 1) throw new Error("temporary connection failure");
  return { accountId: "one-user", displayName: "Demo" };
};
await startJira("/another", {});
assert.equal(jiras.get("NEXT").error, "temporary connection failure");
await pollJira("NEXT");
assert.equal(jiras.get("NEXT").error, null);
assert.equal(timers, 2);
console.log("✓ notebook replacement, diagnostic retention, terminal history and shared Jira polling passed");

import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const build = process.argv[2]
  ? path.resolve(process.argv[2])
  : fileURLToPath(new URL("../dist/main/", import.meta.url));
const { AppConfig } = require(path.join(build, "config/appConfig.js"));
const { EventLog, EventLogLoadError } = require(path.join(build, "domain/eventLog.js"));
const { writeAtomicTextSync } = require(path.join(build, "domain/atomicFile.js"));

const temp = await fs.mkdtemp(path.join(os.tmpdir(), "bikini-persistence-"));

async function check(name, run) {
  const dir = path.join(temp, name);
  await fs.mkdir(dir);
  await run(dir);
  console.log(`ok - ${name}`);
}

const modeOf = async (file) => (await fs.stat(file)).mode & 0o777;
const row = (seq, note = `event ${seq}`) => JSON.stringify({ seq, at: "2026-12-08T00:00:00Z", note });
const configFile = (dir) => path.join(dir, "bikini-config.json");
const eventFile = (dir) => path.join(dir, "event-log.jsonl");
const readJSON = async (file) => JSON.parse(await fs.readFile(file, "utf8"));

function loadError(kind, file, lineNumber) {
  return (error) => error instanceof EventLogLoadError && error.kind === kind
    && error.file === file && error.lineNumber === lineNumber;
}

try {
  await check("atomic writer creates parents and preserves mode", async (dir) => {
    const parent = path.join(dir, "nested", "settings");
    const file = path.join(parent, "state.txt");
    writeAtomicTextSync(file, "first");
    assert.equal(await fs.readFile(file, "utf8"), "first");
    await fs.chmod(file, 0o640);
    const before = await fs.stat(file);
    writeAtomicTextSync(file, "second");
    assert.equal(await fs.readFile(file, "utf8"), "second");
    assert.equal(await modeOf(file), 0o640);
    assert.notEqual((await fs.stat(file)).ino, before.ino);
    assert.deepEqual(await fs.readdir(parent), ["state.txt"]);
  });

  await check("missing config loads defaults and can be created", async (dir) => {
    const nested = path.join(dir, "first-run");
    const config = new AppConfig(nested);
    await config.load();
    assert.equal(config.data.firstRunComplete, false);
    await config.save({ firstRunComplete: true });
    assert.equal((await readJSON(configFile(nested))).firstRunComplete, true);
  });

  await check("config saves serialize and preserve untouched disk keys", async (dir) => {
    const file = configFile(dir);
    await fs.writeFile(file, JSON.stringify({ projectPath: "/example/town", muted: false }));
    await fs.chmod(file, 0o640);
    const config = new AppConfig(dir);
    await config.load();
    assert.deepEqual(config.data.towns, [{ path: "/example/town" }]);

    const saveMute = config.save({ muted: true });
    const saveCalm = config.save({ calm: "on" });
    const saveNotifications = config.save({ notificationsWanted: true, calm: "off" });
    await Promise.all([saveMute, saveCalm, saveNotifications]);
    const saved = await readJSON(file);
    assert.equal(saved.muted, true);
    assert.equal(saved.calm, "off");
    assert.equal(saved.notificationsWanted, true);
    await Promise.all([
      config.save(({ pointerView }) => ({ pointerView: { ...pointerView, bob: "desktop" } })),
      config.save(({ pointerView }) => ({ pointerView: { ...pointerView, pat: "phone" } })),
    ]);
    assert.deepEqual((await readJSON(file)).pointerView, { bob: "desktop", pat: "phone" });

    await fs.writeFile(file, JSON.stringify({ ...saved, muted: false, jiraToken: "test-token", futureKey: { count: 3 } }));
    await config.save({ notificationsWanted: false });
    const updated = await readJSON(file);
    assert.equal(updated.muted, false);
    assert.equal(updated.notificationsWanted, false);
    assert.equal(updated.jiraToken, "test-token");
    assert.deepEqual(updated.futureKey, { count: 3 });
    assert.deepEqual(config.data, updated);
    assert.equal(await modeOf(file), 0o640);
  });

  await check("invalid config boots on defaults and rejects writes until restored", async (dir) => {
    const file = configFile(dir);
    const config = new AppConfig(dir);
    for (const invalid of ["{broken", "[]", "null", Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x30, 0x7d])]) {
      const original = Buffer.from(invalid);
      await fs.writeFile(file, original);
      await config.load();
      assert.equal(config.data.muted, false);
      await assert.rejects(config.save({ muted: true }), SyntaxError);
      assert.deepEqual(await fs.readFile(file), original);
    }
    await fs.writeFile(file, '{"notificationsWanted":true}');
    await config.save({ calm: "on" });
    const restored = await readJSON(file);
    assert.equal(restored.notificationsWanted, true);
    assert.equal(restored.calm, "on");
    assert.equal(restored.muted, false);
  });

  await check("config read failure is distinct from a missing file", async (dir) => {
    const file = configFile(dir);
    await fs.mkdir(file);
    const config = new AppConfig(dir);
    await config.load();
    assert.equal(config.data.muted, false);
    await assert.rejects(config.save({ muted: true }), { code: "EISDIR" });
    assert.ok((await fs.stat(file)).isDirectory());
  });

  await check("a missing log can be created with ordered concurrent appends", async (dir) => {
    const log = new EventLog(dir);
    assert.deepEqual(await log.load(), { status: "missing" });
    const first = log.append({ note: "first" });
    const second = log.append({ note: "second" });
    assert.deepEqual((await Promise.all([first, second])).map((event) => event.seq), [1, 2]);
    assert.deepEqual(await log.load(), { status: "loaded" });
    assert.deepEqual(log.all().map((event) => event.note), ["first", "second"]);
    assert.equal(log.lastSeq, 2);
  });

  await check("repair saves original bytes and leaves the valid prefix appendable", async (dir) => {
    const file = eventFile(dir);
    const prefix = `${row(4, "Привіт")}\r\n${row(5)}\n`;
    const original = Buffer.concat([Buffer.from(`${prefix}{"note":"`), Buffer.from([0xf0, 0x9f])]);
    await fs.writeFile(file, original);
    await fs.chmod(file, 0o640);
    const log = new EventLog(dir);
    const repair = await log.load();
    assert.equal(repair.status, "repaired");
    assert.equal(repair.lineNumber, 3);
    assert.equal(path.dirname(repair.backupPath), dir);
    assert.deepEqual(await fs.readFile(repair.backupPath), original);
    assert.equal(await fs.readFile(file, "utf8"), prefix);
    assert.equal(await modeOf(file), 0o640);
    assert.deepEqual(log.all().map((event) => event.seq), [4, 5]);
    assert.equal((await log.append({ note: "after repair" })).seq, 6);
    assert.deepEqual(await log.load(), { status: "loaded" });
    assert.deepEqual(log.all().map((event) => event.seq), [4, 5, 6]);
    assert.deepEqual(await fs.readFile(repair.backupPath), original);
  });

  await check("invalid first and only unterminated line leaves an empty log", async (dir) => {
    const file = eventFile(dir);
    await fs.writeFile(file, '{"seq":');
    const log = new EventLog(dir);
    const repair = await log.load();
    assert.equal(repair.status, "repaired");
    assert.equal(repair.lineNumber, 1);
    assert.equal(await fs.readFile(repair.backupPath, "utf8"), '{"seq":');
    assert.equal(await fs.readFile(file, "utf8"), "");
    assert.equal((await log.append({ note: "first" })).seq, 1);
  });

  await check("valid final line without a newline survives and is separated on append", async (dir) => {
    const file = eventFile(dir);
    await fs.writeFile(file, row(8));
    const log = new EventLog(dir);
    assert.deepEqual(await log.load(), { status: "loaded" });
    assert.equal(await fs.readFile(file, "utf8"), row(8));
    assert.equal((await log.append({ note: "next" })).seq, 9);
    assert.deepEqual(await log.load(), { status: "loaded" });
    assert.deepEqual(log.all().map((event) => event.seq), [8, 9]);
    assert.deepEqual(await fs.readdir(dir), [path.basename(file)]);
  });

  await check("log refuses interior or terminated corruption without modifying bytes", async (dir) => {
    const file = eventFile(dir);
    const log = new EventLog(dir);
    for (const original of [`${row(1)}\n{broken\n${row(3)}\n{also torn`, `${row(1)}\n{broken\n`, `${row(1)}\nnull`]) {
      await fs.writeFile(file, original);
      await assert.rejects(log.load(), loadError("corrupt", file, 2));
      await assert.rejects(log.append({ note: "refused" }), loadError("corrupt", file, 2));
      assert.deepEqual(log.all(), []);
      assert.equal(await fs.readFile(file, "utf8"), original);
      assert.deepEqual(await fs.readdir(dir), [path.basename(file)]);
    }
    await fs.writeFile(file, `${row(1)}\n`);
    assert.deepEqual(await log.load(), { status: "loaded" });
    assert.equal((await log.append({ note: "after manual repair" })).seq, 2);
  });

  await check("log read failures are surfaced and block append", async (dir) => {
    const file = eventFile(dir);
    await fs.mkdir(file);
    const log = new EventLog(dir);
    const unreadable = (error) => loadError("read", file)(error) && error.cause?.code === "EISDIR";
    await assert.rejects(log.load(), unreadable);
    await assert.rejects(log.append({ note: "refused" }), unreadable);
    assert.ok((await fs.stat(file)).isDirectory());
  });

  if (process.getuid?.() === 0) {
    console.log("skip - chmod-based permission checks require an unprivileged user");
  } else {
    const denied = (error) => error?.code === "EACCES" || error?.code === "EPERM";

    await check("unreadable config and log keep the existing files", async (dir) => {
      const configPath = configFile(dir);
      const logPath = eventFile(dir);
      const settings = '{"muted":true}';
      const journal = `${row(1)}\n`;
      await fs.writeFile(configPath, settings, { mode: 0 });
      await fs.writeFile(logPath, journal, { mode: 0 });
      try {
        const config = new AppConfig(dir);
        await config.load();
        assert.equal(config.data.muted, false);
        await assert.rejects(config.save({ calm: "on" }), denied);
        const log = new EventLog(dir);
        await assert.rejects(log.load(), (error) => loadError("read", logPath)(error) && denied(error.cause));
      } finally {
        await fs.chmod(configPath, 0o600);
        await fs.chmod(logPath, 0o600);
      }
      assert.equal(await fs.readFile(configPath, "utf8"), settings);
      assert.equal(await fs.readFile(logPath, "utf8"), journal);
    });

    await check("failed backup leaves the torn log intact", async (dir) => {
      const file = eventFile(dir);
      const original = `${row(1)}\n{"seq":`;
      await fs.writeFile(file, original);
      await fs.chmod(dir, 0o500);
      try {
        const log = new EventLog(dir);
        await assert.rejects(log.load(), (error) => loadError("repair", file, 2)(error) && denied(error.cause));
        assert.deepEqual(log.all(), []);
        assert.equal(await fs.readFile(file, "utf8"), original);
      } finally {
        await fs.chmod(dir, 0o700);
      }
    });
  }
} finally {
  await fs.rm(temp, { recursive: true, force: true });
}

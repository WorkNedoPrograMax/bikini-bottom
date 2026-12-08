import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { accessSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const driver = fileURLToPath(new URL("./fixtures/lesson-window.cjs", import.meta.url));
const electronPackage = dirname(require.resolve("electron/package.json"));
// A generated 12 × 8 PNG with three color bars.
const picture = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAwAAAAICAIAAABChommAAAAGklEQVR4nGN4FlABRymrnsGRSJMNHDGMKgIAqoWOgWp5KZ0AAAAASUVORK5CYII=", "base64");
// Requiring Electron's Node entry point would download the binary if missing.
let electron;
try {
  const binary = readFileSync(join(electronPackage, "path.txt"), "utf8").trim();
  electron = join(electronPackage, "dist", binary);
  accessSync(electron);
} catch (err) {
  throw new Error("An installed Electron binary is required. Run npm ci before the checks.", { cause: err });
}

const entry = {
  key: "DEMO-42", characterId: "bob", name: "Боб", at: Date.now(),
  sentence: "Додали пошук у списку покупок.",
  card: {
    title: "Пошук покупок",
    goal: "Швидше знаходити покупки у довгому списку.",
    work: "Додали поле пошуку за назвою покупки.",
    before: "Довгий список треба було перегортати вручну.",
    after: "Залишаються покупки, назва яких містить введений текст.",
    where: "У верхній частині списку покупок.",
    questions: [
      { question: "Що допомагає знайти покупку?", options: ["Поле пошуку", "Нова тема", "Кнопка видалення"], answer: 0, explanation: "Поле пошуку залишає у списку покупки з потрібною назвою." },
      { question: "Де знаходиться поле пошуку?", options: ["У налаштуваннях", "Над списком", "На екрані входу"], answer: 1, explanation: "Поле можна побачити над списком покупок." },
      { question: "За чим можна знайти покупку?", options: ["За ціною", "За часом", "За назвою"], answer: 2, explanation: "Пошук звіряє введений текст із назвою покупки." },
    ],
    pictures: [], design: null, noPictureBecause: null, picks: [], seenAt: null, right: null,
  },
};

function fixture(scratch) {
  const profile = join(scratch, "profile");
  const project = join(scratch, "project");
  const town = join(project, ".bikini");
  const cards = join(town, "cards", entry.key);
  mkdirSync(profile, { recursive: true });
  mkdirSync(cards, { recursive: true });
  const png = join(cards, "screen-1.png");
  writeFileSync(png, picture);
  writeFileSync(join(profile, "bikini-config.json"), JSON.stringify({
    projectPath: project,
    towns: [{ path: project }],
    firstRunComplete: true,
    muted: true,
    standupSeenDay: require("../dist/main/domain/standup.js").kyivParts(Date.now()).day,
  }));
  writeFileSync(join(town, "town.json"), JSON.stringify({
    name: "Lesson check", landing: "none", pulls: { off: true }, jira: { off: true },
  }));
  const notebook = join(town, "notebook.json");
  const card = { ...entry.card, pictures: [{ file: png, caption: "Синтетичний знімок списку" }] };
  writeFileSync(notebook, JSON.stringify({ entries: [{ ...entry, card }], pending: [] }));
  return notebook;
}

function launch(scratch, phase) {
  // Keep only basic OS/display settings. Do not inherit app flags, login tokens
  // or Electron overrides from the process running the checks.
  const env = {};
  for (const key of ["PATH", "SystemRoot", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG",
    "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  Object.assign(env, {
    HOME: scratch, USERPROFILE: scratch, APPDATA: scratch, LOCALAPPDATA: scratch,
    XDG_CONFIG_HOME: scratch, XDG_CACHE_HOME: scratch, XDG_DATA_HOME: scratch,
    BIKINI_WATCHED: "1",
  });
  const result = spawnSync(electron, [driver, root, scratch, phase], {
    cwd: scratch, env, encoding: "utf8", timeout: 25_000, killSignal: "SIGKILL",
  });
  if (phase === "disconnected") {
    assert.equal(result.status, 1, `The disconnected tutor must fail the hint check\n${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /Tutor hint reply missing: Не вдалося зв’язатися з навчальником/);
    console.log("✓ disconnecting the tutor IPC makes the same hint check fail");
    return;
  }
  assert.equal(result.status, 0, `Electron lesson check (${phase}) failed\n${result.error ?? result.signal ?? ""}\n${result.stdout}\n${result.stderr}`);
  assert.ok(result.stdout.includes(`LESSON CHECK PASSED: ${phase}`), `Electron exited before finishing ${phase}`);
}

const scratch = mkdtempSync(join(tmpdir(), "bikini-lesson-"));
try {
  const normal = join(scratch, "normal");
  const notebook = fixture(normal);
  const readCard = () => JSON.parse(readFileSync(notebook, "utf8")).entries[0].card;
  launch(normal, "first");
  assert.deepEqual(readCard().picks, [2]);
  assert.equal(readCard().seenAt, null);
  console.log("✓ walkthrough, tutor hint and first answer through Electron; pick saved to disk");
  console.log("✓ synthetic PNG rendered through the attachment IPC; unrelated snapshot carried only lesson image metadata");

  launch(normal, "resume");
  const finished = readCard();
  assert.deepEqual(finished.picks, [2, 1, 2]);
  assert.equal(finished.right, false);
  assert.ok(finished.seenAt > 0);
  console.log("✓ relaunched with the same profile, resumed at question two and finished 2 of 3");

  const disconnected = join(scratch, "disconnected");
  fixture(disconnected);
  launch(disconnected, "disconnected");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

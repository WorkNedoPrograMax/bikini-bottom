// Electron entry for check-lesson-window.mjs. The app creates its own window
// and loads its real renderer and preload; only the model and proxy are faked.
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { Socket } = require("node:net");
const { join } = require("node:path");
const { setTimeout: pause } = require("node:timers/promises");
const { app, ipcMain, session } = require("electron");

const [root, scratch, phase] = process.argv.slice(2);
assert.ok(root && scratch && ["first", "resume", "disconnected"].includes(phase));
const project = join(scratch, "project");
const profile = join(scratch, "profile");
const { key, sentence, card } = JSON.parse(readFileSync(join(project, ".bikini", "notebook.json"), "utf8")).entries[0];
const main = join(root, require(join(root, "package.json")).main);
const fromMain = createRequire(main);
const { CHANNELS } = fromMain("../shared/ipc.js");

app.setName("Bikini Bottom Lesson Check");
app.setPath("userData", profile);
app.setPath("sessionData", profile);
app.commandLine.appendSwitch("disable-background-networking");

const blocked = [];
function rejectConnection() {
  blocked.push("Node outbound connection");
  throw new Error("Network disabled in lesson check");
}
globalThis.fetch = async () => rejectConnection();
Socket.prototype.connect = rejectConnection;
app.whenReady().then(() => {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, (_request, done) => {
    blocked.push("Browser outbound request");
    done({ cancel: true });
  });
});
fromMain("./cacheProxy.js").startCacheProxy = async () => "http://127.0.0.1:1";

const requests = [];
const hint = "Тестова підказка: згадай, що є над списком.";
const explanation = "Тестове пояснення: поле пошуку видно над списком.";
// Resolve the same SDK module that the real tutor imports. Never load its CLI.
const sdk = fromMain.resolve("@anthropic-ai/claude-agent-sdk");
require.cache[sdk] = {
  id: sdk, filename: sdk, loaded: true,
  exports: {
    async *query({ prompt, options }) {
      const request = JSON.parse(prompt);
      requests.push({ request, options });
      yield { type: "result", subtype: "success", result: request.message.startsWith("Дай підказку") ? hint : explanation };
    },
  },
};

async function until(label, read) {
  const timeout = performance.now() + 6_000;
  do {
    const result = await read();
    if (result) return result;
    await pause(35);
  } while (performance.now() < timeout);
  throw new Error(`Timed out waiting for ${label}`);
}

async function exercise(contents) {
  const evaluate = (fn, ...args) => contents.executeJavaScript(
    `(${fn.toString()})(...${JSON.stringify(args)})`,
  );
  const text = (selector) => evaluate((s) => document.querySelector(s)?.textContent?.trim() ?? "", selector);
  const click = (selector, label) => evaluate((s, name) => {
    const button = [...document.querySelectorAll(s)].find((node) => node.textContent.trim() === name);
    if (!button || button.disabled || !button.getClientRects().length) throw new Error(`Button unavailable: ${name}`);
    button.click();
  }, selector, label);
  const question = () => text("#showtell .st-qtext");
  const option = (index, picked) => click(".st-opt", card.questions[index].options[picked]);
  const answer = async (index, picked) => {
    await option(index, picked);
    const feedback = card.questions[index].explanation;
    await until(`answer ${index + 1} feedback`, async () => (await text(".st-quiz .st-verdict")).includes(feedback));
  };
  const ask = async (button, expected, failure) => {
    await click(".st-shortcuts button", button);
    const reply = await until("tutor reply or UI error", () => evaluate((expectedText) => {
      const latest = [...document.querySelectorAll(".st-chat-line.assistant")].at(-1)?.textContent;
      const status = document.querySelector(".st-chat-status")?.textContent;
      if (latest === expectedText) return { answer: latest };
      if (status && !document.querySelector(".st-shortcuts button")?.disabled) return { error: status };
      return null;
    }, expected));
    assert.equal(reply.answer, expected, `${failure}: ${reply.error ?? "unexpected reply"}`);
  };
  const checkContext = (currentQuestion, previousPicks) => {
    assert.equal(requests.length, 1);
    const { request, options } = requests[0];
    assert.equal(options.cwd, profile);
    assert.equal(options.persistSession, false);
    assert.deepEqual(options.tools, []);
    assert.equal(request.ticket, key);
    assert.equal(request.notebookLine, sentence);
    assert.deepEqual(request.lesson.questions, card.questions);
    assert.equal(request.lesson.goal, card.goal);
    assert.equal(request.lesson.work, card.work);
    assert.equal(request.currentQuestion, currentQuestion);
    assert.deepEqual(request.previousPicks, previousPicks);
  };

  assert.equal(await until("lesson card", () => text("#st-lesson-title")), card.title);
  if (phase === "first") {
    const picture = await until("decoded lesson attachment", () => evaluate(() => {
      const image = document.querySelector("#showtell .st-pic img");
      if (image?.complete && image.naturalWidth) {
        return { src: image.src, width: image.naturalWidth, height: image.naturalHeight };
      }
      return null;
    }));
    assert.deepEqual([picture.width, picture.height], [12, 8]);
    assert.match(picture.src, /^data:image\/jpeg;base64,/);
    assert.equal(await text("#showtell .st-pic figcaption"), card.pictures[0].caption);
    await evaluate(() => {
      window.town.onSnapshot((snapshot) => {
        if (snapshot.muted === false) window.lessonCheckSnapshot = snapshot;
      });
      window.town.send({ type: "toggleMute" });
    });
    const snapshot = await until("unrelated mute snapshot", () => evaluate(() => window.lessonCheckSnapshot));
    assert.equal(snapshot.showTell?.key, key);
    assert.deepEqual(snapshot.showTell.pictures, [{ caption: card.pictures[0].caption }]);
    assert.doesNotMatch(JSON.stringify(snapshot.showTell), /data:image\/[^;]+;base64,/);
    assert.ok(!JSON.stringify(snapshot).includes(picture.src), "The snapshot repeated the lesson attachment");
  }
  if (phase === "resume") {
    assert.equal(await question(), card.questions[1].question);
    await ask("Поясни відповідь", explanation, "Tutor explanation missing");
    checkContext(2, [2]);

    await answer(1, 1);
    await click(".st-step .st-done", "Наступне питання");
    assert.equal(await question(), card.questions[2].question);
    await answer(2, 2);
    await click(".st-step .st-done", "До підсумку");
    assert.equal(await text(".st-quiz .st-verdict"), "Правильних відповідей: 2 з 3.");
    await click(".st-step .st-done", "Повернутися в таун");
    await until("lesson dismissal", async () => !(await text("#st-lesson-title")));
    return;
  }

  const tour = await text(".st-tour");
  for (const item of [card.goal, card.work, card.where]) assert.ok(tour.includes(item));
  await click(".st-tour .st-done", "Почати контрольну");
  assert.equal(await question(), card.questions[0].question);
  if (phase === "disconnected") ipcMain.removeHandler(CHANNELS.lessonTutor);
  await ask("Дай підказку", hint, "Tutor hint reply missing");
  checkContext(1, []);
  await answer(0, 2);
  assert.match(await text(".st-quiz .st-verdict"), /Правильна відповідь: Поле пошуку/);
}

function fail(err) {
  console.error(err);
  app.exit(1);
}
process.on("unhandledRejection", fail);
app.once("browser-window-created", (_event, window) => {
  window.webContents.once("did-finish-load", () => {
    exercise(window.webContents).then(() => {
      assert.deepEqual(blocked, [], "The lesson check attempted a network connection");
      console.log(`LESSON CHECK PASSED: ${phase}`);
      app.quit();
    }).catch(fail);
  });
});
require(main);

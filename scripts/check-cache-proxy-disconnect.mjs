import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { createRequire } from "node:module";
import { setTimeout as wait } from "node:timers/promises";

const require = createRequire(import.meta.url);
const { startCacheProxy } = require("../dist/main/cacheProxy.js");
const upstream = http.createServer();
upstream.listen(0);
await once(upstream, "listening");
process.env.ANTHROPIC_BASE_URL = `http://localhost:${upstream.address().port}`;

// Capture the real local server solely to close it at the end of the check.
let proxy;
const createServer = http.createServer;
http.createServer = (...args) => (proxy = createServer(...args));
const base = await startCacheProxy().finally(() => { http.createServer = createServer; });
const body = JSON.stringify({ model: "stub", system: "Stable prompt", messages: [{ role: "user", content: "Question" }] });
const request = () => {
  const client = http.request(`${base}/v1/messages`, {
    method: "POST", headers: { "content-length": Buffer.byteLength(body) },
  });
  client.on("error", () => {}); // these cases intentionally destroy the client
  return client;
};
const within = (promise, message) => {
  const control = new AbortController();
  return Promise.race([promise, wait(2000, undefined, { signal: control.signal }).then(() => assert.fail(message))])
    .finally(() => control.abort());
};

try {
  for (const streaming of [false, true]) {
    const received = once(upstream, "request");
    const client = request();
    const clientResponse = once(client, "response");
    void clientResponse.catch(() => {});
    client.end(body);
    const [incoming, response] = await within(received, "stub upstream received the request");
    const cancelled = once(response, "close");
    if (streaming) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: first\n\n");
      const [chunked] = await within(clientResponse, "response headers reach the client");
      chunked.on("error", () => {});
      await within(once(chunked, "data"), "first response chunk is forwarded");
    }
    client.destroy();
    await within(cancelled, "disconnect closed the unfinished upstream response");
    assert.equal(response.writableFinished, false);
    assert.equal(incoming.socket.destroyed, true);
  }

  const received = once(upstream, "request");
  const client = request();
  const delivered = once(client, "response");
  client.end(body);
  const [incoming, response] = await within(received, "stub upstream received normal request");
  let forwardedBody = "";
  for await (const chunk of incoming) forwardedBody += chunk;
  assert.equal(JSON.parse(forwardedBody).system[0].cache_control.type, "ephemeral");
  response.end("completed response");
  const [res] = await delivered;
  let content = "";
  for await (const chunk of res) content += chunk;
  assert.equal(content, "completed response");
  assert.equal(response.writableFinished, true);
} finally {
  proxy.closeAllConnections();
  upstream.closeAllConnections();
  await Promise.all([proxy, upstream].map((server) => new Promise((resolve) => server.close(resolve))));
}

console.log("Local cache proxy disconnect before headers, during streaming, and normal completion passed.");

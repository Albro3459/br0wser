import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { makeHome, packageRoot } from "./helpers.js";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

// A stand-in for Chrome's debugging port that records what reaches it
const startFakeChrome = async () => {
  const received = [];
  const httpRequests = [];
  const server = http.createServer((request, response) => {
    httpRequests.push(`${request.method} ${request.url}`);
    const port = server.address().port;
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/json/version") {
      response.end(JSON.stringify({ Browser: "Fake/1", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fake` }));
    } else if (request.url === "/json/list") {
      response.end(JSON.stringify([{ id: "PAGE1", type: "page", url: "about:blank", webSocketDebuggerUrl: `ws://localhost:${port}/devtools/page/PAGE1` }]));
    } else {
      response.statusCode = 404;
      response.end("{}");
    }
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket, request) => {
    socket.on("message", (data, isBinary) => {
      if (isBinary) {
        received.push({ binary: Buffer.from(data) });
        socket.send(data, { binary: true });
        return;
      }
      const text = data.toString();
      let message;
      try {
        message = JSON.parse(text);
      } catch {
        received.push({ raw: text });
        return;
      }
      received.push({ path: request.url, ...message });
      if (message.method === "Target.setDiscoverTargets") {
        socket.send(JSON.stringify({ method: "Target.targetCreated", params: { targetInfo: { targetId: "PAGE1", type: "page" } } }));
        socket.send(JSON.stringify({ method: "Target.targetCreated", params: { targetInfo: { targetId: "WORKER1", type: "service_worker" } } }));
      }
      const result = message.method === "Target.attachToTarget" ? { sessionId: `S-${message.params.targetId}` }
        : message.method === "Target.createTarget" ? { targetId: "NEW1" }
          : { echo: message.params };
      socket.send(JSON.stringify({ id: message.id, result, ...(message.sessionId && { sessionId: message.sessionId }) }));
    });
  });
  const port = await listen(server);
  return {
    port,
    received,
    httpRequests,
    close: async () => {
      for (const client of sockets.clients) client.terminate();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
};

const relayScript = path.join(packageRoot, "scripts", "relay.js");

// Runs relay.js the way br0wser does, reading the session from a throwaway HOME
const startRelay = async (t, { attach = true } = {}) => {
  const chrome = await startFakeChrome();
  const { home, env } = makeHome(t);
  const probe = net.createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  const sessionFile = path.join(home, ".br0wser", "sessions", "test.json");
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  const save = (changes) => fs.writeFileSync(sessionFile, JSON.stringify({ name: "test", relayPort: port, attach: null, runtime: null, ...changes }));
  const upstream = (chromePort) => (attach ? { attach: { port: chromePort } } : { runtime: { chromePort } });
  save(upstream(chrome.port));

  const child = spawn(process.execPath, [relayScript, "test", String(port)], { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"] });
  let logs = "";
  child.stderr.on("data", (chunk) => { logs += chunk; });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  t.after(async () => {
    child.kill("SIGTERM");
    await exited;
    await chrome.close();
  });
  await waitFor(() => logs.includes("listening"));
  return { chrome, port, logs: () => logs, exited, save, setUpstream: (chromePort) => save(chromePort ? upstream(chromePort) : {}) };
};

const request = (port, pathname, { host = `127.0.0.1:${port}`, method = "GET", headers = {} } = {}) => new Promise((resolve, reject) => {
  const outgoing = http.request({ host: "127.0.0.1", port, path: pathname, method, headers: { host, ...headers } }, (response) => {
    let body = "";
    response.on("data", (chunk) => { body += chunk; });
    response.on("end", () => resolve({ status: response.statusCode, body }));
  });
  outgoing.on("error", reject);
  outgoing.end();
});

const connect = (url, options) => new Promise((resolve, reject) => {
  const socket = new WebSocket(url, options);
  socket.once("open", () => resolve(socket));
  socket.once("error", reject);
  socket.once("unexpected-response", (_request, response) => reject(new Error(`status ${response.statusCode}`)));
});

const call = (socket, message) => new Promise((resolve) => {
  const onMessage = (data) => {
    const reply = JSON.parse(data.toString());
    if (reply.id !== message.id) return;
    socket.off("message", onMessage);
    resolve(reply);
  };
  socket.on("message", onMessage);
  socket.send(JSON.stringify(message));
});

const waitFor = async (check) => {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("Timed out waiting for the relay");
};

test("the relay forwards CDP traffic and keeps new pages in background windows", async (t) => {
  const { chrome, port, logs } = await startRelay(t);
  const version = JSON.parse((await request(port, "/json/version")).body);
  assert.equal(version.webSocketDebuggerUrl, `ws://127.0.0.1:${port}/devtools/browser/fake`);
  const list = JSON.parse((await request(port, "/json/list")).body);
  assert.equal(list[0].webSocketDebuggerUrl, `ws://127.0.0.1:${port}/devtools/page/PAGE1`);

  const socket = await connect(version.webSocketDebuggerUrl);
  t.after(() => socket.terminate());
  const evaluated = await call(socket, { id: 1, method: "Runtime.evaluate", params: { expression: "1+1" }, sessionId: "S9" });
  assert.deepEqual(evaluated, { id: 1, result: { echo: { expression: "1+1" } }, sessionId: "S9" });
  // A string that mentions a method isn't a call to it
  const mention = '"method":"Browser.close"';
  assert.deepEqual((await call(socket, { id: 2, method: "Runtime.evaluate", params: { expression: mention } })).result, { echo: { expression: mention } });

  await call(socket, { id: 3, method: "Target.createTarget", params: { url: "https://example.com/secret", newWindow: false } });
  await call(socket, { id: 4, method: "Target.createTarget", params: { url: "about:blank", hidden: true } });
  const created = chrome.received.filter((message) => message.method === "Target.createTarget").map((message) => message.params);
  assert.deepEqual(created, [
    { url: "https://example.com/secret", newWindow: true, background: true },
    { url: "about:blank", hidden: true, background: true },
  ]);

  for (const [id, method] of [[5, "Page.bringToFront"], [6, "Target.activateTarget"], [7, "Browser.close"]]) {
    assert.deepEqual(await call(socket, { id, method, params: {}, sessionId: "S9" }), { id, result: {}, sessionId: "S9" });
  }
  // Chrome decodes escapes in method names too
  socket.send('{"id":8,"method":"Page.\\u0062ringToFront"}');
  assert.deepEqual(JSON.parse((await new Promise((resolve) => socket.once("message", resolve))).toString()), { id: 8, result: {} });
  const nested = await call(socket, { id: 10, method: "Target.sendMessageToTarget", params: { sessionId: "S9", message: '{"id":1,"method":"Page.bringToFront"}' } });
  assert.match(nested.error.message, /flattened sessions/);
  assert.deepEqual(chrome.received.filter((message) => ["Page.bringToFront", "Target.activateTarget", "Browser.close", "Target.sendMessageToTarget"].includes(message.method)), []);

  const binary = Buffer.from([0, 1, 2, 255]);
  socket.send(binary);
  await waitFor(() => chrome.received.find((message) => message.binary?.equals(binary)));

  // Malformed frames reach Chrome untouched and the connection stays up
  socket.send('{"method":"Browser.close", broken');
  await waitFor(() => chrome.received.find((message) => message.raw === '{"method":"Browser.close", broken'));
  assert.equal((await call(socket, { id: 9, method: "Browser.getVersion" })).id, 9);

  assert.match(logs(), /blocked Browser.close/);
  assert.doesNotMatch(logs(), /example\.com/, "Logs must not include URLs");
});

test("the relay answers /json/activate itself and opens /json/new pages in the background", async (t) => {
  const { chrome, port } = await startRelay(t);
  for (const pathname of ["/json/activate/PAGE1", "/json/activate/PAGE1/", "/json/activate"]) {
    assert.equal((await request(port, pathname)).status, 200, pathname);
  }

  assert.equal((await request(port, "/json/new?https://example.com/a?b=c", { method: "PUT" })).status, 200);
  assert.equal((await request(port, "/json/new/?about:blank", { method: "PUT" })).status, 200);
  // Chrome takes only PUT, so a link on a web page can't open tabs
  assert.equal((await request(port, "/json/new?about:blank")).status, 405);
  const created = await waitFor(() => {
    const calls = chrome.received.filter((message) => message.method === "Target.createTarget");
    return calls.length === 2 && calls.map((message) => message.params);
  });
  assert.deepEqual(created, [
    { url: "https://example.com/a?b=c", newWindow: true, background: true },
    { url: "about:blank", newWindow: true, background: true },
  ]);
  assert.deepEqual(chrome.httpRequests.filter((line) => /\/json\/(new|activate)/.test(line)), []);
});

test("the relay refuses other hosts and anything a web page sends", async (t) => {
  const { chrome, port } = await startRelay(t);
  for (const host of ["evil.example", `evil.example:${port}`, `127.0.0.1:${port + 1}`]) {
    assert.equal((await request(port, "/json/version", { host })).status, 403, host);
  }
  for (const headers of [{ origin: "https://evil.example" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }]) {
    assert.equal((await request(port, "/json/new?about:blank", { method: "PUT", headers })).status, 403, JSON.stringify(headers));
  }
  await assert.rejects(connect(`ws://127.0.0.1:${port}/devtools/browser/fake`, { headers: { Host: "evil.example" } }), /403/);
  await assert.rejects(connect(`ws://127.0.0.1:${port}/devtools/browser/fake`, { origin: "https://evil.example" }), /403/);
  await assert.rejects(connect(`ws://127.0.0.1:${port}/devtools/browser/fake`, { origin: `http://127.0.0.1:${port}` }), /403/);
  assert.deepEqual(chrome.received, []);
  assert.deepEqual(chrome.httpRequests, []);
  assert.equal((await request(port, "/json/version", { host: `localhost:${port}` })).status, 200);
  assert.equal((await request(port, "/json/version", { headers: { "sec-fetch-site": "none" } })).status, 200);
});

test("the relay survives a browser that's down", async (t) => {
  const { port, setUpstream } = await startRelay(t);
  setUpstream(undefined);
  assert.equal((await request(port, "/json/version")).status, 502);
  await assert.rejects(connect(`ws://127.0.0.1:${port}/devtools/browser/fake`), /502/);

  const closed = net.createServer();
  setUpstream(await listen(closed));
  await new Promise((resolve) => closed.close(resolve));
  assert.equal((await request(port, "/json/version")).status, 502);
  const socket = await connect(`ws://127.0.0.1:${port}/devtools/browser/fake`).catch(() => null);
  if (socket) await new Promise((resolve) => socket.once("close", resolve));
  assert.equal((await request(port, "/br0wser/relay")).status, 200);
});

test("the relay exits once its session moves to another port", async (t) => {
  const { port, save, exited } = await startRelay(t);
  save({ relayPort: port + 1 });
  await request(port, "/json/version").catch(() => {});
  assert.equal(await exited, 0);
});

test("the relay turns on focus emulation for every page, except in a browser it attached to", async (t) => {
  const { chrome } = await startRelay(t, { attach: false });
  const emulated = await waitFor(() => chrome.received.find((message) => message.method === "Emulation.setFocusEmulationEnabled"));
  assert.deepEqual(emulated.params, { enabled: true });
  assert.equal(emulated.sessionId, "S-PAGE1");
  const attached = chrome.received.filter((message) => message.method === "Target.attachToTarget");
  assert.deepEqual(attached.map((message) => message.params), [{ targetId: "PAGE1", flatten: true }]);

  const { chrome: debuggerChrome, port } = await startRelay(t);
  assert.equal((await request(port, "/json/version")).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(debuggerChrome.received, []);
});

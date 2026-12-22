#!/usr/bin/env node
// Keeps clients from bringing a session's Chrome forward. Logs leave out URLs, since pairing links are credentials
import http from "node:http";
import { pathToFileURL } from "node:url";
import WebSocket, { WebSocketServer } from "ws";
import { connectBrowser, delay, getJson, withBrowser } from "./cdp.js";
import { readSession } from "./sessions.js";

const SWALLOWED = new Set(["Target.activateTarget", "Page.bringToFront", "Browser.close"]);
export const HEALTH_PATH = "/br0wser/relay";

const backgroundTarget = (params = {}) => ({
  ...params,
  background: true,
  // Hidden targets, like the one agent-browser's state save makes, can't have a window
  ...(!params.hidden && { newWindow: true }),
});

// Returns a reply for the client, a replacement message for Chrome, or nothing to forward it as is
const rewriteClientMessage = (text) => {
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return {};
  }
  if (SWALLOWED.has(message?.method)) {
    return { method: message.method, reply: JSON.stringify({ id: message.id, result: {}, ...(message.sessionId && { sessionId: message.sessionId }) }) };
  }
  if (message?.method === "Target.createTarget") {
    return { method: message.method, forward: JSON.stringify({ ...message, params: backgroundTarget(message.params) }) };
  }
  // Commands sent inside these would skip the checks above, so clients need flattened sessions
  if (message?.method === "Target.sendMessageToTarget") {
    const error = { code: -32601, message: "br0wser's relay needs flattened sessions: Target.attachToTarget with flatten: true" };
    return { method: message.method, reply: JSON.stringify({ id: message.id, error, ...(message.sessionId && { sessionId: message.sessionId }) }) };
  }
  return {};
};

// Pages a site opens share its window and report hidden. Focus emulation keeps them visible while this connection lasts
const keepPagesFocused = ({ upstreamPort, log }) => {
  let stopped = false;
  let current;
  const run = async () => {
    while (!stopped) {
      const port = upstreamPort();
      try {
        if (!port) throw new Error("no browser port");
        const browser = await connectBrowser(port);
        current = browser;
        const emulated = new Set();
        const emulate = async (targetId) => {
          if (emulated.has(targetId)) return;
          emulated.add(targetId);
          try {
            const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
            await browser.send("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId);
          } catch {
            // The page closed before it could be attached
          }
        };
        browser.onEvent((event) => {
          if (event.method === "Target.targetCreated" && event.params.targetInfo.type === "page") emulate(event.params.targetInfo.targetId);
          if (event.method === "Target.targetDestroyed") emulated.delete(event.params.targetId);
        });
        // Also reports every page that's already open
        await browser.send("Target.setDiscoverTargets", { discover: true });
        log("focus emulation connected");
        await browser.closed;
        log("focus emulation disconnected");
      } catch {
        // Chrome is down or restarting. Try again
      }
      current = undefined;
      if (!stopped) await delay(1000);
    }
  };
  run();
  return { stop: () => { stopped = true; current?.close(); } };
};

// Chrome refuses other hosts and WebSocket origins. Browsers also mark their own requests, which no CDP client sends
const isAllowed = (headers, port) => (headers.host === `127.0.0.1:${port}` || headers.host === `localhost:${port}`)
  && headers.origin === undefined
  && (headers["sec-fetch-site"] ?? "none") === "none";

// Chrome reads /json/<command>/<id>, so /json/new/ still means new
const jsonCommand = (pathname) => (pathname.startsWith("/json/") ? pathname.slice("/json/".length).split("/")[0] : null);

const reply = (response, status, body) => {
  response.writeHead(status, { "Content-Type": "text/plain" });
  response.end(body);
};

const rejectUpgrade = (socket, status) => {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
};

// Chrome builds WebSocket URLs from its own port, so point them at the relay
const rewritePorts = (body, upstream, port) => body
  .replaceAll(`127.0.0.1:${upstream}`, `127.0.0.1:${port}`)
  .replaceAll(`localhost:${upstream}`, `127.0.0.1:${port}`);

const forwardHttp = (request, response, upstream, port) => {
  const proxied = http.request({
    host: "127.0.0.1",
    port: upstream,
    path: request.url,
    method: request.method,
    headers: { host: `127.0.0.1:${upstream}` },
    timeout: 10000,
  }, (upstreamResponse) => {
    let body = "";
    upstreamResponse.setEncoding("utf8");
    upstreamResponse.on("data", (chunk) => { body += chunk; });
    upstreamResponse.on("end", () => {
      const contentType = upstreamResponse.headers["content-type"] || "application/json; charset=UTF-8";
      response.writeHead(upstreamResponse.statusCode, { "Content-Type": contentType });
      response.end(rewritePorts(body, upstream, port));
    });
  });
  proxied.on("timeout", () => proxied.destroy(new Error("timed out")));
  proxied.on("error", () => {
    if (!response.headersSent) response.writeHead(502, { "Content-Type": "text/plain" });
    response.end("The browser isn't reachable");
  });
  request.pipe(proxied);
};

const createPageOverHttp = async (request, response, upstream, port) => {
  const query = request.url.slice(request.url.indexOf("?") + 1);
  const url = request.url.includes("?") && query ? decodeURIComponent(query) : "about:blank";
  const { targetId } = await withBrowser(upstream, (browser) => browser.send("Target.createTarget", backgroundTarget({ url })));
  const target = (await getJson(upstream, "/json/list")).find((candidate) => candidate.id === targetId);
  response.writeHead(200, { "Content-Type": "application/json; charset=UTF-8" });
  response.end(rewritePorts(JSON.stringify(target ?? { id: targetId, type: "page", url }, null, 2), upstream, port));
};

const main = async () => {
  const [name, portArgument] = process.argv.slice(2);
  const port = Number(portArgument);
  const log = (message) => console.error(`${new Date().toISOString()} ${message}`);
  const upstreamPort = () => {
    const session = readSession(name);
    // A respawn on another port replaces this relay
    if (session?.relayPort !== port) {
      log("session removed or moved to another port, exiting");
      process.exit(0);
    }
    return session.attach?.port ?? session.runtime?.chromePort;
  };
  // One bad connection shouldn't take down every client of the session
  process.on("uncaughtException", (error) => log(`error: ${error.message}`));
  process.on("unhandledRejection", (error) => log(`error: ${error?.message ?? error}`));

  const server = http.createServer((request, response) => {
    if (!isAllowed(request.headers, port)) {
      reply(response, 403, "Only local CDP clients can use this port");
      return;
    }
    const pathname = request.url.split(/[?#]/)[0];
    if (pathname === HEALTH_PATH) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ name, pid: process.pid }));
      return;
    }
    const command = jsonCommand(pathname);
    if (command === "activate") {
      log("blocked /json/activate");
      reply(response, 200, "Target activated");
      return;
    }
    // Chrome takes only PUT here, so a web page can't open tabs with a plain link
    if (command === "new" && request.method !== "PUT") {
      reply(response, 405, `Using unsafe HTTP verb ${request.method} to invoke /json/new. This action supports only PUT verb.`);
      return;
    }
    const upstream = upstreamPort();
    if (!upstream) {
      reply(response, 502, "The session's browser isn't running");
      return;
    }
    if (command === "new") {
      log("/json/new opened in a background window");
      createPageOverHttp(request, response, upstream, port).catch(() => {
        if (!response.headersSent) response.writeHead(502, { "Content-Type": "text/plain" });
        response.end("Couldn't open a page");
      });
      return;
    }
    forwardHttp(request, response, upstream, port);
  });

  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 0 });
  server.on("upgrade", (request, socket, head) => {
    socket.on("error", () => {});
    if (!isAllowed(request.headers, port)) {
      rejectUpgrade(socket, "403 Forbidden");
      return;
    }
    const upstream = upstreamPort();
    if (!upstream) {
      rejectUpgrade(socket, "502 Bad Gateway");
      return;
    }
    const chrome = new WebSocket(`ws://127.0.0.1:${upstream}${request.url}`, { perMessageDeflate: false, maxPayload: 0 });
    chrome.on("error", () => {});
    sockets.handleUpgrade(request, socket, head, (client) => {
      const queued = [];
      const toChrome = (data, isBinary) => {
        if (chrome.readyState === WebSocket.OPEN) chrome.send(data, { binary: isBinary });
        else if (chrome.readyState === WebSocket.CONNECTING) queued.push([data, isBinary]);
      };
      chrome.on("open", () => {
        for (const [data, isBinary] of queued.splice(0)) chrome.send(data, { binary: isBinary });
      });
      client.on("message", (data, isBinary) => {
        if (isBinary) {
          toChrome(data, isBinary);
          return;
        }
        const { method, reply: answer, forward } = rewriteClientMessage(data.toString());
        if (answer) {
          log(`blocked ${method}`);
          client.send(answer);
          return;
        }
        if (forward) log(`${method} opened in a background window`);
        toChrome(forward ?? data, false);
      });
      chrome.on("message", (data, isBinary) => {
        if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
      });
      const closeBoth = () => {
        if (client.readyState !== WebSocket.CLOSED) client.terminate();
        if (chrome.readyState !== WebSocket.CLOSED) chrome.terminate();
      };
      client.on("close", closeBoth);
      chrome.on("close", closeBoth);
      client.on("error", closeBoth);
      chrome.on("error", closeBoth);
      if (chrome.readyState === WebSocket.CLOSED) closeBoth();
    });
  });

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
  } catch (error) {
    log(`can't listen on ${port}: ${error.code ?? error.message}`);
    process.exit(error.code === "EADDRINUSE" ? 3 : 1);
  }
  log(`listening on ${port}`);
  // A browser br0wser attached to belongs to someone else, like a debugger
  const keeper = readSession(name)?.attach ? null : keepPagesFocused({ upstreamPort, log });
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
      keeper?.stop();
      for (const client of sockets.clients) client.terminate();
      server.closeAllConnections();
      server.close(() => process.exit(0));
    });
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

import http from "node:http";
import net from "node:net";
import WebSocket from "ws";

export const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export const getJson = (port, pathname, { timeout = 2000 } = {}) => new Promise((resolve, reject) => {
  const request = http.request({ host: "127.0.0.1", port, path: pathname, timeout }, (response) => {
    let body = "";
    response.setEncoding("utf8");
    response.on("data", (chunk) => { body += chunk; });
    response.on("end", () => {
      if (response.statusCode !== 200) {
        reject(new Error(`${pathname} on port ${port} returned ${response.statusCode}`));
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error(`${pathname} on port ${port} returned invalid JSON`));
      }
    });
  });
  request.on("timeout", () => request.destroy(new Error(`Timed out reading ${pathname} on port ${port}`)));
  request.on("error", reject);
  request.end();
});

export const isPortInUse = (port) => new Promise((resolve) => {
  const socket = net.createConnection({ host: "127.0.0.1", port });
  socket.setTimeout(1000);
  socket.once("connect", () => {
    socket.destroy();
    resolve(true);
  });
  socket.once("timeout", () => {
    socket.destroy();
    resolve(true);
  });
  socket.once("error", (error) => resolve(error.code !== "ECONNREFUSED"));
});

export const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

// Uses flattened sessions, so send() takes an optional session id
const connectCdp = async (url, { timeout = 10000 } = {}) => {
  const socket = new WebSocket(url, { perMessageDeflate: false, maxPayload: 0, handshakeTimeout: timeout });
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });

  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  let resolveClosed;
  const closed = new Promise((resolve) => { resolveClosed = resolve; });

  socket.on("message", (data) => {
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (message.id === undefined) {
      for (const listener of listeners) listener(message);
      return;
    }
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error(`${request.method}: ${message.error.message}`));
    else request.resolve(message.result);
  });
  socket.on("error", () => {});
  socket.on("close", () => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error(`${request.method}: the CDP connection closed`));
    }
    pending.clear();
    resolveClosed();
  });

  return {
    closed,
    send: (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      if (socket.readyState !== WebSocket.OPEN) {
        reject(new Error(`${method}: the CDP connection is closed`));
        return;
      }
      const id = nextId;
      nextId += 1;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method}: timed out after ${timeout}ms`));
      }, timeout);
      pending.set(id, { method, resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }));
    }),
    onEvent: (listener) => listeners.add(listener),
    close: () => {
      socket.close();
      return closed;
    },
  };
};

export const connectBrowser = async (port) => {
  const { webSocketDebuggerUrl } = await getJson(port, "/json/version");
  return connectCdp(webSocketDebuggerUrl);
};

export const withBrowser = async (port, action) => {
  const browser = await connectBrowser(port);
  try {
    return await action(browser);
  } finally {
    await browser.close();
  }
};

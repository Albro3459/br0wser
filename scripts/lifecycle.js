import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { closeDaemon } from "./agent-browser.js";
import { delay, freePort, getJson, isPortInUse } from "./cdp.js";
import { inspectProfile, launchBackgroundChrome, quitChrome } from "./chrome.js";
import { HEALTH_PATH } from "./relay.js";
import { isAlive, readSession, relayLogPath, withSessionLock, writeSession } from "./sessions.js";

const RELAY_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "relay.js");
const MAX_RELAY_LOG_BYTES = 1024 * 1024;

export const relayHealth = async (port) => {
  try {
    return await getJson(port, HEALTH_PATH, { timeout: 1000 });
  } catch {
    return null;
  }
};

export const browserPort = (session) => session.attach?.port ?? session.runtime?.chromePort;

const moveRelayPort = async (session) => {
  session.relayPort = await freePort();
  writeSession(session);
};

// Detached, so the relay outlives the command that started it
const startRelay = async (session) => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const health = await relayHealth(session.relayPort);
    if (health?.name === session.name) return health.pid;
    if (health || await isPortInUse(session.relayPort)) {
      await moveRelayPort(session);
      continue;
    }

    const logFile = relayLogPath(session.name);
    if ((fs.statSync(logFile, { throwIfNoEntry: false })?.size ?? 0) > MAX_RELAY_LOG_BYTES) fs.truncateSync(logFile, 0);
    const log = fs.openSync(logFile, "a", 0o600);
    const child = spawn(process.execPath, [RELAY_SCRIPT, session.name, String(session.relayPort)], {
      detached: true,
      stdio: ["ignore", log, log],
    });
    fs.closeSync(log);
    let exitCode = null;
    child.once("exit", (code) => { exitCode = code ?? 1; });
    child.unref();

    const deadline = Date.now() + 10000;
    while (exitCode === null && Date.now() < deadline) {
      const started = await relayHealth(session.relayPort);
      if (started?.name === session.name) return started.pid;
      await delay(50);
    }
    // 3 means another process took the port first
    if (exitCode === 3) {
      await moveRelayPort(session);
      continue;
    }
    throw new Error(`The relay for "${session.name}" didn't start. See ${logFile}`);
  }
  throw new Error(`Couldn't find a free port for the relay of "${session.name}"`);
};

// Starts whatever part of a registered session isn't running: Chrome, then its relay
export const ensureRunning = (name) => withSessionLock(name, async () => {
  const session = readSession(name);
  if (!session) throw new Error(`No session named "${name}". Start it with: br0wser start ${name}`);
  let status = "running";
  if (session.attach) {
    try {
      await getJson(session.attach.port, "/json/version");
    } catch {
      throw new Error(`No browser answers on port ${session.attach.port}. Start the browser that "${name}" attaches to, then retry.`);
    }
    session.runtime = {};
  } else {
    const chrome = await launchBackgroundChrome({ browser: session.browser, userDataDir: session.userDataDir });
    if (!chrome.adopted) status = "started";
    else if (session.runtime?.chromePid !== chrome.pid) status = "adopted";
    session.runtime = { chromePid: chrome.pid, chromePort: chrome.port };
  }
  // The relay reads Chrome's port from the registry, so write it first
  writeSession(session);
  session.runtime.relayPid = await startRelay(session);
  writeSession(session);
  return { session, status };
});

export const stopSession = (name) => withSessionLock(name, async () => {
  const session = readSession(name);
  if (!session) throw new Error(`No session named "${name}"`);
  await closeDaemon(session);

  let chrome = session.attach ? "left running" : "not running";
  if (!session.attach) {
    const profile = await inspectProfile(session.userDataDir);
    if (profile.state === "running") {
      await quitChrome(profile);
      chrome = "quit";
    } else if (profile.state === "busy") {
      chrome = `left running: pid ${profile.pid} owns the profile without a debugging port`;
    }
  }

  const relay = await relayHealth(session.relayPort);
  if (relay?.name === name && isAlive(relay.pid)) {
    process.kill(relay.pid, "SIGTERM");
    const deadline = Date.now() + 5000;
    while (isAlive(relay.pid) && Date.now() < deadline) await delay(50);
  }
  session.runtime = null;
  writeSession(session);
  return { session, chrome };
});

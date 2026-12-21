import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { delay } from "./cdp.js";

const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
// Names that read as br0wser commands
const RESERVED_NAMES = new Set(["start", "stop", "list", "focus", "install", "help", "version", "relay"]);
const MAX_SOCKET_PATH = 103;
const LOCK_MAX_AGE_MS = 3 * 60 * 1000;

export const br0wserHome = () => path.join(os.homedir(), ".br0wser");
const sessionsDirectory = () => path.join(br0wserHome(), "sessions");
export const profilesDirectory = () => path.join(br0wserHome(), "profiles");
const sessionPath = (name) => path.join(sessionsDirectory(), `${name}.json`);
export const relayLogPath = (name) => path.join(sessionsDirectory(), `${name}.relay.log`);

// Mirrors agent-browser's socket folder, which has to fit a Unix socket path
export const agentBrowserSocketDirectory = () => {
  const base = process.env.AGENT_BROWSER_SOCKET_DIR
    || (process.env.XDG_RUNTIME_DIR && path.join(process.env.XDG_RUNTIME_DIR, "agent-browser"))
    || path.join(os.homedir(), ".agent-browser");
  return path.join(base, "namespaces", "br0wser", "run");
};

export const validateName = (name) => {
  if (!name || !NAME_PATTERN.test(name)) {
    throw new Error(`Invalid session name "${name ?? ""}". Use up to 32 lowercase letters, digits, hyphens or underscores, starting with a letter or digit.`);
  }
  if (RESERVED_NAMES.has(name)) throw new Error(`"${name}" is a br0wser command, so it can't name a session.`);
  const socketPath = path.join(agentBrowserSocketDirectory(), `${name}.sock`);
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH) {
    throw new Error(`Session name "${name}" is too long for agent-browser's socket path ${socketPath} (max ${MAX_SOCKET_PATH} bytes). Use a shorter name.`);
  }
  return name;
};

export const readSession = (name) => {
  try {
    return JSON.parse(fs.readFileSync(sessionPath(name), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`Cannot read session ${sessionPath(name)}: ${error.message}`);
  }
};

export const requireSession = (name) => {
  validateName(name);
  const session = readSession(name);
  if (!session) throw new Error(`No session named "${name}". Start it with: br0wser start ${name}`);
  return session;
};

// Write through a temp file so readers never see half a file
export const writeSession = (session) => {
  fs.mkdirSync(sessionsDirectory(), { recursive: true, mode: 0o700 });
  const target = sessionPath(session.name);
  const temp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(session, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, target);
};

export const listSessions = () => {
  let entries;
  try {
    entries = fs.readdirSync(sessionsDirectory());
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.endsWith(".json"))
    .map((entry) => readSession(entry.slice(0, -".json".length)))
    .filter(Boolean)
    .sort((left, right) => left.name.localeCompare(right.name));
};

export const isAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

const readLockOwner = (lockPath) => {
  try {
    const stat = fs.statSync(lockPath);
    return { pid: Number(fs.readFileSync(lockPath, "utf8")), ino: stat.ino, mtimeMs: stat.mtimeMs };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};

// One br0wser process at a time changes a session. A lock left by a dead process is stale
export const withSessionLock = async (name, action, { timeout = 90000 } = {}) => {
  fs.mkdirSync(sessionsDirectory(), { recursive: true, mode: 0o700 });
  const lockPath = path.join(sessionsDirectory(), `${name}.lock`);
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      fs.writeFileSync(lockPath, String(process.pid), { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const owner = readLockOwner(lockPath);
    if (!owner) continue;
    // An empty lock is one being written right now. No command holds a lock for minutes, so an old one's pid was reused
    const age = Date.now() - owner.mtimeMs;
    const stale = age > LOCK_MAX_AGE_MS || (owner.pid ? !isAlive(owner.pid) : age > 5000);
    if (stale) {
      if (readLockOwner(lockPath)?.ino === owner.ino) fs.rmSync(lockPath, { force: true });
      continue;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for session "${name}", which br0wser pid ${owner.pid} is using. Lock: ${lockPath}`);
    }
    await delay(100);
  }

  try {
    return await action();
  } finally {
    if (readLockOwner(lockPath)?.pid === process.pid) fs.rmSync(lockPath, { force: true });
  }
};

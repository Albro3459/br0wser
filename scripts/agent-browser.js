import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { agentBrowserSocketDirectory } from "./sessions.js";

const require = createRequire(import.meta.url);
const agentBrowserRoot = () => path.dirname(require.resolve("agent-browser/package.json"));
export const agentBrowserVersion = () => JSON.parse(fs.readFileSync(path.join(agentBrowserRoot(), "package.json"), "utf8")).version;

// agent-browser's global flags that take a value, from its flags.rs
const VALUE_FLAGS = new Set([
  "--session", "--restore-save", "--restore-check-url", "--restore-check-text", "--restore-check-fn", "--namespace",
  "--headers", "--executable-path", "--cdp", "--cdp-headers", "--capabilities", "--extension", "--init-script",
  "--enable", "--profile", "--state", "--proxy", "--proxy-bypass", "--args", "--user-agent", "-p", "--provider",
  "--device", "--session-name", "--color-scheme", "--download-path", "--max-output", "--max-sessions",
  "--allowed-domains", "--capture", "--action-policy", "--confirm-actions", "--engine", "--input-mode",
  "--screenshot-dir", "--screenshot-quality", "--screenshot-format", "--idle-timeout", "--ca-cert", "--model", "--config",
]);

// Each of these would move the session off its browser, or onto a browser that takes focus
const DENIED_FLAGS = new Map([
  ["--session", "br0wser picks the session from its name"],
  ["--namespace", "br0wser keeps its sessions in their own namespace"],
  ["--cdp", "br0wser connects the session to its browser"],
  ["--auto-connect", "it attaches to some other running Chrome"],
  ["-p", "it switches to a cloud browser provider"],
  ["--provider", "it switches to a cloud browser provider"],
  ["--engine", "it launches a different browser"],
  ["--headed", "the session's browser is already headed"],
  ["--profile", "the session's browser already has its profile"],
  ["--restore", "the session's profile already keeps cookies and storage"],
  ["--session-name", "the session's profile already keeps cookies and storage"],
]);

const DENIED_ENV = [
  "AGENT_BROWSER_SESSION", "AGENT_BROWSER_NAMESPACE", "AGENT_BROWSER_CDP",
  "AGENT_BROWSER_CDP_HEADERS", "AGENT_BROWSER_CAPABILITIES", "AGENT_BROWSER_AUTO_CONNECT", "AGENT_BROWSER_PROVIDER",
  "AGENT_BROWSER_ENGINE", "AGENT_BROWSER_HEADED", "AGENT_BROWSER_PROFILE", "AGENT_BROWSER_IOS_DEVICE",
  "AGENT_BROWSER_RESTORE", "AGENT_BROWSER_SESSION_NAME",
];

const flagName = (arg) => (arg.startsWith("--") && arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg);

// Words of a batch item, so commands inside a batch get the same checks
const splitWords = (text) => text.match(/"[^"]*"|'[^']*'|\S+/g)?.map((word) => word.replace(/^["']|["']$/g, "")) ?? [];

const deniedReason = (args) => {
  const positional = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--") break;
    const flag = flagName(arg);
    if (DENIED_FLAGS.has(flag)) return `${flag} isn't allowed: ${DENIED_FLAGS.get(flag)}`;
    if (arg.startsWith("-")) {
      // Switches also take an optional true or false, like --json false
      if (VALUE_FLAGS.has(arg) || ["true", "false"].includes(args[index + 1])) index += 1;
      continue;
    }
    positional.push(arg);
  }
  const [command, subcommand] = positional;
  if (["connect", "inspect", "install", "upgrade"].includes(command)) return `${command} isn't allowed: it would leave the session's browser`;
  if (command === "window" && subcommand === "new") return "window new isn't allowed: it opens an empty window with no logins. Use tab new";
  if (["close", "quit", "exit"].includes(command) && args.slice(0, args.includes("--") ? args.indexOf("--") : args.length).includes("--all")) {
    return `${command} --all isn't allowed: it closes other agents' sessions`;
  }
  if (command === "batch") {
    // batch runs the arguments after -- as more items
    const items = [...positional.slice(1), ...(args.includes("--") ? args.slice(args.indexOf("--") + 1) : [])];
    if (items.length === 0) return "batch without arguments isn't allowed: it reads commands from stdin, which br0wser can't check. Pass each command as an argument";
    for (const item of items) {
      const reason = deniedReason(splitWords(item));
      if (reason) return `batch item "${item}": ${reason}`;
    }
  }
  return null;
};

export const checkArgs = (args) => {
  const reason = deniedReason(args);
  if (reason) throw new Error(reason);
};

const nativeBinary = async () => {
  const root = agentBrowserRoot();
  const { findNativeBinary, nativeTarget } = await import(pathToFileURL(path.join(root, "scripts", "native.js")).href);
  const target = nativeTarget();
  const binary = target && findNativeBinary(root, target);
  if (!binary) throw new Error(`agent-browser has no binary for ${process.platform}-${process.arch}. Reinstall br0wser with optional dependencies enabled.`);
  try {
    fs.accessSync(binary, fs.constants.X_OK);
  } catch {
    fs.chmodSync(binary, 0o755);
  }
  return binary;
};

export const runAgentBrowser = async (session, args, { stdio = "inherit" } = {}) => {
  const env = { ...process.env };
  for (const key of DENIED_ENV) delete env[key];
  env.AGENT_BROWSER_NAMESPACE = "br0wser";
  // Flags on the command line win over agent-browser's environment and config defaults
  const child = spawn(await nativeBinary(), ["--session", session.name, "--cdp", String(session.relayPort), ...args], { stdio, env });
  const forward = (signal) => child.kill(signal);
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  let stdout = "";
  child.stdout?.on("data", (chunk) => { stdout += chunk; });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      process.off("SIGINT", forward);
      process.off("SIGTERM", forward);
      resolve({ code: code ?? (signal ? 128 : 1), stdout });
    });
  });
};

const daemonRunning = (name) => fs.existsSync(path.join(agentBrowserSocketDirectory(), `${name}.pid`));

export const activeTargetId = async (session) => {
  if (!daemonRunning(session.name)) return null;
  const { code, stdout } = await runAgentBrowser(session, ["--json", "tab", "list"], { stdio: ["ignore", "pipe", "ignore"] });
  if (code !== 0) return null;
  try {
    const tabs = JSON.parse(stdout).data?.tabs ?? [];
    return tabs.find((tab) => tab.active)?.targetId ?? null;
  } catch {
    return null;
  }
};

// On a browser it attached to, agent-browser's close leaves Chrome open
export const closeDaemon = async (session) => {
  if (!daemonRunning(session.name)) return;
  await runAgentBrowser(session, ["close"], { stdio: "ignore" });
};

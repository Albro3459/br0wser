#!/usr/bin/env node

import os from "node:os";
import path from "node:path";
import { activeTargetId, agentBrowserVersion, checkArgs, runAgentBrowser } from "./agent-browser.js";
import { freePort } from "./cdp.js";
import { DEFAULT_BROWSER, focusPage, inspectProfile, resolveBrowserApp } from "./chrome.js";
import { browserPort, ensureRunning, relayHealth, stopSession } from "./lifecycle.js";
import {
  listSessions,
  profilesDirectory,
  readSession,
  requireSession,
  validateName,
  withSessionLock,
  writeSession,
} from "./sessions.js";
import {
  BUNDLED_SKILL_ROOT,
  PACKAGE_ROOT,
  SKILL_TARGETS,
  formatSkillTargets,
  installSkills,
  packageVersion,
  refreshInstalledSkills,
} from "./skills.js";

const formatHelp = () => [
  "br0wser",
  "",
  "Persistent, signed-in Chrome sessions for agents. Each session is a headed Chrome that",
  "stays in the background, never takes focus, and outlives the agent that started it.",
  `agent-browser ${agentBrowserVersion()} does the page work.`,
  "",
  "Usage:",
  "  br0wser start <name> [options]  Register a session the first time, then start it if it isn't running",
  "  br0wser <name> -- <command>     Run an agent-browser command in the session, starting it if needed",
  "  br0wser focus <name>            Bring the session's page forward so the user can sign in or take over",
  "  br0wser list                    Show every session",
  "  br0wser stop <name>             Quit the session's Chrome. Its profile and logins stay",
  "  br0wser install --skills <agents|claude|codex>",
  "  br0wser --help",
  "  br0wser --version",
  "",
  "start options (saved with the session):",
  "  --user-data-dir <path>  Chrome profile folder. Default: ~/.br0wser/profiles/<name>",
  `  --browser <app>         Chrome app to launch. Default: ${DEFAULT_BROWSER}`,
  "  --attach <port>         Use a browser that's already running with this debugging port,",
  "                          like one a debugger started. br0wser never launches or quits it",
  "",
  "focus options:",
  "  --page-url <fragment>   Focus the first page whose URL contains the fragment.",
  "                          Default: the page agent-browser is working in",
  "",
  "Examples:",
  "  br0wser start research",
  "  br0wser research -- open https://example.com",
  "  br0wser research -- snapshot -i",
  "  br0wser research -- click @e3",
  "  br0wser focus research",
  "",
  ...formatSkillTargets(),
  "",
  "Bundled docs:",
  `  README.md: ${path.join(PACKAGE_ROOT, "README.md")}`,
  `  SKILL.md: ${path.join(BUNDLED_SKILL_ROOT, "SKILL.md")}`,
  `  References: ${path.join(BUNDLED_SKILL_ROOT, "references")}`,
].join("\n");

// Page commands from before br0wser ran agent-browser, with what replaces them
const REMOVED_COMMANDS = {
  open: "br0wser start <name>, then br0wser <name> -- open <url>",
  info: "br0wser <name> -- tab list",
  goto: "br0wser <name> -- open <url>",
  "click-text": "br0wser <name> -- find text \"<text>\" click",
  "click-selector": "br0wser <name> -- click <selector>",
  "fill-selector": "br0wser <name> -- fill <selector> <text>",
  screenshot: "br0wser <name> -- screenshot [path]",
  eval: "br0wser <name> -- eval <expression>",
  profile: "br0wser start <name> creates the profile",
};

const CHROME_DEFAULT_PROFILE = path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome");

const OLD_OPTIONS = ["--endpoint", "--chrome-port", "--page-url", "--headless", "--headed", "--background", "--user-data-dir", "--profile"];

const readOptions = (args, allowed) => {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (!allowed.includes(flag)) throw new Error(`Unknown option: ${flag}`);
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${flag}`);
    options[flag.slice(2)] = value;
    index += 1;
  }
  return options;
};

// The first start saves where the session's browser lives. Later starts can change it while it's stopped
const register = (name, options) => withSessionLock(name, async () => {
  const existing = readSession(name);
  const changed = Object.keys(options).length > 0;
  if (existing && !changed) return existing;

  let target;
  if (options.attach) {
    if (options["user-data-dir"] || options.browser) throw new Error("--attach can't be combined with --user-data-dir or --browser");
    const port = Number(options.attach);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid port: ${options.attach}`);
    target = { attach: { port }, userDataDir: null, browser: null };
  } else {
    const userDataDir = path.resolve(options["user-data-dir"] ?? existing?.userDataDir ?? path.join(profilesDirectory(), name));
    if (userDataDir === CHROME_DEFAULT_PROFILE) {
      throw new Error(`Chrome doesn't open a debugging port on its default profile folder, ${CHROME_DEFAULT_PROFILE}. Quit Chrome, copy the folder, and pass the copy`);
    }
    const owner = listSessions().find((other) => other.name !== name && other.userDataDir === userDataDir);
    if (owner) throw new Error(`Session "${owner.name}" already uses ${userDataDir}, and two browsers can't share a profile`);
    target = { attach: null, userDataDir, browser: resolveBrowserApp(options.browser ?? existing?.browser ?? DEFAULT_BROWSER) };
  }

  if (existing) {
    const same = JSON.stringify(target.attach) === JSON.stringify(existing.attach)
      && target.userDataDir === existing.userDataDir && target.browser === existing.browser;
    if (same) return existing;
    const running = existing.attach
      ? (await relayHealth(existing.relayPort))?.name === name
      : (await inspectProfile(existing.userDataDir)).state === "running";
    if (running) throw new Error(`"${name}" is running with other settings. Stop it first: br0wser stop ${name}`);
  }

  const session = { name, ...target, relayPort: existing?.relayPort ?? await freePort(), runtime: null };
  writeSession(session);
  return session;
});

const start = async (args) => {
  const [name, ...rest] = args;
  validateName(name);
  const options = readOptions(rest, ["--user-data-dir", "--browser", "--attach"]);
  await register(name, options);
  const { session, status } = await ensureRunning(name);
  console.log(`session=${session.name}`);
  console.log(`status=${status}`);
  console.log(`endpoint=http://127.0.0.1:${session.relayPort}`);
  if (session.attach) console.log(`attached-port=${session.attach.port}`);
  else {
    console.log(`profile=${session.userDataDir}`);
    console.log(`chrome-pid=${session.runtime.chromePid}`);
  }
};

const focus = async (args) => {
  const [name, ...rest] = args;
  requireSession(name);
  const options = readOptions(rest, ["--page-url"]);
  const { session } = await ensureRunning(name);
  const targetId = options["page-url"] ? null : await activeTargetId(session);
  const page = await focusPage(browserPort(session), { targetId, pageUrl: options["page-url"] });
  console.log(`focused=${page.title} :: ${page.url}`);
};

const list = async () => {
  const sessions = listSessions();
  if (sessions.length === 0) {
    console.log("No sessions. Start one with: br0wser start <name>");
    return;
  }
  // Quoted, so a profile under Application Support stays one field
  const field = (key, value) => `${key}=${/\s/.test(value) ? JSON.stringify(value) : value}`;
  for (const session of sessions) {
    const relay = (await relayHealth(session.relayPort))?.name === session.name ? "up" : "down";
    const fields = [field("session", session.name)];
    if (session.attach) {
      fields.push(field("status", "attached"), field("attached-port", session.attach.port));
    } else {
      // busy means another Chrome, like the user's own, has the profile open without a debugging port
      const profile = await inspectProfile(session.userDataDir).catch((error) => ({ state: "unknown", error: error.message }));
      fields.push(field("status", ["running", "busy", "unknown"].includes(profile.state) ? profile.state : "stopped"));
      if (profile.pid) fields.push(field("chrome-pid", profile.pid));
      if (profile.error) fields.push(field("error", profile.error));
      fields.push(field("profile", session.userDataDir));
    }
    fields.push(field("endpoint", `http://127.0.0.1:${session.relayPort}`), field("relay", relay));
    console.log(fields.join(" "));
  }
};

const stop = async (args) => {
  const [name, ...rest] = args;
  requireSession(name);
  if (rest.length > 0) throw new Error("Use: br0wser stop <name>");
  const { chrome } = await stopSession(name);
  console.log(`session=${name}`);
  console.log(`chrome=${chrome}`);
  console.log("relay=stopped");
};

const passthrough = async (name, args) => {
  requireSession(name);
  if (args.length === 0) throw new Error(`Give agent-browser a command: br0wser ${name} -- <command>`);
  checkArgs(args);
  const { session } = await ensureRunning(name);
  const { code } = await runAgentBrowser(session, args);
  process.exitCode = code;
};

export async function main(argv = process.argv.slice(2)) {
  const [command, ...args] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    console.log(formatHelp());
    return;
  }
  if (command === "--version" || command === "-v") {
    console.log(packageVersion());
    return;
  }
  if (command === "install") {
    const [flag, target] = args;
    if (args.length !== 2 || flag !== "--skills" || !SKILL_TARGETS.includes(target)) {
      throw new Error(["Choose one target: br0wser install --skills <agents|claude|codex>", "", ...formatSkillTargets()].join("\n"));
    }
    installSkills(target);
    return;
  }

  try {
    refreshInstalledSkills();
  } catch (error) {
    console.error(`br0wser couldn't update its installed skill: ${error.message}`);
  }

  if (command === "start") return start(args);
  if (command === "focus") return focus(args);
  if (command === "list") return list();
  if (command === "stop") return stop(args);
  if (args[0] === "--") return passthrough(command, args.slice(1));
  if (OLD_OPTIONS.includes(command)) throw new Error(`br0wser ${command} was removed. Sessions have names now: br0wser start <name>, then br0wser <name> -- <command>. See br0wser --help`);
  if (command.startsWith("-")) throw new Error(`Unknown option: ${command}. Options go after the command, like br0wser start <name> --user-data-dir <path>`);
  if (REMOVED_COMMANDS[command]) throw new Error(`br0wser ${command} was removed. Use: ${REMOVED_COMMANDS[command]}`);
  throw new Error(`Unknown command: ${command}. To run agent-browser in a session: br0wser ${command} -- <command>`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});

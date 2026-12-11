#!/usr/bin/env node

import http from "http";
import https from "https";
import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { spawn } from "child_process";
import { fileURLToPath } from "url";
import { chromium } from "playwright";
import {
  resolveProfileDirectory,
  requireUnusedProfile,
  isLocalPortOccupied,
  verifyProfileDirectory,
} from "./profiles.js";

const ACTION_TIMEOUT_MS = Number(process.env.BROWSER_ACTION_TIMEOUT_MS || "10000");
const ENDPOINT_WAIT_MS = Number(process.env.BROWSER_ENDPOINT_WAIT_MS || "10000");
const ENDPOINT_WAIT_STEP_MS = 250;
const GLOBAL_OPTIONS = ["--endpoint", "--chrome-port", "--page-url", "--headless", "--headed", "--background", "--user-data-dir", "--profile"];
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_PATH);
const PACKAGE_ROOT = path.resolve(SCRIPT_DIR, "..");
const BUNDLED_SKILL_ROOT = path.join(PACKAGE_ROOT, "skills", "br0wser");

const SKILL_TARGETS = ["agents", "claude", "codex"];

const getClaudeHome = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
const getCodexHome = () => process.env.CODEX_HOME || path.join(os.homedir(), ".codex");

const resolveSkillPaths = () => ({
  sharedSkill: path.join(os.homedir(), ".agents", "skills", "br0wser"),
  claudeSkill: path.join(getClaudeHome(), "skills", "br0wser"),
  legacyCodexSkill: path.join(getCodexHome(), "skills", "br0wser"),
});

const formatSkillTargets = () => {
  const { sharedSkill, claudeSkill, legacyCodexSkill } = resolveSkillPaths();
  return [
    "Skill install targets (pick one):",
    `  agents  Claude Code and Codex. Installs ${sharedSkill} and links ${claudeSkill} to it`,
    `  claude  Claude Code only. Installs ${claudeSkill}`,
    `  codex   Codex only. Installs ${sharedSkill}`,
    `  Each target removes br0wser from the skill folders it doesn't use, including ${legacyCodexSkill}`,
  ];
};

const formatHelp = () => {
  return [
    "br0wser",
    "",
    "Launch or reconnect to persistent Chrome/Chromium sessions over CDP.",
    "",
    "Usage:",
    "  br0wser [options] <command> [args]",
    "  br0wser install --skills <agents|claude|codex>",
    "  br0wser profile create <name>",
    "  br0wser --help",
    "  br0wser --version",
    "",
    "Options:",
    "  --endpoint <url>        Connect directly to a CDP endpoint",
    "  --chrome-port <port>    Use a local Chrome debug port (default: 9222)",
    "  --page-url <fragment>   Select the first page whose URL includes the fragment",
    "  --headless              Launch a headless browser for open",
    "  --headed                Force headed mode for open",
    "  --background            Open headed Chrome without taking focus (macOS only)",
    "  --user-data-dir <path>  Use a dedicated browser profile when launching",
    "  --profile <name>        Verify a named persistent profile (macOS only)",
    "  -h, --help              Show this help",
    "  -v, --version           Show the installed version",
    "",
    "Commands:",
    "  open [url]              Launch or reuse a browser and navigate to a URL",
    "  info                    List pages in the connected browser",
    "  focus                   Bring the selected page forward for user interaction",
    "  profile create <name>   Create a named profile without launching Chrome",
    "  goto <url>              Navigate the selected page",
    "  click-text <text>       Click the first exact text match",
    "  click-selector <css>    Click the first matching locator",
    "  fill-selector <css> <text>",
    "                          Fill a matching locator",
    "  screenshot [filename]   Save a PNG in the OS temp .br0wser directory",
    "  eval <expression>       Evaluate JavaScript in the selected page",
    "  install --skills <target>",
    "                          Install the bundled skill. agents means both Claude Code and Codex",
    "  help                    Show this help",
    "",
    "Install flow:",
    "  1. npm install -g @albro3459/br0wser",
    "  2. br0wser install --skills agents",
    "",
    ...formatSkillTargets(),
    "",
    "Bundled docs in this package:",
    `  Package README.md: ${path.join(PACKAGE_ROOT, "README.md")}`,
    `  SKILL.md: ${path.join(BUNDLED_SKILL_ROOT, "SKILL.md")}`,
    `  References: ${path.join(BUNDLED_SKILL_ROOT, "references")}`,
    `  Agent metadata: ${path.join(BUNDLED_SKILL_ROOT, "agents", "openai.yaml")}`,
  ].join("\n");
};

const parseArgs = (argv) => {
  const result = {
    endpoint: process.env.CDP_ENDPOINT || "",
    chromePort: process.env.CDP_CHROME_PORT || "",
    pageUrl: process.env.CDP_PAGE_URL || "",
    headless: false,
    background: false,
    userDataDir: process.env.CDP_USER_DATA_DIR || "",
    profile: "",
    command: "info",
    args: [],
    help: false,
    version: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--help" || value === "-h") {
      result.help = true;
      continue;
    }
    if (value === "--version" || value === "-v") {
      result.version = true;
      continue;
    }
    if (value === "--endpoint") {
      result.endpoint = argv[index + 1] || result.endpoint;
      index += 1;
      continue;
    }
    if (value === "--chrome-port") {
      result.chromePort = argv[index + 1] || result.chromePort;
      index += 1;
      continue;
    }
    if (value === "--page-url") {
      result.pageUrl = argv[index + 1] || result.pageUrl;
      index += 1;
      continue;
    }
    if (value === "--headless") {
      result.headless = true;
      continue;
    }
    if (value === "--headed") {
      result.headless = false;
      continue;
    }
    if (value === "--background") {
      result.background = true;
      continue;
    }
    if (value === "--profile") {
      const name = argv[index + 1];
      if (!name || name.startsWith("--")) throw new Error("Missing required argument: --profile <name>");
      result.profile = name;
      index += 1;
      continue;
    }
    if (value === "--user-data-dir") {
      result.userDataDir = argv[index + 1] || result.userDataDir;
      index += 1;
      continue;
    }
    if (value.startsWith("--")) {
      throw new Error(`Unknown option: ${value}`);
    }
    result.command = value;
    result.args = argv.slice(index + 1);
    // A trailing option would be read as a plain argument and silently ignored
    const misplaced = result.args.find((arg) => GLOBAL_OPTIONS.includes(arg));
    if (misplaced) {
      throw new Error(`Put ${misplaced} before the command: br0wser [options] ${value} [args]`);
    }
    break;
  }

  return result;
};

const ensureBundledSkillExists = () => {
  if (!fs.existsSync(BUNDLED_SKILL_ROOT)) {
    throw new Error(`Bundled skill files were not found at ${BUNDLED_SKILL_ROOT}`);
  }
};

const copyTree = (sourceRoot, targetRoot) => {
  const entries = fs.readdirSync(sourceRoot, { withFileTypes: true });
  fs.mkdirSync(targetRoot, { recursive: true });

  for (const entry of entries) {
    const sourcePath = path.join(sourceRoot, entry.name);
    const targetPath = path.join(targetRoot, entry.name);

    if (entry.isDirectory()) {
      copyTree(sourcePath, targetPath);
      continue;
    }

    fs.copyFileSync(sourcePath, targetPath);
  }
};

const removeSkill = (skillPath) => {
  if (!fs.lstatSync(skillPath, { throwIfNoEntry: false })) return;
  fs.rmSync(skillPath, { recursive: true, force: true });
  console.log(`removed-skill=${skillPath}`);
};

const installSkills = (target) => {
  ensureBundledSkillExists();

  const claudeHome = getClaudeHome();
  if (target === "claude" && !fs.existsSync(claudeHome)) {
    throw new Error(`Claude Code home not found at ${claudeHome}. Set up Claude Code or set CLAUDE_CONFIG_DIR, then run this again.`);
  }

  const { sharedSkill, claudeSkill, legacyCodexSkill } = resolveSkillPaths();
  const installedSkill = target === "claude" ? claudeSkill : sharedSkill;
  console.log(`target=${target}`);

  // Remove before installing so a skills folder linked to another one can't delete the new copy
  removeSkill(legacyCodexSkill);
  if (target === "claude") removeSkill(sharedSkill);
  if (target === "codex") removeSkill(claudeSkill);
  if (target === "agents") fs.rmSync(claudeSkill, { recursive: true, force: true });

  fs.rmSync(installedSkill, { recursive: true, force: true });
  copyTree(BUNDLED_SKILL_ROOT, installedSkill);
  console.log(`installed-skill=${installedSkill}`);

  if (target === "agents") {
    if (fs.existsSync(claudeSkill)) {
      console.log(`claude-skill=${claudeSkill} already reads the shared copy through a linked skills folder`);
    } else if (fs.existsSync(claudeHome)) {
      fs.mkdirSync(path.dirname(claudeSkill), { recursive: true });
      fs.symlinkSync(sharedSkill, claudeSkill, "dir");
      console.log(`linked-skill=${claudeSkill} -> ${sharedSkill}`);
    } else {
      console.log(`skipped-claude-link=Claude Code home not found at ${claudeHome}. Set up Claude Code, then run this again to link the skill`);
    }
  }

  console.log(`source-skill=${BUNDLED_SKILL_ROOT}`);
  console.log(`package-readme=${path.join(PACKAGE_ROOT, "README.md")}`);
  console.log(`skill-md=${path.join(installedSkill, "SKILL.md")}`);
  console.log(`references=${path.join(installedSkill, "references")}`);
};

const requireArg = (value, label) => {
  if (!value) {
    throw new Error(`Missing required argument: ${label}`);
  }
  return value;
};

const getPages = (browser) =>
  browser.contexts().flatMap((context) => context.pages());

const selectPage = (pages, pageUrl) => {
  if (pages.length === 0) {
    throw new Error("No pages found in the attached browser.");
  }

  if (!pageUrl) {
    return pages[0];
  }

  return pages.find((page) => page.url().includes(pageUrl)) || pages[0];
};

const resolveEndpoint = (options) => {
  if (options.endpoint) {
    return options.endpoint;
  }

  if (options.chromePort) {
    return `http://127.0.0.1:${options.chromePort}`;
  }

  return "http://127.0.0.1:9222";
};

const fetchJson = (urlString) =>
  new Promise((resolve, reject) => {
    const transport = urlString.startsWith("https:") ? https : http;
    const request = transport.get(urlString, (response) => {
      let data = "";

      response.on("data", (chunk) => {
        data += chunk;
      });

      response.on("end", () => {
        if (response.statusCode < 200 || response.statusCode >= 300) {
          reject(new Error(`Endpoint check failed with status ${response.statusCode}: ${urlString}`));
          return;
        }

        try {
          resolve(JSON.parse(data));
        } catch (_error) {
          reject(new Error(`Endpoint returned invalid JSON: ${urlString}`));
        }
      });
    });

    request.on("error", (error) => {
      reject(new Error(`Could not reach Chrome debug endpoint ${urlString}: ${error.message}`));
    });

    request.setTimeout(2000, () => {
      request.destroy(new Error("Request timed out"));
    });
  });

const verifyEndpoint = async (endpoint) => {
  await fetchJson(`${endpoint}/json/version`);
};

const makeScreenshotPath = (name) => {
  const rootDir = path.join(os.tmpdir(), ".br0wser");
  fs.mkdirSync(rootDir, { recursive: true });

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const randomId = crypto.randomBytes(4).toString("hex");
  const suffix = `-${timestamp}-${randomId}`;

  if (name) {
    const parsedName = path.parse(path.basename(name));
    const stem = parsedName.name || "shot";
    const ext = parsedName.ext || ".png";
    return path.join(rootDir, `${stem}${suffix}${ext}`);
  }

  return path.join(rootDir, `shot${suffix}.png`);
};

const waitForEndpoint = async (endpoint) => {
  const deadline = Date.now() + ENDPOINT_WAIT_MS;
  let lastError = new Error("Timed out waiting for Chrome debug endpoint");

  while (Date.now() < deadline) {
    try {
      await verifyEndpoint(endpoint);
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, ENDPOINT_WAIT_STEP_MS));
    }
  }

  throw new Error(`Could not reach Chrome debug endpoint after ${ENDPOINT_WAIT_MS}ms: ${endpoint}. Last error: ${lastError.message}`);
};

const isEndpointReachable = async (endpoint) => {
  try {
    await verifyEndpoint(endpoint);
    return true;
  } catch (_error) {
    return false;
  }
};

const resolveBrowserApp = (executablePath) => {
  const executable = fs.realpathSync(executablePath);
  const executableDirectory = path.dirname(executable);
  const contentsDirectory = path.dirname(executableDirectory);
  const appDirectory = path.dirname(contentsDirectory);
  if (path.basename(executableDirectory) !== "MacOS" || path.basename(contentsDirectory) !== "Contents" || !appDirectory.endsWith(".app")) {
    throw new Error("--background requires a Chrome/Chromium executable inside an .app/Contents/MacOS directory. Set BROWSER_CHROME_PATH to that executable.");
  }
  return appDirectory;
};

// A page closing during inspection can fail its CDP call before Playwright reports the close
const pageClosed = async (page) => {
  if (!page.isClosed()) await page.waitForEvent("close", { timeout: 1000 }).catch(() => {});
  return page.isClosed();
};

const createBackgroundPage = async (browser, context) => {
  const session = await browser.newBrowserCDPSession();
  let targetId;
  try {
    ({ targetId } = await session.send("Target.createTarget", { url: "about:blank", newWindow: true, background: true }));
  } finally {
    await session.detach();
  }

  const deadline = Date.now() + ACTION_TIMEOUT_MS;
  while (Date.now() < deadline) {
    for (const page of context.pages()) {
      let pageSession;
      try {
        pageSession = await context.newCDPSession(page);
        const { targetInfo } = await pageSession.send("Target.getTargetInfo");
        if (targetInfo.targetId === targetId) return page;
      } catch (error) {
        if (!await pageClosed(page)) throw error;
      } finally {
        if (pageSession) {
          try {
            await pageSession.detach();
          } catch (error) {
            if (!await pageClosed(page)) throw error;
          }
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for background page ${targetId}`);
};

const launchDebugBrowser = async (options, url) => {
  const chromePort = options.chromePort || "9222";
  const expectedEndpoint = `http://127.0.0.1:${chromePort}`;
  if (options.endpoint !== expectedEndpoint) {
    throw new Error(`The open command can only launch a local browser endpoint. Use --chrome-port ${chromePort} (endpoint ${expectedEndpoint}).`);
  }

  const userDataDir = options.userDataDir || path.join(os.tmpdir(), `codex-br0wser-profile-${chromePort}`);
  const executablePath = process.env.BROWSER_CHROME_PATH || chromium.executablePath();
  const launchArgs = [`--remote-debugging-port=${chromePort}`, `--user-data-dir=${userDataDir}`];

  if (options.background) {
    launchArgs.push(
      "--no-first-run",
      "--no-default-browser-check",
      "--no-startup-window",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--disable-background-timer-throttling",
    );
  } else {
    launchArgs.push(url);
  }

  if (options.headless) {
    launchArgs.unshift("--headless=new");
  }

  const launchCommand = options.background ? "/usr/bin/open" : executablePath;
  const commandArgs = options.background
    ? ["-g", "-n", "-a", resolveBrowserApp(executablePath), "--args", ...launchArgs]
    : launchArgs;
  const child = spawn(launchCommand, commandArgs, {
    detached: true,
    stdio: options.background ? ["ignore", "ignore", "pipe"] : "ignore",
  });

  let launchError = "";
  if (child.stderr) child.stderr.on("data", (data) => { launchError += data; });
  child.unref();
  const startupFailure = new Promise((_, reject) => {
    child.once("error", (error) => reject(new Error(`Could not launch browser: ${error.message}`)));
    child.once("close", (code, signal) => {
      if (options.background && code === 0) return;
      reject(new Error(`Browser launcher exited before startup completed (code=${code}, signal=${signal}). ${launchError.trim() || "Check the profile and port."}`));
    });
  });
  await Promise.race([waitForEndpoint(options.endpoint), startupFailure]);
  // A named profile launch reports after the profile is verified
  if (options.profile || options.background) return;
  console.log(`opened=${url}`);
  console.log(`mode=${options.headless ? "headless" : "headed"}`);
  console.log(`endpoint=${options.endpoint}`);
  console.log(`user-data-dir=${userDataDir}`);
};

export async function main() {
  const args = process.argv.slice(2);
  const options = parseArgs(args);

  if (options.help || options.command === "help") {
    console.log(formatHelp());
    return;
  }

  if (options.version) {
    console.log(JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")).version);
    return;
  }

  if (options.background) {
    if (process.platform !== "darwin") throw new Error("--background currently requires macOS.");
    if (options.headless) throw new Error("--background cannot be combined with --headless. Use headed Chrome for background browsing.");
    if (!["open", "info", "goto", "click-text", "click-selector", "fill-selector", "screenshot", "eval"].includes(options.command)) {
      throw new Error("--background is supported only on browser commands that do not request focus.");
    }
  }

  if (options.profile && !["open", "info", "focus", "goto", "click-text", "click-selector", "fill-selector", "screenshot", "eval"].includes(options.command)) {
    throw new Error("--profile is supported only on browser commands. Use br0wser profile create <name> to create a profile.");
  }

  if (options.command === "install") {
    const [flag, target] = options.args;
    if (options.args.length !== 2 || flag !== "--skills" || !SKILL_TARGETS.includes(target)) {
      throw new Error(["Choose one target: br0wser install --skills <agents|claude|codex>", "", ...formatSkillTargets()].join("\n"));
    }

    installSkills(target);
    return;
  }

  if (options.command === "profile") {
    if (options.args[0] !== "create" || options.args.length !== 2) {
      throw new Error("Use: br0wser profile create <name>");
    }
    const name = options.args[1];
    const directory = resolveProfileDirectory(name, true);
    console.log(`profile=${name}`);
    console.log(`user-data-dir=${directory}`);
    return;
  }

  if (options.profile) {
    if (options.endpoint || options.userDataDir) {
      throw new Error("--profile cannot be combined with --endpoint/CDP_ENDPOINT or --user-data-dir/CDP_USER_DATA_DIR.");
    }
    const port = options.chromePort || "9222";
    if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
      throw new Error("Named profiles require a Chrome port from 1 through 65535.");
    }
    options.chromePort = String(Number(port));
    options.userDataDir = resolveProfileDirectory(options.profile);
  }

  options.endpoint = resolveEndpoint(options);

  if (options.command === "open") {
    const url = options.args[0] || "about:blank";
    const reachable = options.profile
      ? await isLocalPortOccupied(Number(options.chromePort))
      : await isEndpointReachable(options.endpoint);
    if (!reachable) {
      if (options.profile) requireUnusedProfile(options.userDataDir);
      await launchDebugBrowser(options, options.profile ? "about:blank" : url);
      if (!options.profile && !options.background) return;
    }

    let browser;
    try {
      browser = await chromium.connectOverCDP(options.endpoint, { timeout: ENDPOINT_WAIT_MS });
      if (options.profile) await verifyProfileDirectory(browser, options.userDataDir);
      const pages = getPages(browser);
      const context = browser.contexts()[0];
      if (!context) throw new Error("No browser context found in the attached browser.");
      const existingPage = pages.length > 0 ? selectPage(pages, options.pageUrl) : null;
      const page = existingPage || (options.background ? await createBackgroundPage(browser, context) : await context.newPage());
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: ACTION_TIMEOUT_MS });
      console.log(`opened=${url}`);
      console.log(`mode=${reachable ? "existing-session" : options.headless ? "headless" : "headed"}`);
      if (options.background) console.log("background=true");
      console.log(`endpoint=${options.endpoint}`);
      if (options.profile) {
        console.log(`profile=${options.profile}`);
        console.log(`user-data-dir=${options.userDataDir}`);
      }
      console.log(`selected=${await page.title()} :: ${page.url()}`);
    } finally {
      if (browser) {
        await browser.close();
      }
    }
    return;
  }

  if (options.profile) {
    if (!await isLocalPortOccupied(Number(options.chromePort))) {
      throw new Error(`No browser is listening at ${options.endpoint}. Use br0wser --profile ${options.profile} --chrome-port ${options.chromePort} open <url>.`);
    }
  } else {
    await verifyEndpoint(options.endpoint);
  }
  let browser;
  try {
    browser = await chromium.connectOverCDP(options.endpoint, { timeout: ENDPOINT_WAIT_MS });
    if (options.profile) await verifyProfileDirectory(browser, options.userDataDir);
    const pages = getPages(browser);
    const page = selectPage(pages, options.pageUrl);

    switch (options.command) {
      case "focus": {
        const session = await browser.newBrowserCDPSession();
        try {
          const { userAgent } = await session.send("Browser.getVersion");
          if (userAgent.includes("HeadlessChrome")) {
            throw new Error("Cannot focus a headless browser. Open a headed session for user interaction.");
          }
        } finally {
          await session.detach();
        }
        await page.bringToFront();
        console.log(`focused=${await page.title()} :: ${page.url()}`);
        break;
      }
      case "info": {
        console.log(`endpoint=${options.endpoint}`);
        if (options.profile) {
          console.log(`profile=${options.profile}`);
          console.log(`user-data-dir=${options.userDataDir}`);
        }
        console.log(`pages=${pages.length}`);
        for (const [index, currentPage] of pages.entries()) {
          console.log(`[${index}] ${await currentPage.title()} :: ${currentPage.url()}`);
        }
        console.log(`selected=${await page.title()} :: ${page.url()}`);
        break;
      }
      case "goto": {
        await page.goto(requireArg(options.args[0], "url"), { waitUntil: "domcontentloaded", timeout: ACTION_TIMEOUT_MS });
        console.log(`selected=${await page.title()} :: ${page.url()}`);
        break;
      }
      case "click-text": {
        const text = requireArg(options.args.join(" "), "text");
        await page.getByText(text, { exact: true }).first().click({ timeout: ACTION_TIMEOUT_MS });
        console.log(`clicked-text=${text}`);
        console.log(`selected=${await page.title()} :: ${page.url()}`);
        break;
      }
      case "click-selector": {
        const selector = requireArg(options.args[0], "selector");
        await page.locator(selector).click({ timeout: ACTION_TIMEOUT_MS });
        console.log(`clicked-selector=${selector}`);
        console.log(`selected=${await page.title()} :: ${page.url()}`);
        break;
      }
      case "fill-selector": {
        const selector = requireArg(options.args[0], "selector");
        const text = requireArg(options.args.slice(1).join(" "), "text");
        await page.locator(selector).fill(text, { timeout: ACTION_TIMEOUT_MS });
        console.log(`filled-selector=${selector}`);
        break;
      }
      case "screenshot": {
        const outputPath = makeScreenshotPath(options.args[0]);
        await page.screenshot({ path: outputPath, scale: "css", type: "png" });
        console.log(`screenshot=${outputPath}`);
        break;
      }
      case "eval": {
        const expression = requireArg(options.args.join(" "), "expression");
        const value = await page.evaluate(({ source }) => globalThis.eval(source), { source: expression });
        console.log(JSON.stringify(value, null, 2));
        break;
      }
      default:
        throw new Error(`Unknown command: ${options.command}`);
    }
  } finally {
    if (browser) {
      // Since the browser was started by the user, this actually simply disconnects at the end of the command and exits cleanly
      await browser.close();
    }
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});

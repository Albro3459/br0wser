import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { delay, getJson, withBrowser } from "./cdp.js";
import { isAlive } from "./sessions.js";

export const DEFAULT_BROWSER = "/Applications/Google Chrome.app";
const LAUNCH_TIMEOUT_MS = 30000;
const SINGLETON_ENTRIES = ["SingletonLock", "SingletonSocket", "SingletonCookie"];

// Keeps Chrome rendering at full speed in windows behind the user's
const BACKGROUND_FLAGS = [
  "--remote-debugging-port=0",
  "--no-first-run",
  "--no-default-browser-check",
  "--no-startup-window",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--disable-background-timer-throttling",
];

export const resolveBrowserApp = (input) => {
  let resolved;
  try {
    resolved = fs.realpathSync(input);
  } catch {
    throw new Error(`Browser not found at ${input}`);
  }
  if (resolved.endsWith(".app") && fs.statSync(resolved).isDirectory()) return resolved;
  const macOS = path.dirname(resolved);
  const contents = path.dirname(macOS);
  const app = path.dirname(contents);
  if (path.basename(macOS) !== "MacOS" || path.basename(contents) !== "Contents" || !app.endsWith(".app")) {
    throw new Error(`${input} isn't a browser app. Pass an .app folder or the executable inside its Contents/MacOS folder.`);
  }
  return app;
};

// Chrome links SingletonLock to <hostname>-<pid> of the browser that owns the folder
const readSingletonLock = (userDataDir) => {
  try {
    const owner = fs.readlinkSync(path.join(userDataDir, "SingletonLock"));
    return { pid: Number(owner.slice(owner.lastIndexOf("-") + 1)) };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`Cannot read Chrome's lock in ${userDataDir}: ${error.message}`);
  }
};

const readDevToolsPort = (userDataDir) => {
  try {
    const port = Number(fs.readFileSync(path.join(userDataDir, "DevToolsActivePort"), "utf8").split("\n")[0]);
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
};

const browserPid = (port) => withBrowser(port, async (browser) => {
  const { processInfo } = await browser.send("SystemInfo.getProcessInfo");
  return processInfo.find((info) => info.type === "browser")?.id;
});

// free, stale (its owner died), running (owner has a debugging port) or busy (no port, like the user's own Chrome)
export const inspectProfile = async (userDataDir) => {
  const lock = readSingletonLock(userDataDir);
  if (!lock) return { state: "free" };
  if (!isAlive(lock.pid)) return { state: "stale" };
  const port = readDevToolsPort(userDataDir);
  if (port && await browserPid(port).catch(() => null) === lock.pid) return { state: "running", pid: lock.pid, port };
  return { state: "busy", pid: lock.pid };
};

// Memory Saver discards background tabs, which would drop an agent's page state
const disableMemorySaver = (userDataDir) => {
  const file = path.join(userDataDir, "Local State");
  let state = {};
  try {
    state = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") return;
  }
  if (state?.performance_tuning?.high_efficiency_mode?.state === 0) return;
  state.performance_tuning = {
    ...state.performance_tuning,
    high_efficiency_mode: { ...state.performance_tuning?.high_efficiency_mode, state: 0 },
  };
  const temp = `${file}.br0wser.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state));
  fs.renameSync(temp, file);
};

const pageTargets = async (port) => (await getJson(port, "/json/list")).filter((target) => target.type === "page");

const createBackgroundPage = (port, url = "about:blank") => withBrowser(port, async (browser) => {
  const { targetId } = await browser.send("Target.createTarget", { url, newWindow: true, background: true });
  return targetId;
});

const waitForLaunch = async (userDataDir, launcher) => {
  const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
  let launchError;
  launcher.once("close", (code) => {
    if (code !== 0) launchError = new Error(`open exited with code ${code} before Chrome started`);
  });
  launcher.once("error", (error) => { launchError = error; });
  while (Date.now() < deadline) {
    if (launchError) throw launchError;
    const profile = await inspectProfile(userDataDir).catch(() => null);
    if (profile?.state === "running") return profile;
    await delay(100);
  }
  throw new Error(`Chrome didn't open a debugging port for ${userDataDir} within ${LAUNCH_TIMEOUT_MS}ms`);
};

// open -g -n starts a separate Chrome without activating it, and launchd owns it so it outlives the agent
export const launchBackgroundChrome = async ({ browser, userDataDir }) => {
  if (process.platform !== "darwin") throw new Error("br0wser launches Chrome on macOS only. Use start --attach <port> for a browser you started.");
  fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  const profile = await inspectProfile(userDataDir);
  if (profile.state === "running") return { pid: profile.pid, port: profile.port, adopted: true };
  if (profile.state === "busy") {
    throw new Error(`Chrome pid ${profile.pid} is using ${userDataDir} without a debugging port. Quit it, then retry.`);
  }
  // Chrome asks about a lock left by another host before it starts, which would take focus
  if (profile.state === "stale") {
    for (const entry of SINGLETON_ENTRIES) fs.rmSync(path.join(userDataDir, entry), { force: true });
  }
  fs.rmSync(path.join(userDataDir, "DevToolsActivePort"), { force: true });
  disableMemorySaver(userDataDir);

  const launcher = spawn("/usr/bin/open", ["-g", "-n", "-a", resolveBrowserApp(browser), "--args", `--user-data-dir=${userDataDir}`, ...BACKGROUND_FLAGS], {
    stdio: "ignore",
  });
  const { pid, port } = await waitForLaunch(userDataDir, launcher);
  if ((await pageTargets(port)).length === 0) await createBackgroundPage(port);
  return { pid, port, adopted: false };
};

// Browser.close goes straight to Chrome so it shuts down cleanly and saves cookies
export const quitChrome = async ({ pid, port }) => {
  if (!isAlive(pid)) return;
  if (await browserPid(port).catch(() => null) === pid) {
    await withBrowser(port, (browser) => browser.send("Browser.close").catch(() => {})).catch(() => {});
  } else {
    process.kill(pid, "SIGTERM");
  }
  const deadline = Date.now() + 15000;
  while (isAlive(pid) && Date.now() < deadline) await delay(100);
  if (isAlive(pid)) {
    process.kill(pid, "SIGTERM");
    await delay(2000);
  }
  if (isAlive(pid)) throw new Error(`Chrome pid ${pid} didn't quit`);
};

// The only place br0wser asks for focus
export const focusPage = async (port, { targetId, pageUrl }) => {
  const pages = await pageTargets(port);
  if (pages.length === 0) throw new Error("The session has no pages to focus. Open one with: br0wser <name> -- open <url>");
  const page = pageUrl
    ? pages.find((candidate) => candidate.url.includes(pageUrl))
    : pages.find((candidate) => candidate.id === targetId) || pages[0];
  if (!page) throw new Error(`No page URL contains "${pageUrl}". Pages: ${pages.map((candidate) => candidate.url).join(", ")}`);
  await withBrowser(port, async (browser) => {
    await browser.send("Target.activateTarget", { targetId: page.id });
    const { sessionId } = await browser.send("Target.attachToTarget", { targetId: page.id, flatten: true });
    await browser.send("Page.bringToFront", {}, sessionId);
  });
  return page;
};

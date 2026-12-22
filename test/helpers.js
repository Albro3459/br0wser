import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
export const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const cliPath = path.join(packageRoot, "scripts", "br0wser.js");
export const chromePath = process.env.BR0WSER_TEST_CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
export const unsupportedReason = process.platform !== "darwin"
  ? "Browser tests require macOS"
  : !fs.existsSync(chromePath) ? `Chrome not found at ${chromePath}` : false;
export const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

// A throwaway HOME keeps tests off the user's sessions, and a short socket folder fits agent-browser's socket path limit
export const makeHome = (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "br0wser-test-"));
  const socketDir = fs.mkdtempSync("/tmp/b0s-");
  t?.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(socketDir, { recursive: true, force: true });
  });
  const env = {
    HOME: home,
    AGENT_BROWSER_SOCKET_DIR: socketDir,
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    CODEX_HOME: path.join(home, ".codex"),
  };
  return { home, socketDir, env };
};

export const run = (env, args, { timeout = 60000, input } = {}) => new Promise((resolve) => {
  const child = spawn(process.execPath, [cliPath, ...args], {
    cwd: packageRoot,
    env: { ...process.env, ...env },
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  if (input !== undefined) child.stdin.end(input);
  const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
  child.on("close", (status) => {
    clearTimeout(timer);
    resolve({ status, stdout, stderr });
  });
});

export const runOk = async (env, args, options) => {
  const result = await run(env, args, options);
  assert.equal(result.status, 0, `br0wser ${args.join(" ")}\n${result.stdout}\n${result.stderr}`);
  return result;
};

export const pageState = async (fixture, name) => (await fixture.ab(name, ["eval", "document.visibilityState + ' ' + document.hasFocus()"])).result;

export const field = (stdout, name) => stdout.match(new RegExp(`^${name}=(.*)$`, "m"))?.[1];

// Chrome with a mock keychain, since the real one would prompt the user under a temp HOME, and its own bundle id
export const makeBrowserApp = (home, appName = "Chromium") => {
  const contents = path.join(home, `${appName}.app`, "Contents");
  const executable = path.join(contents, "MacOS", appName);
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.writeFileSync(path.join(contents, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>${appName}</string>
<key>CFBundleIdentifier</key><string>dev.br0wser.test.${path.basename(home).replace(/[^A-Za-z0-9]/g, "")}</string>
<key>CFBundleName</key><string>${appName}</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
`);
  const quotedChrome = `'${chromePath.replaceAll("'", "'\\''")}'`;
  fs.writeFileSync(executable, `#!/bin/sh\nexec ${quotedChrome} --use-mock-keychain "$@"\n`, { mode: 0o755 });
  return path.join(home, `${appName}.app`);
};

// A temp HOME with a browser app, and cleanup that stops every session it started
export const makeFixture = (t) => {
  const { home, socketDir, env } = makeHome();
  const app = makeBrowserApp(home);
  const fixture = {
    home,
    app,
    env,
    run: (args, options) => run(env, args, options),
    runOk: (args, options) => runOk(env, args, options),
    start: (name, args = []) => runOk(env, ["start", name, "--browser", app, ...args]),
    // Runs agent-browser in a session and returns its parsed --json data
    ab: async (name, args) => {
      const result = await runOk(env, [name, "--", "--json", ...args]);
      const parsed = JSON.parse(result.stdout);
      assert.ok(parsed.success, `${args.join(" ")}: ${result.stdout}`);
      return parsed.data;
    },
    session: (name) => JSON.parse(fs.readFileSync(path.join(home, ".br0wser", "sessions", `${name}.json`), "utf8")),
    cleanup: async () => {
      const sessions = path.join(home, ".br0wser", "sessions");
      for (const entry of fs.existsSync(sessions) ? fs.readdirSync(sessions) : []) {
        if (entry.endsWith(".json")) await run(env, ["stop", entry.slice(0, -5)]);
      }
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(socketDir, { recursive: true, force: true });
    },
  };
  t?.after(fixture.cleanup);
  return fixture;
};

export const frontmostApplication = async () => {
  const result = await execFileAsync("/usr/bin/osascript", ["-l", "JavaScript", "-e", `
ObjC.import("AppKit");
const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;
JSON.stringify({ pid: Number(app.processIdentifier), name: ObjC.unwrap(app.localizedName) });
`]);
  return JSON.parse(result.stdout);
};

export const requireInteractiveDesktop = async () => {
  const original = await frontmostApplication();
  assert.notEqual(original.name, "loginwindow", "Foreground checks require an unlocked macOS desktop");
  return original;
};

export const activateApplication = async (pid) => {
  await execFileAsync("/usr/bin/osascript", ["-l", "JavaScript", "-e", `
ObjC.import("AppKit");
function run(argv) {
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(argv[0]));
  if (!app.activateWithOptions(2)) throw new Error("Could not activate application " + argv[0]);
}
`, String(pid)]);
  await waitForFrontmost(pid);
};

export const waitForFrontmost = async (pid) => {
  const deadline = Date.now() + 5000;
  let current;
  do {
    current = await frontmostApplication();
    if (current.pid === pid) return;
    await delay(50);
  } while (Date.now() < deadline);
  assert.equal(current.pid, pid, `Expected pid ${pid} in front, found ${current.name} (pid ${current.pid})`);
};

// Samples the frontmost app without activating anything, so the user can keep working during the run
export const watchFrontmost = async (action) => {
  const observed = [];
  let finished = false;
  const monitor = (async () => {
    while (!finished) {
      observed.push(await frontmostApplication());
      await delay(50);
    }
  })();
  try {
    const result = await action();
    await delay(200);
    return { result, observed };
  } finally {
    finished = true;
    await monitor;
  }
};

export const assertNeverFrontmost = (observed, pids) => {
  assert.ok(observed.length > 0);
  assert.ok(observed.some((app) => app.name !== "loginwindow"), "The macOS desktop is locked, so focus can't be checked. Unlock it and run again");
  const hits = observed.filter((app) => pids.includes(app.pid));
  assert.deepEqual(hits, [], `A test browser (pid ${pids.join(", ")}) came to the front`);
};

export const withoutFrontmost = async (pids, action) => {
  const { result, observed } = await watchFrontmost(action);
  assertNeverFrontmost(observed, [pids].flat());
  return result;
};

const form = `<label>Name <input id="name"></label>
<button id="save" onclick="document.querySelector('#result').textContent = document.querySelector('#name').value">Save</button>
<p id="result">empty</p>`;

const pages = {
  "/form": `<!doctype html>
<title>Form fixture</title>
${form}`,
  "/links": `<!doctype html>
<title>Links fixture</title>
<a id="blank" href="/form?from=blank" target="_blank">Blank link</a>
<button id="open" onclick="window.open('/form?from=open')">Open window</button>
<button id="popup" onclick="window.open('/form?from=popup', 'oauth', 'popup,width=480,height=600')">Sign in popup</button>
${form}`,
};

export const startPageServer = async () => {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://fixture");
    if (url.pathname === "/cookie/set") {
      response.setHeader("Set-Cookie", "kept=yes; Max-Age=86400; Path=/");
      response.end("set");
      return;
    }
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(pages[url.pathname] ?? `<!doctype html><title>Fixture</title><p>${url.pathname}</p>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    }),
  };
};

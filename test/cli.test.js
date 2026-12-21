import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { checkArgs } from "../scripts/agent-browser.js";
import { makeHome, packageRoot, run } from "./helpers.js";

const version = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")).version;

test("help and version", async (t) => {
  const { env } = makeHome(t);
  const help = await run(env, ["--help"]);
  assert.equal(help.status, 0, help.stderr);
  for (const text of ["br0wser start <name>", "br0wser <name> -- <command>", "br0wser focus <name>", "--attach <port>", "install --skills <agents|claude|codex>"]) {
    assert.ok(help.stdout.includes(text), text);
  }
  for (const flag of ["--version", "-v"]) {
    const result = await run(env, [flag]);
    assert.equal(result.stdout.trim(), version);
  }
});

test("removed commands and options point to their replacements", async (t) => {
  const { env } = makeHome(t);
  const cases = [
    [["open", "https://example.com"], /br0wser start <name>, then br0wser <name> -- open <url>/],
    [["info"], /tab list/],
    [["goto", "https://example.com"], /-- open <url>/],
    [["click-text", "Save"], /find text/],
    [["screenshot"], /-- screenshot/],
    [["eval", "1"], /-- eval/],
    [["profile", "create", "x"], /br0wser start <name> creates the profile/],
    [["--profile", "x", "--chrome-port", "9223", "open"], /Sessions have names now/],
    [["--background", "open"], /Sessions have names now/],
  ];
  for (const [args, message] of cases) {
    const result = await run(env, args);
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stderr, message, args.join(" "));
  }
});

test("names are validated before anything is written", async (t) => {
  const { home, env } = makeHome(t);
  const cases = [
    [["start", "Bad"], /Invalid session name/],
    [["start", "-x"], /Invalid session name/],
    [["start", "a".repeat(33)], /Invalid session name/],
    [["start", "list"], /is a br0wser command/],
    [["start", "focus"], /is a br0wser command/],
    [["start", "toolong"], /too long for agent-browser's socket path/],
  ];
  const longSocketDir = path.join("/tmp", "x".repeat(80));
  for (const [args, message] of cases) {
    const result = await run({ ...env, AGENT_BROWSER_SOCKET_DIR: args[1] === "toolong" ? longSocketDir : env.AGENT_BROWSER_SOCKET_DIR }, args);
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stderr, message, args.join(" "));
  }
  assert.equal(fs.existsSync(path.join(home, ".br0wser")), false);
});

test("commands on a name that was never started fail without starting anything", async (t) => {
  const { home, env } = makeHome(t);
  for (const args of [["typo", "--", "open", "https://example.com"], ["focus", "typo"], ["stop", "typo"]]) {
    const result = await run(env, args);
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stderr, /No session named "typo". Start it with: br0wser start typo/);
  }
  assert.equal(fs.existsSync(path.join(home, ".br0wser", "profiles")), false);
  const list = await run(env, ["list"]);
  assert.match(list.stdout, /No sessions/);
});

test("start rejects bad options without registering the session", async (t) => {
  const { home, env } = makeHome(t);
  const sessionsDirectory = path.join(home, ".br0wser", "sessions");
  fs.mkdirSync(sessionsDirectory, { recursive: true });
  fs.writeFileSync(path.join(sessionsDirectory, "owner.json"), JSON.stringify({ name: "owner", userDataDir: path.join(home, "shared"), relayPort: 1 }));
  const cases = [
    [["start", "x", "--user-data-dir", path.join(home, "shared")], /Session "owner" already uses/],
    [["start", "x", "--user-data-dir", path.join(home, "Library", "Application Support", "Google", "Chrome")], /default profile folder/],
    [["start", "x", "--attach", "9222", "--user-data-dir", "/tmp/profile"], /--attach can't be combined/],
    [["start", "x", "--attach", "99999"], /Invalid port/],
    [["start", "x", "--port", "1"], /Unknown option: --port/],
    [["start", "x", "--user-data-dir"], /Missing value for --user-data-dir/],
    [["start", "x", "--browser", path.join(home, "missing.app")], /Browser not found/],
    [["start", "x", "--browser", "/bin/ls"], /isn't a browser app/],
  ];
  for (const [args, message] of cases) {
    const result = await run(env, args);
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stderr, message, args.join(" "));
  }
  assert.equal(fs.existsSync(path.join(home, ".br0wser", "sessions", "x.json")), false);
});

test("the passthrough refuses options and commands that leave the session's browser", () => {
  const denied = [
    ["--session", "other", "open", "x"],
    ["open", "x", "--session", "other"],
    ["--namespace", "x", "get", "url"],
    ["--cdp", "9222", "get", "url"],
    ["--cdp=9222", "get", "url"],
    ["--auto-connect", "get", "url"],
    ["-p", "browserbase", "open", "x"],
    ["--provider", "ios", "open", "x"],
    ["--engine", "firefox", "open", "x"],
    ["--headed", "open", "x"],
    ["--profile", "Default", "open", "x"],
    ["connect", "9222"],
    ["--json", "connect", "9222"],
    ["inspect"],
    ["install"],
    ["upgrade"],
    ["window", "new"],
    ["close", "--all"],
    ["quit", "--all"],
    ["fill", "@e1", "--session"],
    ["--restore", "open", "x"],
    ["--restore", "saved", "connect", "9222"],
    ["--session-name", "saved", "open", "x"],
    ["--json", "true", "connect", "9222"],
    ["--hide-scrollbars", "false", "window", "new"],
    ["--debug", "true", "inspect"],
    ["--json", "false", "close", "--all"],
    ["batch", "open https://example.com", "window new"],
    ["batch", "connect 9222"],
    ["batch", "--bail"],
    ["batch", "open https://example.com", "--", "connect 9222"],
  ];
  for (const args of denied) assert.throws(() => checkArgs(args), /isn't allowed/, args.join(" "));

  const allowed = [
    ["open", "https://example.com"],
    ["--json", "snapshot", "-i"],
    ["tab", "new", "https://example.com"],
    ["tab", "close", "t2"],
    ["close"],
    ["window"],
    ["fill", "@e1", "--", "--session"],
    ["eval", "--", "--cdp"],
    ["--screenshot-dir", "connect", "screenshot"],
    ["--json", "open", "true"],
    ["fill", "@e1", "false"],
    ["batch", "open https://example.com", "snapshot -i"],
    ["state", "load", "auth.json"],
    ["dashboard", "start"],
  ];
  for (const args of allowed) assert.doesNotThrow(() => checkArgs(args), args.join(" "));
});

test("a session lock left by a dead process or too long ago is taken over, and a live one waits", async (t) => {
  const { home } = makeHome(t);
  const sessionsDirectory = path.join(home, ".br0wser", "sessions");
  fs.mkdirSync(sessionsDirectory, { recursive: true });
  const lock = path.join(sessionsDirectory, "locked.lock");
  const exited = spawn(process.execPath, ["-e", ""]);
  await new Promise((resolve) => exited.on("exit", resolve));
  fs.writeFileSync(lock, String(exited.pid));

  // Runs in a child, since sessions.js reads HOME when it's called
  const tryLock = (timeout) => new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { withSessionLock } from ${JSON.stringify(path.join(packageRoot, "scripts", "sessions.js"))};
      try {
        await withSessionLock("locked", async () => console.log("acquired"), { timeout: ${timeout} });
      } catch (error) {
        console.log(error.message);
      }
    `], { env: { ...process.env, HOME: home } });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.on("exit", () => resolve(stdout.trim()));
  });

  assert.equal(await tryLock(2000), "acquired");
  assert.equal(fs.existsSync(lock), false);

  fs.writeFileSync(lock, String(process.pid));
  assert.match(await tryLock(300), new RegExp(`Timed out waiting for session "locked", which br0wser pid ${process.pid} is using`));
  assert.equal(fs.readFileSync(lock, "utf8"), String(process.pid));

  // A live pid on an hour-old lock belongs to some other process now
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(lock, hourAgo, hourAgo);
  assert.equal(await tryLock(2000), "acquired");
});

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { assertNeverFrontmost, delay, field, makeFixture, startPageServer, unsupportedReason, watchFrontmost } from "./helpers.js";

// These tests launch real Chrome windows behind the user's and only watch focus, so they can run while the user works
const skip = unsupportedReason;

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const startPages = async (t) => {
  const pages = await startPageServer();
  t.after(pages.close);
  return pages;
};

// Runs the action, then checks that no Chrome the action reported ever came to the front
const inBackground = async (action) => {
  const pids = new Set();
  const { result, observed } = await watchFrontmost(() => action((pid) => pids.add(pid)));
  assertNeverFrontmost(observed, [...pids]);
  return result;
};

const pageState = async (fixture, name) => (await fixture.ab(name, ["eval", "document.visibilityState + ' ' + document.hasFocus()"])).result;

const fillQuickly = async (fixture, name, value) => {
  const startedAt = Date.now();
  await fixture.ab(name, ["fill", "#name", value]);
  await fixture.ab(name, ["click", "#save"]);
  assert.equal((await fixture.ab(name, ["get", "text", "#result"])).text, value);
  // A hidden page took about 6 seconds per click
  assert.ok(Date.now() - startedAt < 3000, `Filling ${value} took ${Date.now() - startedAt}ms`);
};

const relayLog = (fixture, name) => fs.readFileSync(path.join(fixture.home, ".br0wser", "sessions", `${name}.relay.log`), "utf8");

test("a session starts in the background and agent-browser works in it", { skip }, async (t) => {
  const fixture = makeFixture(t);
  const pages = await startPages(t);
  await inBackground(async (watch) => {
    const started = await fixture.start("work");
    assert.equal(field(started.stdout, "status"), "started");
    const pid = Number(field(started.stdout, "chrome-pid"));
    watch(pid);
    const session = fixture.session("work");
    assert.equal(session.runtime.chromePid, pid);
    const devToolsPort = Number(fs.readFileSync(path.join(session.userDataDir, "DevToolsActivePort"), "utf8").split("\n")[0]);
    assert.equal(session.runtime.chromePort, devToolsPort);
    assert.equal(field(started.stdout, "endpoint"), `http://127.0.0.1:${session.relayPort}`);
    assert.equal(field(started.stdout, "profile"), path.join(fixture.home, ".br0wser", "profiles", "work"));

    await fixture.ab("work", ["open", `${pages.url}/form`]);
    await fixture.ab("work", ["fill", "#name", "hello"]);
    await fixture.ab("work", ["click", "#save"]);
    assert.equal((await fixture.ab("work", ["get", "text", "#result"])).text, "hello");
    assert.equal(await pageState(fixture, "work"), "visible true");

    const second = await fixture.ab("work", ["tab", "new", `${pages.url}/form?second`]);
    assert.equal(await pageState(fixture, "work"), "visible true");
    await fixture.ab("work", ["tab", "t1"]);
    assert.equal((await fixture.ab("work", ["get", "text", "#result"])).text, "hello");
    await fixture.ab("work", ["tab", "close", second.tabId]);

    const again = await fixture.start("work");
    assert.equal(field(again.stdout, "status"), "running");
    assert.equal(Number(field(again.stdout, "chrome-pid")), pid);
    assert.match((await fixture.runOk(["list"])).stdout, /^session=work status=running chrome-pid=\d+ .* relay=up$/m);
  });
});

test("pages a site opens itself stay visible, focused and fast", { skip }, async (t) => {
  const fixture = makeFixture(t);
  const pages = await startPages(t);
  await inBackground(async (watch) => {
    watch(Number(field((await fixture.start("popups")).stdout, "chrome-pid")));
    for (const [button, from] of [["#blank", "blank"], ["#open", "open"], ["#popup", "popup"]]) {
      await fixture.ab("popups", ["open", `${pages.url}/links`]);
      await fixture.ab("popups", ["click", button]);
      assert.equal((await fixture.ab("popups", ["get", "url"])).url, `${pages.url}/form?from=${from}`, button);
      assert.equal(await pageState(fixture, "popups"), "visible true", button);
      await fillQuickly(fixture, "popups", from);

      // The opener is behind the new page now, and only focus emulation keeps it visible
      await fixture.ab("popups", ["tab", "t1"]);
      assert.equal(await pageState(fixture, "popups"), "visible true", `opener of ${button}`);
      await fillQuickly(fixture, "popups", `opener of ${from}`);
      const { tabs } = await fixture.ab("popups", ["tab", "list"]);
      for (const tab of tabs.filter((candidate) => !candidate.active)) await fixture.ab("popups", ["tab", "close", tab.targetId]);
    }
  });
});

test("several sessions start at once, each with its own Chrome", { skip }, async (t) => {
  const fixture = makeFixture(t);
  const pages = await startPages(t);
  const names = ["slot-1", "slot-2", "slot-3", "slot-4", "slot-5"];
  await inBackground(async (watch) => {
    // slot-1 twice at once checks that the second start waits and reuses the first one's Chrome
    const results = await Promise.all([...names, "slot-1"].map((name) => fixture.start(name)));
    const pids = results.map((result) => Number(field(result.stdout, "chrome-pid")));
    pids.forEach(watch);
    assert.equal(new Set(pids.slice(0, 5)).size, 5);
    assert.equal(pids[5], pids[0]);
    assert.deepEqual(results.map((result) => field(result.stdout, "status")).sort(), ["running", "started", "started", "started", "started", "started"]);
    assert.equal(new Set(names.map((name) => fixture.session(name).relayPort)).size, 5);

    await Promise.all(names.map((name) => fixture.ab(name, ["open", `${pages.url}/form?${name}`])));
    await Promise.all(names.map(async (name) => {
      await fixture.ab(name, ["fill", "#name", name]);
      await fixture.ab(name, ["click", "#save"]);
    }));
    for (const name of names) {
      assert.equal((await fixture.ab(name, ["get", "text", "#result"])).text, name);
      assert.equal((await fixture.ab(name, ["get", "url"])).url, `${pages.url}/form?${name}`);
    }
  });
});

test("a Playwright client through the relay can't bring Chrome forward or quit it", { skip }, async (t) => {
  const fixture = makeFixture(t);
  const pages = await startPages(t);
  await inBackground(async (watch) => {
    const started = await fixture.start("script");
    const pid = Number(field(started.stdout, "chrome-pid"));
    watch(pid);
    const browser = await chromium.connectOverCDP(field(started.stdout, "endpoint"));
    const context = browser.contexts()[0];
    const page = await context.newPage();
    await page.goto(`${pages.url}/form`);
    await page.bringToFront();
    await page.fill("#name", "playwright");
    await page.click("#save");
    assert.equal(await page.textContent("#result"), "playwright");
    assert.deepEqual(await page.evaluate(() => [document.visibilityState, document.hasFocus()]), ["visible", true]);

    const session = await browser.newBrowserCDPSession();
    await session.send("Browser.close");
    await browser.close();
    await delay(500);
    assert.ok(isAlive(pid), "Browser.close through the relay quit Chrome");

    const { relayPort } = fixture.session("script");
    const response = await fetch(`http://127.0.0.1:${relayPort}/json/new?${pages.url}/form?http`, { method: "PUT" });
    const created = await response.json();
    assert.equal(created.webSocketDebuggerUrl, `ws://127.0.0.1:${relayPort}/devtools/page/${created.id}`);
    await fetch(`http://127.0.0.1:${relayPort}/json/activate/${created.id}`);
    const log = relayLog(fixture, "script");
    for (const blocked of ["Page.bringToFront", "Browser.close", "/json/activate"]) assert.match(log, new RegExp(`blocked ${blocked}`));
  });
});

test("logins survive stop and start, and Memory Saver stays off", { skip }, async (t) => {
  const fixture = makeFixture(t);
  const pages = await startPages(t);
  await inBackground(async (watch) => {
    const first = Number(field((await fixture.start("kept")).stdout, "chrome-pid"));
    watch(first);
    const { userDataDir } = fixture.session("kept");
    await fixture.ab("kept", ["open", `${pages.url}/cookie/set`]);

    const stopped = await fixture.runOk(["stop", "kept"]);
    assert.equal(field(stopped.stdout, "chrome"), "quit");
    assert.ok(!isAlive(first));
    // Chrome rewrites Local State when it quits, so this is Chrome keeping the setting
    const localState = JSON.parse(fs.readFileSync(path.join(userDataDir, "Local State"), "utf8"));
    assert.equal(localState.performance_tuning.high_efficiency_mode.state, 0);
    assert.equal(fixture.session("kept").runtime, null);
    assert.match((await fixture.runOk(["list"])).stdout, /^session=kept status=stopped .* relay=down$/m);

    // A command in a stopped session starts it again
    await fixture.ab("kept", ["open", `${pages.url}/form`]);
    const second = fixture.session("kept").runtime.chromePid;
    watch(second);
    assert.notEqual(second, first);
    assert.equal((await fixture.ab("kept", ["eval", "document.cookie"])).result, "kept=yes");
  });
});

test("a session recovers from a dead relay and a crashed Chrome", { skip }, async (t) => {
  const fixture = makeFixture(t);
  const pages = await startPages(t);
  await inBackground(async (watch) => {
    watch(Number(field((await fixture.start("tough")).stdout, "chrome-pid")));
    await fixture.ab("tough", ["open", `${pages.url}/links`]);

    const { relayPid } = fixture.session("tough").runtime;
    process.kill(relayPid, "SIGKILL");
    await delay(200);
    await fixture.ab("tough", ["click", "#blank"]);
    assert.notEqual(fixture.session("tough").runtime.relayPid, relayPid);
    // The new relay turns focus emulation back on for the opener, which is now behind the new page
    await fixture.ab("tough", ["tab", "t1"]);
    assert.equal(await pageState(fixture, "tough"), "visible true");

    const { chromePid } = fixture.session("tough").runtime;
    process.kill(chromePid, "SIGKILL");
    while (isAlive(chromePid)) await delay(50);
    // Chrome's lock now names a dead process
    assert.ok(fs.lstatSync(path.join(fixture.session("tough").userDataDir, "SingletonLock")).isSymbolicLink());
    const restarted = await fixture.start("tough");
    assert.equal(field(restarted.stdout, "status"), "started");
    watch(Number(field(restarted.stdout, "chrome-pid")));
    await fixture.ab("tough", ["open", `${pages.url}/form`]);
    assert.equal((await fixture.ab("tough", ["get", "url"])).url, `${pages.url}/form`);
  });
});

test("an attached session uses a running browser and leaves it running", { skip }, async (t) => {
  const fixture = makeFixture(t);
  const pages = await startPages(t);
  await inBackground(async (watch) => {
    const pid = Number(field((await fixture.start("owner")).stdout, "chrome-pid"));
    watch(pid);
    const { chromePort } = fixture.session("owner").runtime;

    const attached = await fixture.runOk(["start", "debug", "--attach", String(chromePort)]);
    assert.equal(field(attached.stdout, "attached-port"), String(chromePort));
    await fixture.ab("debug", ["open", `${pages.url}/form?attached`]);
    assert.equal((await fixture.ab("debug", ["get", "url"])).url, `${pages.url}/form?attached`);

    const stopped = await fixture.runOk(["stop", "debug"]);
    assert.equal(field(stopped.stdout, "chrome"), "left running");
    assert.ok(isAlive(pid));
  });
});

test("start adopts a Chrome that already has the profile open with a debugging port", { skip }, async (t) => {
  const fixture = makeFixture(t);
  const profile = path.join(fixture.home, "existing-profile");
  await inBackground(async (watch) => {
    // Like a Chrome that br0wser 0.1 launched
    spawn("/usr/bin/open", ["-g", "-n", "-a", fixture.app, "--args", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-startup-window", "--no-first-run"]);
    while (!fs.existsSync(path.join(profile, "DevToolsActivePort"))) await delay(100);
    const owner = Number(fs.readlinkSync(path.join(profile, "SingletonLock")).split("-").pop());
    watch(owner);

    const started = await fixture.start("old", ["--user-data-dir", profile]);
    assert.equal(field(started.stdout, "status"), "adopted");
    assert.equal(Number(field(started.stdout, "chrome-pid")), owner);
    await fixture.ab("old", ["open", "about:blank"]);
  });
});

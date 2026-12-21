import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";
import {
  activateApplication,
  field,
  frontmostApplication,
  makeFixture,
  pageState,
  requireInteractiveDesktop,
  startPageServer,
  unsupportedReason,
  waitForFrontmost,
  withoutFrontmost,
} from "./helpers.js";

// These tests bring Chrome forward on purpose. Run them with npm run test:focus while the desktop is free
test("focus brings the agent's page forward, and nothing after the handoff takes focus again", { skip: unsupportedReason }, async (t) => {
  const original = await requireInteractiveDesktop();
  const fixture = makeFixture(t);
  const pages = await startPageServer();
  t.after(async () => {
    await pages.close();
    await activateApplication(original.pid);
  });

  const started = await fixture.start("handoff");
  const pid = Number(field(started.stdout, "chrome-pid"));
  await fixture.ab("handoff", ["open", `${pages.url}/form?first`]);
  await fixture.ab("handoff", ["tab", "new", `${pages.url}/form?second`]);
  await fixture.ab("handoff", ["tab", "t1"]);

  const focused = await fixture.runOk(["focus", "handoff"]);
  assert.match(focused.stdout, /^focused=.*\/form\?first$/m);
  await waitForFrontmost(pid);

  await activateApplication(original.pid);
  const byUrl = await fixture.runOk(["focus", "handoff", "--page-url", "second"]);
  assert.match(byUrl.stdout, /^focused=.*\/form\?second$/m);
  await waitForFrontmost(pid);

  // Chrome has been in front now, which is when direct CDP clients start taking focus back
  await activateApplication(original.pid);
  await withoutFrontmost(pid, async () => {
    await fixture.ab("handoff", ["tab", "new", `${pages.url}/form?third`]);
    await fixture.ab("handoff", ["tab", "t2"]);
    await fixture.ab("handoff", ["tab", "t1"]);
    await fixture.ab("handoff", ["fill", "#name", "after handoff"]);
    await fixture.ab("handoff", ["click", "#save"]);
    assert.equal((await fixture.ab("handoff", ["get", "text", "#result"])).text, "after handoff");

    const browser = await chromium.connectOverCDP(field(started.stdout, "endpoint"));
    try {
      const page = await browser.contexts()[0].newPage();
      await page.goto(`${pages.url}/form?playwright`);
      await page.bringToFront();
      await page.click("#save");
    } finally {
      await browser.close();
    }
  });
});

const fillQuickly = async (fixture, name, value) => {
  const startedAt = Date.now();
  await fixture.ab(name, ["fill", "#name", value]);
  await fixture.ab(name, ["click", "#save"]);
  assert.equal((await fixture.ab(name, ["get", "text", "#result"])).text, value);
  // A hidden page took about 6 seconds per click
  assert.ok(Date.now() - startedAt < 3000, `Filling ${value} took ${Date.now() - startedAt}ms`);
};

// Chrome brings itself forward when a page opens a tab or window, which the relay can't stop
test("pages a site opens itself, and the opener behind them, stay visible and fast", { skip: unsupportedReason }, async (t) => {
  const original = await frontmostApplication();
  const fixture = makeFixture(t);
  const pages = await startPageServer();
  t.after(async () => {
    await pages.close();
    await activateApplication(original.pid);
  });

  await fixture.start("popups");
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

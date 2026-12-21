import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";
import {
  activateApplication,
  field,
  makeFixture,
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

    // Pages a site opens and window.focus() don't go through CDP, so the relay can't stop them
    await fixture.ab("handoff", ["open", `${pages.url}/links`]);
    for (const button of ["#blank", "#open", "#popup"]) {
      await fixture.ab("handoff", ["click", button]);
      await fixture.ab("handoff", ["tab", "t1"]);
    }
    // A click gives the page the user activation that window.focus() needs
    await fixture.ab("handoff", ["click", "#focus"]);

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

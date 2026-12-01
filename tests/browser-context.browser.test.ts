import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Browser } from "playwright-core";
import {
  createContext,
  launchBrowser,
  saveStorageState,
} from "../src/utils/browser.js";

const browserTests = process.env.ATLAS_BROWSER_TESTS === "1";
let browser: Browser;
let origin: string;
const server = createServer((_request, response) => {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.end('<input aria-label="Message"><button>Continue</button>');
});

before(async () => {
  if (!browserTests) return;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  origin = `http://127.0.0.1:${address.port}`;
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  if (server.listening) {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

test("Camoufox contexts keep Firefox identity, viewport and Indonesian settings", {
  skip: !browserTests,
}, async () => {
  const context = await createContext(browser);
  try {
    assert.equal(browser.browserType().name(), "firefox");
    const page = await context.newPage();
    const response = await page.goto(origin);
    assert.ok(response);
    assert.deepEqual(page.viewportSize(), { width: 1366, height: 768 });
    const identity = await page.evaluate(() => ({
      userAgent: navigator.userAgent,
      locale: navigator.language,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    }));
    assert.match(identity.userAgent, /Firefox\//);
    assert.doesNotMatch(identity.userAgent, /Chrome\//);
    assert.equal(
      (await response.request().allHeaders())["user-agent"],
      identity.userAgent,
    );
    assert.equal(identity.locale, "id-ID");
    assert.equal(identity.timezone, "Asia/Jakarta");
    await page.getByLabel("Message").fill("fixture only");
    await page.getByRole("button", { name: "Continue" }).click();
    assert.equal(await page.getByLabel("Message").inputValue(), "fixture only");
  } finally {
    await context.close();
  }
});

test("Camoufox keeps concurrent contexts isolated and restores JSON sessions", {
  skip: !browserTests,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "atlas-camoufox-session-"));
  const statePath = join(directory, "nested", "state.json");
  const first = await createContext(browser);
  const second = await createContext(browser, join(directory, "absent.json"));
  try {
    const [firstPage, secondPage] = await Promise.all([
      first.newPage(),
      second.newPage(),
    ]);
    await Promise.all([firstPage.goto(origin), secondPage.goto(origin)]);
    assert.equal(
      await firstPage.evaluate(() => navigator.userAgent),
      await secondPage.evaluate(() => navigator.userAgent),
    );
    await first.addCookies([
      { name: "fixture_session", value: "first", url: origin },
    ]);
    await firstPage.evaluate(() => {
      localStorage.setItem("fixture_account", "first");
    });
    assert.equal(await secondPage.evaluate(() => document.cookie), "");
    assert.equal(
      await secondPage.evaluate(() => localStorage.getItem("fixture_account")),
      null,
    );
    await saveStorageState(first, statePath);
    await first.close();
    // Closing one context must not invalidate another context's page.
    await secondPage.getByLabel("Message").fill("still alive");
    const restored = await createContext(browser, statePath);
    try {
      const restoredPage = await restored.newPage();
      await restoredPage.goto(origin);
      assert.equal(
        await restoredPage.evaluate(() => document.cookie),
        "fixture_session=first",
      );
      assert.equal(
        await restoredPage.evaluate(() =>
          localStorage.getItem("fixture_account"),
        ),
        "first",
      );
    } finally {
      await restored.close();
    }
  } finally {
    await first.close();
    await second.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

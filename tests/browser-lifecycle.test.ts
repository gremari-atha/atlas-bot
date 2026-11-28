import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { Browser, LaunchOptions } from "playwright";
import { sanitizeEmail } from "../src/modules/netflix/utils.js";
import { BrowserProcessManager } from "../src/utils/browser.js";

class FakeBrowser extends EventEmitter {
  connected = true;
  closeCalls = 0;

  isConnected(): boolean {
    return this.connected;
  }

  async close(): Promise<void> {
    this.closeCalls++;
    if (!this.connected) return;
    this.connected = false;
    this.emit("disconnected");
  }

  disconnect(): void {
    this.connected = false;
    this.emit("disconnected");
  }
}

test("concurrent browser requests share one Chromium launch", async () => {
  let launchCalls = 0;
  const browser = new FakeBrowser();
  const manager = new BrowserProcessManager(async (_options: LaunchOptions) => {
    launchCalls++;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return browser as unknown as Browser;
  });

  const browsers = await Promise.all(
    Array.from({ length: 20 }, () => manager.getBrowser()),
  );

  assert.equal(launchCalls, 1);
  assert.equal(new Set(browsers).size, 1);
  assert.equal(manager.getStatus().launchCount, 1);
});

test("browser launch always remains headless even when configured otherwise", async () => {
  let receivedOptions: LaunchOptions | undefined;
  const browser = new FakeBrowser();
  const manager = new BrowserProcessManager(async (options) => {
    receivedOptions = options;
    return browser as unknown as Browser;
  });

  await manager.getBrowser({ headless: false });

  assert.equal(receivedOptions?.headless, true);
  assert.equal(receivedOptions?.channel, "chrome");
  assert.deepEqual(receivedOptions?.args, [
    "--disable-blink-features=AutomationControlled",
    "--disable-features=IsolateOrigins,site-per-process",
  ]);
  assert.deepEqual(receivedOptions?.ignoreDefaultArgs, [
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-dev-shm-usage",
  ]);
});

test("browser launch preserves configured ignored arguments", async () => {
  let receivedOptions: LaunchOptions | undefined;
  const browser = new FakeBrowser();
  const manager = new BrowserProcessManager(async (options) => {
    receivedOptions = options;
    return browser as unknown as Browser;
  });

  await manager.getBrowser({ ignoreDefaultArgs: ["--custom-default-arg"] });

  assert.deepEqual(receivedOptions?.ignoreDefaultArgs, [
    "--custom-default-arg",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-dev-shm-usage",
  ]);
});

test("a stale browser disconnect cannot clear the active generation", async () => {
  const first = new FakeBrowser();
  const second = new FakeBrowser();
  const browsers = [first, second];
  const manager = new BrowserProcessManager(async () => {
    const browser = browsers.shift();
    assert.ok(browser);
    return browser as unknown as Browser;
  });

  await manager.getBrowser();
  first.disconnect();
  await manager.getBrowser();
  first.emit("disconnected");

  assert.equal(manager.getStatus().connected, true);
  assert.equal(manager.getStatus().generation, 2);
  assert.equal(manager.getStatus().disconnectCount, 1);
});

test("an unstable browser disconnect applies relaunch backoff", async () => {
  const first = new FakeBrowser();
  const manager = new BrowserProcessManager(
    async () => first as unknown as Browser,
  );

  await manager.getBrowser();
  first.disconnect();

  assert.equal(manager.getStatus().launchFailureCount, 1);
  assert.ok(manager.getStatus().nextLaunchDelayMs > 0);
});

test("closing during an in-flight launch rejects and closes the late browser", async () => {
  let resolveLaunch: ((browser: Browser) => void) | undefined;
  const lateBrowser = new FakeBrowser();
  const manager = new BrowserProcessManager(
    () =>
      new Promise<Browser>((resolve) => {
        resolveLaunch = resolve;
      }),
  );

  const launch = manager.getBrowser();
  const close = manager.close();
  resolveLaunch?.(lateBrowser as unknown as Browser);

  await assert.rejects(launch, /superseded/);
  await close;
  assert.equal(lateBrowser.closeCalls, 1);
  assert.equal(manager.getStatus().connected, false);
});

test("Netflix session keys are stable, private, and avoid legacy collisions", () => {
  const first = sanitizeEmail("a.b@example.com");
  const second = sanitizeEmail("a@b.example.com");

  assert.equal(first, sanitizeEmail("A.B@example.com"));
  assert.notEqual(first, second);
  assert.equal(first.length, 64);
  assert.equal(first.includes("example"), false);
});

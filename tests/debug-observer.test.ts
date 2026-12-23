import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { BrowserContext } from "playwright-core";
import {
  getDebugObserverUrl,
  isDebugObserverEnabled,
  registerDebugContext,
  startDebugObserver,
  stopDebugObserver,
} from "../src/core/DebugObserver.js";

class FakeFrame {
  constructor(private readonly page: FakePage) {}
  url(): string {
    return this.page.urlValue;
  }
  name(): string {
    return "";
  }
}

class FakePage extends EventEmitter {
  urlValue = "https://example.test/start";
  closed = false;
  readonly main: FakeFrame;

  constructor() {
    super();
    this.main = new FakeFrame(this);
  }

  url(): string {
    return this.urlValue;
  }
  isClosed(): boolean {
    return this.closed;
  }
  async title(): Promise<string> {
    return "Fake Debug Page";
  }
  mainFrame(): FakeFrame {
    return this.main;
  }
  frames(): FakeFrame[] {
    return [this.main];
  }
  async evaluate(_fn: unknown, _arg?: unknown): Promise<unknown> {
    return {
      url: this.urlValue,
      title: "Fake Debug Page",
      readyState: "complete",
      viewport: { width: 1366, height: 768, dpr: 1 },
      scroll: { x: 0, y: 0 },
      activeElement: null,
      bodyText: "halaman uji debug observer",
      inputs: [
        {
          tag: "INPUT",
          type: "text",
          name: "otp",
          id: "",
          placeholder: "Kode verifikasi (OTP)",
          ariaLabel: "",
          valueLength: 0,
          disabled: false,
          readOnly: false,
          visible: true,
        },
      ],
      buttons: [
        {
          tag: "BUTTON",
          text: "Verifikasi",
          ariaLabel: "",
          type: "",
          disabled: false,
          href: "",
          className: "",
        },
      ],
      dialogs: [],
      alerts: [],
      iframes: [],
      captcha: { modalOpen: false, pathCaptcha: false },
      html: "<html></html>",
    };
  }
  async screenshot(_options?: unknown): Promise<Buffer> {
    return Buffer.from("fake-jpeg-image");
  }
}

class FakeContext extends EventEmitter {
  constructor(private readonly fakePage: FakePage) {
    super();
  }
  pages(): FakePage[] {
    return [this.fakePage];
  }
}

const silentLogger = {
  info() {},
  warn() {},
  error() {},
};

test("debug observer is disabled by default and read-only when enabled", async () => {
  const originalView = process.env.ATLAS_DEBUG_VIEW;
  const originalPort = process.env.ATLAS_DEBUG_PORT;
  try {
    delete process.env.ATLAS_DEBUG_VIEW;
    delete process.env.ATLAS_DEBUG_PORT;
    assert.equal(isDebugObserverEnabled(), false);
    await startDebugObserver(silentLogger);
    assert.equal(getDebugObserverUrl(), null);

    process.env.ATLAS_DEBUG_VIEW = "1";
    process.env.ATLAS_DEBUG_PORT = "0";
    assert.equal(isDebugObserverEnabled(), true);
    await startDebugObserver(silentLogger);
    const baseUrl = getDebugObserverUrl();
    assert.ok(baseUrl, "observer URL should be available");

    const page = new FakePage();
    const context = new FakeContext(page);
    registerDebugContext(context as unknown as BrowserContext, {
      instanceId: "shopee-subaccount-1",
      contextName: "shopee",
    });

    page.urlValue = "https://seller.shopee.co.id/portal/shop";
    page.emit("framenavigated", page.mainFrame());

    const health = await (await fetch(`${baseUrl}api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.readOnly, true);
    assert.equal(health.pagesAlive, 1);

    const pagesPayload = await (await fetch(`${baseUrl}api/pages`)).json();
    assert.equal(pagesPayload.pages.length, 1);
    const summary = pagesPayload.pages[0];
    assert.equal(summary.instanceId, "shopee-subaccount-1");
    assert.equal(summary.contextName, "shopee");
    assert.equal(summary.title, "Fake Debug Page");
    assert.equal(summary.url, "https://seller.shopee.co.id/portal/shop");
    assert.equal(summary.closed, false);

    const domResponse = await fetch(`${baseUrl}api/pages/${summary.id}/dom`);
    assert.equal(domResponse.status, 200);
    const dom = await domResponse.json();
    assert.equal(dom.ok, true);
    assert.equal(dom.bodyText, "halaman uji debug observer");
    assert.equal(
      dom.visibleInputs?.[0]?.placeholder ?? dom.inputs?.[0]?.placeholder,
      "Kode verifikasi (OTP)",
    );
    assert.equal(dom.buttons[0].text, "Verifikasi");
    assert.equal(dom.frames[0].url, "https://seller.shopee.co.id/portal/shop");

    const shotResponse = await fetch(
      `${baseUrl}api/pages/${summary.id}/screenshot.jpg`,
    );
    assert.equal(shotResponse.status, 200);
    assert.equal(shotResponse.headers.get("content-type"), "image/jpeg");
    assert.equal(await shotResponse.text(), "fake-jpeg-image");

    const events = await (await fetch(`${baseUrl}api/events?limit=50`)).json();
    const types = events.events.map((event: { type: string }) => event.type);
    assert.ok(types.includes("page-created"));
    assert.ok(types.includes("navigated"));

    const postResponse = await fetch(
      `${baseUrl}api/pages/${summary.id}/screenshot.jpg`,
      {
        method: "POST",
      },
    );
    assert.equal(postResponse.status, 405);

    page.closed = true;
    page.emit("close");
    const closedShot = await fetch(
      `${baseUrl}api/pages/${summary.id}/screenshot.jpg`,
    );
    assert.equal(closedShot.status, 410);
    const closedDom = await fetch(`${baseUrl}api/pages/${summary.id}/dom`);
    assert.equal(closedDom.status, 410);
    const closedPages = await (
      await fetch(`${baseUrl}api/pages?includeClosed=1`)
    ).json();
    assert.equal(closedPages.pages.length, 1);
    assert.equal(closedPages.pages[0].closed, true);
    const closedHealth = await (await fetch(`${baseUrl}api/health`)).json();
    assert.equal(closedHealth.pagesAlive, 0);
  } finally {
    await stopDebugObserver();
    if (originalView === undefined) delete process.env.ATLAS_DEBUG_VIEW;
    else process.env.ATLAS_DEBUG_VIEW = originalView;
    if (originalPort === undefined) delete process.env.ATLAS_DEBUG_PORT;
    else process.env.ATLAS_DEBUG_PORT = originalPort;
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { AttentionService } from "../src/core/AttentionService.js";
import { EventBus } from "../src/core/EventBus.js";
import type { Logger } from "../src/core/Logger.js";
import { LiveAssistController } from "../src/modules/shopee-subaccount/helpers/live-assist.helper.js";

const logger = {
  child() {
    return logger;
  },
  debug() {},
  info() {},
  warn() {},
  error() {},
} as unknown as Logger;

function fakePage(
  options: {
    screenshotBytes?: (quality: number) => number;
    mouseMoveDelayMs?: number;
  } = {},
) {
  const mouseEvents: string[] = [];
  const keyboardEvents: string[] = [];
  const page = {
    url: () => "https://seller.shopee.co.id/portal/shop",
    frames: () => [],
    viewportSize: () => ({ width: 1366, height: 768 }),
    locator: () => ({
      first() {
        return this;
      },
      last() {
        return this;
      },
      isVisible: async () => false,
      textContent: async () => "",
    }),
    evaluate: async (fn: (...args: any[]) => any) => {
      const source = String(fn);
      if (source.includes("innerWidth")) {
        return { width: 1366, height: 768, dpr: 1 };
      }
      if (source.includes("sfu-captcha-modal")) {
        return options.captchaVisible === true;
      }
      return false;
    },
    screenshot: async ({ quality = 58 }: { quality?: number } = {}) => {
      const size =
        options.screenshotBytes?.(quality) ?? Math.round(quality * 800);
      return Buffer.alloc(size, 1);
    },
    mouse: {
      move: async (x: number, y: number) => {
        if (options.mouseMoveDelayMs) {
          await flush(options.mouseMoveDelayMs);
        }
        mouseEvents.push(`move:${x.toFixed(0)},${y.toFixed(0)}`);
      },
      down: async () => {
        mouseEvents.push("down");
      },
      up: async () => {
        mouseEvents.push("up");
      },
      click: async () => {
        mouseEvents.push("click");
      },
      wheel: async (dx: number, dy: number) => {
        mouseEvents.push(`wheel:${dx},${dy}`);
      },
    },
    keyboard: {
      down: async (key: string) => {
        keyboardEvents.push(`down:${key}`);
      },
      up: async (key: string) => {
        keyboardEvents.push(`up:${key}`);
      },
      press: async (key: string) => {
        keyboardEvents.push(`press:${key}`);
      },
      type: async (text: string) => {
        keyboardEvents.push(`type:${text}`);
      },
    },
  };
  return { page: page as never, mouseEvents, keyboardEvents };
}

function createController(configOverrides: Record<string, unknown> = {}) {
  const eventBus = new EventBus();
  const attention = new AttentionService(eventBus, logger);
  attention.setConnected(true);
  const sent: Array<{ event: string; data: Record<string, unknown> }> = [];
  eventBus.on(
    "socket:send",
    (message: { event: string; data: Record<string, unknown> }) => {
      sent.push(message);
    },
  );
  let pauseCount = 0;
  let releaseCount = 0;
  const controller = new LiveAssistController({
    eventBus,
    attention,
    logger,
    instanceId: "shopee-1",
    config: {
      live_assist_enabled: true,
      live_assist_timeout_seconds: 5,
      live_assist_fps: 4,
      live_assist_jpeg_quality: 58,
      live_assist_max_frame_kb: 50,
      ...configOverrides,
    },
    pauseInstance: () => {
      pauseCount++;
      return () => {
        releaseCount++;
      };
    },
  });
  return {
    eventBus,
    attention,
    sent,
    controller,
    counts: () => ({ pauseCount, releaseCount }),
  };
}

const flush = async (ms = 50) =>
  new Promise((resolve) => setTimeout(resolve, ms));

test("Live Assist creates live_assist request, pauses instance, streams adaptive frames, relays input and resolves manually", async () => {
  const harness = createController();
  const { page, mouseEvents, keyboardEvents } = fakePage({
    captchaVisible: true,
  });
  const signal = new AbortController().signal;
  const run = harness.controller.run(
    page,
    {
      pageLabel: "order-discovery:bluepinkstore",
      shopUsername: "bluepinkstore",
    },
    "modal",
    signal,
  );
  await flush(5);
  assert.equal(harness.counts().pauseCount, 1);
  const create = harness.sent.find(
    (message) => message.event === "bot:attention-create",
  );
  assert.equal(create?.data.kind, "live_assist");
  assert.equal(
    (create?.data.payload as Record<string, unknown>).shopUsername,
    "bluepinkstore",
  );
  const requestId = String(create?.data.id);

  harness.eventBus.emit("live-assist:join", { requestId });
  await flush(150);
  const frames = harness.sent.filter(
    (message) => message.event === "live-assist:frame",
  );
  assert.ok(frames.length >= 1, "expected at least one frame");
  const firstFrame = frames[0].data as Record<string, unknown>;
  assert.equal(firstFrame.requestId, requestId);
  assert.equal(firstFrame.width, 1366);
  assert.equal(firstFrame.height, 768);
  assert.equal(firstFrame.dpr, 1);
  assert.equal(firstFrame.page, "order-discovery:bluepinkstore");
  assert.ok(typeof firstFrame.data === "string" && firstFrame.data.length > 0);
  // Adaptive quality kept serialized frame under the configured max frame size.
  for (const frame of frames) {
    const serialized = Buffer.byteLength(
      JSON.stringify({ event: "live-assist:frame", data: frame.data }),
    );
    assert.ok(serialized <= 50 * 1024, `frame too large: ${serialized}`);
  }
  const processingState = harness.sent.find(
    (message) =>
      message.event === "live-assist:state" &&
      message.data.requestId === requestId &&
      message.data.status === "processing",
  );
  assert.ok(processingState);

  harness.eventBus.emit("live-assist:input", {
    requestId,
    type: "mouseDown",
    x: 683,
    y: 384,
    button: 0,
  });
  harness.eventBus.emit("live-assist:input", {
    requestId,
    type: "type",
    text: "abc",
  });
  harness.eventBus.emit("live-assist:input", {
    requestId,
    type: "wheel",
    x: 10,
    y: 20,
    deltaY: 120,
  });
  await flush(120);
  assert.ok(mouseEvents.includes("move:683,384"));
  assert.ok(mouseEvents.includes("down"));
  assert.ok(mouseEvents.includes("wheel:0,120"));
  assert.ok(keyboardEvents.includes("type:abc"));

  // Viewer leaves: stream stops, request returns pending, bot remains paused.
  harness.eventBus.emit("live-assist:leave", { requestId });
  await flush(30);
  const pendingState = harness.sent.find(
    (message) =>
      message.event === "live-assist:state" &&
      message.data.requestId === requestId &&
      message.data.status === "pending",
  );
  assert.ok(pendingState);
  const frameCountAfterLeave = harness.sent.filter(
    (message) => message.event === "live-assist:frame",
  ).length;
  await flush(300);
  assert.equal(
    harness.sent.filter((message) => message.event === "live-assist:frame")
      .length,
    frameCountAfterLeave,
  );
  assert.equal(harness.counts().releaseCount, 0);

  harness.eventBus.emit("live-assist:finish", { requestId });
  const outcome = await run;
  assert.equal(outcome, "forced");
  assert.equal(harness.counts().releaseCount, 1);
  const resolved = harness.sent.find(
    (message) =>
      message.event === "bot:attention-update" &&
      message.data.id === requestId &&
      message.data.status === "resolved" &&
      message.data.resolvedBy === "manual",
  );
  assert.ok(resolved);
  assert.equal(harness.controller.active, false);
  assert.equal(harness.controller.requestId, null);
  assert.deepEqual(harness.attention.getActiveIds(), []);
  assert.equal(harness.eventBus.listenerCount("live-assist:input"), 0);
  assert.equal(harness.eventBus.listenerCount("live-assist:join"), 0);
  assert.equal(harness.eventBus.listenerCount("live-assist:leave"), 0);
});

test("Live Assist dispose stops active run, releases pause and removes listeners", async () => {
  const harness = createController();
  const { page } = fakePage({ captchaVisible: true });
  const run = harness.controller.run(
    page,
    { pageLabel: "login" },
    "modal",
    new AbortController().signal,
  );
  await flush(5);
  const requestId = String(
    harness.sent.find((message) => message.event === "bot:attention-create")
      ?.data.id,
  );
  harness.eventBus.emit("live-assist:join", { requestId });
  await flush(20);
  assert.equal(harness.controller.active, true);
  assert.equal(harness.attention.getActiveIds().length, 1);

  harness.controller.dispose();
  assert.equal(await run, "aborted");
  assert.equal(harness.controller.active, false);
  assert.equal(harness.controller.requestId, null);
  assert.equal(harness.counts().releaseCount, 1);
  assert.deepEqual(harness.attention.getActiveIds(), []);
  assert.equal(harness.eventBus.listenerCount("live-assist:input"), 0);
  assert.equal(harness.eventBus.listenerCount("live-assist:join"), 0);
});

test("Live Assist coalesces queued mouse moves and typing so input does not lag behind", async () => {
  const harness = createController();
  const { page, mouseEvents, keyboardEvents } = fakePage({
    captchaVisible: true,
    mouseMoveDelayMs: 5,
  });
  const run = harness.controller.run(
    page,
    { pageLabel: "auto-reply" },
    "modal",
    new AbortController().signal,
  );
  await flush(5);
  const requestId = String(
    harness.sent.find((message) => message.event === "bot:attention-create")
      ?.data.id,
  );
  harness.eventBus.emit("live-assist:join", { requestId });
  await flush(20);

  const started = Date.now();
  harness.eventBus.emit("live-assist:input", {
    requestId,
    type: "mouseDown",
    x: 1,
    y: 1,
    button: 0,
  });
  for (let i = 2; i <= 40; i++) {
    harness.eventBus.emit("live-assist:input", {
      requestId,
      type: "mouseMove",
      x: i,
      y: i,
    });
  }
  harness.eventBus.emit("live-assist:input", {
    requestId,
    type: "mouseUp",
    x: 40,
    y: 40,
    button: 0,
  });
  const waitUntil = async (predicate: () => boolean) => {
    const deadline = Date.now() + 600;
    while (!predicate() && Date.now() < deadline) await flush(5);
    assert.equal(predicate(), true);
  };
  await waitUntil(() => mouseEvents.includes("up"));
  assert.ok(
    Date.now() - started < 500,
    "coalesced drag should finish quickly even with slow mouse commands",
  );
  assert.deepEqual(mouseEvents, [
    "move:1,1",
    "down",
    "move:40,40",
    "move:40,40",
    "up",
  ]);
  assert.ok(mouseEvents.indexOf("down") < mouseEvents.indexOf("up"));

  harness.eventBus.emit("live-assist:input", {
    requestId,
    type: "type",
    text: "a",
  });
  harness.eventBus.emit("live-assist:input", {
    requestId,
    type: "type",
    text: "b",
  });
  harness.eventBus.emit("live-assist:input", {
    requestId,
    type: "type",
    text: "c",
  });
  await waitUntil(() => keyboardEvents.includes("type:bc"));
  assert.ok(keyboardEvents.includes("type:a"));
  assert.ok(keyboardEvents.includes("type:bc"));

  harness.eventBus.emit("live-assist:cancel", { requestId });
  assert.equal(await run, "cancelled");
});

test("Live Assist guard drops oversized frames at minimum quality and emits warning state", async () => {
  const harness = createController({ live_assist_max_frame_kb: 20 });
  const { page } = fakePage({
    screenshotBytes: () => 90 * 1024,
    captchaVisible: true,
  });
  const run = harness.controller.run(
    page,
    { pageLabel: "auto-reply" },
    "modal",
    new AbortController().signal,
  );
  await flush(5);
  const requestId = String(
    harness.sent.find((m) => m.event === "bot:attention-create")?.data.id,
  );
  harness.eventBus.emit("live-assist:join", { requestId });
  await flush(200);
  const frames = harness.sent.filter(
    (message) => message.event === "live-assist:frame",
  );
  assert.equal(frames.length, 0);
  assert.ok(
    harness.sent.some(
      (message) =>
        message.event === "live-assist:state" &&
        message.data.requestId === requestId &&
        message.data.warning === "frame_too_large",
    ),
  );
  harness.eventBus.emit("live-assist:cancel", { requestId });
  assert.equal(await run, "cancelled");
  assert.equal(harness.counts().releaseCount, 1);
});

test("Live Assist cancels on timeout and auto-resolves when captcha disappears", async () => {
  const timeoutHarness = createController({
    live_assist_timeout_seconds: 0.25,
  });
  const timeoutRun = timeoutHarness.controller.run(
    fakePage({ captchaVisible: true }).page,
    { pageLabel: "login" },
    "page",
    new AbortController().signal,
  );
  assert.equal(await timeoutRun, "expired");
  assert.equal(timeoutHarness.counts().releaseCount, 1);
  const requestId = String(
    timeoutHarness.sent.find((m) => m.event === "bot:attention-create")?.data
      .id,
  );
  assert.ok(
    timeoutHarness.sent.some(
      (message) =>
        message.event === "bot:attention-update" &&
        message.data.id === requestId &&
        message.data.status === "expired",
    ),
  );

  const autoHarness = createController();
  const autoRun = autoHarness.controller.run(
    fakePage().page,
    { pageLabel: "processOrder:123", orderId: "123" },
    "modal",
    new AbortController().signal,
  );
  assert.equal(await autoRun, "resolved");
  assert.equal(autoHarness.counts().releaseCount, 1);
  const autoId = String(
    autoHarness.sent.find((m) => m.event === "bot:attention-create")?.data.id,
  );
  const update = autoHarness.sent.find(
    (message) =>
      message.event === "bot:attention-update" &&
      message.data.id === autoId &&
      message.data.status === "resolved",
  );
  assert.equal(update?.data.resolvedBy, "bot");
});

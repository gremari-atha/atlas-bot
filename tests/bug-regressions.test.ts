import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { BrowserContext, Page } from "playwright-core";
import { BaseModule } from "../src/core/BaseModule.js";
import { Database } from "../src/core/Database.js";
import { EventBus } from "../src/core/EventBus.js";
import type { Logger } from "../src/core/Logger.js";
import { TaskManager } from "../src/core/TaskManager.js";
import {
  canSendAutoReply,
  saveOrUpdateLastChat,
} from "../src/modules/shopee-order/helpers/db.helper.js";
import { ShopeeOrderModule } from "../src/modules/shopee-order/ShopeeOrderModule.js";
import type { AppConfig } from "../src/types/config.type.js";
import type { Task } from "../src/types/task.type.js";
import { validateApiUrl } from "../src/utils/api-url.js";

const logger = {
  child() {
    return this;
  },
  debug() {},
  info() {},
  warn() {},
  error() {},
} as unknown as Logger;

function config(modules = [{ module: "test", name: "module-a" }]): AppConfig {
  return {
    app: {
      name: "test-bot",
      api_url: "https://example.test/",
      max_concurrent_tasks: 1,
      task_timeout_ms: 1000,
    },
    api: { api_key: "test" },
    connector: { enabled: false },
    logger: { level: "error" },
    modules,
  };
}

class RegressionModule extends BaseModule {
  calls = 0;
  focusedBeforeCall = false;
  focusState: (() => boolean) | undefined;

  async setupSchema(): Promise<void> {}
  async init(): Promise<void> {
    this.setRunning(true);
  }
  async stop(): Promise<void> {
    await this.cleanup();
  }
  async processTask(_task: Task): Promise<void> {
    this.calls++;
  }
  async focusedTask(_task: Task): Promise<void> {
    this.focusedBeforeCall = this.focusState?.() ?? false;
  }
  waitForEvent<T>(
    eventName: string,
    onReconnect: () => Promise<{ eventName: string }>,
    taskId?: string,
    timeout = 1000,
  ): Promise<T> {
    return this.waitForSocketEvent<T>(eventName, timeout, taskId, onReconnect);
  }
}

function createHarness(modules?: AppConfig["modules"]) {
  const directory = mkdtempSync(join(tmpdir(), "atlas-bot-regression-"));
  const db = new Database(join(directory, "database.sqlite"));
  db.initSystemTables();
  const eventBus = new EventBus();
  const manager = new TaskManager(
    config(modules),
    db,
    logger,
    eventBus,
    { apiKey: "test" },
    "https://example.test/",
  );
  const module = new RegressionModule(
    {
      db,
      logger,
      eventBus,
      taskManager: manager,
      apiBaseUrl: "https://example.test/",
      authCredentials: { apiKey: "test" },
    },
    "module-a",
    { module: "test", name: "module-a" },
  );
  manager.registerModule("module-a", module, "test");
  return {
    db,
    eventBus,
    manager,
    module,
    cleanup() {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test("API URLs preserve path prefixes during relative resolution", () => {
  assert.equal(validateApiUrl("https://example.test"), "https://example.test/");
  assert.equal(
    validateApiUrl("https://example.test/api"),
    "https://example.test/api/",
  );
  assert.equal(
    new URL("transaction", validateApiUrl("https://example.test/api")).href,
    "https://example.test/api/transaction",
  );
});

test("self-stopped modules cannot execute later queued tasks", async () => {
  const harness = createHarness();
  try {
    await harness.module.init();
    await harness.manager.start();
    await harness.manager.requestModuleStop("module-a", "fatal auth failure");
    assert.equal(harness.manager.getModule("module-a"), undefined);
    harness.manager.enqueueTask({
      id: "after-stop",
      moduleInstanceId: "module-a",
      type: "processTask",
    });
    await (
      harness.manager as unknown as { processTasks(): Promise<void> }
    ).processTasks();
    assert.equal(harness.module.calls, 0);
    assert.equal(
      harness.db.get<{ status: string }>(
        "SELECT status FROM sys_tasks WHERE id = 'after-stop'",
      )?.status,
      "FAILED",
    );
  } finally {
    await harness.manager.stop();
    harness.cleanup();
  }
});

test("headless task execution does not focus desktop pages", async () => {
  const harness = createHarness();
  let focused = false;
  const closedPage = {
    isClosed: () => true,
  } as unknown as Page;
  const livePage = {
    isClosed: () => false,
    bringToFront: async () => {
      focused = true;
    },
  } as unknown as Page;
  const context = {
    pages: () => [closedPage, livePage],
  } as unknown as BrowserContext;
  try {
    harness.module.focusState = () => focused;
    harness.module.setBrowserContext(context);
    const task = {
      id: "focus-task",
      moduleInstanceId: "module-a",
      type: "focusedTask",
      source: "INTERNAL",
      payload: {},
      status: "RUNNING",
      executeAt: new Date(),
      createdAt: new Date(),
      maxRetries: 0,
      retryCount: 0,
      signal: new AbortController().signal,
    } as Task;

    await harness.module.executeTaskMethod(task);

    assert.equal(focused, false);
    assert.equal(harness.module.focusedBeforeCall, false);
  } finally {
    harness.cleanup();
  }
});

test("socket waiters rebind to a replacement event after reconnect", async () => {
  const harness = createHarness();
  try {
    const waiter = harness.module.waitForEvent<string>(
      "old-event",
      async () => ({
        eventName: "new-event",
      }),
    );
    harness.eventBus.emit("socket:status", {
      clientId: "client",
      isConnected: true,
    });
    await new Promise((resolve) => setImmediate(resolve));
    harness.eventBus.emit("new-event", "delivered");
    assert.equal(await waiter, "delivered");
  } finally {
    harness.cleanup();
  }
});

for (const outcome of ["success", "abort", "timeout"] as const) {
  test(`socket waiter cleanup survives a late reconnect after ${outcome}`, async (t) => {
    const harness = createHarness();
    const controller = new AbortController();
    t.mock.method(harness.manager, "getTaskSignal", () => controller.signal);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const clearTimer = t.mock.method(globalThis, "clearTimeout");
    let finishReconnect!: (value: { eventName: string }) => void;
    const reconnect = new Promise<{ eventName: string }>((resolve) => {
      finishReconnect = resolve;
    });
    try {
      const waiter = harness.module.waitForEvent<string>(
        "old-event",
        () => reconnect,
        "task-1",
      );
      assert.equal(getEventListeners(controller.signal, "abort").length, 1);
      const result =
        outcome === "success"
          ? waiter.then((value) => assert.equal(value, "delivered"))
          : assert.rejects(
              waiter,
              outcome === "abort" ? /cancelled/ : /timeout/,
            );
      harness.eventBus.emit("socket:status", {
        clientId: "client",
        isConnected: true,
      });
      if (outcome === "success")
        harness.eventBus.emit("old-event", "delivered");
      if (outcome === "abort") controller.abort(new Error("cancelled"));
      if (outcome === "timeout") t.mock.timers.tick(1000);
      await result;
      finishReconnect({ eventName: "new-event" });
      await new Promise((resolve) => setImmediate(resolve));

      assert.equal(harness.eventBus.listenerCount("old-event"), 0);
      assert.equal(harness.eventBus.listenerCount("new-event"), 0);
      assert.equal(harness.eventBus.listenerCount("socket:status"), 1);
      assert.equal(getEventListeners(controller.signal, "abort").length, 0);
      assert.equal(clearTimer.mock.callCount(), 1);
    } finally {
      harness.cleanup();
    }
  });
}

test("socket waiter removes resources when reconnect fails", async (t) => {
  const harness = createHarness();
  const controller = new AbortController();
  t.mock.method(harness.manager, "getTaskSignal", () => controller.signal);
  const clearTimer = t.mock.method(globalThis, "clearTimeout");
  try {
    const waiter = harness.module.waitForEvent(
      "old-event",
      async () => {
        throw new Error("reconnect failed");
      },
      "task-1",
    );
    const rejected = assert.rejects(waiter, /reconnect failed/);
    harness.eventBus.emit("socket:status", {
      clientId: "client",
      isConnected: true,
    });
    await rejected;
    assert.equal(harness.eventBus.listenerCount("old-event"), 0);
    assert.equal(harness.eventBus.listenerCount("socket:status"), 1);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    assert.equal(clearTimer.mock.callCount(), 1);
  } finally {
    harness.cleanup();
  }
});

test("already aborted socket waiter installs no listeners or timer", async (t) => {
  const harness = createHarness();
  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  t.mock.method(harness.manager, "getTaskSignal", () => controller.signal);
  const timer = t.mock.method(globalThis, "setTimeout");
  try {
    await assert.rejects(
      harness.module.waitForEvent(
        "event",
        async () => ({ eventName: "new" }),
        "task-1",
      ),
      /cancelled/,
    );
    assert.equal(harness.eventBus.listenerCount("event"), 0);
    assert.equal(harness.eventBus.listenerCount("socket:status"), 1);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    assert.equal(timer.mock.callCount(), 0);
  } finally {
    harness.cleanup();
  }
});

test("concurrent module cleanup closes owned contexts once without closing the browser", async (t) => {
  const harness = createHarness();
  let closeCalls = 0;
  const context = {
    close: async () => {
      closeCalls++;
    },
  } as unknown as BrowserContext;
  t.mock.method(harness.module, "saveAllSessions", async () => {});
  try {
    harness.module.setBrowserContext(context);
    await Promise.all([harness.module.stop(), harness.module.stop()]);
    assert.equal(closeCalls, 1);
    assert.deepEqual(harness.module.getContextNames(), []);
    assert.equal(harness.eventBus.listenerCount("socket:status"), 0);
  } finally {
    harness.cleanup();
  }
});

test("module routing requires an instance when a type is ambiguous", () => {
  const harness = createHarness([
    { module: "test", name: "module-a" },
    { module: "test", name: "module-b" },
  ]);
  try {
    assert.equal(harness.manager.resolveModuleInstanceId("test"), undefined);
    assert.equal(
      harness.manager.resolveModuleInstanceId("test", "module-b"),
      "module-b",
    );
    assert.equal(
      harness.manager.resolveModuleInstanceId("other", "module-b"),
      undefined,
    );
  } finally {
    harness.cleanup();
  }
});

test("Shopee auto-reply cooldown is isolated by module instance", () => {
  const directory = mkdtempSync(join(tmpdir(), "atlas-bot-chat-regression-"));
  const db = new Database(join(directory, "database.sqlite"));
  try {
    db.exec(`
      CREATE TABLE shopee_chat (
        module_instance_id TEXT NOT NULL,
        username TEXT NOT NULL,
        lastChat DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (module_instance_id, username)
      )
    `);
    assert.equal(canSendAutoReply(db, "shop-a", "buyer"), true);
    saveOrUpdateLastChat(db, "shop-a", "buyer");
    assert.equal(canSendAutoReply(db, "shop-a", "buyer"), false);
    assert.equal(canSendAutoReply(db, "shop-b", "buyer"), true);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("legacy Shopee cooldown rows are discarded during schema migration", async () => {
  const directory = mkdtempSync(join(tmpdir(), "atlas-bot-chat-migration-"));
  const db = new Database(join(directory, "database.sqlite"));
  const eventBus = new EventBus();
  const manager = new TaskManager(
    config([]),
    db,
    logger,
    eventBus,
    { apiKey: "test" },
    "https://example.test/",
  );
  try {
    db.exec(`
      CREATE TABLE shopee_chat (
        username TEXT NOT NULL PRIMARY KEY,
        lastChat DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO shopee_chat (username) VALUES ('buyer');
    `);
    const module = new ShopeeOrderModule(
      {
        db,
        logger,
        eventBus,
        taskManager: manager,
        apiBaseUrl: "https://example.test/",
        authCredentials: { apiKey: "test" },
      },
      "shop-a",
      { module: "shopee-order", name: "shop-a" },
    );
    await module.setupSchema();

    const columns = db.all<{ name: string }>("PRAGMA table_info(shopee_chat)");
    assert.ok(columns.some(({ name }) => name === "module_instance_id"));
    assert.equal(
      db.get<{ count: number }>("SELECT COUNT(*) AS count FROM shopee_chat")
        ?.count,
      0,
    );
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Shopee discovery/chat retain their default intervals and enablement", () => {
  const harness = createHarness();
  try {
    for (const enabled of [false, true]) {
      const module = new ShopeeOrderModule(
        {
          db: harness.db,
          logger,
          eventBus: harness.eventBus,
          taskManager: harness.manager,
          apiBaseUrl: "https://example.test/",
          authCredentials: { apiKey: "test" },
        },
        `shop-${enabled}`,
        {
          module: "shopee-order",
          name: `shop-${enabled}`,
          auto_reply_chat: enabled,
        },
      );
      assert.deepEqual(
        module
          .getLoopDefinitions()
          .map(({ name, defaultIntervalMs, enabled }) => ({
            name,
            defaultIntervalMs,
            enabled,
          })),
        [
          {
            name: "order-discovery",
            defaultIntervalMs: 10_000,
            enabled: undefined,
          },
          { name: "auto-reply", defaultIntervalMs: 5_000, enabled },
        ],
      );
    }
  } finally {
    harness.cleanup();
  }
});

test("hot reload commits replacement transport dependencies", async () => {
  const harness = createHarness([]);
  try {
    await harness.manager.start();
    const nextConfig = config([]);
    nextConfig.app.api_url = "https://new.example.test/api/";
    nextConfig.api.api_key = "replacement";

    assert.equal(await harness.manager.updateConfig(nextConfig), "applied");
    const internals = harness.manager as unknown as {
      apiBaseUrl: string;
      authCredentials: { apiKey: string };
    };
    assert.equal(internals.apiBaseUrl, "https://new.example.test/api/");
    assert.equal(internals.authCredentials.apiKey, "replacement");
  } finally {
    await harness.manager.stop();
    harness.cleanup();
  }
});

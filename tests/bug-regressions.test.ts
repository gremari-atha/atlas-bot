import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { BrowserContext, Page } from "playwright";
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
  ): Promise<T> {
    return this.waitForSocketEvent<T>(eventName, 1000, undefined, onReconnect);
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

test("task execution focuses the latest live page first", async () => {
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

    assert.equal(focused, true);
    assert.equal(harness.module.focusedBeforeCall, true);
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

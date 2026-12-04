import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { BrowserContext, Page } from "playwright-core";
import { BaseModule } from "../src/core/BaseModule.js";
import { Connector } from "../src/core/Connector.js";
import { Database } from "../src/core/Database.js";
import { EventBus } from "../src/core/EventBus.js";
import type { Logger } from "../src/core/Logger.js";
import { TaskManager } from "../src/core/TaskManager.js";
import type { AppConfig } from "../src/types/config.type.js";
import {
  getBrowserManagerStatus,
  saveStorageState,
} from "../src/utils/browser.js";

test("standby/resume recreates Camoufox pages, preserves pending work and keeps control connected", {
  skip: process.env.ATLAS_BROWSER_TESTS !== "1",
  timeout: 60000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "atlas standby "));
  const server = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end('<input aria-label="Fixture">');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const logger = {
    child() {
      return this;
    },
    debug() {},
    info() {},
    warn() {},
    error() {},
  } as unknown as Logger;
  const config: AppConfig = {
    app: {
      name: "fixture",
      api_url: origin,
      max_concurrent_tasks: 1,
      task_timeout_ms: 1000,
      vacuum_enabled: false,
    },
    api: { api_key: "fixture" },
    connector: { enabled: false },
    logger: { level: "error" },
    modules: [{ module: "fixture", name: "fixture" }],
  };
  const db = new Database(join(directory, "database.sqlite"));
  db.initSystemTables();
  const eventBus = new EventBus();
  const manager = new TaskManager(
    config,
    db,
    logger,
    eventBus,
    { apiKey: "fixture" },
    origin,
  );
  class Fixture extends BaseModule {
    page: Page | null = null;
    notify: (() => void) | undefined;
    async setupSchema() {}
    async init() {
      this.setRunning(true);
    }
    async stop() {
      await this.cleanup();
    }
    async saveSession(
      name = "default",
      storageName = name,
      expected?: BrowserContext,
    ) {
      const context = expected ?? this.browserContexts.get(name);
      if (context)
        await saveStorageState(context, join(directory, `${storageName}.json`));
    }
    getLoopDefinitions() {
      return [
        {
          name: "fixture",
          defaultIntervalMs: 100,
          execute: async () => {
            if (!this.page || this.page.isClosed()) {
              this.page = await (
                await this.getOrCreateContext("fixture")
              ).newPage();
              await this.page.goto(origin);
            }
            await this.page.getByLabel("Fixture").fill("offline only");
            this.notify?.();
          },
        },
      ];
    }
    nextIteration() {
      return new Promise<void>((resolve) => {
        this.notify = resolve;
      });
    }
  }
  const moduleConfig = config.modules[0];
  assert.ok(moduleConfig);
  const module = new Fixture(
    {
      db,
      logger,
      eventBus,
      taskManager: manager,
      apiBaseUrl: origin,
      authCredentials: { apiKey: "fixture" },
    },
    `standby-fixture-${Date.now()}`,
    moduleConfig,
  );
  manager.registerModule("fixture", module, "fixture");
  const messages: Array<{ data: { status: string } }> = [];
  const connector = new Connector(
    config,
    { apiKey: "fixture" },
    db,
    manager,
    logger,
    eventBus,
  );
  Object.assign(connector, {
    socket: {
      send(value: string) {
        messages.push(JSON.parse(value));
      },
      close() {},
    },
    isConnected: true,
  });
  const route = connector as unknown as {
    handleStandby(standby: boolean): Promise<void>;
  };
  try {
    await module.init();
    let iteration = module.nextIteration();
    await manager.start();
    await iteration;
    manager.enqueueTask({
      id: "fixture-pending",
      moduleInstanceId: "fixture",
      type: "futureTask",
      executeAt: new Date(Date.now() + 3600000),
    });
    for (let cycle = 0; cycle < 2; cycle++) {
      const oldPage = module.page;
      const launches = getBrowserManagerStatus().launchCount;
      await route.handleStandby(true);
      assert.equal(manager.getStatus().lifecycleState, "STANDBY");
      assert.equal(getBrowserManagerStatus().connected, false);
      assert.equal(oldPage?.isClosed(), true);
      assert.equal(connector.getIsConnected(), true);
      const state = join(directory, "fixture.json");
      assert.ok(existsSync(state));
      assert.ok(Array.isArray(JSON.parse(readFileSync(state, "utf8")).cookies));
      assert.equal(
        db.get<{ status: string }>(
          "SELECT status FROM sys_tasks WHERE id='fixture-pending'",
        )?.status,
        "PENDING",
      );
      iteration = module.nextIteration();
      await route.handleStandby(false);
      await iteration;
      assert.equal(manager.getStatus().lifecycleState, "ACTIVE");
      assert.equal(getBrowserManagerStatus().launchCount, launches + 1);
      assert.notEqual(module.page, oldPage);
    }
    assert.deepEqual(
      messages.map(({ data }) => data.status),
      ["STANDBY", "ACTIVE", "STANDBY", "ACTIVE"],
    );
  } finally {
    await manager.stop();
    connector.disconnect();
    db.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});

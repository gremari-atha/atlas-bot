import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BaseModule } from "../src/core/BaseModule.js";
import { Database } from "../src/core/Database.js";
import { EventBus } from "../src/core/EventBus.js";
import type { Logger } from "../src/core/Logger.js";
import { TaskManager } from "../src/core/TaskManager.js";
import type { AppConfig } from "../src/types/config.type.js";
import type { Task } from "../src/types/task.type.js";

const logger = {
  child() {
    return logger;
  },
  debug() {},
  info() {},
  warn() {},
  error() {},
} as unknown as Logger;

class FixtureModule extends BaseModule {
  async setupSchema() {}
  async init() {
    this.setRunning(true);
  }
  async stop() {
    await this.cleanup();
  }
  async longTask(task: Task): Promise<void> {
    await new Promise<void>((_resolve, reject) => {
      if (task.signal.aborted) {
        reject(task.signal.reason);
        return;
      }
      task.signal.addEventListener("abort", () => reject(task.signal.reason), {
        once: true,
      });
    });
  }
}

function createHarness() {
  const directory = mkdtempSync(join(tmpdir(), "atlas-pause-test-"));
  const db = new Database(join(directory, "database.sqlite"));
  db.initSystemTables();
  const config: AppConfig = {
    app: {
      name: "fixture",
      api_url: "https://example.test",
      max_concurrent_tasks: 1,
      task_timeout_ms: 150,
      vacuum_enabled: false,
    },
    api: { api_key: "fixture" },
    connector: { enabled: false },
    logger: { level: "error" },
    modules: [{ module: "fixture", name: "fixture" }],
  };
  const eventBus = new EventBus();
  const manager = new TaskManager(
    config,
    db,
    logger,
    eventBus,
    { apiKey: "fixture" },
    "https://example.test",
  );
  const module = new FixtureModule(
    {
      db,
      logger,
      eventBus,
      taskManager: manager,
      apiBaseUrl: "https://example.test",
      authCredentials: { apiKey: "fixture" },
    },
    "fixture",
    config.modules[0],
  );
  return {
    directory,
    db,
    manager,
    module,
    cleanup: async () => {
      await manager.stop();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test("pauseInstance freezes running task timeout, defers standby, and resumes with remaining time", async () => {
  const harness = createHarness();
  try {
    harness.manager.registerModule("fixture", harness.module, "fixture");
    await harness.manager.start();
    const taskId = harness.manager.enqueueTask({
      moduleInstanceId: "fixture",
      type: "longTask",
    });
    const waitUntil = async (predicate: () => boolean, timeoutMs = 2000) => {
      const started = Date.now();
      while (!predicate()) {
        if (Date.now() - started > timeoutMs) throw new Error("timeout");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    await waitUntil(() => harness.manager.getStatus().runningTasksCount === 1);

    const release = harness.manager.pauseInstance("fixture");
    // Standby is deferred while an instance is paused for Live Assist.
    await harness.manager.setStandby(true);
    assert.equal(harness.manager.getStatus().lifecycleState, "ACTIVE");

    await new Promise((resolve) => setTimeout(resolve, 250));
    const pausedRow = harness.db.get<{ status: string }>(
      "SELECT status FROM sys_tasks WHERE id = ?",
      [taskId],
    );
    assert.equal(pausedRow?.status, "RUNNING");

    // New pending tasks for the paused instance are not dispatched.
    const pendingId = harness.manager.enqueueTask({
      moduleInstanceId: "fixture",
      type: "longTask",
    });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const pendingRow = harness.db.get<{ status: string }>(
      "SELECT status FROM sys_tasks WHERE id = ?",
      [pendingId],
    );
    assert.equal(pendingRow?.status, "PENDING");

    release();
    await waitUntil(() => {
      const row = harness.db.get<{ status: string }>(
        "SELECT status FROM sys_tasks WHERE id = ?",
        [taskId],
      );
      return row?.status === "FAILED";
    });
    const failedRow = harness.db.get<{ error: string }>(
      "SELECT error FROM sys_tasks WHERE id = ?",
      [taskId],
    );
    assert.match(failedRow?.error ?? "", /Task timeout/);
  } finally {
    await harness.cleanup();
  }
});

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
import type { ModuleLoopDefinition } from "../src/types/module.type.js";
import type { Task } from "../src/types/task.type.js";

const logger = {
  child() {
    return this;
  },
  debug() {},
  info() {},
  warn() {},
  error() {},
} as unknown as Logger;

function appConfig(maxConcurrentTasks = 2, taskTimeoutMs = 1000): AppConfig {
  return {
    app: {
      name: "test-bot",
      api_url: "https://example.test",
      max_concurrent_tasks: maxConcurrentTasks,
      task_timeout_ms: taskTimeoutMs,
      browser_recycle_interval_minutes: 60,
      vacuum_enabled: false,
    },
    api: { api_key: "test" },
    connector: { enabled: false },
    logger: { level: "error" },
    modules: [{ module: "test", name: "module-a" }],
  };
}

class TestModule extends BaseModule {
  readonly starts = { first: 0, second: 0 };
  readonly maximum = { first: 0, second: 0 };
  private active = { first: 0, second: 0 };
  taskStarted = false;
  taskAborted = false;
  releaseTask: (() => void) | null = null;
  throwSynchronously = false;

  async setupSchema(): Promise<void> {}

  async init(): Promise<void> {
    this.setRunning(true);
  }

  async stop(): Promise<void> {
    await this.cleanup();
  }

  getLoopDefinitions(): ModuleLoopDefinition[] {
    return [
      {
        name: "first",
        defaultIntervalMs: 100,
        execute: () => {
          if (this.throwSynchronously) {
            this.throwSynchronously = false;
            throw new Error("synchronous loop failure");
          }
          return this.runTestLoop("first");
        },
      },
      {
        name: "second",
        defaultIntervalMs: 100,
        execute: () => this.runTestLoop("second"),
      },
    ];
  }

  async blockingTask(task: Task): Promise<void> {
    this.taskStarted = true;
    await new Promise<void>((resolve) => {
      this.releaseTask = resolve;
      task.signal.addEventListener(
        "abort",
        () => {
          this.taskAborted = true;
          resolve();
        },
        { once: true },
      );
    });
  }

  private async runTestLoop(name: "first" | "second"): Promise<void> {
    this.starts[name]++;
    this.active[name]++;
    this.maximum[name] = Math.max(this.maximum[name], this.active[name]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    this.active[name]--;
  }
}

function createHarness(maxConcurrentTasks = 2, taskTimeoutMs = 1000) {
  const directory = mkdtempSync(join(tmpdir(), "atlas-bot-loop-test-"));
  const db = new Database(join(directory, "database.sqlite"));
  db.initSystemTables();
  const eventBus = new EventBus();
  const manager = new TaskManager(
    appConfig(maxConcurrentTasks, taskTimeoutMs),
    db,
    logger,
    eventBus,
    { apiKey: "test" },
    "https://example.test",
  );
  const module = new TestModule(
    {
      db,
      logger,
      eventBus,
      taskManager: manager,
      apiBaseUrl: "https://example.test",
      authCredentials: { apiKey: "test" },
    },
    "module-a",
    {
      module: "test",
      name: "module-a",
      loop_intervals: { first: 120 },
    },
  );
  manager.registerModule("module-a", module, "test");
  return {
    db,
    manager,
    module,
    cleanup() {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

async function startBlockingTask(
  harness: ReturnType<typeof createHarness>,
): Promise<void> {
  harness.manager.enqueueTask({
    id: "running-task",
    moduleInstanceId: "module-a",
    type: "blockingTask",
  });
  harness.manager.enqueueTask({
    id: "pending-task",
    moduleInstanceId: "module-a",
    type: "blockingTask",
  });
  await (
    harness.manager as unknown as { processTasks(): Promise<void> }
  ).processTasks();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.module.taskStarted, true);
}

test("restart drains active work and preserves pending tasks", async () => {
  const harness = createHarness(1);
  try {
    await harness.module.init();
    await harness.manager.start();
    await startBlockingTask(harness);
    let completed = false;
    const restart = harness.manager.prepareRestart().then(() => {
      completed = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(completed, false);
    harness.module.releaseTask?.();
    await restart;
    assert.equal(harness.manager.getStatus().lifecycleState, "RESTARTING");
    assert.equal(
      harness.db.get<{ status: string }>(
        "SELECT status FROM sys_tasks WHERE id='pending-task'",
      )?.status,
      "PENDING",
    );
  } finally {
    harness.module.releaseTask?.();
    await harness.manager.stop();
    harness.cleanup();
  }
});

test("restart preparation reports module cleanup failure instead of succeeding", async () => {
  const harness = createHarness();
  const stop = harness.module.stop.bind(harness.module);
  try {
    harness.module.stop = async () => {
      throw new Error("fixture cleanup failure");
    };
    await assert.rejects(harness.manager.prepareRestart(), AggregateError);
  } finally {
    harness.module.stop = stop;
    await harness.manager.stop();
    harness.cleanup();
  }
});

test("named loops run independently without overlapping themselves", async () => {
  const harness = createHarness();
  try {
    await harness.module.init();
    await harness.manager.start();
    await new Promise((resolve) => setTimeout(resolve, 260));

    const loops = harness.manager.getStatus().loops;
    assert.equal(loops.find(({ name }) => name === "first")?.intervalMs, 120);
    assert.equal(loops.find(({ name }) => name === "second")?.intervalMs, 100);
    assert.ok(harness.module.starts.first >= 2);
    assert.ok(harness.module.starts.second >= 2);
    assert.equal(harness.module.maximum.first, 1);
    assert.equal(harness.module.maximum.second, 1);
  } finally {
    await harness.manager.stop();
    harness.cleanup();
  }
});

test("a synchronous loop error is cleaned up and scheduled again", async () => {
  const harness = createHarness();
  try {
    harness.module.throwSynchronously = true;
    await harness.module.init();
    await harness.manager.start();
    await new Promise((resolve) => setTimeout(resolve, 250));

    const first = harness.manager
      .getStatus()
      .loops.find(({ name }) => name === "first");
    assert.equal(first?.errorCount, 1);
    assert.ok(harness.module.starts.first >= 1);
    assert.notEqual(first?.state, "running");
  } finally {
    await harness.manager.stop();
    harness.cleanup();
  }
});

test("discovery and chat loops continue while the concurrent task slot is full", async () => {
  const harness = createHarness(1);
  try {
    await harness.module.init();
    await harness.manager.start();
    await startBlockingTask(harness);
    const before = { ...harness.module.starts };
    await new Promise((resolve) => setTimeout(resolve, 260));
    assert.ok(harness.module.starts.first > before.first);
    assert.ok(harness.module.starts.second > before.second);
    assert.equal(harness.module.maximum.first, 1);
    assert.equal(harness.module.maximum.second, 1);
    const loops = harness.manager.getStatus().loops;
    assert.equal(loops.find(({ name }) => name === "first")?.intervalMs, 120);
    assert.equal(loops.find(({ name }) => name === "second")?.intervalMs, 100);
    assert.equal(
      harness.db.get<{ status: string }>(
        "SELECT status FROM sys_tasks WHERE id = 'pending-task'",
      )?.status,
      "PENDING",
    );
  } finally {
    harness.module.releaseTask?.();
    await harness.manager.stop();
    harness.cleanup();
  }
});

test("standby waits for active tasks and preserves pending tasks", async () => {
  const harness = createHarness(1);
  try {
    await harness.module.init();
    await harness.manager.start();
    await startBlockingTask(harness);

    let standbyCompleted = false;
    const standby = harness.manager.setStandby(true).then(() => {
      standbyCompleted = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(standbyCompleted, false);
    assert.equal(
      harness.db.get<{ status: string }>(
        "SELECT status FROM sys_tasks WHERE id = 'pending-task'",
      )?.status,
      "PENDING",
    );

    harness.module.releaseTask?.();
    await standby;
    assert.equal(harness.manager.getStatus().lifecycleState, "STANDBY");
    assert.equal(
      harness.db.get<{ status: string }>(
        "SELECT status FROM sys_tasks WHERE id = 'pending-task'",
      )?.status,
      "PENDING",
    );

    await harness.manager.setStandby(false);
    assert.equal(harness.manager.getStatus().lifecycleState, "ACTIVE");
  } finally {
    harness.module.releaseTask?.();
    await harness.manager.stop();
    harness.cleanup();
  }
});

test("standby aborts timed-out active tasks and preserves pending tasks", async () => {
  const harness = createHarness(1, 50);
  try {
    await harness.module.init();
    await harness.manager.start();
    await startBlockingTask(harness);

    await harness.manager.setStandby(true);

    assert.equal(harness.module.taskAborted, true);
    assert.equal(harness.manager.getStatus().lifecycleState, "STANDBY");
    assert.equal(
      harness.db.get<{ status: string }>(
        "SELECT status FROM sys_tasks WHERE id = 'running-task'",
      )?.status,
      "FAILED",
    );
    assert.equal(
      harness.db.get<{ status: string }>(
        "SELECT status FROM sys_tasks WHERE id = 'pending-task'",
      )?.status,
      "PENDING",
    );
  } finally {
    harness.module.releaseTask?.();
    await harness.manager.stop();
    harness.cleanup();
  }
});

test("browser recycle waits for active tasks and preserves pending tasks", async () => {
  const harness = createHarness(1);
  try {
    await harness.module.init();
    await harness.manager.start();
    await startBlockingTask(harness);

    let recycleCompleted = false;
    const recycle = (
      harness.manager as unknown as { recycleBrowser(): Promise<void> }
    )
      .recycleBrowser()
      .then(() => {
        recycleCompleted = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(recycleCompleted, false);
    assert.equal(harness.manager.getStatus().lifecycleState, "RECYCLING");

    harness.module.releaseTask?.();
    await recycle;
    assert.equal(harness.manager.getStatus().lifecycleState, "ACTIVE");
    assert.equal(
      harness.db.get<{ status: string }>(
        "SELECT status FROM sys_tasks WHERE id = 'pending-task'",
      )?.status,
      "PENDING",
    );
  } finally {
    harness.module.releaseTask?.();
    await harness.manager.stop();
    harness.cleanup();
  }
});

test("VACUUM maintenance waits for tasks and resumes named loops", async () => {
  const harness = createHarness(1);
  try {
    await harness.module.init();
    await harness.manager.start();
    await startBlockingTask(harness);
    const startsBefore = harness.module.starts.first;

    let vacuumCompleted = false;
    const vacuum = (
      harness.manager as unknown as {
        performVacuum(vacuumDate: string): Promise<void>;
      }
    )
      .performVacuum("2026-08-05")
      .then(() => {
        vacuumCompleted = true;
      });

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(vacuumCompleted, false);
    harness.module.releaseTask?.();
    await vacuum;
    await new Promise((resolve) => setTimeout(resolve, 130));
    assert.ok(harness.module.starts.first > startsBefore);
    assert.equal(
      harness.db.get<{ status: string }>(
        "SELECT status FROM sys_tasks WHERE id = 'pending-task'",
      )?.status,
      "PENDING",
    );
  } finally {
    harness.module.releaseTask?.();
    await harness.manager.stop();
    harness.cleanup();
  }
});

test("reload routing resolves the single target instance without remapping state", async () => {
  const harness = createHarness(1);
  try {
    await harness.module.init();
    await harness.manager.start();
    assert.equal(harness.manager.resolveModuleInstanceId("test"), "module-a");
    harness.manager.enqueueTask({
      id: "reload-task",
      moduleInstanceId: "__reload__:module-a",
      type: "blockingTask",
    });
    await (
      harness.manager as unknown as { processTasks(): Promise<void> }
    ).processTasks();
    assert.equal(
      harness.db.get<{ module_instance_id: string }>(
        "SELECT module_instance_id FROM sys_tasks WHERE id = 'reload-task'",
      )?.module_instance_id,
      "module-a",
    );
  } finally {
    harness.module.releaseTask?.();
    await harness.manager.stop();
    harness.cleanup();
  }
});

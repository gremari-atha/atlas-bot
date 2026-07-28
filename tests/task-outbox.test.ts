import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Connector } from "../src/core/Connector.js";
import { Database } from "../src/core/Database.js";
import { EventBus } from "../src/core/EventBus.js";
import type { Logger } from "../src/core/Logger.js";
import { TaskManager } from "../src/core/TaskManager.js";
import type { TaskReportRow, TaskRow } from "../src/types/database.type.js";

test("external terminal transition creates one durable outbox report", () => {
  const directory = mkdtempSync(join(tmpdir(), "atlas-bot-outbox-"));
  const db = new Database(join(directory, "database.sqlite"));
  try {
    db.initSystemTables();
    const logger = new Proxy({}, { get: () => () => undefined }) as Logger;
    const manager = new TaskManager(
      {
        app: {
          name: "test",
          api_url: "https://example.test",
          max_concurrent_tasks: 1,
          task_timeout_ms: 1000,
        },
        api: { api_key: "test" },
        connector: { enabled: false },
        logger: { level: "error" },
        modules: [],
      },
      db,
      logger,
      new EventBus(),
      { apiKey: "test" },
      "https://example.test",
    );

    manager.enqueueTask({
      id: "task-1",
      executionId: "execution-1",
      moduleInstanceId: "module-1",
      type: "run",
      source: "EXTERNAL",
    });
    db.run("UPDATE sys_tasks SET status = 'RUNNING' WHERE id = 'task-1'");

    const finalize = manager as unknown as {
      markTaskCompleted(taskId: string, source: "EXTERNAL"): boolean;
    };
    assert.equal(finalize.markTaskCompleted("task-1", "EXTERNAL"), true);
    assert.equal(finalize.markTaskCompleted("task-1", "EXTERNAL"), false);

    const task = db.get<TaskRow>("SELECT * FROM sys_tasks WHERE id = ?", [
      "task-1",
    ]);
    const reports = db.all<TaskReportRow>(
      "SELECT * FROM sys_task_reports WHERE task_id = ?",
      ["task-1"],
    );
    assert.equal(task?.status, "COMPLETED");
    assert.equal(task?.reported, 0);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].execution_id, "execution-1");
    assert.equal(reports[0].state, "PENDING");
    assert.ok(reports[0].completion_id);

    const connector = new Connector(
      manager.getConfig(),
      { apiKey: "test" },
      db,
      manager,
      logger,
      new EventBus(),
    ) as unknown as {
      handleTaskDoneAck(data: {
        taskId: string;
        executionId: string;
        completionId: string;
        status: "success" | "error";
        duplicate: boolean;
        retryable?: boolean;
        message?: string;
      }): void;
      persistDispatchRejection(
        data: {
          taskId: string;
          executionId: string;
          module: string;
          type: string;
          payload: Record<string, unknown>;
        },
        message: string,
      ): void;
    };
    connector.handleTaskDoneAck({
      taskId: "task-1",
      executionId: "execution-1",
      completionId: reports[0].completion_id,
      status: "error",
      duplicate: false,
      retryable: true,
      message: "database unavailable",
    });
    assert.equal(
      db.get<TaskReportRow>(
        "SELECT * FROM sys_task_reports WHERE completion_id = ?",
        [reports[0].completion_id],
      )?.ack_error,
      null,
    );
    connector.handleTaskDoneAck({
      taskId: "task-1",
      executionId: "execution-1",
      completionId: reports[0].completion_id,
      status: "error",
      duplicate: false,
      message: "temporary rejection",
    });
    assert.equal(
      db.get<TaskReportRow>(
        "SELECT * FROM sys_task_reports WHERE completion_id = ?",
        [reports[0].completion_id],
      )?.ack_error,
      "temporary rejection",
    );
    connector.handleTaskDoneAck({
      taskId: "task-1",
      executionId: "wrong-execution",
      completionId: reports[0].completion_id,
      status: "success",
      duplicate: false,
    });
    assert.equal(
      db.get<TaskRow>("SELECT * FROM sys_tasks WHERE id = 'task-1'")?.reported,
      0,
    );
    connector.handleTaskDoneAck({
      taskId: "task-1",
      executionId: "execution-1",
      completionId: reports[0].completion_id,
      status: "success",
      duplicate: false,
    });
    assert.equal(
      db.get<TaskReportRow>(
        "SELECT * FROM sys_task_reports WHERE completion_id = ?",
        [reports[0].completion_id],
      )?.state,
      "ACKED",
    );
    assert.equal(
      db.get<TaskRow>("SELECT * FROM sys_tasks WHERE id = 'task-1'")?.reported,
      1,
    );

    connector.persistDispatchRejection(
      {
        taskId: "task-rejected",
        executionId: "execution-rejected",
        module: "missing-module",
        type: "run",
        payload: {},
      },
      "Module not found",
    );
    assert.equal(
      db.get<TaskRow>("SELECT * FROM sys_tasks WHERE id = 'task-rejected'")
        ?.status,
      "FAILED",
    );
    assert.equal(
      db.get<TaskReportRow>(
        "SELECT * FROM sys_task_reports WHERE task_id = 'task-rejected'",
      )?.state,
      "PENDING",
    );
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

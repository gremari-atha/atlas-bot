import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Database } from "../src/core/Database.js";
import { releaseOrderForRetry } from "../src/modules/shopee-order/helpers/db.helper.js";

test("lifecycle cancellation releases a linked Shopee order for retry", () => {
  const directory = mkdtempSync(join(tmpdir(), "atlas-bot-shopee-recovery-"));
  const db = new Database(join(directory, "database.sqlite"));
  try {
    db.exec(`
      CREATE TABLE orders (
        orderId TEXT NOT NULL,
        module_instance_id TEXT NOT NULL,
        status TEXT NOT NULL,
        taskId TEXT,
        updatedAt TEXT,
        PRIMARY KEY (orderId, module_instance_id)
      )
    `);
    db.run(
      `INSERT INTO orders (orderId, module_instance_id, status, taskId)
       VALUES ('order-1', 'shopee-a', 'processing', 'task-1')`,
    );

    assert.equal(
      releaseOrderForRetry(db, "shopee-a", "order-1", "task-1"),
      true,
    );
    assert.deepEqual(
      db.get<{ status: string; taskId: string | null }>(
        "SELECT status, taskId FROM orders WHERE orderId = 'order-1'",
      ),
      { status: "queued", taskId: null },
    );
    assert.equal(
      releaseOrderForRetry(db, "shopee-a", "order-1", "other-task"),
      false,
    );
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

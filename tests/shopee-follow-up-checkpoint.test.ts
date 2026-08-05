import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Database } from "../src/core/Database.js";
import {
  getFollowUpCheckpoint,
  saveFollowUpCheckpoint,
} from "../src/modules/shopee-order/helpers/db.helper.js";

test("Shopee follow-up checkpoints advance monotonically per order", () => {
  const directory = mkdtempSync(join(tmpdir(), "atlas-bot-follow-up-"));
  const db = new Database(join(directory, "database.sqlite"));
  try {
    db.exec(`
      CREATE TABLE shopee_follow_up_checkpoint (
        module_instance_id TEXT NOT NULL,
        orderId TEXT NOT NULL,
        next_message_index INTEGER NOT NULL DEFAULT 0,
        updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (module_instance_id, orderId)
      )
    `);

    assert.equal(getFollowUpCheckpoint(db, "shop-a", "order-1"), 0);
    saveFollowUpCheckpoint(db, "shop-a", "order-1", 1);
    assert.equal(getFollowUpCheckpoint(db, "shop-a", "order-1"), 1);
    saveFollowUpCheckpoint(db, "shop-a", "order-1", 2);
    assert.equal(getFollowUpCheckpoint(db, "shop-a", "order-1"), 2);
    assert.equal(getFollowUpCheckpoint(db, "shop-a", "order-2"), 0);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

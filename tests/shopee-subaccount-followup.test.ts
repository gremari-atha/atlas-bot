import assert from "node:assert/strict";
import test from "node:test";
import { Database } from "../src/core/Database.js";
import {
  canExecuteFollowUp,
  getDueFollowUpsForShop,
  getFollowUp,
  markMissingShopFollowUpsFailed,
  scheduleFollowUp,
  setFollowUpStatus,
  updateFollowUpCheckpoint,
} from "../src/modules/shopee-subaccount/helpers/db.helper.js";

function createDb() {
  const db = new Database(":memory:");
  db.initSystemTables();
  db.exec(`
    CREATE TABLE shopee_subaccount_follow_ups (
      module_instance_id TEXT NOT NULL,
      orderId TEXT NOT NULL,
      shopUsername TEXT NOT NULL,
      shopName TEXT NOT NULL,
      dueAt TEXT NOT NULL,
      nextMessageIndex INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      lastError TEXT,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (orderId, module_instance_id)
    );
  `);
  return db;
}

test("follow-up only runs for the matching registered shop and due pending rows", () => {
  const db = createDb();
  try {
    const instanceId = "shopee-1";
    scheduleFollowUp(db, instanceId, {
      orderId: "order-saus",
      shopUsername: "saustartarus",
      shopName: "SausTartar_us",
      dueAt: "2026-12-23T09:00:00.000Z",
    });
    scheduleFollowUp(db, instanceId, {
      orderId: "order-blue",
      shopUsername: "bluepinkstore",
      shopName: "bluepink.str",
      dueAt: "2026-12-23T08:00:00.000Z",
    });
    scheduleFollowUp(db, instanceId, {
      orderId: "order-future",
      shopUsername: "bluepinkstore",
      shopName: "bluepink.str",
      dueAt: "2026-12-25T00:00:00.000Z",
    });

    const now = "2026-12-23T10:00:00.000Z";
    const dueBlue = getDueFollowUpsForShop(
      db,
      instanceId,
      "bluepinkstore",
      now,
    );
    assert.deepEqual(
      dueBlue.map((followUp) => followUp.orderId),
      ["order-blue"],
    );
    const dueSaus = getDueFollowUpsForShop(db, instanceId, "saustartarus", now);
    assert.deepEqual(
      dueSaus.map((followUp) => followUp.orderId),
      ["order-saus"],
    );

    const listed = new Set(["bluepinkstore"]);
    const blueFollowUp = getFollowUp(db, instanceId, "order-blue")!;
    const sausFollowUp = getFollowUp(db, instanceId, "order-saus")!;
    assert.equal(canExecuteFollowUp(blueFollowUp, listed), true);
    // Never execute a follow-up when the active/registered shop differs.
    assert.equal(canExecuteFollowUp(sausFollowUp, listed), false);
    assert.equal(
      canExecuteFollowUp(sausFollowUp, new Set(["saustartarus"])),
      true,
    );
  } finally {
    db.close();
  }
});

test("follow-up checkpoint resumes remaining messages and transient failure stays pending", () => {
  const db = createDb();
  try {
    const instanceId = "shopee-1";
    const messages = ["pesan 1", "pesan 2", "pesan 3"];
    scheduleFollowUp(db, instanceId, {
      orderId: "order-1",
      shopUsername: "bluepinkstore",
      shopName: "bluepink.str",
      dueAt: "2026-12-23T09:00:00.000Z",
    });
    updateFollowUpCheckpoint(db, instanceId, "order-1", 1);
    let followUp = getFollowUp(db, instanceId, "order-1")!;
    assert.equal(followUp.nextMessageIndex, 1);
    assert.deepEqual(messages.slice(followUp.nextMessageIndex), [
      "pesan 2",
      "pesan 3",
    ]);

    setFollowUpStatus(
      db,
      instanceId,
      "order-1",
      "pending",
      "timeout sementara",
    );
    followUp = getFollowUp(db, instanceId, "order-1")!;
    assert.equal(followUp.status, "pending");
    assert.equal(followUp.nextMessageIndex, 1);
    assert.equal(followUp.lastError, "timeout sementara");
    assert.equal(
      getDueFollowUpsForShop(
        db,
        instanceId,
        "bluepinkstore",
        "2026-12-23T10:00:00.000Z",
      ).length,
      1,
    );

    setFollowUpStatus(db, instanceId, "order-1", "done", null);
    assert.equal(
      getDueFollowUpsForShop(
        db,
        instanceId,
        "bluepinkstore",
        "2026-12-23T10:00:00.000Z",
      ).length,
      0,
    );
  } finally {
    db.close();
  }
});

test("missing shop marks pending follow-ups failed and never reschedules them", () => {
  const db = createDb();
  try {
    const instanceId = "shopee-1";
    scheduleFollowUp(db, instanceId, {
      orderId: "order-1",
      shopUsername: "saustartarus",
      shopName: "SausTartar_us",
      dueAt: "2026-12-23T09:00:00.000Z",
    });
    const count = markMissingShopFollowUpsFailed(
      db,
      instanceId,
      ["saustartarus"],
      (username) => `toko ${username} tidak terdaftar di sub akun`,
    );
    assert.equal(count, 1);
    const followUp = getFollowUp(db, instanceId, "order-1")!;
    assert.equal(followUp.status, "failed");
    assert.equal(
      followUp.lastError,
      "toko saustartarus tidak terdaftar di sub akun",
    );
    assert.equal(
      getDueFollowUpsForShop(
        db,
        instanceId,
        "saustartarus",
        "2026-12-23T10:00:00.000Z",
      ).length,
      0,
    );
  } finally {
    db.close();
  }
});

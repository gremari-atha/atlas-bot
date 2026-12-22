import assert from "node:assert/strict";
import test from "node:test";
import { Database } from "../src/core/Database.js";
import {
  AlreadyProcessedError,
  NoAccountError,
  NoProductBindError,
  TransactionExistNoAccountError,
} from "../src/modules/shopee-subaccount/errors.js";
import {
  claimOrderForProcessing,
  claimQueuedOrdersForShop,
  getFollowUp,
  getOrder,
  releaseOrderForRetry,
  scheduleFollowUp,
  updateOrderMessagesSent,
  updateOrderStatus,
  upsertDiscoveredOrder,
} from "../src/modules/shopee-subaccount/helpers/db.helper.js";
import {
  composeOrderMessages,
  computeFollowUpDueAt,
  countOccurrences,
  isNonRetryOrderError,
} from "../src/modules/shopee-subaccount/helpers/order.helper.js";

function createDb() {
  const db = new Database(":memory:");
  db.initSystemTables();
  db.exec(`
    CREATE TABLE shopee_subaccount_orders (
      module_instance_id TEXT NOT NULL,
      orderId TEXT NOT NULL,
      shopUsername TEXT NOT NULL DEFAULT '',
      shopName TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      error TEXT,
      taskId TEXT,
      messagesSent INTEGER NOT NULL DEFAULT 0,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (orderId, module_instance_id)
    );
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

test("order enqueue, claim, abort release and terminal states follow the queue contract", () => {
  const db = createDb();
  try {
    const instanceId = "shopee-1";
    upsertDiscoveredOrder(db, instanceId, {
      orderId: "order-1",
      shopUsername: "bluepinkstore",
      shopName: "bluepink.str",
    });
    upsertDiscoveredOrder(db, instanceId, {
      orderId: "order-2",
      shopUsername: "saustartarus",
      shopName: "SausTartar_us",
    });

    const enqueued: Array<{ taskId: string; orderId: string }> = [];
    const claimed = claimQueuedOrdersForShop(
      db,
      instanceId,
      "bluepinkstore",
      (taskId, order) => {
        enqueued.push({ taskId, orderId: order.orderId });
      },
    );
    assert.equal(claimed.length, 1);
    assert.equal(enqueued[0].orderId, "order-1");
    assert.equal(getOrder(db, instanceId, "order-1")?.status, "enqueued");
    assert.equal(getOrder(db, instanceId, "order-2")?.status, "queued");

    const taskId = enqueued[0].taskId;
    assert.equal(
      claimOrderForProcessing(db, instanceId, "order-1", taskId),
      true,
    );
    assert.equal(getOrder(db, instanceId, "order-1")?.status, "processing");

    updateOrderMessagesSent(db, instanceId, "order-1", 2);
    assert.equal(getOrder(db, instanceId, "order-1")?.messagesSent, 2);

    // Abort returns the order to the queue instead of marking it failed.
    assert.equal(releaseOrderForRetry(db, instanceId, "order-1", taskId), true);
    assert.equal(getOrder(db, instanceId, "order-1")?.status, "queued");
    assert.equal(getOrder(db, instanceId, "order-1")?.taskId, null);

    // Re-enqueue and finish successfully.
    const reenqueued = claimQueuedOrdersForShop(
      db,
      instanceId,
      "bluepinkstore",
      () => {},
    );
    const secondTaskId = reenqueued[0].taskId;
    assert.equal(
      claimOrderForProcessing(db, instanceId, "order-1", secondTaskId),
      true,
    );
    assert.equal(
      updateOrderStatus(db, instanceId, "order-1", "success", secondTaskId),
      true,
    );
    assert.equal(getOrder(db, instanceId, "order-1")?.status, "success");
    // Final states are terminal and cannot be re-claimed or overwritten.
    assert.equal(
      updateOrderStatus(db, instanceId, "order-1", "failed", secondTaskId),
      false,
    );
    assert.equal(
      claimOrderForProcessing(db, instanceId, "order-1", secondTaskId),
      false,
    );
  } finally {
    db.close();
  }
});

test("non-retry errors are classified and messages compose before/after account templates", () => {
  assert.equal(isNonRetryOrderError(new AlreadyProcessedError("x")), true);
  assert.equal(isNonRetryOrderError(new NoAccountError("x")), true);
  assert.equal(isNonRetryOrderError(new NoProductBindError("x")), true);
  assert.equal(
    isNonRetryOrderError(new TransactionExistNoAccountError("x")),
    true,
  );
  assert.equal(isNonRetryOrderError(new Error("transient")), false);

  assert.deepEqual(
    composeOrderMessages(
      {
        message_before: ["before 1", "before 2"],
        message_after: ["after"],
      },
      ["akun A", "akun B"],
    ),
    ["before 1", "before 2", "akun A", "akun B", "after"],
  );
});

test("follow-up scheduling is idempotent and dueAt is computed from interval days", () => {
  const db = createDb();
  try {
    const instanceId = "shopee-1";
    const dueAt = computeFollowUpDueAt(new Date("2026-12-23T00:00:00.000Z"), 2);
    assert.equal(dueAt, "2026-12-25T00:00:00.000Z");
    assert.equal(
      scheduleFollowUp(db, instanceId, {
        orderId: "order-1",
        shopUsername: "bluepinkstore",
        shopName: "bluepink.str",
        dueAt,
      }),
      true,
    );
    assert.equal(
      scheduleFollowUp(db, instanceId, {
        orderId: "order-1",
        shopUsername: "bluepinkstore",
        shopName: "bluepink.str",
        dueAt: "2026-12-30T00:00:00.000Z",
      }),
      false,
    );
    const followUp = getFollowUp(db, instanceId, "order-1");
    assert.equal(followUp?.dueAt, dueAt);
    assert.equal(followUp?.nextMessageIndex, 0);
    assert.equal(followUp?.status, "pending");
  } finally {
    db.close();
  }
});

test("chat message verification counts occurrences so repeated old text is not a false positive", () => {
  assert.equal(countOccurrences("ready kak silahkan order 15:38", "ready"), 1);
  assert.equal(
    countOccurrences(
      "ready kak silahkan order 15:38 ready kak silahkan order 15:53",
      "ready kak silahkan order",
    ),
    2,
  );
  assert.equal(countOccurrences("other text", "ready"), 0);
});

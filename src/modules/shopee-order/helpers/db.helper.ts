import { randomUUID } from "node:crypto";
import type { Database } from "../../../core/Database.js";
import type { OrderRecord, OrderStatus } from "../types/order.type.js";

type EnqueueOrderTask = (taskId: string, order: OrderRecord) => void;

export function addNewOrder(
  db: Database,
  instanceId: string,
  orderId: string,
): void {
  db.run(
    `INSERT INTO orders (module_instance_id, orderId, status, updatedAt)
       VALUES (?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(orderId, module_instance_id)
       DO NOTHING`,
    [instanceId, orderId, "queued"],
  );
}

export function updateOrderStatus(
  db: Database,
  instanceId: string,
  orderId: string,
  status: OrderStatus,
  taskId?: string,
): boolean {
  const result = db.run(
    `UPDATE orders
     SET status = ?, updatedAt = CURRENT_TIMESTAMP
     WHERE module_instance_id = ?
       AND orderId = ?
       AND status NOT IN ('success', 'failed')
       AND (? IS NULL OR taskId = ?)`,
    [status, instanceId, orderId, taskId ?? null, taskId ?? null],
  );
  return result.changes === 1;
}

export function claimQueuedOrdersForEnqueue(
  db: Database,
  instanceId: string,
  enqueueTask: EnqueueOrderTask,
): OrderRecord[] {
  return db.transaction(() => {
    const queuedOrders = db.all<OrderRecord>(
      `SELECT * FROM orders
        WHERE module_instance_id = ?
        AND status = 'queued'`,
      [instanceId],
    );

    const claimedOrders: OrderRecord[] = [];
    for (const order of queuedOrders) {
      const taskId = randomUUID();
      const result = db.run(
        `UPDATE orders
         SET status = 'enqueued', taskId = ?, updatedAt = CURRENT_TIMESTAMP
         WHERE module_instance_id = ? AND orderId = ? AND status = 'queued'`,
        [taskId, instanceId, order.orderId],
      );
      if (result.changes !== 1) continue;

      const claimedOrder: OrderRecord = {
        ...order,
        status: "enqueued",
        taskId,
        updatedAt: new Date().toISOString(),
      };
      enqueueTask(taskId, claimedOrder);
      claimedOrders.push(claimedOrder);
    }

    return claimedOrders;
  });
}

export function recoverOrphanedOrders(
  db: Database,
  instanceId: string,
  enqueueTask: EnqueueOrderTask,
): number {
  return db.transaction(() => {
    const orders = db.all<OrderRecord>(
      `SELECT * FROM orders
       WHERE module_instance_id = ?
         AND status IN ('queued', 'enqueued', 'processing')`,
      [instanceId],
    );
    let recovered = 0;

    for (const order of orders) {
      const linkedTask = order.taskId
        ? db.get<{
            module_instance_id: string;
            status: string;
            type: string;
          }>(
            `SELECT module_instance_id, status, type FROM sys_tasks WHERE id = ?`,
            [order.taskId],
          )
        : undefined;
      const hasResumableTask =
        linkedTask?.module_instance_id === instanceId &&
        linkedTask.type === "processOrder" &&
        (linkedTask.status === "PENDING" || linkedTask.status === "RUNNING");
      if (hasResumableTask) continue;

      const taskId = randomUUID();
      const nextStatus = order.status === "queued" ? "enqueued" : order.status;
      const result = db.run(
        `UPDATE orders
         SET status = ?, taskId = ?, updatedAt = CURRENT_TIMESTAMP
         WHERE module_instance_id = ?
           AND orderId = ?
           AND status IN ('queued', 'enqueued', 'processing')`,
        [nextStatus, taskId, instanceId, order.orderId],
      );
      if (result.changes !== 1) continue;

      enqueueTask(taskId, {
        ...order,
        status: nextStatus,
        taskId,
        updatedAt: new Date().toISOString(),
      });
      recovered++;
    }

    return recovered;
  });
}

export function claimOrderForProcessing(
  db: Database,
  instanceId: string,
  orderId: string,
  taskId: string,
): boolean {
  const result = db.run(
    `UPDATE orders
      SET status = 'processing', updatedAt = CURRENT_TIMESTAMP
      WHERE module_instance_id = ?
      AND orderId = ?
      AND taskId = ?
      AND status IN ('enqueued', 'processing')`,
    [instanceId, orderId, taskId],
  );

  return result.changes > 0;
}

export function releaseOrderForRetry(
  db: Database,
  instanceId: string,
  orderId: string,
  taskId: string,
): boolean {
  const result = db.run(
    `UPDATE orders
     SET status = 'queued', taskId = NULL, updatedAt = CURRENT_TIMESTAMP
     WHERE module_instance_id = ?
       AND orderId = ?
       AND taskId = ?
       AND status IN ('enqueued', 'processing')`,
    [instanceId, orderId, taskId],
  );
  return result.changes === 1;
}

export function getOrder(
  db: Database,
  instanceId: string,
  orderId: string,
): OrderRecord | undefined {
  return db.get<OrderRecord>(
    `SELECT * FROM orders
      WHERE module_instance_id = ?
      AND orderId = ?`,
    [instanceId, orderId],
  );
}

export function canSendAutoReply(
  db: Database,
  instanceId: string,
  username: string,
): boolean {
  const row = db.get<{ username: string }>(
    `SELECT username FROM shopee_chat
     WHERE module_instance_id = ?
     AND username = ?
     AND lastChat > datetime('now', '-24 hours')`,
    [instanceId, username],
  );
  return row === undefined;
}

export function saveOrUpdateLastChat(
  db: Database,
  instanceId: string,
  username: string,
): void {
  db.run(
    `INSERT INTO shopee_chat (module_instance_id, username, lastChat)
     VALUES (?, ?, datetime('now'))
     ON CONFLICT(module_instance_id, username)
     DO UPDATE SET lastChat = datetime('now')`,
    [instanceId, username],
  );
}

export function isFollowUpEnqueued(
  db: Database,
  instanceId: string,
  orderId: string,
): boolean {
  const match = `%"orderId":"${orderId}"%`;
  const row = db.get<{ id: string }>(
    `SELECT id FROM sys_tasks
     WHERE module_instance_id = ?
     AND type = 'sendFollowUp'
     AND payload LIKE ?`,
    [instanceId, match],
  );
  return row !== undefined;
}

export function getFollowUpCheckpoint(
  db: Database,
  instanceId: string,
  orderId: string,
): number {
  return (
    db.get<{ next_message_index: number }>(
      `SELECT next_message_index FROM shopee_follow_up_checkpoint
       WHERE module_instance_id = ? AND orderId = ?`,
      [instanceId, orderId],
    )?.next_message_index ?? 0
  );
}

export function saveFollowUpCheckpoint(
  db: Database,
  instanceId: string,
  orderId: string,
  nextMessageIndex: number,
): void {
  db.run(
    `INSERT INTO shopee_follow_up_checkpoint
      (module_instance_id, orderId, next_message_index, updatedAt)
     VALUES (?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(module_instance_id, orderId)
     DO UPDATE SET next_message_index = excluded.next_message_index,
                   updatedAt = CURRENT_TIMESTAMP`,
    [instanceId, orderId, nextMessageIndex],
  );
}

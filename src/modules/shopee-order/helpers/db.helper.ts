import type { Database } from "../../../core/Database.js";
import type { OrderRecord, OrderStatus } from "../types/order.type.js";

export function addNewOrder(
  db: Database,
  instanceId: string,
  orderId: string,
): void {
  db.run(
    `INSERT INTO orders (module_instance_id, orderId, status)
       VALUES (?, ?, ?)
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
): void {
  db.run(
    `INSERT INTO orders (module_instance_id, orderId, status)
      VALUES (?, ?, ?)
      ON CONFLICT(orderId, module_instance_id)
      DO UPDATE SET status = excluded.status`,
    [instanceId, orderId, status],
  );
}

export function claimQueuedOrdersForEnqueue(
  db: Database,
  instanceId: string,
): OrderRecord[] {
  return db.transaction(() => {
    const queuedOrders = db.all<OrderRecord>(
      `SELECT * FROM orders
        WHERE module_instance_id = ?
        AND status = 'queued'`,
      [instanceId],
    );

    if (!queuedOrders.length) {
      return [];
    }

    db.run(
      `UPDATE orders
        SET status = 'enqueued'
        WHERE module_instance_id = ?
        AND status = 'queued'`,
      [instanceId],
    );

    return queuedOrders.map((order) => ({
      ...order,
      status: "enqueued" as const,
    }));
  });
}

export function claimOrderForProcessing(
  db: Database,
  instanceId: string,
  orderId: string,
): boolean {
  const result = db.run(
    `UPDATE orders
      SET status = 'processing'
      WHERE module_instance_id = ?
      AND orderId = ?
      AND status = 'enqueued'`,
    [instanceId, orderId],
  );

  return result.changes > 0;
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

export function canSendAutoReply(db: Database, username: string): boolean {
  const row = db.get<{ username: string }>(
    `SELECT username FROM shopee_chat
     WHERE username = ?
     AND lastChat > datetime('now', '-24 hours')`,
    [username],
  );
  return row === undefined;
}

export function saveOrUpdateLastChat(db: Database, username: string): void {
  db.run(
    `INSERT INTO shopee_chat (username, lastChat)
     VALUES (?, datetime('now'))
     ON CONFLICT(username)
     DO UPDATE SET lastChat = datetime('now')`,
    [username],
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

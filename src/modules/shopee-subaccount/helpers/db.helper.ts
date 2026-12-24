import { createHash, randomUUID } from "node:crypto";
import type { Database } from "../../../core/Database.js";
import { normalizeShopName } from "../locators/chat.js";
import type {
  ChatRecord,
  FollowUpRecord,
  FollowUpStatus,
  OrderRecord,
  OrderStatus,
  RuntimeStateRecord,
  ShopRecord,
} from "../types/order.type.js";

type EnqueueOrderTask = (taskId: string, order: OrderRecord) => void;

export function computeCredentialHash(
  loginKey: string,
  password: string,
): string {
  return createHash("sha256")
    .update(`${loginKey}\u0000${password}`)
    .digest("hex");
}

export function ensureRuntimeStateColumns(db: Database): void {
  const stateColumns = new Set(
    db
      .all<{ name: string }>(
        "PRAGMA table_info(shopee_subaccount_runtime_state)",
      )
      .map(({ name }) => name),
  );
  for (const [column, definition] of [
    ["credential_hash", "TEXT"],
    ["notice_request_id", "TEXT"],
    ["submit_request_id", "TEXT"],
  ] as const) {
    if (!stateColumns.has(column)) {
      db.exec(
        `ALTER TABLE shopee_subaccount_runtime_state ADD COLUMN ${column} ${definition}`,
      );
    }
  }
  const shopColumns = new Set(
    db
      .all<{ name: string }>("PRAGMA table_info(shopee_subaccount_shops)")
      .map(({ name }) => name),
  );
  if (!shopColumns.has("position")) {
    db.exec(
      "ALTER TABLE shopee_subaccount_shops ADD COLUMN position INTEGER NOT NULL DEFAULT 0",
    );
  }
  if (!shopColumns.has("lastError")) {
    db.exec("ALTER TABLE shopee_subaccount_shops ADD COLUMN lastError TEXT");
  }
  const orderColumns = new Set(
    db
      .all<{ name: string }>("PRAGMA table_info(shopee_subaccount_orders)")
      .map(({ name }) => name),
  );
  if (!orderColumns.has("messagesSent")) {
    db.exec(
      "ALTER TABLE shopee_subaccount_orders ADD COLUMN messagesSent INTEGER NOT NULL DEFAULT 0",
    );
  }
}

// ============================================================================
// Runtime state
// ============================================================================

export function getRuntimeState(
  db: Database,
  instanceId: string,
): RuntimeStateRecord | undefined {
  return db.get<RuntimeStateRecord>(
    `SELECT * FROM shopee_subaccount_runtime_state WHERE module_instance_id = ?`,
    [instanceId],
  );
}

function ensureRuntimeState(db: Database, instanceId: string): void {
  db.run(
    `INSERT INTO shopee_subaccount_runtime_state
      (module_instance_id, failure_count, updated_at)
     VALUES (?, 0, ?)
     ON CONFLICT(module_instance_id) DO NOTHING`,
    [instanceId, new Date().toISOString()],
  );
}

export function initializeRuntimeState(
  db: Database,
  instanceId: string,
  credentialHash: string,
): { shouldClearSuspend: boolean; noticeRequestId: string | null } {
  return db.transaction(() => {
    const existing = getRuntimeState(db, instanceId);
    const now = new Date().toISOString();
    if (!existing) {
      db.run(
        `INSERT INTO shopee_subaccount_runtime_state
          (module_instance_id, failure_count, credential_hash, updated_at)
         VALUES (?, 0, ?, ?)`,
        [instanceId, credentialHash, now],
      );
      return { shouldClearSuspend: false, noticeRequestId: null };
    }
    const credentialsChanged =
      existing.suspended_reason === "credential_invalid" &&
      existing.credential_hash !== null &&
      existing.credential_hash !== credentialHash;
    if (credentialsChanged) {
      db.run(
        `UPDATE shopee_subaccount_runtime_state
         SET suspended_reason = NULL, failure_count = 0,
             notice_request_id = NULL, submit_request_id = NULL,
             credential_hash = ?, updated_at = ?
         WHERE module_instance_id = ?`,
        [credentialHash, now, instanceId],
      );
      return {
        shouldClearSuspend: true,
        noticeRequestId: existing.notice_request_id,
      };
    }
    db.run(
      `UPDATE shopee_subaccount_runtime_state
       SET credential_hash = ?, updated_at = ?
       WHERE module_instance_id = ?`,
      [credentialHash, now, instanceId],
    );
    return { shouldClearSuspend: false, noticeRequestId: null };
  });
}

export function setSuspendedState(
  db: Database,
  instanceId: string,
  reason: string,
  options: {
    noticeRequestId?: string | null;
    submitRequestId?: string | null;
  } = {},
): void {
  ensureRuntimeState(db, instanceId);
  db.run(
    `UPDATE shopee_subaccount_runtime_state
     SET suspended_reason = ?,
         notice_request_id = COALESCE(?, notice_request_id),
         submit_request_id = COALESCE(?, submit_request_id),
         updated_at = ?
     WHERE module_instance_id = ?`,
    [
      reason,
      options.noticeRequestId ?? null,
      options.submitRequestId ?? null,
      new Date().toISOString(),
      instanceId,
    ],
  );
}

export function clearSuspendedState(db: Database, instanceId: string): void {
  ensureRuntimeState(db, instanceId);
  db.run(
    `UPDATE shopee_subaccount_runtime_state
     SET suspended_reason = NULL, notice_request_id = NULL,
         submit_request_id = NULL, updated_at = ?
     WHERE module_instance_id = ?`,
    [new Date().toISOString(), instanceId],
  );
}

export function getFailureCount(db: Database, instanceId: string): number {
  return getRuntimeState(db, instanceId)?.failure_count ?? 0;
}

export function incrementFailureCount(
  db: Database,
  instanceId: string,
): number {
  ensureRuntimeState(db, instanceId);
  db.run(
    `UPDATE shopee_subaccount_runtime_state
     SET failure_count = failure_count + 1, updated_at = ?
     WHERE module_instance_id = ?`,
    [new Date().toISOString(), instanceId],
  );
  return getFailureCount(db, instanceId);
}

export function resetFailureCount(db: Database, instanceId: string): void {
  ensureRuntimeState(db, instanceId);
  db.run(
    `UPDATE shopee_subaccount_runtime_state
     SET failure_count = 0, updated_at = ?
     WHERE module_instance_id = ?`,
    [new Date().toISOString(), instanceId],
  );
}

export function setNoticeRequestId(
  db: Database,
  instanceId: string,
  requestId: string | null,
): void {
  ensureRuntimeState(db, instanceId);
  db.run(
    `UPDATE shopee_subaccount_runtime_state
     SET notice_request_id = ?, updated_at = ?
     WHERE module_instance_id = ?`,
    [requestId, new Date().toISOString(), instanceId],
  );
}

export function setSubmitRequestId(
  db: Database,
  instanceId: string,
  requestId: string | null,
): void {
  ensureRuntimeState(db, instanceId);
  db.run(
    `UPDATE shopee_subaccount_runtime_state
     SET submit_request_id = ?, updated_at = ?
     WHERE module_instance_id = ?`,
    [requestId, new Date().toISOString(), instanceId],
  );
}

// ============================================================================
// Registry toko
// ============================================================================

export interface ShopSyncInput {
  shopUsername: string;
  shopName: string;
  shopId?: number | null;
}

export function syncShops(
  db: Database,
  instanceId: string,
  shops: ShopSyncInput[],
): { removed: ShopRecord[]; listed: ShopSyncInput[] } {
  return db.transaction(() => {
    const now = new Date().toISOString();
    const previous = db.all<ShopRecord>(
      `SELECT * FROM shopee_subaccount_shops
       WHERE module_instance_id = ? AND listed = 1`,
      [instanceId],
    );
    const seen = new Set(shops.map((shop) => shop.shopUsername));
    const removed = previous.filter((shop) => !seen.has(shop.shopUsername));
    db.run(
      `UPDATE shopee_subaccount_shops SET listed = 0
       WHERE module_instance_id = ? AND listed = 1`,
      [instanceId],
    );
    shops.forEach((shop, index) => {
      db.run(
        `INSERT INTO shopee_subaccount_shops
          (module_instance_id, shopUsername, shopName, lastSeenAt, listed, position)
         VALUES (?, ?, ?, ?, 1, ?)
         ON CONFLICT(module_instance_id, shopUsername)
         DO UPDATE SET shopName = excluded.shopName,
                       lastSeenAt = excluded.lastSeenAt,
                       listed = 1, position = excluded.position`,
        [instanceId, shop.shopUsername, shop.shopName, now, index],
      );
    });
    return { removed, listed: shops };
  });
}

export function getListedShops(db: Database, instanceId: string): ShopRecord[] {
  return db.all<ShopRecord>(
    `SELECT * FROM shopee_subaccount_shops
     WHERE module_instance_id = ? AND listed = 1
     ORDER BY position ASC, shopName ASC`,
    [instanceId],
  );
}

export function getAllShops(db: Database, instanceId: string): ShopRecord[] {
  return db.all<ShopRecord>(
    `SELECT * FROM shopee_subaccount_shops
     WHERE module_instance_id = ?
     ORDER BY position ASC, shopName ASC`,
    [instanceId],
  );
}

export function setShopError(
  db: Database,
  instanceId: string,
  shopUsername: string,
  error: string | null,
): void {
  db.run(
    `UPDATE shopee_subaccount_shops SET lastError = ?
     WHERE module_instance_id = ? AND shopUsername = ?`,
    [error, instanceId, shopUsername],
  );
}

export function findListedShopByName(
  db: Database,
  instanceId: string,
  shopName: string,
): ShopRecord | undefined {
  const target = normalizeShopName(shopName).toLowerCase();
  return getListedShops(db, instanceId).find(
    (shop) => normalizeShopName(shop.shopName).toLowerCase() === target,
  );
}

export function findListedShopByUsername(
  db: Database,
  instanceId: string,
  shopUsername: string,
): ShopRecord | undefined {
  return getListedShops(db, instanceId).find(
    (shop) => shop.shopUsername === shopUsername,
  );
}

// ============================================================================
// Orders
// ============================================================================

export function upsertDiscoveredOrder(
  db: Database,
  instanceId: string,
  order: { orderId: string; shopUsername: string; shopName: string },
): boolean {
  const result = db.run(
    `INSERT INTO shopee_subaccount_orders
      (module_instance_id, orderId, shopUsername, shopName, status, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, 'queued', ?, ?)
     ON CONFLICT(module_instance_id, orderId) DO NOTHING`,
    [
      instanceId,
      order.orderId,
      order.shopUsername,
      order.shopName,
      new Date().toISOString(),
      new Date().toISOString(),
    ],
  );
  return result.changes === 1;
}

export function getOrder(
  db: Database,
  instanceId: string,
  orderId: string,
): OrderRecord | undefined {
  return db.get<OrderRecord>(
    `SELECT * FROM shopee_subaccount_orders
     WHERE module_instance_id = ? AND orderId = ?`,
    [instanceId, orderId],
  );
}

export function updateOrderStatus(
  db: Database,
  instanceId: string,
  orderId: string,
  status: OrderStatus,
  taskId?: string,
  error: string | null = null,
): boolean {
  const result = db.run(
    `UPDATE shopee_subaccount_orders
     SET status = ?, error = ?, updatedAt = ?
     WHERE module_instance_id = ? AND orderId = ?
       AND status NOT IN ('success', 'failed')
       AND (? IS NULL OR taskId = ?)`,
    [
      status,
      error,
      new Date().toISOString(),
      instanceId,
      orderId,
      taskId ?? null,
      taskId ?? null,
    ],
  );
  return result.changes === 1;
}

export function claimQueuedOrdersForShop(
  db: Database,
  instanceId: string,
  shopUsername: string,
  enqueueTask: EnqueueOrderTask,
): OrderRecord[] {
  return db.transaction(() => {
    const queued = db.all<OrderRecord>(
      `SELECT * FROM shopee_subaccount_orders
       WHERE module_instance_id = ? AND shopUsername = ? AND status = 'queued'
       ORDER BY createdAt ASC`,
      [instanceId, shopUsername],
    );
    const claimed: OrderRecord[] = [];
    for (const order of queued) {
      const taskId = randomUUID();
      const result = db.run(
        `UPDATE shopee_subaccount_orders
         SET status = 'enqueued', taskId = ?, updatedAt = ?
         WHERE module_instance_id = ? AND orderId = ? AND status = 'queued'`,
        [taskId, new Date().toISOString(), instanceId, order.orderId],
      );
      if (result.changes !== 1) continue;
      const next: OrderRecord = {
        ...order,
        status: "enqueued",
        taskId,
        updatedAt: new Date().toISOString(),
      };
      enqueueTask(taskId, next);
      claimed.push(next);
    }
    return claimed;
  });
}

export function claimOrderForProcessing(
  db: Database,
  instanceId: string,
  orderId: string,
  taskId: string,
): boolean {
  const result = db.run(
    `UPDATE shopee_subaccount_orders
     SET status = 'processing', updatedAt = ?
     WHERE module_instance_id = ? AND orderId = ? AND taskId = ?
       AND status IN ('enqueued', 'processing')`,
    [new Date().toISOString(), instanceId, orderId, taskId],
  );
  return result.changes > 0;
}

export function updateOrderMessagesSent(
  db: Database,
  instanceId: string,
  orderId: string,
  messagesSent: number,
): void {
  db.run(
    `UPDATE shopee_subaccount_orders
     SET messagesSent = ?, updatedAt = ?
     WHERE module_instance_id = ? AND orderId = ?`,
    [messagesSent, new Date().toISOString(), instanceId, orderId],
  );
}

export function releaseOrderForRetry(
  db: Database,
  instanceId: string,
  orderId: string,
  taskId: string,
): boolean {
  const result = db.run(
    `UPDATE shopee_subaccount_orders
     SET status = 'queued', taskId = NULL, updatedAt = ?
     WHERE module_instance_id = ? AND orderId = ? AND taskId = ?
       AND status IN ('enqueued', 'processing')`,
    [new Date().toISOString(), instanceId, orderId, taskId],
  );
  return result.changes === 1;
}

export function recoverOrphanedOrders(
  db: Database,
  instanceId: string,
  enqueueTask: EnqueueOrderTask,
): number {
  return db.transaction(() => {
    const orders = db.all<OrderRecord>(
      `SELECT * FROM shopee_subaccount_orders
       WHERE module_instance_id = ?
         AND status IN ('queued', 'enqueued', 'processing')`,
      [instanceId],
    );
    let recovered = 0;
    for (const order of orders) {
      const linkedTask = order.taskId
        ? db.get<{ module_instance_id: string; status: string; type: string }>(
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
        `UPDATE shopee_subaccount_orders
         SET status = ?, taskId = ?, updatedAt = ?
         WHERE module_instance_id = ? AND orderId = ?
           AND status IN ('queued', 'enqueued', 'processing')`,
        [
          nextStatus,
          taskId,
          new Date().toISOString(),
          instanceId,
          order.orderId,
        ],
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

export function hasNonTerminalOrdersForShop(
  db: Database,
  instanceId: string,
  shopUsername: string,
): boolean {
  const row = db.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM shopee_subaccount_orders
     WHERE module_instance_id = ? AND shopUsername = ?
       AND status IN ('queued', 'enqueued', 'processing')`,
    [instanceId, shopUsername],
  );
  return (row?.count ?? 0) > 0;
}

export function markMissingShopOrdersFailed(
  db: Database,
  instanceId: string,
  missingShopUsernames: string[],
  messageFor: (username: string) => string,
): number {
  let count = 0;
  for (const username of missingShopUsernames) {
    const result = db.run(
      `UPDATE shopee_subaccount_orders
       SET status = 'failed', error = ?, updatedAt = ?
       WHERE module_instance_id = ? AND shopUsername = ?
         AND status IN ('queued', 'enqueued', 'processing')`,
      [messageFor(username), new Date().toISOString(), instanceId, username],
    );
    count += result.changes;
  }
  return count;
}

// ============================================================================
// Follow ups
// ============================================================================

export function scheduleFollowUp(
  db: Database,
  instanceId: string,
  input: {
    orderId: string;
    shopUsername: string;
    shopName: string;
    dueAt: string;
  },
): boolean {
  const result = db.run(
    `INSERT INTO shopee_subaccount_follow_ups
      (module_instance_id, orderId, shopUsername, shopName, dueAt,
       nextMessageIndex, status, updatedAt)
     VALUES (?, ?, ?, ?, ?, 0, 'pending', ?)
     ON CONFLICT(module_instance_id, orderId) DO NOTHING`,
    [
      instanceId,
      input.orderId,
      input.shopUsername,
      input.shopName,
      input.dueAt,
      new Date().toISOString(),
    ],
  );
  return result.changes === 1;
}

export function getFollowUp(
  db: Database,
  instanceId: string,
  orderId: string,
): FollowUpRecord | undefined {
  return db.get<FollowUpRecord>(
    `SELECT * FROM shopee_subaccount_follow_ups
     WHERE module_instance_id = ? AND orderId = ?`,
    [instanceId, orderId],
  );
}

export function getDueFollowUpsForShop(
  db: Database,
  instanceId: string,
  shopUsername: string,
  nowIso: string = new Date().toISOString(),
): FollowUpRecord[] {
  return db.all<FollowUpRecord>(
    `SELECT * FROM shopee_subaccount_follow_ups
     WHERE module_instance_id = ? AND shopUsername = ?
       AND status = 'pending' AND dueAt <= ?
     ORDER BY dueAt ASC`,
    [instanceId, shopUsername, nowIso],
  );
}

export function canExecuteFollowUp(
  followUp: FollowUpRecord,
  listedShopUsernames: Set<string>,
): boolean {
  return (
    followUp.status === "pending" &&
    listedShopUsernames.has(followUp.shopUsername)
  );
}

export function updateFollowUpCheckpoint(
  db: Database,
  instanceId: string,
  orderId: string,
  nextMessageIndex: number,
): void {
  db.run(
    `UPDATE shopee_subaccount_follow_ups
     SET nextMessageIndex = ?, lastError = NULL, updatedAt = ?
     WHERE module_instance_id = ? AND orderId = ?`,
    [nextMessageIndex, new Date().toISOString(), instanceId, orderId],
  );
}

export function setFollowUpStatus(
  db: Database,
  instanceId: string,
  orderId: string,
  status: FollowUpStatus,
  lastError: string | null = null,
): void {
  db.run(
    `UPDATE shopee_subaccount_follow_ups
     SET status = ?, lastError = ?, updatedAt = ?
     WHERE module_instance_id = ? AND orderId = ?`,
    [status, lastError, new Date().toISOString(), instanceId, orderId],
  );
}

export function markMissingShopFollowUpsFailed(
  db: Database,
  instanceId: string,
  missingShopUsernames: string[],
  messageFor: (username: string) => string,
): number {
  let count = 0;
  for (const username of missingShopUsernames) {
    const result = db.run(
      `UPDATE shopee_subaccount_follow_ups
       SET status = 'failed', lastError = ?, updatedAt = ?
       WHERE module_instance_id = ? AND shopUsername = ?
         AND status = 'pending'`,
      [messageFor(username), new Date().toISOString(), instanceId, username],
    );
    count += result.changes;
  }
  return count;
}

// ============================================================================
// Chat / auto-reply
// ============================================================================

export function getChatRecords(db: Database, instanceId: string): ChatRecord[] {
  return db.all<ChatRecord>(
    `SELECT * FROM shopee_subaccount_chat WHERE module_instance_id = ?`,
    [instanceId],
  );
}

export function getChatRecord(
  db: Database,
  instanceId: string,
  username: string,
  shopName: string,
): ChatRecord | undefined {
  return db.get<ChatRecord>(
    `SELECT * FROM shopee_subaccount_chat
     WHERE module_instance_id = ? AND username = ? AND shopName = ?`,
    [instanceId, username, shopName],
  );
}

export function canSendAutoReply(
  db: Database,
  instanceId: string,
  username: string,
  shopName: string,
  now = Date.now(),
): boolean {
  const record = getChatRecord(db, instanceId, username, shopName);
  if (!record?.lastReplyAt) return true;
  const last = Date.parse(record.lastReplyAt);
  if (!Number.isFinite(last)) return true;
  return now - last >= 24 * 60 * 60 * 1000;
}

export function saveChatReply(
  db: Database,
  instanceId: string,
  username: string,
  shopName: string,
  shopUsername: string | null,
  nowIso: string = new Date().toISOString(),
): void {
  db.run(
    `INSERT INTO shopee_subaccount_chat
      (module_instance_id, username, shopName, shopUsername, lastReplyAt, lastStatus, lastError)
     VALUES (?, ?, ?, ?, ?, 'replied', NULL)
     ON CONFLICT(module_instance_id, username, shopName)
     DO UPDATE SET shopUsername = excluded.shopUsername,
                   lastReplyAt = excluded.lastReplyAt,
                   lastStatus = 'replied', lastError = NULL`,
    [instanceId, username, shopName, shopUsername, nowIso],
  );
}

export function saveChatStatus(
  db: Database,
  instanceId: string,
  username: string,
  shopName: string,
  shopUsername: string | null,
  status: string,
  lastError: string | null = null,
): void {
  db.run(
    `INSERT INTO shopee_subaccount_chat
      (module_instance_id, username, shopName, shopUsername, lastReplyAt, lastStatus, lastError)
     VALUES (?, ?, ?, ?, NULL, ?, ?)
     ON CONFLICT(module_instance_id, username, shopName)
     DO UPDATE SET shopUsername = COALESCE(excluded.shopUsername, shopUsername),
                   lastStatus = excluded.lastStatus,
                   lastError = excluded.lastError`,
    [instanceId, username, shopName, shopUsername, status, lastError],
  );
}

export type OrderStatus =
  | "queued"
  | "enqueued"
  | "processing"
  | "success"
  | "failed";

export interface OrderRecord {
  module_instance_id: string;
  orderId: string;
  shopUsername: string;
  shopName: string;
  status: OrderStatus;
  error: string | null;
  taskId: string | null;
  messagesSent?: number;
  createdAt: string;
  updatedAt: string;
}

export interface ShopRecord {
  module_instance_id: string;
  shopUsername: string;
  shopName: string;
  lastSeenAt: string;
  listed: number;
}

export type FollowUpStatus = "pending" | "done" | "failed" | "cancelled";

export interface FollowUpRecord {
  module_instance_id: string;
  orderId: string;
  shopUsername: string;
  shopName: string;
  dueAt: string;
  nextMessageIndex: number;
  status: FollowUpStatus;
  lastError: string | null;
  updatedAt: string;
}

export interface ChatRecord {
  module_instance_id: string;
  username: string;
  shopName: string;
  shopUsername: string | null;
  lastReplyAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
}

export interface RuntimeStateRecord {
  module_instance_id: string;
  suspended_reason: string | null;
  failure_count: number;
  credential_hash: string | null;
  notice_request_id: string | null;
  submit_request_id: string | null;
  updated_at: string;
}

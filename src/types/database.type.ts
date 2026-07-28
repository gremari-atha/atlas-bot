import type { TaskStatus } from "./task.type.js";

export interface KVStoreRow {
  key: string;
  value: string;
  updated_at: string;
}

export interface TaskRow {
  id: string;
  execution_id: string | null;
  module_instance_id: string;
  type: string;
  source: string; // 'EXTERNAL' | 'INTERNAL'
  status: TaskStatus;
  payload: string; // JSON string
  execute_at: string;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  error: string | null;
  max_retries: number;
  retry_count: number;
  reported: number;
}

export interface TaskReportRow {
  completion_id: string;
  task_id: string;
  execution_id: string;
  status: "COMPLETED" | "FAILED";
  message: string | null;
  state: "PENDING" | "ACKED";
  attempt_count: number;
  last_attempt_at: string | null;
  acked_at: string | null;
  ack_error: string | null;
  created_at: string;
}

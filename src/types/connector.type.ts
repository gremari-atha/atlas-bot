export interface ConnectorConnectErrorData {
  type: string;
  message: string;
}

export interface DispatchTaskData {
  taskId: string;
  executionId?: string;
  module?: string;
  moduleInstanceId?: string;
  type?: string;
  executeAt?: string;
  payload: Record<string, unknown>;
  maxRetries?: number;
  options?: {
    maxRetries?: number;
  };
}

export interface TaskDoneData {
  taskId: string;
  executionId: string;
  completionId: string;
  status: "COMPLETED" | "FAILED";
  message?: string;
}

export interface RejectTaskData {
  taskId: string;
  executionId?: string;
  message: string;
}

export interface EventData {
  eventName: string;
  payload: unknown;
}

export interface EmailContextEvent {
  version: 1;
  event_id: string;
  tenant_id: string;
  mailbox_email: string;
  context: string;
  occurred_at: string;
  subject: string;
  extract_method: string;
  data: string;
  provider?: string;
  provider_message_id?: string;
}

export interface EmailContextSubscription {
  subscriptionId: string;
  eventName: string;
}

export interface TaskDoneAckData {
  taskId: string;
  executionId: string;
  completionId: string;
  status: "success" | "error";
  duplicate: boolean;
  retryable?: boolean;
  message?: string;
}

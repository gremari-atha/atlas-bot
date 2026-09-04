export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogContext {
  instanceId?: string;
  [key: string]: unknown;
}

// Only a worker that requested restart may use this code to ask the launcher
// for a replacement. Ordinary exit/crash codes never trigger a restart loop.
export const RESTART_EXIT_CODE = 75;

export type StopReason = "stop" | "restart";

export function isControlMessage(
  value: unknown,
): value is { type: "atlas:control"; action: StopReason } {
  if (!value || typeof value !== "object") return false;
  const message = value as Record<string, unknown>;
  return (
    message.type === "atlas:control" &&
    (message.action === "stop" || message.action === "restart")
  );
}

import { randomUUID } from "node:crypto";
import type { EventBus } from "./EventBus.js";
import type { Logger } from "./Logger.js";

export type AttentionKind = "otp" | "submit" | "notice" | "live_assist";
export type AttentionStatus =
  | "pending"
  | "processing"
  | "resolved"
  | "expired"
  | "cancelled";
export type AttentionResolvedBy = "dashboard" | "manual" | "bot" | "system";

export interface AttentionRequest {
  id: string;
  moduleInstanceId?: string | null;
  kind: AttentionKind;
  status: AttentionStatus;
  title?: string | null;
  prompt?: string | null;
  payload: Record<string, unknown>;
  sensitive: boolean;
  attempt: number;
  lastError?: string | null;
  expiresAt?: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string | null;
  resolvedBy?: AttentionResolvedBy | null;
  resolvedNote?: string | null;
}

export interface AttentionCreateInput {
  id?: string;
  moduleInstanceId?: string | null;
  kind: AttentionKind;
  title?: string;
  prompt?: string;
  payload?: Record<string, unknown>;
  sensitive?: boolean;
  attempt?: number;
  lastError?: string | null;
  expiresAt?: Date | string | null;
}

export interface AttentionUpdatePatch {
  status?: AttentionStatus;
  title?: string | null;
  prompt?: string | null;
  payload?: Record<string, unknown>;
  attempt?: number;
  lastError?: string | null;
  clearError?: boolean;
  expiresAt?: Date | string | null;
  resolvedAt?: Date | string | null;
  resolvedBy?: AttentionResolvedBy | null;
  resolvedNote?: string | null;
}

export interface AttentionResponseEvent {
  requestId: string;
  botName?: string;
  moduleInstanceId?: string | null;
  kind?: AttentionKind;
  value?: string;
}

type Handler = (event: AttentionResponseEvent) => void | Promise<void>;

const TERMINAL_STATUSES: AttentionStatus[] = [
  "resolved",
  "expired",
  "cancelled",
];

export function isTerminalAttentionStatus(status: AttentionStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

function toIso(value?: Date | string | null): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : value;
}

/**
 * Durable Attention Request client shared by all modules of a bot process.
 * The bot is the producer of requests; the server persists them and forwards
 * dashboard responses back over the same WebSocket connection.
 */
export class AttentionService {
  private readonly active = new Map<string, AttentionRequest>();
  private readonly respondHandlers = new Map<string, Handler>();
  private readonly resendHandlers = new Map<string, Handler>();
  private readonly pendingOutbound = new Map<
    string,
    { event: string; data: Record<string, unknown> }
  >();
  private connected = false;
  private listenersAttached = false;

  constructor(
    private readonly eventBus: EventBus,
    private readonly logger: Logger,
  ) {}

  private ensureListeners(): void {
    if (this.listenersAttached) return;
    this.listenersAttached = true;
    this.eventBus.on("socket:status", this.socketStatusHandler);
    this.eventBus.on("attention:respond", this.respondEventBusHandler);
    this.eventBus.on("attention:resend", this.resendEventBusHandler);
    // Ask Connector for the current socket state so a request created after
    // the connection was established is sent immediately.
    this.eventBus.emit("socket:request-status");
  }

  dispose(): void {
    if (!this.listenersAttached) return;
    this.listenersAttached = false;
    this.eventBus.off("socket:status", this.socketStatusHandler);
    this.eventBus.off("attention:respond", this.respondEventBusHandler);
    this.eventBus.off("attention:resend", this.resendEventBusHandler);
  }

  private readonly socketStatusHandler = (status: {
    isConnected: boolean;
  }): void => {
    this.applyConnected(status?.isConnected === true);
  };

  private readonly respondEventBusHandler = (
    data: AttentionResponseEvent,
  ): void => {
    void this.dispatchHandler(this.respondHandlers, "respond", data);
  };

  private readonly resendEventBusHandler = (
    data: AttentionResponseEvent,
  ): void => {
    void this.dispatchHandler(this.resendHandlers, "resend", data);
  };

  setConnected(connected: boolean): void {
    this.ensureListeners();
    this.applyConnected(connected);
  }

  private applyConnected(connected: boolean): void {
    const wasConnected = this.connected;
    this.connected = connected;
    if (connected && !wasConnected) {
      this.flushOutbound();
      this.reconcile();
    }
  }

  isConnected(): boolean {
    return this.connected;
  }

  create(input: AttentionCreateInput): AttentionRequest {
    this.ensureListeners();
    const now = new Date().toISOString();
    const request: AttentionRequest = {
      id: input.id ?? randomUUID(),
      moduleInstanceId: input.moduleInstanceId ?? null,
      kind: input.kind,
      status: "pending",
      title: input.title ?? null,
      prompt: input.prompt ?? null,
      payload: input.payload ?? {},
      sensitive: input.sensitive ?? input.kind === "otp",
      attempt: input.attempt ?? 0,
      lastError: input.lastError ?? null,
      expiresAt: toIso(input.expiresAt) ?? null,
      createdAt: now,
      updatedAt: now,
      resolvedAt: null,
      resolvedBy: null,
      resolvedNote: null,
    };
    this.active.set(request.id, request);
    this.queueOrSend("bot:attention-create", {
      id: request.id,
      moduleInstanceId: request.moduleInstanceId,
      kind: request.kind,
      title: request.title,
      prompt: request.prompt,
      payload: request.payload,
      sensitive: request.sensitive,
      attempt: request.attempt,
      lastError: request.lastError,
      expiresAt: request.expiresAt,
    });
    return request;
  }

  get(id: string): AttentionRequest | undefined {
    return this.active.get(id);
  }

  getActiveIds(): string[] {
    return Array.from(this.active.keys());
  }

  update(
    id: string,
    patch: AttentionUpdatePatch,
  ): AttentionRequest | undefined {
    const existing = this.active.get(id);
    if (!existing) return undefined;
    const next: AttentionRequest = {
      ...existing,
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
      ...(patch.payload !== undefined ? { payload: patch.payload } : {}),
      ...(patch.attempt !== undefined ? { attempt: patch.attempt } : {}),
      ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
      ...(patch.clearError ? { lastError: null } : {}),
      ...(patch.expiresAt !== undefined
        ? { expiresAt: toIso(patch.expiresAt) }
        : {}),
      ...(patch.resolvedBy !== undefined
        ? { resolvedBy: patch.resolvedBy }
        : {}),
      ...(patch.resolvedNote !== undefined
        ? { resolvedNote: patch.resolvedNote }
        : {}),
      updatedAt: new Date().toISOString(),
    };
    if (patch.status && isTerminalAttentionStatus(patch.status)) {
      next.resolvedAt =
        toIso(patch.resolvedAt) ?? next.resolvedAt ?? new Date().toISOString();
    } else if (patch.resolvedAt !== undefined) {
      next.resolvedAt = toIso(patch.resolvedAt);
    }
    this.active.set(id, next);

    const data: Record<string, unknown> = { id };
    if (patch.status !== undefined) data.status = patch.status;
    if (patch.title !== undefined) data.title = patch.title;
    if (patch.prompt !== undefined) data.prompt = patch.prompt;
    if (patch.payload !== undefined) data.payload = patch.payload;
    if (patch.attempt !== undefined) data.attempt = patch.attempt;
    if (patch.clearError) data.clearError = true;
    if (patch.lastError !== undefined) data.lastError = patch.lastError;
    if (patch.expiresAt !== undefined)
      data.expiresAt = toIso(patch.expiresAt) ?? null;
    if (patch.resolvedAt !== undefined)
      data.resolvedAt = toIso(patch.resolvedAt) ?? null;
    if (patch.resolvedBy !== undefined) data.resolvedBy = patch.resolvedBy;
    if (patch.resolvedNote !== undefined)
      data.resolvedNote = patch.resolvedNote;
    this.queueOrSend("bot:attention-update", data);

    if (patch.status && isTerminalAttentionStatus(patch.status)) {
      this.respondHandlers.delete(id);
      this.resendHandlers.delete(id);
      this.active.delete(id);
    }
    return next;
  }

  resolve(
    id: string,
    options: {
      status?: "resolved" | "cancelled" | "expired";
      resolvedBy?: AttentionResolvedBy;
      note?: string;
    } = {},
  ): AttentionRequest | undefined {
    return this.update(id, {
      status: options.status ?? "resolved",
      resolvedBy: options.resolvedBy ?? "bot",
      resolvedNote: options.note ?? null,
    });
  }

  remove(id: string): void {
    this.active.delete(id);
    this.respondHandlers.delete(id);
    this.resendHandlers.delete(id);
  }

  /**
   * Send an update for a request that is not tracked in this process (for
   * example a notice resolved by a hot-reloaded module instance).
   */
  updateDetached(
    id: string,
    patch: AttentionUpdatePatch & { status?: AttentionStatus },
  ): void {
    this.ensureListeners();
    const data: Record<string, unknown> = { id };
    if (patch.status !== undefined) data.status = patch.status;
    if (patch.title !== undefined) data.title = patch.title;
    if (patch.prompt !== undefined) data.prompt = patch.prompt;
    if (patch.payload !== undefined) data.payload = patch.payload;
    if (patch.attempt !== undefined) data.attempt = patch.attempt;
    if (patch.clearError) data.clearError = true;
    if (patch.lastError !== undefined) data.lastError = patch.lastError;
    if (patch.expiresAt !== undefined)
      data.expiresAt = toIso(patch.expiresAt) ?? null;
    if (patch.resolvedAt !== undefined)
      data.resolvedAt = toIso(patch.resolvedAt) ?? null;
    if (patch.resolvedBy !== undefined) data.resolvedBy = patch.resolvedBy;
    if (patch.resolvedNote !== undefined)
      data.resolvedNote = patch.resolvedNote;
    this.queueOrSend("bot:attention-update", data);
  }

  onRespond(id: string, handler: Handler): void {
    this.ensureListeners();
    this.respondHandlers.set(id, handler);
  }

  onResend(id: string, handler: Handler): void {
    this.ensureListeners();
    this.resendHandlers.set(id, handler);
  }

  offHandlers(id: string): void {
    this.respondHandlers.delete(id);
    this.resendHandlers.delete(id);
  }

  reconcile(): void {
    if (!this.connected) return;
    this.eventBus.emit("socket:send", {
      event: "bot:attention-reconcile",
      data: { requestIds: this.getActiveIds() },
    });
  }

  private async dispatchHandler(
    handlers: Map<string, Handler>,
    label: string,
    event: AttentionResponseEvent,
  ): Promise<void> {
    if (!event?.requestId) return;
    const handler = handlers.get(event.requestId);
    if (!handler) {
      this.logger.debug(
        `Ignoring attention ${label} for inactive request ${event.requestId}`,
      );
      return;
    }
    try {
      await handler(event);
    } catch (error) {
      this.logger.error(
        `Attention ${label} handler failed for ${event.requestId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private queueOrSend(event: string, data: Record<string, unknown>): void {
    if (this.connected) {
      this.eventBus.emit("socket:send", { event, data });
      return;
    }
    const id = String(data.id ?? "");
    // Keep insertion order: a queued create must flush before queued updates.
    const key = `${event}:${id}`;
    if (this.pendingOutbound.has(key)) this.pendingOutbound.delete(key);
    this.pendingOutbound.set(key, { event, data });
  }

  private flushOutbound(): void {
    for (const { event, data } of this.pendingOutbound.values()) {
      this.eventBus.emit("socket:send", { event, data });
    }
    this.pendingOutbound.clear();
  }
}

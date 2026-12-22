/**
 * Connector - Standard WebSocket client for external server communication
 */

import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import type { AppConfig, ConnectorConfig } from "../types/config.type.js";
import type {
  DispatchTaskData,
  EventData,
  RejectTaskData,
  TaskDoneAckData,
  TaskDoneData,
} from "../types/connector.type.js";
import type { TaskReportRow, TaskRow } from "../types/database.type.js";
import type { TaskInput } from "../types/task.type.js";
import { type AuthCredentials, authHeaders } from "./auth.js";
import { ConfigLoader } from "./ConfigLoader.js";
import { mergeTransportConfig, sanitizeConfig } from "./config-transport.js";
import type { Database } from "./Database.js";
import type { EventBus } from "./EventBus.js";
import type { Logger } from "./Logger.js";
import type { TaskManager } from "./TaskManager.js";

interface GetStatusPayload {
  requestId: string;
  statusEndpoint: string;
}

interface CustomWebSocket extends WebSocket {
  id?: string;
}

function getSocketBaseUrl(apiUrl: string): string {
  const url = new URL(apiUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/$/, "")}/ws`;
  return url.toString();
}

export class Connector {
  private socketBaseUrl: string;
  private appName: string;
  private config: ConnectorConfig;
  private authCredentials: AuthCredentials;
  private db: Database;
  private taskManager: TaskManager;
  private logger: Logger;
  private eventBus: EventBus;

  private socket: CustomWebSocket | null = null;
  private isConnected: boolean = false;
  private reconnectTimeout: NodeJS.Timeout | null = null;
  private reconnectDelay = 1000;
  private maxReconnectDelay = 30000;
  private intentionalDisconnect = false;
  private configUpdateQueue: Promise<void> = Promise.resolve();

  private pingInterval: NodeJS.Timeout | null = null;
  private pongTimeout: NodeJS.Timeout | null = null;
  private reportRetryInterval: NodeJS.Timeout | null = null;
  private isSendingReports = false;
  private restartPromise: Promise<void> | null = null;
  private shuttingDown = false;

  constructor(
    config: AppConfig,
    authCredentials: AuthCredentials,
    db: Database,
    taskManager: TaskManager,
    logger: Logger,
    eventBus: EventBus,
    private readonly requestRestart?: () => Promise<void>,
  ) {
    this.socketBaseUrl = getSocketBaseUrl(config.app.api_url);
    this.appName = config.app.name;
    this.config = config.connector;
    this.authCredentials = authCredentials;
    this.db = db;
    this.taskManager = taskManager;
    this.logger = logger;
    this.eventBus = eventBus;

    // Register EventBus listeners once during initialization
    this.listenToEventBus();
  }

  /**
   * Connect to the server
   */
  async connect(): Promise<void> {
    if (this.shuttingDown) throw new Error("Connector is shutting down");
    if (!this.config.enabled) {
      this.logger.info("Connector is disabled");
      return;
    }

    this.intentionalDisconnect = false;

    return new Promise((resolve, reject) => {
      this.logger.info(`Connecting to server: ${this.socketBaseUrl}`);

      if (this.reconnectTimeout) {
        clearTimeout(this.reconnectTimeout);
        this.reconnectTimeout = null;
      }

      const wsUrl = new URL(this.socketBaseUrl);
      wsUrl.searchParams.set("token", this.authCredentials.apiKey);
      wsUrl.searchParams.set("connection_name", this.appName);
      wsUrl.searchParams.set("connection_type", "BOT");

      const socket = new WebSocket(wsUrl.toString()) as CustomWebSocket;
      this.socket = socket;

      let resolved = false;

      socket.on("open", () => {
        this.logger.info(
          "WebSocket connection opened, waiting for authentication...",
        );
      });

      socket.on("pong", () => {
        if (this.pongTimeout) {
          clearTimeout(this.pongTimeout);
          this.pongTimeout = null;
        }
      });

      socket.on("message", (rawData) => {
        const messages = rawData
          .toString()
          .split("\n")
          .filter((message) => message.trim() !== "");

        for (const message of messages) {
          try {
            const parsed = JSON.parse(message);
            const { event, data } = parsed;

            if (event === "connect_error") {
              const fatalErrors = [
                "ValidationError",
                "InternalServerError",
                "InvalidTokenError",
              ];
              if (data && fatalErrors.includes(data.type)) {
                this.intentionalDisconnect = true;
                socket.close();
                if (!resolved) {
                  resolved = true;
                  reject(new Error(data.message));
                }
                return;
              }
            }

            if (event === "connected") {
              socket.id = data.id;
              this.isConnected = true;
              this.logger.info(
                `Connected and authenticated with ID: ${data.id}`,
              );
              this.broadcastSocketStatus();
              this.reconnectDelay = 1000;
              this.startHeartbeat();
              this.startReportRetryLoop();
              this.sendPendingReports().catch((err) => {
                this.logger.error(
                  `Error syncing pending task reports: ${err.message}`,
                );
              });
              if (!resolved) {
                resolved = true;
                resolve();
              }
              continue;
            }

            if (this.isConnected) {
              switch (event) {
                case "task-dispatch":
                  this.handleTaskDispatch(data);
                  break;
                case "task-done-ack":
                  this.handleTaskDoneAck(data);
                  break;
                case "event":
                  this.handleEvent(data);
                  break;
                case "get_status":
                  this.handleGetStatus(data);
                  break;
                case "bot:config-request":
                  this.handleConfigRequest(data);
                  break;
                case "bot:config-update":
                  this.handleConfigUpdate(data);
                  break;
                case "bot:standby":
                  this.handleStandby(true);
                  break;
                case "bot:resume":
                  this.handleStandby(false);
                  break;
                case "bot:restart":
                  this.handleRestart();
                  break;
                case "command:input-response":
                  this.eventBus.emit(
                    `command:input:${data.commandId}`,
                    data.value,
                  );
                  break;
                case "attention:respond":
                case "attention:resend":
                  this.eventBus.emit(event, data);
                  break;
                case "live-assist:join":
                case "live-assist:leave":
                case "live-assist:input":
                case "live-assist:finish":
                case "live-assist:cancel":
                case "live-assist:viewer-left":
                  this.eventBus.emit(event, data);
                  break;
                case "subscribe-event-ack":
                case "unsubscribe-event-ack":
                case "subscribe-email-context-ack":
                case "unsubscribe-email-context-ack":
                  if (data?.requestId) {
                    this.eventBus.emit(`socket:ack:${data.requestId}`, data);
                  }
                  break;
              }
            }
          } catch (error) {
            this.logger.error(
              `Error parsing WS message: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      });

      socket.on("close", (code, reason) => {
        const reasonStr = reason.toString() || `code ${code}`;
        this.handleClose(reasonStr);
        if (!resolved) {
          resolved = true;
          reject(new Error(`WebSocket closed before auth: ${reasonStr}`));
        }
      });

      socket.on("error", (error) => {
        this.logger.error(`Socket error: ${error.message}`);
      });
    });
  }

  /**
   * Disconnect from the server
   */
  disconnect(): void {
    this.intentionalDisconnect = true;
    this.stopHeartbeat();
    this.stopReportRetryLoop();
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
    if (this.socket) {
      this.socket.close();
      this.socket = null;
      this.isConnected = false;
      this.logger.info("Disconnected from server");
    }
  }

  /**
   * Check if connected
   */
  getIsConnected(): boolean {
    return this.isConnected;
  }

  async prepareShutdown(): Promise<void> {
    this.shuttingDown = true;
    // An in-flight transport reconfiguration may be waiting for authentication.
    // Cancel that wait rather than blocking shutdown forever; established
    // sockets remain available for task acknowledgements during the drain.
    if (this.socket && !this.isConnected) this.disconnect();
    await this.configUpdateQueue;
  }

  async reconfigure(
    config: AppConfig,
    authCredentials: AuthCredentials,
  ): Promise<void> {
    const socketBaseUrl = getSocketBaseUrl(config.app.api_url);
    const transportChanged =
      socketBaseUrl !== this.socketBaseUrl ||
      config.app.name !== this.appName ||
      authCredentials.apiKey !== this.authCredentials.apiKey ||
      config.connector.enabled !== this.config.enabled;

    if (transportChanged) this.disconnect();
    this.socketBaseUrl = socketBaseUrl;
    this.appName = config.app.name;
    this.config = config.connector;
    this.authCredentials = authCredentials;

    if (transportChanged && this.config.enabled && !this.shuttingDown) {
      await this.connect();
    }
  }

  /**
   * Handle close event and schedule reconnection
   */
  private handleClose(reason: string): void {
    this.isConnected = false;
    this.stopHeartbeat();
    this.stopReportRetryLoop();
    this.logger.warn(`Disconnected from server: ${reason}`);
    this.broadcastSocketStatus();

    if (this.config.enabled && !this.intentionalDisconnect) {
      if (this.reconnectTimeout) {
        clearTimeout(this.reconnectTimeout);
      }
      this.logger.info(`Reconnecting in ${this.reconnectDelay}ms...`);
      this.reconnectTimeout = setTimeout(() => {
        this.reconnectDelay = Math.min(
          this.reconnectDelay * 2,
          this.maxReconnectDelay,
        );
        this.connect().catch((err) => {
          this.logger.error(`Reconnection attempt failed: ${err.message}`);
        });
      }, this.reconnectDelay);
    }
  }

  /**
   * Handle task-dispatch event
   * Unified handler untuk trigger dan scheduled tasks
   */
  private handleTaskDispatch(data: DispatchTaskData): void {
    try {
      this.logger.info(
        `Received task-dispatch: ${data.taskId} for module ${data.module}`,
      );

      const executionId = data.executionId ?? "";
      if (!data.module) {
        this.persistDispatchRejection(data, "Module is required");
        return;
      }

      const existing = this.db.get<TaskRow>(
        "SELECT * FROM sys_tasks WHERE id = ?",
        [data.taskId],
      );

      const configuredInstanceId = this.taskManager.resolveModuleInstanceId(
        data.module,
        data.moduleInstanceId,
      );
      if (existing) {
        if ((existing.execution_id ?? "") !== executionId) {
          this.emitTaskReject({
            taskId: data.taskId,
            executionId,
            message: "Task ID is already associated with another execution",
          });
          return;
        }

        const terminal =
          existing.status === "COMPLETED" || existing.status === "FAILED";
        const configuredModule = this.taskManager
          .getConfig()
          .modules.find(({ name }) => name === existing.module_instance_id);
        const persistedRejectionMatches =
          existing.module_instance_id ===
          `__rejected__:${data.module ?? "unknown"}`;
        const reloadTargetName = existing.module_instance_id.startsWith(
          "__reload__:",
        )
          ? existing.module_instance_id.slice("__reload__:".length)
          : null;
        const reloadDispatchMatches = reloadTargetName
          ? this.taskManager
              .getConfig()
              .modules.some(
                ({ module, name }) =>
                  module === data.module && name === reloadTargetName,
              )
          : false;
        const moduleMatches = configuredModule
          ? configuredModule.module === data.module &&
            (!data.moduleInstanceId ||
              data.moduleInstanceId === existing.module_instance_id)
          : persistedRejectionMatches ||
            reloadDispatchMatches ||
            configuredInstanceId === existing.module_instance_id;
        const incomingPayload = stableJson(data.payload ?? {});
        let storedPayload: string;
        try {
          storedPayload = stableJson(JSON.parse(existing.payload));
        } catch {
          storedPayload = existing.payload;
        }
        const incomingType = data.type || "processTask";
        if (
          !moduleMatches ||
          existing.type !== incomingType ||
          storedPayload !== incomingPayload
        ) {
          this.emitTaskReject({
            taskId: data.taskId,
            executionId,
            message: "Conflicting duplicate task dispatch",
          });
          return;
        }

        this.emitTaskAccept(data.taskId, executionId);
        if (terminal) {
          void this.sendTaskReport(data.taskId, executionId, true);
        }
        return;
      }

      if (!configuredInstanceId) {
        const candidates = this.taskManager
          .getConfig()
          .modules.filter(
            ({ module, enabled }) =>
              module === data.module && enabled !== false,
          );
        const message = data.moduleInstanceId
          ? `Module instance not found or mismatched: ${data.moduleInstanceId}`
          : candidates.length > 1
            ? `Module instance is required for ambiguous module: ${data.module}`
            : `Module not found: ${data.module}`;
        this.logger.error(message);
        this.persistDispatchRejection(data, message);
        return;
      }

      const instanceId = configuredInstanceId;

      // Enqueue task with server's taskId and EXTERNAL source
      const taskInput: TaskInput = {
        id: data.taskId,
        executionId,
        moduleInstanceId: instanceId,
        type: data.type || "processTask",
        source: "EXTERNAL", // Mark as external task for status reporting
        payload: data.payload,
        executeAt: data.executeAt ? new Date(data.executeAt) : undefined,
        maxRetries: data.maxRetries ?? data.options?.maxRetries,
      };

      this.taskManager.enqueueTask(taskInput);
      this.emitTaskAccept(data.taskId, executionId);
      this.logger.info(
        `Task enqueued: ${data.taskId} for instance ${instanceId}`,
      );
    } catch (error) {
      this.logger.error(
        `Error handling task-dispatch: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
      this.emitTaskReject({
        taskId: data.taskId,
        executionId: data.executionId,
        message: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }

  private emitTaskAccept(taskId: string, executionId: string): void {
    if (!this.socket || !this.isConnected) return;
    try {
      this.socket.send(
        JSON.stringify({
          event: "task-accept",
          data: { taskId, executionId },
        }),
      );
    } catch (error) {
      this.logger.warn(
        `Task ${taskId} is stored locally but task-accept could not be sent: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private persistDispatchRejection(
    data: DispatchTaskData,
    message: string,
  ): void {
    const executionId = data.executionId ?? "";
    if (!executionId) {
      this.emitTaskReject({ taskId: data.taskId, executionId, message });
      return;
    }

    try {
      const completionId = randomUUID();
      const now = new Date().toISOString();
      this.db.transaction(() => {
        this.db.run(
          `INSERT INTO sys_tasks
            (id, execution_id, module_instance_id, type, source, status, payload,
             execute_at, created_at, completed_at, error, max_retries, retry_count, reported)
           VALUES (?, ?, ?, ?, 'EXTERNAL', 'FAILED', ?, ?, ?, ?, ?, 0, 0, 0)`,
          [
            data.taskId,
            executionId,
            `__rejected__:${data.module ?? "unknown"}`,
            data.type || "processTask",
            JSON.stringify(data.payload ?? {}),
            now,
            now,
            now,
            message,
          ],
        );
        this.db.run(
          `INSERT INTO sys_task_reports
            (completion_id, task_id, execution_id, status, message)
           VALUES (?, ?, ?, 'FAILED', ?)`,
          [completionId, data.taskId, executionId, message],
        );
      });
      this.sendTaskReport(data.taskId, executionId);
    } catch (error) {
      this.logger.error(
        `Failed to persist task rejection ${data.taskId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      this.emitTaskReject({ taskId: data.taskId, executionId, message });
    }
  }

  /**
   * Handle event event
   */
  private handleEvent(data: EventData): void {
    try {
      this.logger.info(`Received event: ${data.eventName}`);
      this.eventBus.emit(data.eventName, data.payload);
    } catch (error) {
      this.logger.error(
        `Error handling event: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
    }
  }

  /**
   * Emit task-reject event ke server
   */
  private emitTaskReject(data: RejectTaskData): void {
    if (!this.socket || !this.isConnected) {
      this.logger.warn("Cannot emit task-reject: not connected");
      return;
    }
    this.socket.send(JSON.stringify({ event: "task-reject", data }));
    this.logger.info(`Emitted task-reject for ${data.taskId}: ${data.message}`);
  }

  /**
   * Emit task-done event ke server
   */
  private emitTaskDone(data: TaskDoneData): boolean {
    if (!this.socket || !this.isConnected) {
      this.logger.warn("Cannot emit task-done: not connected");
      return false;
    }
    try {
      this.socket.send(JSON.stringify({ event: "task-done", data }));
      this.logger.info(`Emitted task-done for ${data.taskId}: ${data.status}`);
      return true;
    } catch (error) {
      this.logger.error(
        `Cannot emit task-done: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  private broadcastSocketStatus(): void {
    const clientId = this.isConnected && this.socket ? this.socket.id : null;
    this.eventBus.emit("socket:status", {
      clientId,
      isConnected: this.isConnected,
    });
  }

  /**
   * Subscribe ke EventBus untuk menerima task completion events
   * Hanya task dengan source 'EXTERNAL' yang dikirim ke server
   */
  private listenToEventBus(): void {
    this.eventBus.on<{
      taskId: string;
      source: string;
      executionId: string;
      completionId?: string;
    }>("task:completed", (data) => {
      if (data?.source === "EXTERNAL" && data.completionId) {
        void this.sendTaskReport(data.taskId, data.executionId);
      }
    });

    this.eventBus.on<{
      taskId: string;
      error: string;
      source: string;
      executionId: string;
      completionId?: string;
    }>("task:failed", (data) => {
      if (data?.source === "EXTERNAL" && data.completionId) {
        void this.sendTaskReport(data.taskId, data.executionId);
      }
    });

    this.eventBus.on("socket:request-status", () => {
      this.broadcastSocketStatus();
    });

    // Listen for socket:send event to send raw messages
    this.eventBus.on<{ event: string; data: unknown }>("socket:send", (msg) => {
      if (this.socket && this.isConnected) {
        this.socket.send(JSON.stringify(msg));
        this.logger.debug(`Sent WebSocket message: ${msg.event}`);
      } else {
        this.logger.warn(
          `Cannot send WebSocket message: not connected (${msg.event})`,
        );
      }
    });

    // Listen for log:new to stream bot logs over WS in real-time
    this.eventBus.on<{ level: string; message: string; timestamp: string }>(
      "log:new",
      (logData) => {
        if (this.socket && this.isConnected) {
          this.socket.send(
            JSON.stringify({
              event: "bot:log",
              data: logData,
            }),
          );
        }
      },
    );
  }

  private handleConfigRequest(data?: { requestId?: string }): void {
    if (this.socket && this.isConnected) {
      const response = sanitizeConfig(
        this.taskManager.getConfig(),
        this.taskManager.getModuleSchemas(),
      );
      this.socket.send(
        JSON.stringify({
          event: "bot:config-response",
          data: {
            requestId: data?.requestId,
            ...response,
          },
        }),
      );
      this.logger.info("Sent config response with schemas to server");
    }
  }

  private async handleConfigUpdate(data: {
    requestId?: string;
    config: AppConfig;
  }): Promise<void> {
    if (this.shuttingDown) {
      this.sendConfigUpdateResult(
        data.requestId,
        "error",
        "Application is shutting down",
      );
      return;
    }
    const apply = () => this.applyConfigUpdate(data);
    const operation = this.configUpdateQueue.then(apply, apply);
    this.configUpdateQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  private async applyConfigUpdate(data: {
    requestId?: string;
    config: AppConfig;
  }): Promise<void> {
    const previousConfig = structuredClone(this.taskManager.getConfig());
    const previousCredentials = { apiKey: previousConfig.api.api_key };
    try {
      this.logger.info(
        "Received config-update from server, merging and writing to config.toml...",
      );

      const loader = new ConfigLoader();
      const mergedConfig = mergeTransportConfig(
        data.config,
        previousConfig,
        this.taskManager.getModuleSchemas(),
      );
      const validatedConfig = loader.validate(mergedConfig);
      const nextCredentials = { apiKey: validatedConfig.api.api_key };
      this.logger.reconfigure(
        validatedConfig.logger,
        nextCredentials,
        validatedConfig.app.api_url,
        validatedConfig.app.name,
      );
      try {
        await this.taskManager.updateConfig(validatedConfig);
        await this.reconfigure(validatedConfig, nextCredentials);
      } catch (error) {
        this.logger.reconfigure(
          previousConfig.logger,
          previousCredentials,
          previousConfig.app.api_url,
          previousConfig.app.name,
        );
        await this.taskManager.updateConfig(previousConfig);
        await this.reconfigure(previousConfig, previousCredentials);
        throw error;
      }
      try {
        loader.save(validatedConfig);
      } catch (saveError) {
        this.logger.reconfigure(
          previousConfig.logger,
          previousCredentials,
          previousConfig.app.api_url,
          previousConfig.app.name,
        );
        await this.taskManager.updateConfig(previousConfig);
        await this.reconfigure(previousConfig, previousCredentials);
        throw saveError;
      }
      this.logger.info("config.toml updated successfully");
      this.sendConfigUpdateResult(data.requestId, "success");
    } catch (err) {
      this.logger.error(
        `Failed to apply config update: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.sendConfigUpdateResult(
        data.requestId,
        "error",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private sendConfigUpdateResult(
    requestId: string | undefined,
    status: "success" | "error",
    message?: string,
  ): void {
    if (!this.socket || !this.isConnected) return;
    const response = sanitizeConfig(
      this.taskManager.getConfig(),
      this.taskManager.getModuleSchemas(),
    );
    this.socket.send(
      JSON.stringify({
        event: "bot:config-update-result",
        data: { requestId, status, message, ...response },
      }),
    );
  }

  private async handleStandby(standby: boolean): Promise<void> {
    try {
      if (this.shuttingDown) throw new Error("Application is shutting down");
      await this.taskManager.setStandby(standby);
      if (standby && this.taskManager.hasPausedInstances()) {
        this.logger.warn(
          "Standby ditunda karena module instance sedang di-pause (Live Assist aktif)",
        );
        return;
      }
      const status = standby ? "STANDBY" : "ACTIVE";
      if (this.socket && this.isConnected) {
        this.socket.send(
          JSON.stringify({
            event: "bot:status-change",
            data: {
              botName: this.appName,
              status,
            },
          }),
        );
      }
    } catch (err) {
      this.logger.error(
        `Failed to change standby state: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private handleRestart(): Promise<void> {
    if (this.restartPromise) return this.restartPromise;
    this.restartPromise = Promise.resolve().then(async () => {
      let failure: string | undefined;
      try {
        if (this.shuttingDown) throw new Error("Application is shutting down");
        if (!this.requestRestart)
          throw new Error("Restart lifecycle is unavailable");
        await this.requestRestart();
        this.logger.warn(
          "Restart request accepted; draining before replacement...",
        );
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
        this.logger.error(`Failed to request restart: ${failure}`);
        this.restartPromise = null;
      }
      if (this.socket && this.isConnected) {
        try {
          // Accepted, not a claim that the replacement has started successfully.
          this.socket.send(
            JSON.stringify({
              event: "bot:restart-ack",
              data: failure
                ? { success: false, message: failure }
                : { success: true },
            }),
          );
        } catch (error) {
          // A closing socket must not undo acceptance or reject an unawaited
          // WebSocket event handler while the restart is already proceeding.
          this.logger.warn(
            `Unable to acknowledge restart: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    });
    return this.restartPromise;
  }

  sendConfigSync(config: AppConfig): void {
    if (this.socket && this.isConnected) {
      const response = sanitizeConfig(
        config,
        this.taskManager.getModuleSchemas(),
      );
      this.socket.send(
        JSON.stringify({
          event: "bot:config-sync",
          data: response,
        }),
      );
      this.logger.info("Synced local config.toml changes with server");
    }
  }

  /**
   * Handle get_status command - send response via fetch API
   */
  private async handleGetStatus(payload: GetStatusPayload): Promise<void> {
    try {
      this.logger.debug(`Received get_status request: ${payload.requestId}`);

      const status = {
        requestId: payload.requestId,
        timestamp: new Date().toISOString(),
        taskManager: this.taskManager.getStatus(),
      };

      // Send status via fetch API
      const response = await fetch(payload.statusEndpoint, {
        method: "POST",
        headers: authHeaders(this.authCredentials),
        body: JSON.stringify(status),
      });

      if (!response.ok) {
        this.logger.warn(`Failed to send status: ${response.status}`);
      } else {
        this.logger.debug("Status sent successfully");
      }
    } catch (error) {
      this.logger.error(
        `Error handling get_status: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.pingInterval = setInterval(() => {
      if (this.socket && this.isConnected) {
        this.socket.ping();

        this.pongTimeout = setTimeout(() => {
          this.logger.warn("Ping timeout, terminating connection...");
          this.socket?.terminate();
        }, 10000);
      }
    }, 30000);
  }

  private stopHeartbeat(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
    if (this.pongTimeout) {
      clearTimeout(this.pongTimeout);
      this.pongTimeout = null;
    }
  }

  private startReportRetryLoop(): void {
    this.stopReportRetryLoop();
    this.reportRetryInterval = setInterval(() => {
      void this.sendPendingReports();
    }, 2_000);
  }

  private stopReportRetryLoop(): void {
    if (this.reportRetryInterval) {
      clearInterval(this.reportRetryInterval);
      this.reportRetryInterval = null;
    }
  }

  private async sendPendingReports(): Promise<void> {
    if (!this.isConnected || !this.socket || this.isSendingReports) return;
    this.isSendingReports = true;

    try {
      const reports = this.db.all<TaskReportRow>(
        `SELECT * FROM sys_task_reports
         WHERE state = 'PENDING' AND ack_error IS NULL
         ORDER BY created_at ASC`,
      );

      for (const report of reports) {
        const retryDelay = Math.min(
          60_000,
          2_000 * 2 ** Math.min(report.attempt_count, 5),
        );
        if (report.last_attempt_at) {
          const lastAttempt = Date.parse(
            `${report.last_attempt_at.replace(" ", "T")}Z`,
          );
          if (
            Number.isFinite(lastAttempt) &&
            Date.now() - lastAttempt < retryDelay
          ) {
            continue;
          }
        }
        if (!this.sendReport(report)) break;
      }
    } catch (error) {
      this.logger.error(
        `Failed to sync offline tasks: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.isSendingReports = false;
    }
  }

  private sendTaskReport(
    taskId: string,
    executionId: string,
    includeAcked = false,
  ): void {
    const report = this.db.get<TaskReportRow>(
      `SELECT * FROM sys_task_reports
       WHERE task_id = ? AND execution_id = ?
         AND (? = 1 OR state = 'PENDING')`,
      [taskId, executionId, includeAcked ? 1 : 0],
    );
    if (report) this.sendReport(report);
  }

  private sendReport(report: TaskReportRow): boolean {
    const sent = this.emitTaskDone({
      taskId: report.task_id,
      executionId: report.execution_id,
      completionId: report.completion_id,
      status: report.status,
      message: report.message ?? undefined,
    });
    if (sent) {
      this.db.run(
        `UPDATE sys_task_reports
         SET attempt_count = attempt_count + 1, last_attempt_at = datetime('now')
         WHERE completion_id = ?`,
        [report.completion_id],
      );
    }
    return sent;
  }

  private handleTaskDoneAck(data: TaskDoneAckData): void {
    const report = this.db.get<TaskReportRow>(
      "SELECT * FROM sys_task_reports WHERE completion_id = ?",
      [data.completionId],
    );
    if (
      !report ||
      report.task_id !== data.taskId ||
      (report.execution_id !== "" && report.execution_id !== data.executionId)
    ) {
      this.logger.warn("Ignored unmatched task-done-ack");
      return;
    }

    if (data.status !== "success") {
      if (data.retryable) {
        this.logger.warn(
          `Retryable task completion NACK for ${data.taskId}: ${data.message ?? "Unknown error"}`,
        );
        return;
      }
      this.db.run(
        "UPDATE sys_task_reports SET ack_error = ? WHERE completion_id = ?",
        [data.message ?? "Task completion was rejected", data.completionId],
      );
      this.logger.error(
        `Task completion NACK for ${data.taskId}: ${data.message ?? "Unknown error"}`,
      );
      return;
    }

    this.db.transaction(() => {
      this.db.run(
        `UPDATE sys_task_reports
         SET state = 'ACKED', acked_at = datetime('now'), ack_error = NULL
         WHERE completion_id = ? AND state = 'PENDING'`,
        [data.completionId],
      );
      this.db.run("UPDATE sys_tasks SET reported = 1 WHERE id = ?", [
        data.taskId,
      ]);
    });
    this.logger.info(
      `Task completion acknowledged: ${data.taskId} (${data.completionId})`,
    );
  }
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

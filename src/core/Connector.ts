/**
 * Connector - Standard WebSocket client for external server communication
 */

import { WebSocket } from "ws";
import type { AppConfig, ConnectorConfig } from "../types/config.type.js";
import type {
  DispatchTaskData,
  EventData,
  RejectTaskData,
  TaskDoneData,
} from "../types/connector.type.js";
import type { TaskInput, TaskSource } from "../types/task.type.js";
import { type AuthCredentials, authHeaders } from "./auth.js";
import { ConfigLoader } from "./ConfigLoader.js";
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

  private pingInterval: NodeJS.Timeout | null = null;
  private pongTimeout: NodeJS.Timeout | null = null;

  constructor(
    config: AppConfig,
    authCredentials: AuthCredentials,
    db: Database,
    taskManager: TaskManager,
    logger: Logger,
    eventBus: EventBus,
  ) {
    const url = new URL(config.app.api_url);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    if (!url.pathname.endsWith("/ws")) {
      url.pathname = `${url.pathname.replace(/\/$/, "")}/ws`;
    }
    this.socketBaseUrl = url.toString();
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
        try {
          const parsed = JSON.parse(rawData.toString());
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
            this.logger.info(`Connected and authenticated with ID: ${data.id}`);
            this.broadcastSocketStatus();
            this.reconnectDelay = 1000;
            this.startHeartbeat();
            this.syncOfflineTasks().catch((err) => {
              this.logger.error(`Error syncing offline tasks: ${err.message}`);
            });
            if (!resolved) {
              resolved = true;
              resolve();
            }
            return;
          }

          if (this.isConnected) {
            switch (event) {
              case "task-dispatch":
                this.handleTaskDispatch(data);
                break;
              case "event":
                this.handleEvent(data);
                break;
              case "get_status":
                this.handleGetStatus(data);
                break;
              case "bot:config-request":
                this.handleConfigRequest();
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
              case "subscribe-event-ack":
              case "unsubscribe-event-ack":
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

  /**
   * Handle close event and schedule reconnection
   */
  private handleClose(reason: string): void {
    this.isConnected = false;
    this.stopHeartbeat();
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

      if (!data.module) {
        this.emitTaskReject({
          taskId: data.taskId,
          message: "Module is required",
        });
        return;
      }

      // Find module instance by module name
      const result = this.taskManager.getModuleInstanceByModuleName(
        data.module,
      );
      if (!result) {
        this.logger.error(`Module not found: ${data.module}`);
        this.emitTaskReject({
          taskId: data.taskId,
          message: `Module not found: ${data.module}`,
        });
        return;
      }

      const { instanceId } = result;

      // Enqueue task with server's taskId and EXTERNAL source
      const taskInput: TaskInput = {
        id: data.taskId,
        moduleInstanceId: instanceId,
        type: data.type || "processTask",
        source: "EXTERNAL", // Mark as external task for status reporting
        payload: data.payload,
        executeAt: data.executeAt ? new Date(data.executeAt) : undefined,
        maxRetries: data.maxRetries ?? data.options?.maxRetries,
      };

      this.taskManager.enqueueTask(taskInput);
      this.logger.info(
        `Task enqueued: ${data.taskId} for instance ${instanceId}`,
      );
    } catch (error) {
      this.logger.error(
        `Error handling task-dispatch: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
      this.emitTaskReject({
        taskId: data.taskId,
        message: error instanceof Error ? error.message : "Unknown error",
      });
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
  private emitTaskDone(data: TaskDoneData): void {
    if (!this.socket || !this.isConnected) {
      this.logger.warn("Cannot emit task-done: not connected");
      return;
    }
    this.socket.send(JSON.stringify({ event: "task-done", data }));
    this.logger.info(`Emitted task-done for ${data.taskId}: ${data.status}`);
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
    // Task completed
    this.eventBus.on<{ taskId: string; source: TaskSource }>(
      "task:completed",
      (data) => {
        if (data && data.source === "EXTERNAL") {
          this.emitTaskDone({
            taskId: data.taskId,
            status: "COMPLETED",
          });
          try {
            this.db.run("UPDATE sys_tasks SET reported = 1 WHERE id = ?", [
              data.taskId,
            ]);
          } catch (err) {
            this.logger.error(
              `Error updating reported status: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      },
    );

    // Task failed
    this.eventBus.on<{ taskId: string; error: string; source: TaskSource }>(
      "task:failed",
      (data) => {
        if (data && data.source === "EXTERNAL") {
          this.emitTaskDone({
            taskId: data.taskId,
            status: "FAILED",
            message: data.error,
          });
          try {
            this.db.run("UPDATE sys_tasks SET reported = 1 WHERE id = ?", [
              data.taskId,
            ]);
          } catch (err) {
            this.logger.error(
              `Error updating reported status: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      },
    );

    // Task timeout (considered as failed)
    this.eventBus.on<{
      taskId: string;
      moduleInstanceId: string;
      source: TaskSource;
    }>("task:timeout", (data) => {
      if (data && data.source === "EXTERNAL") {
        this.emitTaskDone({
          taskId: data.taskId,
          status: "FAILED",
          message: "Task timeout",
        });
        try {
          this.db.run("UPDATE sys_tasks SET reported = 1 WHERE id = ?", [
            data.taskId,
          ]);
        } catch (err) {
          this.logger.error(
            `Error updating reported status: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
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

  private handleConfigRequest(): void {
    if (this.socket && this.isConnected) {
      this.socket.send(
        JSON.stringify({
          event: "bot:config-response",
          data: {
            config: this.taskManager.getConfig(),
            metadata: {
              modules: this.taskManager.getModuleSchemas(),
            },
          },
        }),
      );
      this.logger.info("Sent config response with schemas to server");
    }
  }

  private async handleConfigUpdate(data: { config: AppConfig }): Promise<void> {
    try {
      this.logger.info(
        "Received config-update from server, merging and writing to config.toml...",
      );

      const loader = new ConfigLoader();
      const currentConfig = loader.load();

      // Merge new config with read-only properties
      const mergedConfig: AppConfig = {
        ...data.config,
        app: {
          ...data.config.app,
          name: currentConfig.app.name,
          api_url: currentConfig.app.api_url,
        },
        api: {
          ...currentConfig.api,
        },
      };

      // Save config to file
      loader.save(mergedConfig);
      this.logger.info("config.toml updated successfully");

      // Hot reload TaskManager
      await this.taskManager.updateConfig(mergedConfig);

      // Reply with new config
      this.handleConfigRequest();
    } catch (err) {
      this.logger.error(
        `Failed to apply config update: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async handleStandby(standby: boolean): Promise<void> {
    try {
      await this.taskManager.setStandby(standby);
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

  private async handleRestart(): Promise<void> {
    try {
      this.logger.warn("Received restart command, shutting down bot...");

      if (this.socket && this.isConnected) {
        this.socket.send(
          JSON.stringify({
            event: "bot:restart-ack",
            data: { success: true },
          }),
        );
      }

      await new Promise((r) => setTimeout(r, 1000));

      this.disconnect();
      await this.taskManager.stop();
      await this.db.close();

      this.logger.warn("Exiting process for PM2 to restart...");
      process.exit(0);
    } catch (err) {
      this.logger.error(
        `Failed to restart bot: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  sendConfigSync(config: AppConfig): void {
    if (this.socket && this.isConnected) {
      this.socket.send(
        JSON.stringify({
          event: "bot:config-sync",
          data: {
            config,
            metadata: {
              modules: this.taskManager.getModuleSchemas(),
            },
          },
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

  private async syncOfflineTasks(): Promise<void> {
    if (!this.isConnected || !this.socket) return;

    try {
      const unreported = this.db.all<{
        id: string;
        status: string;
        error: string | null;
      }>(
        `SELECT id, status, error FROM sys_tasks 
         WHERE source = 'EXTERNAL' AND status IN ('COMPLETED', 'FAILED') AND reported = 0`,
      );

      for (const task of unreported) {
        this.emitTaskDone({
          taskId: task.id,
          status: task.status as "COMPLETED" | "FAILED",
          message:
            task.status === "FAILED" ? (task.error ?? undefined) : undefined,
        });

        this.db.run("UPDATE sys_tasks SET reported = 1 WHERE id = ?", [
          task.id,
        ]);
        this.logger.info(`Synced offline task report to server: ${task.id}`);
      }
    } catch (error) {
      this.logger.error(
        `Failed to sync offline tasks: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/**
 * BaseModule - Abstract base class for all modules
 */

import { randomUUID } from "node:crypto";
import type { BrowserContext } from "playwright-core";
import type { ModuleConfig } from "../types/config.type.js";
import type { EmailContextSubscription } from "../types/connector.type.js";
import type {
  ModuleDependencies,
  ModuleLoopDefinition,
} from "../types/module.type.ts";
import type { Task } from "../types/task.type.js";
import {
  closeContext,
  createContext,
  getGlobalBrowser,
  getStorageStatePath,
  saveStorageState,
} from "../utils/browser.js";
import { getAbortReason, sleep } from "../utils/time.js";
import { AttentionService } from "./AttentionService.js";
import type { AuthCredentials } from "./auth.js";
import type { Database } from "./Database.ts";
import type { EventBus } from "./EventBus.ts";
import type { Logger } from "./Logger.ts";
import type { TaskManager } from "./TaskManager.ts";

export abstract class BaseModule {
  protected db: Database;
  protected logger: Logger;
  protected eventBus: EventBus;
  protected taskManager: TaskManager;
  protected apiBaseUrl: string;
  protected authCredentials: AuthCredentials;
  protected attention: AttentionService;
  private readonly ownsAttention: boolean;

  readonly instanceId: string;
  readonly config: ModuleConfig;

  protected socketClientId: string | null = null;
  protected isSocketConnected: boolean = false;
  private readonly socketStatusHandler: (data: {
    clientId: string | null;
    isConnected: boolean;
  }) => void;

  // Browser context management (browser is global singleton)
  private static readonly DEFAULT_CONTEXT_NAME = "default";
  protected browserContexts: Map<string, BrowserContext> = new Map();
  private browserContextPromises: Map<string, Promise<BrowserContext>> =
    new Map();
  private isRunning: boolean = false;
  private cleanupPromise: Promise<void> | null = null;

  constructor(
    deps: ModuleDependencies,
    instanceId: string,
    config: ModuleConfig,
  ) {
    this.db = deps.db;
    this.logger = deps.logger.child(instanceId);
    this.eventBus = deps.eventBus;
    this.taskManager = deps.taskManager;
    this.apiBaseUrl = deps.apiBaseUrl;
    this.authCredentials = deps.authCredentials;
    this.ownsAttention = !deps.attention;
    this.attention =
      deps.attention ?? new AttentionService(deps.eventBus, deps.logger);
    this.instanceId = instanceId;
    this.config = config;

    this.socketStatusHandler = (data) => {
      this.socketClientId = data.clientId;
      this.isSocketConnected = data.isConnected;
    };
    this.eventBus.on("socket:status", this.socketStatusHandler);

    // Request initial status in case socket is already connected
    this.eventBus.emit("socket:request-status");
  }

  // ==========================================================================
  // Abstract methods - must be implemented by subclasses
  // ==========================================================================

  /**
   * Setup database schema for this module (CREATE TABLE IF NOT EXISTS)
   */
  abstract setupSchema(): Promise<void>;

  /**
   * Initialize module (load state, prepare resources)
   */
  abstract init(): Promise<void>;

  /**
   * Graceful shutdown
   */
  abstract stop(): Promise<void>;

  // ==========================================================================
  // Optional methods - can be overridden by subclasses
  // ==========================================================================

  getLoopDefinitions(): ModuleLoopDefinition[] {
    return [];
  }

  // ==========================================================================
  // Browser management helpers
  // ==========================================================================

  /**
   * Get or create browser context from global browser
   * @param contextName - Name of the context (default: 'default')
   */
  protected async getOrCreateContext(
    contextName: string = BaseModule.DEFAULT_CONTEXT_NAME,
    storageContextName: string = contextName,
  ): Promise<BrowserContext> {
    // Validate existing context - check if browser is still connected
    const existingContext = this.browserContexts.get(contextName);
    if (existingContext) {
      try {
        const browser = existingContext.browser();
        if (browser?.isConnected()) {
          return existingContext;
        }
      } catch {
        // Context is invalid, clear it
      }
      // Browser disconnected, need to recreate context
      this.browserContexts.delete(contextName);
      this.logger.debug(
        `Browser context '${contextName}' invalidated, will recreate`,
      );
    }

    const pendingContext = this.browserContextPromises.get(contextName);
    if (pendingContext) return pendingContext;

    const creation = (async () => {
      const browser = await getGlobalBrowser();
      const storagePath = getStorageStatePath(
        this.instanceId,
        storageContextName,
      );
      const context = await createContext(browser, storagePath, {
        instanceId: this.instanceId,
        contextName,
      });
      this.browserContexts.set(contextName, context);
      this.logger.debug(
        `Browser context '${contextName}' created from global browser`,
      );
      return context;
    })();
    this.browserContextPromises.set(contextName, creation);
    try {
      return await creation;
    } finally {
      if (this.browserContextPromises.get(contextName) === creation) {
        this.browserContextPromises.delete(contextName);
      }
    }
  }

  /**
   * Invalidate specific browser context (called when browser disconnects)
   * Does not close context since browser is already gone
   * @param contextName - Name of the context to invalidate (default: 'default')
   */
  invalidateContext(
    contextName: string = BaseModule.DEFAULT_CONTEXT_NAME,
    expectedContext?: BrowserContext,
  ): void {
    if (
      expectedContext &&
      this.browserContexts.get(contextName) !== expectedContext
    ) {
      return;
    }
    this.browserContexts.delete(contextName);
    this.browserContextPromises.delete(contextName);
    this.logger.debug(`Browser context '${contextName}' invalidated`);
  }

  /**
   * Invalidate all browser contexts (called when browser disconnects)
   */
  invalidateAllContexts(): void {
    this.browserContexts.clear();
    this.browserContextPromises.clear();
    this.logger.debug("All browser contexts invalidated");
  }

  /**
   * Save specific context session state
   * @param contextName - Name of the context to save (default: 'default')
   */
  async saveSession(
    contextName: string = BaseModule.DEFAULT_CONTEXT_NAME,
    storageContextName: string = contextName,
    expectedContext?: BrowserContext,
  ): Promise<void> {
    const context = expectedContext ?? this.browserContexts.get(contextName);
    if (!context) return;

    const storagePath = getStorageStatePath(
      this.instanceId,
      storageContextName,
    );
    await saveStorageState(context, storagePath);
    this.logger.debug(`Session '${storageContextName}' saved`);
  }

  protected async closeNamedContext(
    contextName: string,
    context: BrowserContext,
  ): Promise<void> {
    await closeContext(context);
    this.invalidateContext(contextName, context);
    this.logger.debug(`Context '${contextName}' closed`);
  }

  /**
   * Save all context sessions
   */
  async saveAllSessions(): Promise<void> {
    const errors: unknown[] = [];
    for (const [contextName] of this.browserContexts) {
      try {
        await this.saveSession(contextName);
      } catch (error) {
        errors.push(error);
        this.logger.warn(
          `Failed to save session '${contextName}': ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (errors.length) {
      throw new AggregateError(errors, "Failed to save one or more sessions");
    }
  }

  async closeAllContexts(saveSessions = true): Promise<void> {
    if (saveSessions) {
      try {
        await this.saveAllSessions();
      } catch (error) {
        this.logger.warn(
          `Module session save failed before context close: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const contexts = Array.from(this.browserContexts.entries());
    const errors: unknown[] = [];
    for (const [contextName, context] of contexts) {
      try {
        await closeContext(context);
        this.invalidateContext(contextName, context);
        this.logger.debug(`Context '${contextName}' closed`);
      } catch (error) {
        errors.push(error);
        this.logger.warn(
          `Failed to close context '${contextName}': ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (errors.length) {
      throw new AggregateError(errors, "Failed to close one or more contexts");
    }
  }

  // ==========================================================================
  // Lifecycle helpers
  // ==========================================================================

  /**
   * Mark module as running
   */
  protected setRunning(running: boolean): void {
    this.isRunning = running;
  }

  /**
   * Check if module is running
   */
  protected getIsRunning(): boolean {
    return this.isRunning;
  }

  /**
   * Cleanup resources on stop
   * Note: Only closes context, global browser is managed by TaskManager
   */
  protected async cleanup(): Promise<void> {
    if (this.cleanupPromise) {
      return this.cleanupPromise;
    }

    this.cleanupPromise = (async () => {
      this.setRunning(false);
      this.eventBus.off("socket:status", this.socketStatusHandler);
      if (this.ownsAttention) this.attention.dispose();

      await this.closeAllContexts();

      this.logger.info("Module cleanup completed");
    })();

    return this.cleanupPromise;
  }

  /**
   * Request module stop from TaskManager (parent)
   * Stops loop, fails pending tasks, and calls this.stop()
   */
  protected async requestStop(reason: string): Promise<void> {
    await this.taskManager.requestModuleStop(this.instanceId, reason);
  }

  // ==========================================================================
  // Task helpers
  // ==========================================================================

  /**
   * Enqueue a task for this module
   */
  protected enqueueTask(
    type: string,
    payload: Record<string, unknown> = {},
  ): string {
    return this.taskManager.enqueueTask({
      moduleInstanceId: this.instanceId,
      type,
      payload,
    });
  }

  /**
   * Wait for user input from dashboard
   */
  protected async waitForUserInput(
    taskId: string,
    type: "confirm" | "boolean" | "select" | "text" | "number",
    prompt: string,
    options?: string[],
  ): Promise<unknown> {
    return this.taskManager.waitForUserInput(taskId, type, prompt, options);
  }

  /**
   * Send log specifically for a running task to the progress page
   */
  protected sendTaskLog(taskId: string, message: string): void {
    this.logger.info(`[Task ${taskId}] ${message}`);
    this.eventBus.emit("socket:send", {
      event: "command:log",
      data: {
        commandId: taskId,
        message,
        timestamp: new Date().toISOString(),
      },
    });
  }

  /**
   * Emit an event with module prefix
   */
  protected emitEvent(eventName: string, data?: unknown): void {
    const fullEventName = `${this.instanceId}:${eventName}`;
    this.eventBus.emit(fullEventName, data);
  }

  /**
   * Subscribe to an event
   */
  protected onEvent<T = unknown>(
    eventName: string,
    handler: (data: T) => void | Promise<void>,
  ): void {
    this.eventBus.on(eventName, handler);
  }

  /**
   * Wait for an event from EventBus until the task resolves or is aborted.
   * @param taskId - The current task ID for matching timeout signal
   * @param eventName - The event name to wait for
   * @returns Promise that resolves with event data or rejects on timeout
   */
  protected waitForTaskEvent<T>(taskId: string, eventName: string): Promise<T> {
    const signal = this.taskManager.getTaskSignal(taskId);
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) {
        reject(getAbortReason(signal));
        return;
      }

      const cleanup = () => {
        this.eventBus.off(eventName, successHandler);
        signal?.removeEventListener("abort", abortHandler);
      };

      const successHandler = (data: T) => {
        cleanup();
        resolve(data);
      };

      const abortHandler = () => {
        cleanup();
        reject(getAbortReason(signal as AbortSignal));
      };

      this.eventBus.once(eventName, successHandler);
      signal?.addEventListener("abort", abortHandler, { once: true });
    });
  }

  protected waitForSocketEvent<T>(
    eventName: string,
    timeout: number,
    taskId?: string,
    onReconnect?: () => Promise<{ eventName: string }>,
  ): Promise<T> {
    const signal = taskId ? this.taskManager.getTaskSignal(taskId) : undefined;
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) {
        reject(getAbortReason(signal));
        return;
      }

      let currentEventName = eventName;
      let settled = false;
      const cleanup = () => {
        settled = true;
        this.eventBus.off(currentEventName, successHandler);
        this.eventBus.off("socket:status", socketStatusHandler);
        signal?.removeEventListener("abort", abortHandler);
        clearTimeout(timeoutId);
      };

      const successHandler = (data: T) => {
        cleanup();
        resolve(data);
      };

      const abortHandler = () => {
        cleanup();
        reject(getAbortReason(signal as AbortSignal));
      };

      const socketStatusHandler = async (status: {
        clientId: string | null;
        isConnected: boolean;
      }) => {
        if (status.isConnected) {
          this.logger.info(
            `Socket reconnected while waiting for ${currentEventName}`,
          );
          if (onReconnect) {
            try {
              const replacement = await onReconnect();
              // Reconnect acknowledgements may arrive after success/abort/timeout.
              // Never re-register a listener for a waiter that has already ended.
              if (settled) return;
              if (replacement.eventName !== currentEventName) {
                this.eventBus.off(currentEventName, successHandler);
                currentEventName = replacement.eventName;
                this.eventBus.once(currentEventName, successHandler);
              }
            } catch (error) {
              if (settled) return;
              this.logger.error(
                `Failed to restore subscription for ${eventName}: ${error instanceof Error ? error.message : String(error)}`,
              );
              cleanup();
              reject(error);
            }
          }
        } else {
          this.logger.warn(
            `Socket disconnected while waiting for event ${eventName}, waiting for reconnect...`,
          );
        }
      };

      this.eventBus.once(currentEventName, successHandler);
      this.eventBus.on("socket:status", socketStatusHandler);
      signal?.addEventListener("abort", abortHandler, { once: true });

      const timeoutId = setTimeout(() => {
        cleanup();
        reject(new Error(`Wait for event ${eventName} error: timeout`));
      }, timeout);
    });
  }

  protected async subscribeSocketEvent(eventName: string): Promise<void> {
    if (!this.isSocketConnected || !this.socketClientId) {
      throw new Error(
        `Failed to subscribe to ${eventName}: Socket is disconnected.`,
      );
    }

    const requestId = randomUUID();

    return new Promise<void>((resolve, reject) => {
      const ackEventName = `socket:ack:${requestId}`;

      const timeoutId = setTimeout(() => {
        this.eventBus.off(ackEventName, handler);
        reject(new Error(`Subscription to event ${eventName} timed out.`));
      }, 10000);

      const handler = (data: { status: string; message?: string }) => {
        clearTimeout(timeoutId);
        this.eventBus.off(ackEventName, handler);
        if (data.status === "success") {
          resolve();
        } else {
          reject(
            new Error(
              `Subscription failed: ${data.message || "Unknown error"}`,
            ),
          );
        }
      };

      this.eventBus.on(ackEventName, handler);

      this.eventBus.emit("socket:send", {
        event: "subscribe-event",
        data: { eventName, requestId },
      });
    });
  }

  protected async unsubscribeSocketEvent(eventName: string): Promise<void> {
    if (!this.isSocketConnected || !this.socketClientId) {
      this.logger.warn(
        `Skip unsubscribe for ${eventName}: Socket disconnected.`,
      );
      return;
    }

    const requestId = randomUUID();

    return new Promise<void>((resolve, reject) => {
      const ackEventName = `socket:ack:${requestId}`;

      const timeoutId = setTimeout(() => {
        this.eventBus.off(ackEventName, handler);
        reject(new Error(`Unsubscription from event ${eventName} timed out.`));
      }, 10000);

      const handler = (data: { status: string; message?: string }) => {
        clearTimeout(timeoutId);
        this.eventBus.off(ackEventName, handler);
        if (data.status === "success") {
          resolve();
        } else {
          reject(
            new Error(
              `Unsubscription failed: ${data.message || "Unknown error"}`,
            ),
          );
        }
      };

      this.eventBus.on(ackEventName, handler);

      this.eventBus.emit("socket:send", {
        event: "unsubscribe-event",
        data: { eventName, requestId },
      });
    });
  }

  protected async subscribeEmailContext(
    mailbox: string,
    context: string,
    taskId?: string,
  ): Promise<EmailContextSubscription> {
    await this.waitForSocketConnection(taskId);
    if (!this.isSocketConnected || !this.socketClientId) {
      throw new Error(
        `Failed to subscribe to email context ${context}: Socket is disconnected.`,
      );
    }

    const requestId = randomUUID();
    return new Promise<EmailContextSubscription>((resolve, reject) => {
      const ackEventName = `socket:ack:${requestId}`;
      const timeoutId = setTimeout(() => {
        this.eventBus.off(ackEventName, handler);
        reject(new Error(`Email context subscription ${context} timed out.`));
      }, 10000);
      const handler = (data: {
        status: string;
        subscriptionId?: string;
        eventName?: string;
        message?: string;
      }) => {
        clearTimeout(timeoutId);
        this.eventBus.off(ackEventName, handler);
        if (
          data.status === "success" &&
          data.subscriptionId &&
          data.eventName
        ) {
          resolve({
            subscriptionId: data.subscriptionId,
            eventName: data.eventName,
          });
          return;
        }
        reject(
          new Error(
            `Email context subscription failed: ${data.message || "Invalid acknowledgement"}`,
          ),
        );
      };

      this.eventBus.on(ackEventName, handler);
      this.eventBus.emit("socket:send", {
        event: "subscribe-email-context",
        data: { taskId, emailAddress: mailbox, context, requestId },
      });
    });
  }

  private waitForSocketConnection(taskId?: string): Promise<void> {
    if (this.isSocketConnected && this.socketClientId) {
      return Promise.resolve();
    }

    const signal = taskId ? this.taskManager.getTaskSignal(taskId) : undefined;
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(getAbortReason(signal));
        return;
      }

      const cleanup = () => {
        this.eventBus.off("socket:status", statusHandler);
        signal?.removeEventListener("abort", abortHandler);
      };
      const statusHandler = (status: { isConnected: boolean }) => {
        if (!status.isConnected) return;
        cleanup();
        resolve();
      };
      const abortHandler = () => {
        cleanup();
        reject(getAbortReason(signal as AbortSignal));
      };

      this.eventBus.on("socket:status", statusHandler);
      signal?.addEventListener("abort", abortHandler, { once: true });
    });
  }

  protected async unsubscribeEmailContext(
    subscriptionId: string,
  ): Promise<void> {
    if (!this.isSocketConnected || !this.socketClientId) {
      this.logger.warn(
        `Skip unsubscribe for email subscription ${subscriptionId}: Socket disconnected.`,
      );
      return;
    }

    const requestId = randomUUID();
    return new Promise<void>((resolve, reject) => {
      const ackEventName = `socket:ack:${requestId}`;
      const timeoutId = setTimeout(() => {
        this.eventBus.off(ackEventName, handler);
        reject(new Error("Email context unsubscription timed out."));
      }, 10000);
      const handler = (data: { status: string; message?: string }) => {
        clearTimeout(timeoutId);
        this.eventBus.off(ackEventName, handler);
        if (data.status === "success") {
          resolve();
          return;
        }
        reject(
          new Error(
            `Email context unsubscription failed: ${data.message || "Unknown error"}`,
          ),
        );
      };

      this.eventBus.on(ackEventName, handler);
      this.eventBus.emit("socket:send", {
        event: "unsubscribe-email-context",
        data: { subscriptionId, requestId },
      });
    });
  }

  // ==========================================================================
  // Utility helpers
  // ==========================================================================

  /**
   * Sleep helper
   */
  protected sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return sleep(ms, signal);
  }

  /**
   * Get default browser context (for TaskManager to inject into tasks)
   * Backward compatible - returns default context
   */
  getBrowserContext(): BrowserContext | null {
    return this.browserContexts.get(BaseModule.DEFAULT_CONTEXT_NAME) ?? null;
  }

  /**
   * Set default browser context (for TaskManager to inject context)
   * Backward compatible - sets default context
   */
  setBrowserContext(context: BrowserContext | null): void {
    if (context) {
      this.browserContexts.set(BaseModule.DEFAULT_CONTEXT_NAME, context);
    } else {
      this.browserContexts.delete(BaseModule.DEFAULT_CONTEXT_NAME);
    }
  }

  /**
   * Get specific browser context by name
   */
  getContextByName(contextName: string): BrowserContext | null {
    return this.browserContexts.get(contextName) ?? null;
  }

  /**
   * Get all context names
   */
  getContextNames(): string[] {
    return Array.from(this.browserContexts.keys());
  }

  getBrowserResourceStatus(): { contexts: number; pages: number } {
    let pages = 0;
    for (const context of this.browserContexts.values()) {
      try {
        pages += context.pages().length;
      } catch {
        // A concurrently disconnected browser will invalidate this map shortly.
      }
    }
    return { contexts: this.browserContexts.size, pages };
  }

  /**
   * Execute a task method by name
   * TaskManager calls this to run task.type as a method on the module
   */
  async executeTaskMethod(task: Task): Promise<void> {
    const methodName = task.type;
    const method = (this as unknown as Record<string, unknown>)[methodName];

    if (typeof method !== "function") {
      throw new Error(
        `Method '${methodName}' not found in module '${this.instanceId}'`,
      );
    }

    task.signal.throwIfAborted();
    await (method as (task: Task) => Promise<void>).call(this, task);
  }
}

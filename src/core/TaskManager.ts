/**
 * TaskManager - Core task queue and execution manager
 */

import { randomUUID } from "node:crypto";
import { getModuleFactory, moduleSchemas } from "../modules/index.js";
import type { AppConfig } from "../types/config.type.js";
import type { TaskRow } from "../types/database.type.js";
import { TaskAbortedError } from "../types/errors.js";
import type { ModuleSchema } from "../types/module.type.js";
import type { Task, TaskInput, TaskSource } from "../types/task.type.js";
import {
  closeGlobalBrowser,
  onBrowserDisconnect,
  onBrowserReady,
  recycleGlobalBrowser,
  waitForBrowserReady,
} from "../utils/browser.js";
import { getAbortReason } from "../utils/time.js";
import type { AuthCredentials } from "./auth.js";
import type { BaseModule } from "./BaseModule.js";
import type { Database } from "./Database.js";
import type { EventBus } from "./EventBus.js";
import type { Logger } from "./Logger.js";

interface RegisteredModule {
  instance: BaseModule;
  moduleName: string; // Nama module (e.g., 'ShopeeOrderModule')
  loopInterval?: number; // milliseconds delay setelah loop selesai
}

interface ActiveTask {
  task: Task;
  controller: AbortController;
  timeout: NodeJS.Timeout | null;
  settlement: Promise<void>;
}

export class TaskManager {
  private config: AppConfig;
  private db: Database;
  private logger: Logger;
  private eventBus: EventBus;

  private modules: Map<string, RegisteredModule> = new Map();
  private runningTasks: Map<string, ActiveTask> = new Map();
  private isRunning: boolean = false;
  private processInterval: NodeJS.Timeout | null = null;

  // Loop management state
  private loopTimeouts: Map<string, NodeJS.Timeout> = new Map();
  private loopRunning: Map<string, string> = new Map();
  private loopExecutions: Map<string, Promise<void>> = new Map();

  // Circuit breaker state
  private errorCounts: Map<string, number> = new Map();
  private circuitBrokenUntil: Map<string, number> = new Map();

  // Browser availability state
  private isBrowserAvailable: boolean = true;

  // Browser recycle scheduler state
  private recycleIntervalId: NodeJS.Timeout | null = null;
  private isRecycling: boolean = false;

  // Standby & Reload state
  private isStandby = false;
  private isReloading = false;
  private lifecycleQueue: Promise<void> = Promise.resolve();
  private authCredentials!: AuthCredentials;
  private apiBaseUrl!: string;
  private configUpdateQueue: Promise<void> = Promise.resolve();

  constructor(
    config: AppConfig,
    db: Database,
    logger: Logger,
    eventBus: EventBus,
    authCredentials: AuthCredentials,
    apiBaseUrl: string,
  ) {
    this.config = config;
    this.db = db;
    this.logger = logger;
    this.eventBus = eventBus;
    this.authCredentials = authCredentials;
    this.apiBaseUrl = apiBaseUrl;
  }

  /**
   * Register a module instance
   */
  registerModule(
    instanceId: string,
    instance: BaseModule,
    moduleName: string,
    loopInterval?: number,
  ): void {
    this.modules.set(instanceId, { instance, moduleName, loopInterval });
    this.logger.info(`Module registered: ${instanceId} (${moduleName})`);
  }

  /**
   * Unregister a module instance
   */
  unregisterModule(instanceId: string): void {
    this.modules.delete(instanceId);
    this.logger.info(`Module unregistered: ${instanceId}`);
  }

  /**
   * Get registered module by instance id
   */
  getModule(instanceId: string): BaseModule | undefined {
    return this.modules.get(instanceId)?.instance;
  }

  /**
   * Get module instance by module name (not instance id)
   * Searches through registered modules and returns the first match
   *
   * @param moduleName - The module name to search for (e.g., 'ShopeeOrderModule')
   * @returns Object containing instanceId and module instance, or undefined if not found
   */
  getModuleInstanceByModuleName(
    moduleName: string,
  ): { instanceId: string; instance: BaseModule } | undefined {
    for (const [instanceId, registered] of this.modules) {
      if (registered.moduleName === moduleName) {
        return { instanceId, instance: registered.instance };
      }
    }
    return undefined;
  }

  /**
   * Enqueue a new task
   */
  enqueueTask(input: TaskInput): string {
    const id = input.id || randomUUID();
    const source = input.source || "INTERNAL";
    const now = new Date().toISOString();
    const executeAt = input.executeAt ? input.executeAt.toISOString() : now; // default: immediate

    const maxRetries = input.maxRetries ?? 3;

    this.db.run(
      `INSERT INTO sys_tasks (id, execution_id, module_instance_id, type, source, status, payload, execute_at, created_at, max_retries, retry_count)
       VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, 0)`,
      [
        id,
        input.executionId ?? null,
        input.moduleInstanceId,
        input.type,
        source,
        JSON.stringify(input.payload || {}),
        executeAt,
        now,
        maxRetries,
      ],
    );

    this.logger.debug(
      `Task enqueued: ${id} (${input.type}) for ${input.moduleInstanceId}, source: ${source}, execute_at: ${executeAt}, max_retries: ${maxRetries}`,
    );
    return id;
  }

  /**
   * Start the task manager
   */
  async start(): Promise<void> {
    this.isRunning = true;
    this.logger.info("TaskManager starting...");

    // Reset any RUNNING tasks to PENDING (from previous crash)
    this.db.run(
      `UPDATE sys_tasks
       SET status = 'PENDING', started_at = NULL, completed_at = NULL, error = NULL
       WHERE status = 'RUNNING'`,
    );

    // Start loop modules
    for (const [instanceId, module] of this.modules) {
      if (module.instance.executeLoop) {
        this.startLoopModule(instanceId, module);
      }
    }

    // Start task processing loop
    this.processInterval = setInterval(() => {
      this.processTasks().catch((err) => {
        this.logger.error(
          `Task processing error: ${err instanceof Error ? err.message : "Unknown error"}`,
        );
      });
    }, 1000);

    // Subscribe to browser events
    onBrowserDisconnect(() => this.handleBrowserDisconnect());
    onBrowserReady(() => this.handleBrowserReady());

    // Start browser recycle scheduler
    this.startBrowserRecycleScheduler();

    this.logger.info("TaskManager started");
  }

  /**
   * Start loop for a module with sequential execution
   * Next loop iteration starts only after current one completes
   */
  private startLoopModule(instanceId: string, module: RegisteredModule): void {
    if (!module.instance.executeLoop) return;

    // Stop existing loop if any to prevent duplicates
    if (this.loopRunning.has(instanceId)) {
      this.stopLoopModule(instanceId);
    }

    const interval =
      module.loopInterval ?? this.config.app.default_loop_interval ?? 10000;

    // Generate a unique token for this loop instance
    const loopToken = Math.random().toString(36).substring(2);
    this.loopRunning.set(instanceId, loopToken);

    const runLoop = async () => {
      // Check if this specific loop token is still the active one
      if (!this.isRunning || this.loopRunning.get(instanceId) !== loopToken) {
        this.loopTimeouts.delete(instanceId);
        return;
      }

      // Wait for browser if not available
      if (!this.isBrowserAvailable) {
        this.logger.debug(`Loop ${instanceId} waiting for browser...`);
        await waitForBrowserReady();
        if (!this.isRunning || this.loopRunning.get(instanceId) !== loopToken) {
          return;
        }
        this.logger.debug(`Loop ${instanceId} browser ready, continuing`);
      }

      const execution = module.instance.executeLoop?.() ?? Promise.resolve();
      this.loopExecutions.set(instanceId, execution);
      try {
        await execution;
      } catch (err) {
        this.logger.error(
          `Loop error (${instanceId}): ${err instanceof Error ? err.message : "Unknown error"}`,
        );
        // Loop tetap berlanjut meski ada error
      } finally {
        if (this.loopExecutions.get(instanceId) === execution) {
          this.loopExecutions.delete(instanceId);
        }
      }

      // Schedule next loop only if this token is still the active one
      if (this.isRunning && this.loopRunning.get(instanceId) === loopToken) {
        const timeoutId = setTimeout(runLoop, interval);
        this.loopTimeouts.set(instanceId, timeoutId);
      }
    };

    // Mulai loop pertama
    runLoop();
    this.logger.info(`Loop started: ${instanceId} (interval: ${interval}ms)`);
  }

  /**
   * Stop loop for a specific module
   */
  private stopLoopModule(instanceId: string): void {
    // Mark loop sebagai tidak aktif by deleting the token
    this.loopRunning.delete(instanceId);

    // Clear pending timeout jika ada
    const timeout = this.loopTimeouts.get(instanceId);
    if (timeout) {
      clearTimeout(timeout);
      this.loopTimeouts.delete(instanceId);
    }

    this.logger.info(`Loop stopped: ${instanceId}`);
  }

  /**
   * Request module stop from a module itself
   * Stops the module's loop, fails all its pending tasks, and calls module.stop()
   * Called by BaseModule.requestStop() - allows child modules to ask parent to stop them
   */
  async requestModuleStop(instanceId: string, reason: string): Promise<void> {
    this.logger.warn(`Module ${instanceId} requested stop: ${reason}`);

    // 1. Stop loop
    if (this.loopRunning.has(instanceId)) {
      this.stopLoopModule(instanceId);
    }

    // 2. Fail all pending tasks for this module
    const pendingRows = this.db.all<TaskRow>(
      `SELECT * FROM sys_tasks WHERE module_instance_id = ? AND status = 'PENDING'`,
      [instanceId],
    );
    for (const row of pendingRows) {
      this.markTaskFailed(
        row.id,
        `Module stopped: ${reason}`,
        row.source as TaskSource,
        "PENDING",
      );
    }

    // 3. Abort and drain active tasks before stopping module resources.
    await this.abortAndDrainTasks(`Module stopped: ${reason}`, instanceId);

    // 4. Stop the module
    const registered = this.modules.get(instanceId);
    if (registered) {
      try {
        await registered.instance.stop();
      } catch (err) {
        this.logger.error(
          `Error stopping module ${instanceId}: ${err instanceof Error ? err.message : "Unknown error"}`,
        );
      }
    }
  }

  /**
   * Stop the task manager
   */
  async stop(): Promise<void> {
    return this.enqueueLifecycle(() => this.performStop());
  }

  private async performStop(): Promise<void> {
    this.isRunning = false;
    this.logger.info("TaskManager stopping...");

    // Stop browser recycle scheduler
    if (this.recycleIntervalId) {
      clearInterval(this.recycleIntervalId);
      this.recycleIntervalId = null;
    }

    // Stop processing interval
    if (this.processInterval) {
      clearInterval(this.processInterval);
      this.processInterval = null;
    }

    // Stop all loop modules
    for (const instanceId of this.loopRunning.keys()) {
      this.stopLoopModule(instanceId);
    }

    await Promise.all([
      this.drainLoopExecutions(),
      this.abortAndDrainTasks("Task manager stopped"),
    ]);

    // Stop all modules
    for (const [instanceId, { instance }] of this.modules) {
      try {
        await instance.stop();
        this.logger.info(`Module stopped: ${instanceId}`);
      } catch (err) {
        this.logger.error(
          `Error stopping module ${instanceId}: ${err instanceof Error ? err.message : "Unknown error"}`,
        );
      }
    }

    // Close global browser
    await closeGlobalBrowser();
    this.logger.info("Global browser closed");

    this.logger.info("TaskManager stopped");
  }

  /**
   * Process pending tasks from queue
   */
  private async processTasks(): Promise<void> {
    if (!this.isRunning) return;

    if (this.isStandby || this.isReloading) {
      return;
    }

    // Pause task processing during browser recycle
    if (this.isRecycling) {
      return;
    }

    // Check concurrency limit
    if (this.runningTasks.size >= this.config.app.max_concurrent_tasks) {
      return;
    }

    // Get pending tasks ready to execute
    const availableSlots =
      this.config.app.max_concurrent_tasks - this.runningTasks.size;
    const pendingRows = this.db.all<TaskRow>(
      `SELECT * FROM sys_tasks 
       WHERE status = 'PENDING' 
         AND datetime(execute_at) <= datetime('now')
       ORDER BY execute_at ASC 
       LIMIT ?`,
      [availableSlots],
    );

    for (const row of pendingRows) {
      // Check circuit breaker
      if (this.isCircuitBroken(row.module_instance_id)) {
        this.logger.debug(
          `Circuit broken for ${row.module_instance_id}, skipping task ${row.id}`,
        );
        continue;
      }

      // Check if module exists
      const module = this.getModule(row.module_instance_id);
      if (!module) {
        this.logger.warn(
          `Module not found: ${row.module_instance_id}, failing task ${row.id}`,
        );
        this.markTaskFailed(
          row.id,
          "Module not found",
          row.source as TaskSource,
          "PENDING",
        );
        continue;
      }

      // Execute task
      this.executeTask(row, module);
    }
  }

  /**
   * Execute a single task
   */
  private executeTask(row: TaskRow, module: BaseModule): void {
    const claim = this.db.run(
      `UPDATE sys_tasks
       SET status = 'RUNNING', started_at = datetime('now'), completed_at = NULL, error = NULL
       WHERE id = ? AND status = 'PENDING'`,
      [row.id],
    );
    if (claim.changes !== 1) {
      this.logger.debug(`Task ${row.id} was already claimed`);
      return;
    }

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(row.payload) as Record<string, unknown>;
    } catch (error) {
      this.markTaskFailed(
        row.id,
        `Invalid task payload: ${error instanceof Error ? error.message : String(error)}`,
        row.source as TaskSource,
      );
      return;
    }

    const controller = new AbortController();
    const task: Task = {
      id: row.id,
      executionId: row.execution_id ?? undefined,
      moduleInstanceId: row.module_instance_id,
      type: row.type,
      source: row.source as TaskSource,
      payload,
      status: "RUNNING",
      executeAt: new Date(row.execute_at),
      createdAt: new Date(row.created_at),
      maxRetries: row.max_retries,
      retryCount: row.retry_count,
      signal: controller.signal,
    };

    const active: ActiveTask = {
      task,
      controller,
      timeout: null,
      settlement: Promise.resolve(),
    };
    this.runningTasks.set(task.id, active);
    active.timeout = setTimeout(
      () => this.handleTaskTimeout(task.id),
      this.config.app.task_timeout_ms,
    );

    this.logger.info(
      `Executing task: ${task.id} (${task.type}) for ${task.moduleInstanceId}`,
    );

    active.settlement = this.runActiveTask(active, module);
  }

  private async runActiveTask(
    active: ActiveTask,
    module: BaseModule,
  ): Promise<void> {
    const { task } = active;
    try {
      await this.doExecuteTask(task, module);
      if (this.markTaskCompleted(task.id, task.source)) {
        this.resetErrorCount(task.moduleInstanceId);
      }
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : "Unknown error";

      if (
        !task.signal.aborted &&
        this.isBrowserDisconnectError(errorMessage) &&
        task.retryCount < task.maxRetries
      ) {
        this.logger.warn(
          `Task ${task.id} failed due to browser disconnect, will retry (${task.retryCount + 1}/${task.maxRetries})`,
        );
        this.markTaskForRetry(task.id);
      } else {
        const failMessage =
          !task.signal.aborted && this.isBrowserDisconnectError(errorMessage)
            ? `${errorMessage} (Max retries reached: ${task.maxRetries})`
            : errorMessage;
        if (this.markTaskFailed(task.id, failMessage, task.source)) {
          this.incrementErrorCount(task.moduleInstanceId);
        }
      }
    } finally {
      if (active.timeout) {
        clearTimeout(active.timeout);
        active.timeout = null;
      }
      if (this.runningTasks.get(task.id) === active) {
        this.runningTasks.delete(task.id);
      }
    }
  }

  /**
   * Actually execute the task. Modules own their named browser contexts.
   */
  private async doExecuteTask(task: Task, module: BaseModule): Promise<void> {
    task.signal.throwIfAborted();
    await module.executeTaskMethod(task);
  }

  /**
   * Handle task timeout
   */
  private handleTaskTimeout(taskId: string): void {
    const active = this.runningTasks.get(taskId);
    if (!active || active.controller.signal.aborted) return;
    const { task } = active;

    this.logger.warn(`Task timeout: ${taskId}`);
    const failed = this.markTaskFailed(taskId, "Task timeout", task.source);
    active.controller.abort(new TaskAbortedError("Task timeout"));
    active.timeout = null;

    if (!failed) return;
    this.incrementErrorCount(task.moduleInstanceId);

    this.eventBus.emit("task:timeout", {
      taskId,
      moduleInstanceId: task.moduleInstanceId,
      source: task.source,
    });
  }

  /**
   * Mark task as completed
   */
  private markTaskCompleted(taskId: string, source: TaskSource): boolean {
    const completion = this.finalizeTask(
      taskId,
      "COMPLETED",
      null,
      source,
      "RUNNING",
    );
    if (!completion) return false;

    this.logger.info(`Task completed: ${taskId}`);
    this.eventBus.emit("task:completed", { taskId, source, ...completion });
    return true;
  }

  /**
   * Mark task as failed
   */
  private markTaskFailed(
    taskId: string,
    error: string,
    source: TaskSource,
    expectedStatus: "PENDING" | "RUNNING" = "RUNNING",
  ): boolean {
    const completion = this.finalizeTask(
      taskId,
      "FAILED",
      error,
      source,
      expectedStatus,
    );
    if (!completion) return false;

    this.logger.error(`Task failed: ${taskId} - ${error}`);
    this.eventBus.emit("task:failed", {
      taskId,
      error,
      source,
      ...completion,
    });
    return true;
  }

  private finalizeTask(
    taskId: string,
    status: "COMPLETED" | "FAILED",
    error: string | null,
    source: TaskSource,
    expectedStatus: "PENDING" | "RUNNING",
  ): { executionId: string; completionId?: string } | null {
    const completionId = source === "EXTERNAL" ? randomUUID() : undefined;

    return this.db.transaction(() => {
      const result = this.db.run(
        `UPDATE sys_tasks
         SET status = ?, completed_at = datetime('now'), error = ?
         WHERE id = ? AND status = ?`,
        [status, error, taskId, expectedStatus],
      );
      if (result.changes !== 1) return null;

      const row = this.db.get<{ execution_id: string | null }>(
        "SELECT execution_id FROM sys_tasks WHERE id = ?",
        [taskId],
      );
      const executionId = row?.execution_id ?? "";
      if (completionId) {
        this.db.run(
          `INSERT INTO sys_task_reports
            (completion_id, task_id, execution_id, status, message)
           VALUES (?, ?, ?, ?, ?)`,
          [completionId, taskId, executionId, status, error],
        );
      }
      return { executionId, completionId };
    });
  }

  private async abortAndDrainTasks(
    reason: string,
    moduleInstanceId?: string,
  ): Promise<void> {
    const activeTasks = Array.from(this.runningTasks.values()).filter(
      ({ task }) =>
        !moduleInstanceId || task.moduleInstanceId === moduleInstanceId,
    );

    for (const active of activeTasks) {
      if (!active.controller.signal.aborted) {
        this.markTaskFailed(active.task.id, reason, active.task.source);
        active.controller.abort(new TaskAbortedError(reason));
      }
    }

    await this.drainWithTimeout(
      "active tasks",
      activeTasks.map(({ settlement }) => settlement),
    );
  }

  private async drainLoopExecutions(instanceId?: string): Promise<void> {
    const executions = Array.from(this.loopExecutions.entries())
      .filter(([id]) => !instanceId || id === instanceId)
      .map(([, execution]) => execution);
    await this.drainWithTimeout("module loops", executions);
  }

  private async drainWithTimeout(
    label: string,
    operations: Promise<unknown>[],
  ): Promise<void> {
    if (operations.length === 0) return;

    let timedOut = false;
    let timeoutId: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(operations),
      new Promise<void>((resolve) => {
        timeoutId = setTimeout(() => {
          timedOut = true;
          resolve();
        }, 30_000);
      }),
    ]);
    if (timeoutId) clearTimeout(timeoutId);
    if (timedOut) {
      this.logger.warn(
        `Timed out waiting for ${label}; continuing lifecycle cleanup`,
      );
    }
  }

  getTaskSignal(taskId: string): AbortSignal | undefined {
    return this.runningTasks.get(taskId)?.controller.signal;
  }

  // ==========================================================================
  // Circuit Breaker
  // ==========================================================================

  private incrementErrorCount(moduleInstanceId: string): void {
    const count = (this.errorCounts.get(moduleInstanceId) || 0) + 1;
    this.errorCounts.set(moduleInstanceId, count);

    const threshold = this.config.app.circuit_breaker_threshold ?? 5;
    const resetMs = this.config.app.circuit_breaker_reset_ms ?? 30 * 60 * 1000;

    if (count >= threshold) {
      const resetTime = Date.now() + resetMs;
      this.circuitBrokenUntil.set(moduleInstanceId, resetTime);
      this.logger.warn(
        `Circuit breaker tripped for ${moduleInstanceId}, reset at ${new Date(resetTime).toISOString()}`,
      );
    }
  }

  private resetErrorCount(moduleInstanceId: string): void {
    this.errorCounts.delete(moduleInstanceId);
    this.circuitBrokenUntil.delete(moduleInstanceId);
  }

  private isCircuitBroken(moduleInstanceId: string): boolean {
    const resetTime = this.circuitBrokenUntil.get(moduleInstanceId);
    if (!resetTime) return false;

    if (Date.now() >= resetTime) {
      // Reset circuit breaker
      this.resetErrorCount(moduleInstanceId);
      this.logger.info(`Circuit breaker reset for ${moduleInstanceId}`);
      return false;
    }

    return true;
  }

  // ==========================================================================
  // Browser Disconnect Handling
  // ==========================================================================

  /**
   * Handle browser disconnect event
   */
  private handleBrowserDisconnect(): void {
    this.isBrowserAvailable = false;
    this.logger.warn(
      "Browser disconnected, operations will wait for restart...",
    );

    // Invalidate all module contexts
    this.invalidateAllContexts();
  }

  /**
   * Handle browser ready event (after restart)
   */
  private handleBrowserReady(): void {
    this.isBrowserAvailable = true;
    this.logger.info("Browser ready, resuming operations");
  }

  /**
   * Invalidate all browser contexts in registered modules
   */
  private invalidateAllContexts(): void {
    for (const [instanceId, { instance }] of this.modules) {
      instance.invalidateAllContexts();
      this.logger.debug(`Invalidated all contexts for ${instanceId}`);
    }
  }

  /**
   * Check if error message indicates browser disconnect
   */
  private isBrowserDisconnectError(errorMessage: string): boolean {
    const disconnectPatterns = [
      "browser has been closed",
      "browser disconnected",
      "target closed",
      "connection closed",
      "browser was disconnected",
    ];
    const lowerMessage = errorMessage.toLowerCase();
    return disconnectPatterns.some((pattern) => lowerMessage.includes(pattern));
  }

  /**
   * Mark task for retry (set back to PENDING)
   */
  private markTaskForRetry(taskId: string): boolean {
    const result = this.db.run(
      `UPDATE sys_tasks
       SET status = 'PENDING', started_at = NULL, retry_count = retry_count + 1
       WHERE id = ? AND status = 'RUNNING'`,
      [taskId],
    );
    if (result.changes !== 1) return false;

    this.logger.info(`Task ${taskId} marked for retry`);
    return true;
  }

  // ==========================================================================
  // Browser Recycle Scheduler
  // ==========================================================================

  /**
   * Start browser recycle scheduler
   */
  private startBrowserRecycleScheduler(): void {
    const intervalMinutes =
      this.config.app.browser_recycle_interval_minutes ?? 60;
    const intervalMs = intervalMinutes * 60 * 1000;

    this.logger.info(
      `Browser recycle scheduler started (interval: ${intervalMinutes} minutes)`,
    );

    this.recycleIntervalId = setInterval(() => {
      this.recycleBrowser().catch((err) => {
        this.logger.error(
          `Browser recycle error: ${err instanceof Error ? err.message : "Unknown error"}`,
        );
      });
    }, intervalMs);
  }

  /**
   * Recycle global browser
   * Orchestrates: stop loops -> wait for tasks -> save sessions -> recycle browser -> restart loops
   */
  private async recycleBrowser(): Promise<void> {
    return this.enqueueLifecycle(() => this.performBrowserRecycle());
  }

  private async performBrowserRecycle(): Promise<void> {
    if (this.isRecycling) return;

    this.isRecycling = true;
    this.isBrowserAvailable = false;
    this.logger.info("Starting browser recycle...");

    const loopModuleIds = Array.from(this.loopRunning.keys());
    for (const instanceId of loopModuleIds) {
      this.stopLoopModule(instanceId);
    }

    try {
      await Promise.all([
        this.drainLoopExecutions(),
        this.abortAndDrainTasks("Task aborted for browser recycle"),
      ]);

      for (const [instanceId, { instance }] of this.modules) {
        try {
          await instance.saveAllSessions();
        } catch (err) {
          this.logger.warn(
            `Failed to save sessions for ${instanceId}: ${err instanceof Error ? err.message : "Unknown"}`,
          );
        } finally {
          instance.invalidateAllContexts();
        }
      }

      await recycleGlobalBrowser();
      this.logger.info("Browser recycled successfully");

      try {
        this.logger.info(
          "Running SQLite database VACUUM to reclaim disk space...",
        );
        this.db.exec("VACUUM;");
        this.logger.info("SQLite database VACUUM completed successfully");
      } catch (err) {
        this.logger.error(
          `Failed to vacuum SQLite database: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      this.logger.info("Browser recycle completed, operations resumed");
    } finally {
      this.isBrowserAvailable = true;
      this.isRecycling = false;
      if (this.isRunning && !this.isStandby) {
        for (const [instanceId, module] of this.modules) {
          if (module.instance.executeLoop) {
            this.startLoopModule(instanceId, module);
          }
        }
      }
    }
  }

  // ==========================================================================
  // Status & Info
  // ==========================================================================

  /**
   * Get task manager status
   */
  getStatus(): {
    isRunning: boolean;
    runningTasksCount: number;
    maxConcurrentTasks: number;
    registeredModules: string[];
  } {
    return {
      isRunning: this.isRunning,
      runningTasksCount: this.runningTasks.size,
      maxConcurrentTasks: this.config.app.max_concurrent_tasks,
      registeredModules: Array.from(this.modules.keys()),
    };
  }

  /**
   * Get active config
   */
  getConfig(): AppConfig {
    return this.config;
  }

  /**
   * Get registered module schemas
   */
  getModuleSchemas(): ModuleSchema[] {
    return moduleSchemas;
  }

  /**
   * Set standby mode (stop loops, cancel pending tasks, close browser)
   */
  async setStandby(standby: boolean): Promise<void> {
    return this.enqueueLifecycle(() => this.performSetStandby(standby));
  }

  private async performSetStandby(standby: boolean): Promise<void> {
    if (this.isStandby === standby) return;
    this.isStandby = standby;

    if (standby) {
      this.logger.warn(
        "Bot entering STANDBY mode. Stopping all loop schedulers...",
      );

      // 1. Stop all loops
      for (const instanceId of this.loopRunning.keys()) {
        this.stopLoopModule(instanceId);
      }

      await Promise.all([
        this.drainLoopExecutions(),
        this.abortAndDrainTasks("Bot entered standby mode"),
      ]);

      const pendingRows = this.db.all<TaskRow>(
        `SELECT * FROM sys_tasks WHERE status = 'PENDING'`,
      );
      for (const row of pendingRows) {
        this.markTaskFailed(
          row.id,
          "Bot is in standby mode",
          row.source as TaskSource,
          "PENDING",
        );
      }

      for (const [instanceId, { instance }] of this.modules) {
        try {
          await instance.saveAllSessions();
        } catch (error) {
          this.logger.warn(
            `Failed to save sessions for ${instanceId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        } finally {
          instance.invalidateAllContexts();
        }
      }

      await closeGlobalBrowser();
    } else {
      this.logger.info(
        "Bot exiting STANDBY mode. Resuming all loop schedulers...",
      );
      onBrowserDisconnect(() => this.handleBrowserDisconnect());
      onBrowserReady(() => this.handleBrowserReady());
      // Restart loop modules
      for (const [instanceId, module] of this.modules) {
        if (module.instance.executeLoop) {
          this.startLoopModule(instanceId, module);
        }
      }
    }
  }

  /**
   * Update active configuration and hot-reload modules
   */
  async updateConfig(newConfig: AppConfig): Promise<"applied" | "unchanged"> {
    const apply = () =>
      this.enqueueLifecycle(() => this.applyConfigUpdate(newConfig));
    const operation = this.configUpdateQueue.then(apply, apply);
    this.configUpdateQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  private enqueueLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.lifecycleQueue.then(operation, operation);
    this.lifecycleQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async applyConfigUpdate(
    newConfig: AppConfig,
  ): Promise<"applied" | "unchanged"> {
    if (stableJson(this.config) === stableJson(newConfig)) {
      this.logger.debug("Configuration is unchanged; skipping hot-reload");
      return "unchanged";
    }

    for (const moduleConfig of newConfig.modules) {
      if (
        moduleConfig.enabled !== false &&
        !getModuleFactory(moduleConfig.module)
      ) {
        throw new Error(`Module factory not found: ${moduleConfig.module}`);
      }
    }

    this.logger.info("Updating configuration and hot-reloading modules...");
    const previousConfig = this.config;
    this.isReloading = true;
    try {
      // 1. Stop all loops
      const loopModuleIds = Array.from(this.loopRunning.keys());
      for (const instanceId of loopModuleIds) {
        this.stopLoopModule(instanceId);
      }

      await Promise.all([
        this.drainLoopExecutions(),
        this.abortAndDrainTasks("Task aborted for configuration reload"),
      ]);

      // 3. Gracefully stop all modules, then unregister.
      for (const [instanceId, { instance }] of this.modules) {
        try {
          await instance.stop();
        } catch (err) {
          this.logger.error(
            `Error stopping module ${instanceId} on reload: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        this.unregisterModule(instanceId);
      }

      try {
        await this.installModuleSet(newConfig);
      } catch (error) {
        this.logger.error(
          `Configuration reload failed, restoring previous modules: ${error instanceof Error ? error.message : String(error)}`,
        );
        try {
          await this.installModuleSet(previousConfig);
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            "Configuration reload and rollback both failed",
          );
        }
        throw error;
      }

      this.logger.info(
        "Dynamic configuration hot-reload completed successfully",
      );
    } finally {
      this.isReloading = false;
    }
    return "applied";
  }

  private async installModuleSet(config: AppConfig): Promise<void> {
    const staged: Array<{
      instanceId: string;
      instance: BaseModule;
      moduleName: string;
      loopInterval?: number;
    }> = [];

    try {
      for (const moduleConfig of config.modules) {
        if (moduleConfig.enabled === false) continue;
        const factory = getModuleFactory(moduleConfig.module);
        if (!factory) {
          throw new Error(`Module factory not found: ${moduleConfig.module}`);
        }
        const instance = factory(
          {
            db: this.db,
            logger: this.logger,
            eventBus: this.eventBus,
            taskManager: this,
            apiBaseUrl: this.apiBaseUrl,
            authCredentials: this.authCredentials,
          },
          moduleConfig.name,
          moduleConfig,
        );
        staged.push({
          instanceId: moduleConfig.name,
          instance,
          moduleName: moduleConfig.module,
          loopInterval:
            (moduleConfig.loop_interval as number | undefined) ||
            (moduleConfig.recycle_interval as number | undefined),
        });
        await instance.setupSchema();
        await instance.init();
      }
    } catch (error) {
      await Promise.allSettled(staged.map(({ instance }) => instance.stop()));
      throw error;
    }

    this.config = config;
    for (const module of staged) {
      this.registerModule(
        module.instanceId,
        module.instance,
        module.moduleName,
        module.loopInterval,
      );
      if (module.instance.executeLoop && !this.isStandby) {
        const registered = this.modules.get(module.instanceId);
        if (registered) this.startLoopModule(module.instanceId, registered);
      }
    }
  }

  /**
   * Interactive user input promise resolver
   */
  async waitForUserInput(
    taskId: string,
    type: "confirm" | "boolean" | "select" | "text" | "number",
    prompt: string,
    options?: string[],
  ): Promise<unknown> {
    const signal = this.getTaskSignal(taskId);
    if (signal?.aborted) {
      throw getAbortReason(signal);
    }

    this.logger.warn(
      `Task ${taskId} is waiting for user input [type=${type}]: ${prompt}`,
    );

    // Emit event to Connector which forwards it over WebSocket
    this.eventBus.emit("socket:send", {
      event: "command:input-request",
      data: {
        commandId: taskId,
        type,
        prompt,
        options,
      },
    });

    // Wait for response via event bus
    return new Promise((resolve, reject) => {
      const eventName = `command:input:${taskId}`;
      const cleanup = () => {
        this.eventBus.off(eventName, handler);
        signal?.removeEventListener("abort", abortHandler);
      };
      const handler = (value: unknown) => {
        cleanup();
        resolve(value);
      };
      const abortHandler = () => {
        cleanup();
        reject(getAbortReason(signal as AbortSignal));
      };

      this.eventBus.once(eventName, handler);
      signal?.addEventListener("abort", abortHandler, { once: true });
    });
  }
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

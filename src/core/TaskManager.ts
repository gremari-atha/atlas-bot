/**
 * TaskManager - Core task queue and execution manager
 */

import { randomUUID } from "node:crypto";
import { getModuleFactory, moduleSchemas } from "../modules/index.js";
import type { AppConfig } from "../types/config.type.js";
import type { TaskRow } from "../types/database.type.js";
import { TaskAbortedError } from "../types/errors.js";
import type {
  ModuleLoopDefinition,
  ModuleSchema,
} from "../types/module.type.js";
import type { Task, TaskInput, TaskSource } from "../types/task.type.js";
import {
  closeGlobalBrowser,
  configureBrowserLaunchOptions,
  getBrowserManagerStatus,
  isBrowserDisconnectError,
  onBrowserDisconnect,
  onBrowserReady,
  recycleGlobalBrowser,
} from "../utils/browser.js";
import { getAbortReason } from "../utils/time.js";
import { AttentionService } from "./AttentionService.js";
import type { AuthCredentials } from "./auth.js";
import type { BaseModule } from "./BaseModule.js";
import type { Database } from "./Database.js";
import type { EventBus } from "./EventBus.js";
import type { Logger } from "./Logger.js";

interface RegisteredModule {
  instance: BaseModule;
  moduleName: string;
  state: "active" | "stopping" | "stopped";
}

type LifecycleState =
  | "STARTING"
  | "ACTIVE"
  | "PAUSING"
  | "STANDBY"
  | "MAINTENANCE"
  | "RECYCLING"
  | "RELOADING"
  | "RESTARTING"
  | "STOPPING";

type LoopState = "scheduled" | "running" | "paused" | "stopped";

interface RegisteredLoop {
  id: string;
  moduleInstanceId: string;
  name: string;
  intervalMs: number;
  definition: ModuleLoopDefinition;
  state: LoopState;
  timeout: NodeJS.Timeout | null;
  execution: Promise<void> | null;
  controller: AbortController | null;
  lastStartedAt?: string;
  lastCompletedAt?: string;
  lastDurationMs?: number;
  errorCount: number;
}

interface ActiveTask {
  task: Task;
  controller: AbortController;
  timeout: NodeJS.Timeout | null;
  timeoutRemainingMs: number;
  timeoutStartedAt: number;
  settlement: Promise<void>;
}

export class TaskManager {
  private config: AppConfig;
  private db: Database;
  private logger: Logger;
  private eventBus: EventBus;
  private readonly attentionService: AttentionService;

  private modules: Map<string, RegisteredModule> = new Map();
  private runningTasks: Map<string, ActiveTask> = new Map();
  private instancePauseCounts: Map<string, number> = new Map();
  private isRunning: boolean = false;
  private processInterval: NodeJS.Timeout | null = null;

  private loops: Map<string, RegisteredLoop> = new Map();

  // Circuit breaker state
  private errorCounts: Map<string, number> = new Map();
  private circuitBrokenUntil: Map<string, number> = new Map();
  private circuitHalfOpen: Set<string> = new Set();
  private circuitProbeTasks: Map<string, string> = new Map();

  // Browser recycle scheduler state
  private recycleIntervalId: NodeJS.Timeout | null = null;
  private vacuumIntervalId: NodeJS.Timeout | null = null;
  private vacuumRetryUntil = 0;
  private lastVacuumDate: string | null = null;
  private removeBrowserDisconnectListener: (() => void) | null = null;
  private removeBrowserReadyListener: (() => void) | null = null;

  private lifecycleState: LifecycleState = "STARTING";
  private maintenanceType: "VACUUM" | "RECYCLE" | null = null;
  private maintenanceStartedAt: string | null = null;
  private lifecycleQueue: Promise<void> = Promise.resolve();
  private reloadTargetConfig: AppConfig | null = null;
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
    this.attentionService = new AttentionService(eventBus, logger);
    configureBrowserLaunchOptions({
      headless: config.app.headless ?? true,
    });
  }

  getAttentionService(): AttentionService {
    return this.attentionService;
  }

  /**
   * Pause one module instance (used by Live Assist): loops/tasks of the
   * instance do not advance and running task timeouts are frozen until resume.
   */
  pauseInstance(instanceId: string): () => void {
    const current = this.instancePauseCounts.get(instanceId) ?? 0;
    this.instancePauseCounts.set(instanceId, current + 1);
    if (current === 0) {
      for (const active of this.runningTasks.values()) {
        if (
          active.task.moduleInstanceId === instanceId &&
          active.timeout &&
          !active.controller.signal.aborted
        ) {
          const elapsed = Date.now() - active.timeoutStartedAt;
          active.timeoutRemainingMs = Math.max(
            0,
            active.timeoutRemainingMs - elapsed,
          );
          clearTimeout(active.timeout);
          active.timeout = null;
        }
      }
      for (const loop of this.loops.values()) {
        if (loop.moduleInstanceId !== instanceId) continue;
        if (loop.timeout) {
          clearTimeout(loop.timeout);
          loop.timeout = null;
        }
        if (!loop.execution && loop.state !== "stopped") {
          loop.state = "paused";
        }
      }
      this.logger.info(`Module instance paused: ${instanceId}`);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.resumeInstance(instanceId);
    };
  }

  hasPausedInstances(): boolean {
    return this.instancePauseCounts.size > 0;
  }

  private resumeInstance(instanceId: string): void {
    const current = this.instancePauseCounts.get(instanceId) ?? 0;
    if (current <= 0) return;
    if (current > 1) {
      this.instancePauseCounts.set(instanceId, current - 1);
      return;
    }
    this.instancePauseCounts.delete(instanceId);
    for (const active of this.runningTasks.values()) {
      if (
        active.task.moduleInstanceId === instanceId &&
        !active.timeout &&
        !active.controller.signal.aborted
      ) {
        if (active.timeoutRemainingMs <= 0) {
          active.timeoutRemainingMs = this.config.app.task_timeout_ms;
        }
        this.armTaskTimeout(active);
      }
    }
    for (const loop of this.loops.values()) {
      if (
        loop.moduleInstanceId === instanceId &&
        loop.state === "paused" &&
        !loop.timeout &&
        !loop.execution
      ) {
        this.scheduleLoop(loop);
      }
    }
    this.logger.info(`Module instance resumed: ${instanceId}`);
  }

  private armTaskTimeout(active: ActiveTask): void {
    if (active.controller.signal.aborted) return;
    active.timeoutStartedAt = Date.now();
    active.timeout = setTimeout(
      () => this.handleTaskTimeout(active.task.id),
      active.timeoutRemainingMs,
    );
  }

  /**
   * Register a module instance
   */
  registerModule(
    instanceId: string,
    instance: BaseModule,
    moduleName: string,
  ): void {
    this.modules.set(instanceId, { instance, moduleName, state: "active" });
    this.registerModuleLoops(instanceId, instance);
    this.logger.info(`Module registered: ${instanceId} (${moduleName})`);
  }

  /**
   * Unregister a module instance
   */
  unregisterModule(instanceId: string): void {
    this.unregisterModuleLoops(instanceId);
    this.modules.delete(instanceId);
    this.logger.info(`Module unregistered: ${instanceId}`);
  }

  /**
   * Get registered module by instance id
   */
  getModule(instanceId: string): BaseModule | undefined {
    const registered = this.modules.get(instanceId);
    return registered?.state === "active" ? registered.instance : undefined;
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
      if (
        registered.moduleName === moduleName &&
        registered.state === "active"
      ) {
        return { instanceId, instance: registered.instance };
      }
    }
    return undefined;
  }

  resolveModuleInstanceId(
    moduleName: string,
    requestedInstanceId?: string,
  ): string | undefined {
    const config =
      this.lifecycleState === "RELOADING"
        ? this.reloadTargetConfig
        : this.config;
    const targets =
      config?.modules.filter(
        ({ module, enabled }) => module === moduleName && enabled !== false,
      ) ?? [];
    if (requestedInstanceId) {
      const target = targets.find(({ name }) => name === requestedInstanceId);
      if (!target) return undefined;
      return this.lifecycleState === "RELOADING"
        ? `__reload__:${target.name}`
        : target.name;
    }
    if (targets.length !== 1) return undefined;
    if (this.lifecycleState === "RELOADING") {
      return `__reload__:${targets[0].name}`;
    }
    return targets[0].name;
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
    this.lifecycleState = "ACTIVE";
    this.logger.info("TaskManager starting...");

    // Reset any RUNNING tasks to PENDING (from previous crash)
    this.db.run(
      `UPDATE sys_tasks
       SET status = 'PENDING', started_at = NULL, completed_at = NULL, error = NULL
       WHERE status = 'RUNNING'`,
    );

    this.resumeLoops();

    // Start task processing loop
    this.processInterval = setInterval(() => {
      this.processTasks().catch((err) => {
        this.logger.error(
          `Task processing error: ${err instanceof Error ? err.message : "Unknown error"}`,
        );
      });
    }, 1000);

    // Subscribe to browser events
    this.subscribeBrowserEvents();

    // Start browser recycle scheduler
    this.startBrowserRecycleScheduler();
    this.startVacuumScheduler();

    this.logger.info("TaskManager started");
  }

  private validateModuleLoops(instanceId: string, instance: BaseModule): void {
    const overrides = instance.config.loop_intervals ?? {};
    const definitions = instance.getLoopDefinitions();
    const knownNames = new Set(definitions.map(({ name }) => name));
    for (const name of Object.keys(overrides)) {
      if (!knownNames.has(name)) {
        throw new Error(
          `Unknown loop '${name}' for module instance '${instanceId}'`,
        );
      }
    }

    const seenNames = new Set<string>();
    for (const definition of definitions) {
      if (!definition.name || seenNames.has(definition.name)) {
        throw new Error(
          `Duplicate or empty loop name '${definition.name}' for module instance '${instanceId}'`,
        );
      }
      if (
        !Number.isInteger(definition.defaultIntervalMs) ||
        definition.defaultIntervalMs < 100 ||
        definition.defaultIntervalMs > 86_400_000
      ) {
        throw new Error(
          `Invalid default interval for loop '${definition.name}' on '${instanceId}'`,
        );
      }
      seenNames.add(definition.name);
    }
  }

  private registerModuleLoops(instanceId: string, instance: BaseModule): void {
    this.validateModuleLoops(instanceId, instance);
    const overrides = instance.config.loop_intervals ?? {};
    const definitions = instance.getLoopDefinitions();

    for (const definition of definitions) {
      if (definition.enabled === false) continue;
      const intervalMs =
        overrides[definition.name] ?? definition.defaultIntervalMs;
      const id = `${instanceId}:${definition.name}`;
      this.loops.set(id, {
        id,
        moduleInstanceId: instanceId,
        name: definition.name,
        intervalMs,
        definition,
        state: "paused",
        timeout: null,
        execution: null,
        controller: null,
        errorCount: 0,
      });
    }
  }

  private unregisterModuleLoops(instanceId: string): void {
    for (const [id, loop] of this.loops) {
      if (loop.moduleInstanceId !== instanceId) continue;
      if (loop.timeout) clearTimeout(loop.timeout);
      loop.state = "stopped";
      loop.controller?.abort(new TaskAbortedError("Module unregistered"));
      this.loops.delete(id);
    }
  }

  private scheduleLoop(loop: RegisteredLoop, delayMs = 0): void {
    if (!this.isRunning || this.lifecycleState !== "ACTIVE") return;
    if (loop.state === "stopped") return;
    if (loop.timeout || loop.execution) return;
    loop.state = "scheduled";
    loop.timeout = setTimeout(() => {
      loop.timeout = null;
      void this.runLoop(loop);
    }, delayMs);
  }

  private async runLoop(loop: RegisteredLoop): Promise<void> {
    if (!this.isRunning || this.lifecycleState !== "ACTIVE") {
      loop.state = "paused";
      return;
    }

    const controller = new AbortController();
    const startedAt = Date.now();
    loop.controller = controller;
    loop.state = "running";
    loop.lastStartedAt = new Date(startedAt).toISOString();
    const execution = Promise.resolve().then(() =>
      loop.definition.execute(controller.signal),
    );
    loop.execution = execution;
    try {
      await execution;
    } catch (error) {
      if (!controller.signal.aborted) {
        loop.errorCount++;
        this.logger.error(
          `Loop error (${loop.id}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } finally {
      if (loop.execution === execution) loop.execution = null;
      if (loop.controller === controller) loop.controller = null;
      loop.lastCompletedAt = new Date().toISOString();
      loop.lastDurationMs = Date.now() - startedAt;
      if (
        this.isLoopRegistered(loop) &&
        this.isRunning &&
        this.lifecycleState === "ACTIVE"
      ) {
        this.scheduleLoop(loop, loop.intervalMs);
      } else if (this.isLoopRegistered(loop)) {
        loop.state = "paused";
      }
    }
  }

  private isLoopRegistered(loop: RegisteredLoop): boolean {
    return this.loops.get(loop.id) === loop && loop.state !== "stopped";
  }

  private pauseLoops(): void {
    for (const loop of this.loops.values()) {
      if (loop.timeout) {
        clearTimeout(loop.timeout);
        loop.timeout = null;
      }
      if (!loop.execution && loop.state !== "stopped") loop.state = "paused";
    }
  }

  private resumeLoops(): void {
    if (!this.isRunning || this.lifecycleState !== "ACTIVE") return;
    for (const loop of this.loops.values()) {
      if (loop.state === "paused") this.scheduleLoop(loop);
    }
  }

  private async quiesceActiveWork(label: string): Promise<void> {
    this.pauseLoops();

    const runningLoops = Array.from(this.loops.values()).filter(
      (loop) => loop.execution,
    );
    const activeTasks = Array.from(this.runningTasks.values());
    const timeoutMs = this.config.app.task_timeout_ms;
    const [loopsCompleted, tasksCompleted] = await Promise.all([
      this.waitForOperations(
        runningLoops.map((loop) => loop.execution as Promise<void>),
        timeoutMs,
      ),
      this.waitForOperations(
        activeTasks.map(({ settlement }) => settlement),
        timeoutMs,
      ),
    ]);

    let loopDrain: Promise<boolean> = Promise.resolve(true);
    if (!loopsCompleted) {
      this.logger.warn(
        `${label} loop drain timed out; aborting active loop iterations`,
      );
      for (const loop of runningLoops) {
        loop.controller?.abort(
          new TaskAbortedError(`${label} loop drain timeout`),
        );
      }
      loopDrain = this.drainWithTimeout(
        `${label.toLowerCase()} loops`,
        runningLoops.map((loop) => loop.execution as Promise<void>),
      );
    }

    let taskDrain: Promise<boolean> = Promise.resolve(true);
    if (!tasksCompleted) {
      this.logger.warn(`${label} task drain timed out; aborting active tasks`);
      taskDrain = this.abortAndDrainTasks(`${label} task timeout`);
    }

    const [loopsSettled, tasksSettled] = await Promise.all([
      loopDrain,
      taskDrain,
    ]);

    if (!loopsSettled || !tasksSettled) {
      const unsettled = [
        !loopsSettled ? "loops" : null,
        !tasksSettled ? "tasks" : null,
      ].filter(Boolean);
      throw new Error(
        `${label} cancelled: active ${unsettled.join(" and ")} did not settle after abort`,
      );
    }
  }

  /**
   * Request module stop from a module itself
   * Stops the module's loop, fails all its pending tasks, and calls module.stop()
   * Called by BaseModule.requestStop() - allows child modules to ask parent to stop them
   */
  async requestModuleStop(instanceId: string, reason: string): Promise<void> {
    this.logger.warn(`Module ${instanceId} requested stop: ${reason}`);

    const registered = this.modules.get(instanceId);
    if (registered?.state !== "active") return;
    registered.state = "stopping";

    // 1. Stop named loops for this module.
    for (const loop of this.loops.values()) {
      if (loop.moduleInstanceId !== instanceId) continue;
      if (loop.timeout) {
        clearTimeout(loop.timeout);
        loop.timeout = null;
      }
      loop.controller?.abort(new TaskAbortedError(`Module stopped: ${reason}`));
      loop.state = "stopped";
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
    try {
      await registered.instance.stop();
    } catch (err) {
      this.logger.error(
        `Error stopping module ${instanceId}: ${err instanceof Error ? err.message : "Unknown error"}`,
      );
    } finally {
      registered.state = "stopped";
    }
  }

  /**
   * Stop the task manager
   */
  async stop(): Promise<void> {
    return this.enqueueLifecycle(() => this.performShutdown("STOPPING"));
  }

  /**
   * Best-effort early session checkpoint used before draining active work
   * during shutdown, while the browser is still likely alive.
   */
  async saveAllModuleSessions(): Promise<void> {
    const errors: unknown[] = [];
    for (const [instanceId, { instance }] of this.modules) {
      try {
        await instance.saveAllSessions();
      } catch (error) {
        errors.push(error);
        this.logger.warn(
          `Early session save failed for module ${instanceId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    if (errors.length) {
      throw new AggregateError(errors, "Early module session save failed");
    }
  }

  async prepareRestart(): Promise<void> {
    return this.enqueueLifecycle(() => this.performShutdown("RESTARTING"));
  }

  private async performShutdown(
    state: "STOPPING" | "RESTARTING",
  ): Promise<void> {
    if (this.lifecycleState === "STOPPING") return;
    this.lifecycleState = state;
    this.isRunning = false;
    this.logger.info(`TaskManager entering ${state}...`);

    // Stop browser recycle scheduler
    if (this.recycleIntervalId) {
      clearInterval(this.recycleIntervalId);
      this.recycleIntervalId = null;
    }
    if (this.vacuumIntervalId) {
      clearInterval(this.vacuumIntervalId);
      this.vacuumIntervalId = null;
    }

    // Stop processing interval
    if (this.processInterval) {
      clearInterval(this.processInterval);
      this.processInterval = null;
    }

    const errors: unknown[] = [];
    try {
      await this.quiesceActiveWork(`Task manager ${state.toLowerCase()}`);
    } catch (error) {
      errors.push(error);
      this.logger.error(
        `TaskManager ${state.toLowerCase()} drain failed; continuing cleanup: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    // Stop all modules
    for (const [instanceId, { instance }] of this.modules) {
      try {
        await instance.stop();
        this.logger.info(`Module stopped: ${instanceId}`);
      } catch (err) {
        errors.push(err);
        this.logger.error(
          `Error stopping module ${instanceId}: ${err instanceof Error ? err.message : "Unknown error"}`,
        );
      }
    }

    // Close global browser
    try {
      await closeGlobalBrowser();
      this.logger.info("Global browser closed");
    } catch (error) {
      errors.push(error);
    }

    this.removeBrowserDisconnectListener?.();
    this.removeBrowserReadyListener?.();
    this.removeBrowserDisconnectListener = null;
    this.removeBrowserReadyListener = null;

    this.logger.info(`TaskManager ${state.toLowerCase()} completed`);
    if (errors.length)
      throw new AggregateError(
        errors,
        `TaskManager ${state.toLowerCase()} cleanup failed`,
      );
  }

  /**
   * Process pending tasks from queue
   */
  private async processTasks(): Promise<void> {
    if (!this.isRunning || this.lifecycleState !== "ACTIVE") return;
    this.resolveReloadTasks();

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
      [Math.max(availableSlots * 10, 50)],
    );

    let dispatched = 0;
    for (const row of pendingRows) {
      if (!this.isRunning || this.lifecycleState !== "ACTIVE") break;
      if (dispatched >= availableSlots) break;
      if (this.instancePauseCounts.has(row.module_instance_id)) continue;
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

      // Assign a half-open probe only after confirming the module exists.
      if (!this.canDispatchThroughCircuit(row.module_instance_id, row.id)) {
        this.logger.debug(
          `Circuit broken for ${row.module_instance_id}, skipping task ${row.id}`,
        );
        continue;
      }

      // Execute task
      this.executeTask(row, module);
      dispatched++;
    }
  }

  private resolveReloadTasks(): void {
    const reloadTasks = this.db.all<TaskRow>(
      `SELECT * FROM sys_tasks
       WHERE status = 'PENDING' AND module_instance_id LIKE '__reload__:%'`,
    );
    for (const row of reloadTasks) {
      const instanceId = row.module_instance_id.slice("__reload__:".length);
      const configured = this.config.modules.some(
        ({ name, enabled }) => name === instanceId && enabled !== false,
      );
      if (!configured) {
        this.markTaskFailed(
          row.id,
          `Reload target module is unavailable: ${instanceId}`,
          row.source as TaskSource,
          "PENDING",
        );
        continue;
      }
      this.db.run(
        `UPDATE sys_tasks SET module_instance_id = ?
         WHERE id = ? AND status = 'PENDING' AND module_instance_id = ?`,
        [instanceId, row.id, row.module_instance_id],
      );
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
      timeoutRemainingMs: this.config.app.task_timeout_ms,
      timeoutStartedAt: Date.now(),
      settlement: Promise.resolve(),
    };
    this.runningTasks.set(task.id, active);
    this.armTaskTimeout(active);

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
        this.recordCircuitSuccess(task.moduleInstanceId, task.id);
      }
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : "Unknown error";

      if (
        !task.signal.aborted &&
        isBrowserDisconnectError(errorMessage) &&
        task.retryCount < task.maxRetries
      ) {
        this.logger.warn(
          `Task ${task.id} failed due to browser disconnect, will retry (${task.retryCount + 1}/${task.maxRetries})`,
        );
        this.markTaskForRetry(task.id);
      } else {
        const failMessage =
          !task.signal.aborted && isBrowserDisconnectError(errorMessage)
            ? `${errorMessage} (Max retries reached: ${task.maxRetries})`
            : errorMessage;
        if (this.markTaskFailed(task.id, failMessage, task.source)) {
          this.incrementErrorCount(task.moduleInstanceId, task.id);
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
    this.incrementErrorCount(task.moduleInstanceId, task.id);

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

    this.reopenCircuitForTerminalProbe(taskId);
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
  ): Promise<boolean> {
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

    const settled = await this.drainWithTimeout(
      "active tasks",
      activeTasks.map(({ settlement }) => settlement),
    );
    return (
      settled &&
      activeTasks.every(
        (active) => this.runningTasks.get(active.task.id) !== active,
      )
    );
  }

  private async drainWithTimeout(
    label: string,
    operations: Promise<unknown>[],
  ): Promise<boolean> {
    if (operations.length === 0) return true;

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
    return !timedOut;
  }

  private async waitForOperations(
    operations: Promise<unknown>[],
    timeoutMs: number,
  ): Promise<boolean> {
    if (operations.length === 0) return true;

    let timeoutId: NodeJS.Timeout | undefined;
    const completed = await Promise.race([
      Promise.allSettled(operations).then(() => true),
      new Promise<false>((resolve) => {
        timeoutId = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
    if (timeoutId) clearTimeout(timeoutId);
    return completed;
  }

  getTaskSignal(taskId: string): AbortSignal | undefined {
    return this.runningTasks.get(taskId)?.controller.signal;
  }

  // ==========================================================================
  // Circuit Breaker
  // ==========================================================================

  private incrementErrorCount(moduleInstanceId: string, taskId?: string): void {
    if (taskId && this.circuitProbeTasks.get(moduleInstanceId) === taskId) {
      this.circuitProbeTasks.delete(moduleInstanceId);
      this.circuitHalfOpen.delete(moduleInstanceId);
    }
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
    this.circuitHalfOpen.delete(moduleInstanceId);
    this.circuitProbeTasks.delete(moduleInstanceId);
  }

  private canDispatchThroughCircuit(
    moduleInstanceId: string,
    taskId: string,
  ): boolean {
    const resetTime = this.circuitBrokenUntil.get(moduleInstanceId);
    if (!resetTime) return true;

    if (Date.now() < resetTime) return false;

    if (!this.circuitHalfOpen.has(moduleInstanceId)) {
      this.circuitHalfOpen.add(moduleInstanceId);
      this.circuitProbeTasks.set(moduleInstanceId, taskId);
      this.logger.info(
        `Circuit breaker half-open for ${moduleInstanceId}; probing with task ${taskId}`,
      );
      return true;
    }

    return this.circuitProbeTasks.get(moduleInstanceId) === taskId;
  }

  private recordCircuitSuccess(moduleInstanceId: string, taskId: string): void {
    const resetTime = this.circuitBrokenUntil.get(moduleInstanceId);
    if (!resetTime) {
      this.errorCounts.delete(moduleInstanceId);
      return;
    }
    if (this.circuitProbeTasks.get(moduleInstanceId) !== taskId) return;

    this.resetErrorCount(moduleInstanceId);
    this.logger.info(`Circuit breaker closed for ${moduleInstanceId}`);
  }

  private reopenCircuitForTerminalProbe(taskId: string): void {
    for (const [moduleInstanceId, probeTaskId] of this.circuitProbeTasks) {
      if (probeTaskId !== taskId) continue;

      this.circuitProbeTasks.delete(moduleInstanceId);
      this.circuitHalfOpen.delete(moduleInstanceId);
      const resetMs =
        this.config.app.circuit_breaker_reset_ms ?? 30 * 60 * 1000;
      const resetTime = Date.now() + resetMs;
      this.circuitBrokenUntil.set(moduleInstanceId, resetTime);
      this.logger.warn(
        `Circuit breaker probe ${taskId} failed for ${moduleInstanceId}; next probe after ${new Date(resetTime).toISOString()}`,
      );
      return;
    }
  }

  // ==========================================================================
  // Browser Disconnect Handling
  // ==========================================================================

  /**
   * Handle browser disconnect event
   */
  private handleBrowserDisconnect(): void {
    this.logger.warn("Browser disconnected; next browser use will relaunch it");

    // Invalidate all module contexts
    this.invalidateAllContexts();
  }

  /**
   * Handle browser ready event (after restart)
   */
  private handleBrowserReady(): void {
    this.logger.info("Browser ready");
  }

  private subscribeBrowserEvents(): void {
    this.removeBrowserDisconnectListener?.();
    this.removeBrowserReadyListener?.();
    this.removeBrowserDisconnectListener = onBrowserDisconnect(() =>
      this.handleBrowserDisconnect(),
    );
    this.removeBrowserReadyListener = onBrowserReady(() =>
      this.handleBrowserReady(),
    );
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
   * Mark task for retry (set back to PENDING)
   */
  private markTaskForRetry(taskId: string): boolean {
    const row = this.db.get<{ retry_count: number }>(
      "SELECT retry_count FROM sys_tasks WHERE id = ? AND status = 'RUNNING'",
      [taskId],
    );
    if (!row) return false;
    const retryNumber = row.retry_count + 1;
    const baseDelayMs = Math.min(1000 * 2 ** (retryNumber - 1), 60_000);
    const delayMs = baseDelayMs + Math.floor(Math.random() * baseDelayMs * 0.5);
    const executeAt = new Date(Date.now() + delayMs).toISOString();
    const result = this.db.run(
      `UPDATE sys_tasks
       SET status = 'PENDING', started_at = NULL, retry_count = retry_count + 1,
           execute_at = ?
       WHERE id = ? AND status = 'RUNNING'`,
      [executeAt, taskId],
    );
    if (result.changes !== 1) return false;

    this.logger.info(
      `Task ${taskId} marked for retry at ${executeAt} (delay: ${delayMs}ms)`,
    );
    return true;
  }

  // ==========================================================================
  // Browser Recycle Scheduler
  // ==========================================================================

  /**
   * Start browser recycle scheduler
   */
  private startBrowserRecycleScheduler(): void {
    if (this.recycleIntervalId) clearInterval(this.recycleIntervalId);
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
   * Recycle the global browser after active work has drained.
   */
  private async recycleBrowser(): Promise<void> {
    return this.enqueueLifecycle(() => this.performBrowserRecycle());
  }

  private async performBrowserRecycle(): Promise<void> {
    if (this.lifecycleState !== "ACTIVE") return;
    if (this.instancePauseCounts.size > 0) {
      this.logger.warn(
        "Browser recycle ditunda karena ada module instance yang di-pause (Live Assist aktif)",
      );
      return;
    }
    this.lifecycleState = "RECYCLING";
    this.maintenanceType = "RECYCLE";
    this.maintenanceStartedAt = new Date().toISOString();
    this.logger.info("Starting browser recycle...");
    try {
      await this.quiesceActiveWork("Browser recycle");

      for (const [instanceId, { instance }] of this.modules) {
        try {
          await instance.closeAllContexts();
        } catch (err) {
          this.logger.warn(
            `Failed to close contexts for ${instanceId}: ${err instanceof Error ? err.message : "Unknown"}`,
          );
        }
      }

      await recycleGlobalBrowser();
      this.logger.info("Browser recycled successfully");
      this.logger.info(
        "Browser recycle completed; next use will launch lazily",
      );
    } finally {
      this.maintenanceType = null;
      this.maintenanceStartedAt = null;
      if (this.isRunning) {
        this.lifecycleState = "ACTIVE";
        this.resumeLoops();
      }
    }
  }

  private startVacuumScheduler(): void {
    if (this.vacuumIntervalId) clearInterval(this.vacuumIntervalId);
    this.vacuumIntervalId = null;
    if (this.config.app.vacuum_enabled === false) return;

    this.vacuumIntervalId = setInterval(() => {
      this.runScheduledVacuum().catch((error) => {
        this.logger.error(
          `SQLite VACUUM scheduler error: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }, 60_000);
    void this.runScheduledVacuum().catch((error) => {
      this.logger.error(
        `SQLite VACUUM scheduler error: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  private async runScheduledVacuum(): Promise<void> {
    if (
      !this.isRunning ||
      this.lifecycleState !== "ACTIVE" ||
      this.config.app.vacuum_enabled === false
    ) {
      return;
    }
    const now = getZonedClock(
      new Date(),
      this.config.app.vacuum_timezone ?? "Asia/Jakarta",
    );
    const scheduledTime = this.config.app.vacuum_time ?? "03:00";
    const currentMinute = clockToMinutes(now.time);
    const scheduledMinute = clockToMinutes(scheduledTime);
    if (this.vacuumRetryUntil !== 0 && this.vacuumRetryUntil < Date.now()) {
      this.vacuumRetryUntil = 0;
    }
    if (
      currentMinute >= scheduledMinute &&
      currentMinute < scheduledMinute + 60 &&
      this.lastVacuumDate !== now.date &&
      this.vacuumRetryUntil === 0
    ) {
      this.vacuumRetryUntil =
        Date.now() + (scheduledMinute + 60 - currentMinute) * 60_000;
    }
    if (
      this.lastVacuumDate === now.date ||
      this.vacuumRetryUntil < Date.now()
    ) {
      return;
    }
    await this.enqueueLifecycle(() => this.performVacuum(now.date));
  }

  private async performVacuum(vacuumDate: string): Promise<void> {
    if (!this.isRunning || this.lifecycleState !== "ACTIVE") return;
    if (this.instancePauseCounts.size > 0) {
      this.logger.warn(
        "SQLite VACUUM ditunda karena ada module instance yang di-pause (Live Assist aktif)",
      );
      return;
    }
    this.lifecycleState = "MAINTENANCE";
    this.maintenanceType = "VACUUM";
    this.maintenanceStartedAt = new Date().toISOString();
    const startedAt = Date.now();
    try {
      await this.quiesceActiveWork("VACUUM");
      this.logger.info("Running scheduled SQLite VACUUM...");
      this.db.exec("VACUUM;");
      this.lastVacuumDate = vacuumDate;
      this.vacuumRetryUntil = 0;
      this.logger.info(
        `Scheduled SQLite VACUUM completed in ${Date.now() - startedAt}ms`,
      );
    } finally {
      this.maintenanceType = null;
      this.maintenanceStartedAt = null;
      if (this.isRunning) {
        this.lifecycleState = "ACTIVE";
        this.resumeLoops();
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
    lifecycleState: LifecycleState;
    runningTasksCount: number;
    maxConcurrentTasks: number;
    registeredModules: string[];
    pendingTasksCount: number;
    browser: ReturnType<typeof getBrowserManagerStatus>;
    browserContextsCount: number;
    browserPagesCount: number;
    loops: Array<{
      id: string;
      moduleInstanceId: string;
      name: string;
      state: LoopState;
      intervalMs: number;
      lastStartedAt?: string;
      lastCompletedAt?: string;
      lastDurationMs?: number;
      errorCount: number;
    }>;
    maintenance: {
      type: "VACUUM" | "RECYCLE" | null;
      startedAt: string | null;
    };
  } {
    const resources = Array.from(this.modules.values()).reduce(
      (total, { instance }) => {
        const status = instance.getBrowserResourceStatus();
        total.contexts += status.contexts;
        total.pages += status.pages;
        return total;
      },
      { contexts: 0, pages: 0 },
    );
    return {
      isRunning: this.isRunning,
      lifecycleState: this.lifecycleState,
      runningTasksCount: this.runningTasks.size,
      maxConcurrentTasks: this.config.app.max_concurrent_tasks,
      registeredModules: Array.from(this.modules.keys()),
      pendingTasksCount:
        this.db.get<{ count: number }>(
          "SELECT COUNT(*) AS count FROM sys_tasks WHERE status = 'PENDING'",
        )?.count ?? 0,
      browser: getBrowserManagerStatus(),
      browserContextsCount: resources.contexts,
      browserPagesCount: resources.pages,
      loops: Array.from(this.loops.values()).map((loop) => ({
        id: loop.id,
        moduleInstanceId: loop.moduleInstanceId,
        name: loop.name,
        state: loop.state,
        intervalMs: loop.intervalMs,
        lastStartedAt: loop.lastStartedAt,
        lastCompletedAt: loop.lastCompletedAt,
        lastDurationMs: loop.lastDurationMs,
        errorCount: loop.errorCount,
      })),
      maintenance: {
        type: this.maintenanceType,
        startedAt: this.maintenanceStartedAt,
      },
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
   * Set standby mode without changing pending task state.
   */
  async setStandby(standby: boolean): Promise<void> {
    return this.enqueueLifecycle(() => this.performSetStandby(standby));
  }

  private async performSetStandby(standby: boolean): Promise<void> {
    if (standby) {
      if (this.lifecycleState === "STANDBY") return;
      if (this.instancePauseCounts.size > 0) {
        this.logger.warn(
          "Permintaan standby ditunda karena ada module instance yang di-pause (Live Assist aktif)",
        );
        return;
      }
      if (this.lifecycleState !== "ACTIVE") {
        throw new Error(
          `Cannot enter standby from lifecycle state ${this.lifecycleState}`,
        );
      }
      this.lifecycleState = "PAUSING";
      this.logger.warn(
        "Bot entering STANDBY mode. Stopping all loop schedulers...",
      );
      try {
        await this.quiesceActiveWork("Standby");

        for (const [instanceId, { instance }] of this.modules) {
          try {
            await instance.closeAllContexts();
          } catch (error) {
            this.logger.warn(
              `Failed to close contexts for ${instanceId}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }

        await closeGlobalBrowser();
        this.lifecycleState = "STANDBY";
      } catch (error) {
        this.lifecycleState = "ACTIVE";
        this.resumeLoops();
        throw error;
      }
    } else {
      if (this.lifecycleState === "ACTIVE") return;
      if (this.lifecycleState !== "STANDBY") {
        throw new Error(
          `Cannot resume from lifecycle state ${this.lifecycleState}`,
        );
      }
      this.logger.info(
        "Bot exiting STANDBY mode. Resuming all loop schedulers...",
      );
      this.subscribeBrowserEvents();
      this.lifecycleState = "ACTIVE";
      this.resumeLoops();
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
    configureBrowserLaunchOptions({
      headless: newConfig.app.headless ?? true,
    });
    const previousConfig = this.config;
    const previousApiBaseUrl = this.apiBaseUrl;
    const previousAuthCredentials = this.authCredentials;
    const nextApiBaseUrl = newConfig.app.api_url;
    const nextAuthCredentials = { apiKey: newConfig.api.api_key };
    this.assertPendingTaskInstancesRemainConfigured(previousConfig, newConfig);
    if (this.lifecycleState !== "ACTIVE") {
      throw new Error(
        `Cannot reload configuration from lifecycle state ${this.lifecycleState}`,
      );
    }
    this.reloadTargetConfig = newConfig;
    this.lifecycleState = "RELOADING";
    try {
      await this.quiesceActiveWork("Configuration reload");
      this.assertPendingTaskInstancesRemainConfigured(
        previousConfig,
        newConfig,
      );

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
        await this.installModuleSet(
          newConfig,
          nextApiBaseUrl,
          nextAuthCredentials,
        );
        this.apiBaseUrl = nextApiBaseUrl;
        this.authCredentials = nextAuthCredentials;
      } catch (error) {
        this.logger.error(
          `Configuration reload failed, restoring previous modules: ${error instanceof Error ? error.message : String(error)}`,
        );
        try {
          await this.installModuleSet(
            previousConfig,
            previousApiBaseUrl,
            previousAuthCredentials,
          );
          this.apiBaseUrl = previousApiBaseUrl;
          this.authCredentials = previousAuthCredentials;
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
      this.startBrowserRecycleScheduler();
      this.startVacuumScheduler();
    } finally {
      if (this.isRunning) {
        this.reloadTargetConfig = null;
        this.lifecycleState = "ACTIVE";
        this.resumeLoops();
      }
    }
    return "applied";
  }

  private assertPendingTaskInstancesRemainConfigured(
    previousConfig: AppConfig,
    newConfig: AppConfig,
  ): void {
    for (const moduleConfig of previousConfig.modules) {
      const sameInstance = newConfig.modules.find(
        ({ module, name, enabled }) =>
          module === moduleConfig.module &&
          name === moduleConfig.name &&
          enabled !== false,
      );
      if (sameInstance) continue;
      const pendingCount =
        this.db.get<{ count: number }>(
          `SELECT COUNT(*) AS count FROM sys_tasks
           WHERE status = 'PENDING' AND module_instance_id = ?`,
          [moduleConfig.name],
        )?.count ?? 0;
      if (pendingCount === 0) continue;
      throw new Error(
        `Cannot remove or rename module instance '${moduleConfig.name}' while it has ${pendingCount} pending tasks`,
      );
    }
  }

  private async installModuleSet(
    config: AppConfig,
    apiBaseUrl = this.apiBaseUrl,
    authCredentials = this.authCredentials,
  ): Promise<void> {
    const staged: Array<{
      instanceId: string;
      instance: BaseModule;
      moduleName: string;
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
            apiBaseUrl,
            authCredentials,
            attention: this.attentionService,
          },
          moduleConfig.name,
          moduleConfig,
        );
        staged.push({
          instanceId: moduleConfig.name,
          instance,
          moduleName: moduleConfig.module,
        });
        this.validateModuleLoops(moduleConfig.name, instance);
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
      );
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

function getZonedClock(
  date: Date,
  timeZone: string,
): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const values = Object.fromEntries(
    parts.map(({ type, value }) => [type, value]),
  );
  return {
    date: `${values.year}-${values.month}-${values.day}`,
    time: `${values.hour}:${values.minute}`,
  };
}

function clockToMinutes(time: string): number {
  const [hour, minute] = time.split(":").map(Number);
  return hour * 60 + minute;
}

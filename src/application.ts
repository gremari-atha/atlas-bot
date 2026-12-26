/**
 * Volve Capital Bot - Main Entry Point
 */

import { type FSWatcher, watch } from "node:fs";
import { resolve } from "node:path";
import type { AuthCredentials } from "./core/auth.js";
import { ConfigLoader } from "./core/ConfigLoader.js";
import { Connector } from "./core/Connector.js";
import { Database } from "./core/Database.js";
import { startDebugObserver, stopDebugObserver } from "./core/DebugObserver.js";
import { EventBus } from "./core/EventBus.js";
import { Logger } from "./core/Logger.js";
import { TaskManager } from "./core/TaskManager.js";
import { getModuleFactory, getRegisteredModuleNames } from "./modules/index.js";
import type { StopReason } from "./runtime/protocol.js";
import type { AppConfig } from "./types/config.type.js";
import { writeHeartbeat } from "./utils/heartbeat.js";
import { getProjectRoot } from "./utils/path.js";

export class Application {
  private config!: AppConfig;
  private apiBaseUrl!: string;
  private db!: Database;
  private logger!: Logger;
  private eventBus!: EventBus;
  private taskManager!: TaskManager;
  private connector!: Connector;
  private authCredentials!: AuthCredentials;
  private heartbeatInterval: NodeJS.Timeout | null = null;
  private shuttingDown = false;
  private configWatcher: FSWatcher | null = null;
  private watchTimeout: NodeJS.Timeout | null = null;
  private configUpdate: Promise<unknown> = Promise.resolve();
  private cleanupPromise: Promise<void> | null = null;

  constructor(private readonly requestRestart: () => Promise<void>) {}

  cancelStart(): void {
    this.shuttingDown = true;
    this.connector?.disconnect();
  }

  async start(): Promise<void> {
    // 1. Load configuration
    console.log("Loading configuration...");
    const configLoader = new ConfigLoader();
    this.config = configLoader.load();
    console.log(`Configuration loaded: ${this.config.app.name}`);
    this.apiBaseUrl = this.config.app.api_url;

    // 2. Initialize database
    const dbPath = resolve(getProjectRoot(), "storage", "database.sqlite");
    this.db = new Database(dbPath);
    this.db.initSystemTables();
    console.log("Database initialized");

    // 3. Setup API credentials directly from config
    this.authCredentials = {
      apiKey: this.config.api.api_key,
    };
    console.log("Auth credentials initialized from config");

    // 4. Initialize logger
    this.logger = new Logger(
      this.config.logger,
      this.authCredentials,
      this.apiBaseUrl,
      this.config.app.name,
    );
    this.logger.info(`Starting ${this.config.app.name}...`);

    // 5. Initialize event bus
    this.eventBus = new EventBus();
    this.logger.setEventBus(this.eventBus);
    this.logger.info("EventBus initialized");
    await startDebugObserver(this.logger);

    // 6. Initialize task manager
    this.taskManager = new TaskManager(
      this.config,
      this.db,
      this.logger,
      this.eventBus,
      this.authCredentials,
      this.apiBaseUrl,
    );
    this.logger.info("TaskManager initialized");

    // 7. Initialize connector
    this.connector = new Connector(
      this.config,
      this.authCredentials,
      this.db,
      this.taskManager,
      this.logger,
      this.eventBus,
      this.requestRestart,
    );
    this.logger.info("Connector initialized");

    // Setup local config.toml watcher for Scenario A (bidirectional sync)
    const configPath = resolve(getProjectRoot(), "config.toml");
    this.configWatcher = watch(configPath, (event) => {
      if (event === "change" && !this.shuttingDown) {
        if (this.watchTimeout) clearTimeout(this.watchTimeout);
        this.watchTimeout = setTimeout(() => {
          this.configUpdate = this.configUpdate.then(async () => {
            if (this.shuttingDown) return;
            try {
              this.logger.info(
                "Local config.toml change detected. Reloading...",
              );
              const newConfig = configLoader.load();
              const result = await this.applyConfig(newConfig);
              if (this.shuttingDown) return;
              if (result === "applied") {
                this.connector.sendConfigSync(newConfig);
              }
            } catch (err) {
              this.logger.error(
                `Failed to reload config from file watch: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          });
        }, 500);
      }
    });

    // 8. Load and register modules before accepting remote dispatches
    await this.loadModules();
    this.checkStarting();

    // 9. Authenticate after modules exist, but before recovered tasks run.
    if (this.config.connector.enabled) {
      await this.connector.connect();
    }

    // 10. Start task processing. Dispatches received during authentication
    // remain PENDING until this point.
    this.checkStarting();
    await this.taskManager.start();
    this.checkStarting();
    this.startHeartbeat();

    this.logger.info(`${this.config.app.name} started successfully!`);
    this.logger.info(
      `Registered modules: ${this.taskManager.getStatus().registeredModules.join(", ") || "none"}`,
    );
  }

  private checkStarting(): void {
    if (this.shuttingDown) throw new Error("Startup cancelled by shutdown");
  }

  private async applyConfig(
    newConfig: AppConfig,
  ): Promise<"applied" | "unchanged"> {
    const previousConfig = this.config;
    const previousApiBaseUrl = this.apiBaseUrl;
    const previousAuthCredentials = this.authCredentials;
    const nextApiBaseUrl = newConfig.app.api_url;
    const nextAuthCredentials = { apiKey: newConfig.api.api_key };

    this.logger.reconfigure(
      newConfig.logger,
      nextAuthCredentials,
      nextApiBaseUrl,
      newConfig.app.name,
    );
    try {
      const result = await this.taskManager.updateConfig(newConfig);
      await this.connector.reconfigure(newConfig, nextAuthCredentials);
      this.config = newConfig;
      this.apiBaseUrl = nextApiBaseUrl;
      this.authCredentials = nextAuthCredentials;
      return result;
    } catch (error) {
      this.logger.reconfigure(
        previousConfig.logger,
        previousAuthCredentials,
        previousApiBaseUrl,
        previousConfig.app.name,
      );
      await this.taskManager.updateConfig(previousConfig);
      await this.connector.reconfigure(previousConfig, previousAuthCredentials);
      throw error;
    }
  }

  private async loadModules(): Promise<void> {
    const registeredNames = getRegisteredModuleNames();
    this.logger.info(
      `Available modules: ${registeredNames.join(", ") || "none"}`,
    );

    for (const moduleConfig of this.config.modules) {
      if (moduleConfig.enabled === false) {
        this.logger.info(
          `Module ${moduleConfig.name} (${moduleConfig.module}) is disabled, skipping load.`,
        );
        continue;
      }
      const factory = getModuleFactory(moduleConfig.module);

      if (!factory) {
        this.logger.error(`Module not found: ${moduleConfig.module}`);
        throw new Error(
          `Module '${moduleConfig.module}' is not registered. Available modules: ${registeredNames.join(", ")}`,
        );
      }

      // Create module instance
      const instance = factory(
        {
          db: this.db,
          logger: this.logger,
          eventBus: this.eventBus,
          taskManager: this.taskManager,
          apiBaseUrl: this.apiBaseUrl,
          authCredentials: this.authCredentials,
          attention: this.taskManager.getAttentionService(),
        },
        moduleConfig.name,
        moduleConfig,
      );

      // Setup schema and initialize
      try {
        await instance.setupSchema();
        this.checkStarting();
        await instance.init();
        this.checkStarting();
      } catch (error) {
        await instance.stop();
        throw error;
      }

      // Register with task manager
      this.taskManager.registerModule(
        moduleConfig.name,
        instance,
        moduleConfig.module,
      );
      this.logger.info(
        `Module loaded: ${moduleConfig.name} (${moduleConfig.module})`,
      );
    }
  }

  stop(reason: StopReason): Promise<void> {
    if (this.cleanupPromise) return this.cleanupPromise;
    this.shuttingDown = true;
    this.configWatcher?.close();
    if (this.watchTimeout) clearTimeout(this.watchTimeout);
    const connectorDrain = this.connector?.prepareShutdown();
    this.cleanupPromise = (async () => {
      const errors: unknown[] = [];
      const attempt = async (operation: () => unknown) => {
        try {
          await operation();
        } catch (error) {
          errors.push(error);
        }
      };
      if (typeof this.taskManager?.saveAllModuleSessions === "function") {
        await attempt(() => this.taskManager.saveAllModuleSessions());
      }
      await attempt(() => connectorDrain);
      await attempt(() => this.configUpdate);
      this.logger?.info(`Application ${reason}: draining active work...`);
      // Keep the socket available while active tasks drain.
      await attempt(() =>
        reason === "restart"
          ? this.taskManager?.prepareRestart()
          : this.taskManager?.stop(),
      );
      if (this.heartbeatInterval) {
        clearInterval(this.heartbeatInterval);
        this.heartbeatInterval = null;
      }
      await attempt(() => this.connector?.disconnect());
      await attempt(() => stopDebugObserver());
      this.logger?.info("Shutdown complete");
      await attempt(() => this.logger?.close());
      await attempt(() => this.db?.close());
      if (errors.length)
        throw new AggregateError(errors, "Application cleanup failed");
    })();
    return this.cleanupPromise;
  }

  private startHeartbeat(): void {
    writeHeartbeat();
    this.heartbeatInterval = setInterval(writeHeartbeat, 10_000);
  }
}

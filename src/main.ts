/**
 * Volve Capital Bot - Main Entry Point
 */

import { watch, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { AuthCredentials } from "./core/auth.js";
import { ConfigLoader } from "./core/ConfigLoader.js";
import { Connector } from "./core/Connector.js";
import { Database } from "./core/Database.js";
import { EventBus } from "./core/EventBus.js";
import { Logger } from "./core/Logger.js";
import { TaskManager } from "./core/TaskManager.js";
import { getModuleFactory, getRegisteredModuleNames } from "./modules/index.js";
import type { AppConfig } from "./types/config.type.js";
import { getProjectRoot } from "./utils/path.js";

class Application {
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

  async start(): Promise<void> {
    try {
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
      );
      this.logger.info("Connector initialized");

      // Setup local config.toml watcher for Scenario A (bidirectional sync)
      const configPath = resolve(getProjectRoot(), "config.toml");
      let watchTimeout: NodeJS.Timeout | null = null;
      watch(configPath, (event) => {
        if (event === "change") {
          if (watchTimeout) clearTimeout(watchTimeout);
          watchTimeout = setTimeout(async () => {
            try {
              this.logger.info(
                "Local config.toml change detected. Reloading...",
              );
              const newConfig = configLoader.load();
              const result = await this.applyConfig(newConfig);
              if (result === "applied") {
                this.connector.sendConfigSync(newConfig);
              }
            } catch (err) {
              this.logger.error(
                `Failed to reload config from file watch: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }, 500);
        }
      });

      // 8. Load and register modules before accepting remote dispatches
      await this.loadModules();

      // 9. Authenticate after modules exist, but before recovered tasks run.
      if (this.config.connector.enabled) {
        try {
          await this.connector.connect();
        } catch (error) {
          this.logger.error(
            `Failed to connect to server: ${error instanceof Error ? error.message : "Unknown error"}`,
          );
          process.exit(1);
        }
      }

      // 10. Start task processing. Dispatches received during authentication
      // remain PENDING until this point.
      await this.taskManager.start();
      this.startHeartbeat();

      this.logger.info(`${this.config.app.name} started successfully!`);
      this.logger.info(
        `Registered modules: ${this.taskManager.getStatus().registeredModules.join(", ") || "none"}`,
      );

      // Setup graceful shutdown
      this.setupShutdownHandlers();
    } catch (error) {
      console.error(
        "Failed to start application:",
        error instanceof Error ? error.message : "Unknown error",
      );
      process.exit(1);
    }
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
        },
        moduleConfig.name,
        moduleConfig,
      );

      // Setup schema and initialize
      await instance.setupSchema();
      await instance.init();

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

  private setupShutdownHandlers(): void {
    const shutdown = async (signal: string) => {
      if (this.shuttingDown) return;
      this.shuttingDown = true;
      this.logger.info(`Received ${signal}, shutting down...`);

      try {
        if (this.heartbeatInterval) {
          clearInterval(this.heartbeatInterval);
          this.heartbeatInterval = null;
        }
        // Keep the socket available while active tasks drain.
        await this.taskManager.stop();
        this.connector.disconnect();
        this.logger.info("Shutdown complete");
        await this.logger.close();
        this.db.close();

        process.exit(0);
      } catch (error) {
        console.error("Error during shutdown:", error);
        process.exit(1);
      }
    };

    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
  }

  private startHeartbeat(): void {
    const heartbeatPath = "/tmp/atlas-bot-heartbeat";
    const writeHeartbeat = () => {
      writeFileSync(heartbeatPath, String(Date.now()));
    };
    writeHeartbeat();
    this.heartbeatInterval = setInterval(writeHeartbeat, 10_000);
  }
}

// Start application
const app = new Application();
app.start();

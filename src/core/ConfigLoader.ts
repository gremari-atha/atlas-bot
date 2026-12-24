/**
 * ConfigLoader - Load and validate TOML configuration
 */

import {
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { load as parseToml } from "js-toml";
import type {
  ApiConfig,
  AppConfig,
  ModuleConfig,
} from "../types/config.type.js";
import type { LogLevel } from "../types/logger.type.js";
import { validateApiUrl } from "../utils/api-url.js";
import { getProjectRoot } from "../utils/path.js";

export class ConfigLoader {
  private config: AppConfig | null = null;
  private configPath: string;

  constructor(configPath?: string) {
    this.configPath = configPath || resolve(getProjectRoot(), "config.toml");
  }

  /**
   * Load and parse config file
   */
  load(): AppConfig {
    if (!existsSync(this.configPath)) {
      throw new Error(`Config file not found: ${this.configPath}`);
    }

    const content = readFileSync(this.configPath, "utf-8");

    let parsed: unknown;
    try {
      parsed = parseToml(content);
    } catch (error) {
      throw new Error(
        `Failed to parse config file: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
    }

    this.config = this.validate(parsed);
    return this.config;
  }

  /**
   * Get loaded config
   */
  getConfig(): AppConfig {
    if (!this.config) {
      throw new Error("Config not loaded. Call load() first.");
    }
    return this.config;
  }

  /**
   * Validate parsed config
   */
  validate(parsed: unknown): AppConfig {
    if (!parsed || typeof parsed !== "object") {
      throw new Error("Config must be an object");
    }

    const config = parsed as Record<string, unknown>;

    // Validate [app] section
    const app = this.validateAppSection(config.app);

    // Validate [api] section
    const api = this.validateApiSection(config.api);

    // Validate [connector] section
    const connector = this.validateConnectorSection(config.connector);

    // Validate [logger] section
    const logger = this.validateLoggerSection(config.logger);

    // Validate [[modules]] section
    const modules = this.validateModulesSection(config.modules);

    return { app, api, connector, logger, modules };
  }

  private validateAppSection(app: unknown): AppConfig["app"] {
    if (!app || typeof app !== "object") {
      throw new Error("[app] section is required");
    }

    const section = app as Record<string, unknown>;

    if (typeof section.name !== "string") {
      throw new Error("[app.name] must be a string");
    }

    if (
      typeof section.max_concurrent_tasks !== "number" ||
      !Number.isInteger(section.max_concurrent_tasks) ||
      section.max_concurrent_tasks < 1 ||
      section.max_concurrent_tasks > 20
    ) {
      throw new Error(
        "[app.max_concurrent_tasks] must be an integer between 1 and 20",
      );
    }

    if (
      typeof section.task_timeout_ms !== "number" ||
      section.task_timeout_ms < 1000 ||
      section.task_timeout_ms > 600_000
    ) {
      throw new Error(
        "[app.task_timeout_ms] must be a number between 1000 and 600000",
      );
    }

    const headless = (section.headless as boolean | undefined) ?? true;
    if (typeof headless !== "boolean") {
      throw new Error("[app.headless] must be a boolean");
    }

    const circuitBreakerThreshold =
      section.circuit_breaker_threshold !== undefined
        ? (section.circuit_breaker_threshold as number)
        : undefined;

    const circuitBreakerResetMs =
      section.circuit_breaker_reset_ms !== undefined
        ? (section.circuit_breaker_reset_ms as number)
        : undefined;

    if (
      circuitBreakerThreshold !== undefined &&
      typeof circuitBreakerThreshold !== "number"
    ) {
      throw new Error("[app.circuit_breaker_threshold] must be a number");
    }

    if (
      circuitBreakerResetMs !== undefined &&
      typeof circuitBreakerResetMs !== "number"
    ) {
      throw new Error("[app.circuit_breaker_reset_ms] must be a number");
    }

    const apiUrl = validateApiUrl((section.api_url as string) ?? "");
    const browserRecycleInterval = section.browser_recycle_interval_minutes as
      | number
      | undefined;
    if (
      browserRecycleInterval !== undefined &&
      (!Number.isFinite(browserRecycleInterval) || browserRecycleInterval < 1)
    ) {
      throw new Error(
        "[app.browser_recycle_interval_minutes] must be a number >= 1",
      );
    }

    const vacuumEnabled =
      (section.vacuum_enabled as boolean | undefined) ?? true;
    if (typeof vacuumEnabled !== "boolean") {
      throw new Error("[app.vacuum_enabled] must be a boolean");
    }
    const vacuumTime = (section.vacuum_time as string | undefined) ?? "03:00";
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(vacuumTime)) {
      throw new Error("[app.vacuum_time] must use HH:mm format");
    }
    const vacuumTimezone =
      (section.vacuum_timezone as string | undefined) ?? "Asia/Jakarta";
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: vacuumTimezone }).format();
    } catch {
      throw new Error("[app.vacuum_timezone] must be a valid IANA timezone");
    }

    return {
      name: section.name,
      max_concurrent_tasks: section.max_concurrent_tasks,
      task_timeout_ms: section.task_timeout_ms,
      headless,
      api_url: apiUrl,
      browser_recycle_interval_minutes: browserRecycleInterval,
      vacuum_enabled: vacuumEnabled,
      vacuum_time: vacuumTime,
      vacuum_timezone: vacuumTimezone,
      circuit_breaker_threshold: circuitBreakerThreshold,
      circuit_breaker_reset_ms: circuitBreakerResetMs,
    };
  }

  private validateApiSection(api: unknown): ApiConfig {
    if (!api || typeof api !== "object") {
      throw new Error("[api] section is required");
    }

    const section = api as Record<string, unknown>;

    if (typeof section.api_key !== "string" || !section.api_key) {
      throw new Error("[api.api_key] is required");
    }

    return {
      api_key: section.api_key,
    };
  }

  private validateConnectorSection(connector: unknown): AppConfig["connector"] {
    // Default values if not provided
    if (!connector) {
      return {
        enabled: false,
      };
    }

    if (typeof connector !== "object") {
      throw new Error("[connector] must be an object");
    }

    const section = connector as Record<string, unknown>;

    return {
      enabled: section.enabled === true,
    };
  }

  private validateLoggerSection(logger: unknown): AppConfig["logger"] {
    // Default values if not provided
    if (!logger) {
      return {
        level: "info",
      };
    }

    if (typeof logger !== "object") {
      throw new Error("[logger] must be an object");
    }

    const section = logger as Record<string, unknown>;
    const validLevels: LogLevel[] = ["debug", "info", "warn", "error"];

    const level = (section.level as LogLevel) || "info";
    if (!validLevels.includes(level)) {
      throw new Error(
        `[logger.level] must be one of: ${validLevels.join(", ")}`,
      );
    }

    return {
      level,
    };
  }

  private validateModulesSection(modules: unknown): ModuleConfig[] {
    // Empty modules is allowed (no modules configured)
    if (!modules) {
      return [];
    }

    if (!Array.isArray(modules)) {
      throw new Error("[[modules]] must be an array");
    }

    const instanceNames = new Set<string>();

    return modules.map((mod, index) => {
      if (!mod || typeof mod !== "object") {
        throw new Error(`[[modules]][${index}] must be an object`);
      }

      const m = mod as Record<string, unknown>;

      if (typeof m.module !== "string" || !m.module) {
        throw new Error(`[[modules]][${index}].module is required`);
      }

      if (typeof m.name !== "string" || !m.name) {
        throw new Error(`[[modules]][${index}].name is required`);
      }

      // Check for duplicate instance names
      if (instanceNames.has(m.name)) {
        throw new Error(`Duplicate module instance name: ${m.name}`);
      }
      instanceNames.add(m.name);

      if (m.loop_interval !== undefined || m.recycle_interval !== undefined) {
        throw new Error(
          `[[modules]][${index}] uses legacy loop interval fields; use loop_intervals instead`,
        );
      }
      const loopIntervals = m.loop_intervals;
      if (
        loopIntervals !== undefined &&
        (!loopIntervals ||
          typeof loopIntervals !== "object" ||
          Array.isArray(loopIntervals))
      ) {
        throw new Error(`[[modules]][${index}].loop_intervals must be a map`);
      }
      if (loopIntervals) {
        for (const [loopName, interval] of Object.entries(
          loopIntervals as Record<string, unknown>,
        )) {
          if (
            !loopName ||
            typeof interval !== "number" ||
            !Number.isInteger(interval) ||
            interval < 100 ||
            interval > 86_400_000
          ) {
            throw new Error(
              `[[modules]][${index}].loop_intervals.${loopName} must be an integer between 100 and 86400000`,
            );
          }
        }
      }

      if (m.module === "shopee-subaccount") {
        if (m.fetch_mode !== undefined && typeof m.fetch_mode !== "boolean") {
          throw new Error(`[[modules]][${index}].fetch_mode must be a boolean`);
        }
        if (m.fetch_reload_shop_time !== undefined) {
          const reloadTime = m.fetch_reload_shop_time;
          if (
            typeof reloadTime !== "number" ||
            !Number.isFinite(reloadTime) ||
            reloadTime <= 0
          ) {
            throw new Error(
              `[[modules]][${index}].fetch_reload_shop_time must be a finite number greater than 0 (seconds)`,
            );
          }
        }
      }

      return {
        ...m,
        module: m.module,
        name: m.name,
      } as ModuleConfig;
    });
  }

  /**
   * Save configuration to TOML file
   */
  save(config: AppConfig): void {
    const validated = this.validate(config);
    this.writeConfigContent(this.stringifyToml(validated));
    this.config = validated;
  }

  private writeConfigContent(tomlContent: string): void {
    const temporaryPath = `${this.configPath}.tmp`;
    try {
      writeFileSync(temporaryPath, tomlContent, {
        encoding: "utf-8",
        mode: 0o600,
      });
      try {
        renameSync(temporaryPath, this.configPath);
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !("code" in error) ||
          error.code !== "EBUSY"
        ) {
          throw error;
        }
        writeFileSync(this.configPath, tomlContent, {
          encoding: "utf-8",
          mode: 0o600,
        });
        rmSync(temporaryPath, { force: true });
      }
    } catch (error) {
      rmSync(temporaryPath, { force: true });
      throw error;
    }
  }

  /**
   * Simple and robust TOML stringifier for AppConfig
   */
  private stringifyToml(config: AppConfig): string {
    let toml = "";

    // 1. Write [app] section
    if (config.app) {
      toml += "[app]\n";
      for (const [key, value] of Object.entries(config.app)) {
        if (value !== undefined) {
          toml += `${key} = ${JSON.stringify(value)}\n`;
        }
      }
      toml += "\n";
    }

    // 2. Write [api] section
    if (config.api) {
      toml += "[api]\n";
      for (const [key, value] of Object.entries(config.api)) {
        if (value !== undefined) {
          toml += `${key} = ${JSON.stringify(value)}\n`;
        }
      }
      toml += "\n";
    }

    // 3. Write [connector] section
    if (config.connector) {
      toml += "[connector]\n";
      for (const [key, value] of Object.entries(config.connector)) {
        if (value !== undefined) {
          toml += `${key} = ${JSON.stringify(value)}\n`;
        }
      }
      toml += "\n";
    }

    // 4. Write [logger] section
    if (config.logger) {
      toml += "[logger]\n";
      for (const [key, value] of Object.entries(config.logger)) {
        if (value !== undefined) {
          toml += `${key} = ${JSON.stringify(value)}\n`;
        }
      }
      toml += "\n";
    }

    // 5. Write [[modules]] array
    if (Array.isArray(config.modules)) {
      for (const mod of config.modules) {
        toml += "[[modules]]\n";
        for (const [key, value] of Object.entries(mod)) {
          if (value !== undefined) {
            toml += `${key} = ${formatTomlValue(value)}\n`;
          }
        }
        toml += "\n";
      }
    }

    return toml;
  }
}

function formatTomlValue(value: unknown): string {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return `{ ${Object.entries(value as Record<string, unknown>)
      .map(([key, item]) => `${JSON.stringify(key)} = ${JSON.stringify(item)}`)
      .join(", ")} }`;
  }
  return JSON.stringify(value);
}

/**
 * Logger - Multi-transport logging system
 */

import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import {
  createLogger,
  format,
  transports,
  type Logger as WinstonLogger,
} from "winston";
import DailyRotateFile from "winston-daily-rotate-file";
import * as colors from "yoctocolors";
import type { LoggerConfig } from "../types/config.type.js";
import type {
  LogContext,
  LogLevel,
  LogToDbOptions,
} from "../types/logger.type.js";
import { getProjectRoot } from "../utils/path.js";
import { type AuthCredentials, authHeaders } from "./auth.js";
import type { EventBus } from "./EventBus.js";

const { combine, timestamp, printf, errors } = format;

export class Logger {
  private winston: WinstonLogger;
  private instanceId: string | null;
  private authCredentials: AuthCredentials;
  private baseApiUrl: string;
  private botName: string;
  private eventBus: EventBus | null = null;

  constructor(
    config: LoggerConfig,
    authCredentials: AuthCredentials,
    baseApiUrl: string,
    botName: string,
    instanceId?: string,
  ) {
    this.instanceId = instanceId || null;
    this.authCredentials = authCredentials;
    this.baseApiUrl = baseApiUrl;
    this.botName = botName;

    // Ensure log directory exists
    const logDir = resolve(getProjectRoot(), "storage", "logs");
    if (!existsSync(logDir)) {
      mkdirSync(logDir, { recursive: true });
    }

    // Custom format for console with colors
    const consoleFormat = printf(
      ({ level, message, timestamp, instanceId: ctxInstanceId }) => {
        const time = colors.dim(timestamp as string);
        const id = ctxInstanceId ? colors.cyan(`[${ctxInstanceId}]`) : "";

        let levelStr: string;
        switch (level) {
          case "error":
            levelStr = colors.red(colors.bold("ERROR"));
            break;
          case "warn":
            levelStr = colors.yellow(colors.bold("WARN"));
            break;
          case "info":
            levelStr = colors.green("INFO");
            break;
          case "debug":
            levelStr = colors.magenta("DEBUG");
            break;
          default:
            levelStr = level.toUpperCase();
        }

        return `${time} ${levelStr} ${id} ${message}`;
      },
    );

    // File format (JSON)
    const fileFormat = combine(
      timestamp({ format: "YYYY-MM-DD HH:mm:ss" }),
      errors({ stack: true }),
      format.json(),
    );

    this.winston = createLogger({
      level: config.level,
      transports: [
        // Console transport with colors
        new transports.Console({
          format: combine(timestamp({ format: "HH:mm:ss" }), consoleFormat),
        }),
        // Daily rotating file transport
        new DailyRotateFile({
          filename: resolve(logDir, "app-%DATE%.log"),
          datePattern: "YYYY-MM-DD",
          maxSize: "20m",
          maxFiles: "14d",
          format: fileFormat,
        }),
      ],
    });
  }

  /**
   * Create child logger for module instance
   */
  child(instanceId: string): Logger {
    const childLogger = new Logger(
      { level: this.winston.level as LogLevel },
      this.authCredentials,
      this.baseApiUrl,
      this.botName,
      instanceId,
    );
    if (this.eventBus) {
      childLogger.setEventBus(this.eventBus);
    }
    return childLogger;
  }

  /**
   * Inject EventBus instance
   */
  setEventBus(eventBus: EventBus): void {
    this.eventBus = eventBus;
  }

  reconfigure(
    config: LoggerConfig,
    authCredentials: AuthCredentials,
    baseApiUrl: string,
    botName: string,
  ): void {
    this.winston.level = config.level;
    this.authCredentials = authCredentials;
    this.baseApiUrl = baseApiUrl;
    this.botName = botName;
  }

  debug(
    message: string,
    context?: LogContext,
    logToDbOptions?: LogToDbOptions,
  ): void {
    this.log("debug", message, context, logToDbOptions);
  }

  info(
    message: string,
    context?: LogContext,
    logToDbOptions?: LogToDbOptions,
  ): void {
    this.log("info", message, context, logToDbOptions);
  }

  warn(
    message: string,
    context?: LogContext,
    logToDbOptions?: LogToDbOptions,
  ): void {
    this.log("warn", message, context, logToDbOptions);
  }

  error(
    message: string,
    context?: LogContext,
    logToDbOptions?: LogToDbOptions,
  ): void {
    this.log("error", message, context, logToDbOptions);
  }

  log(
    level: LogLevel,
    message: string,
    context?: LogContext,
    _logToDbOptions?: LogToDbOptions,
  ): void {
    const instanceId = context?.instanceId || this.instanceId;

    this.winston.log({
      level,
      message,
      instanceId,
      ...context,
    });

    if (level !== "debug") {
      const formattedMessage = instanceId
        ? `[${instanceId}] ${message}`
        : message;

      // 1. Stream via EventBus for real-time WS
      if (this.eventBus) {
        this.eventBus.emit("log:new", {
          level,
          message: formattedMessage,
          timestamp: new Date().toISOString(),
        });
      }

      // 2. Send to TimescaleDB via HTTP REST API (fire-and-forget)
      this.sendLogToServer(level, formattedMessage);
    }
  }

  private sendLogToServer(level: string, message: string) {
    const headers = authHeaders(this.authCredentials);
    const url = new URL("bot/log", this.baseApiUrl).href;

    fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        botName: this.botName,
        level,
        message,
        created_at: new Date().toISOString(),
      }),
    }).catch(() => {
      // Fire-and-forget: silently ignore log delivery failures
    });
  }

  /**
   * Close logger (no-op, kept for backward compatibility)
   */
  async close(): Promise<void> {
    // No longer needs to sync to API
  }
}

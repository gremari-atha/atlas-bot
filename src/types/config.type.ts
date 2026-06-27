import type { LogLevel } from "./logger.type.js";

/**
 * API Authentication config - untuk autentikasi ke server Volve Capital
 */
export interface ApiConfig {
  app_id: string;
  app_secret: string;
}

export interface AppConfig {
  app: {
    name: string;
    max_concurrent_tasks: number;
    task_timeout_ms: number;
    headless?: boolean;
    default_loop_interval?: number; // default interval untuk loop modules (ms)
    api_http_url: string; // HTTP API base URL (for example https://api.volve-capital.com)
    api_websocket_url: string; // WebSocket API base URL (for example wss://api.volve-capital.com)
    browser_recycle_interval_minutes?: number; // interval untuk global browser recycle (menit), default 60
    circuit_breaker_threshold?: number; // threshold kegagalan sirkuit, default 5
    circuit_breaker_reset_ms?: number; // waktu reset sirkuit (ms), default 30 menit
  };
  api: ApiConfig;
  connector: {
    enabled: boolean;
  };
  logger: {
    level: LogLevel;
  };
  modules: ModuleConfig[];
}

export interface ModuleConfig {
  module: string; // nama module yang tersedia di app
  name: string; // instance id (unique)
  loop_interval?: number; // interval untuk loop iteration (ms), default dari app config
  [key: string]: unknown; // module-specific config
}

export interface ConnectorConfig {
  enabled: boolean;
}

export interface LoggerConfig {
  level: LogLevel;
}

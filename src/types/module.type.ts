import type { AuthCredentials } from "../core/auth.js";
import type { ModuleConfig } from "./config.type.js";

export interface ModuleLoopDefinition {
  name: string;
  defaultIntervalMs: number;
  enabled?: boolean;
  execute: (signal: AbortSignal) => Promise<void>;
}

export interface ModuleDependencies {
  db: import("../core/Database.ts").Database;
  logger: import("../core/Logger.ts").Logger;
  eventBus: import("../core/EventBus.ts").EventBus;
  taskManager: import("../core/TaskManager.ts").TaskManager;
  apiBaseUrl: string;
  authCredentials: AuthCredentials;
  attention?: import("../core/AttentionService.ts").AttentionService;
}

export type ModuleFactory = (
  deps: ModuleDependencies,
  instanceId: string,
  config: ModuleConfig,
) => import("../core/BaseModule.ts").BaseModule;

export interface FieldSchema {
  key: string;
  label: string;
  type:
    | "text"
    | "password"
    | "textarea"
    | "boolean"
    | "number"
    | "array"
    | "select";
  required?: boolean;
  secret?: boolean;
  options?: { value: string; label: string }[];
  defaultValue?: unknown;
}

export interface ModuleSchema {
  module: string;
  fields: FieldSchema[];
  loops?: Array<{
    name: string;
    label: string;
    defaultIntervalMs: number;
  }>;
}

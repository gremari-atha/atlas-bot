import type { AppConfig, ModuleConfig } from "../types/config.type.js";
import type { ModuleSchema } from "../types/module.type.js";

export interface ConfiguredSecrets {
  module: string;
  name: string;
  fields: string[];
}

export interface ConfigTransportMetadata {
  modules: ModuleSchema[];
  configuredSecrets: ConfiguredSecrets[];
}

function secretFields(
  moduleName: string,
  schemas: ModuleSchema[],
): ModuleSchema["fields"] {
  return (
    schemas
      .find(({ module }) => module === moduleName)
      ?.fields.filter(({ secret, type }) => secret || type === "password") ?? []
  );
}

function isConfigured(value: unknown): boolean {
  return typeof value === "string" ? value.length > 0 : value != null;
}

export function sanitizeConfig(
  config: AppConfig,
  schemas: ModuleSchema[],
): { config: AppConfig; metadata: ConfigTransportMetadata } {
  const sanitized = structuredClone(config);
  sanitized.api.api_key = "";
  const configuredSecrets: ConfiguredSecrets[] = [];

  for (const moduleConfig of sanitized.modules) {
    const original = config.modules.find(
      ({ module, name }) =>
        module === moduleConfig.module && name === moduleConfig.name,
    );
    const fields = secretFields(moduleConfig.module, schemas);
    const configured = fields
      .filter(({ key }) => isConfigured(original?.[key]))
      .map(({ key }) => key);
    for (const { key } of fields) {
      delete moduleConfig[key];
    }
    if (configured.length) {
      configuredSecrets.push({
        module: moduleConfig.module,
        name: moduleConfig.name,
        fields: configured,
      });
    }
  }

  return {
    config: sanitized,
    metadata: { modules: schemas, configuredSecrets },
  };
}

export function mergeTransportConfig(
  incoming: AppConfig,
  current: AppConfig,
  schemas: ModuleSchema[],
): AppConfig {
  if (!incoming || typeof incoming !== "object") {
    throw new Error("Remote config must be an object");
  }

  const modules = incoming.modules.map((moduleConfig) => {
    const merged: ModuleConfig = { ...moduleConfig };
    const existing = current.modules.find(
      ({ module, name }) =>
        module === moduleConfig.module && name === moduleConfig.name,
    );

    for (const field of secretFields(moduleConfig.module, schemas)) {
      const supplied = Object.hasOwn(moduleConfig, field.key);
      const suppliedValue = moduleConfig[field.key];
      if (supplied && !isConfigured(suppliedValue)) {
        throw new Error(
          `Secret ${moduleConfig.name}.${field.key} cannot be empty`,
        );
      }
      if (!supplied && isConfigured(existing?.[field.key])) {
        merged[field.key] = existing?.[field.key];
      }
      if (field.required && !isConfigured(merged[field.key])) {
        throw new Error(
          `Required secret ${moduleConfig.name}.${field.key} is not configured`,
        );
      }
    }
    return merged;
  });

  return {
    ...current,
    api: current.api,
    modules,
  };
}

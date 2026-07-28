import assert from "node:assert/strict";
import test from "node:test";
import {
  mergeTransportConfig,
  sanitizeConfig,
} from "../src/core/config-transport.js";
import type { AppConfig } from "../src/types/config.type.js";
import type { ModuleSchema } from "../src/types/module.type.js";

const schemas: ModuleSchema[] = [
  {
    module: "example",
    fields: [
      {
        key: "password",
        label: "Password",
        type: "password",
        required: true,
        secret: true,
      },
    ],
  },
];

function config(password = "local-secret"): AppConfig {
  return {
    app: {
      name: "bot-a",
      api_url: "https://example.test",
      max_concurrent_tasks: 1,
      task_timeout_ms: 1000,
    },
    api: { api_key: "api-secret" },
    connector: { enabled: true },
    logger: { level: "info" },
    modules: [{ module: "example", name: "example-a", password }],
  };
}

test("sanitizes credentials and reports configured secret metadata", () => {
  const result = sanitizeConfig(config(), schemas);

  assert.equal(result.config.api.api_key, "");
  assert.equal(Object.hasOwn(result.config.modules[0], "password"), false);
  assert.deepEqual(result.metadata.configuredSecrets, [
    { module: "example", name: "example-a", fields: ["password"] },
  ]);
});

test("merges omitted secrets only for the same module identity", () => {
  const incoming = config("");
  delete incoming.modules[0].password;

  const merged = mergeTransportConfig(incoming, config(), schemas);
  assert.equal(merged.modules[0].password, "local-secret");
  assert.equal(merged.api.api_key, "api-secret");
  assert.deepEqual(merged.app, config().app);
  assert.deepEqual(merged.connector, config().connector);
  assert.deepEqual(merged.logger, config().logger);
});

test("rejects explicit empty and missing required secrets", () => {
  assert.throws(
    () => mergeTransportConfig(config(""), config(), schemas),
    /cannot be empty/,
  );

  const incoming = config();
  incoming.modules = [{ module: "example", name: "new-instance" }];
  assert.throws(
    () => mergeTransportConfig(incoming, config(), schemas),
    /is not configured/,
  );
});

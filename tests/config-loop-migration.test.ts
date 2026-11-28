import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConfigLoader } from "../src/core/ConfigLoader.js";

test("legacy Shopee loop_interval is rejected", () => {
  const directory = mkdtempSync(join(tmpdir(), "atlas-bot-config-migration-"));
  const configPath = join(directory, "config.toml");
  writeFileSync(
    configPath,
    `[app]
name = "test"
api_url = "https://example.test"
max_concurrent_tasks = 1
task_timeout_ms = 1000

[api]
api_key = "secret"

[connector]
enabled = false

[logger]
level = "error"

[[modules]]
module = "shopee-order"
name = "shop-a"
loop_interval = 300
loginKey = "user"
password = "password"
`,
  );

  try {
    assert.throws(
      () => new ConfigLoader(configPath).load(),
      /uses legacy loop interval fields; use loop_intervals instead/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("legacy recycle_interval is rejected", () => {
  const directory = mkdtempSync(join(tmpdir(), "atlas-bot-config-migration-"));
  const configPath = join(directory, "config.toml");
  writeFileSync(
    configPath,
    `[app]
name = "test"
api_url = "https://example.test"
max_concurrent_tasks = 1
task_timeout_ms = 1000
[api]
api_key = "secret"
[connector]
enabled = false
[logger]
level = "error"
[[modules]]
module = "shopee-order"
name = "shop-a"
recycle_interval = 30
loginKey = "user"
password = "password"
`,
  );
  try {
    assert.throws(
      () => new ConfigLoader(configPath).load(),
      /uses legacy loop interval fields; use loop_intervals instead/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("headless configuration is rejected because browsers are always headless", () => {
  const directory = mkdtempSync(join(tmpdir(), "atlas-bot-config-migration-"));
  const configPath = join(directory, "config.toml");
  writeFileSync(
    configPath,
    `[app]
name = "test"
api_url = "https://example.test"
max_concurrent_tasks = 1
task_timeout_ms = 1000
headless = false
[api]
api_key = "secret"
[connector]
enabled = false
[logger]
level = "error"
`,
  );
  try {
    assert.throws(
      () => new ConfigLoader(configPath).load(),
      /headless.*no longer supported.*always runs with a headless browser/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

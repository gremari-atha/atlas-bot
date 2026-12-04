import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

test("project root distinguishes a bundled worker under an ancestor named src from source utils", () => {
  const directory = mkdtempSync(join(tmpdir(), "atlas project root "));
  const source = readFileSync(
    new URL("../src/utils/path.ts", import.meta.url),
    "utf8",
  );
  const working = join(directory, "working directory");
  mkdirSync(working);
  try {
    for (const [relative, expected] of [
      ["src/utils", directory],
      ["src/deployment/bundle/worker", working],
    ]) {
      const target = join(directory, relative);
      mkdirSync(target, { recursive: true });
      const path = join(target, "path.mjs");
      writeFileSync(
        path,
        source.replace("getProjectRoot(): string", "getProjectRoot()"),
      );
      const result = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { getProjectRoot } from ${JSON.stringify(pathToFileURL(path).href)}; console.log(getProjectRoot());`,
        ],
        { cwd: working, encoding: "utf8" },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), expected);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const dockerfile = readFileSync(
  new URL("../Dockerfile", import.meta.url),
  "utf8",
);
const healthcheck = dockerfile.match(/CMD node -e "([^"\n]+)"/u)?.[1];
assert.ok(
  healthcheck,
  "Dockerfile must contain the Node heartbeat healthcheck",
);

function withTempDirectory(
  run: (directory: string, env: NodeJS.ProcessEnv) => void,
) {
  const directory = mkdtempSync(join(tmpdir(), "atlas heartbeat test "));
  try {
    // Node uses TMPDIR/TMP/TEMP on Unix and TEMP/TMP on Windows. Test a
    // non-default directory with spaces rather than assuming /tmp exists.
    run(directory, {
      ...process.env,
      TMPDIR: directory,
      TMP: directory,
      TEMP: directory,
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("startup heartbeat writes to the OS temporary directory and updates it", () => {
  withTempDirectory((directory, env) => {
    const moduleUrl = new URL("../src/utils/heartbeat.ts", import.meta.url)
      .href;
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `import { writeHeartbeat } from ${JSON.stringify(moduleUrl)};
         import { readFileSync, writeFileSync } from 'node:fs';
         import { tmpdir } from 'node:os';
         import { join } from 'node:path';
         import assert from 'node:assert/strict';
         const path = join(tmpdir(), 'atlas-bot-heartbeat');
         const before = Date.now();
         writeHeartbeat();
         assert.ok(Number(readFileSync(path, 'utf8')) >= before);
         writeFileSync(path, '0');
         writeHeartbeat();
         assert.ok(Number(readFileSync(path, 'utf8')) >= before);`,
      ],
      { env, encoding: "utf8", timeout: 5000 },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.ok(
      Number(readFileSync(join(directory, "atlas-bot-heartbeat"), "utf8")) > 0,
    );
    const check = spawnSync(process.execPath, ["-e", healthcheck], {
      env,
      timeout: 5000,
    });
    assert.equal(
      check.status,
      0,
      "Docker must read the same heartbeat as the app",
    );
  });
});

for (const [name, content, expected] of [
  ["fresh", () => String(Date.now()), 0],
  ["stale", () => String(Date.now() - 120_000), 1],
  ["invalid", () => "not-a-timestamp", 1],
  ["missing", () => undefined, 1],
] as const) {
  test(`Docker healthcheck handles a ${name} heartbeat in the OS temp directory`, () => {
    withTempDirectory((directory, env) => {
      const value = content();
      if (value !== undefined) {
        writeFileSync(join(directory, "atlas-bot-heartbeat"), value);
      }
      const result = spawnSync(process.execPath, ["-e", healthcheck], {
        env,
        timeout: 5000,
      });
      assert.equal(result.status, expected);
    });
  });
}

import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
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

function harness(overrides: NodeJS.ProcessEnv = {}, watchSource = false) {
  const directory = mkdtempSync(join(tmpdir(), "atlas lifecycle "));
  const trace = join(directory, "trace.jsonl");
  writeFileSync(trace, "");
  if (watchSource) mkdirSync(join(directory, "source"));
  const child = fork(
    new URL("./fixtures/lifecycle-launcher.ts", import.meta.url),
    [],
    {
      execArgv: ["--import", "tsx"],
      env: {
        ...process.env,
        ATLAS_TEST_TRACE: trace,
        ...overrides,
        ...(watchSource ? { ATLAS_TEST_WATCH: join(directory, "source") } : {}),
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  let output = "";
  child.stdout?.on("data", (data) => {
    output += data;
  });
  child.stderr?.on("data", (data) => {
    output += data;
  });
  const ready: unknown[] = [];
  const waiters: Array<{
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }> = [];
  child.on("message", (message) => {
    if ((message as { type?: string }).type === "atlas:ready") {
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(message);
      else ready.push(message);
    }
  });
  const closed = once(child, "exit");
  let ended = false;
  child.once("exit", () => {
    ended = true;
    for (const waiter of waiters.splice(0))
      waiter.reject(new Error(`launcher exited before ready: ${output}`));
  });
  return {
    child,
    directory,
    closed,
    nextReady: () =>
      ready.length
        ? Promise.resolve(ready.shift())
        : ended
          ? Promise.reject(new Error(output))
          : new Promise((resolve, reject) => waiters.push({ resolve, reject })),
    control(action: string) {
      child.send({ type: "atlas:control", action });
    },
    records: () =>
      readFileSync(trace, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { event: string; pid: number }),
    output: () => output,
    async cleanup() {
      if (child.connected)
        child.send({ type: "atlas:control", action: "stop" });
      if (child.exitCode === null && child.signalCode === null) await closed;
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test("launcher replaces a restarted worker only after cleanup and deduplicates requests", {
  timeout: 15000,
}, async () => {
  const h = harness({ ATLAS_TEST_STOP_DELAY: "100" });
  try {
    await h.nextReady();
    h.control("restart");
    h.control("restart");
    await h.nextReady();
    h.control("restart");
    await h.nextReady();
    h.control("stop");
    assert.equal((await h.closed)[0], 0, h.output());
    const records = h.records();
    assert.equal(
      new Set(records.filter((r) => r.event === "start").map((r) => r.pid))
        .size,
      3,
    );
    assert.deepEqual(
      records.map((r) => r.event),
      [
        "start",
        "cleanup:restart",
        "closed",
        "start",
        "cleanup:restart",
        "closed",
        "start",
        "cleanup:stop",
        "closed",
      ],
    );
  } finally {
    await h.cleanup();
  }
});

test("stop wins over an in-flight restart and never respawns", {
  timeout: 10000,
}, async () => {
  const h = harness({ ATLAS_TEST_STOP_DELAY: "100" });
  try {
    await h.nextReady();
    h.control("restart");
    h.control("stop");
    assert.equal((await h.closed)[0], 0, h.output());
    assert.equal(h.records().filter((r) => r.event === "start").length, 1);
    assert.equal(
      h.records().filter((r) => r.event.startsWith("cleanup:")).length,
      1,
    );
  } finally {
    await h.cleanup();
  }
});

for (const phase of ["START", "STOP"]) {
  test(`${phase.toLowerCase()} failure exits nonzero without a restart loop`, {
    timeout: 10000,
  }, async () => {
    const h = harness({ [`ATLAS_TEST_${phase}_FAIL`]: "1" });
    try {
      if (phase === "STOP") {
        await h.nextReady();
        h.control("restart");
      }
      assert.equal((await h.closed)[0], 1, h.output());
      assert.equal(h.records().filter((r) => r.event === "start").length, 1);
      assert.match(h.output(), /fixture .* failure/);
    } finally {
      await h.cleanup();
    }
  });
}

test("parent IPC disconnect gracefully stops its worker", {
  timeout: 10000,
}, async () => {
  const h = harness();
  try {
    await h.nextReady();
    h.child.disconnect();
    assert.equal((await h.closed)[0], 0, h.output());
    assert.deepEqual(
      h.records().map((r) => r.event),
      ["start", "cleanup:stop", "closed"],
    );
  } finally {
    await h.cleanup();
  }
});

test("worker-requested restart uses the handshake and launches one replacement", {
  timeout: 10000,
}, async () => {
  const h = harness({ ATLAS_TEST_SELF_RESTART: "1" });
  try {
    await h.nextReady();
    await h.nextReady();
    h.control("stop");
    assert.equal((await h.closed)[0], 0, h.output());
    assert.equal(h.records().filter((r) => r.event === "start").length, 2);
    assert.equal(
      h.records().filter((r) => r.event === "cleanup:restart").length,
      1,
    );
  } finally {
    await h.cleanup();
  }
});

test("a crashed worker exits the launcher without automatic retry", {
  timeout: 10000,
}, async () => {
  const h = harness({ ATLAS_TEST_CRASH: "1" });
  try {
    assert.equal((await h.closed)[0], 2, h.output());
    assert.equal(h.records().filter((r) => r.event === "start").length, 1);
  } finally {
    await h.cleanup();
  }
});

test("dev file change waits for graceful cleanup, including drains longer than five seconds", {
  timeout: 15000,
}, async () => {
  const h = harness({ ATLAS_TEST_STOP_DELAY: "5100" }, true);
  try {
    await h.nextReady();
    writeFileSync(
      join(h.directory, "source", "reload.ts"),
      "// local fixture\n",
    );
    await h.nextReady();
    h.child.send("shutdown");
    assert.equal((await h.closed)[0], 0, h.output());
    assert.deepEqual(
      h.records().map((r) => r.event),
      ["start", "cleanup:restart", "closed", "start", "cleanup:stop", "closed"],
    );
  } finally {
    await h.cleanup();
  }
});

if (process.platform !== "win32") {
  test("launcher SIGTERM uses IPC to drain its worker instead of killing it", {
    timeout: 10000,
  }, async () => {
    const h = harness({ ATLAS_TEST_STOP_DELAY: "100" });
    try {
      await h.nextReady();
      h.child.kill("SIGTERM");
      assert.equal((await h.closed)[0], 0, h.output());
      assert.deepEqual(
        h.records().map((r) => r.event),
        ["start", "cleanup:stop", "closed"],
      );
    } finally {
      await h.cleanup();
    }
  });
}

test("worker drains when its launcher IPC connection disappears", {
  timeout: 10000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "atlas orphan fixture "));
  const trace = join(directory, "trace.jsonl");
  const child = fork(
    new URL("./fixtures/lifecycle-worker.ts", import.meta.url),
    [],
    {
      execArgv: ["--import", "tsx"],
      env: { ...process.env, ATLAS_TEST_TRACE: trace },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    },
  );
  const exited = once(child, "exit");
  try {
    await once(child, "message");
    child.disconnect();
    assert.equal((await exited)[0], 0);
    const records = readFileSync(trace, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).event);
    assert.deepEqual(records, ["start", "cleanup:stop", "closed"]);
  } finally {
    if (child.connected) child.send({ type: "atlas:control", action: "stop" });
    if (child.exitCode === null && child.signalCode === null) await exited;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("stop received during startup drains once without declaring readiness or respawning", {
  timeout: 10000,
}, async () => {
  const h = harness({ ATLAS_TEST_START_DELAY: "100" });
  try {
    h.control("stop");
    assert.equal((await h.closed)[0], 0, h.output());
    assert.deepEqual(
      h.records().map((r) => r.event),
      ["start", "cleanup:stop", "closed"],
    );
  } finally {
    await h.cleanup();
  }
});

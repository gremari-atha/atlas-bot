import assert from "node:assert/strict";
import test from "node:test";
import { Application } from "../src/application.js";
import { Connector } from "../src/core/Connector.js";

function application(failDrain = false) {
  const steps: string[] = [];
  let release: (() => void) | undefined;
  const drain = new Promise<void>((resolve) => {
    release = resolve;
  });
  const app = Object.assign(Object.create(Application.prototype), {
    configWatcher: {
      close() {
        steps.push("watcher.close");
      },
    },
    configUpdate: Promise.resolve(),
    connector: {
      async prepareShutdown() {
        steps.push("connector.drain");
      },
      disconnect() {
        steps.push("socket.close");
      },
    },
    taskManager: {
      async prepareRestart() {
        steps.push("restart.drain");
        await drain;
        if (failDrain) throw new Error("fixture drain failed");
      },
      async stop() {
        steps.push("stop.drain");
        await drain;
      },
    },
    logger: {
      info() {},
      async close() {
        steps.push("logger.close");
      },
    },
    db: {
      close() {
        steps.push("db.close");
      },
    },
  }) as Application;
  return { app, steps, release: () => release?.() };
}

test("application shares one cleanup and keeps the socket until work drains", async () => {
  const h = application();
  const first = h.app.stop("restart");
  assert.equal(h.app.stop("stop"), first);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.steps, [
    "watcher.close",
    "connector.drain",
    "restart.drain",
  ]);
  h.release();
  await first;
  assert.deepEqual(h.steps.slice(-3), [
    "socket.close",
    "logger.close",
    "db.close",
  ]);
});

test("application closes remaining resources even when drain fails", async () => {
  const h = application(true);
  const stopped = h.app.stop("restart");
  h.release();
  await assert.rejects(stopped, AggregateError);
  assert.deepEqual(h.steps.slice(-3), [
    "socket.close",
    "logger.close",
    "db.close",
  ]);
});

test("ordinary stop uses the same resource cleanup without restart", async () => {
  const h = application();
  h.release();
  await h.app.stop("stop");
  assert.ok(h.steps.includes("stop.drain"));
  assert.ok(!h.steps.includes("restart.drain"));
});

test("application finishes existing config updates before draining manager resources", async () => {
  const h = application();
  let releaseConfig: (() => void) | undefined;
  Object.assign(h.app, {
    configUpdate: new Promise<void>((resolve) => {
      releaseConfig = resolve;
    }),
  });
  const stopped = h.app.stop("restart");
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(!h.steps.includes("restart.drain"));
  releaseConfig?.();
  h.release();
  await stopped;
  assert.ok(h.steps.includes("restart.drain"));
});

function connector(requestRestart?: () => Promise<void>) {
  const messages: Array<{ data: { success: boolean } }> = [];
  const instance = Object.assign(Object.create(Connector.prototype), {
    requestRestart,
    socket: {
      send(value: string) {
        messages.push(JSON.parse(value));
      },
    },
    isConnected: true,
    logger: { warn() {}, error() {} },
  }) as Connector;
  // Private routing is exercised without opening real network connections.
  return {
    restart: () =>
      (
        instance as unknown as { handleRestart(): Promise<void> }
      ).handleRestart(),
    messages,
    instance,
  };
}

test("Connector acknowledges acceptance once and delegates duplicate restarts", async () => {
  let calls = 0;
  const h = connector(async () => {
    calls++;
  });
  const first = h.restart();
  assert.equal(h.restart(), first);
  await first;
  await h.restart();
  assert.equal(calls, 1);
  assert.deepEqual(h.messages, [
    { event: "bot:restart-ack", data: { success: true } },
  ]);
});

test("Connector rejects unsupported restart and allows retry after rejection", async () => {
  const h = connector();
  await h.restart();
  await h.restart();
  assert.equal(h.messages.length, 2);
  assert.ok(h.messages.every(({ data }) => !data.success));
});

test("a failed restart ACK does not undo acceptance or cause another cleanup", async () => {
  let calls = 0;
  const h = connector(async () => {
    calls++;
  });
  Object.assign(h.instance, {
    socket: {
      send() {
        throw new Error("fixture socket closed");
      },
    },
  });
  await h.restart();
  await h.restart();
  assert.equal(calls, 1);
});

test("Connector shutdown cancels unauthenticated transport but keeps an established control connection", async () => {
  for (const connected of [false, true]) {
    let disconnects = 0;
    const instance = Object.assign(Object.create(Connector.prototype), {
      socket: {},
      isConnected: connected,
      configUpdateQueue: Promise.resolve(),
      disconnect() {
        disconnects++;
      },
    }) as Connector;
    await instance.prepareShutdown();
    assert.equal(disconnects, connected ? 0 : 1);
    await assert.rejects(instance.connect(), /shutting down/);
  }
});

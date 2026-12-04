// Offline release smoke: isolated cwd, fake key, no business modules/accounts.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const temporaryRoot = mkdtempSync(join(tmpdir(), "atlas bundle lifecycle "));
const directory = join(temporaryRoot, "src", "deployment with spaces");
mkdirSync(directory, { recursive: true });
const source = process.argv.includes("--source");
if (process.env.ATLAS_EXPECT_UID) {
  assert.equal(process.getuid?.(), Number(process.env.ATLAS_EXPECT_UID));
}
const http = createServer((_request, response) => {
  response.end("{}");
});
const server = new WebSocketServer({ server: http });
const peers = new Set();
let maximumPeers = 0;
const sockets = [];
const socketWaiters = [];
const ready = [];
const readyWaiters = [];
const messages = [];
const messageWaiters = [];
let child;
let ended = false;
let output = "";
const timeout = setTimeout(() => {
  console.error("Lifecycle smoke timed out", output);
  child?.kill("SIGKILL");
}, 90000);

server.on("connection", (socket) => {
  peers.add(socket);
  maximumPeers = Math.max(maximumPeers, peers.size);
  socket.once("close", () => peers.delete(socket));
  socket.on("message", (value) => {
    const message = JSON.parse(value.toString());
    messages.push(message);
    for (const waiter of [...messageWaiters]) {
      if (waiter.match(message)) {
        messageWaiters.splice(messageWaiters.indexOf(waiter), 1);
        waiter.resolve(message);
      }
    }
  });
  socket.send(
    JSON.stringify({
      event: "connected",
      data: { id: `fixture-${Date.now()}` },
    }),
  );
  const waiter = socketWaiters.shift();
  if (waiter) waiter.resolve(socket);
  else sockets.push(socket);
});
const nextSocket = () =>
  sockets.length
    ? Promise.resolve(sockets.shift())
    : new Promise((resolve, reject) => socketWaiters.push({ resolve, reject }));
const nextReady = () =>
  ready.length
    ? Promise.resolve(ready.shift())
    : ended
      ? Promise.reject(new Error(output))
      : new Promise((resolve, reject) =>
          readyWaiters.push({ resolve, reject }),
        );
const waitMessage = (match) =>
  new Promise((resolve, reject) =>
    messageWaiters.push({ match, resolve, reject }),
  );

try {
  if (source) {
    cpSync(new URL("../src", import.meta.url), join(directory, "src"), {
      recursive: true,
    });
    writeFileSync(join(directory, "package.json"), '{"type":"module"}');
  } else {
    cpSync(
      new URL("../dist/bundle", import.meta.url),
      join(directory, "bundle"),
      { recursive: true },
    );
  }
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(directory, "node_modules"),
    "junction",
  );
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  assert.ok(address && typeof address !== "string");
  writeFileSync(
    join(directory, "config.toml"),
    `modules = []
[app]
name = "offline-lifecycle"
api_url = "http://127.0.0.1:${address.port}/"
max_concurrent_tasks = 1
task_timeout_ms = 1000
vacuum_enabled = false
[api]
api_key = "offline-fixture-key"
[connector]
enabled = true
[logger]
level = "info"
`,
  );
  child = fork(
    source
      ? join(directory, "src", "launcher.ts")
      : join(directory, "bundle", "index.js"),
    source ? ["--watch"] : [],
    {
      cwd: directory,
      execArgv: source ? ["--import", "tsx"] : [],
      env: {
        ...process.env,
        TMPDIR: directory,
        TMP: directory,
        TEMP: directory,
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  child.stdout.on("data", (data) => {
    output += data;
  });
  child.stderr.on("data", (data) => {
    output += data;
  });
  const exited = once(child, "exit");
  child.once("exit", () => {
    ended = true;
    for (const waiter of [...readyWaiters, ...socketWaiters, ...messageWaiters])
      waiter.reject(new Error(`Launcher exited: ${output}`));
  });
  child.on("message", (message) => {
    if (message?.type !== "atlas:ready") return;
    const waiter = readyWaiters.shift();
    if (waiter) waiter.resolve(message);
    else ready.push(message);
  });
  const pids = new Set();
  for (let cycle = 0; cycle < 3; cycle++) {
    const started = await nextReady();
    pids.add(started.pid);
    const socket = await nextSocket();
    for (const [event, status] of [
      ["bot:standby", "STANDBY"],
      ["bot:resume", "ACTIVE"],
    ]) {
      const ack = waitMessage(
        (message) =>
          message.event === "bot:status-change" &&
          message.data.status === status,
      );
      socket.send(JSON.stringify({ event }));
      await ack;
    }
    if (cycle < 2) {
      const ack = waitMessage((message) => message.event === "bot:restart-ack");
      socket.send(
        `${JSON.stringify({ event: "bot:restart" })}\n${JSON.stringify({ event: "bot:restart" })}`,
      );
      assert.equal((await ack).data.success, true);
    }
  }
  assert.equal(pids.size, 3, "Every replacement needs a fresh worker PID");
  if (source) {
    appendFileSync(
      join(directory, "src", "utils", "time.ts"),
      "\n// offline fixture dev reload\n",
    );
    pids.add((await nextReady()).pid);
    await nextSocket();
    assert.equal(pids.size, 4, "Dev file edit needs another fresh worker");
  }
  assert.equal(
    maximumPeers,
    1,
    "Old worker must disconnect before replacement connects",
  );
  assert.equal(
    messages.filter((message) => message.event === "bot:restart-ack").length,
    2,
  );
  child.send("shutdown"); // Also used by PM2 on Windows.
  assert.equal((await exited)[0], 0, output);
  const logs = readdirSync(join(directory, "storage", "logs"))
    .filter((name) => name.endsWith(".log"))
    .map((name) =>
      readFileSync(join(directory, "storage", "logs", name), "utf8"),
    )
    .join("\n");
  assert.equal(
    logs.match(/Shutdown complete/g)?.length,
    source ? 4 : 3,
    `All worker logs must flush before exit: ${logs}`,
  );
  assert.ok(
    Number(readFileSync(join(directory, "atlas-bot-heartbeat"), "utf8")) > 0,
  );
  console.log(
    `PASS: actual ${source ? "source launcher + dev reload" : "bundle"}, isolated cwd with spaces, local WebSocket control, two duplicate remote restarts, fresh PIDs, standby/resume, single connection, PM2 IPC stop, logger flush and heartbeat.`,
  );
} finally {
  clearTimeout(timeout);
  if (child && !ended) {
    if (child.connected) child.send({ type: "atlas:control", action: "stop" });
    await once(child, "exit");
  }
  for (const socket of peers) socket.terminate();
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => http.close(resolve));
  rmSync(temporaryRoot, { recursive: true, force: true });
}

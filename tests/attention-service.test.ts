import assert from "node:assert/strict";
import test from "node:test";
import { AttentionService } from "../src/core/AttentionService.js";
import { EventBus } from "../src/core/EventBus.js";
import type { Logger } from "../src/core/Logger.js";

const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
} as unknown as Logger;

test("AttentionService emits durable create/respond/resolve lifecycle events", async () => {
  const bus = new EventBus();
  const sent: Array<{ event: string; data: Record<string, unknown> }> = [];
  bus.on(
    "socket:send",
    (message: { event: string; data: Record<string, unknown> }) => {
      sent.push(message);
    },
  );
  const service = new AttentionService(bus, logger);
  service.setConnected(true);

  const request = service.create({
    kind: "otp",
    moduleInstanceId: "module-1",
    prompt: "Masukkan OTP",
    expiresAt: new Date("2026-12-23T10:05:00.000Z"),
  });
  // Reconcile on connect announces the (empty) active request list first.
  assert.equal(sent[0].event, "bot:attention-reconcile");
  assert.equal(sent[1].event, "bot:attention-create");
  assert.equal(sent[1].data.kind, "otp");
  assert.equal(sent[1].data.sensitive, true);
  assert.equal(sent[1].data.expiresAt, "2026-12-23T10:05:00.000Z");

  let receivedValue: string | undefined;
  service.onRespond(request.id, (event) => {
    receivedValue = event.value;
  });
  bus.emit("attention:respond", {
    requestId: request.id,
    value: "ABC123",
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(receivedValue, "ABC123");

  service.update(request.id, { status: "processing", clearError: true });
  service.resolve(request.id, { resolvedBy: "dashboard" });
  const updates = sent.filter(
    (message) => message.event === "bot:attention-update",
  );
  assert.equal(updates.length, 2);
  assert.equal(updates[0].data.status, "processing");
  assert.equal(updates[1].data.status, "resolved");
  assert.equal(updates[1].data.resolvedBy, "dashboard");
  assert.deepEqual(service.getActiveIds(), []);
});

test("AttentionService queues create/update offline and flushes before reconcile", () => {
  const bus = new EventBus();
  const sent: Array<{ event: string; data: Record<string, unknown> }> = [];
  bus.on(
    "socket:send",
    (message: { event: string; data: Record<string, unknown> }) => {
      sent.push(message);
    },
  );
  const service = new AttentionService(bus, logger);

  const request = service.create({ kind: "submit", title: "Login ulang" });
  assert.equal(sent.length, 0);

  service.setConnected(true);
  assert.deepEqual(
    sent.map((message) => message.event),
    ["bot:attention-create", "bot:attention-reconcile"],
  );
  assert.deepEqual(sent[1].data.requestIds, [request.id]);
});

test("AttentionService supports notice and resend handlers", async () => {
  const bus = new EventBus();
  const sent: Array<{ event: string; data: Record<string, unknown> }> = [];
  bus.on(
    "socket:send",
    (message: { event: string; data: Record<string, unknown> }) => {
      sent.push(message);
    },
  );
  const service = new AttentionService(bus, logger);
  service.setConnected(true);

  const otp = service.create({ kind: "otp", prompt: "OTP" });
  let resent = 0;
  service.onResend(otp.id, () => {
    resent++;
    service.update(otp.id, {
      expiresAt: new Date("2026-12-23T10:10:00.000Z"),
      payload: { resendAvailableAt: "2026-12-23T10:06:00.000Z" },
    });
  });
  bus.emit("attention:resend", { requestId: otp.id });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(resent, 1);
  assert.ok(
    sent.some(
      (message) =>
        message.event === "bot:attention-update" &&
        message.data.payload &&
        "resendAvailableAt" in
          (message.data.payload as Record<string, unknown>),
    ),
  );

  const notice = service.create({
    kind: "notice",
    prompt: "Perbarui kredensial",
  });
  service.resolve(notice.id, { resolvedBy: "system" });
  assert.equal(service.get(notice.id), undefined);
});

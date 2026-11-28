import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { sleep } from "../src/utils/time.js";

for (const outcome of ["success", "abort"] as const) {
  test(`sleep releases its timer and abort listener on ${outcome}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const clearTimer = t.mock.method(globalThis, "clearTimeout");
    const controller = new AbortController();
    const pending = sleep(1000, controller.signal);
    assert.equal(getEventListeners(controller.signal, "abort").length, 1);
    if (outcome === "abort") {
      const rejected = assert.rejects(pending, /cancelled/);
      controller.abort(new Error("cancelled"));
      await rejected;
    } else {
      t.mock.timers.tick(1000);
      await pending;
    }
    assert.equal(clearTimer.mock.callCount(), 1);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    t.mock.timers.tick(1000);
    assert.equal(clearTimer.mock.callCount(), 1);
  });
}

test("sleep with an already aborted signal allocates no timer", async (t) => {
  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  const timer = t.mock.method(globalThis, "setTimeout");
  await assert.rejects(sleep(1000, controller.signal), /cancelled/);
  assert.equal(timer.mock.callCount(), 0);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

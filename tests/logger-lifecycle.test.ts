import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { Logger } from "../src/core/Logger.js";

test("logger close waits for underlying file flush and owned child loggers once", async () => {
  const winston = new EventEmitter();
  const file = new EventEmitter();
  let ends = 0;
  let childCloses = 0;
  let childFinished: (() => void) | undefined;
  Object.assign(winston, {
    end() {
      ends++;
      queueMicrotask(() => winston.emit("finish"));
    },
  });
  const logger = Object.assign(Object.create(Logger.prototype), {
    winston,
    fileTransport: { logStream: file },
    children: new Set([
      {
        close() {
          childCloses++;
          return new Promise<void>((resolve) => {
            childFinished = resolve;
          });
        },
      },
    ]),
  }) as Logger;
  let finished = false;
  const closed = logger.close();
  assert.equal(logger.close(), closed);
  void closed.then(() => {
    finished = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(finished, false);
  file.emit("finish");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(finished, false);
  childFinished?.();
  await closed;
  assert.equal(ends, 1);
  assert.equal(childCloses, 1);
});

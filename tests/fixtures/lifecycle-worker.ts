import { appendFileSync, readFileSync } from "node:fs";
import { runWorker } from "../../src/runtime/worker.js";

const record = (event: string) => {
  const trace = process.env.ATLAS_TEST_TRACE;
  if (!trace) throw new Error("Missing test trace path");
  appendFileSync(trace, `${JSON.stringify({ event, pid: process.pid })}\n`);
};

await runWorker((requestRestart) => ({
  async start() {
    record("start");
    if (process.env.ATLAS_TEST_START_FAIL === "1")
      throw new Error("fixture startup failure");
    if (process.env.ATLAS_TEST_CRASH === "1")
      setImmediate(() => process.exit(2));
    if (process.env.ATLAS_TEST_SELF_RESTART === "1") {
      const trace = process.env.ATLAS_TEST_TRACE;
      if (
        trace &&
        readFileSync(trace, "utf8").split('"event":"start"').length === 2
      ) {
        setTimeout(() => {
          void Promise.all([requestRestart(), requestRestart()]);
        }, 50);
      }
    }
    if (process.env.ATLAS_TEST_START_DELAY) {
      await new Promise((resolve) =>
        setTimeout(resolve, Number(process.env.ATLAS_TEST_START_DELAY)),
      );
    }
  },
  async stop(reason) {
    record(`cleanup:${reason}`);
    if (process.env.ATLAS_TEST_STOP_DELAY) {
      await new Promise((resolve) =>
        setTimeout(resolve, Number(process.env.ATLAS_TEST_STOP_DELAY)),
      );
    }
    if (process.env.ATLAS_TEST_STOP_FAIL === "1")
      throw new Error("fixture cleanup failure");
    record("closed");
  },
}));

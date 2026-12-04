import { runLauncher } from "../../src/runtime/launcher.js";

const code = await runLauncher({
  workerPath: new URL("./lifecycle-worker.ts", import.meta.url),
  execArgv: ["--import", "tsx"],
  watchDirectory: process.env.ATLAS_TEST_WATCH,
});
if (process.connected) process.disconnect?.();
process.exitCode = code;

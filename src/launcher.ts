import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runLauncher } from "./runtime/launcher.js";

const directory = dirname(fileURLToPath(import.meta.url));
// ncc emits worker/index.js next to the launcher bundle; source uses tsx.
const source = fileURLToPath(import.meta.url).endsWith(".ts");
const code = await runLauncher({
  workerPath: new URL(
    source ? "./main.ts" : "./worker/index.js",
    import.meta.url,
  ),
  execArgv: source ? ["--import", "tsx"] : [],
  watchDirectory: process.argv.includes("--watch")
    ? resolve(directory)
    : undefined,
});
if (process.connected) process.disconnect?.();
process.exitCode = code;

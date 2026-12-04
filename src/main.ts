import { Application } from "./application.js";
import { runWorker } from "./runtime/worker.js";

await runWorker((requestRestart) => new Application(requestRestart));

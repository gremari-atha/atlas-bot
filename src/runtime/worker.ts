import {
  isControlMessage,
  RESTART_EXIT_CODE,
  type StopReason,
} from "./protocol.js";

export interface WorkerApplication {
  start(): Promise<void>;
  cancelStart?(): void;
  stop(reason: StopReason): Promise<void>;
}

function send(message: object): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!process.send || !process.connected) {
      reject(new Error("Restart requires the Atlas Node launcher"));
      return;
    }
    process.send(message, (error: Error | null) =>
      error ? reject(error) : resolve(),
    );
  });
}

/** Owns process termination; application cleanup is shared by every stop path. */
export async function runWorker(
  createApplication: (requestRestart: () => Promise<void>) => WorkerApplication,
): Promise<void> {
  let application: WorkerApplication;
  let startup: Promise<void> = Promise.resolve();
  let shutdown: Promise<void> | null = null;
  let stopping = false;
  let failed = false;
  let starting = true;
  let restartRequested: Promise<void> | null = null;

  const stop = (reason: StopReason, failure = false): Promise<void> => {
    if (reason === "stop") stopping = true;
    failed ||= failure;
    if (shutdown) return shutdown;
    shutdown = (async () => {
      if (starting) application?.cancelStart?.();
      await startup.catch(() => {});
      try {
        await application?.stop(reason);
      } catch (error) {
        failed = true;
        console.error(
          "Application cleanup failed:",
          error instanceof Error ? error.message : String(error),
        );
      }
      process.exit(failed ? 1 : stopping ? 0 : RESTART_EXIT_CODE);
    })();
    return shutdown;
  };

  const requestRestart = (): Promise<void> => {
    if (restartRequested) return restartRequested;
    if (shutdown || stopping)
      return Promise.reject(
        new Error("Application shutdown already in progress"),
      );
    restartRequested = (async () => {
      await send({ type: "atlas:restart-request" });
      // Let Connector acknowledge receipt before closing the socket in cleanup.
      setImmediate(() => {
        void stop("restart");
      });
    })();
    return restartRequested;
  };

  process.on("message", (message) => {
    if (isControlMessage(message)) void stop(message.action);
  });
  process.on("disconnect", () => {
    void stop("stop");
  });
  process.on("SIGINT", () => {
    void stop("stop");
  });
  process.on("SIGTERM", () => {
    void stop("stop");
  });

  try {
    application = createApplication(requestRestart);
    startup = Promise.resolve().then(() => application.start());
    await startup;
    starting = false;
    if (!shutdown && process.connected)
      await send({ type: "atlas:ready", pid: process.pid });
  } catch (error) {
    starting = false;
    if (shutdown) {
      await shutdown;
      return;
    }
    console.error(
      "Failed to start application:",
      error instanceof Error ? error.message : String(error),
    );
    await stop("stop", true);
  }
}

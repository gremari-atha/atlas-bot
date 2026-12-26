import { type ChildProcess, type ForkOptions, fork } from "node:child_process";
import { type FSWatcher, watch } from "node:fs";
import {
  isControlMessage,
  RESTART_EXIT_CODE,
  type StopReason,
} from "./protocol.js";

export interface LauncherOptions {
  workerPath: URL;
  execArgv?: string[];
  watchDirectory?: string;
}

/** One owned worker at a time, on Windows and Unix alike. No shell or detach. */
export function runLauncher(options: LauncherOptions): Promise<number> {
  return new Promise((resolve) => {
    let child: ChildProcess | null = null;
    let stopping = false;
    let restartPending = false;
    let failed = false;
    let finished = false;
    let watcher: FSWatcher | undefined;
    let debounce: NodeJS.Timeout | undefined;
    // A detached Windows worker does not keep the launcher event loop alive
    // by itself. Keep the launcher referenced while it owns a child so IPC
    // stays connected and the worker does not mistake launcher exit for stop.
    const keepAlive = setInterval(() => {}, 60_000);

    const finish = (code: number) => {
      if (finished) return;
      finished = true;
      clearInterval(keepAlive);
      watcher?.close();
      clearTimeout(debounce);
      process.off("message", onMessage);
      process.off("disconnect", onDisconnect);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      resolve(failed ? 1 : code);
    };

    const control = (action: StopReason) => {
      if (action === "stop") {
        stopping = true;
        restartPending = false;
        watcher?.close();
        clearTimeout(debounce);
      } else {
        if (stopping || restartPending) return;
        restartPending = true;
      }
      if (!child) {
        if (stopping) finish(0);
        return;
      }
      if (child.connected) {
        child.send({ type: "atlas:control", action }, (error) => {
          // A closed IPC channel during exit is normal. The close event owns
          // completion; never spawn before it, even when sending races exit.
          if (error && child?.exitCode === null) {
            console.error("Unable to send worker control:", error.message);
          }
        });
      }
    };
    const onMessage = (message: unknown) => {
      if (message === "shutdown") control("stop");
      else if (isControlMessage(message)) control(message.action);
    };
    const onDisconnect = () => control("stop");
    const onSignal = () => control("stop");

    const launch = () => {
      restartPending = false;
      const isWindows = process.platform === "win32";
      const forkOptions: ForkOptions & { windowsHide?: boolean } = {
        execArgv: options.execArgv ?? process.execArgv,
        stdio: ["inherit", "inherit", "inherit", "ipc"],
        // On Windows, keep the worker (and the Camoucat browser it spawns) out
        // of the console process group so Ctrl+C only reaches the launcher.
        // The launcher then stops the worker through IPC, allowing modules to
        // save session state before the browser is closed.
        detached: isWindows,
        windowsHide: isWindows,
      };
      const worker = fork(options.workerPath, [], forkOptions);
      child = worker;
      worker.on("message", (message: unknown) => {
        if (!message || typeof message !== "object" || worker !== child) return;
        const type = (message as { type?: string }).type;
        if (type === "atlas:restart-request" && !stopping) {
          restartPending = true;
        } else if (type === "atlas:ready" && !stopping && process.connected) {
          process.send?.(message, () => {});
        }
      });
      worker.on("error", (error) => {
        failed = true;
        console.error("Worker process error:", error.message);
      });
      worker.once("close", (code) => {
        child = null;
        if (
          !stopping &&
          !failed &&
          restartPending &&
          code === RESTART_EXIT_CODE
        ) {
          launch();
        } else {
          finish(stopping && code === RESTART_EXIT_CODE ? 0 : (code ?? 1));
        }
      });
    };

    process.on("message", onMessage);
    process.on("disconnect", onDisconnect);
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    try {
      if (options.watchDirectory) {
        watcher = watch(
          options.watchDirectory,
          { recursive: true },
          (_event, filename) => {
            if (
              filename &&
              !/\.(?:[cm]?[jt]s|json)$/i.test(filename.toString())
            )
              return;
            clearTimeout(debounce);
            debounce = setTimeout(() => control("restart"), 200);
          },
        );
        watcher.on("error", (error) => {
          failed = true;
          console.error("Source watcher failed:", error.message);
          control("stop");
        });
      }
      launch();
    } catch (error) {
      console.error(
        "Launcher failed:",
        error instanceof Error ? error.message : String(error),
      );
      finish(1);
    }
  });
}

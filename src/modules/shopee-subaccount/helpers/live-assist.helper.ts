import type { Page } from "playwright-core";
import type { AttentionService } from "../../../core/AttentionService.js";
import type { EventBus } from "../../../core/EventBus.js";
import type { Logger } from "../../../core/Logger.js";
import { sleep } from "../../../utils/time.js";
import { CAPTCHA_MODAL_IFRAME_NAME } from "../constants.js";
import { getLiveAssistConfig } from "../types/config.type.js";
import { readLoginOutcomeSnapshot } from "./login.helper.js";

export interface LiveAssistContext {
  pageLabel: string;
  phase?: string;
  shopName?: string;
  shopUsername?: string;
  orderId?: string;
}

export interface CaptchaDetection {
  detected: boolean;
  captchaType: "modal" | "page" | null;
}

export async function detectCaptcha(page: Page): Promise<CaptchaDetection> {
  const url = page.url();
  if (/\/verify\/captcha/i.test(url)) {
    return { detected: true, captchaType: "page" };
  }
  const snapshot = await readLoginOutcomeSnapshot(page);
  if (/\/verify\/captcha/i.test(snapshot.url)) {
    return { detected: true, captchaType: "page" };
  }
  if (snapshot.captchaModalVisible) {
    return { detected: true, captchaType: "modal" };
  }
  const frameCaptcha = page
    .frames()
    .some(
      (frame) =>
        frame.name() === CAPTCHA_MODAL_IFRAME_NAME ||
        /\/verify\/captcha/i.test(frame.url()),
    );
  if (frameCaptcha) {
    return { detected: true, captchaType: "modal" };
  }
  return { detected: false, captchaType: null };
}

export interface FrameMetadata {
  requestId: string;
  seq: number;
  ts: number;
  width: number;
  height: number;
  dpr: number;
  bytes: number;
  captureMs: number;
  reason: string;
  page: string;
}

interface InputEventData {
  requestId: string;
  type?: string;
  x?: number;
  y?: number;
  deltaX?: number;
  deltaY?: number;
  button?: string | number;
  key?: string;
  text?: string;
  frameWidth?: number;
  frameHeight?: number;
}

export type LiveAssistOutcome =
  | "resolved"
  | "forced"
  | "cancelled"
  | "expired"
  | "aborted";

export interface LiveAssistDeps {
  eventBus: EventBus;
  attention: AttentionService;
  logger: Logger;
  instanceId: string;
  config: {
    live_assist_enabled?: boolean;
    live_assist_timeout_seconds?: number;
    live_assist_fps?: number;
    live_assist_jpeg_quality?: number;
    live_assist_max_frame_kb?: number;
  };
  pauseInstance: () => () => void;
}

const JPEG_QUALITY_STEPS = [45, 35, 30];

function isMouseMoveInput(input: InputEventData): boolean {
  return (
    input.type === "mouseMove" ||
    input.type === "hover" ||
    input.type === "pointerMove"
  );
}

function isTypeInput(input: InputEventData): boolean {
  return input.type === "type" || input.type === "text";
}

export class LiveAssistController {
  private activeRun: Promise<LiveAssistOutcome> | null = null;
  private activeRequestId: string | null = null;
  private cancelActive: (() => void) | null = null;
  private readonly listeners: Array<{
    event: string;
    handler: (data: unknown) => void;
  }> = [];
  private connected = true;
  private readonly socketStatusHandler: (data: {
    isConnected: boolean;
  }) => void;

  constructor(private readonly deps: LiveAssistDeps) {
    this.socketStatusHandler = (status) => {
      this.connected = status.isConnected === true;
    };
    this.deps.eventBus.on("socket:status", this.socketStatusHandler);
  }

  get active(): boolean {
    return this.activeRun !== null;
  }

  get requestId(): string | null {
    return this.activeRequestId;
  }

  isEnabled(): boolean {
    return getLiveAssistConfig(this.deps.config as never).enabled;
  }

  async waitForActive(signal?: AbortSignal): Promise<void> {
    while (this.activeRun) {
      signal?.throwIfAborted();
      await Promise.race([
        this.activeRun.catch(() => undefined),
        sleep(250, signal),
      ]);
    }
  }

  dispose(): void {
    this.cancelActive?.();
    this.cancelActive = null;
    this.deps.eventBus.off("socket:status", this.socketStatusHandler);
    this.removeListeners();
  }

  private removeListeners(): void {
    for (const { event, handler } of this.listeners) {
      this.deps.eventBus.off(event, handler);
    }
    this.listeners.length = 0;
  }

  private listen(event: string, handler: (data: unknown) => void): void {
    this.listeners.push({ event, handler });
    this.deps.eventBus.on(event, handler);
  }

  async run(
    page: Page,
    context: LiveAssistContext,
    captchaType: "modal" | "page",
    signal: AbortSignal,
  ): Promise<LiveAssistOutcome> {
    if (this.activeRun) {
      await this.waitForActive(signal);
    }
    const run = this.execute(page, context, captchaType, signal).finally(() => {
      if (this.activeRun === run) {
        this.activeRun = null;
        this.activeRequestId = null;
      }
    });
    this.activeRun = run;
    return run;
  }

  private async execute(
    page: Page,
    context: LiveAssistContext,
    captchaType: "modal" | "page",
    signal: AbortSignal,
  ): Promise<LiveAssistOutcome> {
    const config = getLiveAssistConfig(this.deps.config as never);
    const request = this.deps.attention.create({
      kind: "live_assist",
      moduleInstanceId: this.deps.instanceId,
      title: `Live Assist Captcha (${this.deps.instanceId})`,
      prompt: `Selesaikan captcha Shopee pada ${context.pageLabel}`,
      payload: {
        moduleInstanceId: this.deps.instanceId,
        pageLabel: context.pageLabel,
        phase: context.phase ?? context.pageLabel,
        shopName: context.shopName ?? null,
        shopUsername: context.shopUsername ?? null,
        orderId: context.orderId ?? null,
        captchaType,
      },
      sensitive: false,
      expiresAt: new Date(Date.now() + config.timeoutSeconds * 1000),
    });
    const requestId = request.id;
    this.activeRequestId = requestId;

    const releasePause = this.deps.pauseInstance();
    const startedAt = Date.now();
    let finished = false;
    let outcome: LiveAssistOutcome = "aborted";
    let resolveRun: ((outcome: LiveAssistOutcome) => void) | null = null;
    const finishedPromise = new Promise<LiveAssistOutcome>((resolve) => {
      resolveRun = resolve;
    });

    let viewerActive = false;
    let frameTimer: ReturnType<typeof setInterval> | null = null;
    let captureTimer: ReturnType<typeof setTimeout> | null = null;
    const lastCaptureStartedAt = 0;
    let capturing = false;
    let pendingCaptureReason: string | null = null;
    let seq = 0;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let detectionTimer: ReturnType<typeof setInterval> | null = null;
    let viewport: { width: number; height: number; dpr: number } | null = null;
    const inputQueue: InputEventData[] = [];
    let processingInput = false;
    const stats = {
      frames: 0,
      totalBytes: 0,
      totalCaptureMs: 0,
      inputs: 0,
      inputErrors: 0,
      droppedFrames: 0,
    };
    let lastThrottleAt = 0;
    const effectiveMaxBytes = Math.min(config.maxFrameKb * 1024, 900 * 1024);

    const sendState = (status: string, extra: Record<string, unknown> = {}) => {
      if (!this.connected) return;
      this.deps.eventBus.emit("socket:send", {
        event: "live-assist:state",
        data: {
          requestId,
          status,
          ...extra,
        },
      });
    };

    const requestCapture = (reason: string, immediate = false) => {
      if (finished || !viewerActive || !this.connected) return;
      if (capturing) {
        pendingCaptureReason = reason;
        return;
      }
      const now = Date.now();
      const minGap = immediate ? 250 : 0; // max 4 fps for immediate captures
      const wait = immediate ? Math.max(0, minGap - (now - lastThrottleAt)) : 0;
      if (immediate && wait > 0) {
        if (captureTimer) return;
        captureTimer = setTimeout(() => {
          captureTimer = null;
          requestCapture(reason, true);
        }, wait);
        return;
      }
      void captureFrame(reason);
    };

    const captureFrame = async (reason: string) => {
      if (finished || !viewerActive || !this.connected || capturing) return;
      capturing = true;
      if (reason === "input") lastThrottleAt = Date.now();
      const captureStarted = Date.now();
      try {
        if (!viewport) {
          viewport = await page
            .evaluate(() => {
              const win = globalThis as any;
              return {
                width: win.innerWidth || 1366,
                height: win.innerHeight || 768,
                dpr: win.devicePixelRatio || 1,
              };
            })
            .catch(() => ({ width: 1366, height: 768, dpr: 1 }));
        }
        const baseQuality = config.jpegQuality;
        const qualities = [baseQuality, ...JPEG_QUALITY_STEPS]
          .filter((quality, index, array) => array.indexOf(quality) === index)
          .filter((quality) => quality >= 30)
          .sort((a, b) => b - a);
        let sent = false;
        let lastFrameTooLarge = false;
        for (const quality of qualities) {
          if (finished || !viewerActive || !this.connected) break;
          const buffer = await page.screenshot({
            type: "jpeg",
            quality,
            animations: "disabled",
          });
          const captureMs = Date.now() - captureStarted;
          const data = buffer.toString("base64");
          const metadata: FrameMetadata = {
            requestId,
            seq: ++seq,
            ts: Date.now(),
            width: viewport.width,
            height: viewport.height,
            dpr: viewport.dpr,
            bytes: buffer.length,
            captureMs,
            reason,
            page: context.pageLabel,
          };
          const payload = { ...metadata, data };
          const serializedBytes = Buffer.byteLength(
            JSON.stringify({ event: "live-assist:frame", data: payload }),
          );
          if (finished || !viewerActive || !this.connected) break;
          if (serializedBytes <= effectiveMaxBytes) {
            this.deps.eventBus.emit("socket:send", {
              event: "live-assist:frame",
              data: payload,
            });
            stats.frames++;
            stats.totalBytes += buffer.length;
            stats.totalCaptureMs += captureMs;
            sent = true;
            lastFrameTooLarge = false;
            break;
          }
          lastFrameTooLarge = true;
        }
        if (!sent && lastFrameTooLarge) {
          stats.droppedFrames++;
          sendState("processing", { warning: "frame_too_large" });
        }
      } catch (error) {
        stats.inputErrors++;
        this.deps.logger.debug(
          `Live assist capture error for ${requestId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      } finally {
        capturing = false;
        if (pendingCaptureReason && !finished && viewerActive) {
          const nextReason = pendingCaptureReason;
          pendingCaptureReason = null;
          requestCapture(nextReason, true);
        }
      }
    };

    const startStreaming = () => {
      stopStreaming();
      if (!viewerActive || finished || !this.connected) return;
      requestCapture("join", true);
      const intervalMs = Math.max(250, Math.floor(1000 / config.fps));
      frameTimer = setInterval(() => {
        requestCapture("interval");
      }, intervalMs);
    };

    const stopStreaming = () => {
      if (frameTimer) {
        clearInterval(frameTimer);
        frameTimer = null;
      }
      if (captureTimer) {
        clearTimeout(captureTimer);
        captureTimer = null;
      }
      inputQueue.length = 0;
    };

    const processInputs = async () => {
      if (processingInput) return;
      processingInput = true;
      try {
        while (
          inputQueue.length &&
          viewerActive &&
          !finished &&
          this.connected
        ) {
          const input = inputQueue.shift() as InputEventData;
          try {
            await this.applyInput(page, input, viewport);
            stats.inputs++;
          } catch (error) {
            stats.inputErrors++;
            this.deps.logger.debug(
              `Live assist input error for ${requestId}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
      } finally {
        processingInput = false;
      }
      if (viewerActive && !finished) requestCapture("input", true);
    };

    const cleanup = () => {
      viewerActive = false;
      pendingCaptureReason = null;
      stopStreaming();
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (detectionTimer) clearInterval(detectionTimer);
      timeoutTimer = null;
      detectionTimer = null;
      this.removeListeners();
      releasePause();
      this.deps.logger.info(
        `Live assist ${requestId} selesai: outcome=${outcome}, frames=${stats.frames}, bytes=${stats.totalBytes}, avgCaptureMs=${
          stats.frames ? Math.round(stats.totalCaptureMs / stats.frames) : 0
        }, inputs=${stats.inputs}, errors=${stats.inputErrors}, droppedFrames=${stats.droppedFrames}, durationMs=${Date.now() - startedAt}`,
      );
    };

    const finish = (
      nextOutcome: LiveAssistOutcome,
      status: "resolved" | "cancelled" | "expired",
      resolvedBy: "bot" | "manual" | "system",
      note: string,
    ) => {
      if (finished) return;
      finished = true;
      outcome = nextOutcome;
      sendState(status, {
        resolvedBy,
        note,
      });
      this.deps.attention.update(requestId, {
        status,
        resolvedBy,
        resolvedNote: note,
      });
      cleanup();
      resolveRun?.(outcome);
    };

    this.listen("live-assist:join", (raw) => {
      const data = raw as { requestId?: string };
      if (data?.requestId !== requestId || finished) return;
      viewerActive = true;
      sendState("processing");
      this.deps.attention.update(requestId, { status: "processing" });
      startStreaming();
    });
    this.listen("live-assist:leave", (raw) => {
      const data = raw as { requestId?: string };
      if (data?.requestId !== requestId || finished) return;
      viewerActive = false;
      stopStreaming();
      if (!finished) {
        this.deps.attention.update(requestId, { status: "pending" });
        sendState("pending");
      }
    });
    this.listen("live-assist:input", (raw) => {
      const data = raw as InputEventData;
      if (
        data?.requestId !== requestId ||
        finished ||
        !viewerActive ||
        !this.connected
      ) {
        return;
      }
      const lastQueued = inputQueue[inputQueue.length - 1];
      if (
        isMouseMoveInput(data) &&
        lastQueued &&
        isMouseMoveInput(lastQueued)
      ) {
        // Keep only the latest pointer position so fast drags cannot build a
        // stale mouse-move backlog (each Playwright input command takes time).
        inputQueue[inputQueue.length - 1] = data;
        void processInputs();
        return;
      }
      if (
        isTypeInput(data) &&
        lastQueued &&
        isTypeInput(lastQueued) &&
        data.text
      ) {
        lastQueued.text = `${lastQueued.text ?? ""}${data.text}`;
        void processInputs();
        return;
      }
      if (inputQueue.length > 500) return;
      inputQueue.push(data);
      void processInputs();
    });
    this.listen("live-assist:finish", (raw) => {
      const data = raw as { requestId?: string };
      if (data?.requestId !== requestId || finished) return;
      finish(
        "forced",
        "resolved",
        "manual",
        "Diselesaikan paksa oleh operator",
      );
    });
    this.listen("live-assist:cancel", (raw) => {
      const data = raw as { requestId?: string };
      if (data?.requestId !== requestId || finished) return;
      viewerActive = false;
      stopStreaming();
      finish("cancelled", "cancelled", "manual", "Dibatalkan operator");
    });

    const onAbort = () => {
      if (finished) return;
      viewerActive = false;
      stopStreaming();
      finish("aborted", "cancelled", "bot", "Module dihentikan");
    };
    const cancelActive = () => {
      if (!finished) onAbort();
    };
    this.cancelActive = cancelActive;
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    }

    timeoutTimer = setTimeout(() => {
      if (finished) return;
      viewerActive = false;
      stopStreaming();
      finish("expired", "expired", "system", "Live assist timeout");
    }, config.timeoutSeconds * 1000);

    detectionTimer = setInterval(() => {
      if (finished) return;
      void detectCaptcha(page)
        .then((detection) => {
          if (finished) return;
          if (!detection.detected) {
            finish("resolved", "resolved", "bot", "Captcha terdeteksi selesai");
          }
        })
        .catch(() => {});
    }, 700);

    try {
      return await finishedPromise;
    } finally {
      if (this.cancelActive === cancelActive) this.cancelActive = null;
      signal.removeEventListener("abort", onAbort);
      if (!finished) {
        finished = true;
        cleanup();
      }
    }
  }

  private async applyInput(
    page: Page,
    input: InputEventData,
    viewport: { width: number; height: number } | null,
  ): Promise<void> {
    const cssWidth = viewport?.width ?? page.viewportSize()?.width ?? 1366;
    const cssHeight = viewport?.height ?? page.viewportSize()?.height ?? 768;
    const frameWidth = input.frameWidth || cssWidth;
    const frameHeight = input.frameHeight || cssHeight;
    const scaleX = cssWidth / Math.max(1, frameWidth);
    const scaleY = cssHeight / Math.max(1, frameHeight);
    const mapX = () =>
      Math.max(0, Math.min(cssWidth, Math.round((input.x ?? 0) * scaleX)));
    const mapY = () =>
      Math.max(0, Math.min(cssHeight, Math.round((input.y ?? 0) * scaleY)));
    const button = (() => {
      const value = input.button;
      if (value === 1 || value === "middle") return "middle" as const;
      if (value === 2 || value === "right") return "right" as const;
      return "left" as const;
    })();
    switch (input.type) {
      case "click": {
        const x = mapX();
        const y = mapY();
        await page.mouse.click(x, y, { button });
        break;
      }
      case "mouseDown":
      case "pointerDown": {
        const x = mapX();
        const y = mapY();
        await page.mouse.move(x, y);
        await page.mouse.down({ button });
        break;
      }
      case "mouseMove":
      case "hover":
      case "pointerMove": {
        const x = mapX();
        const y = mapY();
        await page.mouse.move(x, y);
        break;
      }
      case "mouseUp":
      case "pointerUp": {
        const x = mapX();
        const y = mapY();
        await page.mouse.move(x, y);
        await page.mouse.up({ button });
        break;
      }
      case "wheel": {
        const x = mapX();
        const y = mapY();
        await page.mouse.move(x, y);
        await page.mouse.wheel(input.deltaX ?? 0, input.deltaY ?? 0);
        break;
      }
      case "keyDown": {
        if (input.key) await page.keyboard.down(input.key);
        break;
      }
      case "keyUp": {
        if (input.key) await page.keyboard.up(input.key);
        break;
      }
      case "key":
      case "press": {
        if (input.key) await page.keyboard.press(input.key);
        break;
      }
      case "type":
      case "text": {
        if (input.text) await page.keyboard.type(input.text);
        break;
      }
      default:
        break;
    }
  }
}

/**
 * Browser utilities for Playwright.
 */

import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Camoucat, DefaultAddons } from "camoucat";
import type { Browser, BrowserContext, LaunchOptions } from "playwright-core";
import {
  type DebugRegistrationMeta,
  registerDebugContext,
} from "../core/DebugObserver.js";
import { getProjectRoot } from "./path.js";

const DEFAULT_LAUNCH_OPTIONS: LaunchOptions = {
  headless: true,
};

function mergeLaunchOptions(
  defaults: LaunchOptions,
  configured: LaunchOptions = {},
): LaunchOptions {
  return {
    ...defaults,
    ...configured,
    headless: configured.headless ?? defaults.headless ?? true,
  };
}

function launchCamoucat(options: LaunchOptions): Promise<Browser> {
  // Keep one identity per browser, on the host OS, rather than introducing
  // per-context fingerprint generation or changes to context ownership.
  const os = { linux: "linux", darwin: "macos", win32: "windows" }[
    process.platform as "linux" | "darwin" | "win32"
  ];
  return Camoucat({
    ...options,
    headless: options.headless ?? true,
    enable_cache: true,
    os,
    locale: "id-ID",
    config: { timezone: "Asia/Jakarta" },
    // The fixed Jakarta timezone is intentional, independent of the host IP.
    i_know_what_im_doing: true,
    humanize: false,
    // Camoucat bundles uBlock Origin; preserve the bot's unblocked requests.
    exclude_addons: [DefaultAddons.UBO],
  });
}

type BrowserCallback = () => void;
type BrowserLauncher = (options: LaunchOptions) => Promise<Browser>;

export interface BrowserManagerStatus {
  connected: boolean;
  generation: number;
  launchCount: number;
  disconnectCount: number;
  launchFailureCount: number;
  nextLaunchDelayMs: number;
  launching: boolean;
  closing: boolean;
}

export class BrowserProcessManager {
  private browser: Browser | null = null;
  private launchPromise: Promise<Browser> | null = null;
  private launchOptions: LaunchOptions = {};
  private lifecycleGeneration = 0;
  private browserGeneration = 0;
  private launchCount = 0;
  private disconnectCount = 0;
  private launchFailureCount = 0;
  private nextLaunchAt = 0;
  private connectedAt = 0;
  private closing = false;
  private readonly disconnectCallbacks = new Set<BrowserCallback>();
  private readonly readyCallbacks = new Set<BrowserCallback>();

  constructor(private readonly launcher: BrowserLauncher = launchCamoucat) {}

  configure(options: LaunchOptions): void {
    this.launchOptions = { ...this.launchOptions, ...options };
  }

  async getBrowser(options?: LaunchOptions): Promise<Browser> {
    if (options) this.configure(options);
    if (this.browser?.isConnected()) return this.browser;
    if (this.launchPromise) return this.launchPromise;

    const lifecycleGeneration = this.lifecycleGeneration;
    const mergedOptions = mergeLaunchOptions(
      DEFAULT_LAUNCH_OPTIONS,
      this.launchOptions,
    );

    const launch = (async () => {
      const delay = Math.max(0, this.nextLaunchAt - Date.now());
      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      if (lifecycleGeneration !== this.lifecycleGeneration || this.closing) {
        throw new Error("Browser launch superseded by lifecycle operation");
      }

      let browser: Browser;
      try {
        browser = await this.launcher(mergedOptions);
      } catch (error) {
        this.launchFailureCount++;
        const baseDelay = Math.min(
          1000 * 2 ** (this.launchFailureCount - 1),
          16_000,
        );
        this.nextLaunchAt =
          Date.now() + baseDelay + Math.floor(Math.random() * baseDelay * 0.5);
        throw error;
      }

      if (lifecycleGeneration !== this.lifecycleGeneration || this.closing) {
        await browser.close().catch(() => {});
        throw new Error("Browser launch superseded by lifecycle operation");
      }

      this.browser = browser;
      this.browserGeneration++;
      this.launchCount++;
      this.nextLaunchAt = 0;
      this.connectedAt = Date.now();
      const generation = this.browserGeneration;
      browser.on("disconnected", () => {
        this.handleDisconnect(browser, generation);
      });

      for (const callback of this.readyCallbacks) {
        try {
          callback();
        } catch {
          // Listener failures must not affect browser ownership.
        }
      }
      return browser;
    })();

    this.launchPromise = launch;
    try {
      return await launch;
    } finally {
      if (this.launchPromise === launch) this.launchPromise = null;
    }
  }

  async close(): Promise<void> {
    this.lifecycleGeneration++;
    this.closing = true;
    const browser = this.browser;
    this.browser = null;

    try {
      if (browser) await browser.close();
      if (this.launchPromise) await this.launchPromise.catch(() => {});
    } finally {
      this.closing = false;
      this.launchFailureCount = 0;
      this.nextLaunchAt = 0;
    }
  }

  isConnected(): boolean {
    return !!this.browser?.isConnected();
  }

  onDisconnect(callback: BrowserCallback): () => void {
    this.disconnectCallbacks.add(callback);
    return () => this.disconnectCallbacks.delete(callback);
  }

  onReady(callback: BrowserCallback): () => void {
    this.readyCallbacks.add(callback);
    return () => this.readyCallbacks.delete(callback);
  }

  getStatus(): BrowserManagerStatus {
    return {
      connected: this.isConnected(),
      generation: this.browserGeneration,
      launchCount: this.launchCount,
      disconnectCount: this.disconnectCount,
      launchFailureCount: this.launchFailureCount,
      nextLaunchDelayMs: Math.max(0, this.nextLaunchAt - Date.now()),
      launching: this.launchPromise !== null,
      closing: this.closing,
    };
  }

  private handleDisconnect(browser: Browser, generation: number): void {
    if (browser !== this.browser || generation !== this.browserGeneration) {
      return;
    }

    this.browser = null;
    this.disconnectCount++;
    if (Date.now() - this.connectedAt < 60_000) {
      this.launchFailureCount++;
      const baseDelay = Math.min(
        1000 * 2 ** (this.launchFailureCount - 1),
        16_000,
      );
      this.nextLaunchAt =
        Date.now() + baseDelay + Math.floor(Math.random() * baseDelay * 0.5);
    } else {
      this.launchFailureCount = 0;
      this.nextLaunchAt = 0;
    }
    for (const callback of this.disconnectCallbacks) {
      try {
        callback();
      } catch {
        // Listener failures must not trigger additional browser launches.
      }
    }
  }
}

const browserManager = new BrowserProcessManager();

export async function launchBrowser(options?: LaunchOptions): Promise<Browser> {
  return launchCamoucat(mergeLaunchOptions(DEFAULT_LAUNCH_OPTIONS, options));
}

export async function createContext(
  browser: Browser,
  storageStatePath?: string,
  debugMeta?: DebugRegistrationMeta,
): Promise<BrowserContext> {
  const contextOptions: Parameters<Browser["newContext"]>[0] = {
    viewport: { width: 1366, height: 768 },
    locale: "id-ID",
    timezoneId: "Asia/Jakarta",
  };

  if (storageStatePath && existsSync(storageStatePath)) {
    contextOptions.storageState = storageStatePath;
  }
  const context = await browser.newContext(contextOptions);
  // tsx/esbuild keepNames injects `__name(...)` wrappers around helper
  // functions declared inside page.evaluate callbacks. Define a harmless
  // browser-side no-op so those callbacks work under `npm run dev` too.
  await context.addInitScript(
    "globalThis.__name = globalThis.__name || ((fn) => fn);",
  );
  registerDebugContext(context, debugMeta);
  return context;
}

export async function saveStorageState(
  context: BrowserContext,
  path: string,
): Promise<void> {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  await context.storageState({ path });
}

export function getStorageStatePath(
  instanceId: string,
  contextName: string = "default",
): string {
  const filename =
    contextName === "default"
      ? `${instanceId}.json`
      : `${instanceId}_${contextName}.json`;
  return resolve(getProjectRoot(), "session_data", filename);
}

export async function closeBrowser(browser: Browser): Promise<void> {
  await browser.close();
}

export async function closeContext(context: BrowserContext): Promise<void> {
  await context.close();
}

export function configureBrowserLaunchOptions(options: LaunchOptions): void {
  browserManager.configure(options);
}

export function getGlobalBrowser(options?: LaunchOptions): Promise<Browser> {
  return browserManager.getBrowser(options);
}

export function closeGlobalBrowser(): Promise<void> {
  return browserManager.close();
}

export async function recycleGlobalBrowser(): Promise<void> {
  await browserManager.close();
}

export function isGlobalBrowserConnected(): boolean {
  return browserManager.isConnected();
}

export function onBrowserDisconnect(callback: BrowserCallback): () => void {
  return browserManager.onDisconnect(callback);
}

export function onBrowserReady(callback: BrowserCallback): () => void {
  return browserManager.onReady(callback);
}

export function waitForBrowserReady(): Promise<Browser> {
  return browserManager.getBrowser();
}

export function getBrowserManagerStatus(): BrowserManagerStatus {
  return browserManager.getStatus();
}

export function isBrowserDisconnectError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const lowerMessage = message.toLowerCase();
  return [
    "browser has been closed",
    "browser disconnected",
    "target closed",
    "connection closed",
    "browser was disconnected",
  ].some((pattern) => lowerMessage.includes(pattern));
}

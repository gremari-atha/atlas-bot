/**
 * Read-only local debug observer for running browser pages.
 *
 * Enabled only when ATLAS_DEBUG_VIEW=1/true (optional ATLAS_DEBUG_PORT, default 9333).
 * Binds to 127.0.0.1 only, never sends input to pages, and never writes screenshots to disk.
 */

import http, {
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { BrowserContext, Page } from "playwright-core";

export interface DebugObserverLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface DebugRegistrationMeta {
  instanceId?: string;
  contextName?: string;
}

interface DebugPageRecord {
  id: string;
  page: Page | null;
  instanceId?: string;
  contextName?: string;
  createdAt: string;
  lastEventAt: string;
  url: string;
  title: string;
  closed: boolean;
}

interface DebugEvent {
  seq: number;
  ts: string;
  type: string;
  pageId?: string;
  instanceId?: string;
  contextName?: string;
  url?: string;
  message?: string;
  detail?: string;
}

const MAX_EVENTS = 600;
const MAX_PAGES = 80;
const SCREENSHOT_TIMEOUT_MS = 15000;
const EVALUATE_TIMEOUT_MS = 5000;

const pages = new Map<string, DebugPageRecord>();
const pageIds = new WeakMap<Page, string>();
const registeredContexts = new WeakSet<BrowserContext>();
const events: DebugEvent[] = [];

let eventSeq = 0;
let pageSeq = 0;
let server: Server | null = null;
let startPromise: Promise<void> | null = null;
let actualPort: number | null = null;
let startedAt: string | null = null;
let observerLogger: DebugObserverLogger | null = null;

function isTruthyFlag(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

export function isDebugObserverEnabled(): boolean {
  return isTruthyFlag(process.env.ATLAS_DEBUG_VIEW);
}

function requestedPort(): number {
  const raw = process.env.ATLAS_DEBUG_PORT;
  if (!raw) return 9333;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) return 9333;
  return parsed;
}

function logInfo(message: string): void {
  if (observerLogger) observerLogger.info(message);
  else console.log(message);
}

function logWarn(message: string): void {
  if (observerLogger) observerLogger.warn(message);
  else console.warn(message);
}

function recordEvent(event: Omit<DebugEvent, "seq" | "ts">): void {
  const now = new Date().toISOString();
  events.push({ seq: ++eventSeq, ts: now, ...event });
  if (events.length > MAX_EVENTS) {
    events.splice(0, events.length - MAX_EVENTS);
  }
}

function touch(record: DebugPageRecord): void {
  record.lastEventAt = new Date().toISOString();
}

function trimPages(): void {
  if (pages.size <= MAX_PAGES) return;
  for (const [id, record] of pages) {
    if (!record.closed) continue;
    pages.delete(id);
    if (pages.size <= MAX_PAGES) return;
  }
}

function mainFrameOf(page: Page): unknown {
  try {
    return page.mainFrame();
  } catch {
    return null;
  }
}

function registerPage(
  page: Page,
  context?: BrowserContext,
  meta: DebugRegistrationMeta = {},
): void {
  if (!pageIds.has(page)) {
    const id = `p${++pageSeq}`;
    pageIds.set(page, id);
    const now = new Date().toISOString();
    const record: DebugPageRecord = {
      id,
      page,
      instanceId: meta.instanceId,
      contextName: meta.contextName,
      createdAt: now,
      lastEventAt: now,
      url: "",
      title: "",
      closed: false,
    };
    try {
      record.url = page.url();
    } catch {}
    pages.set(id, record);
    trimPages();
    recordEvent({
      type: "page-created",
      pageId: id,
      instanceId: meta.instanceId,
      contextName: meta.contextName,
      url: record.url,
    });

    page.on("framenavigated", (frame) => {
      try {
        if (frame !== mainFrameOf(page)) return;
        record.url = frame.url();
        touch(record);
        recordEvent({
          type: "navigated",
          pageId: id,
          instanceId: meta.instanceId,
          contextName: meta.contextName,
          url: record.url,
        });
      } catch {}
    });

    page.on("close", () => {
      record.closed = true;
      // Drop the Playwright Page reference so closed task tabs cannot be
      // retained through the observer's page registry.
      record.page = null;
      touch(record);
      recordEvent({
        type: "page-closed",
        pageId: id,
        instanceId: meta.instanceId,
        contextName: meta.contextName,
        url: record.url,
      });
    });

    page.on("crash", () => {
      touch(record);
      recordEvent({
        type: "page-crashed",
        pageId: id,
        instanceId: meta.instanceId,
        contextName: meta.contextName,
        url: record.url,
      });
    });

    page.on("console", (msg) => {
      try {
        const type = msg.type();
        if (type !== "error" && type !== "warning") return;
        touch(record);
        recordEvent({
          type: `console-${type}`,
          pageId: id,
          instanceId: meta.instanceId,
          contextName: meta.contextName,
          url: record.url,
          message: msg.text().slice(0, 1200),
        });
      } catch {}
    });

    page.on("pageerror", (error) => {
      touch(record);
      recordEvent({
        type: "pageerror",
        pageId: id,
        instanceId: meta.instanceId,
        contextName: meta.contextName,
        url: record.url,
        message: (error?.message || String(error)).slice(0, 1200),
      });
    });

    page.on("dialog", (dialog) => {
      touch(record);
      recordEvent({
        type: "dialog",
        pageId: id,
        instanceId: meta.instanceId,
        contextName: meta.contextName,
        url: record.url,
        detail: dialog.type(),
        message: dialog.message().slice(0, 1200),
      });
    });
    return;
  }
  const existingId = pageIds.get(page);
  const existing = existingId ? pages.get(existingId) : undefined;
  if (existing && meta.instanceId) existing.instanceId = meta.instanceId;
  if (existing && meta.contextName) existing.contextName = meta.contextName;
}

export function registerDebugContext(
  context: BrowserContext,
  meta: DebugRegistrationMeta = {},
): void {
  if (!isDebugObserverEnabled()) return;
  void ensureStarted();
  if (registeredContexts.has(context)) return;
  registeredContexts.add(context);
  recordEvent({
    type: "context-created",
    instanceId: meta.instanceId,
    contextName: meta.contextName,
  });
  const trackPage = (page: Page) => registerPage(page, context, meta);
  context.on("page", trackPage);
  context.on("close", () => {
    recordEvent({
      type: "context-closed",
      instanceId: meta.instanceId,
      contextName: meta.contextName,
    });
  });
  try {
    for (const page of context.pages()) trackPage(page);
  } catch {}
}

async function ensureStarted(): Promise<void> {
  if (!isDebugObserverEnabled()) return;
  if (server) return;
  if (startPromise) return startPromise;
  startPromise = new Promise<void>((resolve) => {
    const srv = http.createServer((req, res) => {
      void handleRequest(req, res).catch((error: unknown) => {
        sendJson(res, 500, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    });
    server = srv;
    srv.on("error", (error) => {
      logWarn(
        `Debug observer gagal listen: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (server === srv) server = null;
      startPromise = null;
      actualPort = null;
      resolve();
    });
    srv.listen(requestedPort(), "127.0.0.1", () => {
      const address = srv.address() as AddressInfo | null;
      actualPort = address?.port ?? requestedPort();
      startedAt = new Date().toISOString();
      recordEvent({ type: "debug-started", detail: `port=${actualPort}` });
      logInfo(
        `Debug observer aktif (read-only): http://127.0.0.1:${actualPort}/`,
      );
      resolve();
    });
  });
  return startPromise;
}

export function startDebugObserver(
  logger?: DebugObserverLogger,
): Promise<void> {
  if (logger) observerLogger = logger;
  if (!isDebugObserverEnabled()) return Promise.resolve();
  return ensureStarted();
}

export function getDebugObserverUrl(): string | null {
  return actualPort ? `http://127.0.0.1:${actualPort}/` : null;
}

export async function stopDebugObserver(): Promise<void> {
  const srv = server;
  server = null;
  startPromise = null;
  actualPort = null;
  if (!srv) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    try {
      srv.close(done);
      (
        srv as Server & { closeAllConnections?: () => void }
      ).closeAllConnections?.();
      setTimeout(done, 1000).unref?.();
    } catch {
      done();
    }
  });
  recordEvent({ type: "debug-stopped" });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) return;
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label} timeout ${timeoutMs}ms`)),
      timeoutMs,
    );
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function findPage(id: string): DebugPageRecord | undefined {
  return pages.get(id);
}

interface PageSummary {
  id: string;
  instanceId?: string;
  contextName?: string;
  url: string;
  title: string;
  closed: boolean;
  createdAt: string;
  lastEventAt: string;
}

async function summarizePage(record: DebugPageRecord): Promise<PageSummary> {
  let url = record.url;
  let title = record.title;
  const page = record.page;
  const closed = record.closed || !page || page.isClosed();
  if (page && !closed) {
    try {
      url = page.url() || url;
      record.url = url;
    } catch {}
    try {
      title = await withTimeout(page.title(), 1000, "title");
      record.title = title;
    } catch {}
  }
  return {
    id: record.id,
    instanceId: record.instanceId,
    contextName: record.contextName,
    url,
    title,
    closed,
    createdAt: record.createdAt,
    lastEventAt: record.lastEventAt,
  };
}

function buildDomSnapshotScript(includeHtml: boolean): string {
  // Raw JS string: avoids tsx/esbuild keepNames injecting __name into evaluate().
  return `(() => {
  const WITH_HTML = ${includeHtml ? "true" : "false"};
  const g = globalThis;
  const doc = g.document;
  if (!doc) {
    return { url: g.location ? g.location.href : "", title: "", bodyText: "" };
  }
  const clean = (value) => String(value == null ? "" : value).replace(/\\s+/g, " ").trim();
  const visible = (el) => {
    if (!el) return false;
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    return Boolean((rect && (rect.width > 0 || rect.height > 0)) || el.offsetWidth || el.offsetHeight || (el.getClientRects && el.getClientRects().length));
  };
  const textOf = (el, max) => clean(el ? (el.innerText || el.textContent) : "").slice(0, max || 160);
  const classOf = (el) => {
    const cls = el ? el.className : "";
    return typeof cls === "string" ? cls.slice(0, 180) : "";
  };
  const inputs = Array.from(doc.querySelectorAll("input, textarea, select"))
    .filter(function (el) { return visible(el); })
    .slice(0, 80)
    .map(function (el) {
      const value = typeof el.value === "string" ? el.value : "";
      const entry = {
        tag: el.tagName,
        type: el.getAttribute("type") || "",
        name: el.getAttribute("name") || "",
        id: el.id || "",
        placeholder: el.getAttribute("placeholder") || "",
        ariaLabel: el.getAttribute("aria-label") || "",
        valueLength: value.length,
        disabled: Boolean(el.disabled),
        readOnly: Boolean(el.readOnly),
        visible: visible(el)
      };
      if (el.tagName === "SELECT") {
        const opt = el.options && el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null;
        entry.selectedText = clean(opt ? opt.textContent : "").slice(0, 120);
        entry.optionCount = el.options ? el.options.length : 0;
      }
      return entry;
    });
  const buttons = Array.from(doc.querySelectorAll("button, [role='button'], a"))
    .filter(function (el) { return visible(el); })
    .slice(0, 120)
    .map(function (el) {
      return {
        tag: el.tagName,
        text: textOf(el, 120),
        ariaLabel: el.getAttribute("aria-label") || "",
        type: el.getAttribute("type") || "",
        disabled: Boolean(el.disabled),
        href: (el.getAttribute("href") || "").slice(0, 240),
        className: classOf(el)
      };
    })
    .filter(function (item) { return item.text || item.ariaLabel || item.href; });
  const dialogNodes = Array.from(doc.querySelectorAll("#sfu-captcha-modal, #modal, .eds-modal__box, [role='dialog'], [role='alertdialog'], [class*='modal' i]"));
  const seenDialogs = new Set();
  const dialogs = [];
  for (const el of dialogNodes) {
    if (seenDialogs.has(el) || !visible(el)) continue;
    seenDialogs.add(el);
    dialogs.push({ tag: el.tagName, id: el.id || "", className: classOf(el), text: clean(el.innerText).slice(0, 500) });
    if (dialogs.length >= 25) break;
  }
  const alerts = Array.from(doc.querySelectorAll("[role='alert'], .shopee-alert"))
    .filter(function (el) { return visible(el); })
    .map(function (el) { return textOf(el, 300); })
    .filter(Boolean)
    .slice(0, 25);
  const iframes = Array.from(doc.querySelectorAll("iframe"))
    .map(function (el) {
      return { src: (el.getAttribute("src") || "").slice(0, 260), name: el.getAttribute("name") || "", visible: visible(el) };
    })
    .slice(0, 25);
  const captchaModal = doc.querySelector("#sfu-captcha-modal");
  const captcha = {
    modalOpen: Boolean(captchaModal && (captchaModal.offsetHeight > 0 || (captchaModal.classList && captchaModal.classList.contains("open")))),
    pathCaptcha: /\\/verify\\/captcha/.test((g.location && g.location.pathname) || "")
  };
  const active = doc.activeElement;
  return {
    url: (g.location && g.location.href) || "",
    title: doc.title || "",
    readyState: doc.readyState || "",
    viewport: { width: g.innerWidth || 0, height: g.innerHeight || 0, dpr: g.devicePixelRatio || 1 },
    scroll: { x: g.scrollX || 0, y: g.scrollY || 0 },
    activeElement: active ? { tag: active.tagName, id: active.id || "", placeholder: active.getAttribute ? (active.getAttribute("placeholder") || "") : "" } : null,
    bodyText: clean(doc.body ? doc.body.innerText : "").slice(0, 12000),
    inputs: inputs,
    buttons: buttons,
    dialogs: dialogs,
    alerts: alerts,
    iframes: iframes,
    captcha: captcha,
    html: WITH_HTML ? ((doc.documentElement && doc.documentElement.outerHTML) || "").slice(0, 200000) : undefined
  };
})()`;
}

async function captureDomSnapshot(
  record: DebugPageRecord,
  includeHtml: boolean,
): Promise<Record<string, unknown>> {
  const page = record.page;
  if (!page || record.closed || page.isClosed()) {
    throw Object.assign(new Error("page already closed"), { statusCode: 410 });
  }
  const snapshot = await withTimeout(
    page.evaluate(buildDomSnapshotScript(includeHtml)) as Promise<
      Record<string, unknown>
    >,
    EVALUATE_TIMEOUT_MS,
    "dom evaluate",
  ).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (/page.*closed|target.*closed/i.test(message)) {
      throw Object.assign(new Error("page already closed"), {
        statusCode: 410,
      });
    }
    throw error;
  });
  let frames: Array<{ url: string; name: string }> = [];
  try {
    frames = page.frames().map((frame) => ({
      url: frame.url().slice(0, 260),
      name: frame.name(),
    }));
  } catch {}
  return {
    capturedAt: new Date().toISOString(),
    pageId: record.id,
    instanceId: record.instanceId,
    contextName: record.contextName,
    frames,
    ...snapshot,
  };
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (req.method !== "GET") {
    sendJson(res, 405, { ok: false, error: "read-only observer; GET only" });
    return;
  }
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (url.pathname === "/" || url.pathname === "/index.html") {
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(VIEWER_HTML);
    return;
  }
  if (url.pathname === "/api/health") {
    sendJson(res, 200, {
      ok: true,
      enabled: true,
      readOnly: true,
      startedAt,
      port: actualPort,
      pagesAlive: [...pages.values()].filter(
        (p) => !p.closed && p.page !== null && !p.page.isClosed(),
      ).length,
      pagesTracked: pages.size,
      events: events.length,
    });
    return;
  }
  if (url.pathname === "/api/pages") {
    const includeClosed = url.searchParams.get("includeClosed") !== "0";
    const list: PageSummary[] = [];
    for (const record of pages.values()) {
      if (!includeClosed && record.closed) continue;
      list.push(await summarizePage(record));
    }
    list.sort((a, b) => {
      if (a.closed !== b.closed) return a.closed ? 1 : -1;
      return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
    });
    sendJson(res, 200, { pages: list, total: list.length });
    return;
  }
  if (url.pathname === "/api/events") {
    const limitRaw = Number.parseInt(
      url.searchParams.get("limit") || "100",
      10,
    );
    const limit = Number.isFinite(limitRaw)
      ? Math.max(1, Math.min(MAX_EVENTS, limitRaw))
      : 100;
    const pageId = url.searchParams.get("pageId") || undefined;
    const type = url.searchParams.get("type") || undefined;
    const filtered = events.filter(
      (event) =>
        (!pageId || event.pageId === pageId) && (!type || event.type === type),
    );
    sendJson(res, 200, {
      total: filtered.length,
      events: filtered.slice(-limit),
    });
    return;
  }
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] === "api" && parts[1] === "pages" && parts[2]) {
    const id = decodeURIComponent(parts[2]);
    const record = findPage(id);
    if (!record) {
      sendJson(res, 404, { ok: false, error: `page not found: ${id}` });
      return;
    }
    const action = parts[3] || "dom";
    if (action === "screenshot.jpg" || action === "screenshot.png") {
      const page = record.page;
      if (!page || record.closed || page.isClosed()) {
        sendJson(res, 410, { ok: false, error: "page already closed" });
        return;
      }
      const png = action === "screenshot.png";
      const qualityRaw = Number.parseInt(
        url.searchParams.get("quality") || "70",
        10,
      );
      const quality = Number.isFinite(qualityRaw)
        ? Math.max(20, Math.min(95, qualityRaw))
        : 70;
      try {
        const buffer = png
          ? await page.screenshot({
              type: "png",
              timeout: SCREENSHOT_TIMEOUT_MS,
            })
          : await page.screenshot({
              type: "jpeg",
              quality,
              timeout: SCREENSHOT_TIMEOUT_MS,
            });
        res.writeHead(200, {
          "content-type": png ? "image/png" : "image/jpeg",
          "cache-control": "no-store",
          "content-length": buffer.length,
        });
        res.end(buffer);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        sendJson(res, 503, {
          ok: false,
          error: `screenshot failed: ${message}`,
        });
      }
      return;
    }
    if (action === "dom") {
      const includeHtml = isTruthyFlag(
        url.searchParams.get("html") || undefined,
      );
      try {
        const snapshot = await captureDomSnapshot(record, includeHtml);
        sendJson(res, 200, { ok: true, ...snapshot });
      } catch (error) {
        const status =
          typeof (error as { statusCode?: unknown })?.statusCode === "number"
            ? ((error as { statusCode: number }).statusCode ?? 500)
            : 500;
        sendJson(res, status, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }
    sendJson(res, 404, { ok: false, error: "unknown page endpoint" });
    return;
  }
  sendJson(res, 404, { ok: false, error: "not found" });
}

const VIEWER_HTML = `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Atlas Bot Debug Observer (Read-only)</title>
<style>
:root{color-scheme:dark;--bg:#0b1020;--panel:#131a2e;--line:#2a365a;--text:#e8edf9;--muted:#93a0bd;--accent:#5b8cff;--ok:#39d98a;--bad:#ff6b6b}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
header{padding:10px 16px;background:var(--panel);border-bottom:1px solid var(--line);display:flex;flex-wrap:wrap;gap:10px 16px;align-items:center}
h1{font-size:14px;margin:0}
.pill{font-size:11px;border:1px solid var(--line);border-radius:999px;padding:4px 10px;color:var(--muted)}
.pill.ok{color:var(--ok);border-color:rgba(57,217,138,.35)}
select,button{background:#1a2340;color:var(--text);border:1px solid var(--line);border-radius:8px;padding:7px 10px;font-size:12px}
main{display:grid;grid-template-columns:minmax(0,2fr) minmax(320px,1fr);gap:12px;padding:12px}
@media(max-width:1100px){main{grid-template-columns:1fr}}
.card{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:10px;min-width:0}
.card h2{font-size:11px;text-transform:uppercase;letter-spacing:.4px;color:var(--muted);margin:0 0 8px}
#frame{display:block;max-width:100%;max-height:calc(100vh - 180px);width:auto;height:auto;background:#000;border-radius:6px;margin:0 auto}
pre{margin:0;white-space:pre-wrap;word-break:break-word;font-size:11px;line-height:1.45;max-height:360px;overflow:auto;color:#cfe0ff}
#events{max-height:300px}
.meta{font-size:11px;color:var(--muted);line-height:1.5;margin-top:8px}
</style>
</head>
<body>
<header>
<h1>🐾 Atlas Bot Debug Observer</h1>
<span class="pill ok">READ-ONLY — tanpa input ke bot</span>
<span class="pill" id="status">memuat...</span>
<select id="pageSelect" style="min-width:360px;max-width:100%"></select>
<button id="refreshBtn">Refresh daftar</button>
</header>
<main>
<section class="card">
<h2>Live screenshot (polling)</h2>
<img id="frame" alt="screenshot halaman bot" />
<div class="meta" id="frameMeta">Pilih halaman...</div>
</section>
<section class="card">
<h2>DOM / State halaman</h2>
<pre id="dom">-</pre>
</section>
<section class="card" style="grid-column:1/-1">
<h2>Event browser terbaru</h2>
<pre id="events">-</pre>
</section>
</main>
<script>
let pages = [];
let selectedId = new URLSearchParams(location.search).get("page") || "";
let frameBusy = false;
let lastDomAt = 0;
let lastEventsAt = 0;
function esc(s) { return String(s || "").replace(/[&<>]/g, function(c){ return c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&gt;"; }); }
function shortUrl(u) { try { const x = new URL(u); return x.hostname + x.pathname + x.search; } catch { return String(u || ""); } }
async function loadPages() {
  try {
    const res = await fetch("/api/pages", { cache: "no-store" });
    const data = await res.json();
    pages = data.pages || [];
    const select = document.getElementById("pageSelect");
    if (!selectedId || !pages.some(function(p){ return p.id === selectedId; })) {
      const alive = pages.find(function(p){ return !p.closed; });
      selectedId = alive ? alive.id : (pages[0] ? pages[0].id : "");
    }
    select.innerHTML = "";
    if (!pages.length) {
      const opt = document.createElement("option");
      opt.value = ""; opt.textContent = "(belum ada halaman)";
      select.appendChild(opt);
    } else {
      pages.forEach(function(p) {
        const opt = document.createElement("option");
        opt.value = p.id;
        opt.textContent = p.id + (p.closed ? " [closed]" : "") + " [" + (p.instanceId || "?") + "/" + (p.contextName || "?") + "] " + (p.title || "-") + " — " + shortUrl(p.url);
        if (p.id === selectedId) opt.selected = true;
        select.appendChild(opt);
      });
    }
    document.getElementById("status").textContent = "halaman aktif: " + pages.filter(function(p){ return !p.closed; }).length + " / " + pages.length;
  } catch (e) {
    document.getElementById("status").textContent = "error: " + (e && e.message ? e.message : e);
  }
}
document.getElementById("pageSelect").addEventListener("change", function(ev) {
  selectedId = ev.target.value;
  const u = new URL(location.href); u.searchParams.set("page", selectedId); history.replaceState(null, "", u);
  document.getElementById("frameMeta").textContent = "memuat " + selectedId + "...";
  lastDomAt = 0; lastEventsAt = 0;
});
document.getElementById("refreshBtn").addEventListener("click", loadPages);
async function refreshFrame() {
  if (!selectedId || frameBusy) return;
  const page = pages.find(function(p){ return p.id === selectedId; });
  if (page && page.closed) { document.getElementById("frameMeta").textContent = "halaman sudah ditutup"; return; }
  frameBusy = true;
  const started = Date.now();
  try {
    const res = await fetch("/api/pages/" + encodeURIComponent(selectedId) + "/screenshot.jpg?t=" + Date.now(), { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const blob = await res.blob();
    const img = document.getElementById("frame");
    const old = img.dataset.obj;
    if (old) URL.revokeObjectURL(old);
    const obj = URL.createObjectURL(blob);
    img.dataset.obj = obj; img.src = obj;
    document.getElementById("frameMeta").textContent = selectedId + " · " + (blob.size / 1024).toFixed(1) + " KB · " + (Date.now() - started) + " ms · " + shortUrl(page ? page.url : "");
  } catch (e) {
    document.getElementById("frameMeta").textContent = selectedId + " · gagal screenshot: " + (e && e.message ? e.message : e);
  } finally { frameBusy = false; }
}
async function refreshDom() {
  if (!selectedId) return;
  try {
    const res = await fetch("/api/pages/" + encodeURIComponent(selectedId) + "/dom", { cache: "no-store" });
    const data = await res.json();
    document.getElementById("dom").textContent = JSON.stringify(data, null, 2);
  } catch (e) { document.getElementById("dom").textContent = "error: " + (e && e.message ? e.message : e); }
}
async function refreshEvents() {
  try {
    const q = selectedId ? "?limit=80&pageId=" + encodeURIComponent(selectedId) : "?limit=80";
    const res = await fetch("/api/events" + q, { cache: "no-store" });
    const data = await res.json();
    document.getElementById("events").textContent = (data.events || []).map(function(ev) {
      return "[" + ev.ts.slice(11, 19) + "] " + ev.type + " " + (ev.pageId || "-") + " " + (ev.url || "") + (ev.message ? " :: " + ev.message : "") + (ev.detail ? " :: " + ev.detail : "");
    }).join("\\n");
  } catch (e) { document.getElementById("events").textContent = "error: " + (e && e.message ? e.message : e); }
}
async function frameLoop() {
  await refreshFrame();
  const now = Date.now();
  if (now - lastDomAt > 1500) { lastDomAt = now; await refreshDom(); }
  if (now - lastEventsAt > 1500) { lastEventsAt = now; await refreshEvents(); }
  setTimeout(frameLoop, 700);
}
async function pagesLoop() { await loadPages(); setTimeout(pagesLoop, 2000); }
pagesLoop();
frameLoop();
</script>
</body>
</html>`;

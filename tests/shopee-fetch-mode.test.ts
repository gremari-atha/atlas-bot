import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { BrowserContext, Page } from "playwright-core";
import { AttentionService } from "../src/core/AttentionService.js";
import { ConfigLoader } from "../src/core/ConfigLoader.js";
import { Database } from "../src/core/Database.js";
import { EventBus } from "../src/core/EventBus.js";
import type { Logger } from "../src/core/Logger.js";
import { PORTAL_SHOP_URL } from "../src/modules/shopee-subaccount/constants.js";
import { getOrder } from "../src/modules/shopee-subaccount/helpers/db.helper.js";
import {
  type FetchOrdersResult,
  type FetchSwitchResult,
  fetchSwitchShop,
  fetchToShipOrderIds,
  isZeroApiCode,
} from "../src/modules/shopee-subaccount/helpers/fetch.helper.js";
import {
  type ParsedShop,
  parseShopId,
} from "../src/modules/shopee-subaccount/helpers/shop.helper.js";
import { ShopeeSubaccountModule } from "../src/modules/shopee-subaccount/ShopeeSubaccountModule.js";
import {
  getFetchMode,
  getFetchReloadShopTimeMs,
  type ShopeeSubaccountConfig,
} from "../src/modules/shopee-subaccount/types/config.type.js";
import type { ModuleConfig } from "../src/types/config.type.js";

const logger = {
  child() {
    return logger;
  },
  debug() {},
  info() {},
  warn() {},
  error() {},
} as unknown as Logger;

function createConfigFile(extraModuleLines = ""): {
  directory: string;
  path: string;
} {
  const directory = mkdtempSync(join(tmpdir(), "atlas-bot-fetch-config-"));
  const configPath = join(directory, "config.toml");
  writeFileSync(
    configPath,
    `[app]
name = "test"
api_url = "https://example.test"
max_concurrent_tasks = 1
task_timeout_ms = 1000

[api]
api_key = "secret"

[connector]
enabled = false

[logger]
level = "error"

[[modules]]
module = "shopee-subaccount"
name = "shopee-1"
loginKey = "key"
password = "pass"
${extraModuleLines}
`,
  );
  return { directory, path: configPath };
}

test("fetch mode config defaults to false/300s and rejects invalid values", () => {
  const baseConfig = { loginKey: "key", password: "pass" };
  assert.equal(getFetchMode(baseConfig as ShopeeSubaccountConfig), false);
  assert.equal(
    getFetchReloadShopTimeMs(baseConfig as ShopeeSubaccountConfig),
    300_000,
  );
  assert.equal(
    getFetchReloadShopTimeMs({
      ...baseConfig,
      fetch_mode: true,
      fetch_reload_shop_time: 15,
    } as ShopeeSubaccountConfig),
    15_000,
  );

  const valid = createConfigFile(
    "fetch_mode = true\nfetch_reload_shop_time = 12",
  );
  try {
    const loaded = new ConfigLoader(valid.path).load();
    assert.equal(loaded.modules[0].fetch_mode, true);
    assert.equal(loaded.modules[0].fetch_reload_shop_time, 12);
  } finally {
    rmSync(valid.directory, { recursive: true, force: true });
  }

  const invalidMode = createConfigFile('fetch_mode = "yes"');
  try {
    assert.throws(
      () => new ConfigLoader(invalidMode.path).load(),
      /fetch_mode must be a boolean/,
    );
  } finally {
    rmSync(invalidMode.directory, { recursive: true, force: true });
  }

  for (const value of ["0", "-1", '"10"']) {
    const invalidTime = createConfigFile(`fetch_reload_shop_time = ${value}`);
    try {
      assert.throws(
        () => new ConfigLoader(invalidTime.path).load(),
        /fetch_reload_shop_time must be a finite number greater than 0/,
      );
    } finally {
      rmSync(invalidTime.directory, { recursive: true, force: true });
    }
  }
});

test("shop id parsing accepts positive data-row-key ids and rejects invalid values", () => {
  assert.equal(parseShopId("1885488842"), 1885488842);
  assert.equal(parseShopId(" 1584643708 "), 1584643708);
  assert.equal(parseShopId(""), null);
  assert.equal(parseShopId("abc"), null);
  assert.equal(parseShopId("0"), null);
  assert.equal(parseShopId("-10"), null);
  assert.equal(parseShopId(null), null);
});

function jsonResponse(status: number, body: unknown) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
  };
}

function evaluatingPage(): Page {
  return {
    evaluate: async (fn: any, arg: any) => fn(arg),
  } as unknown as Page;
}

test("fetch switch validates target identity and never returns signatures or tokens", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; init: any }> = [];
  try {
    globalThis.fetch = (async (input: any, init: any) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.includes("/get_sig/")) {
        return jsonResponse(200, {
          code: 0,
          url: "https://seller.shopee.co.id/?sig=super-secret-sig",
        });
      }
      if (url.includes("/login/sig/")) {
        assert.equal(JSON.parse(init.body).sig, "super-secret-sig");
        return jsonResponse(200, {
          errcode: "0",
          shopid: 1885488842,
          username: "saustartarus",
          sub_account_token: "never-return-this",
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    const result = await fetchSwitchShop(
      evaluatingPage(),
      1885488842,
      "saustartarus",
    );
    assert.deepEqual(result, {
      ok: true,
      shopId: "1885488842",
      username: "saustartarus",
    });
    assert.equal(JSON.stringify(result).includes("super-secret-sig"), false);
    assert.equal(JSON.stringify(result).includes("never-return-this"), false);
    assert.equal(calls.length, 2);

    globalThis.fetch = (async (input: any) => {
      const url = String(input);
      if (url.includes("/get_sig/")) {
        return jsonResponse(200, {
          code: "0",
          url: "https://seller.shopee.co.id/?sig=abc",
        });
      }
      return jsonResponse(403, {
        errcode: 2,
        message: "token not found",
      });
    }) as typeof fetch;
    const expired = await fetchSwitchShop(
      evaluatingPage(),
      1885488842,
      "saustartarus",
    );
    assert.deepEqual(expired, {
      ok: false,
      stage: "login_sig",
      status: 403,
      code: "2",
      error: "token not found",
    });

    globalThis.fetch = (async (input: any) => {
      const url = String(input);
      if (url.includes("/get_sig/")) {
        return jsonResponse(200, {
          code: 0,
          url: "https://seller.shopee.co.id/?sig=abc",
        });
      }
      return jsonResponse(200, {
        errcode: 0,
        shopid: 1584643708,
        username: "saustartarus",
      });
    }) as typeof fetch;
    const mismatch = await fetchSwitchShop(
      evaluatingPage(),
      1885488842,
      "saustartarus",
    );
    assert.equal(mismatch.ok, false);
    if (!mismatch.ok) {
      assert.equal(mismatch.stage, "login_sig");
      assert.match(mismatch.error, /shopid/);
    }
    assert.equal(isZeroApiCode(0), true);
    assert.equal(isZeroApiCode("0"), true);
    assert.equal(isZeroApiCode("2"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fetch to-ship orders follows pagination and surfaces token-not-found errors", async () => {
  const originalFetch = globalThis.fetch;
  const bodies: any[] = [];
  try {
    let call = 0;
    globalThis.fetch = (async (_input: any, init: any) => {
      bodies.push(JSON.parse(init.body));
      call++;
      if (call === 1) {
        return jsonResponse(200, {
          code: 0,
          data: {
            index_list: [{ order_id: 101 }, { order_id: "102" }],
            pagination: { total: 3, page_number: 1, page_size: 2 },
          },
        });
      }
      return jsonResponse(200, {
        code: 0,
        data: {
          index_list: [{ order_id: 103 }, { order_id: 102 }],
          pagination: { total: 3, page_number: 2, page_size: 2 },
        },
      });
    }) as typeof fetch;

    const result = await fetchToShipOrderIds(evaluatingPage());
    assert.deepEqual(result, { ok: true, orderIds: ["101", "102", "103"] });
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0].order_list_tab, 300);
    assert.equal(bodies[0].filter.order_to_ship_status, 1);
    assert.equal(bodies[0].pagination.page_number, 1);
    assert.equal(bodies[1].pagination.page_number, 2);
    assert.equal(bodies[1].pagination.from_page_number, 2);

    globalThis.fetch = (async () =>
      jsonResponse(403, {
        errcode: 2,
        message: "token not found",
      })) as typeof fetch;
    const expired = await fetchToShipOrderIds(evaluatingPage());
    assert.deepEqual(expired, {
      ok: false,
      stage: "order_list",
      status: 403,
      code: "2",
      error: "token not found",
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

class FakeFetchPage {
  currentUrl = "about:blank";
  reloadCalls = 0;

  isClosed(): boolean {
    return false;
  }

  url(): string {
    return this.currentUrl;
  }

  async reload(): Promise<void> {
    this.reloadCalls++;
  }

  async waitForLoadState(): Promise<void> {}

  getByRole(): any {
    const locator: any = {
      filter() {
        return locator;
      },
      isVisible: async () => false,
    };
    return locator;
  }

  getByText(): any {
    return this.getByRole();
  }
}

class FetchModeTestModule extends ShopeeSubaccountModule {
  readonly fakePage = new FakeFetchPage();
  shops: ParsedShop[] = [
    {
      shopName: "SausTartar_us",
      shopUsername: "saustartarus",
      shopId: 1885488842,
    },
    {
      shopName: "bluepink.str",
      shopUsername: "bluepinkstore",
      shopId: 1584643708,
    },
    {
      shopName: "redpink.str",
      shopUsername: "redpink.str",
      shopId: 1519156528,
    },
  ];
  switchCalls: Array<{ shopId: number; username: string }> = [];
  switchQueue: FetchSwitchResult[] = [];
  orderFetchCalls = 0;
  orderQueue: FetchOrdersResult[] = [];
  visitCalls: string[] = [];
  savedSessions = 0;
  failSaveSession = false;
  loginCalls = 0;
  loginCounted = 0;
  loginRecoveryNeeded = false;
  tableReady = true;
  guardCalls = 0;
  portalReloadedByVisit = false;

  constructor(db: Database, config: Partial<ModuleConfig> = {}) {
    const eventBus = new EventBus();
    const attention = new AttentionService(eventBus, logger);
    const instanceId = "shopee-1";
    const deps = {
      db,
      logger,
      eventBus,
      taskManager: {
        enqueueTask: (task: any) => {
          if (
            task.type === "processOrder" &&
            task.payload?.orderId &&
            task.payload?.shopUsername
          ) {
            db.run(
              `UPDATE shopee_subaccount_orders
                 SET status = 'success', taskId = ?, updatedAt = ?
               WHERE module_instance_id = ? AND orderId = ?`,
              [
                task.id ?? "task",
                new Date().toISOString(),
                instanceId,
                task.payload.orderId,
              ],
            );
          }
          return task.id ?? `task-${Date.now()}`;
        },
        getTaskSignal: () => undefined,
        pauseInstance: () => () => {},
      } as never,
      apiBaseUrl: "https://example.test",
      authCredentials: { apiKey: "key" },
      attention,
    };
    const fullConfig: ModuleConfig = {
      module: "shopee-subaccount",
      name: "shopee-1",
      loginKey: "bluepink:main",
      password: "secret",
      live_assist_enabled: false,
      ...config,
    };
    super(deps, "shopee-1", fullConfig);
    (this as any).orderPage = this.fakePage;
  }

  markPortalLoadedNow(): void {
    (this as any).lastFetchPortalLoadedAt = Date.now();
  }

  get fallbackRemaining(): number {
    return (this as any).fetchFallbackRemainingCycles;
  }

  get probeDue(): boolean {
    return (this as any).fetchProbeDue;
  }

  async runDiscovery(signal: AbortSignal): Promise<void> {
    await this.runOrderDiscovery(signal);
  }

  protected override async getOrCreateContext(): Promise<BrowserContext> {
    return {} as BrowserContext;
  }

  protected override async ensureLoggedInBeforePortal(): Promise<void> {
    this.fakePage.currentUrl = PORTAL_SHOP_URL;
  }

  protected override async navigateWithLogin(
    _page: Page,
    url: string,
  ): Promise<void> {
    this.fakePage.currentUrl = url;
  }

  protected override async ensurePortalTable(): Promise<boolean> {
    return this.tableReady;
  }

  protected override async checkFetchPortalLoggedOut(): Promise<boolean> {
    return this.loginRecoveryNeeded;
  }

  protected override async guardPageAfterNavigation(
    _page: Page,
    _phaseLabel: string,
    destinationUrl: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    this.guardCalls++;
    if (this.loginRecoveryNeeded) {
      this.loginRecoveryNeeded = false;
      await this.ensureAuthenticated(signal);
      this.fakePage.currentUrl = destinationUrl;
      return true;
    }
    return false;
  }

  protected override async ensureAuthenticated(): Promise<void> {
    this.loginCalls++;
    (this as any).loginSuccessCount++;
  }

  protected override async syncPortalShops(): Promise<ParsedShop[]> {
    return this.shops;
  }

  protected override async fetchSwitchToShop(
    _page: Page,
    shopId: number,
    shopUsername: string,
  ): Promise<FetchSwitchResult> {
    this.switchCalls.push({ shopId, username: shopUsername });
    const queued = this.switchQueue.shift();
    if (queued) return queued;
    return { ok: true, shopId: String(shopId), username: shopUsername };
  }

  protected override async fetchShopOrderIds(): Promise<FetchOrdersResult> {
    this.orderFetchCalls++;
    const queued = this.orderQueue.shift();
    if (queued) return queued;
    return { ok: true, orderIds: [] };
  }

  protected override fetchRetryBackoffMs(): number {
    return 0;
  }

  protected override async visitShopForOrders(
    _page: Page,
    shopUsername: string,
  ): Promise<void> {
    this.visitCalls.push(shopUsername);
    if (this.portalReloadedByVisit) {
      this.fakePage.currentUrl =
        "https://seller.shopee.co.id/portal/sale/order?type=toship";
    }
  }

  override async saveSession(): Promise<void> {
    if (this.failSaveSession) throw new Error("save failed");
    this.savedSessions++;
  }
}

async function createModule(
  config: Partial<ModuleConfig> = {},
): Promise<{ db: Database; module: FetchModeTestModule }> {
  const db = new Database(":memory:");
  db.initSystemTables();
  const module = new FetchModeTestModule(db, config);
  await module.setupSchema();
  return { db, module };
}

test("fetch mode switches all shops and fetches orders without UI redirect, saving after portal reload", async () => {
  const { db, module } = await createModule({
    fetch_mode: true,
    fetch_reload_shop_time: 10,
  });
  try {
    module.orderQueue.push({ ok: true, orderIds: ["1001"] });
    await module.runDiscovery(new AbortController().signal);
    assert.deepEqual(module.switchCalls, [
      { shopId: 1885488842, username: "saustartarus" },
      { shopId: 1584643708, username: "bluepinkstore" },
      { shopId: 1519156528, username: "redpink.str" },
    ]);
    assert.equal(module.orderFetchCalls, 3);
    assert.deepEqual(module.visitCalls, []);
    assert.equal(module.savedSessions, 1);
    assert.equal(module.fakePage.currentUrl, PORTAL_SHOP_URL);
    assert.equal(getOrder(db, "shopee-1", "1001")?.status, "success");

    // Before the reload interval elapses, no reload/save occurs.
    await module.runDiscovery(new AbortController().signal);
    assert.equal(module.fakePage.reloadCalls, 0);
    assert.equal(module.savedSessions, 1);

    // Once the interval elapses the main tab reloads and saves session.
    (module as any).lastFetchPortalLoadedAt = Date.now() - 11_000;
    await module.runDiscovery(new AbortController().signal);
    assert.equal(module.fakePage.reloadCalls, 1);
    assert.equal(module.savedSessions, 2);
    assert.equal(module.fakePage.currentUrl, PORTAL_SHOP_URL);
  } finally {
    db.close();
  }
});

test("fetch reload save failure is logged as warning and does not stop discovery", async () => {
  const { db, module } = await createModule({
    fetch_mode: true,
    fetch_reload_shop_time: 10,
  });
  try {
    module.fakePage.currentUrl = PORTAL_SHOP_URL;
    module.markPortalLoadedNow();
    (module as any).lastFetchPortalLoadedAt = Date.now() - 11_000;
    module.failSaveSession = true;
    await module.runDiscovery(new AbortController().signal);
    assert.equal(module.fakePage.reloadCalls, 1);
    assert.equal(module.switchCalls.length, 3);
  } finally {
    db.close();
  }
});

test("non-fetch mode keeps redirect flow and saves session after one complete shop cycle", async () => {
  const { db, module } = await createModule({ fetch_mode: false });
  try {
    await module.runDiscovery(new AbortController().signal);
    assert.deepEqual(module.visitCalls, [
      "saustartarus",
      "bluepinkstore",
      "redpink.str",
    ]);
    assert.equal(module.switchCalls.length, 0);
    assert.equal(module.savedSessions, 1);
  } finally {
    db.close();
  }
});

test("logged-out fetch reload triggers login, retries current shop, and recovers without fallback", async () => {
  const { db, module } = await createModule({
    fetch_mode: true,
    fetch_reload_shop_time: 300,
  });
  try {
    module.shops = module.shops.slice(0, 1);
    module.fakePage.currentUrl = PORTAL_SHOP_URL;
    module.markPortalLoadedNow();
    module.loginRecoveryNeeded = true;
    module.switchQueue.push(
      {
        ok: false,
        stage: "get_sig",
        status: 403,
        code: "2",
        error: "token not found",
      },
      {
        ok: true,
        shopId: "1885488842",
        username: "saustartarus",
      },
    );
    await module.runDiscovery(new AbortController().signal);
    assert.equal(module.loginCalls, 1);
    assert.equal(module.fakePage.reloadCalls, 1);
    assert.equal(module.switchCalls.length, 2);
    assert.equal(module.orderFetchCalls, 1);
    assert.deepEqual(module.visitCalls, []);
    assert.equal(module.fallbackRemaining, 0);
    assert.equal(module.savedSessions, 1);
  } finally {
    db.close();
  }
});

test("fetch failure while logged in retries 3 times, falls back for 5 full cycles, then probes fetch again", async () => {
  const { db, module } = await createModule({
    fetch_mode: true,
    fetch_reload_shop_time: 300,
  });
  try {
    module.fakePage.currentUrl = PORTAL_SHOP_URL;
    module.markPortalLoadedNow();
    const failure: FetchSwitchResult = {
      ok: false,
      stage: "order_list",
      status: 403,
      code: "2",
      error: "token not found",
    };
    for (let i = 0; i < 4; i++) module.switchQueue.push(failure);

    // Initial failure (1 call) + 3 retries = 4 fetch calls, each preceded by
    // reload; then the current and remaining shops use redirect UI.
    await module.runDiscovery(new AbortController().signal);
    assert.equal(module.switchCalls.length, 4);
    assert.equal(module.fakePage.reloadCalls, 4);
    assert.deepEqual(module.visitCalls, [
      "saustartarus",
      "bluepinkstore",
      "redpink.str",
    ]);
    assert.equal(module.fallbackRemaining, 5);
    // Mid-cycle entry is a partial cycle: it does not decrement fallback.
    assert.equal(module.visitCalls.length, 3);

    // Five complete redirect cycles (3 shops each = 15 switches), no fetch.
    for (let cycle = 1; cycle <= 5; cycle++) {
      module.visitCalls = [];
      await module.runDiscovery(new AbortController().signal);
      assert.equal(module.switchCalls.length, 4);
      assert.equal(module.visitCalls.length, 3);
      assert.equal(module.fallbackRemaining, 5 - cycle);
    }
    assert.equal(module.probeDue, true);

    // Next cycle probes fetch for the first shop. If the probe succeeds,
    // all shops return to fetch mode and no redirect UI is used.
    module.visitCalls = [];
    await module.runDiscovery(new AbortController().signal);
    assert.equal(module.switchCalls.length, 4 + 3);
    assert.equal(module.orderFetchCalls, 3);
    assert.deepEqual(module.visitCalls, []);
    assert.equal(module.fallbackRemaining, 0);
    assert.equal(module.probeDue, false);
  } finally {
    db.close();
  }
});

test("failed fetch probe resets fallback counter to 5 full cycles", async () => {
  const { db, module } = await createModule({
    fetch_mode: true,
    fetch_reload_shop_time: 300,
  });
  try {
    module.fakePage.currentUrl = PORTAL_SHOP_URL;
    module.markPortalLoadedNow();
    const failure: FetchSwitchResult = {
      ok: false,
      stage: "get_sig",
      status: 500,
      error: "temporary error",
    };
    for (let i = 0; i < 4; i++) module.switchQueue.push(failure);
    await module.runDiscovery(new AbortController().signal);
    assert.equal(module.fallbackRemaining, 5);
    for (let cycle = 1; cycle <= 5; cycle++) {
      await module.runDiscovery(new AbortController().signal);
    }
    assert.equal(module.fallbackRemaining, 0);
    assert.equal(module.probeDue, true);

    // Probe fails (1 call + 3 retries), falling back again for current shop.
    module.visitCalls = [];
    for (let i = 0; i < 4; i++) module.switchQueue.push(failure);
    await module.runDiscovery(new AbortController().signal);
    assert.equal(module.switchCalls.length, 4 + 4);
    assert.deepEqual(module.visitCalls, [
      "saustartarus",
      "bluepinkstore",
      "redpink.str",
    ]);
    assert.equal(module.fallbackRemaining, 5);
    assert.equal(module.probeDue, false);
  } finally {
    db.close();
  }
});

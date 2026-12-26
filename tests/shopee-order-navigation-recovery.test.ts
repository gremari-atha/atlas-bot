import assert from "node:assert/strict";
import test from "node:test";
import type { BrowserContext, Page } from "playwright-core";
import { AttentionService } from "../src/core/AttentionService.js";
import { Database } from "../src/core/Database.js";
import { EventBus } from "../src/core/EventBus.js";
import type { Logger } from "../src/core/Logger.js";
import {
  claimQueuedOrdersForShop,
  getOrder,
  setSuspendedState,
  upsertDiscoveredOrder,
} from "../src/modules/shopee-subaccount/helpers/db.helper.js";
import {
  isAbortedNavigationError,
  isTransientNavigationError,
} from "../src/modules/shopee-subaccount/helpers/navigation.helper.js";
import { assertCurrentShopOrThrow } from "../src/modules/shopee-subaccount/helpers/order.helper.js";
import { ShopeeSubaccountModule } from "../src/modules/shopee-subaccount/ShopeeSubaccountModule.js";
import type { ModuleConfig } from "../src/types/config.type.js";
import type { Task } from "../src/types/task.type.js";

const logger = {
  child() {
    return logger;
  },
  debug() {},
  info() {},
  warn() {},
  error() {},
} as unknown as Logger;

function createFakePage(gotoImpl?: (url: string) => Promise<void>) {
  const locator: any = {
    filter() {
      return locator;
    },
    getByRole() {
      return locator;
    },
  };
  const page: any = {
    closed: false,
    setDefaultTimeout() {},
    async addLocatorHandler() {},
    getByRole() {
      return locator;
    },
    getByText() {
      return locator;
    },
    isClosed() {
      return page.closed;
    },
    async close() {
      page.closed = true;
    },
    url() {
      return "about:blank";
    },
    async goto(url: string) {
      if (gotoImpl) return gotoImpl(url);
    },
    async waitForLoadState() {},
  };
  return page as Page & { closed: boolean };
}

function createFakeContext(page: Page): BrowserContext {
  return {
    async route() {},
    async newPage() {
      return page;
    },
  } as unknown as BrowserContext;
}

class RecoveryTestModule extends ShopeeSubaccountModule {
  prepareCalls = 0;
  onPrepare?: (call: number) => Promise<void>;

  constructor(
    deps: any,
    config: Partial<ModuleConfig> = {},
    private readonly fakeContext: BrowserContext = createFakeContext(
      createFakePage(),
    ),
  ) {
    super(deps, "shopee-1", {
      module: "shopee-subaccount",
      name: "shopee-1",
      loginKey: "bluepink:main",
      password: "secret",
      live_assist_enabled: false,
      ...config,
    });
  }

  protected override async getOrCreateContext(): Promise<BrowserContext> {
    return this.fakeContext;
  }

  protected override navigationRetryDelayMs(): number {
    return 0;
  }

  protected override orderProcessingRetryDelayMs(): number {
    return 0;
  }

  protected override async prepareOrderPage(
    page: Page,
    orderId: string,
    shopUsername: string,
    phaseLabel: string,
    signal: AbortSignal,
  ): Promise<void> {
    this.prepareCalls++;
    if (this.onPrepare) {
      await this.onPrepare(this.prepareCalls);
      return;
    }
    await super.prepareOrderPage(
      page,
      orderId,
      shopUsername,
      phaseLabel,
      signal,
    );
  }

  async runSafeGoto(
    page: Page,
    url: string,
    signal: AbortSignal,
  ): Promise<void> {
    await this.safeGoto(page, url, signal);
  }

  async runCompleteShopDiscovery(
    shopUsername: string,
    shopName: string,
    orderIds: string[],
    signal: AbortSignal,
  ): Promise<void> {
    await (this as any).completeShopDiscovery(
      shopUsername,
      shopName,
      orderIds,
      signal,
    );
  }
}

function createDeps(db: Database, enqueueTask?: (task: any) => string) {
  const eventBus = new EventBus();
  const attention = new AttentionService(eventBus, logger);
  return {
    db,
    logger,
    eventBus,
    taskManager: {
      enqueueTask:
        enqueueTask ??
        ((task: any) => {
          return task.id ?? `task-${Date.now()}`;
        }),
      getTaskSignal: () => undefined,
      pauseInstance: () => () => {},
    } as never,
    apiBaseUrl: "https://example.test",
    authCredentials: { apiKey: "key" },
    attention,
  };
}

function enqueueOrderForTask(
  db: Database,
  orderId: string,
  shopUsername: string,
): Task {
  upsertDiscoveredOrder(db, "shopee-1", {
    orderId,
    shopUsername,
    shopName: shopUsername,
  });
  const claimed = claimQueuedOrdersForShop(
    db,
    "shopee-1",
    shopUsername,
    () => {},
  );
  assert.equal(claimed.length, 1);
  return makeTask(orderId, shopUsername, claimed[0].taskId as string);
}

function makeTask(
  orderId: string,
  shopUsername: string,
  taskId = "task-1",
): Task {
  const controller = new AbortController();
  return {
    id: taskId,
    moduleInstanceId: "shopee-1",
    type: "processOrder",
    source: "INTERNAL",
    payload: {
      orderId,
      shopUsername,
      shopName: shopUsername,
    },
    status: "RUNNING",
    executeAt: new Date(),
    createdAt: new Date(),
    maxRetries: 3,
    retryCount: 0,
    signal: controller.signal,
  } as Task;
}

test("transient navigation errors are classified without treating generic errors as retryable", () => {
  assert.equal(
    isTransientNavigationError(
      new Error(
        'page.goto: NS_ERROR_FAILURE Call log: - navigating to "https://seller.shopee.co.id/portal/sale/order/1", waiting until "domcontentloaded"',
      ),
    ),
    true,
  );
  assert.equal(
    isTransientNavigationError(new Error("page.goto: NS_ERROR_NET_RESET")),
    true,
  );
  assert.equal(
    isTransientNavigationError(new Error("net::ERR_CONNECTION_RESET")),
    true,
  );
  assert.equal(
    isAbortedNavigationError(new Error("page.goto: NS_BINDING_ABORTED")),
    true,
  );
  assert.equal(isTransientNavigationError(new Error("boom")), false);
  assert.equal(
    isAbortedNavigationError(new Error("page.goto: NS_ERROR_FAILURE")),
    false,
  );
});

function createAccountInfoPage(state: {
  visible: boolean;
  name: string;
  fullText: string;
  onVisibleCheck?: () => void;
}) {
  return {
    locator(selector: string) {
      const locator = {
        first() {
          return locator;
        },
        async isVisible() {
          if (selector === ".account-info") {
            state.onVisibleCheck?.();
            return state.visible;
          }
          return false;
        },
        async textContent() {
          if (selector === ".account-info .subaccount-name") {
            return state.name;
          }
          if (selector === ".account-info") {
            return state.fullText;
          }
          return "";
        },
      };
      return locator;
    },
  } as unknown as Page;
}

test("assertCurrentShopOrThrow waits for account info to re-render before matching", async () => {
  const state = {
    visible: false,
    name: "",
    fullText: "",
    checks: 0,
    onVisibleCheck: () => {
      state.checks++;
      if (state.checks >= 3) {
        state.visible = true;
        state.name = "redpink.str";
        state.fullText = "redpink.str bluepink:main";
      }
    },
  };
  const page = createAccountInfoPage(state);
  await assertCurrentShopOrThrow(page, "redpink.str", {
    timeoutMs: 2_000,
  });
  assert.ok(state.checks >= 3);

  const wrongShop = createAccountInfoPage({
    visible: true,
    name: "saustartarus",
    fullText: "saustartarus bluepink:main",
  });
  await assert.rejects(
    assertCurrentShopOrThrow(wrongShop, "redpink.str", { timeoutMs: 100 }),
    /Toko aktif "saustartarus" tidak cocok dengan redpink\.str/,
  );

  const unknownShop = createAccountInfoPage({
    visible: false,
    name: "",
    fullText: "",
  });
  const started = Date.now();
  await assert.rejects(
    assertCurrentShopOrThrow(unknownShop, "redpink.str", {
      timeoutMs: 300,
    }),
    /Toko aktif "tidak diketahui" tidak cocok dengan redpink\.str/,
  );
  assert.ok(Date.now() - started >= 250);
});

test("safeGoto retries transient NS_ERROR_FAILURE once and does not retry generic errors", async () => {
  const db = new Database(":memory:");
  db.initSystemTables();
  try {
    const page = createFakePage();
    const module = new RecoveryTestModule(
      createDeps(db),
      {},
      createFakeContext(page),
    );
    let calls = 0;
    (page as any).goto = async () => {
      calls++;
      if (calls === 1) {
        throw new Error(
          'page.goto: NS_ERROR_FAILURE Call log: - navigating to "https://seller.shopee.co.id/", waiting until "domcontentloaded"',
        );
      }
    };
    await module.runSafeGoto(
      page,
      "https://seller.shopee.co.id/",
      new AbortController().signal,
    );
    assert.equal(calls, 2);

    let genericCalls = 0;
    (page as any).goto = async () => {
      genericCalls++;
      throw new Error("boom");
    };
    await assert.rejects(
      module.runSafeGoto(
        page,
        "https://seller.shopee.co.id/",
        new AbortController().signal,
      ),
      /boom/,
    );
    assert.equal(genericCalls, 1);
  } finally {
    db.close();
  }
});

test("processOrder retries prepareOrderPage navigation failures before marking the order failed", async () => {
  const db = new Database(":memory:");
  db.initSystemTables();
  try {
    const page = createFakePage(async (url) => {
      throw new Error(
        `page.goto: NS_ERROR_FAILURE Call log: - navigating to "${url}", waiting until "domcontentloaded"`,
      );
    });
    const module = new RecoveryTestModule(
      createDeps(db),
      {},
      createFakeContext(page),
    );
    await module.setupSchema();
    const task = enqueueOrderForTask(db, "251807252253500", "redpink.str");
    let gotoCalls = 0;
    const originalGoto = (page as any).goto;
    (page as any).goto = async (url: string) => {
      gotoCalls++;
      return originalGoto(url);
    };

    await assert.rejects(module.processOrder(task), /NS_ERROR_FAILURE/);
    assert.equal(gotoCalls, 6);
    const order = getOrder(db, "shopee-1", "251807252253500");
    assert.equal(order?.status, "failed");
    assert.match(order?.error ?? "", /NS_ERROR_FAILURE/);
  } finally {
    db.close();
  }
});

test("processOrder keeps order processing while fallback runs and marks failed afterwards", async () => {
  const db = new Database(":memory:");
  db.initSystemTables();
  try {
    const page = createFakePage();
    const module = new RecoveryTestModule(
      createDeps(db),
      { message_fallback: "fallback" },
      createFakeContext(page),
    );
    await module.setupSchema();
    const task = enqueueOrderForTask(db, "order-fallback", "redpink.str");
    const statusDuringFallback: Array<string | undefined> = [];
    module.onPrepare = async (call) => {
      if (call <= 3) {
        throw new Error("processing failed");
      }
      statusDuringFallback.push(
        getOrder(db, "shopee-1", "order-fallback")?.status,
      );
      throw new Error("fallback navigation failed");
    };

    await assert.rejects(module.processOrder(task), /processing failed/);
    assert.equal(module.prepareCalls, 4);
    assert.deepEqual(statusDuringFallback, ["processing"]);
    assert.equal(getOrder(db, "shopee-1", "order-fallback")?.status, "failed");
  } finally {
    db.close();
  }
});

test("module init logs persisted suspend mode after restart", async () => {
  const db = new Database(":memory:");
  db.initSystemTables();
  try {
    const warnMessages: string[] = [];
    const captureLogger = {
      child() {
        return captureLogger;
      },
      debug() {},
      info() {},
      warn(message: string) {
        warnMessages.push(String(message));
      },
      error() {},
    } as unknown as Logger;
    const module = new RecoveryTestModule(
      { ...createDeps(db), logger: captureLogger },
      {},
    );
    await module.setupSchema();
    setSuspendedState(db, "shopee-1", "login_failed");
    await module.init();
    assert.equal(
      warnMessages.some(
        (message) =>
          message.includes("mode suspend") && message.includes("login_failed"),
      ),
      true,
    );
    assert.equal(module.isSuspended(), true);
  } finally {
    db.close();
  }
});

test("completeShopDiscovery waits for processOrder task terminal even after order status is failed", async () => {
  const db = new Database(":memory:");
  db.initSystemTables();
  try {
    let releaseTask: (() => void) | null = null;
    const deps = createDeps(db, (task: any) => {
      const taskId = task.id ?? "task-1";
      db.run(
        `INSERT INTO sys_tasks (id, module_instance_id, type, status)
         VALUES (?, 'shopee-1', ?, 'RUNNING')`,
        [taskId, task.type],
      );
      db.run(
        `UPDATE shopee_subaccount_orders
            SET status = 'failed', taskId = ?, updatedAt = ?
          WHERE module_instance_id = 'shopee-1' AND orderId = ?`,
        [taskId, new Date().toISOString(), task.payload.orderId],
      );
      releaseTask = () => {
        db.run("UPDATE sys_tasks SET status = 'FAILED' WHERE id = ?", [taskId]);
      };
      return taskId;
    });
    const module = new RecoveryTestModule(deps, {});
    await module.setupSchema();
    const started = Date.now();
    const completion = module.runCompleteShopDiscovery(
      "redpink.str",
      "redpink.str",
      ["order-lease"],
      new AbortController().signal,
    );
    setTimeout(() => releaseTask?.(), 50);
    await completion;
    const elapsed = Date.now() - started;
    assert.ok(
      elapsed >= 400,
      `expected wait for running task, elapsed ${elapsed}ms`,
    );
    assert.equal(getOrder(db, "shopee-1", "order-lease")?.status, "failed");
    const task = db.get<{ status: string }>(
      "SELECT status FROM sys_tasks WHERE module_instance_id = 'shopee-1'",
    );
    assert.equal(task?.status, "FAILED");
  } finally {
    db.close();
  }
});

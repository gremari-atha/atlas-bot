import assert from "node:assert/strict";
import test from "node:test";
import { AttentionService } from "../src/core/AttentionService.js";
import { Database } from "../src/core/Database.js";
import { EventBus } from "../src/core/EventBus.js";
import type { Logger } from "../src/core/Logger.js";
import { ShopeeSubaccountModule } from "../src/modules/shopee-subaccount/ShopeeSubaccountModule.js";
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

interface FakePageOptions {
  loginFormVisible?: boolean;
  loggedIn?: boolean;
  dialogVisible?: boolean;
  portalUrl?: string;
  loginUrl?: string;
}

class FakeNavigationPage {
  currentUrl = "about:blank";
  gotoUrls: string[] = [];
  languageClicks = 0;
  loginFormVisible: boolean;
  loggedIn: boolean;
  dialogVisible: boolean;
  appContentVisible: boolean;
  portalUrl: string;
  loginUrl: string;

  constructor(options: FakePageOptions = {}) {
    this.loginFormVisible = options.loginFormVisible ?? true;
    this.loggedIn = options.loggedIn ?? false;
    this.dialogVisible = options.dialogVisible ?? true;
    this.appContentVisible = options.loggedIn ?? false;
    this.portalUrl =
      options.portalUrl ?? "https://seller.shopee.co.id/portal/shop";
    this.loginUrl =
      options.loginUrl ??
      "https://accounts.shopee.co.id/seller/login?next=https%3A%2F%2Fseller.shopee.co.id%2Fportal%2Fshop";
  }

  async goto(url: string) {
    this.gotoUrls.push(url);
    if (!this.loggedIn && url.includes("/portal/shop")) {
      // Simulates /portal/shop redirecting to the login page.
      this.currentUrl = this.loginUrl;
      return;
    }
    if (!this.loggedIn) {
      this.currentUrl = this.loginUrl;
      return;
    }
    this.currentUrl = url;
    this.appContentVisible = true;
  }

  async waitForLoadState() {}

  isClosed() {
    return false;
  }

  url() {
    return this.currentUrl;
  }

  frames() {
    return [];
  }

  async evaluate(fn: (...args: any[]) => any) {
    const source = String(fn);
    if (source.includes("sfu-captcha-modal")) return false;
    if (source.includes("table tbody tr")) return this.appContentVisible;
    return false;
  }

  locator(selector: string) {
    const page = this;
    const locator = {
      first() {
        return locator;
      },
      last() {
        return locator;
      },
      filter() {
        return locator;
      },
      async isVisible() {
        if (selector === ".account-info") return page.loggedIn;
        if (
          selector.includes("shopee-input__input") ||
          selector === "button.login-btn"
        ) {
          return page.loginFormVisible;
        }
        if (selector.includes("otp-resend")) return false;
        if (selector.includes("button, a")) return page.loginFormVisible;
        return false;
      },
      async textContent() {
        return "";
      },
    };
    return locator;
  }

  getByRole(role: string) {
    const page = this;
    if (role === "dialog") {
      const modal = {
        filter() {
          return modal;
        },
        async isVisible() {
          return page.dialogVisible;
        },
        getByRole() {
          return {
            async click() {
              page.dialogVisible = false;
              page.languageClicks++;
            },
          };
        },
        locator() {
          return modal;
        },
        async waitFor() {},
      };
      return modal;
    }
    return {
      first: () => ({
        async isVisible() {
          return false;
        },
      }),
    };
  }

  getByText() {
    const dummy = { first: () => dummy };
    return dummy;
  }
}

class TestNavigationModule extends ShopeeSubaccountModule {
  loginCalls = 0;
  loginUrlOverride = "";

  protected override async loginBackoffMs(): number {
    return 0;
  }

  protected override async ensureAuthenticated(): Promise<void> {
    this.loginCalls++;
    const page = (this as any).fakePage as FakeNavigationPage;
    page.loggedIn = true;
    page.loginFormVisible = false;
    page.appContentVisible = true;
    page.dialogVisible = false;
  }

  async checkLoginBeforePortal(page: never, signal: AbortSignal) {
    (this as any).fakePage = page;
    await this.ensureLoggedInBeforePortal(page, signal);
  }

  async navigate(
    page: never,
    url: string,
    phaseLabel: string,
    signal: AbortSignal,
  ) {
    (this as any).fakePage = page;
    await this.navigateWithLogin(page, url, phaseLabel, signal);
  }

  async guard(
    page: never,
    phaseLabel: string,
    destinationUrl: string,
    signal: AbortSignal,
  ) {
    (this as any).fakePage = page;
    return this.guardPageAfterNavigation(
      page,
      phaseLabel,
      destinationUrl,
      signal,
    );
  }

  setOrderPage(page: unknown) {
    (this as any).orderPage = page;
  }
}

function createModule() {
  const db = new Database(":memory:");
  db.initSystemTables();
  const eventBus = new EventBus();
  const attention = new AttentionService(eventBus, logger);
  const deps = {
    db,
    logger,
    eventBus,
    taskManager: {
      enqueueTask: () => "task",
      getTaskSignal: () => undefined,
      pauseInstance: () => () => {},
    } as never,
    apiBaseUrl: "https://example.test",
    authCredentials: { apiKey: "key" },
    attention,
  };
  const config: ModuleConfig = {
    module: "shopee-subaccount",
    name: "shopee-1",
    loginKey: "bluepink:main",
    password: "secret",
    live_assist_enabled: false,
  };
  return {
    db,
    module: new TestNavigationModule(deps, "shopee-1", config),
  };
}

test("order discovery checks login at Seller Center root and selects Bahasa Indonesia before /portal/shop", async () => {
  const { db, module } = createModule();
  try {
    await module.setupSchema();
    const page = new FakeNavigationPage({
      loginFormVisible: true,
      loggedIn: false,
      dialogVisible: true,
    });
    const signal = new AbortController().signal;
    await module.checkLoginBeforePortal(page as never, signal);

    assert.equal(page.gotoUrls[0], "https://seller.shopee.co.id/");
    assert.equal(page.languageClicks, 1);
    assert.equal(module.loginCalls, 1);
    assert.equal(page.loggedIn, true);
    assert.equal(
      page.gotoUrls[page.gotoUrls.length - 1],
      "https://seller.shopee.co.id/",
    );
  } finally {
    db.close();
  }
});

test("navigateWithLogin detects a delayed /portal/shop redirect to login and retries after login", async () => {
  const { db, module } = createModule();
  try {
    await module.setupSchema();
    const page = new FakeNavigationPage({
      loginFormVisible: false,
      loggedIn: false,
      dialogVisible: true,
    });
    const signal = new AbortController().signal;
    await module.navigate(
      page as never,
      "https://seller.shopee.co.id/portal/shop",
      "order-discovery:portal",
      signal,
    );
    assert.equal(module.loginCalls, 1);
    assert.equal(page.loggedIn, true);
    assert.equal(
      page.gotoUrls.filter((url) => url.includes("/portal/shop")).length,
      2,
    );
    assert.equal(page.currentUrl, "https://seller.shopee.co.id/portal/shop");
  } finally {
    db.close();
  }
});

test("non-processing tab never starts a second login when processing tab is already authenticated", async () => {
  const { db, module } = createModule();
  try {
    await module.setupSchema();
    const orderPage = new FakeNavigationPage({
      loginFormVisible: false,
      loggedIn: true,
      dialogVisible: false,
    });
    module.setOrderPage(orderPage);
    const chatPage = new FakeNavigationPage({
      loginFormVisible: true,
      loggedIn: false,
      dialogVisible: true,
    });
    chatPage.currentUrl = chatPage.loginUrl;
    const signal = new AbortController().signal;

    const handled = await module.guard(
      chatPage as never,
      "auto-reply:session-check",
      "https://seller.shopee.co.id/webchat",
      signal,
    );

    assert.equal(handled, true);
    assert.equal(module.loginCalls, 0);
    assert.equal(chatPage.languageClicks, 1);
    assert.equal(
      chatPage.gotoUrls[chatPage.gotoUrls.length - 1],
      "https://seller.shopee.co.id/webchat",
    );
  } finally {
    db.close();
  }
});

test("guardPageAfterNavigation re-logins when a page redirects to login (logged out), then returns to destination", async () => {
  const { db, module } = createModule();
  try {
    await module.setupSchema();
    const page = new FakeNavigationPage({
      loginFormVisible: true,
      loggedIn: false,
      dialogVisible: true,
    });
    page.currentUrl = page.loginUrl;
    const signal = new AbortController().signal;
    const handled = await module.guard(
      page as never,
      "order-discovery:bluepinkstore:order-list",
      "https://seller.shopee.co.id/portal/sale/order?type=toship",
      signal,
    );
    assert.equal(handled, true);
    assert.equal(module.loginCalls, 1);
    assert.equal(page.languageClicks, 1);
    assert.equal(
      page.currentUrl,
      "https://seller.shopee.co.id/portal/sale/order?type=toship",
    );
  } finally {
    db.close();
  }
});

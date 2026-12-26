import assert from "node:assert/strict";
import test from "node:test";
import type { BrowserContext, Page } from "playwright-core";
import { AttentionService } from "../src/core/AttentionService.js";
import { Database } from "../src/core/Database.js";
import { EventBus } from "../src/core/EventBus.js";
import type { Logger } from "../src/core/Logger.js";
import { waitAndSelectLanguage } from "../src/modules/shopee-subaccount/helpers/language-selector.helper.js";
import {
  isLoginPageVisible,
  readLoginOutcomeSnapshot,
} from "../src/modules/shopee-subaccount/helpers/login.helper.js";
import {
  classifyLoginOutcome,
  classifyOtpSubmissionSnapshot,
} from "../src/modules/shopee-subaccount/locators/login.js";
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

type FakePage = Page & {
  closeCalls: number;
  closed: boolean;
};

function makeFakePage(): FakePage {
  const page = {
    closed: false,
    closeCalls: 0,
    isClosed() {
      return page.closed;
    },
    async close() {
      page.closeCalls++;
      page.closed = true;
    },
    url() {
      return "https://seller.shopee.co.id/";
    },
  };
  return page as unknown as FakePage;
}

function makeModule(instanceId = "shopee-1") {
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
    name: instanceId,
    loginKey: "bluepink:main",
    password: "secret",
    live_assist_enabled: false,
  };
  return { db, deps, config };
}

class OwnershipLoginModule extends ShopeeSubaccountModule {
  attempts = 0;
  createCalls = 0;
  attemptedPages: Page[] = [];
  finishAttempt: (() => void) | null = null;

  protected override async loginBackoffMs(): Promise<number> {
    return 0;
  }

  protected override async getOrCreateContext(): Promise<BrowserContext> {
    return {} as BrowserContext;
  }

  protected override async createLoginPage(): Promise<Page> {
    this.createCalls++;
    return makeFakePage();
  }

  override async saveSession(): Promise<void> {}

  protected override async performLoginAttempt(page: Page): Promise<void> {
    this.attempts++;
    this.attemptedPages.push(page);
    await new Promise<void>((resolve) => {
      this.finishAttempt = resolve;
    });
  }

  async login(signal: AbortSignal): Promise<void> {
    await this.ensureAuthenticated(signal);
  }

  getOrderPage(): Page | null {
    return (this as unknown as { orderPage: Page | null }).orderPage;
  }

  setOrderPage(page: Page): void {
    (this as unknown as { orderPage: Page | null }).orderPage = page;
  }
}

test("OTP submission waits while OTP page is still visible and only fails on new alert", () => {
  const base = {
    url: "https://account.seller.shopee.com/signin/oauth/identifier",
    accountInfoVisible: false,
    otpInputVisible: true,
    alertText: null as string | null,
    captchaModalVisible: false,
  };
  assert.equal(classifyOtpSubmissionSnapshot(null, base, true), "pending");
  assert.equal(
    classifyOtpSubmissionSnapshot(
      null,
      {
        ...base,
        alertText:
          "Verifikasi gagal. Mohon masukan OTP yang telah dikirimkan ke email-mu",
      },
      true,
    ),
    "otp",
  );
  assert.equal(
    classifyOtpSubmissionSnapshot(
      "Verifikasi gagal. Mohon masukan OTP yang telah dikirimkan ke email-mu",
      {
        ...base,
        alertText:
          "Verifikasi gagal. Mohon masukan OTP yang telah dikirimkan ke email-mu",
      },
      false,
    ),
    "pending",
  );
  assert.equal(
    classifyOtpSubmissionSnapshot(
      "Verifikasi gagal. Mohon masukan OTP yang telah dikirimkan ke email-mu",
      {
        ...base,
        alertText:
          "Verifikasi gagal. Mohon masukan OTP yang telah dikirimkan ke email-mu",
      },
      true,
    ),
    "otp",
  );
  assert.equal(
    classifyOtpSubmissionSnapshot(
      null,
      { ...base, accountInfoVisible: true, otpInputVisible: false },
      true,
    ),
    "success",
  );
  assert.equal(
    classifyOtpSubmissionSnapshot(
      null,
      { ...base, captchaModalVisible: true },
      true,
    ),
    "captcha",
  );
  assert.equal(
    classifyOtpSubmissionSnapshot(
      null,
      { ...base, alertText: "Akun atau Password salah, silakan coba lagi" },
      true,
    ),
    "invalid_credentials",
  );
});

test("waitAndSelectLanguage waits for a delayed dialog and clicks Bahasa Indonesia", async () => {
  const started = Date.now();
  const visibleAt = started + 250;
  let clicked = 0;
  let removed = false;
  const modal = {
    filter() {
      return modal;
    },
    async isVisible() {
      return !removed && Date.now() >= visibleAt;
    },
    getByRole() {
      return {
        async click() {
          clicked++;
          removed = true;
        },
      };
    },
    async waitFor() {},
  };
  const page = {
    getByRole(role: string) {
      if (role === "dialog") return modal;
      if (role === "button") {
        return { async click() {} };
      }
      throw new Error(`Unexpected role ${role}`);
    },
    getByText() {
      return {};
    },
  };
  const selected = await waitAndSelectLanguage(page as never, 1500);
  assert.equal(selected, true);
  assert.equal(clicked, 1);

  const missingModal = {
    filter() {
      return missingModal;
    },
    async isVisible() {
      return false;
    },
    getByRole() {
      return { async click() {} };
    },
    async waitFor() {},
  };
  const deadline = Date.now();
  const missingPage = {
    getByRole(role: string) {
      if (role === "dialog") return missingModal;
      if (role === "button") return { async click() {} };
      throw new Error(`Unexpected role ${role}`);
    },
    getByText: () => ({}),
  };
  const selectedMissing = await waitAndSelectLanguage(
    missingPage as never,
    120,
  );
  assert.equal(selectedMissing, false);
  assert.ok(Date.now() - deadline >= 100);
});

test("generic shopee text input on an order page is not misdetected as login/OTP", async () => {
  const page = {
    url: () => "https://seller.shopee.co.id/portal/sale/order/251778199205697",
    async evaluate() {
      return false;
    },
    locator(selector: string) {
      const locator = {
        first: () => locator,
        last: () => locator,
        filter: () => locator,
        async isVisible() {
          return selector.includes("shopee-input__input");
        },
        async textContent() {
          return "";
        },
      };
      return locator;
    },
  };

  assert.equal(await isLoginPageVisible(page as never), false);
});

test("login snapshot does not treat generic username input as OTP prompt", async () => {
  const page = {
    url: () => "https://account.seller.shopee.com/signin/oauth/identifier",
    async evaluate() {
      return false;
    },
    locator(selector: string) {
      const locator = {
        first: () => locator,
        last: () => locator,
        filter: () => locator,
        async isVisible() {
          return selector.includes("shopee-input__input");
        },
        async textContent() {
          return "";
        },
      };
      return locator;
    },
  };

  const snapshot = await readLoginOutcomeSnapshot(page as never);
  assert.equal(snapshot.otpInputVisible, false);
  assert.equal(classifyLoginOutcome(snapshot), "pending");

  const otpPage = {
    ...page,
    locator(selector: string) {
      const locator = {
        first: () => locator,
        last: () => locator,
        filter: () => locator,
        async isVisible() {
          return selector.includes(
            "sla_placeholder_verification_code_simplify",
          );
        },
        async textContent() {
          return "";
        },
      };
      return locator;
    },
  };
  const otpSnapshot = await readLoginOutcomeSnapshot(otpPage as never);
  assert.equal(otpSnapshot.otpInputVisible, true);
  assert.equal(classifyLoginOutcome(otpSnapshot), "otp");
});

test("module stop cancels an active OTP request and clears it from AttentionService memory", async () => {
  const { db, deps, config } = makeModule();
  const module = new OwnershipLoginModule(deps, "shopee-1", config);
  try {
    await module.setupSchema();
    await module.init();
    const request = deps.attention.create({
      kind: "otp",
      moduleInstanceId: "shopee-1",
      prompt: "Masukkan OTP",
    });
    (
      module as unknown as { activeOtpRequestId: string | null }
    ).activeOtpRequestId = request.id;
    assert.deepEqual(deps.attention.getActiveIds(), [request.id]);

    await module.stop();

    assert.equal(deps.attention.get(request.id), undefined);
    assert.deepEqual(deps.attention.getActiveIds(), []);
  } finally {
    db.close();
  }
});

test("single-flight login reuses order processing tab and never closes it", async () => {
  const { db, deps, config } = makeModule();
  const module = new OwnershipLoginModule(deps, "shopee-1", config);
  try {
    await module.setupSchema();
    const existing = makeFakePage();
    module.setOrderPage(existing);
    const controller = new AbortController();
    const first = module.login(controller.signal);
    const second = module.login(controller.signal);
    while (module.attempts === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(module.attempts, 1);
    assert.equal(module.createCalls, 0);
    assert.equal(module.attemptedPages[0], existing);
    module.finishAttempt?.();
    await Promise.all([first, second]);
    assert.equal(module.attempts, 1);
    assert.equal(module.createCalls, 0);
    assert.equal(module.getOrderPage(), existing);
    assert.equal(existing.closeCalls, 0);
    assert.equal(existing.isClosed(), false);
  } finally {
    db.close();
  }
});

test("login without an existing page creates exactly one order tab and keeps it open", async () => {
  const { db, deps, config } = makeModule();
  const module = new OwnershipLoginModule(deps, "shopee-1", config);
  try {
    await module.setupSchema();
    const controller = new AbortController();
    const first = module.login(controller.signal);
    const second = module.login(controller.signal);
    while (module.attempts === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(module.createCalls, 1);
    module.finishAttempt?.();
    await Promise.all([first, second]);
    const page = module.getOrderPage();
    assert.ok(page);
    assert.equal(module.createCalls, 1);
    assert.equal(module.attemptedPages[0], page);
    assert.equal((page as FakePage).closeCalls, 0);
    assert.equal(page.isClosed(), false);
  } finally {
    db.close();
  }
});

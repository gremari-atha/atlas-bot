import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AttentionService } from "../src/core/AttentionService.js";
import { Database } from "../src/core/Database.js";
import { EventBus } from "../src/core/EventBus.js";
import type { Logger } from "../src/core/Logger.js";
import {
  CredentialInvalidError,
  LoginCycleFailedError,
  LoginSuspendedError,
} from "../src/modules/shopee-subaccount/errors.js";
import {
  canSendAutoReply,
  getOrder,
  getRuntimeState,
  markMissingShopFollowUpsFailed,
  markMissingShopOrdersFailed,
  saveChatReply,
  scheduleFollowUp,
  setSuspendedState,
  syncShops,
  upsertDiscoveredOrder,
} from "../src/modules/shopee-subaccount/helpers/db.helper.js";
import {
  classifyLoginOutcome,
  classifyLoginUrl,
  evaluateOtpAttempt,
  getLoginSubaccountButton,
  getLoginSubmitButton,
  getOtpInput,
  getOtpResendButton,
  getSubaccountLoginInput,
  getSubaccountPasswordInput,
  isAccountInfoMatching,
  isInvalidCredentialMessage,
  isOtpErrorMessage,
  LOGIN_ACCOUNT_SELECTOR,
  LOGIN_PASSWORD_SELECTOR,
  LOGIN_SUBMIT_SELECTOR,
  OTP_INPUT_SELECTOR,
  parseOtpResendSeconds,
  shouldResolveManualLogin,
} from "../src/modules/shopee-subaccount/locators/login.js";
import { ShopeeSubaccountModule } from "../src/modules/shopee-subaccount/ShopeeSubaccountModule.js";
import type { ModuleConfig } from "../src/types/config.type.js";

function createLogger(): Logger {
  const logger = {
    child() {
      return logger;
    },
    debug() {},
    info() {},
    warn() {},
    error() {},
  };
  return logger as unknown as Logger;
}

function createHarness() {
  const directory = mkdtempSync(join(tmpdir(), "atlas-shopee-subaccount-"));
  const db = new Database(join(directory, "database.sqlite"));
  db.initSystemTables();
  const eventBus = new EventBus();
  const logger = createLogger();
  const attention = new AttentionService(eventBus, logger);
  attention.setConnected(true);
  const taskManager = {
    enqueueTask: () => "task-id",
    getTaskSignal: () => undefined,
  };
  const deps = {
    db,
    logger,
    eventBus,
    taskManager: taskManager as never,
    apiBaseUrl: "https://example.test",
    authCredentials: { apiKey: "key" },
    attention,
  };
  return {
    directory,
    db,
    eventBus,
    attention,
    deps,
    cleanup() {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

function baseConfig(overrides: Record<string, unknown> = {}): ModuleConfig {
  return {
    module: "shopee-subaccount",
    name: "shopee-1",
    loginKey: "bluepink:main",
    password: "secret-1",
    otp_timeout_seconds: 300,
    max_login_attempts: 3,
    ...overrides,
  };
}

class TestLoginModule extends ShopeeSubaccountModule {
  attempts = 0;
  mode: "success" | "credential" | "cycle" = "success";

  protected override loginBackoffMs(): number {
    return 0;
  }

  protected override async getOrCreateContext(): Promise<never> {
    return {} as never;
  }

  protected override async createLoginPage(): Promise<never> {
    return { isClosed: () => true, close: async () => {} } as never;
  }

  override async saveSession(): Promise<void> {}

  protected override async performLoginAttempt(): Promise<void> {
    this.attempts++;
    if (this.mode === "credential") {
      throw new CredentialInvalidError(
        "Akun atau Password salah, silakan coba lagi",
      );
    }
    if (this.mode === "cycle") {
      throw new LoginCycleFailedError("OTP timeout");
    }
  }

  async login(signal: AbortSignal): Promise<void> {
    await this.ensureAuthenticated(signal);
  }
}

test("login selectors stay language independent for raw i18n keys", () => {
  assert.match(
    LOGIN_ACCOUNT_SELECTOR,
    /input\.shopee-input__input\[type="text"\]/,
  );
  assert.match(LOGIN_ACCOUNT_SELECTOR, /sla_login_placeholder_account/);
  assert.match(
    LOGIN_PASSWORD_SELECTOR,
    /input\.shopee-input__input\[type="password"\]/,
  );
  assert.match(LOGIN_SUBMIT_SELECTOR, /button\.login-btn/);
  assert.match(
    OTP_INPUT_SELECTOR,
    /sla_placeholder_verification_code_simplify/,
  );

  // The locators build against the stable selectors and do not require one locale.
  const calls: string[] = [];
  const fakeLocator = (selector: string) => ({
    selector,
    first: () => fakeLocator(selector),
    last: () => fakeLocator(selector),
    filter: () => fakeLocator(selector),
  });
  const fakePage = {
    locator(selector: string) {
      calls.push(selector);
      return fakeLocator(selector);
    },
    getByRole() {
      return { first: () => fakeLocator("role") };
    },
  } as never;
  getSubaccountLoginInput(fakePage);
  getSubaccountPasswordInput(fakePage);
  getLoginSubmitButton(fakePage);
  getOtpInput(fakePage);
  getOtpResendButton(fakePage);
  getLoginSubaccountButton(fakePage);
  assert.ok(calls.some((selector) => selector.includes("shopee-input__input")));
  assert.ok(calls.includes("button.otp-resend"));
});

test("login outcome classifier and OTP helpers cover invalid credentials, matching, resend and race decisions", () => {
  assert.equal(
    classifyLoginOutcome({
      url: "https://account.seller.shopee.com/signin/oauth/identifier",
      accountInfoVisible: false,
      otpInputVisible: false,
      alertText: "Akun atau Password salah, silakan coba lagi",
      captchaModalVisible: false,
    }),
    "invalid_credentials",
  );
  assert.equal(
    classifyLoginOutcome({
      url: "https://account.seller.shopee.com/signin/oauth/identifier",
      accountInfoVisible: false,
      otpInputVisible: true,
      alertText: null,
      captchaModalVisible: false,
    }),
    "otp",
  );
  assert.equal(
    classifyLoginOutcome({
      url: "https://seller.shopee.co.id/verify/captcha?next=x",
      accountInfoVisible: false,
      otpInputVisible: false,
      alertText: null,
      captchaModalVisible: false,
    }),
    "captcha",
  );
  assert.equal(
    classifyLoginOutcome({
      url: "https://seller.shopee.co.id/",
      accountInfoVisible: true,
      otpInputVisible: false,
      alertText: null,
      captchaModalVisible: false,
    }),
    "success",
  );
  assert.equal(
    classifyLoginUrl(
      "https://accounts.shopee.co.id/seller/login?next=https%3A%2F%2Fseller.shopee.co.id",
    ),
    true,
  );
  assert.equal(
    classifyLoginUrl("https://seller.shopee.co.id/webchat/conversations"),
    false,
  );

  assert.equal(
    isAccountInfoMatching("bluepinkstore bluepink:main", "bluepinkstore"),
    true,
  );
  assert.equal(
    isAccountInfoMatching("saustartarus bluepink:main", "bluepinkstore"),
    false,
  );
  assert.equal(
    isInvalidCredentialMessage("Akun atau Password salah, silakan coba lagi"),
    true,
  );
  assert.equal(
    isOtpErrorMessage(
      "Verifikasi gagal. Mohon masukan OTP yang telah dikirimkan ke email-mu",
    ),
    true,
  );
  assert.equal(parseOtpResendSeconds("KIRIM ULANG (59)"), 59);
  assert.equal(parseOtpResendSeconds("sla_actions_resend (12)"), 12);
  assert.equal(parseOtpResendSeconds("KIRIM ULANG"), 0);

  assert.deepEqual(evaluateOtpAttempt(0, null), {
    nextAttempt: 1,
    exhausted: false,
    lastError: "Verifikasi OTP gagal",
  });
  assert.deepEqual(evaluateOtpAttempt(2, "OTP salah"), {
    nextAttempt: 3,
    exhausted: true,
    lastError: "OTP salah",
  });
  // Manual login wins only when no dashboard submission is in flight and not settled.
  assert.equal(
    shouldResolveManualLogin({
      settled: false,
      dashboardInFlight: false,
      accountInfoVisible: true,
    }),
    true,
  );
  assert.equal(
    shouldResolveManualLogin({
      settled: false,
      dashboardInFlight: true,
      accountInfoVisible: true,
    }),
    false,
  );
  assert.equal(
    shouldResolveManualLogin({
      settled: true,
      dashboardInFlight: false,
      accountInfoVisible: true,
    }),
    false,
  );
});

test("registry sync, order deduplication, follow-up idempotency and chat cooldown per shop", async () => {
  const harness = createHarness();
  try {
    const { db } = harness;
    const instanceId = "shopee-1";
    const schemaModule = new TestLoginModule(
      harness.deps,
      instanceId,
      baseConfig(),
    );
    await schemaModule.setupSchema();
    const first = syncShops(db, instanceId, [
      { shopUsername: "saustartarus", shopName: "SausTartar_us" },
      { shopUsername: "bluepinkstore", shopName: "bluepink.str" },
    ]);
    assert.equal(first.listed.length, 2);

    assert.equal(
      upsertDiscoveredOrder(db, instanceId, {
        orderId: "251673593248127",
        shopUsername: "bluepinkstore",
        shopName: "bluepink.str",
      }),
      true,
    );
    assert.equal(
      upsertDiscoveredOrder(db, instanceId, {
        orderId: "251673593248127",
        shopUsername: "bluepinkstore",
        shopName: "bluepink.str",
      }),
      false,
    );
    assert.equal(getOrder(db, instanceId, "251673593248127")?.status, "queued");

    const dueAt = "2026-12-23T10:00:00.000Z";
    assert.equal(
      scheduleFollowUp(db, instanceId, {
        orderId: "251673593248127",
        shopUsername: "bluepinkstore",
        shopName: "bluepink.str",
        dueAt,
      }),
      true,
    );
    assert.equal(
      scheduleFollowUp(db, instanceId, {
        orderId: "251673593248127",
        shopUsername: "bluepinkstore",
        shopName: "bluepink.str",
        dueAt,
      }),
      false,
    );

    const now = Date.parse("2026-12-23T10:00:00.000Z");
    assert.equal(
      canSendAutoReply(db, instanceId, "wildanyr", "bluepink.str", now),
      true,
    );
    saveChatReply(
      db,
      instanceId,
      "wildanyr",
      "bluepink.str",
      "bluepinkstore",
      "2026-12-23T09:00:00.000Z",
    );
    assert.equal(
      canSendAutoReply(db, instanceId, "wildanyr", "bluepink.str", now),
      false,
    );
    // Cooldown is scoped per (username, shopName).
    assert.equal(
      canSendAutoReply(db, instanceId, "wildanyr", "SausTartar_us", now),
      true,
    );
    assert.equal(
      canSendAutoReply(db, instanceId, "other", "bluepink.str", now),
      true,
    );
    assert.equal(
      canSendAutoReply(
        db,
        instanceId,
        "wildanyr",
        "bluepink.str",
        Date.parse("2026-12-24T09:00:01.000Z"),
      ),
      true,
    );

    const second = syncShops(db, instanceId, [
      { shopUsername: "bluepinkstore", shopName: "bluepink.str" },
    ]);
    assert.deepEqual(
      second.removed.map((shop) => shop.shopUsername),
      ["saustartarus"],
    );
    assert.equal(
      markMissingShopOrdersFailed(
        db,
        instanceId,
        ["saustartarus"],
        (username) => `toko ${username} tidak terdaftar di sub akun`,
      ),
      0,
    );
    assert.equal(
      markMissingShopFollowUpsFailed(
        db,
        instanceId,
        ["saustartarus"],
        (username) => `toko ${username} tidak terdaftar di sub akun`,
      ),
      0,
    );
  } finally {
    harness.cleanup();
  }
});

test("credential invalid suspends instance, creates notice without submit, and hot reload clears it", async () => {
  const harness = createHarness();
  try {
    const signal = new AbortController().signal;
    const module = new TestLoginModule(harness.deps, "shopee-1", baseConfig());
    module.mode = "credential";
    await module.setupSchema();
    await module.init();
    await assert.rejects(() => module.login(signal), LoginSuspendedError);

    const state = getRuntimeState(harness.db, "shopee-1");
    assert.equal(state?.suspended_reason, "credential_invalid");
    const active = harness.attention.getActiveIds();
    assert.equal(active.length, 1);
    const notice = harness.attention.get(active[0]);
    assert.equal(notice?.kind, "notice");
    assert.equal(notice?.payload.action, "update_credential");

    // New module with changed credentials: init clears suspend and resolves notice as system.
    const sentEvents: Array<{ event: string; data: Record<string, unknown> }> =
      [];
    harness.eventBus.on(
      "socket:send",
      (message: { event: string; data: Record<string, unknown> }) => {
        sentEvents.push(message);
      },
    );
    const reloaded = new TestLoginModule(
      harness.deps,
      "shopee-1",
      baseConfig({ password: "secret-2" }),
    );
    await reloaded.setupSchema();
    await reloaded.init();
    const reloadedState = getRuntimeState(harness.db, "shopee-1");
    assert.equal(reloadedState?.suspended_reason, null);
    assert.ok(
      sentEvents.some(
        (message) =>
          message.event === "bot:attention-update" &&
          message.data.id === notice?.id &&
          message.data.status === "resolved" &&
          message.data.resolvedBy === "system",
      ),
    );
    await reloaded.login(signal);
    assert.equal(reloaded.attempts, 1);
    assert.equal(getRuntimeState(harness.db, "shopee-1")?.failure_count, 0);
  } finally {
    harness.cleanup();
  }
});

test("three failed login cycles suspend persistently and submit login_again resumes login", async () => {
  const harness = createHarness();
  try {
    const signal = new AbortController().signal;
    const module = new TestLoginModule(
      harness.deps,
      "shopee-1",
      baseConfig({ max_login_attempts: 3 }),
    );
    module.mode = "cycle";
    await module.setupSchema();
    await module.init();
    await assert.rejects(() => module.login(signal), LoginSuspendedError);
    assert.equal(module.attempts, 3);
    const state = getRuntimeState(harness.db, "shopee-1");
    assert.equal(state?.suspended_reason, "login_failed");
    assert.equal(state?.failure_count, 3);
    const activeIds = harness.attention.getActiveIds();
    assert.equal(activeIds.length, 1);
    const submit = harness.attention.get(activeIds[0]);
    assert.equal(submit?.kind, "submit");
    assert.equal(submit?.payload.action, "login_again");
    assert.equal(submit?.expiresAt, null);

    // Restart with same credentials stays suspended and recreates the same submit request.
    const restarted = new TestLoginModule(
      harness.deps,
      "shopee-1",
      baseConfig(),
    );
    await restarted.setupSchema();
    await restarted.init();
    assert.equal(
      getRuntimeState(harness.db, "shopee-1")?.suspended_reason,
      "login_failed",
    );
    await assert.rejects(() => restarted.login(signal), LoginSuspendedError);
    assert.equal(restarted.attempts, 0);
    assert.ok(harness.attention.getActiveIds().includes(submit!.id));

    // Submitting login again resumes and clears suspend, then starts a new login.
    restarted.mode = "success";
    harness.eventBus.emit("attention:respond", {
      requestId: submit!.id,
      kind: "submit",
    });
    for (let i = 0; i < 100 && restarted.attempts === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(restarted.attempts, 1);
    assert.equal(
      getRuntimeState(harness.db, "shopee-1")?.suspended_reason,
      null,
    );
    assert.equal(getRuntimeState(harness.db, "shopee-1")?.failure_count, 0);
  } finally {
    harness.cleanup();
  }
});

test("active suspend recreates missing submit request on start", async () => {
  const harness = createHarness();
  try {
    const instanceId = "shopee-1";
    const module = new TestLoginModule(harness.deps, instanceId, baseConfig());
    await module.setupSchema();
    setSuspendedState(harness.db, instanceId, "login_failed");
    // Simulate an active suspend whose submit request id was lost/retention-cleared.
    await module.init();
    const state = getRuntimeState(harness.db, instanceId);
    assert.equal(state?.suspended_reason, "login_failed");
    assert.ok(state?.submit_request_id);
    const submit = harness.attention.get(state!.submit_request_id!);
    assert.equal(submit?.kind, "submit");
  } finally {
    harness.cleanup();
  }
});

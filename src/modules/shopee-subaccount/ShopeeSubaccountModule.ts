/**
 * ShopeeSubaccountModule - module independen untuk login akun utama/sub akun
 * Shopee Seller Center, pemrosesan pesanan per toko, follow-up, dan auto-reply chat.
 */

import type { BrowserContext, Page } from "playwright-core";
import { BaseModule } from "../../core/BaseModule.js";
import type { ModuleConfig } from "../../types/config.type.js";
import type {
  ModuleDependencies,
  ModuleLoopDefinition,
} from "../../types/module.type.js";
import { sleep } from "../../utils/time.js";
import {
  MAX_RETRY_ATTEMPT,
  ORDER_LIST_URL,
  OTP_REQUEST_PROMPT,
  PORTAL_SHOP_URL,
  SELLER_HOME_URL,
  SHOP_NOT_REGISTERED_MESSAGE,
  SUSPENDED_REASON_CREDENTIAL_INVALID,
  SUSPENDED_REASON_LOGIN_FAILED,
  URL_PATTERNS,
} from "./constants.js";
import {
  CaptchaBlockedError,
  CredentialInvalidError,
  LoginCycleFailedError,
  LoginSuspendedError,
  ShopMismatchError,
  TaskAbortedError,
} from "./errors.js";
import { createShopeeSubaccountPage } from "./helpers/browser.helper.js";
import {
  clearSuspendedState,
  computeCredentialHash,
  ensureRuntimeStateColumns,
  getRuntimeState,
  incrementFailureCount,
  initializeRuntimeState,
  markMissingShopFollowUpsFailed,
  markMissingShopOrdersFailed,
  recoverOrphanedOrders,
  resetFailureCount,
  setNoticeRequestId,
  setShopError,
  setSubmitRequestId,
  setSuspendedState,
  syncShops,
  upsertDiscoveredOrder,
} from "./helpers/db.helper.js";
import {
  assertLoggedInAsShop,
  classifyLoginOutcome,
  computeLoginBackoffMs,
  createCredentialInvalidError,
  finishLoginAfterOtp,
  getCurrentAlertText,
  handleCaptchaFallback,
  readLoginOutcomeSnapshot,
  resendOtpIfEnabled,
  submitOtpAndWait,
  submitSubaccountCredentials,
  waitForCredentialOutcome,
} from "./helpers/login.helper.js";
import { extractOrderIds } from "./helpers/order.helper.js";
import {
  clickShopDetail,
  readPortalShops,
  waitForAccountInfoMatches,
  waitForShopTable,
} from "./helpers/shop.helper.js";
import {
  evaluateOtpAttempt,
  getOtpResendButton,
  getSubaccountLoginInput,
  isInvalidCredentialMessage,
  isVerifyCaptchaUrl,
  parseOtpResendSeconds,
  shouldResolveManualLogin,
} from "./locators/login.js";
import {
  getMaxLoginAttempts,
  getOtpTimeoutSeconds,
  type ShopeeSubaccountConfig,
} from "./types/config.type.js";

export class ShopeeSubaccountModule extends BaseModule {
  private moduleConfig: ShopeeSubaccountConfig;
  private lifecycleController = new AbortController();
  private loginPromise: Promise<void> | null = null;
  private suspended = false;
  private activeOtpRequestId: string | null = null;
  private orderPage: Page | null = null;
  private chatPage: Page | null = null;
  private chatCriticalBusy = false;
  private shopSwitchLease = false;

  constructor(
    deps: ModuleDependencies,
    instanceId: string,
    config: ModuleConfig,
  ) {
    super(deps, instanceId, config);
    this.moduleConfig = config as unknown as ShopeeSubaccountConfig;
  }

  // ==========================================================================
  // Schema / lifecycle
  // ==========================================================================

  async setupSchema(): Promise<void> {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS shopee_subaccount_runtime_state (
        module_instance_id TEXT PRIMARY KEY,
        suspended_reason TEXT,
        failure_count INTEGER NOT NULL DEFAULT 0,
        credential_hash TEXT,
        notice_request_id TEXT,
        submit_request_id TEXT,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS shopee_subaccount_orders (
        module_instance_id TEXT NOT NULL,
        orderId TEXT NOT NULL,
        shopUsername TEXT NOT NULL DEFAULT '',
        shopName TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        error TEXT,
        taskId TEXT,
        createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
        updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (orderId, module_instance_id)
      );

      CREATE TABLE IF NOT EXISTS shopee_subaccount_shops (
        module_instance_id TEXT NOT NULL,
        shopUsername TEXT NOT NULL,
        shopName TEXT NOT NULL,
        lastSeenAt DATETIME,
        listed INTEGER NOT NULL DEFAULT 1,
        position INTEGER NOT NULL DEFAULT 0,
        lastError TEXT,
        PRIMARY KEY (module_instance_id, shopUsername)
      );

      CREATE TABLE IF NOT EXISTS shopee_subaccount_follow_ups (
        module_instance_id TEXT NOT NULL,
        orderId TEXT NOT NULL,
        shopUsername TEXT NOT NULL,
        shopName TEXT NOT NULL,
        dueAt TEXT NOT NULL,
        nextMessageIndex INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        lastError TEXT,
        updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (orderId, module_instance_id)
      );

      CREATE TABLE IF NOT EXISTS shopee_subaccount_chat (
        module_instance_id TEXT NOT NULL,
        username TEXT NOT NULL,
        shopName TEXT NOT NULL,
        shopUsername TEXT,
        lastReplyAt TEXT,
        lastStatus TEXT,
        lastError TEXT,
        PRIMARY KEY (module_instance_id, username, shopName)
      );
    `);
    ensureRuntimeStateColumns(this.db);
    this.logger.info("Database schema initialized");
  }

  async init(): Promise<void> {
    this.lifecycleController = new AbortController();
    this.setRunning(true);
    const credentialHash = computeCredentialHash(
      this.moduleConfig.loginKey ?? "",
      this.moduleConfig.password ?? "",
    );
    const initialized = initializeRuntimeState(
      this.db,
      this.instanceId,
      credentialHash,
    );
    if (initialized.shouldClearSuspend) {
      this.logger.info(
        "Kredensial berubah setelah hot reload; suspend credential_invalid dibersihkan",
      );
      if (initialized.noticeRequestId) {
        this.attention.updateDetached(initialized.noticeRequestId, {
          status: "resolved",
          resolvedBy: "system",
          resolvedNote: "Kredensial diperbarui",
        });
        this.attention.remove(initialized.noticeRequestId);
      }
    }

    const state = getRuntimeState(this.db, this.instanceId);
    this.suspended = Boolean(state?.suspended_reason);
    if (this.suspended) {
      if (state?.suspended_reason === SUSPENDED_REASON_CREDENTIAL_INVALID) {
        await this.ensureCredentialNotice();
      } else if (state?.suspended_reason === SUSPENDED_REASON_LOGIN_FAILED) {
        this.ensureLoginAgainRequest();
      }
    } else {
      const recovered = recoverOrphanedOrders(
        this.db,
        this.instanceId,
        (taskId, order) => {
          if (this.suspended) return;
          this.taskManager.enqueueTask({
            id: taskId,
            moduleInstanceId: this.instanceId,
            type: "processOrder",
            payload: {
              orderId: order.orderId,
              shopUsername: order.shopUsername,
              shopName: order.shopName,
            },
          });
        },
      );
      if (recovered > 0) {
        this.logger.info(`Recovered ${recovered} orphaned subaccount orders`);
      }
    }
    this.logger.info("ShopeeSubaccountModule initialized");
  }

  async stop(): Promise<void> {
    this.lifecycleController.abort();
    if (this.activeOtpRequestId) {
      const id = this.activeOtpRequestId;
      this.activeOtpRequestId = null;
      this.attention.updateDetached(id, {
        status: "cancelled",
        resolvedBy: "bot",
        resolvedNote: "Module stopped",
      });
      this.attention.offHandlers(id);
    }
    await this.cleanup();
    this.orderPage = null;
    this.chatPage = null;
    this.loginPromise = null;
    this.logger.info("ShopeeSubaccountModule stopped");
  }

  getLoopDefinitions(): ModuleLoopDefinition[] {
    return [
      {
        name: "order-discovery",
        defaultIntervalMs: 10_000,
        execute: (signal) => this.runOrderDiscovery(signal),
      },
      {
        name: "auto-reply",
        defaultIntervalMs: 30_000,
        enabled: this.moduleConfig.auto_reply_chat === true,
        execute: (signal) => this.checkAndReplyChats(signal),
      },
    ];
  }

  // ==========================================================================
  // Suspend helpers
  // ==========================================================================

  isSuspended(): boolean {
    if (this.suspended) return true;
    const reason = getRuntimeState(this.db, this.instanceId)?.suspended_reason;
    this.suspended = Boolean(reason);
    return this.suspended;
  }

  private async ensureCredentialNotice(): Promise<void> {
    const state = getRuntimeState(this.db, this.instanceId);
    const requestId = state?.notice_request_id ?? undefined;
    const request = this.attention.create({
      id: requestId,
      kind: "notice",
      moduleInstanceId: this.instanceId,
      title: "Perbarui kredensial Shopee",
      prompt:
        "Kredensial Shopee ditolak. Perbarui loginKey/password melalui dashboard tab Konfigurasi atau langsung di config.toml server. Setelah konfigurasi diterapkan ulang, module akan mencoba login kembali otomatis.",
      payload: {
        action: "update_credential",
        moduleInstanceId: this.instanceId,
      },
      sensitive: false,
    });
    setNoticeRequestId(this.db, this.instanceId, request.id);
  }

  private async suspendCredentialInvalid(alertText: string): Promise<void> {
    this.logger.error(
      `Kredensial Shopee ditolak (${alertText}); instance disuspend`,
    );
    setSuspendedState(
      this.db,
      this.instanceId,
      SUSPENDED_REASON_CREDENTIAL_INVALID,
    );
    this.suspended = true;
    await this.ensureCredentialNotice();
  }

  private ensureLoginAgainRequest(): string {
    const state = getRuntimeState(this.db, this.instanceId);
    const existingId = state?.submit_request_id ?? undefined;
    const request = this.attention.create({
      id: existingId,
      kind: "submit",
      moduleInstanceId: this.instanceId,
      title: "Login ulang Shopee",
      prompt: `Login Shopee untuk module ${this.instanceId} gagal ${getMaxLoginAttempts(this.moduleConfig)} kali berturut-turut. Klik tombol Login ulang untuk melanjutkan.`,
      payload: {
        action: "login_again",
        moduleInstanceId: this.instanceId,
        failureCount: state?.failure_count ?? 0,
      },
      sensitive: false,
      expiresAt: null,
    });
    setSubmitRequestId(this.db, this.instanceId, request.id);
    this.attention.onRespond(request.id, async () => {
      this.logger.info("Login ulang diminta dari dashboard");
      clearSuspendedState(this.db, this.instanceId);
      this.suspended = false;
      this.attention.resolve(request.id, {
        resolvedBy: "dashboard",
        note: "Login ulang diminta",
      });
      void this.startBackgroundLogin();
    });
    return request.id;
  }

  private async suspendLoginFailed(): Promise<void> {
    this.logger.error(
      `Login Shopee gagal ${getMaxLoginAttempts(this.moduleConfig)} kali; instance disuspend`,
    );
    setSuspendedState(this.db, this.instanceId, SUSPENDED_REASON_LOGIN_FAILED);
    this.suspended = true;
    this.ensureLoginAgainRequest();
  }

  // ==========================================================================
  // Single-flight login
  // ==========================================================================

  protected async ensureAuthenticated(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.isSuspended()) {
      throw new LoginSuspendedError("Instance sedang disuspend");
    }
    if (this.loginPromise) {
      await this.raceWithAbort(this.loginPromise, signal);
      return;
    }
    const promise = this.withSingleFlightLogin(this.lifecycleController.signal);
    await this.raceWithAbort(promise, signal);
  }

  private startBackgroundLogin(): void {
    if (this.loginPromise) return;
    const promise = this.withSingleFlightLogin(
      this.lifecycleController.signal,
    ).catch((error) => {
      this.logger.warn(
        `Background login berhenti: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
    void promise;
  }

  private async raceWithAbort<T>(
    promise: Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    if (signal.aborted) throw new TaskAbortedError("Aborted");
    return new Promise<T>((resolve, reject) => {
      const abortHandler = () => reject(new TaskAbortedError("Aborted"));
      signal.addEventListener("abort", abortHandler, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", abortHandler);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener("abort", abortHandler);
          reject(error);
        },
      );
    });
  }

  private async withSingleFlightLogin(signal: AbortSignal): Promise<void> {
    if (this.loginPromise) return this.loginPromise;
    const promise = this.runLoginWithRetries(signal).finally(() => {
      if (this.loginPromise === promise) this.loginPromise = null;
    });
    this.loginPromise = promise;
    return promise;
  }

  protected async createLoginPage(context: BrowserContext): Promise<Page> {
    return createShopeeSubaccountPage(context);
  }

  private async runLoginWithRetries(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      if (this.isSuspended()) {
        throw new LoginSuspendedError("Instance sedang disuspend");
      }
      const context = await this.getOrCreateContext("shopee");
      let page: Page | null = null;
      try {
        page = await this.createLoginPage(context);
        await this.performLoginAttempt(page, signal);
        await this.saveSession("shopee");
        resetFailureCount(this.db, this.instanceId);
        this.logger.info("Login Shopee subaccount berhasil");
        return;
      } catch (error) {
        if (signal.aborted) throw new TaskAbortedError("Aborted");
        if (error instanceof LoginSuspendedError) throw error;
        if (error instanceof CredentialInvalidError) {
          await this.suspendCredentialInvalid(error.message);
          throw new LoginSuspendedError(error.message);
        }
        if (
          error instanceof LoginCycleFailedError ||
          error instanceof CaptchaBlockedError
        ) {
          const count = incrementFailureCount(this.db, this.instanceId);
          const max = getMaxLoginAttempts(this.moduleConfig);
          this.logger.warn(
            `Siklus login gagal (${count}/${max}): ${error.message}`,
          );
          if (count >= max) {
            await this.suspendLoginFailed();
            throw new LoginSuspendedError("Login gagal mencapai batas");
          }
          const backoff = this.loginBackoffMs(count);
          if (backoff > 0) await sleep(backoff, signal);
          continue;
        }
        throw error;
      } finally {
        if (page && !page.isClosed()) {
          await page.close().catch(() => {});
        }
      }
    }
    throw new TaskAbortedError("Aborted");
  }

  protected loginBackoffMs(failureCount: number): number {
    return computeLoginBackoffMs(failureCount);
  }

  protected async performLoginAttempt(
    page: Page,
    signal: AbortSignal,
  ): Promise<void> {
    await page.goto(SELLER_HOME_URL, { waitUntil: "domcontentloaded" });
    await page.waitForLoadState("domcontentloaded").catch(() => {});
    const initial = await readLoginOutcomeSnapshot(page);
    const initialOutcome = classifyLoginOutcome(initial);
    if (initialOutcome === "success") {
      if (await assertLoggedInAsShop(page, "", 500)) {
        return;
      }
      // Any authenticated dashboard counts as success at the login layer;
      // shop-level matching is checked by the loops/tasks.
      return;
    }
    if (initialOutcome === "captcha") {
      await this.handleCaptchaDuringPhase(
        page,
        "login",
        SELLER_HOME_URL,
        signal,
      );
    }

    await submitSubaccountCredentials(
      page,
      this.moduleConfig.loginKey,
      this.moduleConfig.password,
    );
    const { outcome, snapshot } = await waitForCredentialOutcome(
      page,
      30_000,
      signal,
    );
    switch (outcome) {
      case "success":
        return;
      case "invalid_credentials":
        throw createCredentialInvalidError(snapshot.alertText ?? "");
      case "otp":
        await this.handleOtpLogin(page, signal);
        return;
      case "captcha":
        await this.handleCaptchaDuringPhase(
          page,
          "login",
          SELLER_HOME_URL,
          signal,
        );
        await this.handleOtpLogin(page, signal).catch(() => {});
        return;
      default:
        throw new LoginCycleFailedError(
          "Halaman login Shopee tidak merespons setelah submit kredensial",
        );
    }
  }

  /**
   * Placeholder hook extended by Live Assist integration (ticket 09/10).
   * When disabled, uses the explicit captcha fallback.
   */
  protected async handleCaptchaDuringPhase(
    page: Page,
    phaseLabel: string,
    destinationUrl: string,
    _signal: AbortSignal,
  ): Promise<void> {
    this.logger.warn(`Captcha terdeteksi pada fase ${phaseLabel}`);
    await handleCaptchaFallback(page, destinationUrl);
  }

  private async handleOtpLogin(page: Page, signal: AbortSignal): Promise<void> {
    const timeoutSeconds = getOtpTimeoutSeconds(this.moduleConfig);
    const initialResendText = (
      await getOtpResendButton(page)
        .textContent()
        .catch(() => "")
    )?.trim();
    const initialResendCooldown = parseOtpResendSeconds(
      initialResendText ?? "",
    );
    const payload: Record<string, unknown> = {
      moduleInstanceId: this.instanceId,
      otpTimeoutSeconds: timeoutSeconds,
    };
    if (initialResendCooldown > 0) {
      payload.resendAvailableAt = new Date(
        Date.now() + initialResendCooldown * 1000,
      ).toISOString();
    }
    let expiresAt = new Date(Date.now() + timeoutSeconds * 1000);
    const request = this.attention.create({
      kind: "otp",
      moduleInstanceId: this.instanceId,
      title: `OTP Login Shopee (${this.instanceId})`,
      prompt: OTP_REQUEST_PROMPT(this.instanceId),
      payload,
      sensitive: true,
      expiresAt,
    });
    this.activeOtpRequestId = request.id;

    let settled = false;
    let dashboardInFlight = false;
    let attempt = 0;
    let deadline = expiresAt.getTime();
    let currentPayload = { ...payload };

    const cleanup = () => {
      this.attention.offHandlers(request.id);
      if (this.activeOtpRequestId === request.id) {
        this.activeOtpRequestId = null;
      }
    };

    const completeSuccess = (resolvedBy: "manual" | "bot", note: string) => {
      if (settled) return;
      settled = true;
      this.attention.resolve(request.id, { resolvedBy, note });
      cleanup();
    };

    this.attention.onRespond(request.id, async (event) => {
      if (settled || !event.value) return;
      if (dashboardInFlight) return;
      const snapshot = await readLoginOutcomeSnapshot(page);
      if (snapshot.accountInfoVisible) {
        completeSuccess("manual", "Login selesai manual di browser");
        return;
      }
      if (!snapshot.otpInputVisible) return;
      dashboardInFlight = true;
      try {
        const result = await submitOtpAndWait(
          page,
          event.value,
          20_000,
          signal,
        );
        if (result.outcome === "success") {
          completeSuccess("bot", "Login sukses via OTP dashboard");
          return;
        }
        if (result.outcome === "captcha") {
          try {
            await finishLoginAfterOtp(page, signal);
            completeSuccess("bot", "Login sukses via OTP dashboard");
            return;
          } catch (error) {
            if (error instanceof CaptchaBlockedError) {
              settled = true;
              this.attention.update(request.id, {
                status: "cancelled",
                resolvedBy: "bot",
                resolvedNote: "Captcha diperlukan setelah OTP",
              });
              cleanup();
              throw error;
            }
            throw error;
          }
        }
        if (result.outcome === "invalid_credentials") {
          throw createCredentialInvalidError(result.snapshot.alertText ?? "");
        }
        const alertText =
          result.snapshot.alertText ?? (await getCurrentAlertText(page));
        if (result.outcome === "otp" || alertText) {
          const evaluated = evaluateOtpAttempt(attempt, alertText);
          attempt = evaluated.nextAttempt;
          if (evaluated.exhausted) {
            settled = true;
            this.attention.update(request.id, {
              status: "cancelled",
              attempt,
              lastError: evaluated.lastError,
              resolvedBy: "bot",
              resolvedNote: "3x OTP salah",
            });
            cleanup();
            throw new LoginCycleFailedError(
              "Verifikasi OTP gagal 3 kali berturut-turut",
            );
          }
          this.attention.update(request.id, {
            status: "pending",
            attempt,
            lastError: evaluated.lastError,
          });
        } else {
          this.attention.update(request.id, {
            status: "pending",
            lastError: "Verifikasi OTP belum dikonfirmasi",
          });
        }
      } finally {
        dashboardInFlight = false;
      }
    });

    this.attention.onResend(request.id, async () => {
      if (settled) return;
      const result = await resendOtpIfEnabled(page);
      if (!result.clicked) return;
      expiresAt = new Date(
        Date.now() + getOtpTimeoutSeconds(this.moduleConfig) * 1000,
      );
      deadline = expiresAt.getTime();
      currentPayload = {
        ...currentPayload,
        resendAvailableAt: new Date(
          Date.now() + result.cooldownSeconds * 1000,
        ).toISOString(),
      };
      this.attention.update(request.id, {
        expiresAt,
        payload: currentPayload,
      });
    });

    try {
      while (!settled) {
        signal.throwIfAborted();
        if (this.lifecycleController.signal.aborted) {
          settled = true;
          this.attention.update(request.id, {
            status: "cancelled",
            resolvedBy: "bot",
            resolvedNote: "Module stopped",
          });
          cleanup();
          throw new TaskAbortedError("Aborted");
        }
        if (!dashboardInFlight) {
          const snapshot = await readLoginOutcomeSnapshot(page);
          if (
            shouldResolveManualLogin({
              settled,
              dashboardInFlight,
              accountInfoVisible: snapshot.accountInfoVisible,
            })
          ) {
            completeSuccess("manual", "Diselesaikan manual di jendela browser");
            break;
          }
          if (
            snapshot.captchaModalVisible ||
            isVerifyCaptchaUrl(snapshot.url)
          ) {
            // Manual OTP verification may land on /verify/captcha.
            try {
              await finishLoginAfterOtp(page, signal);
              completeSuccess("manual", "OTP manual selesai di browser");
              break;
            } catch (error) {
              if (error instanceof CaptchaBlockedError) {
                settled = true;
                this.attention.update(request.id, {
                  status: "cancelled",
                  resolvedBy: "bot",
                  resolvedNote: "Captcha diperlukan setelah OTP manual",
                });
                cleanup();
                throw error;
              }
              throw error;
            }
          }
          if (snapshot.alertText && !snapshot.otpInputVisible) {
            throw createCredentialInvalidError(snapshot.alertText);
          }
        }
        if (Date.now() >= deadline) {
          settled = true;
          this.attention.update(request.id, {
            status: "expired",
            resolvedBy: "bot",
            resolvedNote: "OTP timeout",
          });
          cleanup();
          throw new LoginCycleFailedError("OTP timeout");
        }
        await sleep(500, signal);
      }
    } finally {
      if (!settled) {
        cleanup();
      }
    }
  }

  // ==========================================================================
  // Loop handlers (order-discovery implemented in ticket 05, auto-reply in 08)
  // ==========================================================================

  private async waitForChatIdle(signal: AbortSignal): Promise<void> {
    while (this.chatCriticalBusy) {
      signal.throwIfAborted();
      await sleep(100, signal);
    }
  }

  private needsLoginSnapshot(snapshot: {
    url: string;
    otpInputVisible: boolean;
    alertText: string | null;
    accountInfoVisible: boolean;
  }): boolean {
    if (snapshot.accountInfoVisible) return false;
    if (snapshot.otpInputVisible) return true;
    if (snapshot.alertText && isInvalidCredentialMessage(snapshot.alertText)) {
      return true;
    }
    return (
      snapshot.url.includes("/seller/login") ||
      snapshot.url.includes("accounts.shopee.co.id") ||
      snapshot.url.includes("/signin/oauth") ||
      snapshot.url.includes("account.seller.shopee.com")
    );
  }

  protected async navigateWithLogin(
    page: Page,
    url: string,
    phaseLabel: string,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForLoadState("domcontentloaded").catch(() => {});
    let snapshot = await readLoginOutcomeSnapshot(page);
    let loginInputVisible = await getSubaccountLoginInput(page)
      .isVisible()
      .catch(() => false);
    if (this.needsLoginSnapshot(snapshot) || loginInputVisible) {
      await this.ensureAuthenticated(signal);
      await page.goto(url, { waitUntil: "domcontentloaded" });
      await page.waitForLoadState("domcontentloaded").catch(() => {});
      snapshot = await readLoginOutcomeSnapshot(page);
      loginInputVisible = await getSubaccountLoginInput(page)
        .isVisible()
        .catch(() => false);
      if (loginInputVisible) {
        // Single-flight login already succeeded; retry once more.
        await page.goto(url, { waitUntil: "domcontentloaded" });
        snapshot = await readLoginOutcomeSnapshot(page);
      }
    }
    if (snapshot.captchaModalVisible || isVerifyCaptchaUrl(page.url())) {
      await this.handleCaptchaDuringPhase(page, phaseLabel, url, signal);
    }
  }

  protected async runOrderDiscovery(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.isSuspended()) return;
    const context = await this.getOrCreateContext("shopee");
    if (!this.orderPage || this.orderPage.isClosed()) {
      this.orderPage = await createShopeeSubaccountPage(context);
    }
    const page = this.orderPage;

    await this.navigateWithLogin(
      page,
      PORTAL_SHOP_URL,
      "order-discovery:portal",
      signal,
    );
    let tableReady = await waitForShopTable(page, 30_000);
    if (!tableReady) {
      if (
        isVerifyCaptchaUrl(page.url()) ||
        (await readLoginOutcomeSnapshot(page)).captchaModalVisible
      ) {
        await this.handleCaptchaDuringPhase(
          page,
          "order-discovery:portal",
          PORTAL_SHOP_URL,
          signal,
        );
        tableReady = await waitForShopTable(page, 15_000);
      }
    }
    if (!tableReady) {
      this.logger.warn(
        "Tabel toko /portal/shop tidak ditemukan; siklus dilewati",
      );
      return;
    }

    const parsedShops = await readPortalShops(page);
    const sync = syncShops(this.db, this.instanceId, parsedShops);
    if (sync.removed.length > 0) {
      const missingUsernames = sync.removed.map((shop) => shop.shopUsername);
      for (const username of missingUsernames) {
        this.logger.warn(SHOP_NOT_REGISTERED_MESSAGE(username));
      }
      markMissingShopFollowUpsFailed(
        this.db,
        this.instanceId,
        missingUsernames,
        SHOP_NOT_REGISTERED_MESSAGE,
      );
      markMissingShopOrdersFailed(
        this.db,
        this.instanceId,
        missingUsernames,
        SHOP_NOT_REGISTERED_MESSAGE,
      );
    }

    for (const shop of sync.listed) {
      signal.throwIfAborted();
      if (this.isSuspended()) return;
      await this.waitForChatIdle(signal);
      this.shopSwitchLease = true;
      try {
        await this.visitShopForOrders(
          page,
          shop.shopUsername,
          shop.shopName,
          signal,
        );
      } finally {
        this.shopSwitchLease = false;
      }
    }
  }

  private async visitShopForOrders(
    page: Page,
    shopUsername: string,
    shopName: string,
    signal: AbortSignal,
  ): Promise<void> {
    let lastError: string | null = null;
    for (let attempt = 1; attempt <= MAX_RETRY_ATTEMPT; attempt++) {
      signal.throwIfAborted();
      if (this.isSuspended()) return;
      try {
        await this.navigateWithLogin(
          page,
          PORTAL_SHOP_URL,
          "order-discovery:portal",
          signal,
        );
        const tableReady = await waitForShopTable(page, 30_000);
        if (!tableReady) {
          throw new Error("Tabel toko /portal/shop tidak siap");
        }
        await clickShopDetail(page, shopUsername);
        const matched = await waitForAccountInfoMatches(
          page,
          shopUsername,
          30_000,
          {
            signal,
            onCaptcha: async () => {
              await this.handleCaptchaDuringPhase(
                page,
                `order-discovery:${shopUsername}:shop-detail`,
                SELLER_HOME_URL,
                signal,
              );
            },
            onLoginNeeded: async () => {
              await this.ensureAuthenticated(signal);
              await page.goto(PORTAL_SHOP_URL, {
                waitUntil: "domcontentloaded",
              });
            },
          },
        );
        if (!matched) {
          throw new ShopMismatchError(
            `Toko aktif tidak cocok dengan ${shopUsername} setelah klik Detail`,
          );
        }

        await this.navigateWithLogin(
          page,
          ORDER_LIST_URL,
          `order-discovery:${shopUsername}:order-list`,
          signal,
        );
        let orderMatched = await waitForAccountInfoMatches(
          page,
          shopUsername,
          15_000,
          {
            signal,
            onCaptcha: async () => {
              await this.handleCaptchaDuringPhase(
                page,
                `order-discovery:${shopUsername}:order-list`,
                ORDER_LIST_URL,
                signal,
              );
            },
          },
        );
        if (!orderMatched) {
          await page.reload({ waitUntil: "domcontentloaded" });
          const snapshot = await readLoginOutcomeSnapshot(page);
          if (snapshot.captchaModalVisible || isVerifyCaptchaUrl(page.url())) {
            await this.handleCaptchaDuringPhase(
              page,
              `order-discovery:${shopUsername}:order-list-reload`,
              ORDER_LIST_URL,
              signal,
            );
          }
          orderMatched = await waitForAccountInfoMatches(
            page,
            shopUsername,
            15_000,
            {
              signal,
              onCaptcha: async () => {
                await this.handleCaptchaDuringPhase(
                  page,
                  `order-discovery:${shopUsername}:order-list-reload`,
                  ORDER_LIST_URL,
                  signal,
                );
              },
            },
          );
        }
        if (!orderMatched) {
          throw new ShopMismatchError(
            `Toko aktif tidak cocok dengan ${shopUsername} di halaman order`,
          );
        }

        const { orderIds, message } = await extractOrderIds(page);
        if (message) this.logger.warn(message);
        let inserted = 0;
        for (const orderId of orderIds) {
          if (
            upsertDiscoveredOrder(this.db, this.instanceId, {
              orderId,
              shopUsername,
              shopName,
            })
          ) {
            inserted++;
          }
        }
        if (inserted > 0) {
          this.logger.info(
            `Menemukan ${inserted} order baru untuk toko ${shopUsername}`,
          );
        }
        setShopError(this.db, this.instanceId, shopUsername, null);
        return;
      } catch (error) {
        if (signal.aborted) throw error;
        lastError = error instanceof Error ? error.message : String(error);
        this.logger.warn(
          `Gagal mengunjungi toko ${shopUsername} (percobaan ${attempt}/${MAX_RETRY_ATTEMPT}): ${lastError}`,
        );
      }
    }
    if (lastError) {
      setShopError(this.db, this.instanceId, shopUsername, lastError);
      this.logger.error(
        `Toko ${shopUsername} gagal diproses setelah ${MAX_RETRY_ATTEMPT} percobaan: ${lastError}`,
      );
    }
  }

  protected async checkAndReplyChats(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.isSuspended()) return;
    if (this.moduleConfig.auto_reply_chat !== true) return;
    const context = await this.getOrCreateContext("shopee");
    if (!this.chatPage || this.chatPage.isClosed()) {
      this.chatPage = await createShopeeSubaccountPage(context);
    }
    const page = this.chatPage;
    if (!page.url().includes(URL_PATTERNS.WEBCHAT)) {
      await page.goto(SELLER_HOME_URL, { waitUntil: "domcontentloaded" });
      const snapshot = await readLoginOutcomeSnapshot(page);
      if (classifyLoginOutcome(snapshot) !== "success") {
        await this.ensureAuthenticated(signal);
      }
    }
  }
}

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
import type { Task } from "../../types/task.type.js";
import { isBrowserDisconnectError } from "../../utils/browser.js";
import { jitter, sleep } from "../../utils/time.js";
import {
  checkProductNames,
  copyAccountTemplate,
  generateAccountTransaction,
} from "./api.js";
import {
  MAX_RETRY_ATTEMPT,
  ORDER_DETAIL_URL,
  ORDER_LIST_URL,
  OTP_REQUEST_PROMPT,
  PORTAL_SHOP_URL,
  SELLER_HOME_URL,
  SHOP_NOT_REGISTERED_MESSAGE,
  STATUS_PATTERNS,
  SUSPENDED_REASON_CREDENTIAL_INVALID,
  SUSPENDED_REASON_LOGIN_FAILED,
  URL_PATTERNS,
  WEBCHAT_URL,
} from "./constants.js";
import {
  AlreadyProcessedError,
  CaptchaBlockedError,
  CredentialInvalidError,
  LoginCycleFailedError,
  LoginSuspendedError,
  NoAccountError,
  NoProductBindError,
  ShopMismatchError,
  ShopNotRegisteredError,
  TaskAbortedError,
} from "./errors.js";
import { createShopeeSubaccountPage } from "./helpers/browser.helper.js";
import {
  clickChatRowAndWaitReady,
  ensureWebchatReady,
  readChatRows,
  selectChatCandidates,
  sendWebchatReplyMessage,
  verifyWebchatConversation,
  waitWebchatBubbles,
} from "./helpers/chat.helper.js";
import {
  canExecuteFollowUp,
  canSendAutoReply,
  claimOrderForProcessing,
  claimQueuedOrdersForShop,
  clearSuspendedState,
  computeCredentialHash,
  ensureRuntimeStateColumns,
  findListedShopByName,
  findListedShopByUsername,
  getChatRecords,
  getDueFollowUpsForShop,
  getFollowUp,
  getListedShops,
  getOrder,
  getRuntimeState,
  hasNonTerminalOrdersForShop,
  incrementFailureCount,
  initializeRuntimeState,
  markMissingShopFollowUpsFailed,
  markMissingShopOrdersFailed,
  recoverOrphanedOrders,
  releaseOrderForRetry,
  resetFailureCount,
  saveChatReply,
  saveChatStatus,
  scheduleFollowUp,
  setFollowUpStatus,
  setNoticeRequestId,
  setShopError,
  setSubmitRequestId,
  setSuspendedState,
  syncShops,
  updateFollowUpCheckpoint,
  updateOrderMessagesSent,
  updateOrderStatus,
  upsertDiscoveredOrder,
} from "./helpers/db.helper.js";
import { selectLanguage } from "./helpers/language-selector.helper.js";
import {
  detectCaptcha,
  type LiveAssistContext,
  LiveAssistController,
} from "./helpers/live-assist.helper.js";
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
import {
  assertCurrentShopOrThrow,
  checkOrderState,
  composeOrderMessages,
  computeFollowUpDueAt,
  ensureOrderChatOpen,
  extractOrderIds,
  extractProducts,
  extractTotalPrice,
  extractUsername,
  isNonRetryOrderError,
  processShipping,
  sendMiniChatMessage,
  sendOrderChatMessages,
} from "./helpers/order.helper.js";
import { generateItemPayload } from "./helpers/product-payload.helper.js";
import {
  clickShopDetail,
  readPortalShops,
  waitForAccountInfoMatches,
} from "./helpers/shop.helper.js";
import {
  classifyLoginUrl,
  evaluateOtpAttempt,
  getLoginSubaccountButton,
  getLoginSubmitButton,
  getOtpInput,
  getOtpResendButton,
  getSubaccountLoginInput,
  isInvalidCredentialMessage,
  isVerifyCaptchaUrl,
  parseOtpResendSeconds,
  shouldResolveManualLogin,
} from "./locators/login.js";
import { getShopRows } from "./locators/shop.js";
import type {
  AccountUser,
  FailedAccountUser,
  TransactionAccountPayload,
} from "./types/api.type.js";
import {
  getMaxLoginAttempts,
  getOtpTimeoutSeconds,
  type ShopeeSubaccountConfig,
} from "./types/config.type.js";
import type { ProductList } from "./types/product.type.js";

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
  private readonly liveAssistController: LiveAssistController;

  constructor(
    deps: ModuleDependencies,
    instanceId: string,
    config: ModuleConfig,
  ) {
    super(deps, instanceId, config);
    this.moduleConfig = config as unknown as ShopeeSubaccountConfig;
    this.liveAssistController = new LiveAssistController({
      eventBus: this.eventBus,
      attention: this.attention,
      logger: this.logger,
      instanceId: this.instanceId,
      config: this.moduleConfig,
      pauseInstance: () => this.taskManager.pauseInstance(this.instanceId),
    });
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
        messagesSent INTEGER NOT NULL DEFAULT 0,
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
    this.liveAssistController.dispose();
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
    const loops: ModuleLoopDefinition[] = [
      {
        name: "order-discovery",
        defaultIntervalMs: 10_000,
        execute: (signal) => this.runOrderDiscovery(signal),
      },
    ];
    if (this.moduleConfig.auto_reply_chat === true) {
      loops.push({
        name: "auto-reply",
        defaultIntervalMs: 30_000,
        execute: (signal) => this.checkAndReplyChats(signal),
      });
    }
    return loops;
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
        this.logger.info(`Recovered ${recovered} orders after login_again`);
      }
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
    await selectLanguage(page).catch(() => {});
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
      const afterCaptcha = await readLoginOutcomeSnapshot(page);
      const afterOutcome = classifyLoginOutcome(afterCaptcha);
      if (afterOutcome === "success") return;
      if (afterOutcome === "otp") {
        await this.handleOtpLogin(page, signal);
        return;
      }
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
      case "captcha": {
        await this.handleCaptchaDuringPhase(
          page,
          "login",
          SELLER_HOME_URL,
          signal,
        );
        const afterCaptcha = await readLoginOutcomeSnapshot(page);
        const afterOutcome = classifyLoginOutcome(afterCaptcha);
        if (afterOutcome === "success") return;
        if (afterOutcome === "otp") {
          await this.handleOtpLogin(page, signal);
          return;
        }
        throw new LoginCycleFailedError(
          "Login tidak berlanjut setelah captcha diselesaikan",
        );
      }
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
    signal: AbortSignal,
  ): Promise<void> {
    const detection = await detectCaptcha(page);
    if (!detection.detected) return;
    if (!this.liveAssistController.isEnabled()) {
      this.logger.warn(
        `Captcha terdeteksi pada fase ${phaseLabel}; live assist nonaktif, memakai fallback`,
      );
      await handleCaptchaFallback(page, destinationUrl);
      return;
    }
    const context: LiveAssistContext = {
      pageLabel: phaseLabel,
      phase: phaseLabel,
    };
    const orderMatch = phaseLabel.match(/(?:processOrder|sendFollowUp):(\d+)/);
    if (orderMatch) context.orderId = orderMatch[1];
    const shopMatch = phaseLabel.match(/order-discovery:([A-Za-z0-9._-]+)/);
    if (shopMatch && shopMatch[1] !== "portal") {
      context.shopUsername = shopMatch[1];
      context.shopName = findListedShopByUsername(
        this.db,
        this.instanceId,
        shopMatch[1],
      )?.shopName;
    }
    while (!signal.aborted) {
      const current = await detectCaptcha(page);
      if (!current.detected) return;
      if (this.liveAssistController.active) {
        await this.liveAssistController.waitForActive(signal);
        continue;
      }
      const result = await this.liveAssistController.run(
        page,
        context,
        current.captchaType ?? "modal",
        signal,
      );
      if (result === "aborted") throw new TaskAbortedError("Aborted");
      if (result === "cancelled" || result === "expired") {
        this.logger.warn(
          `Live assist ${result} pada ${phaseLabel}; menjalankan fallback captcha`,
        );
        await handleCaptchaFallback(page, destinationUrl);
        return;
      }
      // resolved or forced: re-check whether captcha still exists before
      // continuing; a forced finish on a still-open captcha creates a new request.
      await sleep(400, signal);
    }
  }

  protected async waitIfPaused(signal: AbortSignal): Promise<void> {
    while (this.liveAssistController.active) {
      signal.throwIfAborted();
      await sleep(150, signal);
    }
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
            await this.handleCaptchaDuringPhase(
              page,
              "login:otp",
              SELLER_HOME_URL,
              signal,
            );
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
              await this.handleCaptchaDuringPhase(
                page,
                "login:otp-manual",
                SELLER_HOME_URL,
                signal,
              );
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
    return classifyLoginUrl(snapshot.url);
  }

  private async isLoginFormVisible(page: Page): Promise<boolean> {
    const checks = await Promise.all(
      [
        getSubaccountLoginInput(page),
        getLoginSubmitButton(page),
        getOtpInput(page),
        getLoginSubaccountButton(page),
      ].map((locator) => locator.isVisible().catch(() => false)),
    );
    return checks.some(Boolean);
  }

  private async hasShopeeAppContent(page: Page): Promise<boolean> {
    return page
      .evaluate(() => {
        const doc = (globalThis as any).document;
        if (!doc) return false;
        return Boolean(
          doc.querySelector(
            "table tbody tr, .account-info, .shopee-react-checkbox-group, .shopee-react-select .trigger",
          ),
        );
      })
      .catch(() => false);
  }

  /**
   * Open the Seller Center root first so language selection and expired
   * sessions are handled before any /portal/shop navigation.
   */
  protected async ensureLoggedInBeforePortal(
    page: Page,
    signal: AbortSignal,
  ): Promise<void> {
    await page.goto(SELLER_HOME_URL, { waitUntil: "domcontentloaded" });
    await page.waitForLoadState("domcontentloaded").catch(() => {});
    const started = Date.now();
    while (Date.now() - started < 20_000) {
      signal.throwIfAborted();
      await selectLanguage(page).catch(() => {});
      const snapshot = await readLoginOutcomeSnapshot(page);
      if (snapshot.accountInfoVisible) return;
      if (snapshot.captchaModalVisible || isVerifyCaptchaUrl(page.url())) {
        await this.handleCaptchaDuringPhase(
          page,
          "login:session-check",
          SELLER_HOME_URL,
          signal,
        );
        continue;
      }
      if (
        this.needsLoginSnapshot(snapshot) ||
        (await this.isLoginFormVisible(page))
      ) {
        this.logger.info(
          "Sesi Shopee belum login; menjalankan alur login sub akun",
        );
        await this.ensureAuthenticated(signal);
        // Login runs in another tab of the same context; reload this page so
        // shared session cookies take effect.
        await page.goto(SELLER_HOME_URL, { waitUntil: "domcontentloaded" });
        await page.waitForLoadState("domcontentloaded").catch(() => {});
        continue;
      }
      if (await this.hasShopeeAppContent(page)) return;
      await sleep(350, signal);
    }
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
    const started = Date.now();
    while (Date.now() - started < 5000) {
      signal.throwIfAborted();
      await selectLanguage(page).catch(() => {});
      const snapshot = await readLoginOutcomeSnapshot(page);
      if (snapshot.captchaModalVisible || isVerifyCaptchaUrl(page.url())) {
        await this.handleCaptchaDuringPhase(page, phaseLabel, url, signal);
        continue;
      }
      if (
        this.needsLoginSnapshot(snapshot) ||
        (await this.isLoginFormVisible(page))
      ) {
        await this.ensureAuthenticated(signal);
        await page.goto(url, { waitUntil: "domcontentloaded" });
        await page.waitForLoadState("domcontentloaded").catch(() => {});
        await selectLanguage(page).catch(() => {});
        const afterLogin = await readLoginOutcomeSnapshot(page);
        if (afterLogin.captchaModalVisible || isVerifyCaptchaUrl(page.url())) {
          await this.handleCaptchaDuringPhase(page, phaseLabel, url, signal);
        }
        return;
      }
      if (snapshot.accountInfoVisible) return;
      if (await this.hasShopeeAppContent(page)) return;
      await sleep(300, signal);
    }
  }

  private async ensurePortalTable(
    page: Page,
    phaseLabel: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const started = Date.now();
    while (Date.now() - started < 30_000) {
      signal.throwIfAborted();
      await selectLanguage(page).catch(() => {});
      const snapshot = await readLoginOutcomeSnapshot(page);
      if (snapshot.captchaModalVisible || isVerifyCaptchaUrl(page.url())) {
        await this.handleCaptchaDuringPhase(
          page,
          phaseLabel,
          PORTAL_SHOP_URL,
          signal,
        );
        continue;
      }
      if (
        this.needsLoginSnapshot(snapshot) ||
        (await this.isLoginFormVisible(page))
      ) {
        this.logger.info(
          "Halaman /portal/shop meminta login; menjalankan alur login sub akun",
        );
        await this.ensureAuthenticated(signal);
        await this.navigateWithLogin(page, PORTAL_SHOP_URL, phaseLabel, signal);
        continue;
      }
      const rows = await getShopRows(page)
        .count()
        .catch(() => 0);
      if (rows > 0) return true;
      await sleep(350, signal);
    }
    return false;
  }

  protected async runOrderDiscovery(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.isSuspended()) return;
    await this.waitIfPaused(signal);
    const context = await this.getOrCreateContext("shopee");
    if (!this.orderPage || this.orderPage.isClosed()) {
      this.orderPage = await createShopeeSubaccountPage(context);
    }
    const page = this.orderPage;

    await this.ensureLoggedInBeforePortal(page, signal);
    await this.navigateWithLogin(
      page,
      PORTAL_SHOP_URL,
      "order-discovery:portal",
      signal,
    );
    const tableReady = await this.ensurePortalTable(
      page,
      "order-discovery:portal",
      signal,
    );
    if (!tableReady) {
      this.logger.warn(
        "Tabel toko /portal/shop tidak ditemukan; siklus dilewati",
      );
      return;
    }
    await selectLanguage(page).catch(() => {});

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
      await this.waitIfPaused(signal);
      try {
        await this.navigateWithLogin(
          page,
          PORTAL_SHOP_URL,
          "order-discovery:portal",
          signal,
        );
        const tableReady = await this.ensurePortalTable(
          page,
          "order-discovery:portal",
          signal,
        );
        if (!tableReady) {
          throw new Error("Tabel toko /portal/shop tidak siap");
        }
        if ((await detectCaptcha(page)).detected) {
          await this.handleCaptchaDuringPhase(
            page,
            `order-discovery:${shopUsername}:portal`,
            PORTAL_SHOP_URL,
            signal,
          );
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
        const claimed = claimQueuedOrdersForShop(
          this.db,
          this.instanceId,
          shopUsername,
          (taskId, order) => {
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
        if (claimed.length > 0) {
          this.logger.info(
            `Enqueued ${claimed.length} order untuk toko ${shopUsername}`,
          );
        }
        await this.waitForShopOrdersTerminal(shopUsername, signal);
        if (!this.isSuspended()) {
          await this.runDueFollowUpsForShop(shopUsername, shopName, signal);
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

  private async waitForShopOrdersTerminal(
    shopUsername: string,
    signal: AbortSignal,
  ): Promise<void> {
    while (
      hasNonTerminalOrdersForShop(this.db, this.instanceId, shopUsername)
    ) {
      signal.throwIfAborted();
      if (this.isSuspended()) return;
      await this.waitIfPaused(signal);
      await sleep(500, signal);
    }
  }

  private async waitForTasksTerminal(
    taskIds: string[],
    signal: AbortSignal,
  ): Promise<void> {
    while (taskIds.length > 0) {
      signal.throwIfAborted();
      if (this.isSuspended()) return;
      await this.waitIfPaused(signal);
      const pending = this.db.all<{ id: string }>(
        `SELECT id FROM sys_tasks
           WHERE id IN (${taskIds.map(() => "?").join(",")})
             AND status IN ('PENDING', 'RUNNING')`,
        taskIds,
      ).length;
      if (pending === 0) return;
      await sleep(500, signal);
    }
  }

  private async runDueFollowUpsForShop(
    shopUsername: string,
    shopName: string,
    signal: AbortSignal,
  ): Promise<void> {
    const due = getDueFollowUpsForShop(this.db, this.instanceId, shopUsername);
    if (!due.length) return;
    const taskIds: string[] = [];
    for (const followUp of due) {
      signal.throwIfAborted();
      if (this.isSuspended()) return;
      if (
        !canExecuteFollowUp(
          followUp,
          new Set(
            getListedShops(this.db, this.instanceId).map((s) => s.shopUsername),
          ),
        )
      ) {
        continue;
      }
      const taskId = this.taskManager.enqueueTask({
        moduleInstanceId: this.instanceId,
        type: "sendFollowUp",
        payload: {
          orderId: followUp.orderId,
          shopUsername,
          shopName,
        },
      });
      taskIds.push(taskId);
    }
    if (taskIds.length) {
      this.logger.info(
        `Enqueued ${taskIds.length} follow-up untuk toko ${shopUsername}`,
      );
      await this.waitForTasksTerminal(taskIds, signal);
    }
  }

  async sendFollowUp(task: Task): Promise<void> {
    const { orderId, shopUsername, shopName } = task.payload as {
      orderId: string;
      shopUsername?: string;
      shopName?: string;
    };
    const followUp = getFollowUp(this.db, this.instanceId, orderId);
    if (!followUp || followUp.status !== "pending") {
      this.logger.info(`Skipping follow-up ${orderId}: tidak pending`);
      return;
    }
    const expectedShopUsername = shopUsername ?? followUp.shopUsername;
    const expectedShopName = shopName ?? followUp.shopName;
    if (this.isSuspended()) return;

    const registered = findListedShopByUsername(
      this.db,
      this.instanceId,
      expectedShopUsername,
    );
    if (!registered) {
      const message = SHOP_NOT_REGISTERED_MESSAGE(expectedShopUsername);
      setFollowUpStatus(this.db, this.instanceId, orderId, "failed", message);
      this.logger.warn(message);
      return;
    }

    const messages = this.moduleConfig.follow_up_messages ?? [];
    if (!messages.length) {
      setFollowUpStatus(this.db, this.instanceId, orderId, "done", null);
      return;
    }

    let page: Page | null = null;
    let abortHandler: (() => void) | null = null;
    let buyerUsername = "";
    try {
      task.signal.throwIfAborted();
      const context = await this.getOrCreateContext("shopee");
      task.signal.throwIfAborted();
      page = await createShopeeSubaccountPage(context);
      task.signal.throwIfAborted();
      abortHandler = () => {
        if (page && !page.isClosed()) void page.close().catch(() => {});
      };
      task.signal.addEventListener("abort", abortHandler, { once: true });

      const phaseLabel = `sendFollowUp:${orderId}`;
      await this.prepareOrderPage(
        page,
        orderId,
        expectedShopUsername,
        phaseLabel,
        task.signal,
      );
      const { username, message: usernameErrorMsg } = await extractUsername(
        page,
        orderId,
      );
      buyerUsername = username;
      if (usernameErrorMsg) this.logger.warn(usernameErrorMsg);
      const chatOptions = {
        signal: task.signal,
        onCaptcha: async () => {
          await this.handleCaptchaDuringPhase(
            page as Page,
            `${phaseLabel}:chat`,
            ORDER_DETAIL_URL(orderId),
            task.signal,
          );
        },
      };
      if ((await detectCaptcha(page)).detected) {
        await this.handleCaptchaDuringPhase(
          page,
          `${phaseLabel}:before-chat`,
          ORDER_DETAIL_URL(orderId),
          task.signal,
        );
      }
      const current = getFollowUp(this.db, this.instanceId, orderId);
      const startIndex = Math.min(
        Math.max(current?.nextMessageIndex ?? 0, 0),
        messages.length,
      );
      for (let index = startIndex; index < messages.length; index++) {
        task.signal.throwIfAborted();
        await this.waitIfPaused(task.signal);
        await ensureOrderChatOpen(page, buyerUsername, chatOptions);
        await sendMiniChatMessage(page, messages[index], chatOptions);
        updateFollowUpCheckpoint(this.db, this.instanceId, orderId, index + 1);
      }
      setFollowUpStatus(this.db, this.instanceId, orderId, "done", null);
      this.logger.info(`Follow-up messages sent for order ${orderId}`);
    } catch (error) {
      if (task.signal.aborted) {
        this.logger.warn(
          `Follow-up ${orderId} dibatalkan; sisa pesan tetap pending`,
        );
        throw error;
      }
      if (error instanceof LoginSuspendedError) {
        this.logger.warn(
          `Follow-up ${orderId}: instance disuspend; sisa pesan tetap pending`,
        );
        return;
      }
      if (isBrowserDisconnectError(error)) throw error;
      if (error instanceof ShopNotRegisteredError) {
        setFollowUpStatus(
          this.db,
          this.instanceId,
          orderId,
          "failed",
          error.message,
        );
        this.logger.warn(error.message);
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      // Transient failures keep the follow-up pending for the next shop visit.
      setFollowUpStatus(this.db, this.instanceId, orderId, "pending", message);
      this.logger.warn(
        `Follow-up ${orderId} (${expectedShopName}/${buyerUsername}) gagal sementara (tetap pending): ${message}`,
      );
      return;
    } finally {
      if (abortHandler) task.signal.removeEventListener("abort", abortHandler);
      if (page && !page.isClosed()) await page.close().catch(() => {});
    }
  }

  // ==========================================================================
  // Order processing task
  // ==========================================================================

  private async prepareOrderPage(
    page: Page,
    orderId: string,
    shopUsername: string,
    phaseLabel: string,
    signal: AbortSignal,
  ): Promise<void> {
    const url = ORDER_DETAIL_URL(orderId);
    await this.navigateWithLogin(page, url, phaseLabel, signal);
    let matched = await waitForAccountInfoMatches(page, shopUsername, 15_000, {
      signal,
      onCaptcha: async () => {
        await this.handleCaptchaDuringPhase(page, phaseLabel, url, signal);
      },
      onLoginNeeded: async () => {
        await this.ensureAuthenticated(signal);
        await page.goto(url, { waitUntil: "domcontentloaded" });
      },
    });
    if (!matched) {
      await page.reload({ waitUntil: "domcontentloaded" });
      const snapshot = await readLoginOutcomeSnapshot(page);
      if (snapshot.captchaModalVisible || isVerifyCaptchaUrl(page.url())) {
        await this.handleCaptchaDuringPhase(page, phaseLabel, url, signal);
      }
      matched = await waitForAccountInfoMatches(page, shopUsername, 15_000, {
        signal,
        onCaptcha: async () => {
          await this.handleCaptchaDuringPhase(page, phaseLabel, url, signal);
        },
      });
    }
    await assertCurrentShopOrThrow(page, shopUsername);
  }

  async processOrder(task: Task): Promise<void> {
    const { orderId, shopUsername, shopName } = task.payload as {
      orderId: string;
      shopUsername?: string;
      shopName?: string;
    };
    const currentOrder = getOrder(this.db, this.instanceId, orderId);
    if (!currentOrder) {
      this.logger.warn(`Skipping order ${orderId}: record tidak ditemukan`);
      return;
    }
    if (currentOrder.status === "success" || currentOrder.status === "failed") {
      this.logger.info(
        `Skipping order ${orderId}: status sudah ${currentOrder.status}`,
      );
      return;
    }
    if (this.isSuspended()) {
      releaseOrderForRetry(this.db, this.instanceId, orderId, task.id);
      return;
    }
    await this.waitIfPaused(task.signal);
    if (!claimOrderForProcessing(this.db, this.instanceId, orderId, task.id)) {
      this.logger.info(`Skipping order ${orderId}: sudah diklaim task lain`);
      return;
    }

    const expectedShopUsername = shopUsername ?? currentOrder.shopUsername;
    const expectedShopName = shopName ?? currentOrder.shopName ?? "";
    if (!expectedShopUsername) {
      updateOrderStatus(
        this.db,
        this.instanceId,
        orderId,
        "failed",
        task.id,
        "shopUsername order tidak diketahui",
      );
      return;
    }

    this.logger.info(`Processing order ${orderId} (${expectedShopUsername})`);
    let orderStatus = currentOrder.status;
    let buyerUsername = "";
    let page: Page | null = null;
    let abortHandler: (() => void) | null = null;

    try {
      task.signal.throwIfAborted();
      const context = await this.getOrCreateContext("shopee");
      task.signal.throwIfAborted();
      page = await createShopeeSubaccountPage(context);
      task.signal.throwIfAborted();
      abortHandler = () => {
        if (page && !page.isClosed()) void page.close().catch(() => {});
      };
      task.signal.addEventListener("abort", abortHandler, { once: true });

      const phaseLabel = `processOrder:${orderId}`;
      await this.prepareOrderPage(
        page,
        orderId,
        expectedShopUsername,
        phaseLabel,
        task.signal,
      );

      for (let attempt = 1; attempt <= MAX_RETRY_ATTEMPT; attempt++) {
        try {
          task.signal.throwIfAborted();
          await this.waitIfPaused(task.signal);
          if ((await detectCaptcha(page)).detected) {
            await this.handleCaptchaDuringPhase(
              page,
              `${phaseLabel}:order-state`,
              ORDER_DETAIL_URL(orderId),
              task.signal,
            );
          }
          const orderState = await checkOrderState(page);
          if (orderState === "processed") {
            const stateText = (
              (await page
                .locator(".order-status-wrapper .name")
                .textContent()
                .catch(() => "")) ?? ""
            ).trim();
            if (!stateText) {
              throw new Error("status pesanan tidak ditemukan");
            }
            if (
              STATUS_PATTERNS.ALREADY_PROCESSED.test(stateText) &&
              orderStatus !== "processing"
            ) {
              throw new AlreadyProcessedError("Pesanan telah diproses manual");
            }
            if (STATUS_PATTERNS.CANCELLED.test(stateText)) {
              throw new AlreadyProcessedError("Pesanan dibatalkan pembeli");
            }
          }

          const { username, message: usernameErrorMsg } = await extractUsername(
            page,
            orderId,
          );
          buyerUsername = username;
          if (usernameErrorMsg) this.logger.warn(usernameErrorMsg);
          const products = await extractProducts(page);
          const totalPrice = await extractTotalPrice(page);

          let jasaKirim = "";
          if (orderStatus !== "processing") {
            await this.waitIfPaused(task.signal);
            if ((await detectCaptcha(page)).detected) {
              await this.handleCaptchaDuringPhase(
                page,
                `${phaseLabel}:shipping`,
                ORDER_DETAIL_URL(orderId),
                task.signal,
              );
            }
            jasaKirim = await processShipping(page, task.signal);
            if ((await detectCaptcha(page)).detected) {
              await this.handleCaptchaDuringPhase(
                page,
                `${phaseLabel}:shipping-after`,
                ORDER_DETAIL_URL(orderId),
                task.signal,
              );
            }
            updateOrderStatus(
              this.db,
              this.instanceId,
              orderId,
              "processing",
              task.id,
            );
            orderStatus = "processing";
          }

          await page.reload({ waitUntil: "domcontentloaded" });
          const snapshotAfterReload = await readLoginOutcomeSnapshot(page);
          if (
            snapshotAfterReload.captchaModalVisible ||
            isVerifyCaptchaUrl(page.url())
          ) {
            await this.handleCaptchaDuringPhase(
              page,
              `${phaseLabel}:after-shipping`,
              ORDER_DETAIL_URL(orderId),
              task.signal,
            );
          }
          await assertCurrentShopOrThrow(page, expectedShopUsername);

          const chatOptions = {
            signal: task.signal,
            onCaptcha: async () => {
              await this.handleCaptchaDuringPhase(
                page as Page,
                `${phaseLabel}:chat`,
                ORDER_DETAIL_URL(orderId),
                task.signal,
              );
            },
          };
          await ensureOrderChatOpen(page, username, chatOptions);

          const platformProducts = await checkProductNames(
            this.apiBaseUrl,
            this.authCredentials,
            products.map((p) => ({ name: p.name, variant: p.variant })),
            task.signal,
          );
          const productList: ProductList[] = [];
          for (const [index, pp] of platformProducts.entries()) {
            const sourceProduct = products[index];
            if (!pp.isFound) {
              this.logger.warn(
                `${orderId}: ${pp.name}${pp.variant ? ` (${pp.variant})` : ""} tidak terdaftar di produk platform aplikasi`,
              );
            } else if (!pp.product_variant_id) {
              this.logger.warn(
                `${orderId}: ${pp.name}${pp.variant ? ` (${pp.variant})` : ""} tidak memiliki product variant id`,
              );
            } else {
              for (let i = 0; i < sourceProduct.qty; i++) {
                productList.push({
                  id: pp.product_variant_id,
                  name: pp.name,
                  price: sourceProduct.price,
                  variant: pp.variant,
                });
              }
            }
          }
          if (!productList.length) {
            throw new NoProductBindError(
              "Tidak ada nama produk yang terdaftar di produk platform aplikasi",
            );
          }

          const itemPayload = generateItemPayload(productList, totalPrice);
          const transactionPayload: TransactionAccountPayload = {
            customer: username,
            platform: "Shopee",
            total_price: totalPrice,
            items: itemPayload,
          };
          const generatedAccounts = await generateAccountTransaction(
            this.apiBaseUrl,
            this.authCredentials,
            orderId,
            transactionPayload,
            task.signal,
          );

          const messageTemplates: string[] = [];
          for (const acc of generatedAccounts) {
            if ((acc as FailedAccountUser).availability_status) {
              const status =
                (acc as FailedAccountUser).availability_status === "COOLDOWN"
                  ? "COOLDOWN"
                  : "AKUN TIDAK TERSEDIA";
              this.logger.warn(
                `${orderId}: gagal generate akun untuk item ${(acc as FailedAccountUser).product_name}. status: ${status}`,
              );
            } else {
              const template = copyAccountTemplate(
                (acc as AccountUser).profile,
                (acc as AccountUser).account,
              );
              if (template) messageTemplates.push(template);
            }
          }
          if (!messageTemplates.length) {
            throw new NoAccountError("Tidak ada akun yang bisa dikirimkan");
          }

          const messagesToSend = composeOrderMessages(
            this.moduleConfig,
            messageTemplates,
          );
          const latestOrder = getOrder(this.db, this.instanceId, orderId);
          const startMessageIndex = Math.min(
            Math.max(latestOrder?.messagesSent ?? 0, 0),
            messagesToSend.length,
          );
          for (
            let messageIndex = startMessageIndex;
            messageIndex < messagesToSend.length;
            messageIndex++
          ) {
            const message = messagesToSend[messageIndex];
            task.signal.throwIfAborted();
            await this.waitIfPaused(task.signal);
            await ensureOrderChatOpen(page, username, chatOptions);
            await sendMiniChatMessage(page, message, chatOptions);
            updateOrderMessagesSent(
              this.db,
              this.instanceId,
              orderId,
              messageIndex + 1,
            );
          }

          if (
            !updateOrderStatus(
              this.db,
              this.instanceId,
              orderId,
              "success",
              task.id,
            )
          ) {
            throw new Error(`Order ${orderId} could not be marked successful`);
          }
          this.logger.info(`Order ${orderId} berhasil diproses`);

          if (this.moduleConfig.follow_up) {
            const dueAt = computeFollowUpDueAt(
              new Date(),
              this.moduleConfig.follow_up_interval_days,
            );
            scheduleFollowUp(this.db, this.instanceId, {
              orderId,
              shopUsername: expectedShopUsername,
              shopName: expectedShopName,
              dueAt,
            });
          }

          if (jasaKirim === "jkp") {
            this.logger.warn(
              `${orderId}: Jasa kirim toko tidak terdeteksi, silahkan chat CS shopee untuk pengiriman`,
            );
          }
          return;
        } catch (error) {
          const nonRetryError = isNonRetryOrderError(error);
          if (
            !task.signal.aborted &&
            !nonRetryError &&
            !(error instanceof ShopMismatchError) &&
            attempt < MAX_RETRY_ATTEMPT
          ) {
            this.logger.warn(
              `${orderId}: Mengulangi proses pesanan (${attempt + 1}/${MAX_RETRY_ATTEMPT}): ${(error as Error).message}`,
            );
            await sleep(jitter(400 * 2 ** (attempt - 1)), task.signal);
            await page.reload({ waitUntil: "domcontentloaded" });
            await this.prepareOrderPage(
              page,
              orderId,
              expectedShopUsername,
              phaseLabel,
              task.signal,
            );
            continue;
          }
          throw error;
        }
      }
    } catch (error) {
      if (task.signal.aborted) {
        releaseOrderForRetry(this.db, this.instanceId, orderId, task.id);
        throw error;
      }
      if (error instanceof LoginSuspendedError) {
        releaseOrderForRetry(this.db, this.instanceId, orderId, task.id);
        this.logger.warn(
          `${orderId}: instance disuspend; order dikembalikan ke antrean`,
        );
        return;
      }
      if (
        isBrowserDisconnectError(error) &&
        task.retryCount < task.maxRetries
      ) {
        throw error;
      }
      const primaryError =
        error instanceof Error ? error : new Error(String(error));
      updateOrderStatus(
        this.db,
        this.instanceId,
        orderId,
        "failed",
        task.id,
        primaryError.message,
      );
      this.logger.error(
        `${orderId}: Gagal memproses pesanan: ${primaryError.message}`,
      );
      if (
        page &&
        !page.isClosed() &&
        this.moduleConfig.message_fallback &&
        !task.signal.aborted &&
        !(primaryError instanceof ShopMismatchError)
      ) {
        try {
          await page.reload({ waitUntil: "domcontentloaded" });
          await assertCurrentShopOrThrow(page, expectedShopUsername);
          const fallbackOptions = {
            signal: task.signal,
            onCaptcha: async () => {
              await this.handleCaptchaDuringPhase(
                page as Page,
                `${`processOrder:${orderId}`}:fallback`,
                ORDER_DETAIL_URL(orderId),
                task.signal,
              );
            },
          };
          if (!buyerUsername) {
            buyerUsername = (
              await extractUsername(page, orderId).catch(() => ({
                username: "",
              }))
            ).username;
          }
          if (buyerUsername) {
            await ensureOrderChatOpen(page, buyerUsername, fallbackOptions);
            await sendMiniChatMessage(
              page,
              this.moduleConfig.message_fallback,
              fallbackOptions,
            );
          }
        } catch (fallbackError) {
          this.logger.warn(
            `${orderId}: Failed to send fallback message: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`,
          );
        }
      }
      throw error;
    } finally {
      if (abortHandler) {
        task.signal.removeEventListener("abort", abortHandler);
      }
      if (page && !page.isClosed()) {
        await page.close().catch(() => {});
      }
    }
  }

  protected async checkAndReplyChats(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.isSuspended()) return;
    if (this.moduleConfig.auto_reply_chat !== true) return;
    const listedShops = getListedShops(this.db, this.instanceId);
    if (listedShops.length === 0) {
      this.logger.debug(
        "Registry toko belum terisi; auto-reply menunggu tanpa membalas",
      );
      return;
    }
    const replyMessages = this.moduleConfig.reply_messages ?? [];
    if (!replyMessages.length) return;

    while (this.shopSwitchLease) {
      signal.throwIfAborted();
      await sleep(100, signal);
    }
    await this.waitIfPaused(signal);
    this.chatCriticalBusy = true;
    try {
      const context = await this.getOrCreateContext("shopee");
      if (!this.chatPage || this.chatPage.isClosed()) {
        this.chatPage = await createShopeeSubaccountPage(context);
      }
      const page = this.chatPage;
      const needsNavigation =
        !page.url().includes(URL_PATTERNS.WEBCHAT) ||
        isVerifyCaptchaUrl(page.url()) ||
        (await getSubaccountLoginInput(page)
          .isVisible()
          .catch(() => false));
      if (needsNavigation) {
        await this.navigateWithLogin(
          page,
          WEBCHAT_URL,
          "auto-reply:webchat",
          signal,
        );
      } else {
        const snapshot = await readLoginOutcomeSnapshot(page);
        if (snapshot.captchaModalVisible) {
          await this.handleCaptchaDuringPhase(
            page,
            "auto-reply:webchat",
            WEBCHAT_URL,
            signal,
          );
        } else if (this.needsLoginSnapshot(snapshot)) {
          await this.navigateWithLogin(
            page,
            WEBCHAT_URL,
            "auto-reply:webchat",
            signal,
          );
        }
      }

      const chatOptions = {
        signal,
        onCaptcha: async () => {
          await this.handleCaptchaDuringPhase(
            page,
            "auto-reply:webchat",
            WEBCHAT_URL,
            signal,
          );
        },
      };
      await ensureWebchatReady(page, chatOptions);
      if ((await detectCaptcha(page)).detected) {
        await this.handleCaptchaDuringPhase(
          page,
          "auto-reply:before-scan",
          WEBCHAT_URL,
          signal,
        );
      }

      const pendingKeys = new Set(
        getChatRecords(this.db, this.instanceId)
          .filter((record) => record.lastStatus === "pending")
          .map((record) => `${record.username}\u0000${record.shopName}`),
      );
      const rows = await readChatRows(page);
      const candidates = selectChatCandidates(rows, pendingKeys);
      for (const candidate of candidates) {
        signal.throwIfAborted();
        if (this.isSuspended()) return;
        await this.waitIfPaused(signal);
        const shop = findListedShopByName(
          this.db,
          this.instanceId,
          candidate.shopName,
        );
        if (!shop) {
          const message = `toko ${candidate.shopName} tidak terdaftar di sub akun`;
          saveChatStatus(
            this.db,
            this.instanceId,
            candidate.username,
            candidate.shopName,
            null,
            "not_registered",
            message,
          );
          this.logger.warn(message);
          continue;
        }
        if (
          !canSendAutoReply(
            this.db,
            this.instanceId,
            candidate.username,
            candidate.shopName,
          )
        ) {
          this.logger.debug(
            `Skip auto reply untuk ${candidate.username} @ ${candidate.shopName} (cooldown 24 jam)`,
          );
          continue;
        }
        await this.processChatCandidate(
          page,
          candidate.username,
          shop.shopUsername,
          candidate.shopName,
          replyMessages,
          chatOptions,
        );
      }
    } finally {
      this.chatCriticalBusy = false;
    }
  }

  private async processChatCandidate(
    page: Page,
    username: string,
    shopUsername: string,
    shopName: string,
    replyMessages: string[],
    options: {
      signal: AbortSignal;
      onCaptcha: () => Promise<void>;
    },
  ): Promise<void> {
    saveChatStatus(
      this.db,
      this.instanceId,
      username,
      shopName,
      shopUsername,
      "pending",
      null,
    );
    try {
      await this.waitIfPaused(options.signal);
      await clickChatRowAndWaitReady(page, username, shopName, options);
      await this.waitIfPaused(options.signal);
      const headerOk = await verifyWebchatConversation(
        page,
        username,
        shopName,
        10_000,
        options,
      );
      if (!headerOk) {
        throw new Error(`Header percakapan bukan ${username}`);
      }
      await waitWebchatBubbles(page);
      const lastSend = (
        (await page
          .locator('[data-cy="webchat-message-send"]')
          .last()
          .innerText()
          .catch(() => "")) ?? ""
      )
        .replace(/\s+/g, " ")
        .trim();
      if (replyMessages.some((message) => lastSend.includes(message))) {
        saveChatReply(
          this.db,
          this.instanceId,
          username,
          shopName,
          shopUsername,
        );
        this.logger.info(
          `Auto reply ${username} @ ${shopName} sudah ada (guard duplikat)`,
        );
        return;
      }
      for (const message of replyMessages) {
        options.signal.throwIfAborted();
        await this.waitIfPaused(options.signal);
        await sendWebchatReplyMessage(page, message, options);
      }
      saveChatReply(this.db, this.instanceId, username, shopName, shopUsername);
      this.logger.info(
        `Auto reply successfully sent to ${username} @ ${shopName}`,
      );
    } catch (error) {
      if (options.signal.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      saveChatStatus(
        this.db,
        this.instanceId,
        username,
        shopName,
        shopUsername,
        "pending",
        message,
      );
      this.logger.warn(
        `Auto reply gagal untuk ${username} @ ${shopName} (tetap pending): ${message}`,
      );
    }
  }
}

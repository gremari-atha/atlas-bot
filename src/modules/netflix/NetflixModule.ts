import { BaseModule } from "../../core/BaseModule.js";
import type { ModuleConfig } from "../../types/config.type.js";
import type { EmailContextEvent } from "../../types/connector.type.js";
import type { ModuleDependencies } from "../../types/module.type.js";
import type { Task } from "../../types/task.type.js";
import { type EmailSubject, getEmailSubjectsByContext } from "./api.js";
import { CHANGE_PASSWORD_URL, CLEAR_COOKIE_URL } from "./constants.js";
import {
  getLoginState,
  handleLoginPwdNetflix,
  handleNetflixMFA,
} from "./helpers/auth.js";
import {
  generateNewPassword,
  handleChangePassword,
  handleResetPassword,
} from "./helpers/reset-password.js";
import { sendNewPasswordToServer } from "./helpers/send-new-password.js";
import { getPwdCurrentPasswordInput } from "./locators/changePassword.js";
import type { NetflixConfig } from "./types/config.type.js";
import type { ResetPasswordPayload } from "./types/payload.type.js";
import { sanitizeEmail } from "./utils.js";

export class NetflixModule extends BaseModule {
  private moduleConfig: NetflixConfig;
  private processedEmailEventIds = new Set<string>();

  constructor(
    deps: ModuleDependencies,
    instanceId: string,
    config: ModuleConfig,
  ) {
    super(deps, instanceId, config);
    this.moduleConfig = config as unknown as NetflixConfig;
  }

  // ==========================================================================
  // Abstract method implementations
  // ==========================================================================

  async setupSchema(): Promise<void> {
    // No specific schema needed for this module as provided in specs
    this.logger.info("NetflixModule schema setup (no-op)");
  }

  async init(): Promise<void> {
    this.setRunning(true);
    this.logger.info("NetflixModule initialized");
  }

  async stop(): Promise<void> {
    await this.cleanup();
    this.logger.info("NetflixModule stopped");
  }

  // ==========================================================================
  // Task handler
  // ==========================================================================

  async resetPassword(task: Task): Promise<void> {
    let payload: ResetPasswordPayload | null;

    if (typeof task.payload === "string") {
      try {
        payload = JSON.parse(task.payload);
      } catch {
        payload = null;
      }
    } else {
      payload = task.payload as unknown as ResetPasswordPayload;
    }

    if (!payload) {
      this.logger.error("Format payload tidak valid");
      throw new Error("Parse payload json failed");
    }

    const { email, password } = payload;
    const newPassword = generateNewPassword(
      this.moduleConfig.new_password_algorithm,
      this.moduleConfig.new_password_length,
      password,
      this.moduleConfig.password_list,
    );

    const sessionName = sanitizeEmail(email);
    const contextName = `${sessionName}:${task.id}`;
    this.logger.info(`Memulai reset password ${email}`);

    // Fetch contexts from module config
    const mfaCtx = this.moduleConfig.mfa_context || "NETFLIX_MFA";
    const resetCtx =
      this.moduleConfig.req_reset_password_context ||
      "NETFLIX_REQ_RESET_PASSWORD";

    // Fetch email subjects for the contexts
    let mfaRules: EmailSubject[] = [];
    let resetRules: EmailSubject[] = [];
    try {
      const subjects = await getEmailSubjectsByContext(
        this.apiBaseUrl,
        this.authCredentials,
        [mfaCtx, resetCtx],
        task.signal,
      );
      mfaRules = subjects.filter((s) => s.context === mfaCtx);
      resetRules = subjects.filter((s) => s.context === resetCtx);
      this.logger.info(
        `Loaded email rules - MFA: ${mfaRules.length}, Reset: ${resetRules.length}`,
      );
    } catch (err) {
      this.logger.error(
        `Gagal memuat email subjects dari API: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err;
    }

    // Create context and page
    const context = await this.getOrCreateContext(contextName, sessionName);
    let page: Awaited<ReturnType<typeof context.newPage>> | null = null;
    const abortHandler = () => {
      if (page && !page.isClosed()) void page.close().catch(() => {});
    };
    task.signal.addEventListener("abort", abortHandler, { once: true });

    try {
      page = await context.newPage();
      await this.bringPageToFront(page, task.signal);
      // 1. Auth Check
      await page.goto(CHANGE_PASSWORD_URL, { waitUntil: "domcontentloaded" });
      this.logger.info("Cek status login Netflix");

      const loginState = await getLoginState(page, 10_000, (pg, timeout) => [
        getPwdCurrentPasswordInput(pg)
          .waitFor({ state: "visible", timeout })
          .then(() => "login"),
      ]);

      if (loginState === "logout") {
        this.logger.info("Belum login, melanjutkan login");
        try {
          await handleLoginPwdNetflix(page, { email, password }, task.signal);
        } catch {
          task.signal.throwIfAborted();
          this.logger.error("Gagal login, fallback dengan reset password");
          await page.goto(CLEAR_COOKIE_URL, { waitUntil: "domcontentloaded" });
          await handleResetPassword(
            page,
            {
              email,
              newPassword,
            },
            (level, message, context) => {
              this.logger.log(level, message, context);
            },
            () => this.subscribeEmailContext(email, resetCtx, task.id),
            (subscriptionId) => this.unsubscribeEmailContext(subscriptionId),
            (eventName, onReconnect) => {
              return this.waitForEmailEvent(
                eventName,
                resetRules,
                email,
                resetCtx,
                "NETFLIX_URL_EXTRACT",
                300_000,
                task.id,
                onReconnect,
              );
            },
            task.signal,
          );
          return await sendNewPasswordToServer(
            {
              apiBaseUrl: this.apiBaseUrl,
              authCredentials: this.authCredentials,
              instanceId: this.instanceId,
            },
            {
              accountId: payload.accountId,
              email: email,
              newPassword,
            },
            (level, message, context, logToDb) => {
              this.logger.log(level, message, context, logToDb);
            },
            task.signal,
          );
        }
      }

      this.logger.info("Login berhasil, melanjutkan ganti password");
      try {
        await handleChangePassword(
          page,
          { email, password, newPassword },
          (level, message, context) => {
            this.logger.log(level, message, context);
          },
          task.signal,
        );
      } catch {
        task.signal.throwIfAborted();
        this.logger.error("Gagal mengubah password, melanjutkan MFA");
        await handleNetflixMFA(
          page,
          { email },
          (level, message, context) => {
            this.logger.log(level, message, context);
          },
          () => this.subscribeEmailContext(email, mfaCtx, task.id),
          (subscriptionId) => this.unsubscribeEmailContext(subscriptionId),
          (eventName, onReconnect) =>
            this.waitForEmailEvent(
              eventName,
              mfaRules,
              email,
              mfaCtx,
              "OTP_EXTRACT",
              300_000,
              task.id,
              onReconnect,
            ),
          task.signal,
        );

        this.logger.info("MFA berhasil, mengulangi ubah password");
        await handleChangePassword(
          page,
          { email, password, newPassword },
          (level, message, context) => {
            this.logger.log(level, message, context);
          },
          task.signal,
        );
      }

      this.logger.info(`Password Netflix ${email} berhasil diubah`);
      await sendNewPasswordToServer(
        {
          apiBaseUrl: this.apiBaseUrl,
          authCredentials: this.authCredentials,
          instanceId: this.instanceId,
        },
        {
          accountId: payload.accountId,
          email: email,
          newPassword,
        },
        (level, message, context, logToDb) => {
          this.logger.log(level, message, context, logToDb);
        },
        task.signal,
      );
    } catch (error) {
      this.logger.error(
        `Failed to reset netflix password for ${email}: ${error instanceof Error ? error.message : String(error)}`,
        { instanceId: this.instanceId },
        {
          level: "NEED_ACTION",
          context: "ResetNetflixPassword",
          customMessage: `‼️ Gagal reset password netflix pada email ${email}\n[${error instanceof Error ? error.message : String(error)}]\n\nSilahkan lakukan reset manual.`,
        },
      );
      throw error;
    } finally {
      try {
        await this.saveSession(contextName, sessionName, context);
      } catch (error) {
        this.logger.warn(
          `Failed to save Netflix session: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        task.signal.removeEventListener("abort", abortHandler);
        await page?.close().catch(() => {});
        await this.closeNamedContext(contextName, context).catch((error) => {
          this.logger.warn(
            `Failed to close Netflix context: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }
    }
  }

  private async waitForEmailEvent(
    eventName: string,
    rules: EmailSubject[],
    mailbox: string,
    context: string,
    expectedExtractMethod: "OTP_EXTRACT" | "NETFLIX_URL_EXTRACT",
    timeout: number,
    taskId?: string,
    onReconnect?: () => Promise<{ eventName: string }>,
  ): Promise<EmailContextEvent> {
    const startTime = Date.now();
    while (Date.now() - startTime < timeout) {
      const timeLeft = timeout - (Date.now() - startTime);
      if (timeLeft <= 0) break;

      const event = await this.waitForSocketEvent<unknown>(
        eventName,
        timeLeft,
        taskId,
        onReconnect,
      );
      let eventObj: unknown;
      if (typeof event === "string") {
        try {
          eventObj = JSON.parse(event);
        } catch {
          throw new Error("Email context event is not valid JSON");
        }
      } else {
        eventObj = event;
      }

      let emailEvent: EmailContextEvent;
      try {
        emailEvent = this.validateEmailContextEvent(
          eventObj,
          mailbox,
          context,
          expectedExtractMethod,
          startTime,
        );
      } catch (error) {
        this.logger.warn(
          `Ignoring invalid email context event: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      if (this.processedEmailEventIds.has(emailEvent.event_id)) {
        this.logger.debug(
          `Ignoring duplicate email context event ${emailEvent.event_id}`,
        );
        continue;
      }
      this.processedEmailEventIds.add(emailEvent.event_id);
      if (this.processedEmailEventIds.size > 1000) {
        const oldest = this.processedEmailEventIds.values().next().value;
        if (oldest) this.processedEmailEventIds.delete(oldest);
      }

      const matches = rules.some(
        (rule) =>
          rule.extract_method === expectedExtractMethod &&
          emailEvent.subject.toLowerCase() === rule.subject.toLowerCase(),
      );
      if (matches) {
        return emailEvent;
      }
      this.logger.info(
        `Received email but subject did not match. Retrying... Subject: "${emailEvent.subject}"`,
      );
    }
    throw new Error(`Timeout waiting for email with matching subject.`);
  }

  private validateEmailContextEvent(
    value: unknown,
    mailbox: string,
    context: string,
    expectedExtractMethod: "OTP_EXTRACT" | "NETFLIX_URL_EXTRACT",
    requestStartedAt: number,
  ): EmailContextEvent {
    if (!value || typeof value !== "object") {
      throw new Error("Invalid email context event payload");
    }
    const event = value as Partial<EmailContextEvent>;
    if (
      event.version !== 1 ||
      typeof event.event_id !== "string" ||
      !event.event_id ||
      typeof event.tenant_id !== "string" ||
      !event.tenant_id ||
      typeof event.mailbox_email !== "string" ||
      event.mailbox_email.toLowerCase() !== mailbox.trim().toLowerCase() ||
      event.context !== context ||
      typeof event.occurred_at !== "string" ||
      Number.isNaN(Date.parse(event.occurred_at)) ||
      typeof event.subject !== "string" ||
      !event.subject ||
      event.extract_method !== expectedExtractMethod ||
      typeof event.data !== "string"
    ) {
      throw new Error("Invalid EmailContextEvent v1 payload");
    }
    const occurredAt = Date.parse(event.occurred_at);
    if (occurredAt < requestStartedAt - 120_000) {
      throw new Error("Email context event predates the current request");
    }
    if (expectedExtractMethod === "OTP_EXTRACT") {
      if (!/^\d{4,8}$/.test(event.data)) {
        throw new Error("Netflix MFA event contains an invalid OTP");
      }
    } else {
      let resetUrl: URL;
      try {
        resetUrl = new URL(event.data);
      } catch {
        throw new Error("Netflix reset event contains an invalid URL");
      }
      const hostname = resetUrl.hostname.toLowerCase();
      if (
        resetUrl.protocol !== "https:" ||
        (hostname !== "netflix.com" && !hostname.endsWith(".netflix.com")) ||
        !resetUrl.pathname.toLowerCase().includes("password")
      ) {
        throw new Error("Netflix reset URL is not an approved Netflix URL");
      }
    }
    return event as EmailContextEvent;
  }
}

import type { Locator, Page } from "playwright-core";

export const getAccountInfo = (page: Page) => page.locator(".account-info");

export const getSubaccountName = (page: Page) =>
  page.locator(".account-info .subaccount-name");

export const getLoginSubaccountButton = (page: Page) =>
  page
    .locator("button, a")
    .filter({
      hasText:
        /Log\s*In dengan Akun Utama\/Sub Akun|Log\s*in with (Main|Primary)\/Sub Account|sla_.*main.*sub.*account/i,
    })
    .first();

export const getOtherAccountLoginButton = (page: Page) =>
  page
    .locator("button, a, [role='button']")
    .filter({
      hasText: /Log\s*in dengan akun lain|Log\s*in with another account/i,
    })
    .first();

/** Stable fallback selectors survive raw i18n keys (`sla_*`) after session expiry. */
export const LOGIN_ACCOUNT_SPECIFIC_SELECTOR =
  'input[placeholder="Nama/nama sub akun/no. handphone/email"], input[placeholder="sla_login_placeholder_account"], input[name="loginKey"]';
export const LOGIN_ACCOUNT_SELECTOR =
  'input.shopee-input__input[type="text"], input[placeholder="Nama/nama sub akun/no. handphone/email"], input[placeholder="sla_login_placeholder_account"], input[name="loginKey"]';
export const LOGIN_PASSWORD_SELECTOR =
  'input.shopee-input__input[type="password"], input[placeholder="Password"], input[placeholder="sla_placeholder_password"], input[name="password"]';
export const LOGIN_SUBMIT_SELECTOR = "button.login-btn";

export const getSubaccountLoginInput = (page: Page) =>
  page.locator(LOGIN_ACCOUNT_SELECTOR).first();

export const getSubaccountPasswordInput = (page: Page) =>
  page.locator(LOGIN_PASSWORD_SELECTOR).first();

export const getLoginSubmitButton = (page: Page) =>
  page.locator(LOGIN_SUBMIT_SELECTOR).first();

export const getLoginAlert = (page: Page) =>
  page.locator('[role="alert"], .shopee-alert, .shopee-input__error').first();

export const OTP_INPUT_SPECIFIC_SELECTOR =
  'input[placeholder="Kode verifikasi (OTP)"], input[placeholder="sla_placeholder_verification_code_simplify"]';
export const OTP_INPUT_SELECTOR =
  'input.shopee-input__input[type="text"], input[placeholder="Kode verifikasi (OTP)"], input[placeholder="sla_placeholder_verification_code_simplify"]';

export const getOtpInput = (page: Page) =>
  page.locator(OTP_INPUT_SELECTOR).last();

export const getOtpVerifyButton = (page: Page) =>
  page.locator(LOGIN_SUBMIT_SELECTOR).first();

export const getOtpResendButton = (page: Page) =>
  page.locator("button.otp-resend").first();

export const getGotItTooltip = (page: Page) =>
  page.getByText("Got it", { exact: true }).first();

export const getCaptchaModal = (page: Page) =>
  page.locator("#sfu-captcha-modal");

export type LoginOutcome =
  | "success"
  | "otp"
  | "invalid_credentials"
  | "captcha"
  | "pending";

export function classifyLoginUrl(url: string): boolean {
  return (
    url.includes("/seller/login") ||
    url.includes("accounts.shopee.co.id") ||
    url.includes("/signin/oauth") ||
    url.includes("account.seller.shopee.com")
  );
}

export function isVerifyCaptchaUrl(url: string): boolean {
  return /\/verify\/captcha/i.test(url);
}

export function isAccountInfoMatching(
  subaccountName: string,
  shopUsername: string,
): boolean {
  const actual = subaccountName.replace(/\s+/g, " ").trim().toLowerCase();
  const expected = shopUsername.trim().toLowerCase();
  if (!actual || !expected) return false;
  return (
    actual === expected ||
    actual.startsWith(`${expected} `) ||
    actual.split(/\s+/).includes(expected)
  );
}

export function isInvalidCredentialMessage(text: string): boolean {
  const value = text.toLowerCase();
  return (
    value.includes("akun atau password salah") ||
    value.includes("invalid") ||
    value.includes("incorrect") ||
    value.includes("salah") ||
    value.includes("wrong password")
  );
}

export function isOtpErrorMessage(text: string): boolean {
  const value = text.toLowerCase();
  return (
    value.includes("verifikasi gagal") ||
    value.includes("otp") ||
    value.includes("kode verifikasi") ||
    value.includes("verification failed")
  );
}

export function parseOtpResendSeconds(text: string): number {
  const match = text.match(/\((\d+)\)/);
  if (!match) return 0;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export interface LoginOutcomeSnapshot {
  url: string;
  accountInfoVisible: boolean;
  otpInputVisible: boolean;
  alertText: string | null;
  captchaModalVisible: boolean;
}

export function classifyLoginOutcome(
  state: LoginOutcomeSnapshot,
): LoginOutcome {
  if (state.accountInfoVisible) return "success";
  if (state.captchaModalVisible || isVerifyCaptchaUrl(state.url)) {
    return "captcha";
  }
  if (state.otpInputVisible) return "otp";
  if (state.alertText && isInvalidCredentialMessage(state.alertText)) {
    return "invalid_credentials";
  }
  return "pending";
}

export const MAX_OTP_ATTEMPTS_DEFAULT = 3;

export type OtpSubmissionOutcome =
  | "success"
  | "captcha"
  | "invalid_credentials"
  | "otp"
  | "pending";

/**
 * Klasifikasi hasil submit OTP. Halaman OTP yang masih tampil tanpa alert
 * bukan hasil final (masih loading/verifikasi), jadi tetap "pending" sampai
 * sukses, captcha, atau alert error baru/berubah muncul.
 */
export function classifyOtpSubmissionSnapshot(
  initialAlertText: string | null,
  snapshot: LoginOutcomeSnapshot,
  alertCleared: boolean,
): OtpSubmissionOutcome {
  if (snapshot.accountInfoVisible) return "success";
  if (snapshot.captchaModalVisible || isVerifyCaptchaUrl(snapshot.url)) {
    return "captcha";
  }
  const initial = initialAlertText?.trim() || null;
  const current = snapshot.alertText?.trim() || null;
  if (current && (current !== initial || alertCleared)) {
    return isInvalidCredentialMessage(current) ? "invalid_credentials" : "otp";
  }
  return "pending";
}

export function evaluateOtpAttempt(
  attempt: number,
  alertText: string | null,
  maxAttempts: number = MAX_OTP_ATTEMPTS_DEFAULT,
): { nextAttempt: number; exhausted: boolean; lastError: string } {
  const nextAttempt = attempt + 1;
  return {
    nextAttempt,
    exhausted: nextAttempt >= maxAttempts,
    lastError: alertText || "Verifikasi OTP gagal",
  };
}

export function shouldResolveManualLogin(state: {
  settled: boolean;
  dashboardInFlight: boolean;
  accountInfoVisible: boolean;
}): boolean {
  return !state.settled && !state.dashboardInFlight && state.accountInfoVisible;
}

export function loginSelectorCandidates() {
  return {
    account: LOGIN_ACCOUNT_SELECTOR,
    password: LOGIN_PASSWORD_SELECTOR,
    submit: LOGIN_SUBMIT_SELECTOR,
    otp: OTP_INPUT_SELECTOR,
    resend: "button.otp-resend",
  };
}

export function getLocator(locatorRoot: Page | Locator, selector: string) {
  return locatorRoot.locator(selector);
}

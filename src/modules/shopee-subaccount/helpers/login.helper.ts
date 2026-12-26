import type { Page } from "playwright-core";
import { sleep } from "../../../utils/time.js";
import { ACCOUNT_WAIT_TIMEOUT_MS, SELLER_HOME_URL } from "../constants.js";
import {
  CaptchaBlockedError,
  CredentialInvalidError,
  LoginCycleFailedError,
} from "../errors.js";
import {
  classifyLoginOutcome,
  classifyLoginUrl,
  classifyOtpSubmissionSnapshot,
  getAccountInfo,
  getCaptchaModal,
  getLoginAlert,
  getLoginSubaccountButton,
  getLoginSubmitButton,
  getOtherAccountLoginButton,
  getOtpInput,
  getOtpResendButton,
  getOtpVerifyButton,
  getSubaccountLoginInput,
  getSubaccountPasswordInput,
  isAccountInfoMatching,
  isInvalidCredentialMessage,
  isVerifyCaptchaUrl,
  LOGIN_ACCOUNT_SPECIFIC_SELECTOR,
  type LoginOutcome,
  type LoginOutcomeSnapshot,
  OTP_INPUT_SPECIFIC_SELECTOR,
  type OtpSubmissionOutcome,
  parseOtpResendSeconds,
} from "../locators/login.js";
import {
  LANGUAGE_MODAL_WAIT_MS,
  selectLanguage,
  waitAndSelectLanguage,
} from "./language-selector.helper.js";

export { classifyLoginOutcome } from "../locators/login.js";

export async function readLoginOutcomeSnapshot(
  page: Page,
): Promise<LoginOutcomeSnapshot> {
  const url = page.url();
  const safeVisible = async (
    locator: ReturnType<Page["locator"]>,
  ): Promise<boolean> =>
    locator
      .first()
      .isVisible()
      .catch(() => false);
  const accountInfoVisible = await safeVisible(getAccountInfo(page));
  const otpInputVisible =
    !accountInfoVisible &&
    ((await safeVisible(page.locator(OTP_INPUT_SPECIFIC_SELECTOR).last())) ||
      (await safeVisible(getOtpResendButton(page))));
  const captchaModalVisible = await page
    .evaluate(() => {
      const doc = (globalThis as any).document;
      const modal = doc?.querySelector("#sfu-captcha-modal");
      if (!modal) return false;
      return (
        (modal.offsetHeight ?? 0) > 0 ||
        modal.classList?.contains("open") ||
        modal.style?.display === "block"
      );
    })
    .catch(() => false);
  let alertText: string | null = null;
  try {
    if (await safeVisible(getLoginAlert(page))) {
      alertText = ((await getLoginAlert(page).textContent()) ?? "").trim();
      if (!alertText) alertText = null;
    }
  } catch {
    alertText = null;
  }
  return {
    url,
    accountInfoVisible,
    otpInputVisible,
    alertText,
    captchaModalVisible,
  };
}

/**
 * True when the current page is a Seller Center login/OTP page or otherwise
 * shows login-required indicators (session expired / redirected to login).
 */
export async function isLoginPageVisible(page: Page): Promise<boolean> {
  const snapshot = await readLoginOutcomeSnapshot(page);
  if (snapshot.accountInfoVisible) return false;
  if (classifyLoginUrl(snapshot.url)) return true;
  if (snapshot.alertText && isInvalidCredentialMessage(snapshot.alertText)) {
    return true;
  }
  // Do not treat generic `.shopee-input__input[type=text]` elements as login
  // evidence: order/chat pages can contain such inputs while `.account-info`
  // is still rendering. Only explicit login/OTP controls count here.
  const checks = await Promise.all(
    [
      page.locator(LOGIN_ACCOUNT_SPECIFIC_SELECTOR).first(),
      page.locator(OTP_INPUT_SPECIFIC_SELECTOR).last(),
      getLoginSubmitButton(page),
      getLoginSubaccountButton(page),
    ].map((locator) =>
      locator
        .first()
        .isVisible()
        .catch(() => false),
    ),
  );
  return checks.some(Boolean);
}

export async function waitForLoginOutcome(
  page: Page,
  timeoutMs = 30_000,
  signal?: AbortSignal,
): Promise<{ outcome: LoginOutcome; snapshot: LoginOutcomeSnapshot }> {
  const started = Date.now();
  let snapshot = await readLoginOutcomeSnapshot(page);
  while (Date.now() - started < timeoutMs) {
    signal?.throwIfAborted();
    snapshot = await readLoginOutcomeSnapshot(page);
    const outcome = classifyLoginOutcome(snapshot);
    if (outcome !== "pending") return { outcome, snapshot };
    await sleep(350, signal);
  }
  return { outcome: "pending", snapshot };
}

export async function openLoginPage(page: Page): Promise<void> {
  await page.goto(SELLER_HOME_URL, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("domcontentloaded").catch(() => {});
  await waitAndSelectLanguage(page, LANGUAGE_MODAL_WAIT_MS).catch(() => false);
  await selectLanguage(page).catch(() => {});
}

export async function openSubaccountForm(
  page: Page,
  timeoutMs = 30_000,
): Promise<void> {
  // The language modal can appear after the login form is already visible.
  await waitAndSelectLanguage(page, 5_000).catch(() => false);
  const button = getLoginSubaccountButton(page);
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await button.isVisible().catch(() => false)) break;
    await sleep(350);
    await selectLanguage(page).catch(() => {});
  }
  // Make sure a late modal is dismissed before the click can navigate away.
  await waitAndSelectLanguage(page, 2_000).catch(() => false);
  await selectLanguage(page).catch(() => {});
  await button.click({ timeout: timeoutMs });
  await sleep(500);
  const accountInput = getSubaccountLoginInput(page);
  const otherAccountButton = getOtherAccountLoginButton(page);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await accountInput.isVisible().catch(() => false)) return;
    if (await otherAccountButton.isVisible().catch(() => false)) {
      // Shopee sometimes remembers the main account and shows an account
      // chooser instead of the subaccount credential form.
      await otherAccountButton.click({ timeout: 5000 }).catch(() => {});
      await sleep(600);
      continue;
    }
    await sleep(300);
  }
  await accountInput.waitFor({ state: "visible", timeout: 5000 });
}

export async function submitSubaccountCredentials(
  page: Page,
  loginKey: string,
  password: string,
): Promise<void> {
  await openSubaccountForm(page);
  await waitAndSelectLanguage(page, 2_000).catch(() => false);
  await selectLanguage(page).catch(() => {});
  await getSubaccountLoginInput(page).fill(loginKey);
  await getSubaccountPasswordInput(page).fill(password);
  await getLoginSubmitButton(page).click();
}

export async function waitForCredentialOutcome(
  page: Page,
  timeoutMs = 30_000,
  signal?: AbortSignal,
): Promise<{
  outcome: LoginOutcome;
  snapshot: LoginOutcomeSnapshot;
}> {
  return waitForLoginOutcome(page, timeoutMs, signal);
}

export async function submitOtpAndWait(
  page: Page,
  value: string,
  timeoutMs = 20_000,
  signal?: AbortSignal,
): Promise<{ outcome: OtpSubmissionOutcome; snapshot: LoginOutcomeSnapshot }> {
  const before = await readLoginOutcomeSnapshot(page);
  const initialAlertText = before.alertText?.trim() || null;
  let alertCleared = initialAlertText === null;
  await getOtpInput(page).fill(value);
  await getOtpVerifyButton(page).click();
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    signal?.throwIfAborted();
    const snapshot = await readLoginOutcomeSnapshot(page);
    const currentAlert = snapshot.alertText?.trim() || null;
    if (!currentAlert) alertCleared = true;
    const outcome = classifyOtpSubmissionSnapshot(
      initialAlertText,
      snapshot,
      alertCleared,
    );
    if (outcome !== "pending") {
      return { outcome, snapshot };
    }
    await sleep(250, signal);
  }
  return {
    outcome: "pending",
    snapshot: await readLoginOutcomeSnapshot(page),
  };
}

export async function getCurrentAlertText(page: Page): Promise<string | null> {
  try {
    const alert = getLoginAlert(page);
    if (!(await alert.isVisible().catch(() => false))) return null;
    const text = ((await alert.textContent()) ?? "").trim();
    return text || null;
  } catch {
    return null;
  }
}

export async function resendOtpIfEnabled(
  page: Page,
): Promise<{ clicked: boolean; cooldownSeconds: number }> {
  const button = getOtpResendButton(page);
  if (!(await button.isVisible().catch(() => false))) {
    return { clicked: false, cooldownSeconds: 0 };
  }
  const enabled = await button.isEnabled().catch(() => false);
  if (!enabled) {
    const text = ((await button.textContent()) ?? "").trim();
    return { clicked: false, cooldownSeconds: parseOtpResendSeconds(text) };
  }
  await button.click();
  await sleep(800);
  let text = "";
  for (let attempt = 0; attempt < 10; attempt++) {
    text = ((await button.textContent().catch(() => "")) ?? "").trim();
    if (parseOtpResendSeconds(text) > 0) break;
    await sleep(250);
  }
  const parsed = parseOtpResendSeconds(text);
  return { clicked: true, cooldownSeconds: parsed > 0 ? parsed : 60 };
}

export async function finishLoginAfterOtp(
  page: Page,
  signal?: AbortSignal,
): Promise<void> {
  let snapshot = await readLoginOutcomeSnapshot(page);
  let outcome = classifyLoginOutcome(snapshot);
  if (outcome === "captcha") {
    await page
      .goto(SELLER_HOME_URL, { waitUntil: "domcontentloaded" })
      .catch(() => {});
    const waited = await waitForLoginOutcome(
      page,
      ACCOUNT_WAIT_TIMEOUT_MS,
      signal,
    );
    outcome = waited.outcome;
    snapshot = waited.snapshot;
  }
  if (outcome === "captcha" || isVerifyCaptchaUrl(page.url())) {
    throw new CaptchaBlockedError("Shopee meminta verifikasi captcha");
  }
  if (outcome !== "success") {
    throw new LoginCycleFailedError(
      "Login tidak mencapai dashboard setelah OTP diverifikasi",
    );
  }
}

export async function assertLoggedInAsShop(
  page: Page,
  shopUsername: string,
  timeoutMs = ACCOUNT_WAIT_TIMEOUT_MS,
): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const account = getAccountInfo(page);
      if (await account.isVisible().catch(() => false)) {
        const name = (
          (await page
            .locator(".account-info .subaccount-name")
            .first()
            .textContent()
            .catch(() => "")) ?? ""
        ).trim();
        const full = (
          (await account.textContent().catch(() => "")) ?? ""
        ).trim();
        if (
          isAccountInfoMatching(name, shopUsername) ||
          (!name && isAccountInfoMatching(full, shopUsername))
        ) {
          return true;
        }
      }
    } catch {
      // Navigation can destroy the execution context momentarily.
    }
    await sleep(350);
  }
  return false;
}

export async function handleCaptchaFallback(
  page: Page,
  destinationUrl: string,
): Promise<void> {
  if (isVerifyCaptchaUrl(page.url())) {
    await page.goto(destinationUrl, { waitUntil: "domcontentloaded" });
    await sleep(600);
    if (isVerifyCaptchaUrl(page.url())) {
      throw new CaptchaBlockedError(
        `Masih terredirect ke /verify/captcha setelah goto ulang ${destinationUrl}`,
      );
    }
  }
  const modalVisible = await page
    .evaluate(() => {
      const doc = (globalThis as any).document;
      const modal = doc?.querySelector("#sfu-captcha-modal");
      if (!modal) return false;
      return (
        (modal.offsetHeight ?? 0) > 0 ||
        modal.classList?.contains("open") ||
        modal.style?.display === "block"
      );
    })
    .catch(() => false);
  if (modalVisible) {
    // Fallback when live assist is disabled: attempt to close via the X svg
    // once; otherwise abort/retry instead of hanging forever.
    const frame = page
      .frames()
      .find(
        (candidate) =>
          candidate.name() === "sfu-captcha-modal-iframe" ||
          /verify\/(captcha|traffic)/.test(candidate.url()),
      );
    if (frame) {
      const count = await frame
        .locator("svg")
        .count()
        .catch(() => 0);
      if (count > 0) {
        await frame
          .locator("svg")
          .first()
          .click({ timeout: 5000 })
          .catch(() => {});
        await sleep(1000);
      }
    }
    const stillVisible = await page
      .evaluate(() => {
        const doc = (globalThis as any).document;
        const modal = doc?.querySelector("#sfu-captcha-modal");
        if (!modal) return false;
        return (modal.offsetHeight ?? 0) > 0;
      })
      .catch(() => false);
    if (stillVisible) {
      throw new CaptchaBlockedError("Modal captcha Shopee tidak dapat ditutup");
    }
  }
}

export function computeLoginBackoffMs(failureCount: number): number {
  const exponent = Math.max(0, failureCount - 1);
  return Math.min(30_000, 2_000 * 2 ** exponent);
}

export function createCredentialInvalidError(alertText: string): Error {
  return new CredentialInvalidError(
    alertText || "Akun atau Password salah, silakan coba lagi",
  );
}

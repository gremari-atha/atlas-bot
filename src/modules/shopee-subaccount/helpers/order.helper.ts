import {
  type Locator,
  type Page,
  errors as PlaywrightError,
} from "playwright-core";
import { ElementNotFoundError } from "../../../types/errors.js";
import { sleep } from "../../../utils/time.js";
import {
  CHAT_SEND_CONFIRM_DELAY_MS,
  CHAT_SEND_MAX_ATTEMPTS,
  MIN_WAIT_TIME_MS,
  ORDER_CARD_ID_ATTRIBUTE,
  STATUS_PATTERNS,
} from "../constants.js";
import { ShopMismatchError } from "../errors.js";
import { isVerifyCaptchaUrl } from "../locators/login.js";
import {
  getAturPengirimanButton,
  getBuyerUsername,
  getChatButton,
  getConfirmModal,
  getJKPAcceptButton,
  getJKTAcceptButton,
  getKirimButton,
  getMiniChatModeOption,
  getMiniChatPanel,
  getMiniChatTextarea,
  getMiniChatTrigger,
  getOrderCards,
  getOrderStatus,
  getPriceAmount,
  getProductList,
  getProductMeta,
  getProductName,
  getProductPrice,
  getProductQty,
  getTotalPriceCard,
} from "../locators/order-detail.js";
import { isLoginPageVisible } from "./login.helper.js";
import { isCurrentShop, readAccountSubaccountName } from "./shop.helper.js";

export async function extractOrderIds(
  page: Page,
): Promise<{ orderIds: string[]; message: string | null }> {
  const cards = getOrderCards(page);
  let orderIds: string[] = [];
  let message: string | null = null;
  try {
    await cards
      .first()
      .waitFor({ state: "visible", timeout: MIN_WAIT_TIME_MS });
    const hrefs = await cards.evaluateAll(
      (elements, attribute) =>
        elements.map((element) => element.getAttribute(attribute)),
      ORDER_CARD_ID_ATTRIBUTE,
    );
    orderIds = hrefs
      .map((href) => (href ? href.trim().split("/").pop() : null))
      .filter((id): id is string => Boolean(id));
  } catch (error) {
    if (!(error instanceof PlaywrightError.TimeoutError)) {
      message = `Order card error: ${(error as Error).message}`;
    }
  }
  return { orderIds, message };
}

export function requireElement<T>(
  value: T | null | undefined,
  message: string,
): T {
  if (value === null || value === undefined) {
    throw new ElementNotFoundError(message);
  }
  return value;
}

export async function checkOrderState(
  page: Page,
): Promise<"jkt" | "jkp" | "processed"> {
  const orderStatus = getOrderStatus(page);
  const kirimButton = getKirimButton(page);
  const aturPengirimanButton = getAturPengirimanButton(page);
  try {
    return await Promise.race([
      kirimButton.waitFor({ state: "visible" }).then(() => "jkt" as const),
      aturPengirimanButton
        .waitFor({ state: "visible" })
        .then(() => "jkp" as const),
      orderStatus
        .waitFor({ state: "visible" })
        .then(() => "processed" as const),
    ]);
  } catch {
    throw new ElementNotFoundError(
      "tombol modal kirim atau status order tidak ditemukan",
    );
  }
}

export async function extractUsername(page: Page, orderId: string) {
  let username = orderId;
  let message: string | null = null;
  try {
    const usernameLocator = getBuyerUsername(page);
    await usernameLocator.waitFor({ state: "attached" });
    username = ((await usernameLocator.textContent()) ?? orderId).trim();
  } catch {
    message = `${orderId}: username tidak ditemukan, menggunakan order ID`;
  }
  return { username, message };
}

export async function extractProducts(
  page: Page,
): Promise<{ name: string; qty: number; price: number; variant?: string }[]> {
  const productRowLocator = getProductList(page);
  try {
    await productRowLocator.first().waitFor({ state: "attached" });
  } catch {
    throw new ElementNotFoundError(
      "List produk di halaman pesanan tidak ditemukan",
    );
  }
  const rows = await productRowLocator.all();
  if (!rows.length) {
    throw new ElementNotFoundError(
      "List produk di halaman pesanan tidak ditemukan",
    );
  }
  const productsWithInvalid = await Promise.all(
    rows.map(async (row) => {
      const [name, variant, qty, price] = await Promise.all([
        getProductName(row)
          .first()
          .textContent({ timeout: 1000 })
          .catch(() => null),
        getProductMeta(row)
          .first()
          .textContent({ timeout: 1000 })
          .catch(() => null),
        getProductQty(row)
          .first()
          .textContent({ timeout: 1000 })
          .catch(() => null),
        getProductPrice(row)
          .first()
          .textContent({ timeout: 1000 })
          .catch(() => null),
      ]);
      let normalizedVariant: string | undefined;
      if (variant) {
        const trimmed = variant.trim();
        if (trimmed.toLowerCase().startsWith("variasi:")) {
          normalizedVariant = trimmed.replace(/^variasi:\s*/i, "").trim();
        } else if (trimmed.toLowerCase().startsWith("variation:")) {
          normalizedVariant = trimmed.replace(/^variation:\s*/i, "").trim();
        } else {
          normalizedVariant = trimmed || undefined;
        }
      }
      return {
        name: name?.trim() ?? "",
        variant: normalizedVariant,
        qty: qty ? Number.parseInt(qty.trim().replace(/\D+/g, ""), 10) : 0,
        price: price
          ? Number.parseInt(price.trim().replace(/\D+/g, ""), 10)
          : 0,
      };
    }),
  );
  const products = productsWithInvalid.filter((p) => !!p.name && p.qty > 0);
  if (!products.length) {
    throw new ElementNotFoundError(
      "nama atau qty dalam list produk tidak ditemukan",
    );
  }
  return products;
}

export async function extractTotalPrice(page: Page): Promise<number> {
  const totalPriceCard = getTotalPriceCard(page);
  const priceLocator = getPriceAmount(totalPriceCard);
  try {
    await priceLocator.waitFor({ state: "attached" });
  } catch {
    throw new ElementNotFoundError("harga total pesanan tidak ditemukan");
  }
  return Number.parseInt(
    (await priceLocator.textContent())?.replace(/\D+/g, "") || "0",
    10,
  );
}

export async function processShipping(
  page: Page,
  signal?: AbortSignal,
): Promise<"jkt" | "jkp"> {
  const kirimButton = getKirimButton(page);
  const aturPengirimanButton = getAturPengirimanButton(page);
  let jasaKirim: "jkt" | "jkp";
  try {
    jasaKirim = await Promise.race([
      kirimButton
        .first()
        .click()
        .then(() => "jkt" as const),
      aturPengirimanButton
        .first()
        .click()
        .then(() => "jkp" as const),
    ]);
  } catch {
    throw new ElementNotFoundError("tombol modal kirim tidak ditemukan");
  }
  const confirmModalBox = getConfirmModal(page);
  const jktAccButton = getJKTAcceptButton(confirmModalBox);
  const jkpAccButton = getJKPAcceptButton(confirmModalBox);
  try {
    await Promise.race([
      jktAccButton.first().click(),
      jkpAccButton.first().click(),
    ]);
  } catch {
    throw new ElementNotFoundError("tombol konfirmasi kirim tidak ditemukan");
  }
  if (jasaKirim === "jkt") {
    await Promise.race([
      jktAccButton.waitFor({ state: "hidden" }),
      sleep(MIN_WAIT_TIME_MS, signal),
    ]);
  } else {
    await Promise.race([
      jkpAccButton.waitFor({ state: "hidden" }),
      sleep(MIN_WAIT_TIME_MS, signal),
    ]);
  }
  return jasaKirim;
}

export function countOccurrences(text: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let index = 0;
  while (true) {
    const found = text.indexOf(needle, index);
    if (found === -1) return count;
    count++;
    index = found + needle.length;
  }
}

export async function isCaptchaModalVisible(page: Page): Promise<boolean> {
  return page
    .evaluate(() => {
      const doc = (globalThis as any).document;
      if (!doc) return false;
      const modal = doc.querySelector("#sfu-captcha-modal");
      if (
        modal &&
        (modal.offsetHeight > 0 || modal.classList?.contains("open"))
      ) {
        return true;
      }
      const iframes = Array.from(doc.querySelectorAll("iframe")) as any[];
      return iframes.some((frame) => {
        const rect = frame.getBoundingClientRect?.();
        return (
          (rect?.width || rect?.height) &&
          /\/verify\/(traffic|captcha)/.test(frame.getAttribute("src") || "")
        );
      });
    })
    .catch(() => false);
}

export interface OrderChatOptions {
  signal?: AbortSignal;
  onCaptcha?: () => Promise<void>;
  onLoginNeeded?: () => Promise<void>;
  timeoutMs?: number;
}

async function maybeHandleCaptcha(
  page: Page,
  options: OrderChatOptions,
): Promise<boolean> {
  if (
    options.onCaptcha &&
    ((await isCaptchaModalVisible(page)) || isVerifyCaptchaUrl(page.url()))
  ) {
    await options.onCaptcha();
    return true;
  }
  return false;
}

async function maybeHandleLogin(
  page: Page,
  options: OrderChatOptions,
): Promise<boolean> {
  if (options.onLoginNeeded && (await isLoginPageVisible(page))) {
    await options.onLoginNeeded();
    return true;
  }
  return false;
}

export async function ensureMiniChatModeRespon(
  page: Page,
  options: OrderChatOptions = {},
): Promise<void> {
  const trigger = getMiniChatTrigger(page);
  if (!(await trigger.isVisible().catch(() => false))) return;
  let mode = ((await trigger.innerText().catch(() => "")) ?? "").trim();
  if (/Mode Respon/i.test(mode)) return;
  await options.signal?.throwIfAborted?.();
  await trigger.click({ timeout: 5000 });
  await sleep(600, options.signal);
  await maybeHandleCaptcha(page, options);
  const option = getMiniChatModeOption(page);
  await option.waitFor({ state: "visible", timeout: 10_000 });
  await option.click({ timeout: 5000, force: true });
  for (let i = 0; i < 30; i++) {
    mode = ((await trigger.innerText().catch(() => "")) ?? "").trim();
    if (/Mode Respon/i.test(mode)) return;
    await sleep(300, options.signal);
  }
}

export async function ensureOrderChatOpen(
  page: Page,
  buyerUsername: string,
  options: OrderChatOptions = {},
): Promise<Locator> {
  const timeoutMs = options.timeoutMs ?? 35_000;
  const started = Date.now();
  const chatButton = getChatButton(page).first();
  let clickedFirst = false;
  let switchedMode = false;
  let clickedSecond = false;

  while (Date.now() - started < timeoutMs) {
    options.signal?.throwIfAborted();
    const urlBefore = page.url();
    const captchaHandled = await maybeHandleCaptcha(page, options);
    const loginHandled = captchaHandled
      ? false
      : await maybeHandleLogin(page, options);
    if (captchaHandled || loginHandled) {
      if (loginHandled || page.url() !== urlBefore) {
        clickedFirst = false;
        switchedMode = false;
        clickedSecond = false;
      }
      continue;
    }
    const textarea = getMiniChatTextarea(page);
    if (await textarea.isVisible().catch(() => false)) {
      const sidebarText = (
        (await getMiniChatPanel(page)
          .innerText()
          .catch(() => "")) ?? ""
      )
        .replace(/\s+/g, " ")
        .trim();
      if (sidebarText.includes(buyerUsername)) {
        return textarea;
      }
    }
    const gotIt = page.getByText("Got it", { exact: true }).first();
    if (await gotIt.isVisible().catch(() => false)) {
      await gotIt.click().catch(() => {});
      await sleep(300, options.signal);
    }
    if (!clickedFirst) {
      await chatButton.click({ timeout: 10_000 });
      clickedFirst = true;
      await sleep(1500, options.signal);
      if (await maybeHandleCaptcha(page, options)) {
        clickedFirst = false;
        switchedMode = false;
        clickedSecond = false;
      }
      continue;
    }
    const trigger = getMiniChatTrigger(page);
    if (await trigger.isVisible().catch(() => false)) {
      if (!switchedMode) {
        await ensureMiniChatModeRespon(page, options);
        switchedMode = true;
        await sleep(800, options.signal);
        if (await maybeHandleCaptcha(page, options)) {
          clickedFirst = false;
          switchedMode = false;
          clickedSecond = false;
        }
        continue;
      }
      if (!clickedSecond) {
        await chatButton.click({ timeout: 10_000 }).catch(() => {});
        clickedSecond = true;
        await sleep(1200, options.signal);
        if (await maybeHandleCaptcha(page, options)) {
          clickedFirst = false;
          switchedMode = false;
          clickedSecond = false;
        }
        continue;
      }
    }
    await sleep(400, options.signal);
  }
  // Final guard: if captcha/login blocked the whole timeout, surface it.
  if (await isCaptchaModalVisible(page)) {
    if (options.onCaptcha) await options.onCaptcha();
  }
  if (options.onLoginNeeded && (await isLoginPageVisible(page))) {
    await options.onLoginNeeded();
  }
  throw new Error(
    `Percakapan mini-chat untuk pembeli ${buyerUsername} tidak terbuka`,
  );
}

export async function sendMiniChatMessage(
  page: Page,
  message: string,
  options: OrderChatOptions = {},
): Promise<void> {
  options.signal?.throwIfAborted();
  if (await maybeHandleCaptcha(page, options)) {
    throw new Error("Captcha muncul saat mengirim chat; ulangi dari buka chat");
  }
  if (await maybeHandleLogin(page, options)) {
    throw new Error(
      "Sesi login berubah saat mengirim chat; ulangi dari buka chat",
    );
  }
  const textarea = getMiniChatTextarea(page);
  await textarea.waitFor({ state: "visible", timeout: 10_000 });
  const readSidebarText = async () =>
    (
      (await getMiniChatPanel(page)
        .innerText()
        .catch(() => "")) ?? ""
    )
      .replace(/\s+/g, " ")
      .trim();
  const beforeText = await readSidebarText();
  const beforeCount = countOccurrences(beforeText, message);
  await textarea.click();
  await textarea.fill(message);
  if ((await textarea.inputValue()) !== message) {
    throw new Error("Pesan gagal diisi ke textarea mini-chat");
  }
  for (let attempt = 1; attempt <= CHAT_SEND_MAX_ATTEMPTS; attempt++) {
    options.signal?.throwIfAborted();
    await textarea.press("Enter");
    await sleep(CHAT_SEND_CONFIRM_DELAY_MS, options.signal);
    const value = await textarea.inputValue().catch(() => message);
    if (value !== "") continue;
    const started = Date.now();
    while (Date.now() - started < 9000) {
      const afterText = await readSidebarText();
      const afterCount = countOccurrences(afterText, message);
      if (afterCount > beforeCount) return;
      await sleep(350, options.signal);
    }
    await textarea.fill(message);
  }
  throw new Error(
    "pesan mini-chat gagal diverifikasi terkirim (isi sidebar tidak berubah)",
  );
}

export async function sendOrderChatMessages(
  page: Page,
  buyerUsername: string,
  messages: string[],
  options: OrderChatOptions = {},
): Promise<void> {
  for (const message of messages) {
    options.signal?.throwIfAborted();
    await ensureOrderChatOpen(page, buyerUsername, options);
    await sendMiniChatMessage(page, message, options);
  }
}

export const SHOP_ASSERT_TIMEOUT_MS = 5_000;

export async function assertCurrentShopOrThrow(
  page: Page,
  shopUsername: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? SHOP_ASSERT_TIMEOUT_MS;
  const started = Date.now();
  while (true) {
    options.signal?.throwIfAborted();
    if (await isCurrentShop(page, shopUsername)) return;
    if (Date.now() - started >= timeoutMs) break;
    await sleep(250, options.signal);
  }
  const info = await readAccountSubaccountName(page);
  throw new ShopMismatchError(
    `Toko aktif "${info.name || info.fullText || "tidak diketahui"}" tidak cocok dengan ${shopUsername}`,
  );
}

export function composeOrderMessages(
  config: {
    message_before?: string[];
    message_after?: string[];
  },
  accountTemplates: string[],
): string[] {
  let messages = [...accountTemplates];
  if (config.message_before?.length) {
    messages = [...config.message_before, ...messages];
  }
  if (config.message_after?.length) {
    messages = [...messages, ...config.message_after];
  }
  return messages;
}

export function computeFollowUpDueAt(
  now: Date,
  intervalDays: number | undefined,
): string {
  const days =
    typeof intervalDays === "number" &&
    Number.isFinite(intervalDays) &&
    intervalDays > 0
      ? intervalDays
      : 1;
  return new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
}

export function isNonRetryOrderError(error: unknown): boolean {
  const name = error instanceof Error ? error.name : "";
  return [
    "AlreadyProcessedError",
    "NoAccountError",
    "NoProductBindError",
    "TransactionExistNoAccountError",
  ].includes(name);
}

export async function waitForChatHeader(
  page: Page,
  username: string,
  timeoutMs = 10_000,
): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const matched = await page
      .evaluate((target: string) => {
        const doc = (globalThis as any).document;
        if (!doc) return false;
        const clean = (value: unknown) =>
          String(value ?? "")
            .replace(/\s+/g, " ")
            .trim();
        const visible = (element: any) =>
          Boolean(
            element &&
              (element.offsetWidth ||
                element.offsetHeight ||
                element.getClientRects().length),
          );
        const elements = Array.from(doc.querySelectorAll("div, span")) as any[];
        return elements.some((element) => {
          if (!visible(element)) return false;
          if (element.children.length > 1) return false;
          if (clean(element.innerText) !== target) return false;
          if (element.closest(".sidebar-panel div[role='rowgroup']")) {
            return false;
          }
          return true;
        });
      }, username)
      .catch(() => false);
    if (matched) return true;
    await sleep(300);
  }
  return false;
}

export async function waitForChatBubblesLoaded(
  page: Page,
  timeoutMs = 12_000,
): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const count = await page
      .locator('[data-cy^="webchat-message-"]')
      .count()
      .catch(() => 0);
    if (count > 0) return true;
    await sleep(350);
  }
  return false;
}

export async function refreshOrderList(page: Page) {
  try {
    await page
      .getByRole("button", { name: "Terapkan" })
      .first()
      .click({ timeout: 2000 });
  } catch {
    await page.reload({ waitUntil: "domcontentloaded" });
  }
}

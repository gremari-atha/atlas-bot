import type { Locator, Page } from "playwright-core";
import { sleep } from "../../../utils/time.js";
import { CHAT_SEND_CONFIRM_DELAY_MS, MIN_WAIT_TIME_MS } from "../constants.js";
import {
  getAgentTab,
  getChatRows,
  getModeResponOption,
  getModeTrigger,
  getPelangganTab,
  getWebchatLastSendBubble,
  getWebchatTextareaFallback,
  normalizeShopName,
} from "../locators/chat.js";
import {
  getMiniChatPanel,
  getMiniChatTextarea,
} from "../locators/order-detail.js";
import { isLoginPageVisible } from "./login.helper.js";
import {
  ensureOrderChatOpen,
  isCaptchaModalVisible,
  sendMiniChatMessage,
} from "./order.helper.js";
import { scrollChatListToTop } from "./shop.helper.js";

export type ChatRowStatus = "unread" | "closed" | "replied_active";

export interface ChatRow {
  index: number;
  username: string;
  time: string;
  preview: string;
  shopRaw: string;
  shopName: string;
  status: ChatRowStatus;
  badge: string;
}

export function classifyBadgeText(text: string): ChatRowStatus {
  const value = text.trim();
  if (/^\d+\+?$/.test(value)) return "unread";
  if (/^ditutup$/i.test(value)) return "closed";
  return "replied_active";
}

export async function readChatRows(page: Page): Promise<ChatRow[]> {
  try {
    return await page.evaluate(() => {
      const doc = (globalThis as any).document;
      if (!doc) return [];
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
      const rows = Array.from(
        doc.querySelectorAll(
          '.shopee-react-checkbox-group [role="rowgroup"] > div',
        ),
      ) as any[];
      const normalizedShop = (value: string) =>
        value
          .trim()
          .replace(/^\(ID\)\s*/i, "")
          .replace(/\s+/g, " ")
          .trim();
      return rows
        .map((row, index) => {
          if (!visible(row)) return null;
          const content = row.children?.[0];
          const column = content?.children?.[1] ?? content?.children?.[0];
          const topRow = column?.children?.[0];
          const previewRow = column?.children?.[1];
          const shopRow = column?.children?.[2];
          const usernameEl = topRow?.children?.[0]?.children?.[0];
          const timeEl = topRow?.children?.[1];
          const previewEl =
            previewRow?.children?.[0]?.querySelector?.("span[title]") ??
            previewRow?.children?.[0];
          const badgeParent = previewRow?.children?.[1];
          const badgeEl = badgeParent?.querySelector?.(":scope > div");
          const shopEl = shopRow?.lastElementChild;
          const username = clean(
            typeof usernameEl?.innerText === "string"
              ? usernameEl.innerText
              : usernameEl?.textContent,
          );
          const shopRaw = clean(
            typeof shopEl?.innerText === "string"
              ? shopEl.innerText
              : shopEl?.textContent,
          );
          const badge = clean(
            typeof badgeEl?.innerText === "string"
              ? badgeEl.innerText
              : badgeEl?.textContent,
          );
          const preview = clean(
            previewEl?.getAttribute?.("title") ?? previewEl?.innerText ?? "",
          );
          if (!username) return null;
          const status = !badgeEl
            ? "replied_active"
            : /^\d+\+?$/.test(badge)
              ? "unread"
              : /^ditutup$/i.test(badge)
                ? "closed"
                : "replied_active";
          return {
            index,
            username,
            time: clean(
              typeof timeEl?.innerText === "string"
                ? timeEl.innerText
                : timeEl?.textContent,
            ),
            preview,
            shopRaw,
            shopName: normalizedShop(shopRaw),
            status,
            badge,
          };
        })
        .filter((row) => row !== null) as any;
    });
  } catch {
    return [];
  }
}

/**
 * Normalize the DOM raw status using the confirmed classification rules.
 * Kept as a pure post-processor so tests can exercise the filter contract.
 */
export function normalizeChatRows(
  rawRows: Array<{
    index: number;
    username: string;
    time: string;
    preview: string;
    shopRaw: string;
    badge?: string;
  }>,
): ChatRow[] {
  return rawRows.map((row) => ({
    index: row.index,
    username: row.username,
    time: row.time,
    preview: row.preview,
    shopRaw: row.shopRaw,
    shopName: normalizeShopName(row.shopRaw),
    badge: row.badge ?? "",
    status: classifyBadgeText(row.badge ?? ""),
  }));
}

export function selectChatCandidates(
  rows: ChatRow[],
  pendingKeys: Set<string>,
): ChatRow[] {
  return rows.filter((row) => {
    if (
      row.username.includes(" telah ") ||
      row.username.includes(" telah bergabung")
    ) {
      return false;
    }
    if (row.status === "unread") return true;
    if (row.status === "closed") return false;
    const key = `${row.username}\u0000${row.shopName}`;
    return pendingKeys.has(key);
  });
}

export async function findRowIndex(
  page: Page,
  username: string,
  shopName: string,
): Promise<number> {
  const rows = await readChatRows(page);
  const targetShop = normalizeShopName(shopName).toLowerCase();
  return (
    rows.find(
      (row) =>
        row.username === username && row.shopName.toLowerCase() === targetShop,
    )?.index ?? -1
  );
}

async function handleLoginRedirect(
  page: Page,
  options: { onLoginNeeded?: () => Promise<void> },
): Promise<boolean> {
  if (options.onLoginNeeded && (await isLoginPageVisible(page))) {
    await options.onLoginNeeded();
    return true;
  }
  return false;
}

async function ensureWebchatModeRespon(
  page: Page,
  options: {
    signal?: AbortSignal;
    onCaptcha?: () => Promise<void>;
  },
  triggerTimeoutMs = 30_000,
): Promise<{ mode: string; switched: boolean }> {
  const trigger = getModeTrigger(page);
  await trigger.waitFor({ state: "visible", timeout: triggerTimeoutMs });
  let mode = ((await trigger.innerText().catch(() => "")) ?? "").trim();
  if (/Mode Respon/i.test(mode)) return { mode, switched: false };

  let switched = false;
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    options.signal?.throwIfAborted();
    if (await isCaptchaModalVisible(page)) await options.onCaptcha?.();
    const option = getModeResponOption(page);
    if (!(await option.isVisible().catch(() => false))) {
      await trigger.click({ timeout: 5000 }).catch((error) => {
        lastError = error;
      });
      await sleep(600, options.signal);
    }
    if (await isCaptchaModalVisible(page)) await options.onCaptcha?.();
    const appeared = await option
      .waitFor({ state: "visible", timeout: 5000 })
      .then(() => true)
      .catch(() => false);
    if (!appeared) {
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(300, options.signal);
      continue;
    }
    await option.click({ timeout: 5000, force: true });
    switched = true;
    for (let i = 0; i < 30; i++) {
      mode = ((await trigger.innerText().catch(() => "")) ?? "").trim();
      if (/Mode Respon/i.test(mode)) return { mode, switched };
      await sleep(300, options.signal);
    }
  }
  if (lastError instanceof Error) throw lastError;
  throw new Error(
    `Gagal switch chat ke Mode Respon (mode sekarang: ${mode || "kosong"})`,
  );
}

export async function ensureWebchatReady(
  page: Page,
  options: {
    signal?: AbortSignal;
    onCaptcha?: () => Promise<void>;
    onLoginNeeded?: () => Promise<void>;
    allowRecoveryReload?: boolean;
    listWaitMs?: number;
    tabSwitchDelayMs?: number;
    tabResultWaitMs?: number;
  } = {},
): Promise<void> {
  if (await isCaptchaModalVisible(page)) await options.onCaptcha?.();
  if (await handleLoginRedirect(page, options)) return;
  const { mode, switched } = await ensureWebchatModeRespon(page, options);
  if (/Mode Respon/i.test(mode)) {
    await getPelangganTab(page).waitFor({ state: "visible", timeout: 15_000 });
  }
  await scrollChatListToTop(page);
  if (switched) await sleep(1200, options.signal);

  let count = await getChatRows(page)
    .count()
    .catch(() => 0);
  if (count === 0) {
    const started = Date.now();
    const initialWaitMs = options.listWaitMs ?? 6000;
    while (Date.now() - started < initialWaitMs) {
      if (await isCaptchaModalVisible(page)) await options.onCaptcha?.();
      if (await handleLoginRedirect(page, options)) return;
      count = await getChatRows(page)
        .count()
        .catch(() => 0);
      if (count > 0) break;
      await sleep(400, options.signal);
    }
  }
  if (count === 0) {
    // Shopee sometimes keeps the Pelanggan list empty after switching to
    // Mode Respon. Switching to Agent, waiting 5s, then back to Pelanggan
    // refills the list without reloading the realtime webchat page.
    const tabSwitchDelayMs = options.tabSwitchDelayMs ?? 5000;
    for (let attempt = 1; attempt <= 3 && count === 0; attempt++) {
      options.signal?.throwIfAborted();
      if (await isCaptchaModalVisible(page)) await options.onCaptcha?.();
      if (await handleLoginRedirect(page, options)) return;
      const agentTab = getAgentTab(page);
      if (await agentTab.isVisible().catch(() => false)) {
        await agentTab.click({ timeout: 5000 }).catch(() => {});
        await sleep(tabSwitchDelayMs, options.signal);
      }
      if (await isCaptchaModalVisible(page)) await options.onCaptcha?.();
      if (await handleLoginRedirect(page, options)) return;
      const pelangganTab = getPelangganTab(page);
      if (await pelangganTab.isVisible().catch(() => false)) {
        await pelangganTab.click({ timeout: 5000 }).catch(() => {});
      }
      const tabDeadline = Date.now() + (options.tabResultWaitMs ?? 2000);
      while (Date.now() < tabDeadline) {
        count = await getChatRows(page)
          .count()
          .catch(() => 0);
        if (count > 0) break;
        await sleep(300, options.signal);
      }
      if (count === 0) {
        await scrollChatListToTop(page);
      }
    }
  }
  if (count === 0 && options.allowRecoveryReload !== false) {
    // Reload recovery only after three Agent -> Pelanggan attempts fail.
    await page.reload({ waitUntil: "domcontentloaded" });
    await sleep(1500, options.signal);
    if (await isCaptchaModalVisible(page)) await options.onCaptcha?.();
    if (await handleLoginRedirect(page, options)) return;
    await ensureWebchatModeRespon(page, options, 15_000);
    await getPelangganTab(page)
      .waitFor({ state: "visible", timeout: 10_000 })
      .catch(() => {});
    await scrollChatListToTop(page);
    const t0 = Date.now();
    while (Date.now() - t0 < 15_000) {
      if (await isCaptchaModalVisible(page)) await options.onCaptcha?.();
      if (await handleLoginRedirect(page, options)) return;
      count = await getChatRows(page)
        .count()
        .catch(() => 0);
      if (count > 0) break;
      await sleep(400, options.signal);
    }
  }
}

export async function verifyWebchatConversation(
  page: Page,
  username: string,
  shopName: string,
  timeoutMs = 10_000,
  options: {
    signal?: AbortSignal;
    onCaptcha?: () => Promise<void>;
    onLoginNeeded?: () => Promise<void>;
  } = {},
): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    options.signal?.throwIfAborted();
    if (await isCaptchaModalVisible(page)) await options.onCaptcha?.();
    if (await handleLoginRedirect(page, options)) return false;
    const header = await page
      .evaluate(
        ({ targetUser, targetShop }) => {
          const doc = (globalThis as any).document;
          if (!doc) return { user: false, shop: false };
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
          const elements = Array.from(
            doc.querySelectorAll("div, span"),
          ) as any[];
          const match = elements.find((element) => {
            if (!visible(element)) return false;
            if (element.children.length > 1) return false;
            if (clean(element.innerText) !== targetUser) return false;
            if (element.closest(".shopee-react-checkbox-group")) return false;
            return true;
          });
          if (!match) return { user: false, shop: false };
          let parent = match;
          for (let i = 0; i < 4 && parent.parentElement; i++) {
            parent = parent.parentElement;
          }
          const headerText = clean(parent.innerText ?? parent.textContent);
          return {
            user: true,
            shop:
              headerText.toLowerCase().includes(targetShop.toLowerCase()) ||
              headerText.includes("(ID)"),
          };
        },
        {
          targetUser: username,
          targetShop: normalizeShopName(shopName),
        },
      )
      .catch(() => ({ user: false, shop: false }));
    if (header.user && header.shop) return true;
    await sleep(300, options.signal);
  }
  return false;
}

export async function sendWebchatReplyMessage(
  page: Page,
  message: string,
  options: {
    signal?: AbortSignal;
    onCaptcha?: () => Promise<void>;
    onLoginNeeded?: () => Promise<void>;
  } = {},
): Promise<void> {
  options.signal?.throwIfAborted();
  if (await isCaptchaModalVisible(page)) await options.onCaptcha?.();
  if (await handleLoginRedirect(page, options)) {
    throw new Error("Sesi login berubah saat mengirim balasan webchat");
  }
  const textarea = page
    .locator(
      '[data-cy="webchat-conversation-detail-input"] textarea[placeholder="Tulis pesan"]',
    )
    .first();
  const fallback = getWebchatTextareaFallback(page);
  const input = (await textarea.isVisible().catch(() => false))
    ? textarea
    : fallback;
  await input.waitFor({ state: "visible", timeout: 15_000 });
  const beforeLast = (
    (await getWebchatLastSendBubble(page)
      .innerText()
      .catch(() => "")) ?? ""
  )
    .replace(/\s+/g, " ")
    .trim();
  const beforeCount = await page
    .locator('[data-cy="webchat-message-send"]')
    .count()
    .catch(() => 0);
  await input.click();
  await input.fill(message);
  if ((await input.inputValue()) !== message) {
    throw new Error("Pesan gagal diisi ke textarea webchat");
  }
  let attempts = 0;
  while (attempts < 2) {
    attempts++;
    options.signal?.throwIfAborted();
    if (await isCaptchaModalVisible(page)) await options.onCaptcha?.();
    await input.press("Enter");
    await sleep(CHAT_SEND_CONFIRM_DELAY_MS, options.signal);
    if ((await input.inputValue().catch(() => message)) !== "") continue;
    const started = Date.now();
    while (Date.now() - started < 12_000) {
      if (await isCaptchaModalVisible(page)) await options.onCaptcha?.();
      const last = (
        (await getWebchatLastSendBubble(page)
          .innerText()
          .catch(() => "")) ?? ""
      )
        .replace(/\s+/g, " ")
        .trim();
      const sendCount = await page
        .locator('[data-cy="webchat-message-send"]')
        .count()
        .catch(() => 0);
      if (
        last.includes(message) &&
        (last !== beforeLast || sendCount > beforeCount)
      ) {
        return;
      }
      await sleep(350, options.signal);
    }
    break;
  }
  throw new Error("Balasan webchat gagal diverifikasi terkirim");
}

export async function clickChatRowAndWaitReady(
  page: Page,
  username: string,
  shopName: string,
  options: {
    signal?: AbortSignal;
    onCaptcha?: () => Promise<void>;
    onLoginNeeded?: () => Promise<void>;
  } = {},
): Promise<{ textarea: Locator; sessionChatPage: boolean }> {
  if (await handleLoginRedirect(page, options)) {
    throw new Error("Sesi login berubah; scan ulang chat");
  }
  const index = await findRowIndex(page, username, shopName);
  if (index < 0) {
    throw new Error(`Baris chat ${username} @ ${shopName} tidak ditemukan`);
  }
  if (await isCaptchaModalVisible(page)) await options.onCaptcha?.();
  const row = getChatRows(page).nth(index);
  try {
    await row.click({ timeout: 5000 });
  } catch (error) {
    if (await isCaptchaModalVisible(page)) {
      await options.onCaptcha?.();
      await row.click({ timeout: 5000 });
    } else {
      throw error;
    }
  }
  const started = Date.now();
  while (Date.now() - started < 15_000) {
    options.signal?.throwIfAborted();
    if (await isCaptchaModalVisible(page)) await options.onCaptcha?.();
    if (await handleLoginRedirect(page, options)) {
      throw new Error("Sesi login berubah setelah klik baris chat");
    }
    const textarea = page
      .locator(
        '[data-cy="webchat-conversation-detail-input"] textarea[placeholder="Tulis pesan"]',
      )
      .first();
    if (await textarea.isVisible().catch(() => false)) {
      return { textarea, sessionChatPage: true };
    }
    await sleep(350, options.signal);
  }
  throw new Error("Textarea webchat tidak muncul setelah klik baris");
}

export async function waitWebchatBubbles(page: Page, timeoutMs = 12_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const count = await page
      .locator('[data-cy^="webchat-message-"]')
      .count()
      .catch(() => 0);
    if (count > 0) return true;
    await sleep(300);
  }
  return false;
}

// Re-exported to keep mini-chat helpers reachable from the chat module phase.
export {
  ensureOrderChatOpen,
  getMiniChatPanel,
  getMiniChatTextarea,
  MIN_WAIT_TIME_MS,
  sendMiniChatMessage,
};

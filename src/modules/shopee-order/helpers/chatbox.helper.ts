import type { Locator, Page } from "playwright-core";
import { sleep } from "../../../utils/time.js";
import {
  getShopeeChatboxAllChatTab,
  getShopeeChatboxChatAnchor,
  getShopeeChatboxChatUsername,
  getShopeeChatboxCollapseAllBuyer,
  getShopeeChatboxCollapseAllBuyerFilter,
  getShopeeChatboxNewIndicatorWrapper,
  getShopeeChatboxTextarea,
} from "../locators/chatbox.js";

const CHAT_SEND_MAX_ATTEMPTS = 3;
const CHAT_SEND_CONFIRM_DELAY_MS = 500;

async function safeClick(page: Page, locator: Locator) {
  try {
    await locator.click();
  } catch (error) {
    // 1. Cek apakah elemen target memang ada di DOM
    const count = await locator.count().catch(() => 0);
    if (count === 0) {
      throw error;
    }

    // 2. Cek apakah ada captcha modal aktif di DOM
    const hasCaptcha = await page
      .evaluate(() => {
        const doc = (globalThis as any).document;
        const modal = doc ? doc.getElementById("sfu-captcha-modal") : null;
        if (!modal) return false;
        return (
          modal.classList.contains("open") ||
          modal.style.display !== "none" ||
          modal.offsetHeight > 0
        );
      })
      .catch(() => false);

    if (hasCaptcha) {
      // Sembunyikan captcha modal
      await page
        .evaluate(() => {
          const doc = (globalThis as any).document;
          const modal = doc ? doc.getElementById("sfu-captcha-modal") : null;
          if (modal) {
            modal.style.pointerEvents = "none";
            modal.style.display = "none";
          }
        })
        .catch(() => {});
      // Lakukan force click
      await locator.click({ force: true });
    } else {
      // Jika bukan terblokir captcha, lemparkan error asli
      throw error;
    }
  }
}

export async function ensureShopeeChatboxInAllBuyer(page: Page) {
  const isInAllChat =
    await getShopeeChatboxCollapseAllBuyerFilter(page).isVisible();
  if (!isInAllChat) {
    try {
      await safeClick(page, getShopeeChatboxAllChatTab(page));
    } catch {
      throw new Error("tab semua chat tidak ditemukan");
    }

    try {
      await safeClick(page, getShopeeChatboxCollapseAllBuyer(page));
    } catch {
      throw new Error("tombol semua pembeli tidak ditemukan");
    }
    await sleep(1000);
    const isAllBuyerVisible =
      await getShopeeChatboxCollapseAllBuyerFilter(page).isVisible();
    if (!isAllBuyerVisible) {
      throw new Error("gagal membuka chat semua pembeli");
    }
  }
}

export async function getAllNewChat(
  page: Page,
): Promise<{ username: string; locator: Locator }[]> {
  const newChats: { username: string; locator: Locator }[] = [];
  const chatAnchor = await getShopeeChatboxChatAnchor(page).all();
  if (chatAnchor.length) {
    for (const chatRow of chatAnchor) {
      const hasUnreadBadge =
        (await getShopeeChatboxNewIndicatorWrapper(chatRow)
          .locator("> *")
          .count()) > 0;

      if (hasUnreadBadge) {
        const username =
          await getShopeeChatboxChatUsername(chatRow).innerText();

        newChats.push({ username, locator: chatRow });
      }
    }
  }

  return newChats;
}

export async function replyNewChat(
  page: Page,
  chatAnchor: Locator,
  messages: string[],
) {
  await safeClick(page, chatAnchor);
  await sleep(1000);
  const chatInput = getShopeeChatboxTextarea(page);
  for (const msg of messages) {
    await sendChatMessage(chatInput, msg);
  }
}

export async function sendChatMessage(
  chatInput: Locator,
  message: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  await chatInput.fill(message);

  for (let attempt = 1; attempt <= CHAT_SEND_MAX_ATTEMPTS; attempt++) {
    signal?.throwIfAborted();
    // Press on the locator so a transient focus change cannot swallow Enter.
    await chatInput.press("Enter");
    await sleep(CHAT_SEND_CONFIRM_DELAY_MS, signal);

    if ((await chatInput.inputValue()) === "") {
      return;
    }
  }

  throw new Error("pesan chat gagal dikonfirmasi terkirim: input belum kosong");
}

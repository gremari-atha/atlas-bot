import type { Locator, Page } from "playwright";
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

async function safeClick(page: Page, locator: Locator) {
  try {
    await locator.click();
  } catch (_error) {
    // Sembunyikan captcha modal dan force click jika terintersepsi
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
    await locator.click({ force: true });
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
    await chatInput.fill(msg);
    await page.keyboard.press("Enter");
    await sleep(500);
  }
}

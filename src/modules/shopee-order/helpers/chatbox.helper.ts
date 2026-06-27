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

export async function ensureShopeeChatboxInAllBuyer(page: Page) {
  const isInAllChat =
    await getShopeeChatboxCollapseAllBuyerFilter(page).isVisible();
  if (!isInAllChat) {
    try {
      await getShopeeChatboxAllChatTab(page).click();
    } catch {
      throw new Error("tab semua chat tidak ditemukan");
    }

    try {
      await getShopeeChatboxCollapseAllBuyer(page).click();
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
  await chatAnchor.click();
  await sleep(1000);
  const chatInput = getShopeeChatboxTextarea(page);
  for (const msg of messages) {
    await chatInput.fill(msg);
    await page.keyboard.press("Enter");
    await sleep(500);
  }
}

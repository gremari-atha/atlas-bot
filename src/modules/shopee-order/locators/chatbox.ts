import type { Locator, Page } from "playwright-core";

const getChatConversationList = (page: Page) =>
  page.locator('[data-cy="webchat-conversation-list"]');
export const getShopeeChatboxAllChatTab = (page: Page) =>
  getChatConversationList(page).getByText("Semua Chat");
export const getShopeeChatboxCollapseAllBuyer = (page: Page) =>
  page.locator("#tab_all_buyers");
export const getShopeeChatboxCollapseAllBuyerFilter = (page: Page) =>
  getShopeeChatboxCollapseAllBuyer(page).locator(".shopee-react-dropdown");
export const getShopeeChatboxChatAnchor = (page: Page) =>
  page.locator('[data-cy="webchat-conversation-cell-root"]');
export const getShopeeChatboxNewIndicatorWrapper = (
  chatAnchorLocator: Locator,
) =>
  chatAnchorLocator.locator(
    '[data-cy="webchat-conversation-cell-message"] + div',
  );
export const getShopeeChatboxChatUsername = (chatAnchorLocator: Locator) =>
  chatAnchorLocator.locator('[data-cy="webchat-conversation-cell-name"]');
export const getShopeeChatboxTextarea = (page: Page) =>
  page
    .locator('[data-cy="webchat-conversation-detail-input"]')
    .getByPlaceholder("Tulis pesan");

import type { Locator, Page } from "playwright-core";

export const getModeTrigger = (page: Page) =>
  page.locator(".shopee-react-select .trigger").first();

export const getModeResponOption = (page: Page) =>
  page
    .locator(".shopee-react-select-option")
    .filter({ hasText: "Mode Respon" })
    .first();

export const getPelangganTab = (page: Page) =>
  page.getByText("Pelanggan", { exact: true }).first();

export const getAgentTab = (page: Page) =>
  page.getByText("Agent", { exact: true }).first();

export const getChatRows = (page: Page) =>
  page.locator('.shopee-react-checkbox-group [role="rowgroup"] > div');

export const CHAT_ROW_FIELDS = {
  username:
    ":scope > div > :nth-child(2) > :nth-child(1) > :nth-child(1) > :nth-child(1)",
  time: ":scope > div > :nth-child(2) > :nth-child(1) > :nth-child(2)",
  preview:
    ":scope > div > :nth-child(2) > :nth-child(2) > :nth-child(1) > span[title]",
  badgeParent: ":scope > div > :nth-child(2) > :nth-child(2) > :nth-child(2)",
  shop: ":scope > div > :nth-child(2) > :nth-child(3) > div:last-child",
} as const;

export const getChatRowUsername = (row: Locator) =>
  row.locator(CHAT_ROW_FIELDS.username);

export const getChatRowShop = (row: Locator) =>
  row.locator(CHAT_ROW_FIELDS.shop);

export const getChatRowPreview = (row: Locator) =>
  row.locator(CHAT_ROW_FIELDS.preview);

export const getChatRowBadgeParent = (row: Locator) =>
  row.locator(CHAT_ROW_FIELDS.badgeParent);

export const getConversationHeaderUserCandidates = (
  page: Page,
  username: string,
) =>
  page
    .locator("div, span")
    .filter({ hasText: new RegExp(`^${escapeRegExp(username)}$`) });

export const getWebchatTextarea = (page: Page) =>
  page
    .locator('[data-cy="webchat-conversation-detail-input"] textarea')
    .first();

export const getWebchatTextareaFallback = (page: Page) =>
  page.locator('textarea[placeholder="Tulis pesan"]').first();

export const getWebchatBubbles = (page: Page) =>
  page.locator('[data-cy^="webchat-message-"]');

export const getWebchatSendBubbles = (page: Page) =>
  page.locator('[data-cy="webchat-message-send"]');

export const getWebchatLastSendBubble = (page: Page) =>
  page.locator('[data-cy="webchat-message-send"]').last();

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function normalizeShopName(value: string): string {
  return value
    .trim()
    .replace(/\s+/g, " ")
    .replace(/^\(ID\)\s*/i, "")
    .trim();
}

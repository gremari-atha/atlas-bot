import type { Locator, Page } from "playwright-core";

export const getOrderCards = (page: Page) => page.locator("a.order-card");

export const getOrderStatus = (page: Page) =>
  page.locator(".order-status-wrapper .name");

export const getConfirmModal = (page: Page) => page.locator(".eds-modal__box");

export const getKirimButton = (page: Page) =>
  page.getByRole("button", { name: "Kirim", exact: true });

export const getAturPengirimanButton = (page: Page) =>
  page.getByRole("button", { name: "Atur Pengiriman", exact: true });

export const getJKTAcceptButton = (locator: Locator) =>
  locator.getByRole("button", { name: "Kirim", exact: true });

export const getJKPAcceptButton = (locator: Locator) =>
  locator.getByRole("button", { name: "Konfirmasi", exact: true });

export const getBuyerUsername = (page: Page) => page.locator(".username");

export const getProductList = (page: Page) =>
  page.locator(".product-list-item:not(.product-list-head)");

export const getProductName = (locator: Locator) =>
  locator.locator(".product-name");

export const getProductMeta = (locator: Locator) =>
  locator.locator(".product-meta div");

export const getProductQty = (locator: Locator) => locator.locator(".qty");

export const getProductPrice = (locator: Locator) => locator.locator(".price");

export const getTotalPriceCard = (page: Page) =>
  page.locator('div[type="FinalAmount"]');

export const getPriceAmount = (locator: Locator) => locator.locator(".amount");

export const getChatButton = (page: Page) =>
  page.getByRole("button", { name: "Chat Sekarang", exact: true });

export const getMiniChatTrigger = (page: Page) =>
  page.locator(".sidebar-panel .shopee-react-select .trigger:visible").first();

export const getMiniChatModeOption = (page: Page) =>
  page
    .locator(".shopee-react-select-option:visible", { hasText: "Mode Respon" })
    .first();

export const getMiniChatTextarea = (page: Page) =>
  page.locator('textarea[placeholder="Tulis pesan"]').first();

export const getMiniChatPanel = (page: Page) =>
  page.locator(".sidebar-panel").first();

import type { Locator, Page } from "playwright-core";

export const getShopTable = (page: Page) => page.locator("table");
export const getShopRows = (page: Page) => page.locator("table tbody tr");

export const getShopRowByUsername = (page: Page, username: string) =>
  page
    .locator("table tbody tr")
    .filter({
      has: page.locator("td:nth-child(2)").getByText(username, { exact: true }),
    })
    .first();

export const getShopDetailButton = (row: Locator) =>
  row.locator('button:has-text("Detail"), button:has-text("detail")').first();

export const getShopNameCell = (row: Locator) => row.locator("td:nth-child(1)");
export const getShopUsernameCell = (row: Locator) =>
  row.locator("td:nth-child(2)");

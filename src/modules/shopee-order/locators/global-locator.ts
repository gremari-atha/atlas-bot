import type { Locator, Page } from "playwright-core";

export const getLanguageSelectionModal = (page: Page) =>
  page
    .getByRole("dialog")
    .filter({
      has: page.getByText(/^(Select Your Language|Pilih bahasa Anda)$/i),
    })
    .filter({
      has: page.getByRole("button", { name: "Bahasa Indonesia", exact: true }),
    });

export const getBahasaIndonesiaButton = (locator: Locator) =>
  locator.getByRole("button", { name: "Bahasa Indonesia", exact: true });

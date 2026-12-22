import type { Page } from "playwright-core";
import {
  getBahasaIndonesiaButton,
  getLanguageSelectionModal,
} from "../locators/global-locator.js";

export async function selectLanguage(page: Page) {
  const languageSelectionModal = getLanguageSelectionModal(page);
  if (!(await languageSelectionModal.isVisible().catch(() => false))) return;
  await getBahasaIndonesiaButton(languageSelectionModal).click();
  await languageSelectionModal.waitFor({ state: "hidden" }).catch(() => {});
}

export async function registerLanguageSelector(page: Page): Promise<void> {
  await page.addLocatorHandler(
    getLanguageSelectionModal(page),
    async (modal) => {
      await getBahasaIndonesiaButton(modal).click();
    },
  );
}

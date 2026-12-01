import type { Page } from "playwright-core";
import {
  getBahasaIndonesiaButton,
  getLanguageSelectionModal,
} from "../locators/global-locator.js";

export async function selectLanguage(page: Page) {
  const languageSelectionModal = getLanguageSelectionModal(page);
  // An optional modal must not add a fixed delay to pages that do not show it.
  if (!(await languageSelectionModal.isVisible())) return;
  await getBahasaIndonesiaButton(languageSelectionModal).click();
  await languageSelectionModal.waitFor({ state: "hidden" });
}

export async function registerLanguageSelector(page: Page): Promise<void> {
  // Playwright waits for this modal to disappear before resuming the blocked
  // action. Keep the handler for the page lifetime, including after navigation.
  await page.addLocatorHandler(
    getLanguageSelectionModal(page),
    async (modal) => {
      await getBahasaIndonesiaButton(modal).click();
    },
  );
}

import type { Page } from "playwright-core";
import { sleep } from "../../../utils/time.js";
import {
  getBahasaIndonesiaButton,
  getLanguageSelectionModal,
} from "../locators/global-locator.js";

export const LANGUAGE_MODAL_WAIT_MS = 10_000;

export async function selectLanguage(page: Page) {
  const languageSelectionModal = getLanguageSelectionModal(page);
  if (!(await languageSelectionModal.isVisible().catch(() => false))) return;
  await getBahasaIndonesiaButton(languageSelectionModal).click();
  await languageSelectionModal.waitFor({ state: "hidden" }).catch(() => {});
}

/**
 * Wait for the language dialog and click Bahasa Indonesia. The dialog can
 * render several seconds after DOMContentLoaded (or after the login form is
 * visible), so callers must wait instead of checking `isVisible()` once.
 * If a click fails because the SPA re-rendered the modal, retry until the
 * deadline before propagating the error.
 */
export async function waitAndSelectLanguage(
  page: Page,
  timeoutMs = LANGUAGE_MODAL_WAIT_MS,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    const modal = getLanguageSelectionModal(page);
    if (await modal.isVisible().catch(() => false)) {
      try {
        await getBahasaIndonesiaButton(modal).click({
          timeout: Math.max(2_000, Math.min(10_000, deadline - Date.now())),
        });
        await modal
          .waitFor({ state: "hidden", timeout: 3_000 })
          .catch(() => {});
        return true;
      } catch (error) {
        lastError = error;
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(200, remaining));
  }
  if (lastError) throw lastError;
  return false;
}

export async function registerLanguageSelector(page: Page): Promise<void> {
  await page.addLocatorHandler(
    getLanguageSelectionModal(page),
    async (modal) => {
      await getBahasaIndonesiaButton(modal).click();
    },
  );
}

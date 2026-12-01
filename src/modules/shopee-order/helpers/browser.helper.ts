import type { BrowserContext, Page } from "playwright-core";
import { DEFAULT_TIMEOUT_MS } from "../constants.js";
import { registerLanguageSelector } from "./language-selector.helper.js";

/** Configure every owned Shopee page before navigation or business actions. */
export async function createShopeePage(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  try {
    page.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
    await registerLanguageSelector(page);
    return page;
  } catch (error) {
    await page.close().catch(() => {});
    throw error;
  }
}

import type { BrowserContext, Page } from "playwright-core";
import { DEFAULT_TIMEOUT_MS } from "../constants.js";
import { registerLanguageSelector } from "./language-selector.helper.js";

const BLOCKED_RESOURCE_TYPES = new Set(["image", "imageset", "media", "font"]);

const configuredContexts = new WeakSet<BrowserContext>();

/** Block non-essential assets while keeping JS/CSS/document and browser cache active. */
export async function configureShopeeSubaccountContext(
  context: BrowserContext,
): Promise<void> {
  if (configuredContexts.has(context)) return;
  configuredContexts.add(context);
  await context.route("**/*", async (route) => {
    const type = route.request().resourceType();
    if (BLOCKED_RESOURCE_TYPES.has(type)) {
      await route.abort().catch(() => {});
      return;
    }
    await route.continue().catch(() => {});
  });
}

export async function createShopeeSubaccountPage(
  context: BrowserContext,
): Promise<Page> {
  await configureShopeeSubaccountContext(context);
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

import { type Page, errors as PlaywrightError } from "playwright-core";
import { ElementNotFoundError } from "../../../types/errors.js";
import { sleep } from "../../../utils/time.js";
import { MIN_WAIT_TIME_MS, ORDER_CARD_ID_ATTRIBUTE } from "../constants.js";
import { getOrderCards } from "../locators/order-detail.js";

export async function extractOrderIds(
  page: Page,
): Promise<{ orderIds: string[]; message: string | null }> {
  const cards = getOrderCards(page);
  let orderIds: string[] = [];
  let message: string | null = null;
  try {
    await cards
      .first()
      .waitFor({ state: "visible", timeout: MIN_WAIT_TIME_MS });
    const hrefs = await cards.evaluateAll(
      (elements, attribute) =>
        elements.map((element) => element.getAttribute(attribute)),
      ORDER_CARD_ID_ATTRIBUTE,
    );
    orderIds = hrefs
      .map((href) => (href ? href.trim().split("/").pop() : null))
      .filter((id): id is string => Boolean(id));
  } catch (error) {
    if (!(error instanceof PlaywrightError.TimeoutError)) {
      message = `Order card error: ${(error as Error).message}`;
    }
  }
  return { orderIds, message };
}

export function requireElement<T>(
  value: T | null | undefined,
  message: string,
): T {
  if (value === null || value === undefined) {
    throw new ElementNotFoundError(message);
  }
  return value;
}

export async function waitForChatHeader(
  page: Page,
  username: string,
  timeoutMs = 10_000,
): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const matched = await page
      .evaluate((target: string) => {
        const doc = (globalThis as any).document;
        if (!doc) return false;
        const clean = (value: unknown) =>
          String(value ?? "")
            .replace(/\s+/g, " ")
            .trim();
        const visible = (element: any) =>
          Boolean(
            element &&
              (element.offsetWidth ||
                element.offsetHeight ||
                element.getClientRects().length),
          );
        const elements = Array.from(doc.querySelectorAll("div, span")) as any[];
        return elements.some((element) => {
          if (!visible(element)) return false;
          if (element.children.length > 1) return false;
          if (clean(element.innerText) !== target) return false;
          if (element.closest(".sidebar-panel div[role='rowgroup']")) {
            return false;
          }
          return true;
        });
      }, username)
      .catch(() => false);
    if (matched) return true;
    await sleep(300);
  }
  return false;
}

export async function waitForChatBubblesLoaded(
  page: Page,
  timeoutMs = 12_000,
): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const count = await page
      .locator('[data-cy^="webchat-message-"]')
      .count()
      .catch(() => 0);
    if (count > 0) return true;
    await sleep(350);
  }
  return false;
}

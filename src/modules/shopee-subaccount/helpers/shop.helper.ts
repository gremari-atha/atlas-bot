import type { Page } from "playwright-core";
import { sleep } from "../../../utils/time.js";
import { ACCOUNT_WAIT_TIMEOUT_MS, PORTAL_SHOP_URL } from "../constants.js";
import {
  getAccountInfo,
  getSubaccountLoginInput,
  getSubaccountName,
  isAccountInfoMatching,
  isVerifyCaptchaUrl,
} from "../locators/login.js";
import {
  getShopDetailButton,
  getShopRowByUsername,
  getShopRows,
} from "../locators/shop.js";
import { selectLanguage } from "./language-selector.helper.js";
import { isLoginPageVisible } from "./login.helper.js";

export interface ParsedShop {
  shopUsername: string;
  shopName: string;
  shopId: number | null;
}

export function parseShopId(value: unknown): number | null {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) return null;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export async function waitForShopTable(
  page: Page,
  timeoutMs = 30_000,
): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (isVerifyCaptchaUrl(page.url())) return false;
    const count = await getShopRows(page)
      .count()
      .catch(() => 0);
    if (count > 0) return true;
    if (
      await getSubaccountLoginInput(page)
        .isVisible()
        .catch(() => false)
    ) {
      return false;
    }
    await sleep(400);
  }
  return false;
}

export async function readPortalShops(page: Page): Promise<ParsedShop[]> {
  try {
    return await page.evaluate(() => {
      const doc = (globalThis as any).document;
      if (!doc) return [];
      const clean = (value: unknown) =>
        String(value ?? "")
          .replace(/\s+/g, " ")
          .trim();
      return Array.from(doc.querySelectorAll("table tbody tr"))
        .map((row: any) => {
          const cells = row.querySelectorAll("td");
          const rawShopId = clean(row.getAttribute("data-row-key"));
          const numericShopId = /^\d+$/.test(rawShopId)
            ? Number(rawShopId)
            : Number.NaN;
          return {
            shopName: clean(cells[0]?.innerText),
            shopUsername: clean(cells[1]?.innerText),
            shopId:
              Number.isSafeInteger(numericShopId) && numericShopId > 0
                ? numericShopId
                : null,
          };
        })
        .filter((shop: ParsedShop) => shop.shopName && shop.shopUsername);
    });
  } catch {
    return [];
  }
}

export async function clickShopDetail(
  page: Page,
  shopUsername: string,
): Promise<void> {
  const row = getShopRowByUsername(page, shopUsername);
  await row.waitFor({ state: "visible", timeout: 30_000 });
  await getShopDetailButton(row).click({ timeout: 30_000 });
}

export async function readAccountSubaccountName(
  page: Page,
): Promise<{ visible: boolean; name: string; fullText: string }> {
  try {
    const visible = await getAccountInfo(page)
      .first()
      .isVisible()
      .catch(() => false);
    if (!visible) return { visible: false, name: "", fullText: "" };
    const name = (
      (await getSubaccountName(page)
        .first()
        .textContent()
        .catch(() => "")) ?? ""
    ).trim();
    const fullText = (
      (await getAccountInfo(page)
        .first()
        .textContent()
        .catch(() => "")) ?? ""
    ).trim();
    return { visible, name, fullText };
  } catch {
    return { visible: false, name: "", fullText: "" };
  }
}

export async function isCurrentShop(
  page: Page,
  shopUsername: string,
): Promise<boolean> {
  const info = await readAccountSubaccountName(page);
  if (!info.visible) return false;
  if (info.name) return isAccountInfoMatching(info.name, shopUsername);
  return isAccountInfoMatching(info.fullText, shopUsername);
}

async function isCaptchaModalOpen(page: Page): Promise<boolean> {
  return page
    .evaluate(() => {
      const doc = (globalThis as any).document;
      if (!doc) return false;
      const modal = doc.querySelector("#sfu-captcha-modal");
      if (
        modal &&
        (modal.offsetHeight > 0 || modal.classList?.contains("open"))
      ) {
        return true;
      }
      const frame = doc.querySelector(
        'iframe[name="sfu-captcha-modal-iframe"]',
      );
      if (frame && frame.offsetHeight > 0) return true;
      return false;
    })
    .catch(() => false);
}

export async function waitForAccountInfoMatches(
  page: Page,
  shopUsername: string,
  timeoutMs = ACCOUNT_WAIT_TIMEOUT_MS,
  options: {
    signal?: AbortSignal;
    onCaptcha?: () => Promise<void>;
    onLoginNeeded?: () => Promise<void>;
  } = {},
): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    options.signal?.throwIfAborted();
    await selectLanguage(page).catch(() => {});
    if (isVerifyCaptchaUrl(page.url()) || (await isCaptchaModalOpen(page))) {
      if (options.onCaptcha) {
        await options.onCaptcha();
      } else {
        await page.goto(PORTAL_SHOP_URL, { waitUntil: "domcontentloaded" });
      }
      continue;
    }
    if (await isCurrentShop(page, shopUsername)) return true;
    if (await isLoginPageVisible(page)) {
      if (options.onLoginNeeded) {
        await options.onLoginNeeded();
        return false;
      }
    }
    await sleep(400);
  }
  return isCurrentShop(page, shopUsername);
}

export async function scrollChatListToTop(page: Page): Promise<void> {
  await page
    .evaluate(() => {
      const doc = (globalThis as any).document;
      const grid = doc?.querySelector(
        ".shopee-react-checkbox-group .ReactVirtualized__Grid",
      );
      if (grid) {
        grid.scrollTop = 0;
        grid.dispatchEvent(new Event("scroll", { bubbles: true }));
      }
    })
    .catch(() => {});
}

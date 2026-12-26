import assert from "node:assert/strict";
import test from "node:test";
import type { BrowserContext, Page } from "playwright-core";
import { DEFAULT_TIMEOUT_MS } from "../src/modules/shopee-order/constants.js";
import { createShopeePage } from "../src/modules/shopee-order/helpers/browser.helper.js";
import { createShopeeSubaccountPage } from "../src/modules/shopee-subaccount/helpers/browser.helper.js";

function fixture(failRegistration = false) {
  const calls: string[] = [];
  const locator = { filter: () => locator };
  const page = {
    setDefaultTimeout: (timeout: number) => {
      assert.equal(timeout, DEFAULT_TIMEOUT_MS);
      calls.push("timeout");
    },
    getByRole: () => locator,
    getByText: () => locator,
    addLocatorHandler: async () => {
      calls.push("handler");
      if (failRegistration) throw new Error("handler registration failed");
    },
    close: async () => {
      calls.push("close");
    },
  } as unknown as Page;
  const context = {
    newPage: async () => {
      calls.push("page");
      return page;
    },
  } as unknown as BrowserContext;
  return { calls, context, page };
}

test("every new Shopee page registers one persistent language handler without navigating", async () => {
  const f = fixture();
  assert.equal(await createShopeePage(f.context), f.page);
  assert.deepEqual(f.calls, ["page", "timeout", "handler"]);
});

test("failed language handler setup closes only the newly allocated page", async () => {
  const f = fixture(true);
  await assert.rejects(
    createShopeePage(f.context),
    /handler registration failed/,
  );
  assert.deepEqual(f.calls, ["page", "timeout", "handler", "close"]);
});

test("Shopee subaccount pages do not install asset-blocking routes", async () => {
  const f = fixture();
  (f.context as unknown as { route: () => void }).route = () => {
    throw new Error("asset blocking route should not be installed");
  };
  assert.equal(await createShopeeSubaccountPage(f.context), f.page);
  assert.deepEqual(f.calls, ["page", "timeout", "handler"]);
});

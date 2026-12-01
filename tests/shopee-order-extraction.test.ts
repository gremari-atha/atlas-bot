import assert from "node:assert/strict";
import test from "node:test";
import { errors, type Page } from "playwright-core";
import {
  MIN_WAIT_TIME_MS,
  ORDER_CARD_ID_ATTRIBUTE,
} from "../src/modules/shopee-order/constants.js";
import { extractOrderIds } from "../src/modules/shopee-order/helpers/order.helper.js";

function fixture(
  hrefs: (string | null)[],
  failure?: Error,
  waitFailure?: Error,
) {
  let reads = 0;
  let waited = false;
  const cards = {
    first: () => ({
      waitFor: async (options: unknown) => {
        assert.deepEqual(options, {
          state: "visible",
          timeout: MIN_WAIT_TIME_MS,
        });
        if (waitFailure) throw waitFailure;
        waited = true;
      },
    }),
    evaluateAll: async (
      read: (
        elements: { getAttribute: (attribute: string) => string | null }[],
        arg: string,
      ) => unknown,
      attribute: string,
    ) => {
      assert.equal(waited, true);
      assert.equal(attribute, ORDER_CARD_ID_ATTRIBUTE);
      reads++;
      if (failure) throw failure;
      return read(
        hrefs.map((href) => ({ getAttribute: () => href })),
        attribute,
      );
    },
  };
  const page = {
    locator: (selector: string) => {
      assert.equal(selector, "a.order-card");
      return cards;
    },
  } as unknown as Page;
  return { page, reads: () => reads };
}

test("order IDs use one scoped DOM read and preserve normalization, order and duplicates", async () => {
  const hrefs = [
    " /orders/123 ",
    null,
    "",
    "/orders/",
    "/orders/123",
    " /orders/456?view=1 ",
  ];
  const f = fixture(hrefs);
  // Reference the old getAttribute-based transformation, including empty trailing IDs.
  const expected = hrefs
    .map((href) => (href ? href.trim().split("/").pop() : null))
    .filter((id) => id !== null && id !== undefined);
  assert.deepEqual(await extractOrderIds(f.page), {
    orderIds: expected,
    message: null,
  });
  assert.equal(f.reads(), 1);
});

test("order ID extraction preserves an empty post-wait list", async () => {
  const f = fixture([]);
  assert.deepEqual(await extractOrderIds(f.page), {
    orderIds: [],
    message: null,
  });
});

test("order ID extraction preserves timeout versus unexpected error behavior", async () => {
  const timeout = fixture([], undefined, new errors.TimeoutError("no cards"));
  assert.deepEqual(await extractOrderIds(timeout.page), {
    orderIds: [],
    message: null,
  });
  assert.equal(timeout.reads(), 0);
  for (const f of [
    fixture([], new Error("detached")),
    fixture([], undefined, new Error("closed")),
  ]) {
    const result = await extractOrderIds(f.page);
    assert.deepEqual(result.orderIds, []);
    assert.match(result.message ?? "", /^Order card error: (detached|closed)$/);
  }
});

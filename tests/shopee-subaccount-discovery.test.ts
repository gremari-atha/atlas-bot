import assert from "node:assert/strict";
import test from "node:test";
import { errors, type Page } from "playwright-core";
import { Database } from "../src/core/Database.js";
import { ORDER_CARD_ID_ATTRIBUTE } from "../src/modules/shopee-subaccount/constants.js";
import {
  findListedShopByName,
  getFollowUp,
  getOrder,
  markMissingShopFollowUpsFailed,
  markMissingShopOrdersFailed,
  scheduleFollowUp,
  setShopError,
  syncShops,
  upsertDiscoveredOrder,
} from "../src/modules/shopee-subaccount/helpers/db.helper.js";
import { extractOrderIds } from "../src/modules/shopee-subaccount/helpers/order.helper.js";
import { normalizeShopName } from "../src/modules/shopee-subaccount/locators/chat.js";

function createDatabase() {
  const db = new Database(":memory:");
  db.initSystemTables();
  db.exec(`
    CREATE TABLE shopee_subaccount_shops (
      module_instance_id TEXT NOT NULL,
      shopUsername TEXT NOT NULL,
      shopName TEXT NOT NULL,
      lastSeenAt DATETIME,
      listed INTEGER NOT NULL DEFAULT 1,
      position INTEGER NOT NULL DEFAULT 0,
      lastError TEXT,
      PRIMARY KEY (module_instance_id, shopUsername)
    );
    CREATE TABLE shopee_subaccount_orders (
      module_instance_id TEXT NOT NULL,
      orderId TEXT NOT NULL,
      shopUsername TEXT NOT NULL DEFAULT '',
      shopName TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      error TEXT,
      taskId TEXT,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (orderId, module_instance_id)
    );
    CREATE TABLE shopee_subaccount_follow_ups (
      module_instance_id TEXT NOT NULL,
      orderId TEXT NOT NULL,
      shopUsername TEXT NOT NULL,
      shopName TEXT NOT NULL,
      dueAt TEXT NOT NULL,
      nextMessageIndex INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      lastError TEXT,
      updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (orderId, module_instance_id)
    );
  `);
  return db;
}

test("registry sync marks missing shop orders and follow-ups failed with exact message", () => {
  const db = createDatabase();
  try {
    const instanceId = "shopee-1";
    syncShops(db, instanceId, [
      { shopUsername: "saustartarus", shopName: "SausTartar_us" },
      { shopUsername: "bluepinkstore", shopName: "bluepink.str" },
    ]);
    upsertDiscoveredOrder(db, instanceId, {
      orderId: "order-saus",
      shopUsername: "saustartarus",
      shopName: "SausTartar_us",
    });
    upsertDiscoveredOrder(db, instanceId, {
      orderId: "order-blue",
      shopUsername: "bluepinkstore",
      shopName: "bluepink.str",
    });
    scheduleFollowUp(db, instanceId, {
      orderId: "order-saus",
      shopUsername: "saustartarus",
      shopName: "SausTartar_us",
      dueAt: "2026-12-23T10:00:00.000Z",
    });
    setShopError(db, instanceId, "saustartarus", "previous error");
    assert.ok(findListedShopByName(db, instanceId, "(ID) bluepink.str"));

    const sync = syncShops(db, instanceId, [
      { shopUsername: "bluepinkstore", shopName: "bluepink.str" },
    ]);
    assert.deepEqual(
      sync.removed.map((shop) => shop.shopUsername),
      ["saustartarus"],
    );
    const message = (username: string) =>
      `toko ${username} tidak terdaftar di sub akun`;
    assert.equal(
      markMissingShopOrdersFailed(db, instanceId, ["saustartarus"], message),
      1,
    );
    assert.equal(
      markMissingShopFollowUpsFailed(db, instanceId, ["saustartarus"], message),
      1,
    );
    assert.equal(
      getOrder(db, instanceId, "order-saus")?.error,
      "toko saustartarus tidak terdaftar di sub akun",
    );
    assert.equal(getOrder(db, instanceId, "order-saus")?.status, "failed");
    assert.equal(getOrder(db, instanceId, "order-blue")?.status, "queued");
    assert.equal(
      getFollowUp(db, instanceId, "order-saus")?.lastError,
      "toko saustartarus tidak terdaftar di sub akun",
    );
    assert.equal(getFollowUp(db, instanceId, "order-saus")?.status, "failed");
  } finally {
    db.close();
  }
});

test("shop name normalization strips only the (ID) prefix", () => {
  assert.equal(normalizeShopName("(ID) bluepink.str"), "bluepink.str");
  assert.equal(normalizeShopName("  (ID)   SausTartar_us "), "SausTartar_us");
  assert.equal(normalizeShopName("bluepink.str"), "bluepink.str");
});

test("order discovery extracts internal order ids from a.order-card hrefs", async () => {
  const hrefs = [
    " /portal/sale/order/251673593248127 ",
    null,
    "/portal/sale/order/251673593248127",
  ];
  const cards = {
    first: () => ({
      waitFor: async (options: unknown) => {
        assert.deepEqual(options, { state: "visible", timeout: 1000 });
      },
    }),
    evaluateAll: async (
      read: (
        elements: { getAttribute: (attribute: string) => string | null }[],
        attribute: string,
      ) => unknown,
      attribute: string,
    ) => {
      assert.equal(attribute, ORDER_CARD_ID_ATTRIBUTE);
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
  assert.deepEqual(await extractOrderIds(page), {
    orderIds: ["251673593248127", "251673593248127"],
    message: null,
  });

  const timeoutPage = {
    locator: () => ({
      first: () => ({
        waitFor: async () => {
          throw new errors.TimeoutError("no cards");
        },
      }),
      evaluateAll: async () => {
        throw new Error("should not read");
      },
    }),
  } as unknown as Page;
  assert.deepEqual(await extractOrderIds(timeoutPage), {
    orderIds: [],
    message: null,
  });
});

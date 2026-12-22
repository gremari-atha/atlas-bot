import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyBadgeText,
  normalizeChatRows,
  selectChatCandidates,
} from "../src/modules/shopee-subaccount/helpers/chat.helper.js";
import { ShopeeSubaccountModule } from "../src/modules/shopee-subaccount/ShopeeSubaccountModule.js";
import type { ModuleConfig } from "../src/types/config.type.js";

test("chat badge classification filters unread numbers vs Ditutup vs replied_active", () => {
  assert.equal(classifyBadgeText("1"), "unread");
  assert.equal(classifyBadgeText("12"), "unread");
  assert.equal(classifyBadgeText("2+"), "unread");
  assert.equal(classifyBadgeText("Ditutup"), "closed");
  assert.equal(classifyBadgeText(""), "replied_active");
  assert.equal(classifyBadgeText("something else"), "replied_active");

  const rows = normalizeChatRows([
    {
      index: 0,
      username: "user-one",
      time: "15:06",
      preview: "halo",
      shopRaw: "(ID) bluepink.str",
      badge: "2",
    },
    {
      index: 1,
      username: "user-two",
      time: "15:05",
      preview: "terima kasih",
      shopRaw: "(ID) SausTartar_us",
      badge: "Ditutup",
    },
    {
      index: 2,
      username: "user-three",
      time: "15:04",
      preview: "ok",
      shopRaw: "(ID) bluepink.str",
      badge: "",
    },
    {
      index: 3,
      username: "user-four",
      time: "15:03",
      preview: "halo juga",
      shopRaw: "(ID) bluepink.str",
      badge: "1",
    },
  ]);
  assert.equal(rows[0].shopName, "bluepink.str");
  assert.equal(rows[1].shopName, "SausTartar_us");

  const candidates = selectChatCandidates(rows, new Set());
  // Top-to-bottom DOM order preserved; closed and replied_active are skipped.
  assert.deepEqual(
    candidates.map((row) => row.username),
    ["user-one", "user-four"],
  );
  // No hardcoded target user: any unread user is eligible.
  assert.ok(!candidates.some((row) => row.username === "wildanyr"));
});

test("pending reply retries only include previously pending rows, never closed rows", () => {
  const rows = normalizeChatRows([
    {
      index: 0,
      username: "pending-user",
      time: "10:00",
      preview: "hello",
      shopRaw: "(ID) bluepink.str",
      badge: "",
    },
    {
      index: 1,
      username: "closed-user",
      time: "10:01",
      preview: "closed",
      shopRaw: "(ID) bluepink.str",
      badge: "Ditutup",
    },
    {
      index: 2,
      username: "unread-user",
      time: "10:02",
      preview: "new",
      shopRaw: "(ID) bluepink.str",
      badge: "3",
    },
  ]);
  const pendingKeys = new Set([
    "pending-user\u0000bluepink.str",
    "closed-user\u0000bluepink.str",
  ]);
  const candidates = selectChatCandidates(rows, pendingKeys);
  assert.deepEqual(
    candidates.map((row) => row.username),
    ["pending-user", "unread-user"],
  );
});

test("auto-reply loop is registered only when auto_reply_chat is enabled with 30s default", () => {
  const configured = (autoReply: boolean) =>
    ({
      module: "shopee-subaccount",
      name: "shopee-1",
      loginKey: "key",
      password: "pass",
      auto_reply_chat: autoReply,
    }) as ModuleConfig;
  const logger = {
    child() {
      return logger;
    },
    debug() {},
    info() {},
    warn() {},
    error() {},
  };
  const eventBus = {
    on() {},
    off() {},
    emit() {},
    once() {},
  };
  const deps = {
    db: {} as never,
    logger: logger as never,
    eventBus: eventBus as never,
    taskManager: {} as never,
    apiBaseUrl: "",
    authCredentials: { apiKey: "" },
  };
  const disabled = new ShopeeSubaccountModule(
    deps,
    "shopee-1",
    configured(false),
  );
  const enabled = new ShopeeSubaccountModule(
    deps,
    "shopee-1",
    configured(true),
  );

  const disabledLoops = disabled.getLoopDefinitions();
  assert.deepEqual(
    disabledLoops.map((loop) => loop.name),
    ["order-discovery"],
  );
  assert.equal(disabledLoops[0].defaultIntervalMs, 10_000);

  const enabledLoops = enabled.getLoopDefinitions();
  assert.deepEqual(
    enabledLoops.map((loop) => loop.name),
    ["order-discovery", "auto-reply"],
  );
  assert.equal(enabledLoops[1].defaultIntervalMs, 30_000);
});

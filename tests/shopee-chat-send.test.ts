import assert from "node:assert/strict";
import test from "node:test";
import type { Locator } from "playwright-core";
import { sendChatMessage } from "../src/modules/shopee-order/helpers/chatbox.helper.js";

function createChatInput(clearAfterPress: number) {
  let value = "";
  let fillCalls = 0;
  let pressCalls = 0;

  const locator = {
    async fill(message: string) {
      fillCalls++;
      value = message;
    },
    async press(key: string) {
      assert.equal(key, "Enter");
      pressCalls++;
      if (pressCalls >= clearAfterPress) {
        value = "";
      }
    },
    async inputValue() {
      return value;
    },
  } as unknown as Locator;

  return {
    locator,
    getFillCalls: () => fillCalls,
    getPressCalls: () => pressCalls,
  };
}

test("retries Enter without overwriting an unconfirmed account message", async () => {
  const chatInput = createChatInput(2);

  await sendChatMessage(chatInput.locator, "account credentials");

  assert.equal(chatInput.getFillCalls(), 1);
  assert.equal(chatInput.getPressCalls(), 2);
});

test("fails instead of silently continuing when Shopee keeps the message in the input", async () => {
  const chatInput = createChatInput(Number.POSITIVE_INFINITY);

  await assert.rejects(
    sendChatMessage(chatInput.locator, "account credentials"),
    /input belum kosong/,
  );

  assert.equal(chatInput.getFillCalls(), 1);
  assert.equal(chatInput.getPressCalls(), 3);
});

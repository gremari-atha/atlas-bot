import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyBadgeText,
  ensureWebchatReady,
  normalizeChatRows,
  readChatRows,
  selectChatCandidates,
  sendWebchatReplyMessage,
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

test("readChatRows parses username, badge, preview and shop from the live virtualized row DOM", async () => {
  type FakeElement = {
    children: FakeElement[];
    innerText: string;
    textContent: string;
    offsetWidth: number;
    offsetHeight: number;
    getClientRects(): unknown[];
    getAttribute(name: string): string | null;
    querySelector(selector: string): FakeElement | null;
    lastElementChild?: FakeElement;
  };
  const make = (options: {
    children?: FakeElement[];
    text?: string;
    title?: string;
    height?: number;
    query?: (selector: string) => FakeElement | null;
  }): FakeElement => {
    const element: FakeElement = {
      children: options.children ?? [],
      innerText: options.text ?? "",
      textContent: options.text ?? "",
      offsetWidth: options.height ? 319 : 0,
      offsetHeight: options.height ?? 0,
      getClientRects() {
        return this.offsetHeight ? [{}] : [];
      },
      getAttribute(name: string) {
        return name === "title" ? (options.title ?? null) : null;
      },
      querySelector(selector: string) {
        return options.query ? options.query(selector) : null;
      },
    };
    return element;
  };

  const username = make({ text: "wildanyr" });
  const topRow = make({
    children: [make({ children: [username] }), make({ text: "23:14" })],
  });
  const previewSpan = make({
    text: "bluepink:main telah bergabung",
    title: "bluepink:main telah bergabung",
  });
  const badge = make({ text: "1" });
  const previewRow = make({
    children: [
      make({
        children: [previewSpan],
        query: (selector) =>
          selector.includes("span[title]") ? previewSpan : null,
      }),
      make({
        query: (selector) => (selector === ":scope > div" ? badge : null),
      }),
    ],
  });
  const shop = make({ text: "(ID) redpink.str" });
  const shopRow = make({});
  shopRow.lastElementChild = shop;
  const column = make({ children: [topRow, previewRow, shopRow] });
  const content = make({ children: [make({}), column] });
  const row = make({ children: [content], height: 84 });
  const fakeDocument = {
    querySelectorAll(selector: string) {
      return selector.includes("rowgroup") ? [row] : [];
    },
  };
  const globalScope = globalThis as {
    document?: unknown;
    __name?: (fn: unknown) => unknown;
  };
  const previousDocument = globalScope.document;
  const previousName = globalScope.__name;
  globalScope.document = fakeDocument;
  globalScope.__name = (fn) => fn;
  try {
    const rows = await readChatRows({
      evaluate: async (fn: () => unknown) => fn(),
    } as never);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].username, "wildanyr");
    assert.equal(rows[0].time, "23:14");
    assert.equal(rows[0].preview, "bluepink:main telah bergabung");
    assert.equal(rows[0].shopRaw, "(ID) redpink.str");
    assert.equal(rows[0].shopName, "redpink.str");
    assert.equal(rows[0].badge, "1");
    assert.equal(rows[0].status, "unread");
  } finally {
    globalScope.document = previousDocument;
    globalScope.__name = previousName;
  }
});

test("sendWebchatReplyMessage presses Enter and does not wait for bubble verification", async () => {
  const actions: string[] = [];
  const selectors: string[] = [];
  const input = {
    async isVisible() {
      return true;
    },
    async waitFor() {},
    async click() {
      actions.push("click");
    },
    async fill(message: string) {
      actions.push(`fill:${message}`);
    },
    async press(key: string) {
      actions.push(`press:${key}`);
    },
  };
  const page = {
    url: () => "https://seller.shopee.co.id/webchat/conversations",
    async evaluate() {
      return false;
    },
    locator(selector: string) {
      selectors.push(selector);
      if (selector.includes("webchat-conversation-detail-input")) {
        return {
          first: () => input,
        };
      }
      const locator = {
        first: () => locator,
        last: () => locator,
        filter: () => locator,
        nth: () => locator,
        async isVisible() {
          return false;
        },
        async waitFor() {},
        async count() {
          return 0;
        },
        async innerText() {
          return "";
        },
        async textContent() {
          return "";
        },
      };
      return locator;
    },
  };

  await sendWebchatReplyMessage(page as never, "Halo kak");

  assert.deepEqual(actions, ["click", "fill:Halo kak", "press:Enter"]);
  assert.equal(
    selectors.some((selector) => selector.includes("webchat-message-send")),
    false,
  );
});

class FakeWebchatPage {
  rowCount: number;
  readonly rowsAfterCycles: number;
  readonly reloadRecovers: boolean;
  readonly tabClicks: string[] = [];
  reloadCalls = 0;
  agentCycles = 0;
  agentClicked = false;

  constructor(rowsAfterCycles: number, reloadRecovers = false) {
    this.rowsAfterCycles = rowsAfterCycles;
    this.reloadRecovers = reloadRecovers;
    this.rowCount = rowsAfterCycles === 0 ? 2 : 0;
  }

  url(): string {
    return "https://seller.shopee.co.id/webchat/conversations";
  }

  async evaluate(): Promise<boolean> {
    return false;
  }

  async reload(): Promise<void> {
    this.reloadCalls++;
    if (this.reloadRecovers) this.rowCount = 2;
  }

  locator(selector: string) {
    const page = this;
    const locator = {
      first() {
        return locator;
      },
      last() {
        return locator;
      },
      filter() {
        return locator;
      },
      async count() {
        return selector.includes("rowgroup") ? page.rowCount : 0;
      },
      async isVisible() {
        return false;
      },
      async innerText() {
        return selector === ".shopee-react-select .trigger"
          ? "Mode Respon"
          : "";
      },
      async textContent() {
        return "";
      },
      async waitFor() {},
      async click() {},
    };
    return locator;
  }

  getByText(text: string) {
    const page = this;
    return {
      first() {
        return this;
      },
      async isVisible() {
        return text === "Pelanggan" || text === "Agent";
      },
      async waitFor() {},
      async click() {
        page.tabClicks.push(text);
        if (text === "Agent") {
          page.agentClicked = true;
          return;
        }
        if (text === "Pelanggan" && page.agentClicked) {
          page.agentClicked = false;
          page.agentCycles++;
          if (page.agentCycles >= page.rowsAfterCycles) {
            page.rowCount = 2;
          }
        }
      },
    };
  }
}

test("empty chat list recovers via Agent -> Pelanggan switch before reloading", async () => {
  const page = new FakeWebchatPage(2);
  await ensureWebchatReady(page as never, {
    listWaitMs: 1,
    tabSwitchDelayMs: 5,
    tabResultWaitMs: 10,
  });

  assert.deepEqual(page.tabClicks, [
    "Agent",
    "Pelanggan",
    "Agent",
    "Pelanggan",
  ]);
  assert.equal(page.reloadCalls, 0);
  assert.equal(page.rowCount, 2);
});

test("chat list reloads only after three Agent -> Pelanggan attempts fail", async () => {
  const page = new FakeWebchatPage(99, true);
  await ensureWebchatReady(page as never, {
    listWaitMs: 1,
    tabSwitchDelayMs: 5,
    tabResultWaitMs: 10,
  });

  assert.deepEqual(page.tabClicks, [
    "Agent",
    "Pelanggan",
    "Agent",
    "Pelanggan",
    "Agent",
    "Pelanggan",
  ]);
  assert.equal(page.reloadCalls, 1);
  assert.equal(page.rowCount, 2);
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

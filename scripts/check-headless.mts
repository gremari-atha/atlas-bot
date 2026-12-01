// Isolated technical smoke test: local fixture only, no bot startup or credentials.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { extractOrderIds } from "../src/modules/shopee-order/helpers/order.helper.js";
import {
  closeGlobalBrowser,
  createContext,
  getGlobalBrowser,
  launchBrowser,
} from "../src/utils/browser.js";

assert.equal(process.env.DISPLAY, undefined, "Run with env -u DISPLAY");
const server = createServer((_request, response) => {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.end(`<!doctype html><html><body>
    <a href="/unrelated/ignore">Outside the order-card scope</a>
    <a class="order-card" style="display:none" href=" /orders/123 ">First</a>
    <a class="order-card">No href</a><a class="order-card" href="">Empty</a>
    <a class="order-card" href="/orders/">Trailing slash</a>
    <a class="order-card" href="/orders/123">Duplicate</a>
    <a class="order-card" href=" /orders/456?view=1 ">Query</a>
    <input aria-label="Message"><button>Send</button>
    <script>
      setTimeout(() => document.querySelector('.order-card').style.display = '', 25);
      document.querySelector('button').onclick = () => document.querySelector('input').value = '';
    </script>
  </body></html>`);
});

await new Promise<void>((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
try {
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const browser = await getGlobalBrowser({ headless: false });
  const context = await createContext(browser);
  try {
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${address.port}/`, {
      waitUntil: "domcontentloaded",
    });
    assert.deepEqual(await extractOrderIds(page), {
      orderIds: ["123", "", "123", "456?view=1"],
      message: null,
    });
    // Compare against the previous per-card read on the same stable DOM.
    const cards = await page.locator("a.order-card").all();
    const hrefs = await Promise.all(
      cards.map((card) => card.getAttribute("href")),
    );
    const reference = hrefs
      .map((href) => (href ? href.trim().split("/").pop() : null))
      .filter((id) => id !== null && id !== undefined);
    assert.deepEqual((await extractOrderIds(page)).orderIds, reference);
    assert.deepEqual(page.viewportSize(), { width: 1366, height: 768 });
    assert.equal(browser.browserType().name(), "firefox");
    const identity = await page.evaluate(() => ({
      userAgent: navigator.userAgent,
      locale: navigator.language,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    }));
    assert.match(identity.userAgent, /Firefox\//);
    assert.doesNotMatch(identity.userAgent, /Chrome\//);
    assert.equal(identity.locale, "id-ID");
    assert.equal(identity.timezone, "Asia/Jakarta");
    await page.getByLabel("Message").fill("Local fixture only");
    await page.getByRole("button", { name: "Send" }).click();
    assert.equal(await page.getByLabel("Message").inputValue(), "");
    await page.close();
    assert.equal(context.pages().length, 0);
    console.log(`Headless singleton/DOM smoke passed: ${browser.version()}`);
  } finally {
    await context.close();
  }
} finally {
  await closeGlobalBrowser();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

// Also exercise the independent launch entry point and forced merge policy.
const direct = await launchBrowser({ headless: false });
try {
  assert.equal(direct.isConnected(), true);
  console.log("Headless direct launch smoke passed");
} finally {
  await direct.close();
}

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import type { Browser, Page } from "playwright-core";
import { createShopeePage } from "../src/modules/shopee-order/helpers/browser.helper.js";
import { selectLanguage } from "../src/modules/shopee-order/helpers/language-selector.helper.js";
import { handleLogin } from "../src/modules/shopee-order/helpers/login.helper.js";
import { getLanguageSelectionModal } from "../src/modules/shopee-order/locators/global-locator.js";
import { launchBrowser } from "../src/utils/browser.js";

const browserTests = process.env.ATLAS_BROWSER_TESTS === "1";
const modalHtml = readFileSync(
  new URL("./fixtures/shopee-language-modal.html", import.meta.url),
  "utf8",
);
let browser: Browser;

before(async () => {
  if (browserTests) browser = await launchBrowser();
});
after(async () => {
  await browser?.close();
});

async function showModal(page: Page, html = modalHtml): Promise<void> {
  await page.locator("body").evaluate((body, modal) => {
    const overlay = body.ownerDocument.createElement("section");
    overlay.style.cssText =
      "position:fixed;inset:0;z-index:1000;background:white";
    overlay.innerHTML = modal;
    body.append(overlay);
    const dialog = overlay.querySelector('[role="dialog"]');
    if (!dialog) throw new Error("Invalid modal fixture");
    const button = Array.from(dialog.querySelectorAll("button")).find(
      (candidate) => candidate.textContent === "Bahasa Indonesia",
    );
    button?.addEventListener("click", () => overlay.remove());
  }, html);
}

test("language selection handles the supplied role=dialog modal", {
  skip: !browserTests,
}, async () => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.setContent("<body></body>");
    await showModal(page);
    await selectLanguage(page);
    assert.equal(
      await page.getByRole("dialog").count(),
      0,
      "The Bahasa Indonesia button must be clicked; the supplied modal must disappear",
    );
  } finally {
    await context.close();
  }
});

test("login actions proceed when the supplied modal covers the login form", {
  skip: !browserTests,
}, async () => {
  const context = await browser.newContext();
  try {
    const page = await createShopeePage(context);
    page.setDefaultTimeout(1500);
    await page.setContent(
      '<input name="loginKey"><input name="password" type="password"><button>Log in</button>',
    );
    await page
      .getByRole("button", { name: "Log in", exact: true })
      .evaluate((button) => {
        button.addEventListener("click", () => {
          const status = button.ownerDocument.createElement("div");
          status.className = "account-info";
          status.textContent = "Local fixture: signed in";
          button.ownerDocument.body.append(status);
        });
      });
    await showModal(page);
    await handleLogin(page, "fixture-user", "fixture-password");
    assert.equal(await getLanguageSelectionModal(page).count(), 0);
    assert.equal(await page.locator(".account-info").isVisible(), true);
  } finally {
    await context.close();
  }
});

test("optional language selection never waits or clicks a language button outside its modal", {
  skip: !browserTests,
}, async () => {
  const context = await browser.newContext();
  try {
    const page = await createShopeePage(context);
    await page.setContent(
      '<button>Bahasa Indonesia</button><div role="dialog"><h2>Other dialog</h2><button>Bahasa Indonesia</button></div>',
    );
    await page.getByRole("dialog").evaluate((dialog) => {
      dialog.addEventListener("click", () => dialog.remove());
    });
    await selectLanguage(page);
    assert.equal(await page.getByRole("dialog").count(), 1);
    assert.equal(await getLanguageSelectionModal(page).count(), 0);
  } finally {
    await context.close();
  }
});

for (const kind of ["discovery", "order", "follow-up", "chat"]) {
  test(`language handler covers a late and recurring modal on a ${kind} page`, {
    skip: !browserTests,
  }, async () => {
    const context = await browser.newContext();
    try {
      const page = await createShopeePage(context);
      page.setDefaultTimeout(3000);
      await page.setContent('<button id="business">Continue</button>');
      // The page initially has no modal: registration must not add a 15s wait.
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      for (let iteration = 0; iteration < 2; iteration++) {
        await showModal(page);
        await page
          .getByRole("button", { name: "Continue", exact: true })
          .click();
        assert.equal(await getLanguageSelectionModal(page).count(), 0);
      }
      // Handlers survive document navigation, independent of the current URL.
      await page.goto("about:blank");
      await page.setContent('<button id="business">Continue</button>');
      await showModal(page);
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      assert.equal(await getLanguageSelectionModal(page).count(), 0);
    } finally {
      await context.close();
    }
  });
}

test("modal selection ignores random classes and IDs and does not select English", {
  skip: !browserTests,
}, async () => {
  const context = await browser.newContext();
  try {
    const page = await createShopeePage(context);
    page.setDefaultTimeout(3000);
    await page.setContent("<button>Continue</button>");
    const changedHtml = modalHtml
      .replace(/class="[^"]*"/g, 'class="changed-build"')
      .replace('id="modal"', 'id="different-build"');
    await showModal(page, changedHtml);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    assert.equal(await page.getByRole("dialog").count(), 0);
  } finally {
    await context.close();
  }
});

test("language selection failures propagate instead of marking the modal handled", {
  skip: !browserTests,
}, async () => {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(200);
    await page.setContent(modalHtml);
    // No click callback: a failed dismissal must not be silently treated as success.
    await assert.rejects(selectLanguage(page), /Timeout/);
    assert.equal(await getLanguageSelectionModal(page).count(), 1);
  } finally {
    await context.close();
  }
});

test("a registered handler cannot resume an action while the modal remains visible", {
  skip: !browserTests,
}, async () => {
  const context = await browser.newContext();
  try {
    const page = await createShopeePage(context);
    page.setDefaultTimeout(200);
    await page.setContent(`<button>Continue</button>${modalHtml}`);
    await assert.rejects(
      page.getByRole("button", { name: "Continue", exact: true }).click(),
      /Timeout/,
    );
    assert.equal(await getLanguageSelectionModal(page).count(), 1);
  } finally {
    await context.close();
  }
});

test("language handler recognizes the live Indonesian modal title", {
  skip: !browserTests,
}, async () => {
  const context = await browser.newContext();
  try {
    const page = await createShopeePage(context);
    page.setDefaultTimeout(1000);
    await page.setContent("<button>Continue</button>");
    await showModal(
      page,
      modalHtml.replace("Select Your Language", "Pilih bahasa Anda"),
    );
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    assert.equal(await page.getByRole("dialog").count(), 0);
  } finally {
    await context.close();
  }
});

"use strict";
// ---------------------------------------------------------------------------
// chromium.js - Chromium browser automation helpers built on top of
// Puppeteer (which bundles its own compatible Chromium build).
//
// This module exposes small, composable helper functions that can be used
// either as a standalone script (`npm run puppeteer`) or required from
// server.js / other modules to drive a real browser: launch, navigate,
// click, extract text, and take screenshots.
// ---------------------------------------------------------------------------

const puppeteer = require("puppeteer");
const path = require("path");
const fs = require("fs");

// ------------------------------------------------------------- Launch
/**
 * Launch a Chromium browser instance.
 * @param {object} [options]
 * @param {boolean} [options.headless=true] - Run without a visible window.
 * @param {string[]} [options.args] - Extra Chromium CLI flags.
 * @returns {Promise<import("puppeteer").Browser>}
 */
async function launchBrowser(options = {}) {
  const { headless = true, args = [] } = options;
  const browser = await puppeteer.launch({
    headless: headless === true ? "new" : headless,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      ...args,
    ],
  });
  return browser;
}

/**
 * Open a new page in the given browser.
 * @param {import("puppeteer").Browser} browser
 * @returns {Promise<import("puppeteer").Page>}
 */
async function newPage(browser) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  return page;
}

// ------------------------------------------------------------- Navigate
/**
 * Navigate a page to the given URL and wait until the network is idle.
 * @param {import("puppeteer").Page} page
 * @param {string} url
 * @param {object} [options]
 */
async function goTo(page, url, options = {}) {
  const { timeout = 30000, waitUntil = "networkidle2" } = options;
  await page.goto(url, { timeout, waitUntil });
  return page;
}

// ------------------------------------------------------------- Interact
/**
 * Wait for a selector to appear, then click it.
 * @param {import("puppeteer").Page} page
 * @param {string} selector
 * @param {object} [options]
 */
async function clickElement(page, selector, options = {}) {
  const { timeout = 15000 } = options;
  await page.waitForSelector(selector, { timeout });
  await page.click(selector);
  return page;
}

/**
 * Wait for a selector, then type text into it.
 * @param {import("puppeteer").Page} page
 * @param {string} selector
 * @param {string} text
 * @param {object} [options]
 */
async function typeInto(page, selector, text, options = {}) {
  const { timeout = 15000, delay = 20 } = options;
  await page.waitForSelector(selector, { timeout });
  await page.type(selector, text, { delay });
  return page;
}

// ------------------------------------------------------------- Extract
/**
 * Extract the trimmed text content of the first element matching selector.
 * If no selector is given, returns the full page's visible text (body).
 * @param {import("puppeteer").Page} page
 * @param {string} [selector]
 * @returns {Promise<string>}
 */
async function extractText(page, selector) {
  if (!selector) {
    return page.evaluate(() => document.body.innerText.trim());
  }
  await page.waitForSelector(selector, { timeout: 15000 });
  return page.$eval(selector, (element) => element.innerText.trim());
}

/**
 * Extract the trimmed text content of every element matching selector.
 * @param {import("puppeteer").Page} page
 * @param {string} selector
 * @returns {Promise<string[]>}
 */
async function extractAllText(page, selector) {
  await page.waitForSelector(selector, { timeout: 15000 });
  return page.$$eval(selector, (elements) =>
    elements.map((element) => element.innerText.trim())
  );
}

// ------------------------------------------------------------- Screenshot
/**
 * Take a screenshot of the current page and save it to disk.
 * @param {import("puppeteer").Page} page
 * @param {string} [filePath] - Destination path (default: ./screenshots/<timestamp>.png)
 * @param {object} [options] - Extra puppeteer screenshot options (e.g. fullPage).
 * @returns {Promise<string>} Absolute path to the saved screenshot.
 */
async function takeScreenshot(page, filePath, options = {}) {
  const destination =
    filePath || path.join(__dirname, "screenshots", `${Date.now()}.png`);
  const dir = path.dirname(destination);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  await page.screenshot({ path: destination, fullPage: true, ...options });
  return path.resolve(destination);
}

// ------------------------------------------------------------- Lifecycle
/**
 * Gracefully close a browser instance.
 * @param {import("puppeteer").Browser} browser
 */
async function closeBrowser(browser) {
  if (browser) {
    await browser.close();
  }
}

/**
 * High-level convenience helper: launch a browser, run a callback with the
 * page, and always close the browser afterwards - even on error.
 * @param {(page: import("puppeteer").Page, browser: import("puppeteer").Browser) => Promise<any>} callback
 * @param {object} [options] - Passed through to launchBrowser().
 */
async function withBrowser(callback, options = {}) {
  const browser = await launchBrowser(options);
  try {
    const page = await newPage(browser);
    return await callback(page, browser);
  } finally {
    await closeBrowser(browser);
  }
}

module.exports = {
  launchBrowser,
  newPage,
  goTo,
  clickElement,
  typeInto,
  extractText,
  extractAllText,
  takeScreenshot,
  closeBrowser,
  withBrowser,
};

// ------------------------------------------------------------- CLI demo
// Runs when invoked directly (e.g. `npm run puppeteer`): opens a page,
// extracts its title, and saves a screenshot as a working example of the
// helpers above.
if (require.main === module) {
  const targetUrl = process.argv[2] || "https://example.com";
  withBrowser(async (page) => {
    console.log(`[chromium] Navigating to ${targetUrl} ...`);
    await goTo(page, targetUrl);

    const title = await page.title();
    console.log(`[chromium] Page title: ${title}`);

    const bodyText = await extractText(page);
    console.log(`[chromium] Extracted ${bodyText.length} characters of body text.`);

    const screenshotPath = await takeScreenshot(page);
    console.log(`[chromium] Screenshot saved to ${screenshotPath}`);
  }).catch((error) => {
    console.error("[chromium] Automation failed:", error);
    process.exitCode = 1;
  });
}

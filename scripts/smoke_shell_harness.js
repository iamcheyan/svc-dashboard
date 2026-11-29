#!/usr/bin/env node
/**
 * svc-dashboard smoke harness: validate git-split static shell architecture
 * - Baseline: load-time errors, navigation, viewport validation, request patterns
 * - Supports local dev and an explicitly supplied public URL (SVC_PUBLIC_URL)
 * - Tests both desktop (1440×900) and mobile (390×844) layouts
 * - Detects if static/JSON shell is loading correctly without /api/ calls
 * - Validates no private data (IP, paths, emails) in public snapshot
 */

import puppeteer from "puppeteer-core";
import fs from "fs";
import path from "path";

const CHROME_PATH = process.env.CHROME_PATH || "google-chrome";

const HARNESS_OUTPUT = ".artifacts/smoke-shell-harness";

const URLS = [
  { name: "local", url: "http://127.0.0.1/", isPublic: false },
  { name: "public", url: process.env.SVC_PUBLIC_URL || "https://example.invalid/", isPublic: true },
];

const VIEWPORTS = [
  { name: "desktop", width: 1440, height: 900, scale: 1 },
  { name: "mobile", width: 390, height: 844, scale: 1 },
];

const TABS_TO_CHECK = [
  { selector: '[data-p="0"]', label: "Home (mobile)" },
  { selector: '[data-p="1"]', label: "Activity (mobile)" },
  { selector: '[data-p="2"]', label: "Agent (mobile)" },
  { selector: '[data-p="3"]', label: "Usage (mobile)" },
  { selector: '[data-p="4"]', label: "Extensions (mobile)" },
  { selector: '[data-cat="home"]', label: "Home (desktop)" },
  { selector: '[data-cat="activity"]', label: "Activity (desktop)" },
  { selector: '[data-cat="agent"]', label: "Agent (desktop)" },
  { selector: '[data-cat="usage"]', label: "Usage (desktop)" },
  { selector: '[data-cat="extensions"]', label: "Extensions (desktop)" },
];

const PRIVATE_DATA_PATTERNS = {
  tailscaleIP: /100\.\d{1,3}\.\d{1,3}\.\d{1,3}/g,
  lanIP: /192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}/g,
  homePath: /\/home\/[a-z]+(?:\/|\"|\s|$)/g,
  email: /[a-z0-9+._-]+@[a-z0-9.-]+\.[a-z]{2,}/gi,
  apiEndpoint: /(\/api\/|127\.0\.0\.1)/g,
};

async function ensureOutputDir() {
  if (!fs.existsSync(HARNESS_OUTPUT)) {
    fs.mkdirSync(HARNESS_OUTPUT, { recursive: true });
  }
}

function sanitizeFilename(str) {
  return str.replace(/[^\w-]/g, "_").slice(0, 100);
}

async function checkPageErrors(page, url, isMobile = false) {
  const errors = [];
  const logs = { error: [], warn: [], info: [] };
  const networkRequests = [];

  page.on("console", msg => {
    const level = msg.type();
    const text = msg.text();
    if (level === "error") {
      errors.push(text);
      logs.error.push(text);
    } else if (level === "warning") {
      logs.warn.push(text);
    } else if (level === "log") {
      logs.info.push(text);
    }
  });

  page.on("pageerror", err => {
    errors.push(`PAGE ERROR: ${err.message}`);
    logs.error.push(`PAGE ERROR: ${err.message}`);
  });

  page.on("response", res => {
    networkRequests.push({
      url: res.url(),
      status: res.status(),
      method: res.request().method(),
    });
  });

  await page.goto(url, {
    waitUntil: "networkidle2",
    timeout: 30000,
  });

  // Check for horizontal overflow (mobile viewport violation)
  const hasOverflow = await page.evaluate(() => {
    const main = document.querySelector("main");
    if (!main) return document.documentElement.scrollWidth > window.innerWidth;
    return main.scrollWidth > main.clientWidth;
  });

  return {
    errors,
    logs,
    networkRequests,
    hasHorizontalOverflow: hasOverflow,
  };
}

function analyzeNetworkPattern(requests, isStatic, isPublic) {
  const apiCalls = requests.filter(r => r.url.includes("/api/") && !r.url.includes("/api/magpie/native"));
  const problematicCalls = requests.filter(r => r.url.includes("127.0.0.1") && isPublic);

  return {
    totalRequests: requests.length,
    apiCalls: apiCalls.length,
    problematicCalls: problematicCalls.length,
    hasLocalhost: requests.some(r => r.url.includes("127.0.0.1")),
    hasGithubData: requests.some(r => r.url.includes("github.com") && r.url.includes("github-data")),
    byStatus: requests.reduce((acc, r) => {
      acc[r.status] = (acc[r.status] || 0) + 1;
      return acc;
    }, {}),
  };
}

function findPrivateData(text, field) {
  const pattern = PRIVATE_DATA_PATTERNS[field];
  if (!pattern) return [];
  pattern.lastIndex = 0;
  const matches = [];
  let m;
  while ((m = pattern.exec(text)) !== null) {
    matches.push(m[0]);
  }
  return matches;
}

async function checkPrivateDataExposure(page, isPublic) {
  if (!isPublic) return { safe: true }; // Only check public snapshot

  const content = await page.evaluate(() => {
    const html = document.documentElement.outerHTML;
    const bodyText = document.body.innerText;
    return { html, bodyText };
  });

  const findings = {};
  for (const field of Object.keys(PRIVATE_DATA_PATTERNS)) {
    const matches = findPrivateData(content.html + "\n" + content.bodyText, field);
    if (matches.length > 0) {
      findings[field] = [...new Set(matches)].slice(0, 5);
    }
  }

  return {
    safe: Object.keys(findings).length === 0,
    exposed: findings,
  };
}

async function captureViewport(page, name, viewport) {
  const filename = path.join(HARNESS_OUTPUT, `${name}_${viewport.name}.png`);
  await page.screenshot({ path: filename, fullPage: false });
  return filename;
}

async function testUrl(browser, { name: urlName, url, isPublic }) {
  console.log(`\n${"=".repeat(70)}`);
  console.log(`Testing: ${urlName} (${url})`);
  console.log(`${"=".repeat(70)}`);

  const results = {
    url,
    isPublic,
    viewports: {},
  };

  for (const viewport of VIEWPORTS) {
    const page = await browser.newPage();
    const isMobile = viewport.name === "mobile";

    await page.setViewport({
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: viewport.scale,
      isMobile,
      hasTouch: isMobile,
    });

    console.log(`\n  ${viewport.name.toUpperCase()} (${viewport.width}×${viewport.height})`);

    try {
      const checkResult = await checkPageErrors(page, url, isMobile);
      const isStatic = await page.evaluate(() => window.__BOOT__?.static === true);
      const networkAnalysis = analyzeNetworkPattern(checkResult.networkRequests, isStatic, isPublic);
      const privateData = await checkPrivateDataExposure(page, isPublic);

      // Screenshot
      const screenshotPath = await captureViewport(page, urlName, viewport);

      // Tab navigation check (only if not an error state)
      let tabNavigation = { passed: 0, failed: 0, errors: [] };
      if (checkResult.errors.length === 0) {
        const availableTabs = await page.evaluate(
          (selectors) => selectors.filter(s => document.querySelector(s.selector)),
          TABS_TO_CHECK
        );
        for (const tab of availableTabs.slice(0, 3)) {
          try {
            await page.click(tab.selector);
            await page.waitForTimeout(500);
            const pageErrors = await page.evaluate(() => {
              return window.__lastError || null;
            });
            if (!pageErrors) {
              tabNavigation.passed++;
            } else {
              tabNavigation.failed++;
              tabNavigation.errors.push(`${tab.label}: ${pageErrors}`);
            }
          } catch (e) {
            tabNavigation.failed++;
            tabNavigation.errors.push(`${tab.label}: ${e.message}`);
          }
        }
      }

      results.viewports[viewport.name] = {
        ok: checkResult.errors.length === 0,
        errors: checkResult.errors.slice(0, 10),
        isStatic,
        networkAnalysis,
        privateDataCheck: privateData,
        tabNavigation,
        screenshotPath,
        logs: {
          errorCount: checkResult.logs.error.length,
          warningCount: checkResult.logs.warn.length,
        },
      };

      // Log summary
      console.log(`    ✓ Page load: OK (${checkResult.networkRequests.length} requests)`);
      console.log(`    ✓ Errors: ${checkResult.errors.length > 0 ? checkResult.errors.length : "none"}`);
      console.log(`    ✓ Static: ${isStatic ? "yes" : "no"}`);
      console.log(`    ✓ API calls: ${networkAnalysis.apiCalls}`);
      console.log(`    ✓ Tabs tested: ${tabNavigation.passed}/${tabNavigation.passed + tabNavigation.failed}`);
      console.log(`    ✓ H-overflow: ${checkResult.hasHorizontalOverflow ? "YES (BAD)" : "no"}`);
      if (isPublic) {
        console.log(`    ✓ Private data: ${privateData.safe ? "safe" : "EXPOSED: " + Object.keys(privateData.exposed).join(", ")}`);
      }
    } catch (err) {
      console.error(`    ✗ Exception: ${err.message}`);
      results.viewports[viewport.name] = {
        ok: false,
        error: err.message,
      };
    } finally {
      await page.close();
    }
  }

  return results;
}

async function runHarness() {
  await ensureOutputDir();

  let browser;
  try {
    console.log(`Launching Chrome from: ${CHROME_PATH}`);
    browser = await puppeteer.launch({
      executablePath: CHROME_PATH,
      headless: "new",
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
    });
    console.log("✓ Chrome launched");
  } catch (err) {
    console.error("✗ Failed to launch browser:", err.message);
    process.exit(1);
  }

  const allResults = {
    timestamp: new Date().toISOString(),
    urls: [],
    summary: { passed: 0, failed: 0 },
  };

  for (const urlConfig of URLS) {
    const result = await testUrl(browser, urlConfig);
    allResults.urls.push(result);

    // Count success/fail
    for (const viewport of Object.values(result.viewports)) {
      if (viewport.ok) {
        allResults.summary.passed++;
      } else {
        allResults.summary.failed++;
      }
    }
  }

  await browser.close();

  // Write report
  const reportPath = path.join(HARNESS_OUTPUT, "report.json");
  fs.writeFileSync(reportPath, JSON.stringify(allResults, null, 2));

  // Print summary
  console.log(`\n${"=".repeat(70)}`);
  console.log("HARNESS SUMMARY");
  console.log(`${"=".repeat(70)}`);
  console.log(`✓ Passed: ${allResults.summary.passed}`);
  console.log(`✗ Failed: ${allResults.summary.failed}`);
  console.log(`📋 Report: ${reportPath}`);
  console.log(`📸 Screenshots: ${HARNESS_OUTPUT}/*.png`);

  // Exit code
  process.exit(allResults.summary.failed > 0 ? 1 : 0);
}

runHarness().catch(err => {
  console.error("Harness fatal error:", err);
  process.exit(2);
});

#!/usr/bin/env node
/**
 * Corporate-design sweep (Item 1056): renders every public HTML page in DE on
 * Desktop (1440x900, full page) and Mobile (390x844 fold, 2x) and checks that
 * each page answers with the expected status, has no horizontal overflow, and
 * shows no console or CSP errors.
 *
 * Usage:
 *   pnpm build && node e2e/site-design.spec.mjs                  # boots the app locally
 *   BASE_URL=https://shopcart.wals.pro node e2e/site-design.spec.mjs   # live (UA walspro-qa)
 *
 * Env: SCREENSHOT_DIR (default /tmp/site-design), EXPECT_LIGHT=1 asserts the
 * light color scheme on every page, PAGES=key1,key2 limits the run.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR || "/tmp/site-design";
const BASE_URL = process.env.BASE_URL?.replace(/\/$/, "");
const EXPECT_LIGHT = process.env.EXPECT_LIGHT === "1";
const QA_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 walspro-qa";

// Claude's public client-metadata document: renders the login page without
// registering a client (no writes on production).
const OAUTH_QUERY = new URLSearchParams({
  response_type: "code",
  client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata",
  redirect_uri: "https://claude.ai/api/mcp/auth_callback",
  code_challenge: "E9Melhoe2OwvFrEMTJguCQaoeKXBhdV9Uy6TTq5PZk0",
  code_challenge_method: "S256",
  state: "walspro-qa",
  scope: "mcp:read",
  lang: "de"
});

function pages(origin) {
  const oauthQuery = new URLSearchParams(OAUTH_QUERY);
  oauthQuery.set("resource", `${origin}/mcp`);
  return [
    { key: "home", path: "/?lang=de", status: 200 },
    { key: "check", path: "/check", status: 200 },
    { key: "for-merchants", path: "/for-merchants", status: 200 },
    { key: "stores", path: "/stores", status: 200 },
    { key: "guides", path: "/guides?lang=de", status: 200 },
    { key: "guide-claude", path: "/guides/mit-claude-online-einkaufen", status: 200 },
    { key: "guide-gemini", path: "/guides/gemini-warenkorb-erstellen", status: 200 },
    { key: "billing", path: "/billing?lang=de", status: 200 },
    { key: "privacy", path: "/privacy?lang=de", status: 200 },
    { key: "terms", path: "/terms?lang=de", status: 200 },
    { key: "not-found", path: "/gibt-es-nicht?lang=de", status: 404 },
    { key: "oauth-authorize", path: `/oauth/authorize?${oauthQuery}`, status: 200 },
    { key: "auth-magic", path: "/auth/magic?lang=de", status: [200, 400] }
  ];
}

async function loadPlaywright() {
  try {
    return await import("playwright");
  } catch {
    const shimPath = execFileSync("which", ["playwright"], { encoding: "utf8" }).trim();
    const match = fs.readFileSync(shimPath, "utf8").match(/NODE_PATH="([^"]+)"/);
    for (const dir of match?.[1]?.split(":") ?? []) {
      for (const file of ["index.mjs", "index.js"]) {
        const candidate = path.join(dir, "playwright", file);
        if (fs.existsSync(candidate)) return import(pathToFileURL(candidate).href);
      }
    }
    throw new Error("Could not load 'playwright'.");
  }
}

function resolveChromiumExecutable(chromium) {
  try {
    if (fs.existsSync(chromium.executablePath())) return undefined;
  } catch {
    // fall through
  }
  for (const cacheDir of [
    path.join(os.homedir(), "Library", "Caches", "ms-playwright"),
    path.join(os.homedir(), ".cache", "ms-playwright")
  ]) {
    if (!fs.existsSync(cacheDir)) continue;
    for (const entry of fs.readdirSync(cacheDir).filter((e) => e.startsWith("chromium")).sort().reverse()) {
      for (const rel of [
        "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
        "chrome-linux/chrome",
        "chrome-linux64/chrome"
      ]) {
        const candidate = path.join(cacheDir, entry, rel);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

async function startLocalServer() {
  const { createApp } = await import("../dist/app.js");
  const { loadConfig } = await import("../dist/config.js");
  const { MemoryStore } = await import("../dist/store/memory.js");
  const config = loadConfig({
    APP_ORIGIN: "https://shopcart.wals.pro",
    STORAGE_BACKEND: "memory",
    SESSION_SECRET: "e2e-test-session-secret-0123456789abcdef",
    GA4_MEASUREMENT_ID: "G-E2ETEST1234"
  });
  const server = http.createServer(createApp({ config, store: new MemoryStore() }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

async function capture(browser, origin, page, variant) {
  const mobile = variant === "mobile";
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    deviceScaleFactor: mobile ? 2 : 1,
    isMobile: mobile,
    hasTouch: mobile,
    userAgent: QA_UA,
    locale: "de-DE"
  });
  const tab = await context.newPage();
  const errors = [];
  tab.on("console", (msg) => {
    if (msg.type() === "error" && !/Failed to load resource/.test(msg.text())) errors.push(msg.text());
  });
  tab.on("pageerror", (err) => errors.push(String(err)));
  const response = await tab.goto(origin + page.path, { waitUntil: "load" });
  await tab.waitForTimeout(400);
  const status = response?.status();
  const expected = Array.isArray(page.status) ? page.status : [page.status];
  assert(expected.includes(status), `${page.key}: HTTP ${status}, expected ${expected.join("/")}`);
  const info = await tab.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    scheme: getComputedStyle(document.documentElement).colorScheme,
    bg: getComputedStyle(document.body).backgroundColor,
    height: document.documentElement.scrollHeight
  }));
  assert(info.overflow <= 1, `${page.key} ${variant}: horizontal overflow ${info.overflow}px`);
  if (EXPECT_LIGHT) {
    assert(!/dark/.test(info.scheme), `${page.key} ${variant}: color-scheme ${info.scheme}`);
  }
  assert.equal(errors.length, 0, `${page.key} ${variant}: console errors\n${errors.join("\n")}`);
  const file = path.join(SCREENSHOT_DIR, `${page.key}-de-${variant}.png`);
  if (mobile) {
    await tab.screenshot({ path: file });
  } else {
    await tab.screenshot({ path: file, fullPage: true, clip: { x: 0, y: 0, width: 1440, height: Math.min(info.height, 16000) } });
  }
  await context.close();
  console.log(`PASS ${page.key} ${variant} HTTP ${status} bg=${info.bg} scheme=${info.scheme} -> ${file}`);
  return { key: page.key, variant, status, file };
}

async function main() {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const local = BASE_URL ? undefined : await startLocalServer();
  const origin = BASE_URL ?? local.origin;
  const only = process.env.PAGES?.split(",").filter(Boolean);
  const list = pages(BASE_URL ?? "https://shopcart.wals.pro").filter((p) => !only || only.includes(p.key));
  const { chromium } = await loadPlaywright();
  const executablePath = resolveChromiumExecutable(chromium);
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const failures = [];
  try {
    for (const page of list) {
      for (const variant of ["desktop", "mobile"]) {
        try {
          await capture(browser, origin, page, variant);
        } catch (error) {
          failures.push(String(error?.message ?? error));
          console.log(`FAIL ${page.key} ${variant}: ${error?.message ?? error}`);
        }
      }
    }
  } finally {
    await browser.close();
    local?.server.close();
  }
  if (failures.length) {
    console.error(`${failures.length} failure(s)`);
    process.exit(1);
  }
  console.log(`OK ${list.length} pages x 2 viewports`);
}

await main();

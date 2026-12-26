#!/usr/bin/env bun
/**
 * Three-viewport visual regression & layout smoke script (`bun run test:visual`).
 *
 * Viewports:
 * - desktop: 1440x900
 * - tablet:  820x1180
 * - mobile:  390x844
 *
 * Views:
 * - home, session, settings, secretary, approvals
 *
 * Connects to dev instance (43191) via `?client=http://127.0.0.1:43191` (never 43190).
 * Falls back to layout-only screenshots when dev Core is not running.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { chromium } from "@playwright/test";

const ROOT = path.resolve(import.meta.dir, "..");
const DESKTOP_DIR = path.join(ROOT, "apps/desktop");
const OUT_DIR = "/tmp/mira-visual";
const PORT = 4174;
const BASE_URL = `http://127.0.0.1:${PORT}/?client=http://127.0.0.1:43191`;

const VIEWPORTS = [
  { name: "desktop-1440x900", width: 1440, height: 900 },
  { name: "tablet-820x1180", width: 820, height: 1180 },
  { name: "mobile-390x844", width: 390, height: 844 },
] as const;

const VIEWS = ["home", "session", "settings", "secretary", "approvals"] as const;

async function waitForServer(url: string, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for Vite dev server at ${url}`);
}

async function navigateToView(
  page: import("@playwright/test").Page,
  view: (typeof VIEWS)[number],
): Promise<void> {
  await page.goto(BASE_URL, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(800);

  if (view === "home") return;

  if (view === "settings") {
    const btn = page
      .locator('button:has-text("Settings"), button:has-text("设置"), [aria-label*="Settings"], [aria-label*="设置"]')
      .first();
    if ((await btn.count()) > 0) {
      await btn.click({ timeout: 2000 }).catch(() => {});
    } else {
      await page.keyboard.press("Control+Comma").catch(() => {});
    }
    await page.waitForTimeout(400);
    return;
  }

  if (view === "secretary") {
    const btn = page
      .locator('button:has-text("Secretary"), button:has-text("秘书"), [aria-label*="Secretary"], [aria-label*="秘书"]')
      .first();
    if ((await btn.count()) > 0) {
      await btn.click({ timeout: 2000 }).catch(() => {});
      await page.waitForTimeout(400);
    }
    return;
  }

  if (view === "approvals") {
    const btn = page
      .locator('button:has-text("Approvals"), button:has-text("审批"), [aria-label*="Approvals"], [aria-label*="审批"]')
      .first();
    if ((await btn.count()) > 0) {
      await btn.click({ timeout: 2000 }).catch(() => {});
      await page.waitForTimeout(400);
    }
    return;
  }

  if (view === "session") {
    const item = page.locator('[data-testid="session-row"], [data-session-id]').first();
    if ((await item.count()) > 0) {
      await item.click({ timeout: 2000 }).catch(() => {});
      await page.waitForTimeout(400);
    }
  }
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const vite = spawn(
    "bunx",
    ["vite", "--port", String(PORT), "--strictPort", "--host", "127.0.0.1"],
    { cwd: DESKTOP_DIR, stdio: "pipe" },
  );

  try {
    await waitForServer(`http://127.0.0.1:${PORT}/`);
    const browser = await chromium.launch({ headless: true });

    let failures = 0;
    const results: Array<{
      viewport: string;
      view: string;
      screenshot: string;
      overflow: boolean;
      scrollWidth: number;
      innerWidth: number;
      blank: boolean;
    }> = [];

    for (const vp of VIEWPORTS) {
      const vpDir = path.join(OUT_DIR, vp.name);
      fs.mkdirSync(vpDir, { recursive: true });

      const context = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
      });
      const page = await context.newPage();

      for (const view of VIEWS) {
        await navigateToView(page, view);
        const screenshot = path.join(vpDir, `${view}.png`);
        await page.screenshot({ path: screenshot, fullPage: false });

        const metrics = await page.evaluate(() => {
          const scrollWidth = document.documentElement.scrollWidth;
          const innerWidth = window.innerWidth;
          const root = document.getElementById("root");
          const textLen = (document.body.innerText || "").trim().length;
          const hasRootChildren = !!root && root.children.length > 0;
          return {
            scrollWidth,
            innerWidth,
            overflow: scrollWidth > innerWidth,
            blank: !hasRootChildren && textLen === 0,
          };
        });

        results.push({
          viewport: vp.name,
          view,
          screenshot,
          ...metrics,
        });

        if (metrics.overflow || metrics.blank) {
          failures++;
        }
      }

      await context.close();
    }

    await browser.close();

    console.log(`\nVisual check complete (${results.length} captures in ${OUT_DIR}):`);
    for (const r of results) {
      const status = r.overflow || r.blank ? "FAIL" : "PASS";
      console.log(
        `  [${status}] ${r.viewport} / ${r.view} -> ${r.screenshot} (scrollWidth=${r.scrollWidth}, innerWidth=${r.innerWidth}, blank=${r.blank})`,
      );
    }

    if (failures > 0) {
      console.error(`\n${failures} capture(s) failed overflow or blank-screen assertions.`);
      process.exitCode = 1;
    }
  } finally {
    vite.kill("SIGTERM");
  }
}

await main();

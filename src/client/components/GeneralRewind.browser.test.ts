// @vitest-environment node
import path from "node:path";
import { mkdir } from "node:fs/promises";
import vue from "@vitejs/plugin-vue";
import { chromium, type Browser } from "patchright";
import type { ViteDevServer } from "vite";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { closeBrowserFixtureServer, createBrowserFixtureServer } from "../test/browser-fixture";
let server: ViteDevServer;
let browser: Browser;
let url: string;
const screenshots = "/var/tmp/rewind-general.41v3ZiqX";
beforeAll(async () => {
  await mkdir(screenshots, { recursive: true });
  server = await createBrowserFixtureServer("src/client/components/GeneralRewind.fixture.html", {
    plugins: [vue()],
    resolve: { alias: { "@": path.resolve("src") } },
    server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  url = `${server.resolvedUrls!.local[0]}src/client/components/GeneralRewind.fixture.html`;
  browser = await chromium.launch({ headless: true });
});
afterAll(async () => {
  await browser?.close();
  if (server) await closeBrowserFixtureServer(server);
});
for (const width of [390, 1280]) {
  test(`reply rewind on actual transcript ${width}px`, async () => {
    const page = await browser.newPage({
      viewport: { width, height: 800 },
      hasTouch: width === 390,
      colorScheme: width === 390 ? "dark" : "light",
    });
    try {
      await page.goto(url);
      await page.locator(".transcript").evaluate((element) => {
        element.scrollTop = 0;
      });
      const first = page.locator('[data-entry-key="message:2"]');
      await first.getByRole("button", { name: "Show details" }).click();
      expect(await first.getByRole("button", { name: "Rewind to this reply" }).count()).toBe(1);
      expect(await page.locator(".message--user button").count()).toBe(0);
      await first.getByRole("button", { name: "Rewind to this reply" }).click();
      const dialog = page.getByRole("dialog", { name: "Rewind" });
      await dialog.waitFor({ state: "visible" });
      expect(await dialog.textContent()).toContain("The build passed.");
      expect(await dialog.textContent()).toContain("This reply stays.");
      const box = (await dialog.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(box.y + box.height).toBeLessThanOrEqual(800);
      await page.screenshot({ path: `${screenshots}/reply-${width}-plain.png` });
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await dialog.waitFor({ state: "hidden" });
      const logs = page.locator('[data-entry-key="message:4"]');
      await logs.getByRole("button", { name: "Show details" }).click();
      expect(await logs.getByRole("button", { name: "Rewind to this reply" }).count()).toBe(1);
      expect(await page.locator(".transcript__rewind").count()).toBe(1);
      const file = page.locator('[data-entry-key="message:6"]');
      await file.getByRole("button", { name: "Show details" }).click();
      await file.getByRole("button", { name: "Rewind to this reply" }).click();
      await dialog.waitFor({ state: "visible" });
      expect(await dialog.textContent()).toContain("report.txt");
      await page.screenshot({ path: `${screenshots}/reply-${width}-attachment.png` });
      await page.locator("#advance").evaluate((button: HTMLButtonElement) => button.click());
      await dialog.waitFor({ state: "hidden" });
    } finally {
      await page.close();
    }
  });
}

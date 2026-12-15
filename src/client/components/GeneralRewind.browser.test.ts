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
  test(`general rewind in real transcript at ${width}px`, async () => {
    const page = await browser.newPage({
      viewport: { width, height: 800 },
      hasTouch: width === 390,
      colorScheme: width === 390 ? "dark" : "light",
    });
    try {
      await page.goto(url);
      const history = page
        .locator(".transcript__history")
        .getByRole("button", { name: "Rewind from this message" });
      await history.click();
      const dialog = page.getByRole("dialog", { name: "Rewind" });
      await dialog.waitFor({ state: "visible" });
      expect(await dialog.textContent()).toContain("How does this work?");
      expect(await page.locator(".message--selected").count()).toBe(1);
      const box = (await dialog.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(box.y + box.height).toBeLessThanOrEqual(800);
      await page.screenshot({ path: `${screenshots}/${width}-history.png` });
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await dialog.waitFor({ state: "hidden" });
      await page
        .locator(".transcript__tail")
        .getByRole("button", { name: "Rewind from this message" })
        .last()
        .click();
      expect(await dialog.textContent()).toContain("screenshot.png");
      await page.screenshot({ path: `${screenshots}/${width}-attachment.png` });
      await page.locator("#advance").evaluate((button: HTMLButtonElement) => button.click());
      await dialog.waitFor({ state: "hidden" });
      expect(await page.locator(".message--selected").count()).toBe(0);
    } finally {
      await page.close();
    }
  });
}

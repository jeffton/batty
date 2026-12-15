// @vitest-environment node
import path from "node:path";
import vue from "@vitejs/plugin-vue";
import { chromium, type Browser } from "patchright";
import type { ViteDevServer } from "vite";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { closeBrowserFixtureServer, createBrowserFixtureServer } from "../test/browser-fixture";

let server: ViteDevServer;
let browser: Browser;
let url: string;
beforeAll(async () => {
  server = await createBrowserFixtureServer("src/client/components/RewindAction.fixture.html", {
    plugins: [vue()],
    resolve: { alias: { "@": path.resolve("src") } },
    server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  url = `${server.resolvedUrls!.local[0]}src/client/components/RewindAction.fixture.html`;
  browser = await chromium.launch({ headless: true });
});
afterAll(async () => {
  await browser?.close();
  if (server) await closeBrowserFixtureServer(server);
});

for (const width of [390, 1280]) {
  test(`rewind confirmation opens and cancels at ${width}px`, async () => {
    const page = await browser.newPage({
      viewport: { width, height: 800 },
      hasTouch: width === 390,
      colorScheme: width === 390 ? "dark" : "light",
    });
    try {
      await page.goto(url);
      await page.getByRole("button", { name: "Rewind", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Rewind" });
      await dialog.waitFor({ state: "visible" });
      const bounds = await dialog.boundingBox();
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(800);
      expect(bounds!.y).toBeGreaterThanOrEqual(0);
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await dialog.waitFor({ state: "hidden" });
    } finally {
      await page.close();
    }
  });
}

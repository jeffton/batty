// @vitest-environment node
import path from "node:path";
import { chromium } from "patchright";
import { expect, test } from "vite-plus/test";
import { closeBrowserFixtureServer, createBrowserFixtureServer } from "../test/browser-fixture";

test("trusted interactions count, but programmatic events, scrolling and nudge controls do not", async () => {
  const server = await createBrowserFixtureServer("src/client/lib/WellbeingActivity.fixture.html", {
    resolve: { alias: { "@": path.resolve("src") } },
    server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  try {
    await page.clock.install();
    await page.goto(
      `${server.resolvedUrls!.local[0]}src/client/lib/WellbeingActivity.fixture.html`,
    );
    await page.waitForFunction(() => Boolean((window as any).activityFixture), undefined, {
      isolatedContext: false,
    });
    const count = () =>
      page.evaluate(() => (window as any).activityFixture.timestamps.length, undefined, {
        isolatedContext: false,
      });
    await page.evaluate(
      () => {
        document.querySelector("button")!.click();
        window.scrollTo(0, 100);
      },
      undefined,
      { isolatedContext: false },
    );
    expect(await count()).toBe(0);
    await page.locator("#nudge").click();
    expect(await count()).toBe(0);
    await page.locator("#action").click();
    expect(await count()).toBe(1);
    await page.locator("#input").focus();
    await page.keyboard.type("a");
    await page.mouse.wheel(0, 100);
    expect(await count()).toBe(1);
    await page.clock.fastForward(60_000);
    expect(await count()).toBe(2);
    await page.evaluate(
      () => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
      },
      undefined,
      { isolatedContext: false },
    );
    await page.locator("#action").click();
    expect(await count()).toBe(2);
  } finally {
    await browser.close();
    await closeBrowserFixtureServer(server);
  }
});

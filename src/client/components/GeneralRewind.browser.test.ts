// @vitest-environment node
import path from "node:path";
import { mkdir } from "node:fs/promises";
import vue from "@vitejs/plugin-vue";
import { chromium, type Browser, type Locator } from "patchright";
import type { ViteDevServer } from "vite";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { closeBrowserFixtureServer, createBrowserFixtureServer } from "../test/browser-fixture";
import { fixtureOperation } from "../test/socket-fixture";

let server: ViteDevServer;
let browser: Browser;
let url: string;
const screenshots = process.env.BATTY_REWIND_SCREENSHOTS;

beforeAll(async () => {
  if (screenshots) await mkdir(screenshots, { recursive: true });
  server = await createBrowserFixtureServer("src/client/components/GeneralRewind.fixture.html", {
    plugins: [vue()],
    resolve: { alias: { "@": path.resolve("src") } },
    server: { host: "127.0.0.1", port: 0, hmr: { overlay: false } },
  });
  await server.listen();
  url = `${server.resolvedUrls!.local[0]}src/client/components/GeneralRewind.fixture.html`;
  browser = await chromium.launch({ headless: true });
});
afterAll(async () => {
  await browser?.close();
  if (server) await closeBrowserFixtureServer(server);
});

async function expandReply(reply: Locator, content: Locator) {
  const button = reply.getByRole("button", { name: "Rewind to this reply" });
  expect(await button.count()).toBe(0);
  await reply.getByRole("button", { name: "Show details" }).click();
  await button.waitFor({ state: "visible" });
  expect(await button.count()).toBe(1);
  expect(
    await reply.getByRole("button", { name: "Collapse details" }).getAttribute("aria-expanded"),
  ).toBe("true");
  expect(
    await button.evaluate(
      (element, answer) => element.closest(".message__segment--bubble")?.contains(answer),
      await content.elementHandle(),
    ),
  ).toBe(true);
  const control = (await button.boundingBox())!;
  expect(control.y + control.height).toBeLessThan((await content.boundingBox())!.y);
  return button;
}

function buttonStyle(button: Locator) {
  return button.evaluate((element) => {
    const { color, backgroundColor, border, font, gap } = getComputedStyle(element);
    return { color, backgroundColor, border, font, gap };
  });
}

for (const width of [390, 1280]) {
  test(`reply rewind on actual transcript ${width}px`, async () => {
    const height = 1000;
    const page = await browser.newPage({
      viewport: { width, height },
      hasTouch: width === 390,
      colorScheme: width === 390 ? "dark" : "light",
    });
    page.setDefaultTimeout(5000);
    try {
      const rewinds: unknown[] = [];
      await fixtureOperation(server, page, "main.rewind", (input) => {
        rewinds.push(input);
        return { value: { ok: true } };
      });
      await page.goto(url);
      const entry = (id: number) => page.locator(`[data-entry-key="message:${id}"]`);
      const dialog = page.getByRole("dialog", { name: "Rewind" });
      const plain = await expandReply(
        entry(2),
        entry(2).getByText("The build passed.", { exact: true }),
      );
      if (screenshots)
        await entry(2).screenshot({ path: `${screenshots}/reply-${width}-plain.png` });
      expect(await page.locator(".message--user button").count()).toBe(0);
      await plain.click();
      await dialog.waitFor({ state: "visible" });
      expect(await dialog.textContent()).not.toContain("The build passed.");
      expect(await dialog.textContent()).toContain("This reply stays.");
      const box = (await dialog.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(box.y + box.height).toBeLessThanOrEqual(height);
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await dialog.waitFor({ state: "hidden" });
      await entry(2).getByRole("button", { name: "Collapse details" }).click();
      expect(await plain.count()).toBe(0);

      const logs = entry(4);
      const rewindLogs = await expandReply(logs, logs.getByText("Tests passed.", { exact: true }));
      const tool = logs.locator(".tool-call");
      expect(await tool.isVisible()).toBe(true);
      expect((await tool.boundingBox())!.y).toBeLessThan((await rewindLogs.boundingBox())!.y);
      if (screenshots) await logs.screenshot({ path: `${screenshots}/reply-${width}-logs.png` });
      await rewindLogs.click();
      await dialog.waitFor({ state: "visible" });
      expect(await dialog.textContent()).not.toContain("Tests passed.");
      await dialog.getByRole("button", { name: "Rewind", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
      expect(rewinds).toEqual([{ after: 4, through: 9 }]);

      const file = entry(6);
      const changes = file.getByRole("button", { name: "View changes" });
      const rewindFile = await expandReply(file, changes);
      const idleStyle = await buttonStyle(changes);
      expect(await buttonStyle(rewindFile)).toEqual(idleStyle);
      if (width === 1280) {
        await changes.hover();
        const hoverStyle = await buttonStyle(changes);
        expect(hoverStyle.backgroundColor).not.toBe(idleStyle.backgroundColor);
        await rewindFile.hover();
        expect(await buttonStyle(rewindFile)).toEqual(hoverStyle);
      }
      await rewindFile.click();
      await dialog.waitFor({ state: "visible" });
      expect(await dialog.textContent()).not.toContain("report.txt");
      await page.locator("#advance").evaluate((button: HTMLButtonElement) => button.click());
      await dialog.waitFor({ state: "hidden" });

      const image = entry(8);
      await expandReply(image, image.getByAltText("Build chart"));
      if (screenshots) await image.screenshot({ path: `${screenshots}/reply-${width}-image.png` });
      expect(await page.getByRole("button", { name: "Rewind to this reply" }).count()).toBe(1);
    } finally {
      await page.close();
    }
  });
}

test("the ordinary Rewind button works after a provider failure, without a failure shortcut", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 1000 }, hasTouch: true });
  page.setDefaultTimeout(5000);
  try {
    const rewinds: unknown[] = [];
    await fixtureOperation(server, page, "main.rewind", (input) => {
      rewinds.push(input);
      return { value: { ok: true } };
    });
    await page.goto(`${url}?failure`);
    const entry = (id: number) => page.locator(`[data-entry-key="message:${id}"]`);
    expect(await page.locator(".transcript__run-failure").textContent()).toContain(
      "The provider rejected the request.",
    );
    expect(await page.getByRole("button", { name: "Rewind", exact: true }).count()).toBe(0);
    for (const id of [10, 11]) {
      expect(await entry(id).count()).toBe(1);
      const row = entry(id);
      const details = row.getByRole("button", { name: "Show details" });
      if (await details.count()) await details.click();
      expect(await row.getByRole("button", { name: "Rewind to this reply" }).count()).toBe(0);
    }
    const lastReply = entry(8);
    const rewindLast = await expandReply(lastReply, lastReply.getByAltText("Build chart"));
    expect(await page.getByRole("button", { name: "Rewind to this reply" }).count()).toBe(1);
    await rewindLast.click();
    const dialog = page.getByRole("dialog", { name: "Rewind" });
    await dialog.getByRole("button", { name: "Rewind", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    expect(rewinds).toEqual([{ after: 8, through: 12 }]);
  } finally {
    await page.close();
  }
});

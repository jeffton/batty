// @vitest-environment node
import path from "node:path";
import { mkdir } from "node:fs/promises";
import vue from "@vitejs/plugin-vue";
import { chromium, type Browser, type Locator, type Page } from "patchright";
import type { ViteDevServer } from "vite";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { closeBrowserFixtureServer, createBrowserFixtureServer } from "../test/browser-fixture";
import { fixtureOperation } from "../test/socket-fixture";

let server: ViteDevServer;
let browser: Browser;
let url: string;
const screenshots = process.env.BATTY_REWIND_SCREENSHOTS;
const title = "Rewind to this reply";
const entry = (page: Page, id: number) => page.locator(`[data-entry-key="message:${id}"]`);
const rewindButton = (row: Page | Locator) => row.getByRole("button", { name: title });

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

function buttonStyle(button: Locator) {
  return button.evaluate((element) => {
    const { color, backgroundColor, border, borderRadius } = getComputedStyle(element);
    return { color, backgroundColor, border, borderRadius };
  });
}

async function checkToolbar(reply: Locator, details?: string) {
  const rewind = rewindButton(reply);
  await rewind.waitFor({ state: "visible" });
  expect(await rewind.count()).toBe(1);
  expect(await rewind.textContent()).toBe("");
  expect(await rewind.getAttribute("title")).toBe(title);
  expect(await rewind.getAttribute("aria-haspopup")).toBe("dialog");
  expect(await rewind.locator("svg").count()).toBe(1);

  const copy = reply.getByRole("button", { name: "Copy reply as markdown" });
  const controls = [rewind, copy];
  if (details) controls.push(reply.getByRole("button", { name: details }));
  expect(await reply.locator(".reply-actions button").count()).toBe(controls.length);
  const position = (await rewind.boundingBox())!;
  const style = await buttonStyle(copy);
  for (const [index, control] of controls.entries()) {
    const bounds = (await control.boundingBox())!;
    expect(bounds.height).toBe(44);
    expect(bounds.width).toBe(44);
    expect(bounds.y).toBe(position.y);
    expect(bounds.x - position.x).toBe(44 * index);
    expect(await buttonStyle(control)).toEqual(style);
  }
  return rewind;
}

async function trackRewinds(page: Page) {
  const rewinds: unknown[] = [];
  await fixtureOperation(server, page, "main.rewind", (input) => {
    rewinds.push(input);
    return { value: { ok: true } };
  });
  return rewinds;
}

const viewports = [390, 1280].flatMap((width) =>
  (["light", "dark"] as const).map((colorScheme) => ({ width, colorScheme })),
);
for (const { width, colorScheme } of viewports) {
  test(`inline Rewind in ${colorScheme} mode at ${width}px`, async () => {
    const height = 1000;
    const page = await browser.newPage({
      viewport: { width, height },
      hasTouch: width === 390,
      colorScheme,
    });
    page.setDefaultTimeout(5000);
    try {
      const rewinds = await trackRewinds(page);
      await page.goto(url);
      const dialog = page.getByRole("dialog", { name: title });
      const confirm = dialog.getByRole("button", { name: "Rewind", exact: true });
      const cancel = dialog.getByRole("button", { name: "Cancel" });

      const plain = await checkToolbar(entry(page, 2));
      await plain.scrollIntoViewIfNeeded();
      const scrollTop = () => page.locator(".transcript").evaluate((element) => element.scrollTop);
      const start = await scrollTop();
      await plain.click();
      await dialog.waitFor({ state: "visible" });
      expect(await dialog.getByRole("heading").textContent()).toBe(title);
      expect(await dialog.textContent()).not.toContain("The build passed.");
      expect(await dialog.textContent()).toContain("This reply stays.");
      expect(await scrollTop()).toBe(start);
      const box = (await dialog.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(box.y + box.height).toBeLessThanOrEqual(height);
      if (screenshots)
        await dialog.screenshot({ path: `${screenshots}/${width}-${colorScheme}-dialog.png` });
      await cancel.click();
      await dialog.waitFor({ state: "hidden" });

      const logs = entry(page, 4);
      const rewindLogs = await checkToolbar(logs, "Show details");
      expect(await logs.locator(".tool-call").count()).toBe(0);
      if (screenshots)
        await logs.screenshot({ path: `${screenshots}/${width}-${colorScheme}-collapsed.png` });
      await rewindLogs.click();
      await dialog.waitFor({ state: "visible" });
      expect(await dialog.textContent()).not.toContain("Tests passed.");
      await confirm.click();
      await dialog.waitFor({ state: "hidden" });
      expect(rewinds).toEqual([{ after: 4, through: 9 }]);
      expect(await logs.locator(".tool-call").count()).toBe(0);

      await logs.getByRole("button", { name: "Show details" }).click();
      await page.mouse.move(0, 0);
      await checkToolbar(logs, "Collapse details");
      expect(await logs.locator(".tool-call").isVisible()).toBe(true);
      if (width === 1280) {
        const idleStyle = await buttonStyle(rewindLogs);
        await rewindLogs.hover();
        const hoverStyle = await buttonStyle(rewindLogs);
        expect(hoverStyle.backgroundColor).not.toBe(idleStyle.backgroundColor);
        await logs.getByRole("button", { name: "Copy reply as markdown" }).hover();
        expect(
          await buttonStyle(logs.getByRole("button", { name: "Copy reply as markdown" })),
        ).toEqual(hoverStyle);
        await page.mouse.move(0, 0);
      }
      if (screenshots)
        await logs.screenshot({ path: `${screenshots}/${width}-${colorScheme}-expanded.png` });
      await logs.getByRole("button", { name: "Collapse details" }).click();
      await page.mouse.move(0, 0);
      await checkToolbar(logs, "Show details");

      const file = entry(page, 6);
      const rewindFile = await checkToolbar(file);
      expect(await file.getByRole("button", { name: "Preview report.txt" }).isEnabled()).toBe(true);
      await rewindFile.click();
      await dialog.waitFor({ state: "visible" });
      expect(await dialog.textContent()).not.toContain("report.txt");
      await confirm.click();
      await dialog.waitFor({ state: "hidden" });
      expect(rewinds.at(-1)).toEqual({ after: 6, through: 9 });

      const image = entry(page, 8);
      const rewindImage = await checkToolbar(image);
      expect(await image.getByAltText("Build chart").isVisible()).toBe(true);
      if (screenshots)
        await image.screenshot({ path: `${screenshots}/${width}-${colorScheme}-image.png` });
      await rewindImage.click();
      await confirm.click();
      await dialog.waitFor({ state: "hidden" });
      expect(rewinds).toEqual([
        { after: 4, through: 9 },
        { after: 6, through: 9 },
        { after: 8, through: 9 },
      ]);
      await rewindImage.click();
      await dialog.waitFor({ state: "visible" });
      await page.locator("#advance").evaluate((button: HTMLButtonElement) => button.click());
      await dialog.waitFor({ state: "hidden" });
      expect(rewinds).toHaveLength(3);
      expect(await page.locator(".message--user button").count()).toBe(0);
    } finally {
      await page.close();
    }
  });
}

test("Rewind remains available after a provider failure but not on errors or direct deliveries", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 1000 }, hasTouch: true });
  try {
    const rewinds = await trackRewinds(page);
    await page.goto(`${url}?failure`);
    expect(await page.locator(".transcript__run-failure").textContent()).toContain(
      "The provider rejected the request.",
    );
    expect(await page.getByRole("button", { name: "Rewind", exact: true }).count()).toBe(0);
    for (const id of [10, 11, 12]) {
      await entry(page, id).waitFor();
      expect(await rewindButton(entry(page, id)).count()).toBe(0);
    }
    const lastReply = entry(page, 8);
    await rewindButton(lastReply).click();
    const dialog = page.getByRole("dialog", { name: title });
    await dialog.getByRole("button", { name: "Rewind", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    expect(rewinds).toEqual([{ after: 8, through: 12 }]);
  } finally {
    await page.close();
  }
});

test("a section without a reply has only its details button, and worker replies cannot rewind", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  try {
    await page.goto(`${url}?details`);
    const details = page.locator('[data-entry-key="details-toggle:turn:9"]');
    const toggle = details.getByRole("button", { name: "Show details" });
    await toggle.waitFor();
    expect(await details.getByRole("button").count()).toBe(1);
    expect(await entry(page, 10).count()).toBe(0);
    await toggle.click();
    expect(await entry(page, 10).locator(".tool-call").isVisible()).toBe(true);
    expect(await entry(page, 10).locator(".reply-actions").count()).toBe(0);

    await page.goto(`${url}?worker`);
    await entry(page, 2).getByRole("button", { name: "Copy reply as markdown" }).waitFor();
    expect(await rewindButton(page).count()).toBe(0);
  } finally {
    await page.close();
  }
});

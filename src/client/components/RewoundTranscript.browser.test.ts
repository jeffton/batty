// @vitest-environment node
import path from "node:path";
import { mkdir } from "node:fs/promises";
import vue from "@vitejs/plugin-vue";
import { chromium, type Browser, type Locator, type Page } from "patchright";
import sharp from "sharp";
import type { ViteDevServer } from "vite";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { closeBrowserFixtureServer, createBrowserFixtureServer } from "../test/browser-fixture";
let server: ViteDevServer;
let browser: Browser;
let url: string;
const screenshots = process.env.BATTY_REWIND_SCREENSHOTS;
const activate = (page: Page, id: string) =>
  page.locator(`#${id}`).evaluate((button: HTMLButtonElement) => button.click());
const entry = (page: Page, id: string) => page.locator(`[data-entry-key="message:${id}"]`);
const userBubble = ".message--user";
const replyBubble = ".message__segment--bubble";
const edge = (surface: Locator, color = "--color-text-muted") =>
  surface.evaluate((element, color) => {
    const style = getComputedStyle(element, "::after");
    return {
      enabled: style.content !== "none",
      sides: [style.borderLeftWidth, style.borderRightWidth].map(Number.parseFloat),
      colorMatches:
        (
          style.getPropertyValue("--rewind-ink") || style.getPropertyValue("--color-text-muted")
        ).trim() === style.getPropertyValue(color).trim(),
    };
  }, color);
type Scanline = { left: number; top: number; width: number; height: number };

async function streaks(image: Buffer, line: Scanline) {
  const pixels = await sharp(image).extract(line).extractChannel(0).raw().toBuffer();
  const minimum = Math.min(...pixels);
  const maximum = Math.max(...pixels);
  const threshold = (minimum + maximum) / 2;
  const pattern = Array.from(pixels, (pixel) => (pixel > threshold ? "1" : "0")).join("");
  return { contrast: maximum - minimum, pattern };
}

async function visibleEdge(image: Buffer, lines: Scanline[]) {
  const candidates = await Promise.all(
    lines.map(async (line) => ({ line, ...(await streaks(image, line)) })),
  );
  return candidates.sort((a, b) => b.contrast - a.contrast)[0]!;
}
const top = (page: Page) =>
  page.locator(".transcript").evaluate((element) => {
    element.scrollTop = 0;
  });
beforeAll(async () => {
  if (screenshots) await mkdir(screenshots, { recursive: true });
  server = await createBrowserFixtureServer(
    "src/client/components/RewoundTranscript.fixture.html",
    {
      plugins: [vue()],
      resolve: { alias: { "@": path.resolve("src") } },
      server: { host: "127.0.0.1", port: 0 },
    },
  );
  await server.listen();
  url = `${server.resolvedUrls!.local[0]}src/client/components/RewoundTranscript.fixture.html`;
  browser = await chromium.launch({ headless: true });
});
afterAll(async () => {
  await browser?.close();
  if (server) await closeBrowserFixtureServer(server);
});
const viewports = [390, 1280].flatMap((width) =>
  (["light", "dark"] as const).map((colorScheme) => ({ width, colorScheme })),
);
for (const { width, colorScheme } of viewports) {
  test(`rewound rows appear in ${colorScheme} mode at ${width}px and keep direct deliveries`, async () => {
    const page = await browser.newPage({
      viewport: { width, height: 900 },
      hasTouch: width === 390,
      colorScheme,
    });
    page.setDefaultTimeout(5000);
    try {
      await page.goto(url);
      await top(page);
      const rewoundUserBubble = entry(page, "10").locator(userBubble);
      const userBounds = await rewoundUserBubble.boundingBox();
      await activate(page, "rewind");
      await top(page);
      expect(await rewoundUserBubble.boundingBox()).toEqual(userBounds);
      expect(await edge(rewoundUserBubble, "--color-link")).toEqual({
        enabled: true,
        sides: [1, 0],
        colorMatches: true,
      });
      const rewoundReplyBubble = entry(page, "11").locator(replyBubble);
      expect(await edge(rewoundReplyBubble)).toEqual({
        enabled: true,
        sides: [0, 1],
        colorMatches: true,
      });
      expect(await edge(entry(page, "11").locator(".tool-call"), "--color-info")).toEqual({
        enabled: true,
        sides: [0, 0],
        colorMatches: true,
      });
      expect((await edge(entry(page, "8").locator(userBubble))).enabled).toBe(false);
      expect((await edge(entry(page, "9").locator(replyBubble))).enabled).toBe(false);
      if (width === 1280) {
        const copy = rewoundReplyBubble.getByRole("button", { name: "Copy reply as markdown" });
        const bubble = (await rewoundReplyBubble.boundingBox())!;
        const right = Math.round(bubble.x + bubble.width);
        const y = Math.round(bubble.y);
        const before = await page.screenshot();
        const topEdge = await visibleEdge(
          before,
          [-1, 0, 1].map((dy) => ({
            left: right - 42,
            top: y + dy,
            width: 30,
            height: 1,
          })),
        );
        const rightEdge = await visibleEdge(
          before,
          [-2, -1, 0].map((dx) => ({
            left: right + dx,
            top: y + 10,
            width: 1,
            height: 30,
          })),
        );
        const idleBackground = await copy.evaluate(
          (button) => getComputedStyle(button).backgroundColor,
        );
        await copy.hover();
        expect(await copy.evaluate((button) => getComputedStyle(button).backgroundColor)).not.toBe(
          idleBackground,
        );
        const hovered = await page.screenshot();
        for (const { line, pattern, contrast } of [topEdge, rightEdge]) {
          expect(contrast).toBeGreaterThan(20);
          const lengths = pattern.match(/0+|1+/g)!.map((part) => part.length);
          expect(lengths).toContain(6);
          expect(lengths).toContain(3);
          const after = await streaks(hovered, line);
          expect(after.contrast).toBeGreaterThan(20);
          expect(after.pattern).toBe(pattern);
        }
        await copy.click({ trial: true });
        if (screenshots)
          await page.screenshot({ path: `${screenshots}/${width}-${colorScheme}-hover.png` });
        await page.mouse.move(0, 0);
      }
      expect(await entry(page, "9").getAttribute("class")).not.toContain(
        "transcript__item--rewound",
      );
      expect(await entry(page, "10").getAttribute("class")).toContain("transcript__item--rewound");
      expect(await entry(page, "11").getAttribute("class")).toContain("transcript__item--rewound");
      const link = entry(page, "11").getByRole("link", { name: "a link" });
      expect(await link.getAttribute("href")).toBe("https://example.com");
      expect(await entry(page, "11").evaluate((element) => getComputedStyle(element).opacity)).toBe(
        "0.78",
      );
      await link.focus();
      expect(await entry(page, "11").evaluate((element) => getComputedStyle(element).opacity)).toBe(
        "1",
      );
      await link.evaluate((element: HTMLElement) => element.blur());
      expect(await entry(page, "17").textContent()).toContain("Provider failed");
      expect(await edge(entry(page, "17").locator(replyBubble), "--color-error")).toEqual({
        enabled: true,
        sides: [0, 1],
        colorMatches: true,
      });
      expect(await page.locator('[data-entry-key="message:13"]').count()).toBe(0);
      expect(await page.locator('[data-entry-key="message:14"]').count()).toBe(0);
      expect(await entry(page, "15").textContent()).toContain("Rewind complete.");
      if (screenshots)
        await page.screenshot({ path: `${screenshots}/${width}-${colorScheme}-history.png` });
      await activate(page, "prepend");
      await top(page);
      await entry(page, "1").waitFor();
      expect(await entry(page, "1").getAttribute("class")).toContain("transcript__item--rewound");
      expect(await entry(page, "2").getAttribute("class")).toContain("transcript__item--rewound");
      expect(await entry(page, "3").getAttribute("class")).not.toContain(
        "transcript__item--rewound",
      );
      await page.locator(".transcript").evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      await entry(page, "21").waitFor();
      for (const id of ["20", "21"]) {
        expect(await entry(page, id).getAttribute("class")).not.toContain(
          "transcript__item--rewound",
        );
        expect((await edge(entry(page, id).locator(replyBubble))).enabled).toBe(false);
        expect(
          await entry(page, id).getByRole("button", { name: "Preview result.txt" }).isEnabled(),
        ).toBe(true);
      }
      expect(await entry(page, "19:1").getAttribute("class")).toContain(
        "transcript__item--rewound",
      );
      expect(await entry(page, "19:1").getByAltText("diagram").isVisible()).toBe(true);
      expect(await edge(entry(page, "19:2").locator(replyBubble))).toMatchObject({
        enabled: true,
        sides: [0, 1],
      });
      expect(
        await entry(page, "19:2").getByRole("button", { name: "Preview result.txt" }).isEnabled(),
      ).toBe(true);
      expect(await entry(page, "23").getAttribute("class")).not.toContain(
        "transcript__item--rewound",
      );
      expect(await entry(page, "25").textContent()).toContain("Current error");
      expect(await entry(page, "25").getAttribute("class")).not.toContain(
        "transcript__item--rewound",
      );
      if (screenshots)
        await page.screenshot({ path: `${screenshots}/${width}-${colorScheme}-direct.png` });
      await page.reload();
      await top(page);
      await entry(page, "10").waitFor();
      expect(await entry(page, "10").getAttribute("class")).toContain("transcript__item--rewound");
      await activate(page, "heal");
      expect(await entry(page, "10").getAttribute("class")).not.toContain(
        "transcript__item--rewound",
      );
    } finally {
      await page.close();
    }
  });
}

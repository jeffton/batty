// @vitest-environment node
import path from "node:path";
import { mkdir } from "node:fs/promises";
import vue from "@vitejs/plugin-vue";
import { chromium, type Browser, type Locator, type Page } from "patchright";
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
const outline = (surface: Locator, color: string, pseudo?: "::before") =>
  surface.evaluate(
    (element, { color, pseudo }) => {
      const style = getComputedStyle(element, pseudo);
      return {
        style: style.outlineStyle,
        colorMatches: style.outlineColor === style.getPropertyValue(color).trim(),
      };
    },
    { color, pseudo },
  );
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
      expect(await outline(rewoundUserBubble, "--color-link", "::before")).toEqual({
        style: "dashed",
        colorMatches: true,
      });
      expect(
        await outline(entry(page, "11").locator(replyBubble), "--color-text-muted", "::before"),
      ).toEqual({ style: "dashed", colorMatches: true });
      expect(await outline(entry(page, "11").locator(".tool-call"), "--color-info")).toEqual({
        style: "dashed",
        colorMatches: true,
      });
      expect(
        await outline(entry(page, "8").locator(userBubble), "--color-link", "::before"),
      ).toMatchObject({ style: "none" });
      expect(
        await outline(entry(page, "9").locator(replyBubble), "--color-text-muted", "::before"),
      ).toMatchObject({ style: "none" });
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
      expect(
        await outline(entry(page, "17").locator(replyBubble), "--color-error", "::before"),
      ).toEqual({ style: "dashed", colorMatches: true });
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
        expect(
          await outline(entry(page, id).locator(replyBubble), "--color-text-muted", "::before"),
        ).toMatchObject({ style: "none" });
        expect(
          await entry(page, id).getByRole("button", { name: "Preview result.txt" }).isEnabled(),
        ).toBe(true);
      }
      expect(await entry(page, "19:1").getAttribute("class")).toContain(
        "transcript__item--rewound",
      );
      expect(await entry(page, "19:1").getByAltText("diagram").isVisible()).toBe(true);
      expect(
        await outline(entry(page, "19:2").locator(replyBubble), "--color-text-muted", "::before"),
      ).toEqual({ style: "dashed", colorMatches: true });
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

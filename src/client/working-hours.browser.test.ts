// @vitest-environment node
import path from "node:path";
import { battyIcons } from "../../scripts/batty-icons";
import vue from "@vitejs/plugin-vue";
import { chromium, type Browser, type Page } from "playwright-core";
import type { ViteDevServer } from "vite";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { closeBrowserFixtureServer, createBrowserFixtureServer } from "./test/browser-fixture";

let server: ViteDevServer;
let browser: Browser;
let url: string;
beforeAll(async () => {
  server = await createBrowserFixtureServer("index.html", {
    plugins: [vue(), battyIcons()],
    define: { __BATTY_BUILD_ID__: JSON.stringify("dev") },
    resolve: { alias: { "@": path.resolve("src") } },
    server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  url = server.resolvedUrls!.local[0]!;
  browser = await chromium.launch({ headless: true });
}, 30_000);
afterAll(async () => {
  await browser?.close();
  if (server) await closeBrowserFixtureServer(server);
});

async function wakeFrame(page: Page, time: number) {
  return page.locator(".working-hours-rest").evaluate((rest, time) => {
    for (const animation of rest.getAnimations({ subtree: true })) {
      if (!(animation instanceof CSSAnimation)) continue;
      animation.pause();
      animation.currentTime = time;
    }
    const eyes = [...rest.querySelectorAll(".working-hours-eye")].map((image) =>
      parseFloat(getComputedStyle(image).clipPath.split(" ")[1]!),
    );
    const z = [...rest.querySelectorAll(".working-hours-zzz span")].map((letter) =>
      Number(getComputedStyle(letter).opacity),
    );
    return { eyes, z, opacity: Number(getComputedStyle(rest).opacity) };
  }, time);
}

for (const [name, viewport] of [
  ["desktop", { width: 1100, height: 700 }],
  ["mobile", { width: 390, height: 700 }],
] as const) {
  test(`real ${name} app hides startup, supports temporary override, and rechecks after reload/resume`, async () => {
    const context = await browser.newContext({
      viewport,
      isMobile: name === "mobile",
      hasTouch: name === "mobile",
    });
    const page = await context.newPage();
    const appearance =
      name === "desktop"
        ? { assistantName: "Batty", color: "neutral", costume: "none" }
        : { assistantName: "cLawd", color: "amber", costume: "top-hat" };
    const heading = page.getByRole("heading", {
      name: `${appearance.assistantName} is sleeping`,
      exact: true,
    });
    const wake = page.getByRole("button", { name: "Wake up it's important", exact: true });
    try {
      await page.clock.install({ time: new Date("2026-11-16T19:00:00Z") });
      let finish!: () => void;
      const delayed = new Promise<void>((resolve) => {
        finish = resolve;
      });
      await page.route("**/api/bootstrap", async (route) => {
        await delayed;
        await route.fulfill({
          json: {
            authenticated: false,
            auth: {
              passkeyCount: 0,
              passkeyLoginAvailable: false,
              registrationOpen: false,
              setupRequired: false,
            },
            providerAuth: { providers: [] },
            models: [],
            workspaces: [],
            settings: {
              braveSearchConfigured: false,
              appearance,
              workingHours: {
                timeZone: "Europe/Stockholm",
                days: [1, 2, 3, 4, 5],
                start: "09:00",
                end: "17:00",
              },
            },
          },
        });
      });
      await page.addInitScript(() => {
        (window as any).routedUiSeen = false;
        new MutationObserver(() => {
          if (document.querySelector(".login-view, .chat-view"))
            (window as any).routedUiSeen = true;
        }).observe(document, { childList: true, subtree: true });
      });
      await page.goto(url);
      await page.getByRole("status", { name: "Booting Batty" }).locator(".spinner").waitFor();
      expect(await page.locator(".login-view").count()).toBe(0);
      finish();
      await heading.waitFor();
      expect(await page.evaluate(() => (window as any).routedUiSeen)).toBe(false);
      expect(await page.getByRole("heading").count()).toBe(1);
      expect(await page.locator(".working-hours-rest p").count()).toBe(0);
      expect(await page.getByRole("button").count()).toBe(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      const logo = page.locator(".working-hours-logo");
      await logo.evaluate((image: HTMLImageElement) => image.decode());
      expect(await logo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(512);
      const eyes = page.locator(".working-hours-eye");
      await eyes.evaluateAll((images: HTMLImageElement[]) =>
        Promise.all(images.map((i) => i.decode())),
      );
      expect(await eyes.first().getAttribute("src")).toContain(
        name === "mobile" ? "amber-top-hat" : "neutral-none",
      );
      expect(await wakeFrame(page, 0)).toEqual({ eyes: [0, 0], z: [1, 1, 1], opacity: 1 });
      await page.screenshot({ path: `/var/tmp/batty-working-hours-${name}.png` });
      await page.emulateMedia({ colorScheme: "dark" });
      await page.screenshot({ path: `/var/tmp/batty-working-hours-${name}-dark.png` });
      if (name === "desktop") {
        await wake.hover();
        await page.screenshot({ path: "/var/tmp/batty-working-hours-desktop-dark-hover.png" });
        await wake.dblclick();
      } else {
        await wake.tap();
      }
      expect(await wake.isDisabled()).toBe(true);
      const blink = await wakeFrame(page, 600);
      expect(blink.eyes.every((radius) => radius > 0)).toBe(true);
      expect((await wakeFrame(page, 900)).eyes).toEqual([0, 0]);
      const open = await wakeFrame(page, 1500);
      expect(open.eyes.every((radius, i) => radius > blink.eyes[i]!)).toBe(true);
      expect(open.z).toEqual([0, 0, 0]);
      expect((await wakeFrame(page, 2000)).opacity).toBe(1);
      const fade = await wakeFrame(page, 2100);
      expect(fade.opacity).toBeGreaterThan(0);
      expect(fade.opacity).toBeLessThan(1);
      expect(await page.evaluate(() => (window as any).routedUiSeen)).toBe(false);
      await wakeFrame(page, 2200);
      await page.getByRole("button", { name: "Sign in with passkey" }).waitFor();
      await page.reload();
      await heading.waitFor();
      expect(await page.locator(".login-view").count()).toBe(0);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await wake.press("Enter");
      expect(await heading.count()).toBe(0);
      await page.getByRole("button", { name: "Sign in with passkey" }).waitFor();
      await page.clock.setSystemTime(new Date("2026-11-16T23:00:00Z"));
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await heading.waitFor();
      await page.clock.setSystemTime(new Date("2026-11-17T08:00:00Z"));
      await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
      await page.getByRole("button", { name: "Sign in with passkey" }).waitFor();
      await page.clock.setSystemTime(new Date("2026-11-17T15:59:59Z"));
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await page.clock.runFor(1000);
      await heading.waitFor();
      expect(await page.locator(".login-view").count()).toBe(0);
    } finally {
      await context.close();
    }
  });
}

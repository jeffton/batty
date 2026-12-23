// @vitest-environment node
import path from "node:path";
import { battyIcons } from "../../scripts/batty-icons";
import vue from "@vitejs/plugin-vue";
import { chromium, webkit, type Browser, type Page } from "playwright-core";
import { fixtureOperation } from "./test/socket-fixture";
import type { WellbeingCommand, WellbeingStatus } from "../shared/wellbeing";
import type { ViteDevServer } from "vite";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { createDevBrowserServer } from "./test/browser-fixture";

let server: ViteDevServer;
let browser: Browser;
let url: string;
beforeAll(async () => {
  server = await createDevBrowserServer("index.html", {
    plugins: [vue(), battyIcons()],
    define: { __BATTY_BUILD_ID__: JSON.stringify("dev") },
    resolve: { alias: { "@": path.resolve("src") } },
    server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  url = server.resolvedUrls!.local[0]!;
  browser = process.env.BATTY_WEBKIT_BINARY
    ? await webkit.launch({ headless: true, executablePath: process.env.BATTY_WEBKIT_BINARY })
    : await chromium.launch({ headless: true });
}, 30_000);
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

async function expectLandscapeRestFits(page: Page, screen: string) {
  const panel = page.locator(screen);
  for (const selector of [".rest-art", "button"]) {
    const bounds = (await panel.locator(selector).boundingBox())!;
    expect(bounds.y).toBeGreaterThanOrEqual(0);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(page.viewportSize()!.height);
  }
  expect(await panel.evaluate((element) => element.scrollHeight <= innerHeight)).toBe(true);
}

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
      await page.getByText("Agents keep working.").waitFor();
      await page.getByText("Back at 9:00 tomorrow").waitFor();
      expect(await page.getByText(/^Notifications/).count()).toBe(0);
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
      if (process.env.BATTY_UI_SCREENSHOTS === "1")
        await page.screenshot({ path: `/var/tmp/batty-working-hours-${name}.png` });
      await page.emulateMedia({ colorScheme: "dark" });
      if (process.env.BATTY_UI_SCREENSHOTS === "1")
        await page.screenshot({ path: `/var/tmp/batty-working-hours-${name}-dark.png` });
      if (name === "desktop") {
        await wake.hover();
        if (process.env.BATTY_UI_SCREENSHOTS === "1")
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

test("real app passes from the Friday break to sleep, then opens on Monday", async () => {
  const page = await browser.newPage({
    viewport: { width: 390, height: 800 },
    timezoneId: "America/Los_Angeles",
    locale: "en-US",
    reducedMotion: "reduce",
  });
  const friday = Date.parse("2026-11-20T21:48:00Z");
  const closing = Date.parse("2026-11-20T21:50:00Z");
  let status: WellbeingStatus = {
    serverNow: friday,
    revision: 1,
    breakUntil: 0,
    nudgeUntil: 0,
    notificationsEnabled: true,
    queued: 0,
    workingHours: {
      timeZone: "Europe/Stockholm",
      days: [1, 2, 3, 4, 5],
      start: "06:00",
      end: "22:50",
    },
  };
  const commands: WellbeingCommand[] = [];
  const capture = async (label: string) => {
    if (process.env.BATTY_BREAK_CAPTURE_DIR)
      await page.screenshot({
        path: path.join(process.env.BATTY_BREAK_CAPTURE_DIR, `${label}.png`),
      });
  };
  try {
    await page.clock.install({ time: friday });
    await page.route("**/api/bootstrap", (route) =>
      route.fulfill({
        json: {
          authenticated: true,
          cacheScope: "break-fixture",
          draftScope: "break-fixture",
          cacheExpiresAt: friday + 60_000,
          settings: {
            appearance: { assistantName: "Batty", color: "neutral", costume: "none" },
            braveSearchConfigured: false,
            memoryModel: "fixture/test",
            memoryReasoning: "medium",
            memoryLanguage: "English",
          },
          wellbeing: status,
          models: [{ id: "fixture/test", label: "Test", provider: "fixture", reasoning: true }],
          workspaces: [],
          auth: {},
          providerAuth: { providers: [] },
        },
      }),
    );
    const session = {
      id: "1",
      sessionId: "1",
      streamId: "fixture",
      revision: 1,
      messages: [],
      totalMessageCount: 0,
      activeTools: [],
      queuedPrompts: [],
    };
    await fixtureOperation(server, page, "session.get", () => ({ value: session }));
    await fixtureOperation(server, page, "session.watch", () => ({
      value: undefined,
      events: new ReadableStream({
        start(controller) {
          controller.enqueue({
            type: "reset",
            state: session,
            streamId: session.streamId,
            revision: 1,
          });
        },
      }),
    }));
    await fixtureOperation(server, page, "settings.wellbeing", (input) => {
      commands.push(input);
      status = { ...status, revision: 2, breakUntil: closing };
      return { value: status };
    });
    await page.goto(url);
    const wellbeing = page.getByRole("button", { name: "Wellbeing", exact: true });
    await wellbeing.click();
    const until = page.getByRole("button", { name: "Until 6:00 Monday" });
    await until.waitFor();
    await capture("until-monday");
    await until.click();
    await page.getByText("Back at 6:00 Monday").waitFor();
    await page.setViewportSize({ width: 568, height: 320 });
    await expectLandscapeRestFits(page, ".break-screen");
    expect(commands).toEqual([{ action: "restOfDay" }]);
    await capture("break");

    const sleeping = page.getByRole("heading", { name: "Batty is sleeping" });
    await page.clock.pauseAt(closing);
    await sleeping.waitFor();
    expect(await page.locator(".break-screen").count()).toBe(0);
    await page.getByText("Back at 6:00 Monday").waitFor();
    await page.getByText(/Notifications will wait until you’re back/).waitFor();
    await expectLandscapeRestFits(page, ".working-hours-rest");
    await capture("sleeping");
    status = { ...status, serverNow: closing, revision: 3, breakUntil: 0 };
    await page.clock.resume();
    await page.reload();
    await sleeping.waitFor();
    await page.getByRole("button", { name: "Wake up it's important" }).click();
    await wellbeing.waitFor();
    expect(await page.locator(".break-screen").count()).toBe(0);
    await page.clock.setSystemTime(new Date("2026-11-21T00:00:00Z"));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await sleeping.waitFor();
    await page.clock.setSystemTime(new Date("2026-11-23T05:00:00Z"));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await wellbeing.waitFor();
    expect(await page.locator(".break-screen").count()).toBe(0);
    expect(commands).toHaveLength(1);

    // In March Stockholm changes offset between the same Friday closing and Monday opening.
    // The global break continues another 30 minutes after opening on the authenticated device.
    const springClosing = Date.parse("2026-03-27T21:50:00Z");
    status = {
      ...status,
      revision: 4,
      serverNow: springClosing,
      notificationsEnabled: false,
      breakUntil: Date.parse("2026-03-30T04:30:00Z"),
    };
    await page.clock.setSystemTime(springClosing);
    await page.reload();
    await sleeping.waitFor();
    await page.getByText("Notifications are off.").waitFor();
    await page.getByText("Back at 6:30 Monday").waitFor();
    await page.clock.setSystemTime(new Date("2026-03-30T04:00:00Z"));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    const breakDialog = page.getByRole("dialog", { name: /is taking a break/ });
    await breakDialog.getByText("Back at 6:30").waitFor();
    await breakDialog.getByText("Notifications are off.").waitFor();

    const offHours = Date.parse("2026-03-30T03:00:00Z");
    status = {
      ...status,
      revision: 5,
      serverNow: offHours,
      workingHours: undefined,
      breakUntil: offHours + 5 * 60_000,
    };
    await page.clock.setSystemTime(offHours);
    await page.reload();
    await breakDialog.getByText("Back at 08:05 PM").waitFor();
    expect(await sleeping.count()).toBe(0);
  } finally {
    await page.close();
  }
});

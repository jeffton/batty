// @vitest-environment node
import path from "node:path";
import vue from "@vitejs/plugin-vue";
import { battyIcons } from "../../../scripts/batty-icons";
import { chromium, webkit, type Browser } from "playwright-core";
import type { ViteDevServer } from "vite";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { closeBrowserFixtureServer, createBrowserFixtureServer } from "../test/browser-fixture";
import { fixtureOperation } from "../test/socket-fixture";
import type { WellbeingCommand, WellbeingStatus } from "../../shared/wellbeing";

let server: ViteDevServer;
let browser: Browser;
let url: string;

beforeAll(async () => {
  server = await createBrowserFixtureServer("src/client/components/Wellbeing.fixture.html", {
    plugins: [vue(), battyIcons()],
    define: { __BATTY_BUILD_ID__: JSON.stringify("dev") },
    resolve: { alias: { "@": path.resolve("src") } },
    server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  url = `${server.resolvedUrls!.local[0]}src/client/components/Wellbeing.fixture.html`;
  browser = process.env.BATTY_WEBKIT_BINARY
    ? await webkit.launch({ headless: true, executablePath: process.env.BATTY_WEBKIT_BINARY })
    : await chromium.launch({ headless: true });
}, 30_000);

afterAll(async () => {
  await browser?.close();
  if (server) await closeBrowserFixtureServer(server);
});

test("narrow header, reminder, working hours and pause preserve the draft", async () => {
  const page = await browser.newPage({
    viewport: { width: 320, height: 700 },
    reducedMotion: "reduce",
  });
  const commands: WellbeingCommand[] = [];
  let status: WellbeingStatus = {
    serverNow: Date.now(),
    revision: 1,
    breakUntil: 0,
    nudgeUntil: Date.now() + 600000,
    notificationsEnabled: true,
    queued: 7,
    workingHours: {
      timeZone: "Europe/Stockholm",
      days: [1, 2, 3, 4, 5],
      start: "06:00",
      end: "22:50",
    },
  };
  try {
    await fixtureOperation(server, page, "settings.wellbeing", (input) => {
      const command = input as WellbeingCommand;
      commands.push(command);
      status = { ...status, serverNow: Date.now(), revision: status.revision + 1 };
      if (command.action === "hours") status.workingHours = command.schedule ?? undefined;
      if (command.action === "start") {
        status.breakUntil = Date.now() + command.minutes * 60000;
        status.nudgeUntil = 0;
      }
      if (command.action === "resume") status.breakUntil = 0;
      if (command.action === "dismiss") status.nudgeUntil = 0;
      return { value: status };
    });
    await page.goto(url);
    const draft = page.locator(".composer textarea");
    await draft.fill("A draft that must survive");
    await page.getByText("Time for a break?").waitFor();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    const trigger = page.getByRole("button", { name: "Wellbeing", exact: true });
    const bounds = await trigger.boundingBox();
    expect(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 320).toBe(true);
    const nudge = page.getByText("Time for a break?");
    const nudgeBounds = await nudge.boundingBox();
    expect(nudgeBounds && nudgeBounds.x >= 0 && nudgeBounds.x + nudgeBounds.width <= 320).toBe(
      true,
    );
    for (const name of ["Take a 5 minute break", "Dismiss break reminder"]) {
      const button = page.getByRole("button", { name });
      const rect = await button.boundingBox();
      expect(rect && rect.x >= 0 && rect.x + rect.width <= 320).toBe(true);
    }
    await page.getByRole("button", { name: "Dismiss break reminder" }).click();
    await nudge.waitFor({ state: "hidden" });
    expect(commands[0]).toEqual({ action: "dismiss" });
    await trigger.click();
    const menu = page.getByRole("dialog", { name: "Wellbeing" });
    expect(await menu.innerText()).not.toContain("All devices");
    const notifications = menu.getByRole("switch", { name: "Notifications on all devices" });
    expect(await notifications.innerText()).toBe("Notifications");
    expect(await notifications.isChecked()).toBe(true);
    await menu.getByRole("button", { name: /Working hours/ }).click();
    expect(await menu.innerText()).not.toContain("Time zone");
    expect(await menu.getByRole("switch", { name: "Use working hours" }).isChecked()).toBe(true);
    await menu.getByLabel("Until").fill("21:45");
    await menu.getByRole("button", { name: "Saturday" }).click();
    await menu.getByRole("button", { name: "Save" }).click();
    await expect.poll(() => commands.length).toBe(2);
    expect(commands[1]).toEqual({
      action: "hours",
      schedule: {
        timeZone: "Europe/Stockholm",
        days: [1, 2, 3, 4, 5, 6],
        start: "06:00",
        end: "21:45",
      },
    });
    await menu.getByText("06:00 – 21:45").waitFor();
    expect(await draft.inputValue()).toBe("A draft that must survive");
    await menu.getByRole("button", { name: "Pause for 10 minutes" }).click();
    const dialog = page.getByRole("dialog", { name: /is taking a break/ });
    await dialog.waitFor();
    expect(commands[2]).toEqual({ action: "start", minutes: 10 });
    await dialog.getByText(/^Back at /).waitFor();
    const deadline = status.breakUntil;
    await dialog.getByRole("button", { name: "End break it’s urgent" }).click();
    await dialog.waitFor({ state: "hidden" });
    expect(commands[3]).toEqual({ action: "resume", breakUntil: deadline });
    expect(await draft.inputValue()).toBe("A draft that must survive");
  } finally {
    await page.close();
  }
});

test.each(
  [320, 390, 1100].flatMap((width) =>
    (["light", "dark"] as const).map((colorScheme) => ({ width, colorScheme })),
  ),
)(
  "break reminder points to Wellbeing at $width px ($colorScheme)",
  async ({ width, colorScheme }) => {
    const wrapped = width === 390;
    const page = await browser.newPage({
      viewport: { width, height: 800 },
      colorScheme,
      reducedMotion: "reduce",
      hasTouch: width < 400,
    });
    const commands: WellbeingCommand[] = [];
    const now = new Date("2026-11-16T15:00:00Z");
    try {
      await fixtureOperation(server, page, "settings.wellbeing", (input) => {
        commands.push(input as WellbeingCommand);
        return {
          value: {
            serverNow: now.getTime(),
            revision: 2,
            breakUntil: now.getTime() + 300_000,
            nudgeUntil: 0,
            notificationsEnabled: true,
            queued: 0,
          } satisfies WellbeingStatus,
        };
      });
      await page.clock.setFixedTime(now);
      await page.goto(url);
      const header = page.locator("header.header");
      if (wrapped) await page.addStyleTag({ content: ".header { width: 330px; }" });
      const bubble = header.locator(".bubble");
      const trigger = header.getByRole("button", { name: "Wellbeing", exact: true });
      const action = bubble.getByRole("button", { name: "Take a 5 minute break" });
      await action.waitFor();
      await page.evaluate(() => document.fonts.ready);
      if (process.env.BATTY_NUDGE_SCREENSHOTS) {
        if (width === 1100) await action.hover();
        await header.screenshot({
          path: `${process.env.BATTY_NUDGE_SCREENSHOTS}/${process.env.BATTY_WEBKIT_BINARY ? "webkit" : "chromium"}-${width}-${colorScheme}.png`,
        });
      }

      const pointer = await bubble.evaluate((element) => {
        const bubble = element.getBoundingClientRect();
        const tail = getComputedStyle(element, "::before");
        const base = bubble.bottom - parseFloat(tail.bottom);
        return {
          center: bubble.right - parseFloat(tail.right) - parseFloat(tail.width) / 2,
          top: base - parseFloat(tail.height),
          base,
          surface: bubble.top,
          background: tail.backgroundColor,
          bubbleColor: getComputedStyle(element).backgroundColor,
        };
      });
      const [palm, button, first, expanded] = await Promise.all([
        trigger.boundingBox(),
        action.boundingBox(),
        header.getByRole("button", { name: "Settings" }).boundingBox(),
        header.boundingBox(),
      ]);
      expect(palm!.y > first!.y).toBe(wrapped);
      expect(pointer.center).toBeCloseTo(palm!.x + palm!.width / 2, 0);
      expect(pointer.top).toBeGreaterThan(palm!.y + palm!.height);
      expect(pointer.base).toBeCloseTo(pointer.surface);
      expect(pointer.base).toBeLessThanOrEqual(button!.y);
      expect(pointer.background).toBe(pointer.bubbleColor);
      expect(button!.height).toBeGreaterThanOrEqual(44);
      const dismiss = await bubble
        .getByRole("button", { name: "Dismiss break reminder" })
        .boundingBox();
      expect(dismiss!.width).toBeGreaterThanOrEqual(44);
      expect(dismiss!.height).toBeGreaterThanOrEqual(44);
      expect(dismiss!.x + dismiss!.width).toBeLessThanOrEqual(width);

      await action.focus();
      await action.press("Enter");
      await page.getByRole("dialog", { name: /is taking a break/ }).waitFor();
      expect(commands).toEqual([{ action: "start", minutes: 5 }]);
      expect((await header.boundingBox())!.height).toBeLessThan(expanded!.height);
    } finally {
      await page.close();
    }
  },
);

test.each([320, 375, 390, 768, 1100])(
  "working hours controls fit and keep the hidden zone at %i pixels",
  async (width) => {
    const page = await browser.newPage({
      viewport: { width, height: 800 },
      reducedMotion: "reduce",
      timezoneId: "America/Los_Angeles",
    });
    const original = {
      timeZone: "America/New_York",
      days: [1, 2, 3, 4, 5],
      start: "06:00",
      end: "22:50",
    };
    let status: WellbeingStatus = {
      serverNow: Date.now(),
      revision: 1,
      breakUntil: 0,
      nudgeUntil: 0,
      notificationsEnabled: true,
      queued: 0,
      workingHours: original,
    };
    try {
      await fixtureOperation(server, page, "settings.wellbeing", (input) => {
        const command = input as WellbeingCommand;
        status = {
          ...status,
          revision: status.revision + 1,
          serverNow: Date.parse("2026-11-16T17:00:00Z"),
        };
        if (command.action === "hours") {
          if (!command.schedule) status.savedWorkingHours = status.workingHours;
          status.workingHours = command.schedule ?? undefined;
        }
        return { value: status };
      });
      await page.clock.setFixedTime(new Date("2026-11-16T17:00:00Z"));
      await page.goto(`${url}?zone=America/New_York`);
      await page.getByRole("button", { name: "Wellbeing", exact: true }).click();
      const menu = page.getByRole("dialog", { name: "Wellbeing" });
      expect(await menu.innerText()).not.toContain("All devices");
      await menu.getByRole("button", { name: "Until 6:00 tomorrow" }).waitFor();
      const bounds = await menu.boundingBox();
      const choices = await menu.locator(".durations button").evaluateAll((buttons) =>
        buttons.map((button) => {
          const { x, right, height } = button.getBoundingClientRect();
          return { x, right, height, text: button.textContent!.trim() };
        }),
      );
      expect(choices.map((choice) => choice.text)).toEqual([
        "5 min",
        "10 min",
        "15 min",
        "30 min",
        "1 h",
        "2 h",
        "4 h",
        "8 h",
        "Until 6:00 tomorrow",
      ]);
      for (const choice of choices) {
        expect(choice.x).toBeGreaterThanOrEqual(bounds!.x);
        expect(choice.right).toBeLessThanOrEqual(bounds!.x + bounds!.width);
        expect(choice.height).toBeGreaterThanOrEqual(44);
      }
      if (process.env.BATTY_SCREENSHOTS)
        await page.screenshot({
          path: `/tmp/batty-breaks-${process.env.BATTY_WEBKIT_BINARY ? "webkit" : "chromium"}-${width}.png`,
        });
      await menu.getByRole("button", { name: /Working hours/ }).click();
      const from = menu.getByLabel("From");
      const until = menu.getByLabel("Until");
      const switcher = menu.getByRole("switch", { name: "Use working hours" });
      expect(await switcher.isChecked()).toBe(true);
      expect(await menu.innerText()).not.toMatch(/Time zone|New_York/);
      const [a, b, m] = await Promise.all([
        from.boundingBox(),
        until.boundingBox(),
        menu.boundingBox(),
      ]);
      expect(a!.x).toBeGreaterThanOrEqual(m!.x);
      expect(b!.x + b!.width).toBeLessThanOrEqual(m!.x + m!.width);
      expect(b!.x - a!.x - a!.width).toBeGreaterThanOrEqual(8);
      expect(Math.abs(a!.width - b!.width)).toBeLessThan(1);
      expect(await from.inputValue()).toBe("06:00");
      expect(await until.inputValue()).toBe("22:50");
      if (process.env.BATTY_SCREENSHOTS)
        await page.screenshot({
          path: `/tmp/batty-hours-${process.env.BATTY_WEBKIT_BINARY ? "webkit" : "chromium"}-${width}.png`,
        });
      await until.fill("21:45");
      await menu.getByRole("button", { name: "Save" }).click();
      await expect.poll(() => status.workingHours).toEqual({ ...original, end: "21:45" });
      await menu.getByRole("button", { name: /Working hours/ }).click();
      await switcher.uncheck();
      await menu.getByRole("button", { name: "Save" }).click();
      await expect.poll(() => status.workingHours).toBeUndefined();
      await menu.getByText("Off", { exact: true }).waitFor();
      expect(await menu.getByRole("button", { name: /^Until \d/ }).count()).toBe(0);
      await menu.getByRole("button", { name: /Working hours/ }).click();
      await switcher.check();
      expect(await until.inputValue()).toBe("21:45");
      await menu.getByRole("button", { name: "Save" }).click();
      await expect.poll(() => status.workingHours).toEqual({ ...original, end: "21:45" });
      await menu.getByRole("button", { name: "Until 6:00 tomorrow" }).waitFor();
    } finally {
      await page.close();
    }
  },
  30_000,
);

test("the return time is the same on the button and break screen, not the current shift’s closing time", async () => {
  const page = await browser.newPage({
    viewport: { width: 390, height: 800 },
    reducedMotion: "reduce",
  });
  const commands: WellbeingCommand[] = [];
  let status: WellbeingStatus = {
    serverNow: Date.parse("2026-11-16T15:00:00Z"),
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
  try {
    await fixtureOperation(server, page, "settings.wellbeing", (input) => {
      const command = input as WellbeingCommand;
      commands.push(command);
      status = { ...status, revision: status.revision + 1 };
      if (command.action === "restOfDay") status.breakUntil = Date.parse("2026-11-16T21:50:00Z");
      if (command.action === "start")
        status.breakUntil = status.serverNow + command.minutes * 60_000;
      if (command.action === "resume") status.breakUntil = 0;
      return { value: status };
    });
    await page.clock.setFixedTime(new Date("2026-11-16T15:00:00Z"));
    await page.goto(url);
    await page.getByRole("button", { name: "Wellbeing", exact: true }).click();
    const menu = page.getByRole("dialog", { name: "Wellbeing" });
    await menu.getByRole("button", { name: "Until 6:00 tomorrow" }).click();
    const dialog = page.getByRole("dialog", { name: /is taking a break/ });
    await dialog.waitFor();
    expect(commands[0]).toEqual({ action: "restOfDay" });
    expect(await dialog.innerText()).toContain("Notifications will wait until working hours.");
    await dialog.getByText("Back at 6:00 tomorrow").waitFor();
    await dialog.getByRole("button", { name: "End break it’s urgent" }).click();
    await dialog.waitFor({ state: "hidden" });

    await page.getByRole("button", { name: "Wellbeing", exact: true }).click();
    await menu.getByRole("button", { name: "Pause for 5 minutes" }).click();
    await dialog.getByText("Back at 16:05").waitFor();
    await dialog.getByRole("button", { name: "End break it’s urgent" }).click();
    await dialog.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "Wellbeing", exact: true }).click();
    await menu.getByRole("button", { name: "Pause for 8 hours" }).click();
    await dialog.getByText("Back at 6:00 tomorrow").waitFor();
    expect(status.breakUntil).toBe(Date.parse("2026-11-16T23:00:00Z"));
    await dialog.getByRole("button", { name: "End break it’s urgent" }).click();
    await dialog.waitFor({ state: "hidden" });

    // Outside working hours (23:00 CET): only fixed durations are offered.
    await page.clock.setFixedTime(new Date("2026-11-16T22:00:00Z"));
    status = {
      ...status,
      serverNow: Date.parse("2026-11-16T22:00:00Z"),
      revision: status.revision + 1,
    };
    await page.goto(url);
    await page.getByRole("button", { name: "Wellbeing", exact: true }).click();
    expect(await menu.getByRole("button", { name: /^Until \d/ }).count()).toBe(0);
    expect(await menu.locator(".durations button").count()).toBe(8);
  } finally {
    await page.close();
  }
});

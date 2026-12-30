import { fixtureOperation } from "../test/socket-fixture";
import { RpcError } from "../../shared/rpc";
// @vitest-environment node
import { battyIcons } from "../../../scripts/batty-icons";
import { DEFAULT_APPEARANCE } from "../../shared/appearance";
import { manifest } from "../../server/app-shell";
import fs from "node:fs/promises";
import { chromium, type Browser } from "playwright-core";
import type { ViteDevServer } from "vite";
import { createTestBrowserServer } from "../test/browser-fixture";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";

let server: ViteDevServer;
let browser: Browser;
let url: string;
const captureScreenshots = process.env.BATTY_UI_SCREENSHOTS === "1";
beforeAll(async () => {
  server = await createTestBrowserServer({ plugins: [battyIcons()] });
  await server.listen();
  url = `${server.resolvedUrls!.local[0]}src/client/components/SettingsPopover.fixture.html`;
  browser = await chromium.launch({ headless: true });
}, 30_000);
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

test("the assistant preview, toolbar and page icon follow costume and color on desktop and mobile", async () => {
  const page = await browser.newPage();
  const appearance = { ...DEFAULT_APPEARANCE };
  try {
    await fixtureOperation(server, page, "environment.list", () => ({ value: { names: [] } }));
    await fixtureOperation(server, page, "settings.appearance", (patch) => ({
      value: {
        appearance: Object.assign(appearance, patch),
        braveSearchConfigured: false,
        memoryModel: "fixture/memory",
        memoryReasoning: "high",
        memoryLanguage: "English",
        defaultModel: "model",
        defaultProvider: "fixture",
        defaultThinkingLevel: "medium",
      },
    }));
    await page.route("**/manifest.webmanifest", (route) =>
      route.fulfill({
        contentType: "application/manifest+json",
        json: manifest("/", appearance, "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"),
        headers: { "Cache-Control": "no-cache" },
      }),
    );
    const cdp = await page.context().newCDPSession(page);
    const installIcon = async () => {
      const result = await cdp.send("Page.getAppManifest");
      return JSON.parse(result.data!).icons.find(
        (icon: { purpose: string }) => icon.purpose === "maskable",
      ).src;
    };
    await page.goto(`${url}?shell`);
    expect(await installIcon()).toBe("/assets/batty/neutral-none-dock.png");
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const assistant = page.getByRole("textbox", { name: "Assistant name" });
    await assistant.fill("Roy");
    await assistant.press("Enter");
    await expect.poll(() => page.title()).toBe("Roy");
    const logo = page.locator(".header__brand img");
    for (const [width, colorScheme, color, costume, artwork] of [
      [390, "dark", "Neutral", "Roy", "neutral-roy"],
      [1100, "light", "Violet", "Squid", "violet-squid-v3"],
      [390, "light", "Teal", "Shades", "teal-shades"],
      [1100, "dark", "Blue", "Top hat", "blue-top-hat-v3"],
    ] as const) {
      await page.setViewportSize({ width, height: 855 });
      await page.emulateMedia({ colorScheme });
      await page.getByText(color, { exact: true }).click();
      await page.getByText(costume, { exact: true }).click();
      const stem = `/assets/batty/${artwork}`;
      await expect
        .poll(() => page.locator('link[rel="icon"]').getAttribute("href"))
        .toBe(stem + "-96.png");
      expect(await installIcon()).toBe(stem + "-dock.png");
      expect(await logo.getAttribute("src")).toBe(stem + "-96.png");
      expect(await logo.getAttribute("style")).toContain(stem + "-hdr.png");
      const previews = page.locator(".settings-popover__costumes img");
      expect(await previews.count()).toBe(5);
      await previews.evaluateAll(async (images) =>
        Promise.all(images.map((image) => (image as HTMLImageElement).decode())),
      );
      expect(
        await page
          .locator(".settings-popover__section[aria-label='Assistant settings']")
          .evaluate((element) => element.scrollWidth <= element.clientWidth),
      ).toBe(true);
      if (captureScreenshots) {
        await page.mouse.move(0, 0);
        await page.screenshot({ path: `tmp/ui-screenshots/assistant-${width}-${colorScheme}.png` });
      }
    }
    await page.getByText("Teal", { exact: true }).click();
    await expect.poll(installIcon).toBe("/assets/batty/teal-top-hat-v3-dock.png");
    await page.getByRole("radio", { name: "Top hat" }).focus();
    for (const costume of ["Squid", "Shades"]) {
      await page.keyboard.press("ArrowRight");
      await expect
        .poll(() => page.getByRole("button", { name: "Save assistant name" }).isEnabled())
        .toBe(true);
      expect(
        await page
          .getByRole("radio", { name: costume })
          .evaluate((el) => el === document.activeElement),
      ).toBe(true);
    }
    expect(await installIcon()).toBe("/assets/batty/teal-shades-dock.png");
    await page.getByRole("button", { name: "Close settings", exact: true }).click();
    await logo.evaluate((image) => (image as HTMLImageElement).decode());
  } finally {
    await page.close();
  }
});

test("Antigravity usage is streamed independently of opening the shared popover", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 850 } });
  const time = Date.parse("2026-12-01T10:00:00Z");
  let usageRequests = 0;
  let publish!: (usage: unknown) => void;
  try {
    await page.clock.setFixedTime(time);
    await fixtureOperation(server, page, "session.watch", async () => ({
      value: {},
      events: new ReadableStream({
        start(controller) {
          publish = (usage) => controller.enqueue({ type: "antigravity-usage", usage });
          publish({
            status: "available",
            groups: [
              {
                name: "Gemini Models",
                windows: [
                  { id: "g-5h", usedPercent: 30, windowSeconds: 18000, resetsAt: time + 9_000_000 },
                  {
                    id: "g-weekly",
                    usedPercent: 15,
                    windowSeconds: 604800,
                    resetsAt: time + 604_800_000,
                  },
                ],
              },
              {
                name: "Studio",
                windows: [
                  { id: "studio-5h", usedPercent: 0, windowSeconds: 18000, resetsAt: null },
                ],
              },
            ],
          });
        },
      }),
    }));
    await fixtureOperation(server, page, "environment.list", async () => ({
      value: { names: [] },
    }));
    await fixtureOperation(server, page, "settings.antigravity", async (input) => {
      const { enabled } = input as { enabled: boolean };
      publish({ status: enabled ? "signed-out" : "disabled" });
      return {
        value: {
          memoryLanguage: "English",
          antigravityEnabled: enabled,
          appearance: DEFAULT_APPEARANCE,
        },
      };
    });
    await fixtureOperation(server, page, "provider.antigravity-usage", async () => {
      usageRequests++;
      return { value: { status: "unavailable" } };
    });
    await page.goto(`${url}?shell&usage`);
    const usage = page.getByRole("button", { name: "Usage limits", exact: true });
    const details = page.locator(".usage-details:popover-open");
    await page.locator(".antigravity-usage__group").first().waitFor({ state: "attached" });
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 850 });
      await usage.click();
      expect(await details.getByText("OpenAI", { exact: true }).isVisible()).toBe(true);
      expect(
        await details.getByRole("heading", { name: "Gemini Models", exact: true }).count(),
      ).toBe(0);
      expect(await details.getByRole("heading", { name: "Studio", exact: true }).isVisible()).toBe(
        true,
      );
      expect(
        await details.getByText("5h: 70% remaining · 20% surplus", { exact: true }).isVisible(),
      ).toBe(true);
      expect(
        await details.getByText("7d: 85% remaining · 15% in deficit", { exact: true }).isVisible(),
      ).toBe(true);
      expect(await details.getByText("Resets in 2h 30m", { exact: true }).isVisible()).toBe(true);
      const untimed = details.locator(".antigravity-usage__group").last();
      expect(await untimed.getByText("5h: 100% remaining", { exact: true }).isVisible()).toBe(true);
      expect(await untimed.locator(".usage-details__reset").count()).toBe(0);
      const box = (await details.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      if (captureScreenshots) {
        await fs.mkdir("tmp/ui-screenshots", { recursive: true });
        await page.screenshot({ path: `tmp/ui-screenshots/antigravity-usage-${width}.png` });
      }
      await page.keyboard.press("Escape");
    }

    publish({
      status: "available",
      groups: [
        {
          name: "Gemini Models",
          windows: [
            { id: "g-5h", usedPercent: 50, windowSeconds: 18000, resetsAt: time + 9_000_000 },
          ],
        },
      ],
    });
    await usage.click();
    await details.getByText("5h: 50% remaining · On pace", { exact: true }).waitFor();
    await page.keyboard.press("Escape");

    await page.setViewportSize({ width: 390, height: 850 });
    const toggle = page.getByRole("switch", { name: "Antigravity CLI", exact: true });
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("tab", { name: "Auth", exact: true }).click();
    expect(await toggle.isChecked()).toBe(true);
    await toggle.click();
    await expect.poll(() => toggle.isEnabled()).toBe(true);
    expect(await toggle.isChecked()).toBe(false);
    expect(await page.locator(".antigravity-usage").count()).toBe(0);
    await toggle.click();
    await expect.poll(() => toggle.isEnabled()).toBe(true);
    expect(await toggle.isChecked()).toBe(true);
    await page.getByRole("button", { name: "Close settings", exact: true }).click();
    await usage.click();
    await details.getByText("Run agy on the Batty host to sign in.", { exact: true }).waitFor();
    expect(usageRequests).toBe(0);
  } finally {
    await page.close();
  }
});

test("mobile Main model presents the saved AGY choice as a base model and separate effort", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 850 } });
  const provider = "antigravity";
  const neon = `${provider}/gemini-4-neon`;
  const orchestrator = `${provider}/gemini-pro-orchestrator`;
  const requests: unknown[] = [];
  try {
    await fixtureOperation(server, page, "models.list", async () => ({
      value: {
        models: [
          {
            id: neon,
            label: "Gemini 4 Neon · Antigravity CLI",
            provider,
            supportsImages: true,
            thinkingLevels: ["low", "medium", "high", "xhigh"],
          },
          {
            id: orchestrator,
            label: "Orchestrator (Carbon) · Antigravity CLI",
            provider,
            supportsImages: true,
            thinkingLevels: [],
          },
        ],
        antigravityAliases: { "antigravity/old-variant": { id: neon, thinkingLevel: "high" } },
      },
    }));
    await fixtureOperation(server, page, "settings.default-model", async (input) => {
      requests.push(input);
      const { modelId, thinkingLevel } = input as { modelId: string; thinkingLevel: string };
      return {
        value: {
          memoryLanguage: "English",
          appearance: DEFAULT_APPEARANCE,
          antigravityEnabled: true,
          defaultProvider: provider,
          defaultModel: modelId.split("/")[1],
          defaultThinkingLevel: thinkingLevel,
        },
      };
    });
    await page.goto(`${url}?agy-model`);
    const main = page.getByRole("button", { name: "Choose main model and effort" });
    await expect.poll(() => main.innerText()).toBe("Gemini 4 Neon\nhigh");
    await main.click();
    const menu = page.locator("#settings-default-model-popover:popover-open");
    await menu.getByRole("button", { name: "Gemini 4 Neon antigravity" }).waitFor();
    expect(
      (await menu.locator(".thinking-picker button").allTextContents()).map((label) =>
        label.trim(),
      ),
    ).toEqual(["Low", "Medium", "High", "XHigh"]);
    expect(await menu.locator(".thinking-picker .is-active").innerText()).toBe("High");
    await menu.getByRole("button", { name: "XHigh", exact: true }).click();
    await expect.poll(() => main.innerText()).toContain("xhigh");
    await menu.getByRole("button", { name: "Orchestrator (Carbon) antigravity" }).click();
    await expect.poll(() => menu.locator(".thinking-picker").count()).toBe(0);
    expect(await main.innerText()).toBe("Orchestrator (Carbon)");
    expect(requests).toEqual([
      { modelId: neon, thinkingLevel: "xhigh" },
      { modelId: orchestrator },
    ]);
  } finally {
    await page.close();
  }
});

test("memory settings expose supported efforts and save without changing the main model", async () => {
  const memoryModel = "fixture/memory";
  const localModel = "local/plain";
  for (const width of [390, 1280]) {
    const page = await browser.newPage({
      viewport: { width, height: 850 },
      hasTouch: width === 390,
    });
    const requests: unknown[] = [];
    try {
      await fixtureOperation(server, page, "models.list", async () => ({
        value: {
          models: [
            {
              id: memoryModel,
              label: "Luna",
              provider: "fixture",
              reasoning: true,
              thinkingLevels: ["low", "high", "xhigh"],
            },
            {
              id: localModel,
              label: "Local Plain",
              provider: "local",
              reasoning: false,
              thinkingLevels: ["off"],
            },
            {
              id: "antigravity/neon",
              label: "Neon · Antigravity CLI",
              provider: "antigravity",
              thinkingLevels: ["low", "high", "xhigh"],
            },
            {
              id: "antigravity/orchestrator",
              label: "Orchestrator · Antigravity CLI",
              provider: "antigravity",
              thinkingLevels: [],
            },
          ],
        },
      }));
      await fixtureOperation(server, page, "settings.memory-model", async (input) => {
        requests.push(input);
        return {
          value: {
            memoryLanguage: "English",
            appearance: DEFAULT_APPEARANCE,
            antigravityEnabled: true,
            defaultProvider: "fixture",
            defaultModel: "model",
            defaultThinkingLevel: "medium",
            memoryModel: input.modelId,
            memoryReasoning: input.modelId.startsWith("antigravity/")
              ? (input.thinkingLevel ?? "")
              : (input.thinkingLevel ?? "off"),
          },
        };
      });
      await page.goto(`${url}?agy-model`);
      const memory = page.getByRole("button", { name: "Choose memory model and effort" });
      await memory.click();
      const menu = page.locator("#settings-memory-model-popover:popover-open");
      await menu.getByRole("button", { name: "XHigh", exact: true }).waitFor();
      expect(
        (await menu.locator(".thinking-picker button").allTextContents()).map((label) =>
          label.trim(),
        ),
      ).toEqual(["Low", "High", "XHigh"]);
      expect(await menu.locator(".thinking-picker .is-active").innerText()).toBe("High");
      expect(await menu.getByRole("button", { name: "Neon antigravity" }).count()).toBe(1);
      const box = (await menu.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      if (captureScreenshots) {
        await fs.mkdir("tmp/ui-screenshots", { recursive: true });
        await page.screenshot({ path: `tmp/ui-screenshots/memory-effort-${width}.png` });
      }
      await menu.getByRole("button", { name: "XHigh", exact: true }).click();
      await expect
        .poll(() => menu.locator(".thinking-picker .is-active").innerText())
        .toBe("XHigh");
      expect(await memory.innerText()).toContain("xhigh");
      await menu.getByRole("button", { name: "Neon antigravity" }).click();
      await expect.poll(() => memory.innerText()).toBe("Neon\nxhigh");
      expect(
        (await menu.locator(".thinking-picker button").allTextContents()).map((label) =>
          label.trim(),
        ),
      ).toEqual(["Low", "High", "XHigh"]);
      await menu.getByRole("button", { name: "Low", exact: true }).click();
      await expect.poll(() => memory.innerText()).toBe("Neon\nlow");
      await menu.getByRole("button", { name: "Orchestrator antigravity" }).click();
      await expect.poll(() => menu.locator(".thinking-picker").count()).toBe(0);
      expect(await memory.innerText()).toBe("Orchestrator");
      await menu.getByRole("button", { name: "Local Plain local" }).click();
      await expect.poll(() => memory.innerText()).toBe("Local Plain");
      expect(await menu.locator(".thinking-picker").count()).toBe(0);
      expect(requests).toEqual([
        { modelId: memoryModel, thinkingLevel: "xhigh" },
        { modelId: "antigravity/neon", thinkingLevel: "xhigh" },
        { modelId: "antigravity/neon", thinkingLevel: "low" },
        { modelId: "antigravity/orchestrator" },
        { modelId: localModel },
      ]);
    } finally {
      await page.close();
    }
  }
});

test("saved Antigravity memory model loads the catalog on open and displays its label and effort", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 850 } });
  try {
    await fixtureOperation(server, page, "models.list", async () => ({
      value: {
        models: [
          {
            id: "antigravity/gemini-4-neon",
            label: "Gemini 4 Neon · Antigravity CLI",
            provider: "antigravity",
            supportsImages: true,
            thinkingLevels: ["low", "medium", "high", "xhigh"],
          },
        ],
      },
    }));
    await page.goto(`${url}?agy-memory`);
    const memory = page.getByRole("button", { name: "Choose memory model and effort" });
    await expect.poll(() => memory.innerText()).toBe("Gemini 4 Neon\nhigh");
  } finally {
    await page.close();
  }
});

test("Memory fallback supports native and Antigravity effort, filters virtual models and can be cleared", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 850 } });
  const settings: Record<string, unknown> = {
    appearance: DEFAULT_APPEARANCE,
    antigravityEnabled: true,
    defaultProvider: "fixture",
    defaultModel: "model",
    defaultThinkingLevel: "medium",
    memoryModel: "fixture/memory",
    memoryReasoning: "high",
  };
  const requests: { modelId: string | null; thinkingLevel?: string }[] = [];
  const models = [
    {
      id: "fixture/alternate",
      label: "Alternate · fixture",
      provider: "fixture",
      reasoning: true,
      thinkingLevels: ["off", "low", "medium", "high"],
    },
    {
      id: "fixture/backup",
      label: "Backup · fixture",
      provider: "fixture",
      reasoning: false,
      thinkingLevels: ["off"],
    },
    {
      id: "fixture/alias",
      label: "Alias · fixture",
      provider: "fixture",
      virtual: true,
      thinkingLevels: [],
    },
    {
      id: "antigravity/neon",
      label: "Neon · Antigravity CLI",
      provider: "antigravity",
      thinkingLevels: ["low", "medium", "high", "xhigh"],
    },
    {
      id: "antigravity/orchestrator",
      label: "Orchestrator · Antigravity CLI",
      provider: "antigravity",
      thinkingLevels: [],
    },
  ];
  try {
    await fixtureOperation(server, page, "models.list", () => ({ value: { models } }));
    await fixtureOperation(
      server,
      page,
      "settings.memory-fallback-model",
      ({ modelId, thinkingLevel }) => {
        requests.push({ modelId, ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) });
        settings.memoryFallbackModel = modelId ?? undefined;
        const model = models.find((candidate) => candidate.id === modelId);
        settings.memoryFallbackReasoning =
          modelId === null || modelId.startsWith("antigravity/")
            ? thinkingLevel
            : (thinkingLevel ?? (model?.reasoning === false ? "off" : "low"));
        return { value: { ...settings } };
      },
    );
    await page.goto(`${url}?agy-model`);
    expect(
      await page.locator(".settings-popover__group-title", { hasText: "Main fallback" }).count(),
    ).toBe(0);
    expect(
      await page.locator(".settings-popover__group-title", { hasText: "Memory fallback" }).count(),
    ).toBe(1);
    const memory = page.getByRole("button", { name: "Choose memory fallback model and effort" });
    expect(await memory.innerText()).toBe("None");
    await memory.click();
    const memoryMenu = page.locator("#settings-memory-fallback-model-popover:popover-open");
    await memoryMenu.getByRole("button", { name: "Backup fixture" }).waitFor();
    expect(await memoryMenu.getByRole("button", { name: "Alias fixture" }).count()).toBe(0);
    expect(await memoryMenu.locator(".thinking-picker").count()).toBe(0);
    await memoryMenu.getByRole("button", { name: "Alternate fixture" }).click();
    await expect.poll(() => memory.innerText()).toBe("Alternate\nlow");
    expect(
      (await memoryMenu.locator(".thinking-picker button").allTextContents()).map((label) =>
        label.trim(),
      ),
    ).toEqual(["Off", "Low", "Medium", "High"]);
    await memoryMenu.getByRole("button", { name: "High", exact: true }).click();
    await expect.poll(() => memory.innerText()).toBe("Alternate\nhigh");
    await memoryMenu.getByRole("button", { name: "Neon antigravity" }).click();
    await expect.poll(() => memory.innerText()).toBe("Neon\nhigh");
    expect(
      (await memoryMenu.locator(".thinking-picker button").allTextContents()).map((label) =>
        label.trim(),
      ),
    ).toEqual(["Low", "Medium", "High", "XHigh"]);
    await memoryMenu.getByRole("button", { name: "Low", exact: true }).click();
    await expect.poll(() => memory.innerText()).toBe("Neon\nlow");
    await memoryMenu.getByRole("button", { name: "Orchestrator antigravity" }).click();
    await expect.poll(() => memory.innerText()).toBe("Orchestrator");
    expect(await memoryMenu.locator(".thinking-picker").count()).toBe(0);
    await memoryMenu.getByRole("button", { name: "Backup fixture" }).click();
    await expect.poll(() => memory.innerText()).toBe("Backup");
    expect(await memoryMenu.locator(".thinking-picker").count()).toBe(0);
    await memoryMenu.getByRole("button", { name: "None", exact: true }).click();
    await expect.poll(() => memory.innerText()).toBe("None");
    expect(await memoryMenu.locator(".thinking-picker").count()).toBe(0);
    expect(requests).toEqual([
      { modelId: "fixture/alternate" },
      { modelId: "fixture/alternate", thinkingLevel: "high" },
      { modelId: "antigravity/neon", thinkingLevel: "high" },
      { modelId: "antigravity/neon", thinkingLevel: "low" },
      { modelId: "antigravity/orchestrator" },
      { modelId: "fixture/backup" },
      { modelId: null },
    ]);
  } finally {
    await page.close();
  }
});

test("saved Antigravity Memory fallback loads the catalog on open and displays label and effort", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 850 } });
  try {
    await fixtureOperation(server, page, "models.list", async () => ({
      value: {
        models: [
          {
            id: "antigravity/gemini-helium",
            label: "Gemini Helium · Antigravity CLI",
            provider: "antigravity",
            supportsImages: true,
            thinkingLevels: ["low", "medium", "high"],
          },
        ],
      },
    }));
    await page.goto(`${url}?agy-fallback`);
    const memory = page.getByRole("button", { name: "Choose memory fallback model and effort" });
    await expect.poll(() => memory.innerText()).toBe("Gemini Helium\nlow");
  } finally {
    await page.close();
  }
});

test("Remote settings generates tokens and adds peers with URL and token in chromium", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
  const requests: Record<string, string>[] = [];
  let grants: { id: string; label: string }[] = [];
  let connections: Record<string, unknown>[] = [];
  try {
    await fixtureOperation(server, page, "remotes.get", async () => ({
      value: { instanceId: "local", grants, connections },
    }));
    await fixtureOperation(
      server,
      page,
      [
        "remotes.token.generate",
        "remotes.token.revoke",
        "remotes.connection.add",
        "remotes.connection.remove",
      ],
      async (payload, _context, _next, operation) => {
        const input = payload as Record<string, string>;
        requests.push({ operation, ...input });
        let body: unknown = { ok: true };
        switch (operation) {
          case "remotes.token.generate":
            grants = [{ id: "invitation", label: "Unused token" }];
            body = { id: "invitation", token: "issued-private-token" };
            break;
          case "remotes.token.revoke":
            grants = [];
            break;
          case "remotes.connection.add":
            connections = [
              {
                id: "automatic-work-id",
                label: "Work",
                url: input.url,
                status: { state: "connected" },
              },
            ];
            break;
          case "remotes.connection.remove":
            connections = [];
            break;
        }
        return { value: body };
      },
    );
    await fixtureOperation(server, page, "environment.list", async () => ({
      value: { names: [] },
    }));
    await page.goto(url);
    await page.getByRole("tab", { name: "Remote", exact: true }).click();
    await page.getByText("No connections.", { exact: true }).waitFor();
    const panel = page.locator("#settings-Remote-panel");
    expect(await panel.locator("input").count()).toBe(2);
    expect(await panel.locator('input[type="password"]').count()).toBe(0);
    expect(await page.getByLabel("Remote URL", { exact: true }).getAttribute("name")).toBe(
      "pairing-url",
    );
    expect(await page.getByLabel("Remote token", { exact: true }).getAttribute("name")).toBe(
      "pairing-token",
    );
    expect(
      await page.getByLabel("Remote token", { exact: true }).getAttribute("autocomplete"),
    ).toBe("one-time-code");
    expect(await panel.getByRole("combobox").count()).toBe(0);
    expect(await panel.getByRole("checkbox").count()).toBe(0);
    await page.getByRole("button", { name: "Generate token", exact: true }).click();
    await expect
      .poll(
        () => page.getByRole("textbox", { name: "Generated token", exact: true }).inputValue(),
        { timeout: 5_000 },
      )
      .toBe("issued-private-token");
    await page.getByLabel("Remote token", { exact: true }).fill("draft-private-token");
    await page.getByRole("tab", { name: "Auth", exact: true }).click();
    await page.getByRole("tab", { name: "Remote", exact: true }).click();
    expect(await page.getByRole("textbox", { name: "Generated token", exact: true }).count()).toBe(
      0,
    );
    expect(await page.getByLabel("Remote token", { exact: true }).inputValue()).toBe("");
    await page
      .getByRole("textbox", { name: "Remote URL", exact: true })
      .fill("https://work.example.com/batty/");
    await page.getByLabel("Remote token", { exact: true }).fill("outgoing-private-token");
    await page.getByLabel("Remote token", { exact: true }).press("Enter");
    await page.getByRole("button", { name: "Remove connection Work", exact: true }).waitFor();
    await page.getByText("Online", { exact: true }).waitFor();
    expect(await page.getByLabel("Remote token", { exact: true }).inputValue()).toBe("");
    await page.getByRole("button", { name: "Remove connection Work", exact: true }).click();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    expect(requests.some((request) => request.operation === "remotes.connection.remove")).toBe(
      false,
    );
    await page.getByRole("button", { name: "Remove connection Work", exact: true }).click();
    await page
      .getByRole("button", { name: "Confirm: Remove connection Work", exact: true })
      .click();
    await page.getByText("No connections.", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Cancel unused token", exact: true }).click();
    await page.getByRole("button", { name: "Confirm: Cancel unused token", exact: true }).click();
    await expect.poll(() => page.getByText("Unused token", { exact: true }).count()).toBe(0);
    expect(requests).toEqual([
      { operation: "remotes.token.generate" },
      {
        operation: "remotes.connection.add",
        url: "https://work.example.com/batty/",
        token: "outgoing-private-token",
      },
      { operation: "remotes.connection.remove", id: "automatic-work-id" },
      { operation: "remotes.token.revoke", id: "invitation" },
    ]);
    expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    );
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("private-token");
  } finally {
    await page.close();
  }
});

test("Remote settings copies its own URL separately from the token in chromium", async () => {
  for (const [width, colorScheme] of [[320, "dark"]] as const) {
    const context = await browser.newContext({
      colorScheme,
      permissions: ["clipboard-read", "clipboard-write", "local-network-access"],
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    await page.setViewportSize({ width, height: 900 });
    const base = "/nested/very-long%20workspace-name/department/project/batty/";
    const token = "fixture-only-invitation-".repeat(8);
    try {
      await page.addInitScript((base) => {
        window.__BATTY_BASE_URL__ = base;
      }, base);
      await fixtureOperation(server, page, "environment.list", async () => ({
        value: { names: [] },
      }));
      await fixtureOperation(server, page, "remotes.get", async () => ({
        value: { grants: [], connections: [] },
      }));
      await fixtureOperation(server, page, "remotes.token.generate", async () => ({
        value: { id: "fixture", token },
      }));
      await page.goto(`${url}?route=not-part-of-address#fragment`);
      await page.getByRole("tab", { name: "Remote", exact: true }).click();
      const panel = page.getByRole("region", { name: "Remote Batty", exact: true });
      const expected = new URL(url).origin + base.slice(0, -1);
      for (const heading of ["This Batty", "Connect to another Batty", "Connections"]) {
        expect(await panel.getByRole("heading", { name: heading, exact: true }).count()).toBe(1);
      }
      if (captureScreenshots) {
        await fs.mkdir(".tmp/ui-feedback", { recursive: true });
        await page.screenshot({
          path: `.tmp/ui-feedback/remote-layout-empty-chromium-${width}.png`,
        });
      }
      expect(await panel.locator("code").innerText()).toBe(expected);
      expect(await panel.getByRole("button", { name: "Copy token", exact: true }).count()).toBe(0);
      await panel.getByRole("button", { name: "Copy URL", exact: true }).click();
      await expect
        .poll(() =>
          panel.getByRole("button", { name: "Copy URL", exact: true }).getAttribute("title"),
        )
        .toBe("Copied");
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(expected);
      await panel.getByRole("button", { name: "Generate token", exact: true }).click();
      await panel.getByRole("button", { name: "Copy token", exact: true }).click();
      await expect
        .poll(() =>
          panel.getByRole("button", { name: "Copy token", exact: true }).getAttribute("title"),
        )
        .toBe("Copied");
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(token);
      expect(
        await panel.getByRole("button", { name: "Copy URL", exact: true }).getAttribute("title"),
      ).toBe("Copied");
      expect(await panel.locator("input").count()).toBe(2);
      expect(await panel.getByRole("alert").count()).toBe(0);
      expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true,
      );
      expect(
        await panel.locator("code").evaluate((element) => {
          const box = element.getBoundingClientRect();
          return box.left >= 0 && box.right <= innerWidth;
        }),
      ).toBe(true);
      if (captureScreenshots) {
        await fs.mkdir(".tmp/ui-feedback", { recursive: true });
        await page.screenshot({
          path: `.tmp/ui-feedback/remote-layout-generated-chromium-${width}.png`,
        });
      }
    } finally {
      await context.close();
    }
  }
});

test("Remote settings shows automatic peer names, offline status and pairing errors", async () => {
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const requests: Record<string, unknown>[] = [];
    let connected = false;
    try {
      await fixtureOperation(server, page, "remotes.get", async () => ({
        value: {
          instanceId: "hidden-installation-id",
          grants: [],
          connections: connected
            ? [
                {
                  id: "automatic-peer-id",
                  label: "Work PC",
                  url: "https://work.example.com/batty/",
                  status: { state: "connected" },
                },
                {
                  id: "automatic-offline-id",
                  label: "Home Mac",
                  url: "",
                  status: { state: "disconnected" },
                },
              ]
            : [],
        },
      }));
      await fixtureOperation(server, page, "remotes.connection.add", async (payload) => {
        const input = payload as Record<string, unknown>;
        requests.push(input);
        if (requests.length === 1) throw new RpcError("BAD_INPUT", "Token already used");
        connected = true;
        return { value: { ok: true } };
      });
      await fixtureOperation(server, page, "environment.list", async () => ({
        value: { names: [] },
      }));
      await page.goto(url);
      await page.getByRole("tab", { name: "Remote", exact: true }).click();
      await page.getByText("No connections.", { exact: true }).waitFor();
      const panel = page.locator("#settings-Remote-panel");
      expect(await panel.locator("input").count()).toBe(2);
      expect(await panel.getByRole("combobox").count()).toBe(0);
      expect(await panel.getByRole("checkbox").count()).toBe(0);
      await page
        .getByRole("textbox", { name: "Remote URL", exact: true })
        .fill("https://work.example.com/batty/");
      await page.getByLabel("Remote token", { exact: true }).fill("private-work-token");
      await page.getByRole("button", { name: "Add", exact: true }).click();
      await page.getByRole("alert").getByText("Token already used", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Add", exact: true }).click();
      await page.getByText("Online", { exact: true }).waitFor();
      await page.getByText("Offline", { exact: true }).waitFor();
      expect(
        await page.getByRole("button", { name: "Remove connection Work PC", exact: true }).count(),
      ).toBe(1);
      expect(
        await page.getByRole("button", { name: "Remove connection Home Mac", exact: true }).count(),
      ).toBe(1);
      expect(requests).toEqual([
        {
          url: "https://work.example.com/batty/",
          token: "private-work-token",
        },
        {
          url: "https://work.example.com/batty/",
          token: "private-work-token",
        },
      ]);
      expect(await page.getByLabel("Remote token", { exact: true }).inputValue()).toBe("");
      await page.reload();
      await page.getByRole("tab", { name: "Remote", exact: true }).click();
      await page.getByText("Online", { exact: true }).waitFor();
      expect(await page.getByLabel("Remote URL", { exact: true }).inputValue()).toBe("");
      expect(await page.getByLabel("Remote token", { exact: true }).inputValue()).toBe("");
      expect(await panel.innerText()).not.toContain("hidden-installation-id");
      expect(await panel.innerText()).not.toContain("automatic-peer-id");
      expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true,
      );
      expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(
        "private-work-token",
      );
      if (captureScreenshots) {
        await fs.mkdir(".tmp/ui-feedback", { recursive: true });
        await page
          .getByRole("button", { name: "Generate token", exact: true })
          .scrollIntoViewIfNeeded();
        await page.screenshot({ path: `.tmp/ui-feedback/remote-pairing-${width}.png` });
      }
    } finally {
      await page.close();
    }
  }
});

test.each([1280, 390])("AGENTS and memory loading spinners at %ipx", async (width) => {
  const mobile = width < 600;
  const page = await browser.newPage({
    viewport: { width, height: 900 },
    isMobile: mobile,
    hasTouch: mobile,
    reducedMotion: mobile ? "reduce" : "no-preference",
  });
  const instructions = Promise.withResolvers<string>();
  const memory = Promise.withResolvers<void>();
  try {
    await fixtureOperation(server, page, "assistant-agents.get", async () => ({
      value: { content: await instructions.promise },
    }));
    await fixtureOperation(server, page, "memory.tree", async () => {
      await memory.promise;
      return { value: { nodes: [], prepared: 0, total: 0 } };
    });
    await fixtureOperation(server, page, "memory.status", () => ({ value: {} }));
    await page.goto(url);
    await page.getByRole("button", { name: "Assistant workspace AGENTS.md" }).click();
    const popover = page.locator("#settings-agents-editor");
    const loading = popover.getByRole("status", { name: "Loading AGENTS.md", exact: true });
    const spinner = loading.locator(".spinner");
    await spinner.waitFor();
    expect(
      await loading
        .locator(".loading-indicator__text")
        .evaluate((el) => getComputedStyle(el).clipPath),
    ).toBe("inset(50%)");
    expect(await spinner.getAttribute("aria-hidden")).toBe("true");
    expect(await spinner.evaluate((el) => getComputedStyle(el).animationName)).toBe(
      mobile ? "none" : "spin",
    );
    expect(await popover.getByRole("button", { name: "Save", exact: true }).isDisabled()).toBe(
      true,
    );
    const editor = popover.getByRole("textbox", { name: "AGENTS.md instructions" });
    expect(await editor.count()).toBe(0);
    instructions.resolve("Workspace instructions");
    await editor.waitFor();
    expect(await editor.inputValue()).toBe("Workspace instructions");
    await loading.waitFor({ state: "detached" });
    expect(await popover.getByRole("button", { name: "Save", exact: true }).isEnabled()).toBe(true);
    await popover.getByRole("button", { name: "Close popover" }).click();

    await page.getByRole("button", { name: "Memory tree", exact: true }).click();
    const memoryLoading = page.getByRole("status", { name: "Loading memory tree" });
    await memoryLoading.locator(".spinner").waitFor();
    expect(await memoryLoading.textContent()).toBe("Loading memory tree");
    memory.resolve();
    await page.getByText("No prepared memory yet.").waitFor();
    await memoryLoading.waitFor({ state: "detached" });
  } finally {
    instructions.resolve("");
    memory.resolve();
    await page.close();
  }
});

for (const width of [390]) {
  test(`settings controls, drafts and nested editors at ${width}px`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const appearanceRequests: unknown[] = [];
    const environmentRequests: unknown[] = [];
    let environmentLoads = 0;
    let environmentNames = ["PROJECT_ROOT"];
    try {
      await fixtureOperation(server, page, "environment.list", async () => {
        environmentLoads++;
        return { value: { names: environmentNames } };
      });
      await fixtureOperation(server, page, "environment.set", async (input) => {
        environmentRequests.push(input);
        environmentNames = ["PROJECT_ROOT", "NEW_KEY"];
        return { value: { names: environmentNames } };
      });
      const appearance = { assistantName: "Batty", color: "neutral", costume: "none" };
      await fixtureOperation(server, page, "settings.appearance", async (patch) => {
        appearanceRequests.push(patch);
        return {
          value: { memoryLanguage: "English", appearance: Object.assign(appearance, patch) },
        };
      });
      await fixtureOperation(server, page, "assistant-agents.get", async () => ({
        value: { content: "Workspace instructions" },
      }));
      await fixtureOperation(server, page, "memory.tree", async () => ({
        value: { nodes: [], prepared: 0, total: 0 },
      }));
      await fixtureOperation(server, page, "memory.status", () => ({
        value: {
          fallback: {
            from: "fixture/luna",
            to: "fixture/sol",
            at: Date.UTC(2026, 11, 23, 16, 0),
            error: "Provider unavailable",
            fallbackError: "Fallback unavailable",
          },
        },
      }));
      await page.goto(url);
      await page.getByRole("combobox", { name: "Assistant workspace", exact: true }).waitFor();
      await page.getByRole("button", { name: "Batty AGENTS.md", exact: true }).click();
      const editor = page.getByRole("textbox", { name: "AGENTS.md instructions" });
      await editor.fill("Unsaved global draft");
      await page
        .locator("#settings-agents-editor")
        .getByRole("button", { name: "Close popover" })
        .click();
      await page.getByRole("button", { name: "Assistant workspace AGENTS.md" }).click();
      expect(await editor.inputValue()).toBe("Workspace instructions");
      await page
        .locator("#settings-agents-editor")
        .getByRole("button", { name: "Close popover" })
        .click();
      await page.getByRole("button", { name: "Batty AGENTS.md", exact: true }).click();
      expect(await editor.inputValue()).toBe("Unsaved global draft");
      await page
        .locator("#settings-agents-editor")
        .getByRole("button", { name: "Close popover" })
        .click();
      await page.getByRole("button", { name: "Memory tree", exact: true }).click();
      await page.getByText("No prepared memory yet.").waitFor();
      await page.getByText("Last fallback: fixture/luna → fixture/sol").click();
      await page.getByText("Primary error: Provider unavailable").waitFor();
      await page.getByText("Fallback error: Fallback unavailable").waitFor();
      expect(await page.locator("#settings-memory-tree time").getAttribute("datetime")).toBe(
        "2026-12-23T16:00:00.000Z",
      );
      await page
        .locator("#settings-memory-tree")
        .getByRole("button", { name: "Close popover" })
        .click();
      expect(await page.getByRole("tab", { name: "Appearance" }).count()).toBe(0);
      await page.getByRole("textbox", { name: "Assistant name" }).fill("Unsaved name");
      await page.getByText("Blue", { exact: true }).click();
      await expect
        .poll(() => page.locator('.settings-popover__color-option[title="Blue"] svg').count())
        .toBe(1);
      await expect
        .poll(() => page.getByRole("button", { name: "Save assistant name" }).isEnabled())
        .toBe(true);
      await page.getByText("Top hat", { exact: true }).click();
      await expect
        .poll(() => page.locator('link[rel="apple-touch-icon"]').getAttribute("href"))
        .toBe("/assets/batty/blue-top-hat-v3-apple.png");
      expect(appearanceRequests).toEqual([{ color: "blue" }, { costume: "top-hat" }]);
      expect(await page.getByRole("textbox", { name: "Assistant name" }).inputValue()).toBe(
        "Unsaved name",
      );
      expect(environmentLoads).toBe(0);
      await page.getByRole("tab", { name: "Auth", exact: true }).click();
      await page.getByText("PROJECT_ROOT", { exact: true }).waitFor();
      expect(environmentLoads).toBe(1);
      await page.getByRole("button", { name: "Edit Gemini API key" }).click();
      const keyInput = page.getByPlaceholder("Paste Gemini API key");
      await keyInput.fill("Unsaved key draft");
      await page.getByRole("textbox", { name: "Variable name", exact: true }).fill("NEW_KEY");
      await page
        .getByRole("textbox", { name: "Variable value", exact: true })
        .fill("value with spaces");
      await page.getByRole("tab", { name: "Assistant" }).click();
      const name = page.getByRole("textbox", { name: "Assistant name" });
      expect(await name.inputValue()).toBe("Unsaved name");
      await name.press("Enter");
      await expect.poll(() => page.title()).toBe("Unsaved name");
      expect(
        await page.locator('meta[name="apple-mobile-web-app-title"]').getAttribute("content"),
      ).toBe("Unsaved name");
      await page.getByRole("tab", { name: "Auth", exact: true }).click();
      expect(await keyInput.inputValue()).toBe("Unsaved key draft");
      expect(environmentLoads).toBe(1);
      expect(
        await page.getByRole("textbox", { name: "Variable name", exact: true }).inputValue(),
      ).toBe("NEW_KEY");
      await page.getByRole("button", { name: "Set variable", exact: true }).click();
      await page.getByText("NEW_KEY", { exact: true }).waitFor();
      expect(environmentRequests).toEqual([{ name: "NEW_KEY", value: "value with spaces" }]);
      expect(
        await page.getByRole("textbox", { name: "Variable name", exact: true }).inputValue(),
      ).toBe("");
      expect(
        await page.getByRole("textbox", { name: "Variable value", exact: true }).inputValue(),
      ).toBe("");
      await page.getByRole("button", { name: "Remove NEW_KEY" }).click();
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      expect(await page.getByText("NEW_KEY", { exact: true }).count()).toBe(1);
    } finally {
      await page.close();
    }
  });
}

test("copies saved keys and environment values through the real clipboard without rendering them", async () => {
  const context = await browser.newContext({
    permissions: ["clipboard-read", "clipboard-write", "local-network-access"],
  });
  try {
    const page = await context.newPage();
    await page.setViewportSize({ width: 320, height: 900 });
    let copies = 0;
    await fixtureOperation(server, page, "settings.copy-value", async () => {
      copies++;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { value: { value: "fixture-copy-value" } };
    });
    await fixtureOperation(server, page, "environment.list", async () => ({
      value: { names: ["NORMAL_VALUE"] },
    }));
    await page.goto(`${url}?savedKeys`);
    await page.getByRole("tab", { name: "Auth", exact: true }).click();
    expect(copies).toBe(0);
    for (const label of ["Gemini API key", "Brave Search API key"]) {
      await page.getByRole("button", { name: `Edit ${label}`, exact: true }).click();
      expect(await page.getByRole("button", { name: `Copy ${label}`, exact: true }).count()).toBe(
        0,
      );
      await page.getByRole("button", { name: `Close ${label}`, exact: true }).click();
      await page.getByRole("button", { name: `Copy ${label}`, exact: true }).waitFor();
    }
    for (const label of ["Gemini API key", "Brave Search API key", "NORMAL_VALUE"]) {
      const copy = page.getByRole("button", { name: `Copy ${label}`, exact: true });
      await copy.click();
      const confirmed = page.getByRole("button", { name: `Copied ${label}`, exact: true });
      await confirmed.waitFor();
      expect(await confirmed.innerText()).toBe("");
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("fixture-copy-value");
      expect(await page.locator("body").innerText()).not.toContain("fixture-copy-value");
      expect(
        await confirmed.evaluate((element) => {
          const box = element.getBoundingClientRect();
          return box.left >= 0 && box.right <= innerWidth;
        }),
      ).toBe(true);
    }
    await page.getByRole("button", { name: "Copy NORMAL_VALUE", exact: true }).waitFor();
    expect(copies).toBe(3);
  } finally {
    await context.close();
  }
});

test("Monitoring tab toggles monitoring, manages the TypeSafe key, and saves the fallback model", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 850 } });
  const settings = {
    appearance: { ...DEFAULT_APPEARANCE },
    braveSearchConfigured: false,
    antigravityEnabled: false,
    memoryModel: "fixture/memory",
    memoryReasoning: "high",
    memoryLanguage: "English",
    monitoringEnabled: false,
    monitoringFallbackModel: undefined as string | undefined,
    typesafeKeyConfigured: false,
  };
  try {
    await fixtureOperation(server, page, "settings.monitoring-enabled", ({ enabled }) => {
      settings.monitoringEnabled = Boolean(enabled);
      return { value: { ...settings } };
    });
    const keyUpdates: (string | null)[] = [];
    await fixtureOperation(server, page, "settings.typesafe-key", ({ apiKey }) => {
      keyUpdates.push(apiKey);
      settings.typesafeKeyConfigured = apiKey !== null;
      return { value: { configured: settings.typesafeKeyConfigured } };
    });
    const requests: unknown[] = [];
    await fixtureOperation(server, page, "models.list", () => ({
      value: {
        models: [
          {
            id: "fixture/backup",
            label: "Backup",
            provider: "fixture",
            thinkingLevels: ["low", "high"],
          },
        ],
      },
    }));
    await fixtureOperation(server, page, "settings.monitoring-fallback-model", (request) => {
      requests.push(request);
      settings.monitoringFallbackModel = request.modelId ?? undefined;
      return { value: { ...settings } };
    });
    await page.goto(url);
    await page.getByRole("tab", { name: "Monitoring", exact: true }).click();
    const section = page.locator('[aria-label="Monitoring settings"]');
    await section.waitFor();
    const status = section.getByTestId("typesafe-key-status");
    expect(await status.innerText()).toBe("No API key");
    const toggle = section.getByRole("switch", { name: "Agent monitoring" });
    expect(await toggle.isChecked()).toBe(false);
    await toggle.click();
    await expect.poll(() => settings.monitoringEnabled).toBe(true);
    expect(await toggle.isChecked()).toBe(true);
    const keyInput = section.getByLabel("TypeSafe API key", { exact: true });
    expect(await keyInput.getAttribute("type")).toBe("password");
    await keyInput.fill("first-ui-sentinel");
    await section.getByRole("button", { name: "Save key" }).click();
    await expect.poll(() => status.innerText()).toBe("API key set");
    expect(await keyInput.inputValue()).toBe("");
    await keyInput.fill("second-ui-sentinel");
    await section.getByRole("button", { name: "Replace key" }).click();
    await expect.poll(() => keyUpdates.length).toBe(2);
    expect(await keyInput.inputValue()).toBe("");
    await section.getByRole("button", { name: "Remove TypeSafe API key", exact: true }).click();
    await page
      .getByRole("button", { name: "Confirm: Remove TypeSafe API key", exact: true })
      .click();
    await expect.poll(() => status.innerText()).toBe("No API key");
    expect(keyUpdates).toEqual(["first-ui-sentinel", "second-ui-sentinel", null]);
    const fallback = section.getByRole("button", {
      name: "Choose monitoring fallback model",
      exact: true,
    });
    await fallback.click();
    const menu = page.locator("#settings-monitoring-fallback-model-popover:popover-open");
    await menu.getByRole("button", { name: "Backup fixture" }).click();
    await expect.poll(() => fallback.innerText()).toBe("Backup");
    if (!(await menu.isVisible())) await fallback.click();
    await menu.waitFor();
    expect(await menu.locator(".thinking-picker").count()).toBe(0);
    expect(requests).toEqual([{ modelId: "fixture/backup" }]);
    expect(await section.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    );
  } finally {
    await page.close();
  }
});

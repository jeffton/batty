// @vitest-environment node
import path from "node:path";
import vue from "@vitejs/plugin-vue";
import { chromium, type Browser } from "playwright-core";
import type { ViteDevServer } from "vite";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { closeBrowserFixtureServer, createBrowserFixtureServer } from "../test/browser-fixture";
import { fixtureOperation } from "../test/socket-fixture";

let server: ViteDevServer;
let browser: Browser;
let url: string;
beforeAll(async () => {
  server = await createBrowserFixtureServer("src/client/components/SubagentTasks.fixture.html", {
    plugins: [vue()],
    define: { __BATTY_BUILD_ID__: JSON.stringify("dev") },
    resolve: { alias: { "@": path.resolve("src") } },
    server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  url = `${server.resolvedUrls!.local[0]}src/client/components/SubagentTasks.fixture.html`;
  browser = await chromium.launch({ headless: true });
}, 30_000);
afterAll(async () => {
  await browser?.close();
  if (server) await closeBrowserFixtureServer(server);
});

test.each([320, 1100])(
  "nested running tasks are scoped, navigable and live at %i pixels",
  async (width) => {
    const page = await browser.newPage({
      viewport: { width, height: 700 },
      reducedMotion: "reduce",
    });
    const streams = new Map<string, ReadableStreamDefaultController<any>>();
    const stopped: string[] = [];
    const agents = [
      {
        sessionId: "child",
        parentSessionId: "parent",
        prompt: "Direct child",
        workspaceId: "work",
        model: "fixture/model",
        thinkingLevel: "medium",
      },
      {
        sessionId: "grandchild",
        parentSessionId: "child",
        prompt: "Grandchild",
        workspaceId: "work",
        model: "fixture/model",
        thinkingLevel: "medium",
      },
      {
        sessionId: "sibling",
        parentSessionId: "other",
        prompt: "Unrelated sibling",
        workspaceId: "work",
        model: "fixture/model",
        thinkingLevel: "medium",
      },
    ];
    try {
      page.setDefaultTimeout(5000);
      await fixtureOperation(server, page, "session.watch", ({ sessionId }) => ({
        value: {},
        events: new ReadableStream({
          start(controller) {
            streams.set(sessionId, controller);
            controller.enqueue({
              type: "reset",
              state: {
                id: sessionId,
                sessionId,
                workspaceId: "work",
                cwd: "/",
                thinkingLevel: "off",
                availableThinkingLevels: ["off"],
                isStreaming: true,
                canStopSubagent: true,
                pendingMessageCount: 0,
                updatedAt: 1,
                contextTokens: sessionId === "parent" ? 200 : 800,
                contextWindow: 1000,
                contextPercent: sessionId === "parent" ? 20 : 80,
                totalMessageCount: 0,
                hasMoreMessages: false,
                messages: [],
                activeTools: [],
                streamId: "fixture",
                revision: 1,
              },
            });
          },
        }),
      }));
      await fixtureOperation(server, page, "session.subagents", ({ sessionId }) => ({
        value: agents.filter((a) => a.parentSessionId === sessionId),
      }));
      await fixtureOperation(server, page, "session.stop", ({ sessionId }) => {
        stopped.push(sessionId);
        return { value: { ok: true } };
      });
      await page.goto(url);
      await page.getByRole("button", { name: "Open parent" }).click();
      const parent = page.locator("#fixture-parent");
      await parent.getByRole("button", { name: "Running tasks" }).waitFor();
      expect(await parent.getByRole("button", { name: "Running tasks" }).innerText()).toContain(
        "1",
      );
      expect(await parent.locator(".usage").getAttribute("aria-description")).toContain("20.0%");
      const footer = await parent.locator("footer").boundingBox();
      const body = await parent.locator(".subagent-session-popover__body").boundingBox();
      expect(footer!.y).toBeGreaterThanOrEqual(body!.y + body!.height - 1);
      await parent.getByRole("button", { name: "Running tasks" }).focus();
      await page.keyboard.press("Enter");
      const tasks = page.getByRole("dialog", { name: "Running tasks" });
      expect(await tasks.innerText()).toContain("Direct child");
      expect(await tasks.innerText()).not.toContain("Grandchild");
      expect(await tasks.innerText()).not.toContain("Unrelated sibling");
      await tasks.getByRole("button", { name: /Direct child/ }).focus();
      await page.keyboard.press("Enter");
      const child = page.locator(".subagent-session-popover:popover-open").last();
      await child.getByRole("button", { name: "Stop subagent" }).waitFor();
      expect(await parent.evaluate((element) => (element as HTMLElement).inert)).toBe(true);
      expect(
        await child
          .getByRole("button", { name: "Close subagent transcript" })
          .evaluate((element) => element === document.activeElement),
      ).toBe(true);
      await page.keyboard.press("Tab");
      expect(await parent.evaluate((element) => element.contains(document.activeElement))).toBe(
        false,
      );
      expect(await child.locator(".usage").getAttribute("aria-description")).toContain("80.0%");
      await child.getByRole("button", { name: "Stop subagent" }).click();
      expect(stopped).toEqual(["child"]);
      await child.getByRole("button", { name: "Close subagent transcript" }).click();
      expect(await parent.isVisible()).toBe(true);
      await expect
        .poll(() =>
          parent
            .getByRole("button", { name: "Running tasks" })
            .evaluate((element) => element === document.activeElement),
        )
        .toBe(true);
      expect(await parent.evaluate((element) => (element as HTMLElement).inert)).toBe(false);
      await parent.getByRole("button", { name: "Running tasks" }).click();
      await page
        .getByRole("dialog", { name: "Running tasks" })
        .getByRole("button", { name: /Direct child/ })
        .click();
      const reopenedChild = page.locator(".subagent-session-popover:popover-open").last();
      await reopenedChild.getByRole("button", { name: "Close subagent transcript" }).waitFor();
      agents.splice(
        agents.findIndex((agent) => agent.sessionId === "child"),
        1,
      );
      streams.get("parent")!.enqueue({ type: "orchestration-changed", cron: false });
      await expect
        .poll(() => parent.getByRole("button", { name: "Running tasks" }).count())
        .toBe(0);
      await page.keyboard.press("Escape");
      await expect
        .poll(() => page.locator(".subagent-session-popover:popover-open").count())
        .toBe(1);
      await expect
        .poll(() =>
          parent
            .getByRole("button", { name: "Close subagent transcript" })
            .evaluate((element) => element === document.activeElement),
        )
        .toBe(true);
      agents.push({
        sessionId: "new",
        parentSessionId: "parent",
        prompt: "New child",
        workspaceId: "work",
        model: "fixture/model",
        thinkingLevel: "medium",
      });
      streams.get("parent")!.enqueue({ type: "orchestration-changed", cron: false });
      await expect
        .poll(() => parent.getByRole("button", { name: "Running tasks" }).innerText())
        .toContain("1");
      if (process.env.BATTY_SCREENSHOTS)
        await page.screenshot({ path: `/tmp/batty-subagent-${width}.png` });
    } finally {
      await page.close();
    }
  },
  30_000,
);

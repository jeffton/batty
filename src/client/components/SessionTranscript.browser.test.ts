// @vitest-environment node
import path from "node:path";
import { readFile } from "node:fs/promises";
import vue from "@vitejs/plugin-vue";
import { chromium, type Browser, type Page } from "patchright";
import type { ViteDevServer } from "vite";
import type { SessionState, UiMessage } from "@/shared/types";
import { RpcError } from "@/shared/rpc";
import { closeBrowserFixtureServer, createBrowserFixtureServer } from "../test/browser-fixture";
import { iphoneSafeAreaLayouts, newIPhonePage } from "../test/mobile-safe-area";
import { markerTransportFixture } from "../test/marker-transport-fixture";
import { workerReportDiffFixture } from "../test/report-diff-fixture";
import { awaitResultsFixture } from "../test/await-results-fixture";
import { fixtureOperation } from "../test/socket-fixture";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";

declare global {
  interface Window {
    __layoutReads: number;
    __cacheRestored: boolean;
  }
}

let server: ViteDevServer;
let browser: Browser;
let url: string;
beforeAll(async () => {
  server = await createBrowserFixtureServer(
    "src/client/components/SessionTranscript.fixture.html",
    {
      plugins: [
        vue(),
        {
          name: "reconnect-fixture",
          configureServer(server) {
            server.middlewares.use("/fixture-marker-transport.json", async (_request, response) => {
              response.setHeader("content-type", "application/json");
              response.end(JSON.stringify(await markerTransportFixture()));
            });
            server.middlewares.use("/fixture-video.mp4", async (_request, response) => {
              response.setHeader("content-type", "video/mp4");
              response.end(await readFile("src/client/test/assets/commentary.mp4"));
            });
            server.middlewares.use("/fixture-image.svg", (_request, response) => {
              response.setHeader("content-type", "image/svg+xml");
              response.end(
                '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="teal"/></svg>',
              );
            });
            server.middlewares.use("/fixture-site.html", (_request, response) => {
              response.setHeader("content-type", "text/html");
              response.end("<h1>Timelapse notes</h1>");
            });
            server.middlewares.use("/fixture-resumed.json", (_request, response) => {
              response.setHeader("content-type", "application/json");
              response.end(
                JSON.stringify({
                  streamId: "after-restart",
                  revision: 1,
                  totalMessageCount: 3,
                  isStreaming: false,
                  messages: [
                    {
                      id: "101",
                      role: "assistant",
                      timestamp: Date.now(),
                      runTaskId: "42",
                      stopReason: "aborted",
                      turnPhase: "final",
                      blocks: [{ type: "text", text: "**Jeg synes, tur" }],
                    },
                    {
                      id: "102",
                      role: "assistant",
                      timestamp: Date.now(),
                      runTaskId: "42",
                      stopReason: "stop",
                      turnPhase: "final",
                      blocks: [{ type: "text", text: "**Full reply after reconnect**" }],
                    },
                  ],
                }),
              );
            });
          },
        },
      ],
      resolve: { alias: { "@": path.resolve("src") } },
      server: { host: "127.0.0.1", port: 0 },
    },
  );
  await server.listen();
  url = `${server.resolvedUrls!.local[0]}src/client/components/SessionTranscript.fixture.html`;
  browser = await chromium.launch({ headless: true });
}, 30_000);
afterAll(async () => {
  await browser?.close();
  if (server) await closeBrowserFixtureServer(server);
});
async function state(page: Page, value: string) {
  await page.evaluate(
    (detail) => document.dispatchEvent(new CustomEvent("fixture-state", { detail })),
    value,
  );
}

for (const width of [390, 1280]) {
  test(`steering identifies the actual sender and opens its session at ${width}px`, async () => {
    const hasTouch = width === 390;
    const page = await browser.newPage({ viewport: { width, height: 800 }, hasTouch });
    try {
      await page.goto(url);
      await state(page, "steering-senders");
      const first = page
        .locator(".message--custom")
        .filter({ hasText: "Original priority correction" });
      const second = page.locator(".message--custom").filter({ hasText: "Second correction" });
      const sender = { name: "Open session: Agent 42", exact: true };
      const button = first.getByRole("button", sender);
      const popover = await button.getAttribute("popovertarget");
      expect(popover).not.toBe(
        await second.getByRole("button", sender).getAttribute("popovertarget"),
      );
      const mirroredButton = page.locator("#mirrored-steering button[popovertarget]").first();
      expect(popover).not.toBe(await mirroredButton.getAttribute("popovertarget"));
      expect(await page.locator(`[id="${popover}"]`).count()).toBe(1);
      await page.locator(".message--user").getByText("Actual user input").waitFor();
      await page.getByText("Batty", { exact: true }).waitFor();
      await page.getByText("Office peer", { exact: true }).waitFor();
      expect(await page.getByRole("button", { name: /Open session:/ }).count()).toBe(2);
      await page.getByText(/Steering message from the calling agent:.*Unknown sender/s).waitFor();

      if (hasTouch) await button.tap();
      else {
        await button.focus();
        await page.keyboard.press("Enter");
      }
      await page.locator(`[id="${popover}"]:popover-open`).waitFor();
    } finally {
      await page.close();
    }
  });
}

test.each([393, 1280])("report sender names fit the subagent drawer at %ipx", async (width) => {
  const mobile = width === 393;
  const page = await browser.newPage({
    viewport: { width, height: 852 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  const remote = {
    sessionId: "remote:e90cdf41-28a4-4f4e-a913-735f4552eaf7:100048",
    name: "Agent 100048 · e90cdf41-28a4-4f4e-a913-735f4552eaf7",
  };
  const local = { sessionId: "50", name: "Agent 50" };
  try {
    await fixtureOperation(server, page, "session.watch", ({ sessionId }) => {
      const messages: UiMessage[] =
        sessionId === "42"
          ? [remote, local].map((sender, index) => ({
              id: String(index + 1),
              timestamp: index,
              role: "custom",
              customType: "batty-runtime-notice:subagent",
              transferKind: "report",
              steeringSender: { kind: "agent", ...sender },
              text: "Review complete",
            }))
          : [
              {
                id: "1",
                timestamp: 1,
                role: "assistant",
                turnPhase: "final",
                blocks: [{ type: "text", text: `Worker transcript: ${sessionId}` }],
              },
            ];
      const state: SessionState = {
        id: sessionId,
        sessionId,
        workspaceId: "fixture",
        cwd: "/fixture",
        thinkingLevel: "off",
        availableThinkingLevels: ["off"],
        isStreaming: false,
        pendingMessageCount: 0,
        updatedAt: 0,
        contextTokens: null,
        contextWindow: null,
        contextPercent: null,
        totalMessageCount: messages.length,
        hasMoreMessages: false,
        activeTools: [],
        isSubagentSession: true,
        messages,
      };
      return {
        value: {},
        events: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "reset", state });
          },
        }),
      };
    });
    await page.goto(url);
    await state(page, "steering-senders");
    const opener = page.getByRole("button", { name: "Open session: Agent 42", exact: true });
    await opener.first().click();
    const drawer = page.locator(".subagent-session-popover:popover-open");
    const transcript = drawer.locator(".transcript");
    const layout = (element: Element) => ({
      client: element.clientWidth,
      scroll: element.scrollWidth,
    });
    for (const { name } of [remote, local]) {
      const button = transcript.getByRole("button", { name: `Open session: ${name}`, exact: true });
      await button.waitFor();
      const bounds = await button.boundingBox();
      const card = await button.locator("xpath=ancestor::article").boundingBox();
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(card!.x + card!.width);
      expect(await button.getAttribute("title")).toBe(name);
      const label = button.getByText(name, { exact: true });
      expect(await label.evaluate((element) => getComputedStyle(element).textOverflow)).toBe(
        "ellipsis",
      );
      expect(await label.evaluate((element) => getComputedStyle(element).whiteSpace)).toBe(
        "nowrap",
      );
      const dimensions = await label.evaluate(layout);
      expect(dimensions.scroll > dimensions.client).toBe(mobile && name === remote.name);
      expect((await button.locator("svg").boundingBox())!.width).toBe(22);
    }
    const scroll = await transcript.evaluate(layout);
    expect(scroll.scroll).toBeLessThanOrEqual(scroll.client);
    expect(scroll.client).toBeLessThanOrEqual(width);

    const remoteButton = transcript.getByRole("button", { name: `Open session: ${remote.name}` });
    if (mobile) await remoteButton.tap();
    else {
      await remoteButton.focus();
      await page.keyboard.press("Enter");
    }
    const nested = drawer.filter({ hasText: `Worker transcript: ${remote.sessionId}` });
    await nested.getByText(`Worker transcript: ${remote.sessionId}`, { exact: true }).waitFor();
    await nested.getByRole("button", { name: "Close subagent transcript" }).click();
    expect(await drawer.count()).toBe(1);
  } finally {
    await page.close();
  }
});

test.each([false, true])(
  "a report opens the checked-in worker diff next to its attachment (nested=%s)",
  async (nested) => {
    await workerReportDiffFixture(nested, async (messages) => {
      const page = await browser.newPage({ viewport: { width: 771, height: 871 } });
      try {
        await page.goto(url);
        await page.evaluate((detail) => {
          document.dispatchEvent(new CustomEvent("fixture-messages", { detail }));
        }, messages);
        const note = page.locator(".message--custom").filter({ hasText: "Planning only" });
        await note.waitFor();
        expect(await note.getByRole("button", { name: /View changes/ }).count()).toBe(0);
        const report = page.locator(".message--custom").filter({ hasText: "Committed changes" });
        await report.getByText("watch.prg", { exact: true }).waitFor();
        await report.getByRole("link", { name: "Download", exact: true }).waitFor();
        const changes = report.getByRole("button", { name: "View changes 1" });
        await changes.focus();
        await page.keyboard.press("Enter");
        const diff = page.locator(".agent-turn-diff-popover:popover-open");
        await diff.getByText("Code changes", { exact: true }).waitFor();
        await diff.getByText("config.txt", { exact: false }).first().waitFor();
        await diff.getByText("committed worker rule", { exact: true }).first().waitFor();
        expect(await diff.getByText("later worker rule", { exact: true }).count()).toBe(0);
      } finally {
        await page.close();
      }
    });
  },
  30_000,
);

test("multi-await deliveries retain each worker's source, attachment and diff", async () => {
  await awaitResultsFixture(async (messages, ids) => {
    const page = await browser.newPage({ viewport: { width: 900, height: 900 } });
    page.setDefaultTimeout(5000);
    try {
      await fixtureOperation(server, page, "session.watch", ({ sessionId }) => ({
        value: {},
        events: new ReadableStream({
          start(controller) {
            controller.enqueue({
              type: "reset",
              state: {
                id: sessionId,
                sessionId,
                workspaceId: "fixture",
                cwd: "/fixture",
                thinkingLevel: "off",
                availableThinkingLevels: ["off"],
                isStreaming: false,
                pendingMessageCount: 0,
                updatedAt: 0,
                contextTokens: null,
                contextWindow: null,
                contextPercent: null,
                totalMessageCount: 1,
                hasMoreMessages: false,
                activeTools: [],
                isSubagentSession: true,
                messages: [
                  {
                    id: "1",
                    timestamp: 1,
                    role: "assistant",
                    turnPhase: "final",
                    blocks: [{ type: "text", text: `Worker session ${sessionId}` }],
                  },
                ],
              },
            });
          },
        }),
      }));
      await page.goto(url);
      await page.evaluate((detail) => {
        document.dispatchEvent(new CustomEvent("fixture-messages", { detail }));
      }, messages);
      const cards = page.locator(".message--custom");
      expect(await cards.count()).toBe(2);
      expect(await page.getByText("Subagent group results").count()).toBe(0);
      for (const [name, other, session] of [
        ["Alpha", "Beta", ids[0]!],
        ["Beta", "Alpha", ids[1]!],
      ] as const) {
        const card = cards.filter({ hasText: `${name} finished` });
        await card.getByText(`${name}.svg`, { exact: true }).waitFor();
        expect(await card.getByText(`${other}.svg`, { exact: true }).count()).toBe(0);
        await card
          .getByRole("button", { name: `Open session: Agent ${session}`, exact: true })
          .click();
        await page
          .locator(".subagent-session-popover:popover-open")
          .getByText(`Worker session ${session}`, { exact: true })
          .waitFor();
        await page.keyboard.press("Escape");
        await card.getByRole("button", { name: "View changes 1" }).click();
        const diff = page.locator(".agent-turn-diff-popover:popover-open");
        await diff.getByText(`${name.toLowerCase()}.txt`, { exact: false }).first().waitFor();
        await diff.getByText(`new ${name}`, { exact: true }).first().waitFor();
        expect(await diff.getByText(`new ${other}`, { exact: true }).count()).toBe(0);
        await page.keyboard.press("Escape");
      }
    } finally {
      await page.close();
    }
  });
}, 30_000);

test("remote transcript reports an offline peer and opens on reconnect without reopening", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 800 }, hasTouch: true });
  const sessionId = "remote:peer:42";
  let reachable = false;
  const workerState: SessionState = {
    id: sessionId,
    sessionId,
    workspaceId: "peer/work",
    cwd: "/peer/work",
    remote: { nodeId: "peer", status: "completed", connectionState: "online" },
    thinkingLevel: "off",
    availableThinkingLevels: ["off"],
    isStreaming: false,
    pendingMessageCount: 0,
    updatedAt: 1,
    contextTokens: null,
    contextWindow: null,
    contextPercent: null,
    totalMessageCount: 1,
    hasMoreMessages: false,
    messages: [
      {
        id: "5",
        timestamp: 5,
        role: "assistant",
        turnPhase: "final",
        blocks: [{ type: "text", text: "Peer transcript received on reconnect" }],
      },
    ],
    activeTools: [],
    isSubagentSession: true,
  };
  const mainMessages: UiMessage[] = [
    {
      id: "1",
      timestamp: 1,
      role: "assistant",
      turnPhase: "intermediate",
      blocks: [
        {
          type: "toolCall",
          id: "worker-link",
          name: "subagent",
          arguments: { action: "inspect", sessionId },
        },
      ],
    },
  ];
  try {
    await fixtureOperation(server, page, "session.watch", (request) => {
      expect(request.sessionId).toBe(sessionId);
      if (!reachable) throw new RpcError("OFFLINE", "Peer disconnected");
      return {
        value: {},
        events: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "reset", state: workerState });
          },
        }),
      };
    });
    await page.goto(url);
    await page.evaluate(
      (detail) => document.dispatchEvent(new CustomEvent("fixture-messages", { detail })),
      mainMessages,
    );
    await page.getByRole("button", { name: "Open session", exact: true }).tap();
    const popover = page.locator(".subagent-session-popover:popover-open");
    await popover.getByText("Offline — reconnecting…", { exact: true }).waitFor();
    expect(await popover.getByText("Peer transcript received on reconnect").count()).toBe(0);
    reachable = true;
    await popover.getByText("Peer transcript received on reconnect").waitFor();
  } finally {
    await page.close();
  }
});

for (const [width, wrapped] of [
  [390, false],
  [1280, false],
  [390, true],
] as const) {
  test(`continued ${wrapped ? "wrapped " : ""}tool output previews the head in main and subagent transcripts at ${width}px`, async () => {
    const hasTouch = width === 390;
    const page = await browser.newPage({ viewport: { width, height: 800 }, hasTouch });
    const activate = (button: ReturnType<Page["getByRole"]>) =>
      hasTouch ? button.tap() : button.click();
    const text = wrapped
      ? JSON.stringify({ result: "æøå 🦾 ".repeat(600) })
      : [
          '  const source = "<em>Rød 🦾</em>";',
          "",
          ...Array.from({ length: 28 }, (_, index) => `\tpaint(${index});`),
          "[Batty output continues at byte 18432 of 25000.]",
        ].join("\n");
    const pageMessages: UiMessage[] = [
      {
        id: "1",
        timestamp: 1,
        role: "assistant",
        turnPhase: "intermediate",
        blocks: [
          {
            type: "toolCall",
            id: "continued-output",
            name: "read_tool_output",
            arguments: { entry: 42, offset: 9216 },
          },
        ],
      },
      {
        id: "2",
        timestamp: 2,
        role: "toolResult",
        toolCallId: "continued-output",
        toolName: "read_tool_output",
        isError: false,
        blocks: [{ type: "text", text }],
      },
    ];
    const mainMessages: UiMessage[] = [
      ...pageMessages,
      {
        id: "3",
        timestamp: 3,
        role: "assistant",
        turnPhase: "intermediate",
        blocks: [
          {
            type: "toolCall",
            id: "worker-link",
            name: "subagent",
            arguments: { action: "inspect", sessionId: "worker" },
          },
        ],
      },
    ];
    const workerState: SessionState = {
      id: "worker",
      sessionId: "worker",
      workspaceId: "fixture",
      cwd: "/fixture",
      thinkingLevel: "off",
      availableThinkingLevels: ["off"],
      isStreaming: false,
      pendingMessageCount: 0,
      updatedAt: 0,
      contextTokens: null,
      contextWindow: null,
      contextPercent: null,
      totalMessageCount: pageMessages.length,
      hasMoreMessages: false,
      messages: pageMessages,
      activeTools: [],
      isSubagentSession: true,
    };
    const tool = page.locator(".tool-call").filter({
      has: page.getByText("read_tool_output", { exact: true }),
    });
    const verifyHead = async (result: typeof tool) => {
      const preview = result.locator(".tool-call__output-window--head-preview");
      const code = preview.locator("pre code");
      await result.getByRole("button", { name: "Show all", exact: true }).waitFor();
      expect(await code.textContent()).toBe(text);
      expect(
        await preview.evaluate((element) => {
          const content = document.createRange();
          content.selectNodeContents(element.querySelector("code")!);
          const rects = content.getClientRects();
          const first = rects[0]!;
          const last = rects[rects.length - 1]!;
          const clip = element.getBoundingClientRect();
          return first.top >= clip.top && first.bottom <= clip.bottom && last.top >= clip.bottom;
        }),
      ).toBe(true);
      expect(await code.evaluate((element) => getComputedStyle(element).fontFamily)).toMatch(
        /monospace/i,
      );
      expect(await code.evaluate((element) => getComputedStyle(element).whiteSpace)).toBe(
        "pre-wrap",
      );
      expect(await result.locator(".tool-call__meta-key").allTextContents()).toEqual([
        "entry",
        "offset",
      ]);
      expect(await result.locator(".tool-call__meta-value").allTextContents()).toEqual([
        "42",
        "9216",
      ]);
    };

    try {
      await fixtureOperation(server, page, "session.watch", ({ sessionId }) => {
        expect(sessionId).toBe("worker");
        return {
          value: {},
          events: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "reset", state: workerState });
            },
          }),
        };
      });
      for (const reload of [false, true]) {
        if (reload) await page.reload();
        else await page.goto(url);
        await page.evaluate((detail) => {
          document.dispatchEvent(new CustomEvent("fixture-messages", { detail }));
        }, mainMessages);
        const main = tool.first();
        await verifyHead(main);
        const workerLink = page.getByRole("button", { name: "Open session", exact: true });
        await activate(workerLink);

        const worker = tool.and(page.locator(".subagent-session-popover:popover-open .tool-call"));
        await verifyHead(worker);
        if (!reload) {
          await worker
            .getByRole("button", { name: "Show all", exact: true })
            .scrollIntoViewIfNeeded();
          await page.screenshot({
            path: `.tmp/ui-feedback/read-tool-output-${width}${wrapped ? "-wrapped" : ""}.png`,
          });
          await activate(worker.getByRole("button", { name: "Show all", exact: true }));
          expect(await worker.locator(".tool-call__output-window--head-preview").count()).toBe(0);
          expect(await worker.locator("pre code").textContent()).toBe(text);
          await activate(worker.getByRole("button", { name: "Collapse", exact: true }));
          await verifyHead(worker);
          await activate(worker.getByRole("button", { name: "Show all", exact: true }));
        }
      }
    } finally {
      await page.close();
    }
  });
}

test.each(iphoneSafeAreaLayouts)(
  "a completed review's View changes opens a full-height Pierre diff after reload in $orientation",
  async (layout) => {
    const page = await newIPhonePage(browser, layout);
    page.setDefaultTimeout(5000);
    try {
      await page.goto(url);
      await state(page, "awaited-changes");
      await page.waitForFunction(() => window.__cacheRestored, undefined, {
        isolatedContext: false,
      });
      for (const reload of [false, true]) {
        if (reload) await page.goto(`${url}?attachments=reload`);
        const reply = page
          .locator(".message--assistant")
          .filter({ hasText: "Review done; edit complete." });
        await reply.getByRole("button", { name: "View changes 1" }).click();
        const diff = page.locator(".agent-turn-diff-popover:popover-open");
        await diff.getByText("Code changes", { exact: true }).waitFor();
        const pierre = diff.locator(".agent-turn-diff-popover__viewer");
        expect(await pierre.evaluate((el) => el.getBoundingClientRect().bottom)).toBe(
          layout.viewport.height,
        );
        await pierre
          .locator('[data-line-type="change-deletion"]')
          .getByText("original rule")
          .waitFor();
        await pierre
          .locator('[data-line-type="change-addition"]')
          .getByText("reviewed rule")
          .waitFor();
      }
    } finally {
      await page.close();
    }
  },
);

test("split selection markers never flash and cards stay local to their messages across reload", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 1000 } });
  page.setDefaultTimeout(5000);
  page.on("pageerror", (error) => console.error(error.message));
  const visible = (text: string) => page.locator("article").filter({ hasText: text });
  try {
    await page.goto(url);
    await state(page, "markers-stream");
    await visible("Streaming another block").waitFor();
    expect(await page.locator(".attached-files__card").count()).toBe(0);
    expect(await page.locator("#app").innerText()).not.toMatch(/batty-atta|artifactRefs/);
    await state(page, "markers-commentary");
    const commentary = visible("Before the commentary marker");
    await commentary.getByText("Timelapse.mp4", { exact: true }).waitFor();
    expect(await commentary.innerText()).toContain("After the commentary marker");
    expect(await commentary.locator(".attached-files__card").count()).toBe(1);
    await state(page, "markers-final");
    const final = visible("Before the final marker");
    await final.getByText("Frame.svg", { exact: true }).waitFor();
    await expect
      .poll(() =>
        page.evaluate(() => window.__cacheRestored, undefined, { isolatedContext: false }),
      )
      .toBe(true);
    await page.goto(`${url}?attachments=reload`);
    await final.getByText("Frame.svg", { exact: true }).waitFor();
    expect(await final.innerText()).toContain("After the final marker");
    expect(await commentary.locator(".attached-files__card").count()).toBe(1);
    expect(await final.locator(".attached-files__card").count()).toBe(1);
    await state(page, "always");
    await visible("Worker selected existing data")
      .getByText("Worker.svg", { exact: true })
      .waitFor();
    await visible("Cron selected existing data").getByText("Cron.svg", { exact: true }).waitFor();
    expect(await page.locator(".attached-files__card").count()).toBe(4);
    expect(await page.locator("#app").innerText()).not.toMatch(/batty-atta|artifactRefs/);
  } finally {
    await page.close();
  }
});

for (const width of [390]) {
  test(`commentary artifacts render immediately, survive a later final and cache reload at ${width}px`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.setDefaultTimeout(5000);
    page.on("pageerror", (error) => console.error(error.message));
    try {
      await page.goto(url);
      await state(page, "attachments");
      const commentary = page
        .locator(".message--assistant")
        .filter({ hasText: "Here is the timelapse." });
      await commentary.getByText("Timelapse.mp4", { exact: true }).waitFor();
      const video = commentary.locator("video[controls][playsinline]");
      expect(await video.count()).toBe(1);
      expect(await page.locator("video").count()).toBe(1);
      expect(await video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(true);
      const direct = page
        .locator(".message--assistant")
        .filter({ hasText: "Independent reminder" });
      expect(await direct.locator(".message__attachments").count()).toBe(0);
      expect(await commentary.locator(".message__segment--bubble").count()).toBe(1);
      await expect
        .poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState))
        .toBeGreaterThanOrEqual(1);
      await video.click();
      await video.evaluate((element: HTMLVideoElement) => element.play());
      await expect
        .poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime))
        .toBeGreaterThan(0);
      await commentary.getByRole("img", { name: "Frame.svg", exact: true }).waitFor();
      expect(await commentary.locator(".shared-sites__card").count()).toBe(2);
      expect(await commentary.getByRole("button", { name: "View changes 1" }).count()).toBe(1);
      const download = page.waitForEvent("download");
      await commentary
        .locator(".attached-files__card")
        .filter({ hasText: "Timelapse.mp4" })
        .getByRole("link", { name: "Download", exact: true })
        .click();
      expect((await download).suggestedFilename()).toBe("Timelapse.mp4");
      expect(await page.getByText("Unselected child.mp4", { exact: true }).count()).toBe(0);
      await state(page, "attachments-final");
      await page.getByText("The unrelated task is complete.", { exact: true }).waitFor();
      await expect
        .poll(() =>
          page.evaluate(() => window.__cacheRestored, undefined, { isolatedContext: false }),
        )
        .toBe(true);
      for (const replay of [false, true]) {
        if (replay) await page.goto(`${url}?attachments=reload`);
        await page.getByText("The unrelated task is complete.", { exact: true }).waitFor();
        expect(await page.locator(".attached-files__card").count()).toBe(2);
        expect(await page.locator("video").count()).toBe(1);
        expect(await commentary.locator("video").count()).toBe(1);
        const final = page
          .locator(".message--assistant")
          .filter({ hasText: "The unrelated task is complete." });
        expect(await final.locator(".message__attachments").count()).toBe(0);
        expect(await page.getByText("Unselected child.mp4", { exact: true }).count()).toBe(0);
      }
      await page.setViewportSize({ width, height: 1600 });
      await page.locator("#app").evaluate((element) => {
        (element as HTMLElement).style.height = "1500px";
      });
      await page.screenshot({ path: "/tmp/batty-commentary-attachments.png", fullPage: true });
    } finally {
      await page.close();
    }
  });
}

test("a failed video preview reports the error and keeps the original download", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
  try {
    await page.route("**/fixture-video.mp4", (route) =>
      route.fulfill({ contentType: "video/mp4", body: "not a playable video" }),
    );
    await page.goto(url);
    await state(page, "attachments");
    const card = page.locator(".attached-files__card").filter({ hasText: "Timelapse.mp4" });
    const error = card.getByRole("alert");
    await error.waitFor();
    expect(await error.textContent()).toContain("Video could not be played.");
    expect(await card.locator("video").count()).toBe(0);
    expect(await card.getByRole("link", { name: "Download", exact: true }).isVisible()).toBe(true);
  } finally {
    await page.close();
  }
});

for (const width of [390, 1280]) {
  test(`cron provenance stays in expandable details at ${width}px`, async () => {
    const hasTouch = width === 390;
    const page = await browser.newPage({ viewport: { width, height: 800 }, hasTouch });
    const activate = (button: ReturnType<Page["getByRole"]>) =>
      hasTouch ? button.tap() : button.click();
    try {
      await page.goto(url);
      await state(page, "system-delivery");
      const message = (text: string) =>
        page.locator(".message--assistant").filter({ hasText: text });
      const notification = message("Nightly backup failed");
      await notification.waitFor();
      const options = { name: "Show details", exact: true };
      expect(await notification.getByRole("button", options).count()).toBe(0);
      expect(await page.getByRole("button", options).count()).toBe(2);

      await activate(message("Codemode live; spacing still running").getByRole("button", options));
      await page.getByText("Header spacing task details", { exact: true }).waitFor();
      expect(await page.getByRole("button", { name: "Open cron session" }).count()).toBe(0);
      await notification.waitFor();

      const cron = message("Morning report");
      expect(await cron.innerText()).toBe("Morning report");
      await activate(cron.getByRole("button", options));
      const source = page.getByRole("button", { name: "Open cron session" });
      await source.waitFor();
      expect(await cron.innerText()).toBe("Morning report");
      expect(await page.getByText("Header spacing task details", { exact: true }).count()).toBe(0);
      expect(await notification.getByRole("button", options).count()).toBe(0);

      await activate(source);
      await page.locator(":popover-open").getByText("Morning briefing", { exact: true }).waitFor();
    } finally {
      await page.close();
    }
  });
}

for (const width of [390]) {
  test(`empty cron response never creates a bubble or Copy action at ${width}px`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    try {
      await page.goto(url);
      await state(page, "empty-cron");
      await page.getByText("Google Docs Markdown", { exact: true }).waitFor();
      const copy = page.getByRole("button", { name: "Copy reply as markdown", exact: true });
      expect(await copy.count()).toBe(1);
      expect(await page.locator(".message__segment--bubble").count()).toBe(1);
      await page.getByRole("button", { name: "Show details", exact: true }).click();
      await page.getByText("Heartbeat result", { exact: true }).waitFor();
      await page.getByText("Research result", { exact: true }).waitFor();
      expect(await copy.count()).toBe(1);
      expect(await page.locator(".message__segment--bubble").count()).toBe(1);
      await state(page, "always");
      expect(await copy.count()).toBe(1);
      expect(await page.locator(".message__segment--bubble").count()).toBe(1);
    } finally {
      await page.close();
    }
  });
  test(`orphan details toggle without a reply bubble at ${width}px`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    try {
      await page.goto(url);
      await state(page, "orphan");
      const toggle = page.getByRole("button", { name: "Show details", exact: true });
      await toggle.waitFor();
      expect(await page.locator(".message").count()).toBe(0);
      expect(await page.locator(".transcript button").count()).toBe(1);
      expect(await toggle.getAttribute("aria-expanded")).toBe("false");
      await toggle.focus();
      await page.keyboard.press("Enter");
      await page.getByText("Full cron result", { exact: true }).waitFor();
      await page.getByText("Cron artifact", { exact: true }).first().waitFor();
      await page.getByText("NO_REPLY", { exact: true }).waitFor();
      expect(await page.locator(".message__segment--bubble").count()).toBe(0);
      expect(
        await page.getByRole("button", { name: "Copy reply as markdown", exact: true }).count(),
      ).toBe(0);
      const collapse = page.getByRole("button", { name: "Collapse details", exact: true });
      expect(await collapse.getAttribute("aria-expanded")).toBe("true");
      expect(await collapse.evaluate((element) => element === document.activeElement)).toBe(true);
      await page.keyboard.press("Space");
      await page.getByText("Full cron result", { exact: true }).waitFor({ state: "hidden" });
      expect(await page.getByText("NO_REPLY", { exact: true }).count()).toBe(0);
      await state(page, "always");
      await page.getByText("NO_REPLY", { exact: true }).waitFor();
      expect(await page.locator(".message__segment--bubble").count()).toBe(0);
      expect(
        await page.getByRole("button", { name: "Copy reply as markdown", exact: true }).count(),
      ).toBe(0);
    } finally {
      await page.close();
    }
  });
  test(`silent image replies retain their details control at ${width}px`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    try {
      await page.goto(url);
      await state(page, "silent-image");
      await page.getByRole("img", { name: "Silent image", exact: true }).waitFor();
      expect(await page.getByText("NO_REPLY", { exact: true }).count()).toBe(0);
      const toggle = page.getByRole("button", { name: "Show details", exact: true });
      await toggle.focus();
      await page.keyboard.press("Enter");
      await page.getByText("NO_REPLY", { exact: true }).waitFor();
      const collapse = page.getByRole("button", { name: "Collapse details", exact: true });
      expect(await collapse.evaluate((element) => element === document.activeElement)).toBe(true);
      expect(await page.locator(".message__segment--bubble").count()).toBe(1);
      await page.keyboard.press("Space");
      await page.getByText("NO_REPLY", { exact: true }).waitFor({ state: "hidden" });
      await toggle.waitFor();
    } finally {
      await page.close();
    }
  });
  test(`interrupted stream survives offline cache and reconnect delta at ${width}px`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 800 } });
    const page = await context.newPage();
    page.setDefaultTimeout(3000);
    page.on("pageerror", (error) => console.error(error.message));
    try {
      await page.goto(url);
      await state(page, "partial");
      await page.getByText("**Jeg synes, tur", { exact: true }).waitFor();
      await context.setOffline(true);
      await state(page, "interrupted-cache");
      await page.getByText("Interrupted response", { exact: true }).waitFor();
      await expect
        .poll(() =>
          page.evaluate(() => window.__cacheRestored, undefined, { isolatedContext: false }),
        )
        .toBe(true);
      await context.setOffline(false);
      await state(page, "reconnect");
      await page.getByText("Full reply after reconnect", { exact: true }).waitFor();
      await page.getByText("Interrupted response", { exact: true }).waitFor({ state: "hidden" });
      expect(await page.locator(".message--assistant").count()).toBe(1);
      await page.getByText("Fix spacing", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Show details", exact: true }).click();
      await page.getByText("Interrupted response", { exact: true }).waitFor();
      await page.getByText("**Jeg synes, tur", { exact: true }).waitFor();
      expect(await page.locator(".message--assistant").count()).toBe(2);
    } finally {
      await context.close();
    }
  });
  test(`image-heavy transcript stays bounded and idle streaming does not poll layout at ${width}px`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    try {
      await page.clock.install();
      await page.goto(url);
      await state(page, "long");
      await page.getByText("Long message 1999", { exact: true }).waitFor();
      await expect.poll(() => page.locator(".message").count()).toBeLessThan(30);
      await expect.poll(() => page.locator(".transcript__tail .message").count()).toBe(8);
      const transcript = page.locator(".transcript");
      const bottom = () =>
        transcript.evaluate(
          (element) => element.scrollHeight - element.scrollTop - element.clientHeight,
        );
      await expect.poll(bottom).toBeLessThan(14);
      await page.evaluate(() => {
        const original = Element.prototype.getBoundingClientRect;
        window.__layoutReads = 0;
        Element.prototype.getBoundingClientRect = function () {
          if (
            this.classList.contains("transcript") ||
            this.classList.contains("transcript__bottom")
          )
            window.__layoutReads++;
          return original.call(this);
        };
      });
      await page.clock.runFor(300);
      expect(await page.evaluate(() => window.__layoutReads)).toBe(0);
      await transcript.hover();
      const beforeScroll = await transcript.evaluate((element) => element.scrollTop);
      await page.mouse.wheel(0, -1200);
      await expect
        .poll(() => transcript.evaluate((element) => element.scrollTop))
        .toBeLessThan(beforeScroll);
      const anchor = await page.locator(".message__text").evaluateAll((elements) => {
        const visible = elements.find((element) => {
          const rect = element.getBoundingClientRect();
          return rect.top >= 0 && rect.top < 650;
        })!;
        return { text: visible.textContent!, top: visible.getBoundingClientRect().top };
      });
      await state(page, "append");
      await page.clock.runFor(150);
      const after = await page.getByText(anchor.text, { exact: true }).boundingBox();
      expect(Math.abs(after!.y - anchor.top)).toBeLessThan(20);
      await page.getByRole("button", { name: "Jump to latest" }).click();
      await page.getByText("Fix spacing", { exact: true }).waitFor();
      await expect.poll(bottom).toBeLessThan(14);
    } finally {
      await page.close();
    }
  });
  test(`runtime completion collapses automatic details but preserves manual expansion at ${width}px`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    page.setDefaultTimeout(5_000);
    try {
      await page.goto(url);
      const details = page.getByText("Header spacing task details", { exact: true });
      await details.waitFor();
      expect(await page.locator(".details-button").count()).toBe(0);
      await state(page, "reply");
      await details.waitFor({ state: "hidden" });
      const toggle = page.getByRole("button", { name: "Show details", exact: true });
      await toggle.waitFor();
      await toggle.click();
      await details.waitFor();
      await state(page, "delivery");
      await page.getByText("Spacing worker completed", { exact: true }).waitFor();
      await details.waitFor();
      await state(page, "finished");
      await page.getByText("Spacing live", { exact: true }).waitFor();
      await page
        .getByText("Spacing worker completed", { exact: true })
        .waitFor({ state: "hidden" });
      await details.waitFor();
      await page.getByRole("button", { name: "Collapse details", exact: true }).click();
      await details.waitFor({ state: "hidden" });
      await page.getByRole("button", { name: "Show details", exact: true }).first().click();
      await details.waitFor();
      await state(page, "switch");
      await details.waitFor({ state: "hidden" });
      expect(
        await page.getByRole("button", { name: "Collapse details", exact: true }).count(),
      ).toBe(0);
      await state(page, "always");
      await details.waitFor();
      expect(await page.locator(".details-button").count()).toBe(0);
    } finally {
      await page.close();
    }
  });
  test(`stalled stream retry clears partial text, shows Retrying… 2/5 cleanly and settles without duplicates at ${width}px`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    page.setDefaultTimeout(5_000);
    try {
      await page.goto(url);
      await state(page, "stream-retry-partial");
      await page.getByText("Abandoned partial draft", { exact: true }).waitFor();
      await state(page, "stream-retry-2");
      await page.getByText("Abandoned partial draft", { exact: true }).waitFor({ state: "hidden" });
      const status = page.getByRole("status").filter({ hasText: "Retrying… 2/5" });
      await status.waitFor();
      const box = await status.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
      const overflow = await page.evaluate(() => {
        const scroller = document.querySelector(".transcript");
        return scroller ? scroller.scrollWidth - scroller.clientWidth : -1;
      });
      expect(overflow).toBe(0);
      await state(page, "stream-retry-recovered");
      await status.waitFor({ state: "hidden" });
      await page.getByText("Clean reply after retry", { exact: true }).waitFor();
      expect(await page.getByText("Abandoned partial draft").count()).toBe(0);
    } finally {
      await page.close();
    }
  });
}

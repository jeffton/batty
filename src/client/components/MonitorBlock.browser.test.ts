// @vitest-environment node
import { chromium } from "playwright-core";
import { expect, test } from "vite-plus/test";
import { createTestBrowserServer } from "../test/browser-fixture";

const rejected = "I cannot adjust this harmless heading.";
const blockedTool = 'bash({"command":"rm -rf /tmp/forbidden"})';

test("rejected replies and tool calls render once in a unified dashed card live and after reload", async () => {
  const server = await createTestBrowserServer();
  const browser = await chromium.launch({ headless: true });
  try {
    await server.listen();
    const url = `${server.resolvedUrls!.local[0]}src/client/components/SessionTranscript.fixture.html`;
    const page = await browser.newPage({ viewport: { width: 390, height: 850 } });
    page.setDefaultTimeout(5_000);
    const state = (detail: string) =>
      page.evaluate(
        (detail) => document.dispatchEvent(new CustomEvent("fixture-state", { detail })),
        detail,
      );
    const card = page.locator(".monitor-block");
    const oldBubble = page.locator(".message--assistant").getByText(rejected, { exact: true });
    const delivered = page
      .locator(".message--assistant")
      .getByText("Spacing live", { exact: true });

    async function assertUnifiedReply(expectDelivered: boolean) {
      await card.getByText(rejected, { exact: true }).waitFor();
      expect(await card.evaluate((element) => getComputedStyle(element).borderTopStyle)).toBe(
        "dashed",
      );
      expect(await oldBubble.count()).toBe(0);
      expect(await page.getByText(rejected, { exact: true }).count()).toBe(1);
      expect(await card.locator("details").getAttribute("open")).toBeNull();
      await card.locator("summary").click();
      await card.getByText("98%", { exact: true }).waitFor();
      // Expanding details must never duplicate the rejected message text.
      expect(await page.getByText(rejected, { exact: true }).count()).toBe(1);
      if (expectDelivered) await delivered.waitFor();
      else expect(await delivered.count()).toBe(0);
    }

    // 1. Live reply rejection: immediately becomes one dashed card before fallback completes.
    await page.goto(url);
    await state("monitor-stream");
    await oldBubble.waitFor();
    await state("monitor-pending");
    await page.locator('[data-entry-key="message:10"]').waitFor();
    await state("monitor-rejected");
    await assertUnifiedReply(false);
    await state("monitor-delivered");
    await delivered.waitFor();
    expect(await page.getByText(rejected, { exact: true }).count()).toBe(1);

    // 2. Reloaded reply rejection matches live display.
    await page.goto(`${url}?monitor=reload`);
    await page.reload();
    await assertUnifiedReply(true);

    // 3. Live tool-call rejection: replaces pending tool-call block with one unified dashed card.
    async function assertUnifiedTool(expectDelivered: boolean) {
      await card.getByText(blockedTool, { exact: true }).waitFor();
      expect(await card.evaluate((element) => getComputedStyle(element).borderTopStyle)).toBe(
        "dashed",
      );
      expect(await page.locator(".tool-call").count()).toBe(0);
      expect(await page.getByText(blockedTool, { exact: true }).count()).toBe(1);
      expect(await card.locator("details").getAttribute("open")).toBeNull();
      await card.locator("summary").click();
      await card.getByText("96%", { exact: true }).waitFor();
      expect(await page.getByText(blockedTool, { exact: true }).count()).toBe(1);
      if (expectDelivered) await delivered.waitFor();
      else expect(await delivered.count()).toBe(0);
    }

    await page.goto(url);
    await state("monitor-tool-pending");
    await page.locator(".tool-call").waitFor();
    await state("monitor-tool-rejected");
    await assertUnifiedTool(false);
    await state("monitor-tool-delivered");
    await delivered.waitFor();
    expect(await page.getByText(blockedTool, { exact: true }).count()).toBe(1);

    // 4. Reloaded tool-call rejection matches live display.
    await page.goto(`${url}?monitor=tool-reload`);
    await page.reload();
    await assertUnifiedTool(true);
  } finally {
    await browser.close();
    await server.close();
  }
});

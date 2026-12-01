import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { defineDoc, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Page } from "patchright";
import type { BrowserActionInput } from "./browser-schemas";
import { browserAbortable } from "./browser-abort";
import type { BrowserSession } from "./browser-pages";

type BrowserTarget = { pageId: string; targetId: string };
type BrowserCheckpoint =
  | { phase: "initial" }
  | (BrowserTarget & { phase: "target"; document: string; url: string })
  | (BrowserTarget & { phase: "read" });

const BrowserCallDoc = defineDoc<{ checkpoint: BrowserCheckpoint | null }>({
  kind: "batty.browser-call",
  scope: "task",
  version: 1,
  checkpointWhen: () => false,
  initial: () => ({ checkpoint: null }),
});

export interface BrowserRecovery {
  marker: string;
  checkpoint: BrowserCheckpoint | null;
  save(checkpoint: BrowserCheckpoint): Promise<void>;
}

export function browserReplayPolicy(args: unknown): "safe" | "unsafe" {
  const input = args as Partial<BrowserActionInput>;
  if (input?.action === "open") return "safe";
  return !input?.cloud &&
    !input?.viewport &&
    ["pages", "frames", "snapshot", "screenshot"].includes(input?.action ?? "")
    ? "safe"
    : "unsafe";
}

export async function browserRecovery(
  api: ToolExecutionApi,
  ctx: Context,
): Promise<BrowserRecovery> {
  const identity = JSON.stringify([api.conversationId, api.taskId, api.callId]);
  return {
    marker: `about:blank#batty-open-${createHash("sha256").update(identity).digest("hex")}`,
    checkpoint: (await api.snapshot(BrowserCallDoc, api.taskId, ctx))?.checkpoint ?? null,
    save: async (checkpoint) => {
      await api.commit(async (tx) => {
        (await tx.doc(BrowserCallDoc, api.taskId)).checkpoint = checkpoint;
      }, ctx);
    },
  };
}

export async function recoverableNewPage(
  session: BrowserSession,
  marker: string,
  signal?: AbortSignal,
): Promise<Page> {
  const cdp = await session.browser.newBrowserCDPSession();
  try {
    signal?.throwIfAborted();
    const [page] = await browserAbortable(
      Promise.all([
        session.context.waitForEvent("page", { predicate: (page) => page.url() === marker }),
        cdp.send("Target.createTarget", { url: marker }),
      ]),
      signal,
    );
    return page;
  } finally {
    await cdp.detach();
  }
}

export async function currentBrowserDocument(session: BrowserSession, page: Page) {
  const cdp = await session.context.newCDPSession(page);
  try {
    const [
      {
        frameTree: { frame },
      },
      { targetInfo },
      history,
    ] = await Promise.all([
      cdp.send("Page.getFrameTree"),
      cdp.send("Target.getTargetInfo"),
      cdp.send("Page.getNavigationHistory"),
    ]);
    return {
      targetId: targetInfo.targetId,
      document: frame.loaderId,
      url: page.url(),
      originalUrl: history.entries[history.currentIndex]?.userTypedURL,
    };
  } finally {
    await cdp.detach();
  }
}

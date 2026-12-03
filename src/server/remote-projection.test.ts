// @vitest-environment node
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { RemoteWorkers } from "./remote-workers";
import type { Runtime } from "./runtime";
import type { NodeSessionEvent } from "../shared/node-api";
import type { SessionState } from "../shared/types";
import { applyServerEvent } from "../client/lib/session-events";
import { RpcError } from "../shared/rpc";

function sourceState(revision: number, text: string): SessionState {
  return {
    id: "123",
    sessionId: "123",
    streamId: `remote-${revision}`,
    revision,
    workspaceId: "work",
    cwd: "/remote/work",
    thinkingLevel: "off",
    availableThinkingLevels: ["off"],
    isStreaming: true,
    pendingMessageCount: 0,
    updatedAt: 1,
    contextTokens: null,
    contextWindow: null,
    contextPercent: null,
    totalMessageCount: 0,
    hasMoreMessages: false,
    messages: [],
    activeTools: [],
    canStopSubagent: true,
    activeAssistant: {
      id: "partial",
      role: "assistant",
      timestamp: 1,
      turnPhase: "pending",
      blocks: [{ type: "text", text }],
    },
  };
}

test("peer streams share the owner revision clock even when the peer restarts", async () => {
  const root = await mkdtemp(join(tmpdir(), "batty-remote-clock-"));
  let revision = 10;
  const runtime = {
    config: { battyDir: root },
    streamId: "local",
    nextRevision: () => ++revision,
  } as unknown as Runtime;
  const remotes = await RemoteWorkers.open(runtime);
  try {
    await remotes.access.addConnection({
      id: "work",
      label: "Work",
      url: "https://work.example/",
      token: "fixture",
    });
    let client: SessionState | undefined;
    for (const [peerRevision, text] of [
      [9000, "first"],
      [1, "after peer restart"],
    ] as const) {
      const events = new ReadableStream<NodeSessionEvent>({
        start(controller) {
          controller.enqueue({ type: "reset", state: sourceState(peerRevision, text) });
          controller.close();
        },
      });
      const request = vi.spyOn(remotes, "requestNode").mockResolvedValue({ value: null, events });
      const stream = await remotes.watch(
        "remote:work:123",
        undefined,
        new AbortController().signal,
        async (state) => state,
      );
      const reader = stream.getReader();
      const item = await reader.read();
      if (item.done) throw new Error("Missing peer reset");
      client = applyServerEvent(client, item.value);
      expect(client).toMatchObject({
        streamId: "local",
        revision,
        sessionId: "remote:work:123",
        activeAssistant: { blocks: [{ type: "text", text }] },
      });
      expect((await reader.read()).done).toBe(true);
      request.mockRestore();
    }
  } finally {
    await remotes.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("old transcript copies remain untouched and are not an offline data source", async () => {
  const root = await mkdtemp(join(tmpdir(), "batty-old-mirror-"));
  const directory = join(root, ".batty", "remote-mirrors");
  await mkdir(directory, { recursive: true });
  const historical = join(directory, "work-123.json");
  const original = JSON.stringify({ messages: [{ text: "saved copy" }] });
  await writeFile(historical, original);
  const remotes = await RemoteWorkers.open({ config: { battyDir: root } } as Runtime);
  try {
    await remotes.access.addConnection({
      id: "work",
      label: "Work",
      url: "https://work.example/",
      token: "fixture",
    });
    vi.spyOn(remotes, "requestNode").mockRejectedValue(new RpcError("OFFLINE", "Peer is offline"));
    await expect(remotes.messages("remote:work:123")).rejects.toMatchObject({ code: "OFFLINE" });
    expect(await readFile(historical, "utf8")).toBe(original);
    expect(remotes.list()).toEqual([]);
  } finally {
    await remotes.close();
    await rm(root, { recursive: true, force: true });
  }
});

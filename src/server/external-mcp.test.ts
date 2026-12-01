// @vitest-environment node
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vite-plus/test";
import {
  externalMcpDeadline,
  startExternalMcpBridge,
  type ExternalMcpResult,
} from "./external-mcp";

const receipt = {
  name: "receipt",
  description: "Return the bound session receipt",
  inputSchema: { type: "object", properties: {} },
};

function post(url: string | URL, message: Record<string, unknown>, init?: RequestInit) {
  return fetch(url, {
    ...init,
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      ...init?.headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", ...message }),
  });
}

it("exposes only the registered catalog and preserves image/error results over scoped MCP", async () => {
  const result: ExternalMcpResult = {
    content: [
      { type: "text", text: "Could not capture the requested page" },
      { type: "image", mimeType: "image/png", data: "dGVzdA==" },
    ],
    isError: true,
  };
  const call = vi.fn(async (_name, _args, _signal, deliver) => deliver(result));
  const otherCall = vi.fn(async () => {});
  const bridge = await startExternalMcpBridge([receipt], call);
  const other = await startExternalMcpBridge([], otherCall);
  const { url } = bridge.mcpServer;
  try {
    expect(new URL(url).hostname).toBe("127.0.0.1");
    const initialize = await post(url, {
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    await expect(initialize.json()).resolves.toMatchObject({
      id: 1,
      result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
    });
    expect((await post(url, { method: "notifications/initialized" })).status).toBe(202);
    expect((await fetch(url)).status).toBe(405);
    const tools = await post(url, { id: 2, method: "tools/list" });
    await expect(tools.json()).resolves.toMatchObject({ result: { tools: [receipt] } });
    const invocation = { id: 3, method: "tools/call", params: { name: receipt.name } };
    const wrongBridge = new URL(other.mcpServer.url);
    wrongBridge.pathname = new URL(url).pathname;
    expect((await post(wrongBridge, invocation)).status).toBe(404);
    expect(
      (await post(url, invocation, { headers: { Origin: "https://unrelated.test" } })).status,
    ).toBe(403);
    const unknown = await post(url, { ...invocation, params: { name: "getOtherSession" } });
    await expect(unknown.json()).resolves.toMatchObject({ error: { code: -32602 } });
    expect(call).not.toHaveBeenCalled();
    expect(otherCall).not.toHaveBeenCalled();
    const called = await post(url, invocation);
    await expect(called.json()).resolves.toEqual({ id: 3, jsonrpc: "2.0", result });
    expect(call).toHaveBeenCalledWith(
      receipt.name,
      {},
      expect.any(AbortSignal),
      expect.any(Function),
    );
  } finally {
    await Promise.all([bridge.close(), other.close()]);
  }
  await expect(post(url, { id: 4, method: "tools/list" })).rejects.toThrow();
});

it.each(["before FIN", "after FIN"])(
  "classifies an explicit MCP deadline %s without inferring one from elapsed time",
  async (order) => {
    const started = Promise.withResolvers<void>();
    const reason = Promise.withResolvers<unknown>();
    const bridge = await startExternalMcpBridge([receipt], async (_name, _args, signal) => {
      started.resolve();
      await new Promise<void>((resolve) =>
        signal.addEventListener(
          "abort",
          () => {
            reason.resolve(signal.reason);
            resolve();
          },
          { once: true },
        ),
      );
    });
    const client = new AbortController();
    const response = post(
      bridge.mcpServer.url,
      { id: 42, method: "tools/call", params: { name: receipt.name } },
      { signal: client.signal },
    ).catch(() => undefined);
    try {
      await started.promise;
      if (order === "after FIN") {
        client.abort();
        await response;
      }
      await post(bridge.mcpServer.url, {
        method: "notifications/cancelled",
        params: { requestId: 42, reason: "context deadline exceeded" },
      });
      expect(await reason.promise).toBe(externalMcpDeadline);
      await response;
    } finally {
      await bridge.close();
    }
  },
);

for (const action of ["MCP cancellation", "HTTP disconnect", "bridge closure"] as const) {
  it(`aborts an in-flight call on ${action}`, async () => {
    const started = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const bridge = await startExternalMcpBridge(
      [receipt],
      async (_name, _args, signal, deliver) => {
        signal.addEventListener("abort", () => aborted.resolve(), { once: true });
        started.resolve();
        await finish.promise;
        await deliver({ content: [] });
      },
    );
    const { url } = bridge.mcpServer;
    const client = new AbortController();
    const invocation = post(
      url,
      { id: 3, method: "tools/call", params: { name: receipt.name } },
      { signal: client.signal },
    );
    const completed = invocation.catch((error: unknown) => error);
    try {
      await started.promise;
      if (action === "MCP cancellation") {
        expect(
          (await post(url, { method: "notifications/cancelled", params: { requestId: 3 } })).status,
        ).toBe(202);
        expect((await invocation).status).toBe(204);
      } else {
        if (action === "HTTP disconnect") client.abort();
        else await bridge.close();
        expect(await completed).toBeInstanceOf(Error);
        if (action === "HTTP disconnect") await delay(100);
        finish.resolve();
      }
      await aborted.promise;
    } finally {
      finish.resolve();
      await bridge.close();
    }
  });
}

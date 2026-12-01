import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export interface ExternalMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ExternalMcpResult {
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  isError?: boolean;
}

type ExternalMcpCall = (
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  deliver: (result: ExternalMcpResult) => Promise<void>,
) => Promise<void>;

export const externalMcpDeadline = Symbol("MCP reply deadline");
type RequestId = string | number;
const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRequestId(value: unknown): value is RequestId {
  return typeof value === "string" || (typeof value === "number" && Number.isInteger(value));
}

function sendJson(response: ServerResponse, body: unknown, status = 200) {
  if (response.destroyed || response.writableEnded) return;
  const json = JSON.stringify(body);
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(json);
}

function sendError(
  response: ServerResponse,
  id: RequestId | null,
  code: number,
  message: string,
  status = 200,
) {
  sendJson(response, { jsonrpc: "2.0", id, error: { code, message } }, status);
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  request.setEncoding("utf8");
  let body = "";
  for await (const chunk of request) body += chunk;
  return JSON.parse(body);
}

function toolError(text: string): ExternalMcpResult {
  return { isError: true, content: [{ type: "text", text }] };
}

export async function startExternalMcpBridge(
  tools: readonly ExternalMcpTool[],
  call: ExternalMcpCall,
) {
  const catalog = structuredClone(
    tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
  );
  const names = new Set(catalog.map(({ name }) => name));
  const requests = new Map<RequestId, { abort(): void; cancel(reason?: string): void }>();
  const route = `/mcp/${randomBytes(32).toString("base64url")}`;
  let host: string;
  let closed: Promise<void> | undefined;

  async function callTool(id: RequestId, params: unknown, response: ServerResponse) {
    if (!isObject(params) || typeof params.name !== "string" || !names.has(params.name)) {
      sendError(response, id, -32602, "Unknown tool");
      return;
    }
    const args = params.arguments === undefined ? {} : params.arguments;
    if (!isObject(args) || requests.has(id)) {
      sendError(response, id, -32602, "Invalid arguments or duplicate request ID");
      return;
    }

    const controller = new AbortController();
    const abort = () => controller.abort();
    let disconnect: NodeJS.Timeout | undefined;
    // AGY sends the cancellation reason on a separate loopback connection, sometimes after FIN.
    const disconnected = () => {
      disconnect = setTimeout(abort, 1000).unref();
    };
    requests.set(id, {
      abort,
      cancel(reason) {
        controller.abort(reason === "context deadline exceeded" ? externalMcpDeadline : reason);
        if (!response.destroyed && !response.writableEnded) response.writeHead(204).end();
      },
    });
    response.once("close", disconnected);
    try {
      await call(params.name, args, controller.signal, async (result) => {
        if (!response.destroyed && !controller.signal.aborted) {
          const closed = once(response, "close", { signal: controller.signal });
          sendJson(response, { jsonrpc: "2.0", id, result });
          await closed;
          if (response.writableFinished) return;
        }
        if (!controller.signal.aborted) await once(controller.signal, "abort");
        controller.signal.throwIfAborted();
      });
    } catch (error) {
      if (!controller.signal.aborted) {
        console.error("Batty external tool execution failed:", params.name, error);
        sendJson(response, {
          jsonrpc: "2.0",
          id,
          result: toolError("Batty tool execution failed"),
        });
      }
    } finally {
      clearTimeout(disconnect);
      response.off("close", disconnected);
      requests.delete(id);
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const origin = request.headers.origin;
    if (request.headers.host !== host || (origin !== undefined && origin !== `http://${host}`)) {
      response.writeHead(403).end();
      return;
    }
    if (request.url !== route || closed) {
      response.writeHead(404).end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    if (
      request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json"
    ) {
      response.writeHead(415).end();
      return;
    }
    const version = request.headers["mcp-protocol-version"];
    if (version !== undefined && (typeof version !== "string" || !versions.includes(version))) {
      sendError(response, null, -32600, "Unsupported MCP protocol version", 400);
      return;
    }

    let message: unknown;
    try {
      message = await readJson(request);
    } catch {
      sendError(response, null, -32700, "Invalid JSON", 400);
      return;
    }
    if (response.destroyed || closed) return;
    if (!isObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      sendError(response, null, -32600, "Invalid JSON-RPC request", 400);
      return;
    }
    const { id, method, params } = message;
    if (id === undefined) {
      if (
        method === "notifications/cancelled" &&
        isObject(params) &&
        isRequestId(params.requestId)
      ) {
        requests
          .get(params.requestId)
          ?.cancel(typeof params.reason === "string" ? params.reason : undefined);
      }
      response.writeHead(202).end();
      return;
    }
    if (!isRequestId(id)) {
      sendError(response, null, -32600, "Invalid request ID", 400);
      return;
    }
    const reply = (result: unknown) => sendJson(response, { jsonrpc: "2.0", id, result });
    switch (method) {
      case "initialize": {
        const requested = isObject(params) ? params.protocolVersion : undefined;
        reply({
          protocolVersion:
            typeof requested === "string" && versions.includes(requested) ? requested : versions[0],
          capabilities: { tools: {} },
          serverInfo: { name: "batty", version: "1" },
        });
        break;
      }
      case "ping":
        reply({});
        break;
      case "tools/list":
        reply({ tools: catalog });
        break;
      case "tools/call":
        await callTool(id, params, response);
        break;
      default:
        sendError(response, id, -32601, "Method not found");
    }
  }

  const server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (response.headersSent) response.destroy();
      else sendError(response, null, -32603, "MCP request failed", 500);
    });
  });
  const listen = await new Promise<{ port: number }>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(server.address() as { port: number });
    });
  });
  host = `127.0.0.1:${listen.port}`;

  return {
    mcpServer: { type: "http" as const, name: "batty", url: `http://${host}${route}`, headers: [] },
    // Transport teardown signals ongoing calls; it does not wait for them to settle.
    close() {
      closed ??= new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        for (const request of requests.values()) request.abort();
        server.closeAllConnections();
      });
      return closed;
    },
  };
}

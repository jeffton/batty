import { once } from "node:events";
import type { FastifyInstance } from "fastify";
import WebSocket from "ws";

export async function connectTestWebSocket(
  app: FastifyInstance,
  path: string,
  headers: Record<string, string>,
  onInit?: (socket: WebSocket) => void,
) {
  if (!app.server.listening) await app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = app.server.address() as { port: number };
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
  onInit?.(socket);
  await once(socket, "open");
  return socket;
}

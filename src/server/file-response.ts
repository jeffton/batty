import path from "node:path";
import type { FastifyReply } from "fastify";

import { normalizeMediaType, isSafeInlineMediaType } from "@/shared/passive-media";

function attachmentDisposition(filename: string): string {
  const safeName = path.basename(filename) || "download";
  return `attachment; filename*=UTF-8''${encodeURIComponent(safeName)}`;
}

export function applyFileResponseHeaders(
  reply: FastifyReply,
  options: { mimeType?: string; filename: string; forceDownload?: boolean },
): boolean {
  const mediaType = normalizeMediaType(options.mimeType);
  const passive = isSafeInlineMediaType(mediaType);
  const inline = !options.forceDownload && passive;
  reply.header("X-Content-Type-Options", "nosniff");
  reply.type(passive ? mediaType : "application/octet-stream");
  if (!inline) {
    reply.header("Content-Disposition", attachmentDisposition(options.filename));
    reply.header("Content-Security-Policy", "sandbox");
  }
  return inline;
}

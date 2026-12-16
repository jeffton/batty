import fastify from "fastify";
import { describe, expect, it } from "vite-plus/test";
import { applyFileResponseHeaders } from "./file-response";
import { isSafeInlineMediaType } from "@/shared/passive-media";

describe("file-response headers", () => {
  it.each([
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "image/avif",
    "video/mp4",
    "video/quicktime",
    "video/mp2t",
    "video/webm",
  ])("allows passive media %s inline with nosniff", async (mimeType) => {
    expect(isSafeInlineMediaType(mimeType)).toBe(true);
    const app = fastify();
    app.get("/file", async (_request, reply) => {
      const inline = applyFileResponseHeaders(reply, { mimeType, filename: "sample.bin" });
      expect(inline).toBe(true);
      return reply.send("ok");
    });
    const response = await app.inject("/file");
    expect(response.statusCode).toBe(200);
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["content-type"]).toContain(mimeType);
    expect(response.headers["content-disposition"]).toBeUndefined();
    expect(response.headers["content-security-policy"]).toBeUndefined();
    await app.close();
  });

  it.each([
    ["image/svg+xml", "probe.svg"],
    ["text/html", "index.html"],
    ["application/xhtml+xml", "page.xhtml"],
    ["text/xml", "doc.xml"],
    ["application/javascript", "script.js"],
    ["application/octet-stream", "unknown.bin"],
  ])(
    "forces attachment and sandbox CSP for active or unknown type %s",
    async (mimeType, filename) => {
      expect(isSafeInlineMediaType(mimeType)).toBe(false);
      const app = fastify();
      app.get("/file", async (_request, reply) => {
        const inline = applyFileResponseHeaders(reply, { mimeType, filename });
        expect(inline).toBe(false);
        return reply.send("<svg/>");
      });
      const response = await app.inject("/file");
      expect(response.statusCode).toBe(200);
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(response.headers["content-type"]).toBe("application/octet-stream");
      expect(response.headers["content-disposition"]).toBe(
        `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      );
      expect(response.headers["content-security-policy"]).toBe("sandbox");
      await app.close();
    },
  );

  it("forces attachment when forceDownload is true even for passive PNG", async () => {
    const app = fastify();
    app.get("/file", async (_request, reply) => {
      const inline = applyFileResponseHeaders(reply, {
        mimeType: "image/png",
        filename: "pic.png",
        forceDownload: true,
      });
      expect(inline).toBe(false);
      return reply.send("png");
    });
    const response = await app.inject("/file");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["content-disposition"]).toBe("attachment; filename*=UTF-8''pic.png");
    expect(response.headers["content-security-policy"]).toBe("sandbox");
    await app.close();
  });
});

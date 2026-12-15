import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import type { Worker } from "node:worker_threads";
import { gzipSync } from "node:zlib";
import { closeSharedBrowser } from "./browser-runtime";
import { once } from "node:events";
import { expect, test, vi } from "vite-plus/test";
import { runWebSearch } from "./web-search";

test("web content extracts HTML articles without loading scripts or resources", async () => {
  const requests: string[] = [];
  const paragraph =
    "A dependency maintenance article explains practical browser isolation and durable task behavior. ".repeat(
      8,
    );
  const server = createServer((request, response) => {
    requests.push(request.url!);
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(`<!doctype html><html><head><title>2026. Maintenance article</title>
      <script src="/external.js"></script><link rel="stylesheet" href="/external.css">
      </head><body><nav>Navigation noise</nav><article><h1>2026. <em>Maintenance</em> article</h1>
      <p>${paragraph}</p><p>Read the <a href="/guide">maintenance guide</a>.</p>
      <pre><code>pnpm check</code></pre>
      <table><thead><tr><th>Package</th><th>Result</th></tr></thead>
      <tbody><tr><td>Vue</td><td>Aligned</td></tr></tbody></table></article>
      <script>document.querySelector('article').remove()</script></body></html>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const result = await runWebSearch({
      action: "content",
      apiKey: "unused-local-fixture",
      url: `${base}/article`,
    });
    expect(result.details.content).toMatch(/^# 2026\. Maintenance article\n\nA dependency/);
    expect(result.details.content).toContain(paragraph.trim());
    expect(result.details.content).toContain(`[maintenance guide](${base}/guide)`);
    expect(result.details.content).toContain("```\npnpm check\n```");
    expect(result.details.content).toContain("| Vue | Aligned |");
    expect(result.details.content).not.toContain("Navigation noise");
    expect(result.details.content).not.toContain("document.querySelector");
    expect(requests).toEqual(["/article"]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

const limit = 5 * 1024 * 1024;
const oversized = "Error: Page exceeds the 5 MiB size limit";

async function serve(handler: RequestListener, test: (base: string) => Promise<void>) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await test(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function content(url: string, signal?: AbortSignal) {
  return (await runWebSearch({ action: "content", url, apiKey: "fixture" }, signal)).details
    .content;
}

test("stops oversized declared, chunked and gzip responses without parsing or retrying", async () => {
  const requests: string[] = [];
  const closed: Promise<unknown>[] = [];
  const compressed = gzipSync(Buffer.alloc(18_400_000, "a"));
  await serve(
    (request, response) => {
      requests.push(request.url!);
      closed.push(once(response, "close"));
      response.setHeader("Content-Type", "text/html");
      if (request.url === "/declared") {
        response.setHeader("Content-Length", 18_400_000);
        response.flushHeaders();
      } else if (request.url === "/chunked") {
        response.write(Buffer.alloc(limit + 1, "a"));
      } else {
        response.setHeader("Content-Encoding", "gzip");
        response.end(compressed);
      }
    },
    async (base) => {
      const paths = ["/declared", "/chunked", "/gzip"];
      for (const path of paths) expect(await content(base + path)).toBe(oversized);
      await Promise.all(closed);
      expect(requests).toEqual(paths);
    },
  );
});

test("preserves complete articles at the byte limit after redirects", async () => {
  const article =
    "<article><h1>Archive</h1><p>" +
    "Complete text including blå water. ".repeat(2000) +
    '<a href="source">Last link</a></p></article>';
  const bytes = Buffer.byteLength(article);
  await serve(
    (request, response) => {
      if (request.url === "/start") {
        response.writeHead(302, { Location: "/end/index.html" }).end();
        return;
      }
      response.setHeader("Content-Type", "text/html");
      response.end(article + "<!--" + " ".repeat(limit - bytes - 7) + "-->");
    },
    async (base) => {
      const result = await content(base + "/start");
      expect(result?.match(/blå water/g)).toHaveLength(2000);
      expect(result?.endsWith(`[Last link](${base}/end/source)`)).toBe(true);
    },
  );
}, 15_000);

test("rejects oversized Brave responses and retains good siblings in includeContent", async () => {
  const mock = vi.spyOn(globalThis, "fetch");
  try {
    const search = {
      action: "search" as const,
      apiKey: "fixture",
      query: "news",
      includeContent: true,
    };
    mock.mockResolvedValueOnce(new Response("x".repeat(limit + 1)));
    await expect(runWebSearch(search)).rejects.toThrow("5 MiB");
    await serve(
      (request, response) => {
        response.setHeader("Content-Type", "text/plain");
        response.end(request.url === "/large" ? "å".repeat(limit / 2 + 1) : "complete");
      },
      async (base) => {
        mock.mockResolvedValueOnce(
          Response.json({ web: { results: [{ url: base + "/large" }, { url: base + "/small" }] } }),
        );
        const result = await runWebSearch(search);
        expect(result.details.results?.map((row) => row.content)).toEqual([oversized, "complete"]);
        expect(result.text).toContain(oversized);
      },
    );
  } finally {
    mock.mockRestore();
  }
});

test("cancels a full enrichment batch without starting queued downloads", async () => {
  const mock = vi.spyOn(globalThis, "fetch");
  const started = Promise.withResolvers<void>();
  let inFlight = 0;
  try {
    await serve(
      (request, response) => {
        response.setHeader("Content-Type", "text/plain");
        if (request.url === "/next") {
          response.end("next page");
          return;
        }
        response.write("started");
        if (++inFlight === 4) started.resolve();
      },
      async (base) => {
        const controller = new AbortController();
        const results = Array.from({ length: 20 }, (_, i) => ({ url: base + "/" + i }));
        mock.mockResolvedValueOnce(Response.json({ web: { results } }));
        const pending = runWebSearch(
          { apiKey: "fixture", action: "search", query: "many", count: 20, includeContent: true },
          controller.signal,
        );
        await started.promise;
        controller.abort(new Error("stop search"));
        await expect(pending).rejects.toThrow("stop search");
        expect(await content(base + "/next")).toBe("next page");
        expect(mock).toHaveBeenCalledTimes(6);
      },
    );
  } finally {
    mock.mockRestore();
  }
});

test("aborts in-flight web requests, including their response streams", async () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  const { promise: disconnected, resolve: disconnect } = Promise.withResolvers<void>();
  await serve(
    (_, response) => {
      response.on("close", disconnect);
      response.writeHead(200, { "content-type": "text/plain" });
      response.write("started", () => resolve());
    },
    async (base) => {
      const controller = new AbortController();
      const pending = content(base, controller.signal);
      await promise;
      controller.abort(new Error("stop web tool"));
      await expect(pending).rejects.toThrow("stop web tool");
      await disconnected;
    },
  );
});

test("a pathological article cannot occupy the main thread and cancellation reaps its parser", async () => {
  await serve(
    (request, response) => {
      if (request.url === "/healthz") {
        response.end("ok");
        return;
      }
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<div>".repeat(25_000));
    },
    async (base) => {
      const controller = new AbortController();
      const started = once(process, "worker");
      const result = content(base, controller.signal);
      const [worker] = (await started) as [Worker];
      await once(worker, "online");
      try {
        expect(await (await fetch(base + "/healthz")).text()).toBe("ok");
      } finally {
        controller.abort(new Error("stop extraction"));
      }
      await expect(result).rejects.toThrow("stop extraction");
      expect(worker.threadId).toBe(-1);
    },
  );
});

test("bounds rendered HTML and preserves bounded raw XML in Chromium", async () => {
  const xml = '<?xml version="1.0"?><foo><bar>Test data</bar></foo>';
  try {
    await serve(
      (request, response) => {
        if (request.headers["sec-fetch-dest"] !== "document") {
          response.writeHead(403).end();
          return;
        }
        if (request.url === "/feed.xml") {
          response.writeHead(200, { "content-type": "application/xml" });
          response.end(xml);
          return;
        }
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        response.end('<body><script>document.body.innerText="æ".repeat(3000000)</script></body>');
      },
      async (base) => {
        expect(await content(base)).toContain(
          "Browser fallback failed: Page exceeds the 5 MiB size limit",
        );
        expect(await content(base + "/feed.xml")).toBe(xml);
      },
    );
  } finally {
    await closeSharedBrowser();
  }
}, 30_000);

function textPdf(): Buffer {
  const stream = "BT /F1 12 Tf 72 720 Td (Dependency PDF extraction) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(pdf);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 6\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

test("web content extracts PDF text through the ESM worker and handles invalid documents", async () => {
  const server = createServer((request, response) => {
    response.writeHead(200, { "Content-Type": "application/pdf" });
    response.end(request.url === "/valid.pdf" ? textPdf() : Buffer.from("not a PDF"));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as { port: number };
  const base = `http://127.0.0.1:${address.port}`;
  try {
    for (const filename of ["valid.pdf", "invalid.pdf", "valid.pdf"]) {
      const result = await runWebSearch({
        action: "content",
        apiKey: "unused-local-fixture",
        url: `${base}/${filename}`,
      });
      if (filename === "valid.pdf") {
        expect(result.details.content).toContain("Dependency PDF extraction");
      } else {
        expect(result.details.content).toContain("Invalid PDF structure");
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

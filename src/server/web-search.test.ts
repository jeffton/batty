import { createServer, request, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import type { Worker } from "node:worker_threads";
import { gzipSync } from "node:zlib";
import { closeSharedBrowser } from "./browser-runtime";
import { once } from "node:events";
import { expect, test, vi } from "vite-plus/test";
import { runWebSearch, runWebSearchForTests } from "./web-search";
import { createWebProxy, isPublicIpAddress } from "./web-network";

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
    const result = await runWebSearchForTests(
      {
        action: "content",
        apiKey: "unused-local-fixture",
        url: `${base}/article`,
      },
      undefined,
      { allowPrivateAddresses: true },
    );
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
  return (
    await runWebSearchForTests({ action: "content", url, apiKey: "fixture" }, signal, {
      allowPrivateAddresses: true,
    })
  ).details.content;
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
        const result = await runWebSearchForTests(search, undefined, {
          allowPrivateAddresses: true,
        });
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
        const pending = runWebSearchForTests(
          { apiKey: "fixture", action: "search", query: "many", count: 20, includeContent: true },
          controller.signal,
          { allowPrivateAddresses: true },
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
      const result = await runWebSearchForTests(
        {
          action: "content",
          apiKey: "unused-local-fixture",
          url: `${base}/${filename}`,
        },
        undefined,
        { allowPrivateAddresses: true },
      );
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

test("isPublicIpAddress classifies public and non-public IPv4 and IPv6 ranges", () => {
  const publicAddresses = [
    "1.1.1.1",
    "8.8.8.8",
    "93.184.216.34",
    "100.63.255.255",
    "100.128.0.0",
    "172.15.255.255",
    "172.32.0.0",
    "192.167.255.255",
    "192.169.0.0",
    "198.17.255.255",
    "198.20.0.0",
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
    "2a00:1450:4001:81b::200e",
  ];
  for (const address of publicAddresses) {
    expect(isPublicIpAddress(address), address).toBe(true);
  }

  const blockedAddresses = [
    "0.0.0.0",
    "0.1.2.3",
    "10.0.0.1",
    "100.64.0.1",
    "100.127.255.254",
    "127.0.0.1",
    "127.255.255.254",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.254",
    "192.0.0.1",
    "192.0.2.1",
    "192.88.99.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.19.255.254",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "240.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "fc00::1",
    "fd12:3456:789a::1",
    "fe80::1",
    "fe80::1%eth0",
    "fec0::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:169.254.169.254",
    "::ffff:8.8.8.8",
    "64:ff9b::127.0.0.1",
    "64:ff9b::8.8.8.8",
    "64:ff9b:1::1",
    "100::1",
    "2001::1",
    "2001:db8::1",
    "2002:7f00:1::1",
    "3fff::1",
    "not-an-ip",
  ];
  for (const address of blockedAddresses) {
    expect(isPublicIpAddress(address), address).toBe(false);
  }
});

test("default runWebSearch blocks loopback, private, credentialed, and non-HTTP URLs", async () => {
  let serverHits = 0;
  await serve(
    (_request, response) => {
      serverHits++;
      response.end("secret");
    },
    async (base) => {
      const blockedUrls = [
        `${base}/secret`,
        base.replace("127.0.0.1", "localhost") + "/secret",
        "http://[::1]/secret",
        "http://[::ffff:127.0.0.1]/secret",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.1/admin",
        "file:///etc/passwd",
        "ftp://example.com/file.txt",
        "http://user:pass@example.com/",
      ];
      for (const url of blockedUrls) {
        const result = await runWebSearch({ action: "content", apiKey: "fixture", url });
        expect(result.details.content, url).toMatch(/^Error: /);
      }
      expect(serverHits).toBe(0);
    },
  );
});

test("blocks redirects to non-public addresses and caps excessive redirect hops", async () => {
  let internalHits = 0;
  await serve(
    (_request, response) => {
      internalHits++;
      response.end("internal-secret");
    },
    async (internalBase) => {
      await serve(
        (request, response) => {
          if (request.url === "/to-internal") {
            response.writeHead(302, { Location: `${internalBase}/secret` }).end();
            return;
          }
          if (request.url?.startsWith("/loop")) {
            const hop = Number(request.url.split("/")[2] ?? "0");
            response.writeHead(302, { Location: `/loop/${hop + 1}` }).end();
            return;
          }
          response.writeHead(200, { "Content-Type": "text/plain" }).end("ok");
        },
        async (publicBase) => {
          const redirected = await runWebSearchForTests(
            { action: "content", apiKey: "fixture", url: `${publicBase}/to-internal` },
            undefined,
            { allowPrivateOrigins: [publicBase] },
          );
          expect(redirected.details.content).toContain("Blocked non-public address");
          expect(internalHits).toBe(0);

          const looped = await runWebSearchForTests(
            { action: "content", apiKey: "fixture", url: `${publicBase}/loop/0` },
            undefined,
            { allowPrivateOrigins: [publicBase] },
          );
          expect(looped.details.content).toContain("Too many redirects");
        },
      );
    },
  );
});

test("blocks private destinations and browser redirects in Chromium fallback", async () => {
  let internalHits = 0;
  try {
    await serve(
      (_request, response) => {
        internalHits++;
        response.writeHead(200, { "Content-Type": "text/html" });
        response.end("<article><h1>Internal Secret</h1><p>Should never be reached.</p></article>");
      },
      async (internalBase) => {
        await serve(
          (request, response) => {
            if (request.headers["sec-fetch-dest"] !== "document") {
              response.writeHead(403).end();
              return;
            }
            if (request.url === "/browser-redirect") {
              response.writeHead(302, { Location: `${internalBase}/secret` }).end();
              return;
            }
            response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            response.end(`<!doctype html><html><body>
              <article><h1>Public Shell</h1><p>${"Visible public content. ".repeat(15)}</p></article>
              <script>
                fetch(${JSON.stringify(`${internalBase}/api`)}).catch(() => {});
              </script>
            </body></html>`);
          },
          async (publicBase) => {
            const subresource = await runWebSearchForTests(
              { action: "content", apiKey: "fixture", url: `${publicBase}/subresource` },
              undefined,
              { allowPrivateOrigins: [publicBase] },
            );
            expect(subresource.details.content).toContain("Public Shell");
            expect(internalHits).toBe(0);

            const browserRedirect = await runWebSearchForTests(
              { action: "content", apiKey: "fixture", url: `${publicBase}/browser-redirect` },
              undefined,
              { allowPrivateOrigins: [publicBase] },
            );
            expect(browserRedirect.details.content).not.toContain("Internal Secret");
            expect(internalHits).toBe(0);
          },
        );
      },
    );
  } finally {
    await closeSharedBrowser();
  }
}, 30_000);

test("pins resolved DNS address on the HTTP connection without re-resolving", async () => {
  await serve(
    (request, response) => {
      response.writeHead(200, { "Content-Type": "text/plain" });
      response.end(`host=${request.headers.host}`);
    },
    async (base) => {
      const port = new URL(base).port;
      let lookups = 0;
      const result = await runWebSearchForTests(
        { action: "content", apiKey: "fixture", url: `http://pinned.invalid:${port}/check` },
        undefined,
        {
          allowPrivateAddresses: true,
          lookup: async (hostname) => {
            expect(hostname).toBe("pinned.invalid");
            lookups++;
            return [{ address: "127.0.0.1", family: 4 }];
          },
        },
      );
      expect(result.details.content).toBe(`host=pinned.invalid:${port}`);
      expect(lookups).toBe(1);
    },
  );
});

test("browser fallback revisits cookie-setting redirects before rendering the final article", async () => {
  try {
    await serve(
      (req, res) => {
        if (req.url === "/start")
          return void res
            .writeHead(302, { Location: "/end", "Set-Cookie": "fixture=1; Path=/" })
            .end();
        if (req.headers.cookie !== "fixture=1") return void res.writeHead(403).end();
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(
          "<article><h1>Cookie article</h1><p>" + "Accessible text. ".repeat(30) + "</p></article>",
        );
      },
      async (base) => {
        expect(await content(base + "/start")).toContain("Cookie article");
      },
    );
  } finally {
    await closeSharedBrowser();
  }
}, 30_000);

test("renders a DNS-pinned site, including a redirect and JavaScript subresource", async () => {
  const hosts: string[] = [];
  try {
    await serve(
      (req, res) => {
        hosts.push(req.headers.host!);
        if (hosts.length === 1) return void res.writeHead(403).end();
        if (req.url === "/start") return void res.writeHead(302, { Location: "/end" }).end();
        if (req.url === "/page.js") {
          res.writeHead(200, { "Content-Type": "text/javascript" });
          res.end('document.querySelector("h1").textContent = "Rendered article"');
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(
          "<article><h1></h1><p>" +
            "Visible content. ".repeat(30) +
            '</p></article><script src="/page.js"></script>',
        );
      },
      async (base) => {
        const host = "pinned.invalid:" + new URL(base).port;
        const origin = "http://" + host;
        const response = await runWebSearchForTests(
          { action: "content", apiKey: "fixture", url: origin + "/start" },
          undefined,
          {
            allowPrivateOrigins: [origin],
            lookup: async () => [{ address: "127.0.0.1", family: 4 }],
          },
        );
        expect(response.text).toContain("Rendered article");
        expect(hosts.length).toBeGreaterThanOrEqual(4);
        expect(new Set(hosts)).toEqual(new Set([host]));
      },
    );
  } finally {
    await closeSharedBrowser();
  }
}, 30_000);

test("the Chromium proxy pins CONNECT tunnels and rejects private DNS destinations", async () => {
  await serve(
    (_, res) => res.end("tunnel-ok"),
    async (base) => {
      const port = new URL(base).port;
      let lookups = 0;
      const network = await createWebProxy(AbortSignal.timeout(10_000), {
        allowPrivateOrigins: ["https://fixture.invalid:" + port],
        lookup: async () => {
          lookups++;
          return [{ address: "127.0.0.1", family: 4 }];
        },
      });
      try {
        const tunnel = (host: string) => {
          const req = request(network.proxy.server, { method: "CONNECT", path: host + ":" + port });
          req.end();
          return once(req, "connect");
        };
        const [response, socket] = await tunnel("fixture.invalid");
        expect(response.statusCode).toBe(200);
        socket.write("GET / HTTP/1.1\r\nHost: fixture.invalid\r\nConnection: close\r\n\r\n");
        const [data] = await once(socket, "data");
        expect(data.toString()).toContain("tunnel-ok");
        socket.destroy();
        await expect(tunnel("private.invalid")).rejects.toThrow();
        expect(lookups).toBe(2);
      } finally {
        network.close();
      }
    },
  );
});

test("rejects a DNS change to a private address on a same-host redirect", async () => {
  const mock = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.redirect("https://article.invalid/second"));
  let lookups = 0;
  try {
    const response = await runWebSearchForTests(
      { action: "content", apiKey: "fixture", url: "https://article.invalid/first" },
      undefined,
      {
        lookup: async () => [
          { address: ++lookups === 1 ? "93.184.216.34" : "127.0.0.1", family: 4 },
        ],
      },
    );
    expect(response.text).toContain("Blocked non-public address");
    expect(mock).toHaveBeenCalledTimes(1);
    expect(lookups).toBe(2);
  } finally {
    mock.mockRestore();
  }
});

test("rejects a PDF over 25 MiB before parsing", async () => {
  await serve(
    (_, res) => {
      res.writeHead(200, {
        "Content-Type": "application/pdf",
        "Content-Length": 25 * 1024 * 1024 + 1,
      });
      res.flushHeaders();
    },
    async (base) => {
      expect(await content(base)).toContain("PDF exceeds the 25 MiB size limit");
    },
  );
});

test("rejects hostnames that resolve to mixed public and private DNS records", async () => {
  const result = await runWebSearchForTests(
    { action: "content", apiKey: "fixture", url: "http://rebind.invalid/secret" },
    undefined,
    {
      lookup: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ],
    },
  );
  expect(result.details.content).toBe("Error: Blocked non-public address for rebind.invalid");
});

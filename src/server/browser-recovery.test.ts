// @vitest-environment node
import { expect, test } from "vite-plus/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { once } from "node:events";
import { browserReplayPolicy, type BrowserRecovery } from "./browser-recovery";
import { BrowserService } from "./browser-service";
import { browserSessionDirectory } from "./browser-persistence";
import { removeBrowserIsolation } from "./browser-isolation";

test("retry policy does not include stateful browser actions or reads with UI changes", () => {
  for (const action of ["open", "pages", "snapshot", "screenshot", "frames"])
    expect(browserReplayPolicy({ action })).toBe("safe");
  for (const action of ["click", "fill", "evaluate", "reload", "back", "close", "switch", "attach"])
    expect(browserReplayPolicy({ action })).toBe("unsafe");
  expect(browserReplayPolicy({ action: "screenshot", cloud: true })).toBe("unsafe");
  expect(browserReplayPolicy({ action: "snapshot", viewport: { width: 800, height: 600 } })).toBe(
    "unsafe",
  );
});

test.each(["headers", "subresource"] as const)(
  "recovery keeps the same tab with incomplete navigation at %s",
  async (boundary) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "batty-browser-call-recovery-"));
    const owner = "isolated";
    let requests = 0;
    let hold!: (response: http.ServerResponse) => void;
    const blocked = new Promise<http.ServerResponse>((resolve) => (hold = resolve));
    const server = http.createServer((request, response) => {
      response.setHeader("content-type", "text/html");
      if (request.url === "/gate.js") return hold(response);
      if (request.url === "/target") {
        requests++;
        if (boundary === "headers") return hold(response);
        return response.end("<h1>Recovered tab</h1><script src='/gate.js'></script>");
      }
      response.end("<h1>Viewer tab</h1>");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    let service = new BrowserService(undefined, 2, root);
    const marker = "about:blank#batty-open-recovery-test";
    const input = { action: "open", url: `${url}/target`, newPage: true } as const;
    const open = (recovery: BrowserRecovery, signal?: AbortSignal) =>
      service.execute(owner, input, signal, "worker", recovery);
    const restart = async () => {
      await service.dispose();
      service = new BrowserService(undefined, 2, root);
    };
    let checkpoint: BrowserRecovery["checkpoint"] = null;
    const save: BrowserRecovery["save"] = async (value) => {
      checkpoint = value;
    };
    try {
      const original = await service.execute(owner, { action: "open", url }, undefined, "viewer");
      await expect(
        open({
          marker,
          checkpoint,
          save: async () => {
            throw new Error("cut before reservation receipt");
          },
        }),
      ).rejects.toThrow("cut before reservation receipt");
      expect(requests).toBe(0);
      await restart();

      const controller = new AbortController();
      const displaced = open({ marker, checkpoint, save }, controller.signal).catch(
        (error) => error,
      );
      const response = await Promise.race([
        blocked,
        displaced.then((error) => {
          throw error;
        }),
      ]);
      const target = checkpoint as BrowserRecovery["checkpoint"];
      expect(target?.phase).toBe("target");
      service.beginShutdown();
      controller.abort(new Error("host stopping"));
      expect(await displaced).toEqual(new Error("host stopping"));
      await restart();
      if (boundary === "headers") response.end("<h1>Recovered tab</h1>");
      else {
        response.setHeader("content-type", "text/javascript");
        response.end("globalThis.heldScriptLoaded = true");
      }
      const result = await open({ marker, checkpoint, save });
      expect(result.text).toContain("Recovered tab");
      expect(requests).toBe(1);
      expect(result.details.pageId).toBe(target?.phase === "target" ? target.pageId : undefined);
      const capture = new AbortController();
      await expect(
        service.execute(owner, { action: "screenshot" }, capture.signal, "worker", {
          marker,
          checkpoint: null,
          save: async (value) => {
            await save(value);
            service.beginShutdown();
            capture.abort(new Error("host stopping before screenshot receipt"));
          },
        }),
      ).rejects.toThrow("host stopping before screenshot receipt");
      await restart();
      await service.execute(
        owner,
        { action: "switch", pageId: original.details.pageId },
        undefined,
        "worker",
      );
      const screenshot = await service.execute(
        owner,
        { action: "screenshot" },
        undefined,
        "worker",
        {
          marker,
          checkpoint,
          save,
        },
      );
      expect(screenshot.details.pageId).toBe(result.details.pageId);
      expect(screenshot.image?.mimeType).toBe("image/png");
      await fs.rm(path.dirname(screenshot.details.screenshotPath!), {
        recursive: true,
        force: true,
      });
      const pages = await service.execute(owner, { action: "pages" }, undefined, "viewer");
      expect(new Map(pages.details.pages?.map(({ id, active }) => [id, active]))).toEqual(
        new Map([
          [original.details.pageId, true],
          [result.details.pageId, false],
        ]),
      );
    } finally {
      await service.closeSession(owner);
      await service.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await removeBrowserIsolation(browserSessionDirectory(root, owner));
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

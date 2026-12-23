import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { BrowserService } from "./browser-service";
import { removeTestBrowserRoot } from "./test-browser-cleanup";

export async function cloudBrowserFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "batty-cloud-browser-"));
  const website = http.createServer((_, response) =>
    response.end(`<!doctype html>
    <html><head><title>Shared browser</title></head><body style="margin:0;height:3000px">
    <button style="width:160px;height:60px" onclick="window.clicks=(window.clicks||0)+1">Click</button>
    <input style="display:block;width:200px;height:40px" id="text">
    <input id="other"><a href="/next">Next</a></body></html>`),
  );
  website.listen(0, "127.0.0.1");
  await once(website, "listening");
  const url = `http://127.0.0.1:${(website.address() as { port: number }).port}/`;
  const service = new BrowserService(undefined, 4, root);
  return {
    root,
    url,
    service,
    async close() {
      await service.closeSession("shared");
      await service.dispose();
      website.closeAllConnections();
      await new Promise<void>((resolve) => website.close(() => resolve()));
      await removeTestBrowserRoot(root);
    },
  };
}

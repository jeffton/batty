// @vitest-environment node
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import fastify from "fastify";
import vue from "@vitejs/plugin-vue";
import { chromium } from "patchright";
import { expect, test } from "vite-plus/test";
import type { AppConfig } from "@/server/config";
import type { Runtime } from "@/server/runtime";
import { createOwnerRpcHandler, type OwnerRpcServices } from "@/server/owner-rpc";
import {
  fixtureOperation,
  setFixtureRpcHandler,
  waitForFixtureOperation,
} from "../test/socket-fixture";
import { createSite, getSite, setSitePublic } from "@/server/sites";
import { registerSiteRoutes } from "@/server/routes/sites";
import { registerSiteFunction } from "@/server/site-functions";
import { closeBrowserFixtureServer, createBrowserFixtureServer } from "../test/browser-fixture";

test("sandboxed nested site previews call functions and reject stale-document results", async () => {
  const baseUrl = "/nested/app";
  const sitesDir = await fs.mkdtemp(path.join(os.tmpdir(), "batty-site-preview-"));
  const backend = fastify();
  let delayRequests = 0;
  const site = await createSite(sitesDir, baseUrl, "Gallery");
  const prefix = baseUrl;
  await registerSiteFunction(sitesDir, site.descriptor.id, "echo", {
    code: "const input = await tools.input(); return { message: input.message.toUpperCase() };",
  });
  await fs.writeFile(
    path.join(site.directory, "index.html"),
    `<img src="photo.svg" alt="Fixture image"><script src="${prefix}/site-runtime.js"></script><button onclick="batty.call('echo', {message: 'blue animal'}).then(value => document.querySelector('output').textContent = value.message).catch(error => document.querySelector('output').textContent = error.message)">Generate</button><button onclick="batty.call('delay', {message: document.body.dataset.message, ms: Number(document.body.dataset.ms)}).then(value => document.querySelector('output').textContent = value)">Delayed</button><output></output><a href="plain.html">Next page</a>`,
  );
  await fs.writeFile(
    path.join(site.directory, "plain.html"),
    '<a href="next.html">Continue to app</a>',
  );
  await fs.writeFile(
    path.join(site.directory, "next.html"),
    `<output></output><script src="${prefix}/site-runtime.js"></script><script>
      batty.call("echo", { message: "next page" }).then(value => document.querySelector("output").textContent = value.message);
    </script><img src="pending.svg"><a href="./">Home</a>`,
  );
  await fs.writeFile(
    path.join(site.directory, "photo.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10" fill="red"/></svg>',
  );
  backend.decorateRequest("auth", false);
  backend.addHook("onRequest", async (request) => {
    request.auth = request.headers.cookie?.includes("fixture-auth=yes") ?? false;
  });
  registerSiteRoutes({
    app: backend,
    config: { sitesDir, baseUrl } as unknown as AppConfig,
    routePath: (route) => route,
  });
  const backendUrl = await backend.listen({ host: "127.0.0.1", port: 0 });
  const fixture = "src/client/components/SharedSitesList.fixture.html";
  const server = await createBrowserFixtureServer(fixture, {
    plugins: [vue()],
    resolve: { alias: { "@": path.resolve("src") } },
    server: {
      host: "127.0.0.1",
      port: 0,
      proxy: {
        [`${prefix}/site-runtime.js`]: {
          target: backendUrl,
          rewrite: (url) => url.slice(prefix.length),
        },
        [`${prefix}/api/sites`]: {
          target: backendUrl,
          rewrite: (url) => url.slice(prefix.length),
        },
        [`${prefix}/sites`]: { target: backendUrl, rewrite: (url) => url.slice(prefix.length) },
        [`${prefix}/site-preview`]: {
          target: backendUrl,
          rewrite: (url) => url.slice(prefix.length),
        },
        [`${prefix}/site-popover`]: {
          target: backendUrl,
          rewrite: (url) => url.slice(prefix.length),
        },
      },
    },
  });
  setFixtureRpcHandler(
    server,
    createOwnerRpcHandler(
      {
        config: { sitesDir, baseUrl, battyDir: sitesDir },
        tools: {},
      } as unknown as Runtime,
      {} as OwnerRpcServices,
    ),
  );
  const browser = await chromium.launch({ headless: true });
  try {
    await server.listen();
    const origin = server.resolvedUrls!.local[0]!;
    const context = await browser.newContext();
    await context.addCookies([{ name: "fixture-auth", value: "yes", url: origin }]);
    const page = await context.newPage();
    await fixtureOperation(server, page, "site.call", async (input, _context, next) => {
      if (input.name === "delay") delayRequests++;
      return next();
    });
    await page.goto(
      `${origin}${fixture}?${new URLSearchParams({ base: baseUrl, id: site.descriptor.id })}`,
    );
    const siteRead = waitForFixtureOperation(
      server,
      (operation, input) => operation === "site.open" && input.siteId === site.descriptor.id,
    );
    await page.getByRole("button", { name: "Open site", exact: true }).click();
    expect((await siteRead).value).toEqual(site.descriptor);
    const frame = page.frameLocator("iframe");
    await frame.getByAltText("Fixture image").waitFor({ state: "visible" });
    await expect
      .poll(() =>
        frame
          .getByAltText("Fixture image")
          .evaluate((image) => (image as HTMLImageElement).naturalWidth),
      )
      .toBe(20);
    const frameUrl = page
      .frames()
      .find((frame) => frame.parentFrame() !== null)!
      .url();
    const previewSrc = (await page.locator("iframe").getAttribute("src"))!;
    const privateToken = site.browserUrl.split("/").at(-2);
    expect(new URL(frameUrl).pathname).toBe(previewSrc.replace("/entry/", `/${privateToken}/`));
    const imageUrl = await frame.getByAltText("Fixture image").getAttribute("src");
    expect(new URL(imageUrl!, frameUrl).pathname).toBe(`${new URL(frameUrl).pathname}photo.svg`);

    const share = page.getByRole("button", { name: "Share site" });
    await share.click();
    const visibility = page.getByRole("switch", { name: "Public" });
    await visibility.click();
    await expect.poll(() => visibility.isChecked()).toBe(true);
    expect((await getSite(sitesDir, baseUrl, site.descriptor.id)).descriptor.public).toBe(true);
    await visibility.click();
    await expect.poll(() => visibility.isChecked()).toBe(false);
    expect((await getSite(sitesDir, baseUrl, site.descriptor.id)).descriptor.public).toBe(false);

    await page.keyboard.press("Escape");
    await visibility.waitFor({ state: "hidden" });
    await setSitePublic(sitesDir, baseUrl, site.descriptor.id, true);
    await share.click();
    await expect.poll(() => visibility.isChecked()).toBe(true);
    await visibility.click();
    await expect.poll(() => visibility.isChecked()).toBe(false);
    await page.keyboard.press("Escape");
    await visibility.waitFor({ state: "hidden" });
    await frame.getByRole("button", { name: "Generate" }).click();
    await expect
      .poll(() => frame.locator("output").textContent(), { timeout: 10000 })
      .toBe("BLUE ANIMAL");
    expect(await page.locator("iframe").getAttribute("sandbox")).not.toContain("allow-same-origin");
    await frame.getByRole("link", { name: "Next page" }).click();
    // A site may enter its SDK from a document that never claimed a port.
    // Keep the new load pending after the startup script queues its call.
    await page.route("**/pending.svg", async (route) => {
      await frame.getByRole("link", { name: "Home" }).waitFor();
      await route.fulfill({ contentType: "image/svg+xml", body: "<svg/>" });
    });
    await frame.getByRole("link", { name: "Continue to app" }).click();
    await expect
      .poll(() => frame.locator("output").textContent(), { timeout: 10000 })
      .toBe("NEXT PAGE");
    await frame.getByRole("link", { name: "Home" }).click();
    await frame.getByRole("button", { name: "Generate" }).waitFor();
    await registerSiteFunction(sitesDir, site.descriptor.id, "delay", {
      code: "const input = await tools.input(); const end = Date.now() + input.ms; while(Date.now() < end) {} return input.message;",
    });
    const reload = async (marker: string) => {
      const navigation = page.waitForEvent(
        "framenavigated",
        (candidate) => candidate.parentFrame() !== null && candidate.url().includes(marker),
      );
      await page.locator("iframe").evaluate((element, value) => {
        (element as HTMLIFrameElement).src =
          `${element.getAttribute("src")!.split("?")[0]}?${value}`;
      }, marker);
      await navigation;
      await frame.getByRole("button", { name: "Generate" }).waitFor();
    };
    const invoke = async (message: string, ms: number) => {
      await frame.locator("body").evaluate(
        (element, input) => {
          element.dataset.message = input.message;
          element.dataset.ms = String(input.ms);
        },
        { message, ms },
      );
      await frame.getByRole("button", { name: "Delayed", exact: true }).click();
    };
    // Both documents start at request id 1. A WindowProxy survives this reload.
    await reload("first-document");
    await invoke("old-document", 400);
    await expect.poll(() => delayRequests).toBe(1);
    await reload("second-document");
    await invoke("new-document", 900);
    await expect
      .poll(() => frame.locator("output").textContent(), { timeout: 5000 })
      .toBe("new-document");

    const externalReferrers: Array<string | undefined> = [];
    const externalServer = http.createServer((request, response) => {
      externalReferrers.push(request.headers.referer);
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(
        `<!doctype html><output id="bridge">unconnected</output><script>
          addEventListener("message", event => {
            if (event.ports.length || event.data?.nonce) document.querySelector("output").textContent = "unexpected credentials";
          });
        </script><script src="${new URL(`${prefix}/site-runtime.js`, origin).href}"></script><script>
          batty.call("echo", { message: "external" }).then(() => {
            document.querySelector("output").textContent = "unexpected backend access";
          }, () => {
            document.querySelector("output").textContent = "no backend";
          });
        </script>`,
      );
    });
    await new Promise<void>((resolve) => externalServer.listen(0, "127.0.0.1", resolve));
    const externalPort = (externalServer.address() as { port: number }).port;
    const externalUrl = `http://127.0.0.1:${externalPort}/evil`;
    try {
      const externalNavigation = page.waitForEvent(
        "framenavigated",
        (candidate) => candidate.parentFrame() !== null && candidate.url() === externalUrl,
      );
      await frame.locator("body").evaluate((_el, targetUrl) => {
        window.location.href = targetUrl;
      }, externalUrl);
      await externalNavigation;
      await expect.poll(() => frame.locator("#bridge").textContent()).toBe("no backend");
      expect(externalReferrers).toEqual([undefined]);

      const close = page.getByRole("button", { name: "Close site", exact: true });
      const open = page.getByRole("button", { name: "Open site", exact: true });
      await close.click();
      await setSitePublic(sitesDir, baseUrl, site.descriptor.id, true);
      await page.route(
        "**/site-popover/*/*/entry/",
        (route) => route.fulfill({ status: 302, headers: { location: externalUrl } }),
        { times: 1 },
      );
      await open.click();
      await expect.poll(() => frame.locator("#bridge").textContent()).toBe("no backend");
      expect(externalReferrers).toEqual([undefined, undefined]);

      await close.click();
      await open.click();
      expect(await page.locator("iframe").getAttribute("src")).not.toBe(previewSrc);
      await frame.getByRole("button", { name: "Generate" }).click();
      await expect
        .poll(() => frame.locator("output").textContent(), { timeout: 10000 })
        .toBe("BLUE ANIMAL");
    } finally {
      await new Promise<void>((resolve) => {
        externalServer.close(() => resolve());
        externalServer.closeAllConnections();
      });
    }
  } finally {
    await browser.close();
    await closeBrowserFixtureServer(server);
    await backend.close();
    await fs.rm(sitesDir, { recursive: true, force: true });
  }
});

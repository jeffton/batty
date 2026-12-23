import { attachFixtureSocket } from "./socket-fixture";
import { createHash } from "node:crypto";
import path from "node:path";
import { createServer, type InlineConfig, type ServerOptions, type ViteDevServer } from "vite";

export async function createTestBrowserServer(
  options: {
    plugins?: InlineConfig["plugins"];
    proxy?: ServerOptions["proxy"];
    socket?: boolean;
    app?: boolean;
  } = {},
) {
  const { inject } = await import("vite-plus/test");
  const fixtures = inject("browserFixtures");
  const server = await createServer({
    configFile: false,
    root: fixtures,
    appType: options.app ? "spa" : "custom",
    plugins: options.plugins,
    publicDir: fixtures,
    optimizeDeps: { noDiscovery: true },
    server: {
      host: "127.0.0.1",
      port: 0,
      proxy: options.proxy,
      watch: null,
      hmr: false,
      preTransformRequests: false,
    },
  });
  if (options.socket !== false) attachFixtureSocket(server);
  return server;
}

export async function createBrowserFixtureServer(fixture: string, config: InlineConfig) {
  // Keep Vite's dependency cache between runs, with one namespace per fixture.
  // Vite invalidates it when dependencies or optimizer configuration change.
  const cacheDir = path.resolve(
    "node_modules/.vite/batty-fixtures",
    createHash("sha256").update(fixture).digest("hex").slice(0, 16),
  );
  const server = await createServer({
    ...config,
    configFile: false,
    define: { __BATTY_BUILD_ID__: JSON.stringify("dev"), ...config.define },
    cacheDir,
    // Scan both graphs before navigation: discovering app dependencies during a
    // fixture can otherwise reoptimize shared chunks and reload the active page.
    optimizeDeps: {
      entries: [fixture, "src/client/main.ts"],
      // The SFC scanner does not discover this on-demand import.
      include: ["@pierre/diffs", "@pierre/trees"],
    },
  });
  attachFixtureSocket(server);
  return server;
}

// The standalone benchmark is also run against a checkout that disposes its Vite cache here.
export async function closeBrowserFixtureServer(server: ViteDevServer) {
  await server.close();
}

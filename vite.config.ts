import path from "node:path";
import { battyIcons } from "./scripts/batty-icons";
import vue from "@vitejs/plugin-vue";
import { VitePWA } from "vite-plugin-pwa";
import { defineConfig } from "vite-plus";
import { BaseSequencer, type TestSpecification } from "vite-plus/test/node";

// Vitest groups by project name, leaving the slow isolated browser tests at the tail.
// Keep each pool together for worker reuse and mix server Chrome launches with Node work.
class SuiteOrder extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    const ordered = await super.sort(files);
    const others = ordered.filter((file) => file.project.name !== "server");
    others.sort((a, b) => Number(b.project.config.isolate) - Number(a.project.config.isolate));

    const server = ordered.filter((file) => file.project.name === "server");
    const isBrowser = (file: TestSpecification) => path.basename(file.moduleId).includes("browser");
    const browsers = server.filter(isBrowser);
    const rest = server.filter((file) => !isBrowser(file));
    const mixed = rest.flatMap((file, i) => (browsers[i] ? [file, browsers[i]] : [file]));
    return [...others, ...mixed, ...browsers.slice(rest.length)];
  }
}

// These tests require Node's MessageChannel or native Error identity across fetch/DOM calls.
const nativeClientTests = [
  "src/client/lib/api.test.ts",
  "src/client/lib/site-functions.test.ts",
  "src/client/stores/app.test.ts",
];

const mockedServerTests = [
  "src/server/antigravity-settings.test.ts",
  "src/server/durable-bash.test.ts",
  "src/server/native-browser-video-process.test.ts",
  "src/server/browser-display.test.ts",
  "src/server/browser-persistence.test.ts",
  "src/server/web-push.test.ts",
  "src/server/browser-credentials.test.ts",
  "src/server/cloud-browser.test.ts",
  "src/server/websocket-registration.test.ts",
  "src/server/network-probe.test.ts",
  "src/server/maintenance-diagnostics.test.ts",
  "src/server/routes/assistant-agents.test.ts",
];

export default defineConfig({
  base: "./",
  define: { __BATTY_BUILD_ID__: JSON.stringify(process.env.BATTY_BUILD_ID ?? "dev") },
  plugins: [
    vue(),
    battyIcons(),
    {
      name: "build-marker",
      transformIndexHtml: () => [
        {
          tag: "meta",
          attrs: { name: "batty-build", content: process.env.BATTY_BUILD_ID ?? "dev" },
          injectTo: "head",
        },
      ],
    },
    VitePWA({
      strategies: "injectManifest",
      srcDir: "src/client",
      filename: "sw.ts",
      registerType: "prompt",
      injectRegister: false,
      manifest: false,
      injectManifest: {
        globPatterns: ["**/*.{js,css,html,svg,png,woff2}", "assets/batty/*-sleep.webp"],
        globIgnores: [
          "index.html",
          "assets/batty/*-{apple,512,dock,maskable}.png",
          "maintenance.html",
          "assets/maintenance-*",
          "assets/logo-maintenance-*",
        ],
      },
      devOptions: {
        enabled: true,
        type: "module",
      },
    }),
  ],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:3148",
    },
  },
  build: {
    outDir: "dist/client",
    emptyOutDir: true,
    sourcemap: true,
    rollupOptions: { input: { index: "index.html", maintenance: "maintenance.html" } },
  },
  test: {
    // Eight workers use the maintained eight-core host without the timeouts
    // observed at twelve. CLI overrides support other development hosts.
    maxWorkers: 8,
    sequence: process.argv.some((arg) => arg.startsWith("--sequence.shuffle"))
      ? {}
      : { sequencer: SuiteOrder },
    maxConcurrency: 2,
    execArgv: ["--no-experimental-webstorage"],
    projects: [
      {
        test: {
          name: "server",
          environment: "node",
          setupFiles: ["src/server/test-setup.ts"],
          include: ["src/server/**/*.test.ts", "src/shared/**/*.test.ts"],
          exclude: mockedServerTests,
          pool: "threads",
          isolate: false,
        },
      },
      {
        test: {
          // Module mocks need a fresh module graph; keep pure server tests fast.
          name: "server-mocked",
          environment: "node",
          include: mockedServerTests,
          pool: "threads",
          isolate: true,
        },
      },
      {
        test: {
          name: "client",
          environment: "happy-dom",
          include: ["src/client/**/*.test.ts"],
          exclude: ["src/**/*.browser.test.ts", ...nativeClientTests],
          pool: "vmThreads",
        },
      },
      {
        test: {
          name: "client-native",
          environment: "happy-dom",
          include: nativeClientTests,
          pool: "threads",
          isolate: true,
        },
      },
      {
        test: {
          name: "browser",
          // Keep Chromium profiles and IndexedDB off the host's persistent /var/tmp.
          env: process.platform === "linux" ? { TMPDIR: "/tmp" } : {},
          globalSetup: ["src/client/test/build-browser-fixtures.ts"],
          // Browser startup, fixture compilation and systemd-backed calls are
          // integration work, not 5-second unit tests. Locator waits still fail fast.
          testTimeout: 30_000,
          environment: "node",
          include: ["src/**/*.browser.test.ts"],
          pool: "threads",
          isolate: false,
        },
      },
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: ["src/**/*.{ts,vue}"],
      exclude: ["src/client/env.d.ts"],
    },
  },
  lint: {
    ignorePatterns: ["dist/**", "node_modules/**", ".batty/**", ".vite-plus/**", ".tmp/**"],
  },
  fmt: {
    ignorePatterns: [".vite-plus/**", ".tmp/**", "docs/references/optchat-spec.md"],
  },
  pack: {
    deps: { resolveDepSubpath: true },
    entry: {
      main: "src/server/main.ts",
      "web-parser": "src/server/web-parser.ts",
      "antigravity-keeper": "src/server/antigravity-keeper.ts",
      "maintenance-server": "src/server/maintenance-server.ts",
      "cron-cli": "src/server/cron-cli.ts",
      "stop-service": "src/server/stop-service.ts",
      "check-legacy-codemode": "src/server/check-legacy-codemode.ts",
      "file-diff-worker": "src/server/file-diff-worker.ts",
      "draft-writer": "src/server/routes/draft-writer.ts",
      "verify-browser-isolation": "scripts/verify-browser-isolation.ts",
      "close-browsers": "scripts/close-browsers.ts",
    },
    outDir: "dist/server",
    format: ["esm"],
    target: "node24",
    dts: false,
    clean: true,
    sourcemap: true,
    shims: false,
  },
  staged: {
    "*.{ts,vue,css,html,json,md}": "vp check --fix",
  },
});

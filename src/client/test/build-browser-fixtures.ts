import { globSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import vue from "@vitejs/plugin-vue";
import { build } from "vite";
import type { TestProject } from "vite-plus/test/node";

declare module "vite-plus/test" {
  interface ProvidedContext {
    browserFixtures: string;
  }
}

export default async function setup(project: TestProject) {
  const outDir = await mkdtemp(path.join(tmpdir(), "batty-browser-fixtures-"));
  const cleanup = () => rm(outDir, { recursive: true, force: true });
  try {
    await build({
      configFile: false,
      logLevel: "warn",
      plugins: [vue()],
      resolve: { alias: { "@": path.resolve("src") } },
      // Keep service-worker registration out of the app fixture; sw.browser.test.ts owns it.
      define: { __BATTY_BUILD_ID__: JSON.stringify("dev"), "import.meta.env.PROD": "false" },
      build: {
        outDir,
        emptyOutDir: false,
        minify: false,
        reportCompressedSize: false,
        rollupOptions: {
          output: {
            codeSplitting: {
              groups: [
                { name: "shared", test: /[\\/]src[\\/](client|shared)[\\/]/, minShareCount: 2 },
              ],
            },
          },
          input: ["index.html", ...globSync("src/client/{components,lib}/*.fixture.html")],
        },
      },
    });
    project.provide("browserFixtures", outDir);
    return cleanup;
  } catch (error) {
    await cleanup();
    throw error;
  }
}

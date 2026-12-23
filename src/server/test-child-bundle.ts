import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { build } from "vite";
import { beforeAll } from "vite-plus/test";

export function childBundle(entry: string) {
  let script: string;
  beforeAll(async () => {
    // Keep external dependencies resolvable by normal Node package lookup.
    const root = resolve(".vitest");
    await mkdir(root, { recursive: true });
    const outDir = await mkdtemp(join(root, "child-"));
    const cleanup = () => rm(outDir, { recursive: true, force: true });
    try {
      await build({
        configFile: false,
        logLevel: "warn",
        ssr: { noExternal: ["typebox"] },
        build: {
          ssr: entry,
          target: "node24",
          outDir,
          emptyOutDir: false,
          rollupOptions: { output: { entryFileNames: "child.mjs" } },
        },
      });
      script = join(outDir, "child.mjs");
      return cleanup;
    } catch (error) {
      await cleanup();
      throw error;
    }
  });
  return () => script;
}

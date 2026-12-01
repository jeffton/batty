// @vitest-environment node
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { AntigravityModels } from "./external-models";

test.skipIf(process.platform === "win32")(
  "discovers the account's exact choices, refreshes entitlements and clears them after sign-out",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "batty-agy-models-"));
    const executable = join(dir, "agy-fixture.cjs");
    const selection = join(dir, "catalogue");
    vi.stubEnv("BATTY_FIXTURE_SECRET", "synthetic");
    try {
      await writeFile(
        executable,
        `#!/usr/bin/env node
const assert = require("node:assert/strict");
const fs = require("node:fs");
assert.deepEqual(process.argv.slice(2), ["models"]);
assert.equal(process.env.BATTY_FIXTURE_SECRET, undefined);
const value = fs.readFileSync(${JSON.stringify(selection)}, "utf8");
process.stderr.write("Fetching available models...\\n");
if (value === "signed-out") {
  process.stderr.write("Error: Please sign in to view available models.\\n");
  process.exitCode = 1;
} else {
  process.stdout.write(value);
}
`,
        { mode: 0o700 },
      );
      const catalog = new AntigravityModels(executable);
      await writeFile(
        selection,
        "future-model-xhigh\tFuture (XHigh)\r\nfixed-reasoner\tFixed Reasoner\r\n",
      );
      const first = catalog.list();
      expect(catalog.list()).toBe(first);
      expect((await first).models).toEqual([
        {
          id: "antigravity/future-model-xhigh",
          label: "Future (XHigh) · Antigravity CLI",
          provider: "antigravity",
          thinkingLevels: [],
          supportsImages: true,
          agentOnly: true,
        },
        expect.objectContaining({ id: "antigravity/fixed-reasoner", thinkingLevels: [] }),
      ]);
      expect(catalog.label("future-model-xhigh")).toBe("Future (XHigh)");
      await writeFile(selection, "other-vendor-mid\tOther Vendor (Mid)\n");
      expect((await catalog.list()).models).toEqual([
        expect.objectContaining({ id: "antigravity/other-vendor-mid" }),
      ]);
      expect(catalog.label("future-model-xhigh")).toBeUndefined();
      await writeFile(selection, "signed-out");
      expect(await catalog.list()).toEqual({ models: [] });
      expect(catalog.label("other-vendor-mid")).toBeUndefined();
      expect(await new AntigravityModels(join(dir, "missing")).list()).toEqual({ models: [] });

      const log = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await writeFile(selection, "Unexpected CLI format");
        expect(await catalog.list()).toEqual({
          models: [],
          antigravityDiscoveryError: "Antigravity model discovery failed: unexpected output",
        });
        expect(log).toHaveBeenCalledWith("Antigravity model discovery failed: unexpected output");
      } finally {
        log.mockRestore();
      }
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

// @vitest-environment node
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { readAntigravityUsage } from "./antigravity-usage";

test.skipIf(process.platform === "win32")(
  "reads AGY's JSON command result without passing unrelated credentials or waiting for login",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "batty-agy-usage-"));
    const executable = join(dir, "agy-fixture.cjs");
    const account = join(dir, "account");
    vi.stubEnv("BATTY_FIXTURE_SECRET", "synthetic");
    try {
      await writeFile(
        executable,
        `#!/usr/bin/env node
const assert = require("node:assert/strict");
const fs = require("node:fs");
assert.deepEqual(process.argv.slice(2), ["-p", "/usage", "--output-format", "json"]);
assert.equal(process.env.BATTY_FIXTURE_SECRET, undefined);
process.stdin.resume();
process.stdin.on("end", () => {
  const value = fs.readFileSync(${JSON.stringify(account)}, "utf8");
  if (value === "signed-out") {
    process.stderr.write("Error: authentication required. Run 'agy' to log in, then retry.\\n");
    process.exitCode = 1;
  } else process.stdout.write(value);
});
`,
        { mode: 0o700 },
      );
      const signal = AbortSignal.timeout(6000);
      await writeFile(
        account,
        JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [
                    {
                      id: "gemini-weekly",
                      window: "weekly",
                      remaining_fraction: 0.906,
                      reset_time: "2026-12-08T12:22:37Z",
                    },
                    {
                      id: "gemini-5h",
                      window: "5h",
                      remaining_fraction: 0.697,
                      reset_time: "2026-12-01T22:52:37+05:30",
                    },
                  ],
                },
                {
                  name: "Other Models",
                  buckets: [
                    {
                      id: "other-5h",
                      window: "5h",
                      remaining_fraction: 1,
                      reset_time: "1970-01-01T00:00:00Z",
                    },
                  ],
                },
              ],
            },
          },
        }),
      );
      expect(await readAntigravityUsage(signal, executable)).toEqual({
        status: "available",
        groups: [
          {
            name: "Gemini Models",
            windows: [
              {
                id: "gemini-weekly",
                label: "Weekly",
                remaining: 91,
                resetsAt: Date.parse("2026-12-08T12:22:37Z"),
              },
              {
                id: "gemini-5h",
                label: "5h",
                remaining: 70,
                resetsAt: Date.parse("2026-12-01T17:22:37Z"),
              },
            ],
          },
          {
            name: "Other Models",
            windows: [{ id: "other-5h", label: "5h", remaining: 100, resetsAt: null }],
          },
        ],
      });
      await writeFile(account, "signed-out");
      expect(await readAntigravityUsage(signal, executable)).toEqual({ status: "signed-out" });
      await writeFile(account, "unexpected format");
      expect(await readAntigravityUsage(signal, executable)).toEqual({ status: "unavailable" });
      expect(await readAntigravityUsage(signal, join(dir, "missing"))).toEqual({
        status: "not-installed",
      });
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

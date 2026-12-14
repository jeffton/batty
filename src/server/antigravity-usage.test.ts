// @vitest-environment node
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { usageWindowDisplay } from "../client/lib/provider-usage";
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
assert.deepEqual(process.argv.slice(2), ["usage", "--output-format", "json"]);
assert.equal(process.env.BATTY_FIXTURE_SECRET, undefined);
process.stdin.resume();
process.stdin.on("end", () => {
  const value = fs.readFileSync(${JSON.stringify(account)}, "utf8");
  if (value === "signed-out") {
    process.stderr.write("Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\\n");
    process.exitCode = 1;
  } else process.stdout.write(value);
});
`,
        { mode: 0o700 },
      );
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
                      name: "Weekly Limit Remaining",
                      window: "weekly",
                      remaining_fraction: 0.906,
                      reset_time: "2026-12-08T12:22:37Z",
                    },
                    {
                      id: "gemini-5h",
                      name: "Five Hour Limit Remaining",
                      window: "5h",
                      remaining_fraction: 0.697,
                      reset_time: "2026-12-01T22:52:37+05:30",
                    },
                    {
                      id: "gemini-unknown",
                      name: "Unknown Limit Remaining",
                      window: "5h",
                      reset_time: "2026-12-01T22:52:37+05:30",
                    },
                  ],
                },
                {
                  name: "Claude and GPT models",
                  buckets: [
                    {
                      id: "3p-weekly",
                      name: "Weekly Limit Remaining",
                      window: "weekly",
                      remaining_fraction: 1,
                    },
                    {
                      id: "3p-5h",
                      name: "Five Hour Limit Remaining",
                      window: "5h",
                      remaining_fraction: 1,
                    },
                  ],
                },
                {
                  name: "Studio",
                  buckets: [
                    {
                      id: "studio-5h",
                      name: "Five Hour Limit Remaining",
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
      const usage = await readAntigravityUsage(executable);
      expect(usage).toEqual({
        status: "available",
        groups: [
          {
            name: "Gemini Models",
            windows: [
              {
                id: "gemini-weekly",
                label: "Weekly Limit Remaining",
                windowSeconds: 604_800,
                usedPercent: expect.closeTo(9.4, 8),
                resetsAt: Date.parse("2026-12-08T12:22:37Z"),
              },
              {
                id: "gemini-5h",
                label: "Five Hour Limit Remaining",
                windowSeconds: 18_000,
                usedPercent: expect.closeTo(30.3, 8),
                resetsAt: Date.parse("2026-12-01T17:22:37Z"),
              },
              {
                id: "gemini-unknown",
                label: "Unknown Limit Remaining",
                windowSeconds: 18_000,
                resetsAt: Date.parse("2026-12-01T17:22:37Z"),
              },
            ],
          },
          {
            name: "Studio",
            windows: [
              {
                id: "studio-5h",
                label: "Five Hour Limit Remaining",
                windowSeconds: 18_000,
                usedPercent: 0,
                resetsAt: null,
              },
            ],
          },
        ],
      });
      if (usage.status !== "available") throw new Error("Expected available usage");
      const unknown = usage.groups
        .flatMap(({ windows }) => windows)
        .find(({ id }) => id === "gemini-unknown");
      if (!unknown) throw new Error("Expected the unknown quota window");
      expect(usageWindowDisplay(unknown, Date.parse("2026-12-01T16:22:37Z"))).toMatchObject({
        label: "5h: quota unavailable",
        remaining: undefined,
        pace: undefined,
        paceLabel: undefined,
        resetLabel: "Resets in 1h 00m",
      });
      await writeFile(account, "signed-out");
      expect(await readAntigravityUsage(executable)).toEqual({ status: "signed-out" });
      await writeFile(account, "unexpected format");
      expect(await readAntigravityUsage(executable)).toEqual({ status: "unavailable" });
      expect(await readAntigravityUsage(join(dir, "missing"))).toEqual({
        status: "not-installed",
      });
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

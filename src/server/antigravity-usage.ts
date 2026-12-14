import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import type { AntigravityUsage } from "@/shared/types";
import { antigravityEnvironment } from "./antigravity-transport";

const exec = promisify(execFile);

interface UsageResult {
  status: string;
  command?: {
    name: string;
    data: {
      groups: {
        name: string;
        buckets: {
          id: string;
          name: string;
          window: string;
          remaining_fraction?: number;
          reset_time?: string;
        }[];
      }[];
    };
  };
}

const windowSeconds = new Map([
  ["5h", 5 * 3600],
  ["weekly", 7 * 86400],
]);

function parseAntigravityUsage(stdout: string): AntigravityUsage {
  const { status, command } = JSON.parse(stdout) as UsageResult;
  if (status !== "SUCCESS" || command?.name !== "usage" || !command.data.groups.length)
    return { status: "unavailable" };

  return {
    status: "available",
    groups: command.data.groups.flatMap(({ name, buckets }) => {
      const firstParty = buckets.filter(({ id }) => !id.startsWith("3p-"));
      if (!firstParty.length) return [];
      return [
        {
          name,
          windows: firstParty.map((bucket) => {
            const resetsAt = Date.parse(bucket.reset_time ?? "");
            return {
              id: bucket.id,
              label: bucket.name,
              windowSeconds: windowSeconds.get(bucket.window),
              ...(bucket.remaining_fraction === undefined
                ? {}
                : { usedPercent: (1 - bucket.remaining_fraction) * 100 }),
              resetsAt: resetsAt > 0 ? resetsAt : null,
            };
          }),
        },
      ];
    }),
  };
}

export async function readAntigravityUsage(executable = "agy"): Promise<AntigravityUsage> {
  try {
    const command = exec(executable, ["usage", "--output-format", "json"], {
      cwd: homedir(),
      env: antigravityEnvironment(),
      timeout: 10_000,
    });
    command.child.stdin?.end();
    const { stdout } = await command;
    return parseAntigravityUsage(stdout);
  } catch (error) {
    const { code, stderr } = error as { code?: string | number; stderr?: string };
    if (code === "ENOENT") return { status: "not-installed" };
    if (stderr?.includes("Please sign in to view account usage.")) return { status: "signed-out" };
    return { status: "unavailable" };
  }
}

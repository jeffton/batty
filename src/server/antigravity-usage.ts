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
          remaining_fraction: number;
          reset_time?: string;
        }[];
      }[];
    };
  };
}

function parseAntigravityUsage(stdout: string): AntigravityUsage {
  const { status, command } = JSON.parse(stdout) as UsageResult;
  if (status !== "SUCCESS" || command?.name !== "usage" || !command.data.groups.length)
    return { status: "unavailable" };

  return {
    status: "available",
    groups: command.data.groups.map(({ name, buckets }) => ({
      name,
      windows: buckets.map((bucket) => {
        const resetsAt = Date.parse(bucket.reset_time ?? "");
        return {
          id: bucket.id,
          label:
            bucket.window === "5h" ? "5h" : bucket.window === "weekly" ? "Weekly" : bucket.name,
          remaining: Math.round(bucket.remaining_fraction * 100),
          resetsAt: resetsAt > 0 ? resetsAt : null,
        };
      }),
    })),
  };
}

export async function readAntigravityUsage(
  signal: AbortSignal,
  executable = "agy",
): Promise<AntigravityUsage> {
  try {
    const command = exec(executable, ["-p", "/usage", "--output-format", "json"], {
      cwd: homedir(),
      env: antigravityEnvironment(),
      signal,
      timeout: 10_000,
    });
    command.child.stdin?.end();
    const { stdout } = await command;
    return parseAntigravityUsage(stdout);
  } catch (error) {
    signal.throwIfAborted();
    const { code, stderr } = error as { code?: string | number; stderr?: string };
    if (code === "ENOENT") return { status: "not-installed" };
    if (stderr?.includes("authentication required")) return { status: "signed-out" };
    return { status: "unavailable" };
  }
}

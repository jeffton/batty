import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import type { ModelCatalog } from "@/shared/types";
import { antigravityEnvironment } from "./antigravity-transport";

export const ANTIGRAVITY = "antigravity";
export const ANTIGRAVITY_DISABLED = "Antigravity is disabled in Settings → Auth";

const exec = promisify(execFile);

export class AntigravityModels {
  private labels = new Map<string, string>();
  private current: ModelCatalog = { models: [] };
  private pending?: Promise<ModelCatalog>;

  constructor(private readonly executable = "agy") {}

  label(modelId: string): string | undefined {
    return this.labels.get(modelId);
  }

  snapshot(): ModelCatalog {
    return this.current;
  }

  list(): Promise<ModelCatalog> {
    return (this.pending ??= this.discover()
      .then((catalog) => (this.current = catalog))
      .finally(() => {
        this.pending = undefined;
      }));
  }

  private async discover(): Promise<ModelCatalog> {
    try {
      const { stdout } = await exec(this.executable, ["models"], {
        cwd: homedir(),
        env: antigravityEnvironment(),
        timeout: 10_000,
      });
      const entries = stdout.trim() ? stdout.trimEnd().split(/\r?\n/) : [];
      const labels = new Map(
        entries.map((line) => {
          const [id, label, extra] = line.split("\t");
          if (!id || !label || extra !== undefined)
            throw new Error("Unexpected output from agy models");
          return [id, label];
        }),
      );
      this.labels = labels;
      return {
        models: [...labels].map(([id, label]) => ({
          id: `${ANTIGRAVITY}/${id}`,
          label: `${label} · Antigravity CLI`,
          provider: ANTIGRAVITY,
          thinkingLevels: [],
          supportsImages: true,
          agentOnly: true,
        })),
      };
    } catch (error) {
      this.labels.clear();
      const { code, stderr, killed } = error as {
        code?: string | number;
        stderr?: string;
        killed?: boolean;
      };
      if (code === "ENOENT" || stderr?.includes("Please sign in to view available models"))
        return { models: [] };

      const reason = killed
        ? "timed out"
        : code === undefined
          ? "unexpected output"
          : `exit ${code}`;
      const antigravityDiscoveryError = `Antigravity model discovery failed: ${reason}`;
      console.warn(antigravityDiscoveryError);
      return { models: [], antigravityDiscoveryError };
    }
  }
}

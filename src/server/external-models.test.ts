// @vitest-environment node
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { AntigravityModels } from "./external-models";

const fixture = `#!/usr/bin/env node
const assert = require("node:assert/strict");
const fs = require("node:fs");
const rl = require("node:readline");
assert.equal(process.env.BATTY_FIXTURE_SECRET, undefined);
const catalog = JSON.parse(fs.readFileSync(process.argv[1] + ".catalog", "utf8"));
let selected = Object.keys(catalog)[0];
let effort = catalog[selected]?.levels?.[0];
function select(id, category, currentValue, options) {
  return { id, category, type: "select", currentValue, options };
}
const choices = () => [
  select("model-config", "model", selected, Object.entries(catalog).map(([value, { name }]) => ({ value, name }))),
  ...(catalog[selected].levels.length ? [
    select("thinking-config", "thought_level", effort, catalog[selected].levels.map(value => ({ value, name: value }))),
  ] : []),
];
rl.createInterface({input: process.stdin}).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  const send = (payload) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...payload }) + "\\n");
  const reply = (result) => send({ result });
  switch (method) {
    case "initialize":
      assert.equal(params.clientInfo.name, "batty");
      return reply({ protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } });
    case "session/new":
      if (catalog.error) return send({ error: catalog.error });
      return reply({ sessionId: "catalog", models: { currentModelId: catalog[selected].alias[effort] }, configOptions: choices() });
    case "session/set_config_option":
      if (params.configId === "model-config") {
        selected = params.value;
        effort = catalog[selected].levels[0];
      } else {
        assert.equal(params.configId, "thinking-config");
        assert.ok(catalog[selected].levels.includes(params.value));
        effort = params.value;
      }
      return reply({ configOptions: choices() });
    case "session/resume":
      return reply({ sessionId: "catalog", models: { currentModelId: catalog[selected].alias[effort] }, configOptions: choices() });
    case "session/close":
      return reply({});
    default:
      throw new Error(method);
  }
});
`;

test.skipIf(process.platform === "win32")(
  "discovers native model and effort options, projects only exact vendor variant IDs, refreshes entitlements and clears after sign-out",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "batty-agy-models-"));
    const executable = join(dir, "agy-fixture.cjs");
    const selection = executable + ".catalog";
    vi.stubEnv("BATTY_FIXTURE_SECRET", "synthetic");
    try {
      await writeFile(executable, fixture, { mode: 0o700 });
      const catalog = new AntigravityModels(executable);
      await writeFile(
        selection,
        JSON.stringify({
          future: {
            name: "Future",
            levels: ["eco", "xhigh"],
            alias: { eco: "old-other-id", xhigh: "future-xhigh" },
          },
          "fixed-reasoner": { name: "Fixed Reasoner", levels: [], alias: {} },
        }),
      );
      const first = catalog.list();
      expect(catalog.list()).toBe(first);
      expect(await first).toEqual({
        models: [
          {
            id: "antigravity/future",
            label: "Future · Antigravity CLI",
            provider: "antigravity",
            thinkingLevels: ["eco", "xhigh"],
            supportsImages: true,
            agentOnly: true,
          },
          expect.objectContaining({ id: "antigravity/fixed-reasoner", thinkingLevels: [] }),
        ],
        antigravityAliases: {
          "antigravity/old-other-id": { id: "antigravity/future", thinkingLevel: "eco" },
          "antigravity/future-xhigh": { id: "antigravity/future", thinkingLevel: "xhigh" },
        },
      });
      await expect(catalog.validate("antigravity/future", "eco")).resolves.toBeUndefined();
      await expect(catalog.validate("antigravity/fixed-reasoner", "xhigh")).rejects.toThrow(
        "does not offer effort xhigh",
      );
      await writeFile(
        selection,
        JSON.stringify({ "other-vendor": { name: "Other Vendor", levels: [], alias: {} } }),
      );
      expect((await catalog.list()).models).toEqual([
        expect.objectContaining({ id: "antigravity/other-vendor" }),
      ]);
      expect(catalog.option("antigravity/future")).toBeUndefined();
      const error = async (message: string) => {
        await writeFile(selection, JSON.stringify({ error: { code: -32000, message } }));
        return catalog.list();
      };
      expect(await error("Authentication required")).toEqual({ models: [] });
      expect(catalog.option("antigravity/other-vendor")).toBeUndefined();
      expect(await new AntigravityModels(join(dir, "missing")).list()).toEqual({ models: [] });

      const log = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(await error("fixture failure")).toEqual({
          models: [],
          antigravityDiscoveryError:
            "Antigravity model discovery failed: Antigravity ACP (-32000): fixture failure",
        });
      } finally {
        log.mockRestore();
      }
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { expect, test } from "vite-plus/test";
import { inheritedMonitorEffort } from "./agent-monitor-effort";
import { antigravityThinkingLevel } from "./antigravity-effort";

test.each([
  ["xhigh", "native", ["low", "medium", "high"], "high"],
  ["medium", "native", ["high", "low"], "low"],
  ["off", "native", ["low", "off"], "off"],
  ["high", "native", [], null],
  ["high", "antigravity", [], null],
  ["high", "antigravity", ["low", "high"], "agy:high"],
  [antigravityThinkingLevel("xhigh"), "native", ["low", "high"], "high"],
  [antigravityThinkingLevel("minimal"), "antigravity", ["high", "low"], "agy:low"],
  [antigravityThinkingLevel("eco"), "antigravity", ["budget", "eco"], "agy:eco"],
  [antigravityThinkingLevel("eco"), "native", ["off", "low", "high"], null],
  ["low", "antigravity", ["budget", "eco"], null],
  [undefined, "antigravity", ["off", "low", "high"], "agy:off"],
] satisfies [ModelThinkingLevel | undefined, string, string[], string | null][])(
  "inherits %s on %s with levels %j as %s",
  (current, provider, thinkingLevels, expected) => {
    expect(
      inheritedMonitorEffort(
        {
          model: { provider: current?.startsWith("agy:") ? "antigravity" : "native" },
          thinkingLevel: current,
        },
        {
          model: { provider, modelId: "fallback" },
          thinkingLevels,
          label: "Fallback",
        },
      ),
    ).toBe(expected);
  },
);

test("an implicit Antigravity effort is left to the provider", () => {
  expect(
    inheritedMonitorEffort(
      {
        model: { provider: "antigravity" },
        thinkingLevel: "off",
      },
      {
        model: { provider: "native", modelId: "fallback" },
        thinkingLevels: ["off", "medium"],
        label: "Fallback",
      },
    ),
  ).toBeNull();
});

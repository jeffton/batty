import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vite-plus/test";
import { loadAppOptions, optionsFilePath, setAppearance } from "./options";

it("migrates the removed experimental Neon preference to Neutral without changing other options", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "batty-appearance-migration-"));
  try {
    const original = {
      ...(await loadAppOptions(directory)),
      workspacesRoots: ["/projects"],
      assistantName: "Fixture assistant",
      webPushSubject: "mailto:fixture@example.com",
      braveSearchKey: "fixture-key",
      browserTailscaleSshDestination: "fixture-host",
      browserMaxTabs: 9,
      pinnedWorkspaceIds: ["fixture"],
      assistantWorkspaceId: "fixture",
      defaultProvider: "faux",
      defaultModel: "fixture-model",
      memoryModel: "faux/memory",
      memoryLanguage: "Danish",
      defaultThinkingLevel: "high" as const,
      baseUrl: "/batty",
    };
    await fs.writeFile(
      optionsFilePath(directory),
      JSON.stringify({ ...original, appColor: "neon" }),
    );
    const migrated = await loadAppOptions(directory);
    expect(migrated).toEqual({ ...original, appColor: "neutral" });
    expect(JSON.parse(await fs.readFile(optionsFilePath(directory), "utf8"))).toEqual(migrated);
    expect(await loadAppOptions(directory)).toEqual(migrated);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it.each([
  [{ appTitle: "Batty", pushTitle: "Roy" }, "Roy"],
  [{ appTitle: "McBatty", pushTitle: "cLawd" }, "McBatty"],
  [{ appTitle: "Sea Lord" }, "Sea Lord"],
  [{ pushTitle: "cLawd" }, "cLawd"],
  [{ pushTitle: "Sender", appTitle: "Title", assistantName: "Chosen" }, "Chosen"],
])(
  "migrates %j once and merges simultaneous independent appearance saves",
  async (legacy, expected) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "batty-name-"));
    try {
      await loadAppOptions(directory);
      const file = optionsFilePath(directory);
      await fs.writeFile(file, JSON.stringify({ ...legacy, appColor: "teal" }));
      expect(await loadAppOptions(directory)).toMatchObject({
        assistantName: expected,
        appColor: "teal",
        appCostume: "none",
      });
      const stored = JSON.parse(await fs.readFile(file, "utf8"));
      expect(stored).not.toHaveProperty("appTitle");
      expect(stored).not.toHaveProperty("pushTitle");
      await Promise.all([
        setAppearance(directory, { assistantName: "  New Name  " }),
        setAppearance(directory, { costume: "squid" }),
        setAppearance(directory, { color: "violet" }),
      ]);
      await expect(setAppearance(directory, { assistantName: "  " })).rejects.toThrow(
        "assistant name",
      );
      await expect(setAppearance(directory, { costume: "invalid" as never })).rejects.toThrow(
        "appCostume",
      );
      expect(await loadAppOptions(directory)).toMatchObject({
        assistantName: "New Name",
        appColor: "violet",
        appCostume: "squid",
      });
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  },
);

it("continues rejecting unknown appearance colors rather than hiding configuration errors", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "batty-appearance-invalid-"));
  try {
    const original = await loadAppOptions(directory);
    await fs.writeFile(
      optionsFilePath(directory),
      JSON.stringify({ ...original, appColor: "unknown" }),
    );
    await expect(loadAppOptions(directory)).rejects.toThrow("Invalid appColor");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

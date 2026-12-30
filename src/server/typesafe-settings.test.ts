// @vitest-environment node
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { evaluateWithJev, hasTypesafeApiKey } from "./agent-monitor-jev";
import type { OwnerRpcServices } from "./owner-rpc";
import type { Runtime } from "./runtime";

test("Monitoring rotates and removes the persisted Jev key without revealing it", async () => {
  const root = await mkdtemp(join(tmpdir(), "batty-typesafe-"));
  vi.stubEnv("TYPESAFE_API_KEY", undefined);
  vi.stubEnv("OTHER_TOKEN", undefined);
  vi.resetModules();
  try {
    const { environmentFilePath, loadEnvironmentFile, readEnvironmentFile, updateEnvironmentFile } =
      await import("./config");
    const { createOwnerRpcHandler } = await import("./owner-rpc");
    await updateEnvironmentFile(root, "OTHER_TOKEN", "unrelated");
    await updateEnvironmentFile(root, "TYPESAFE_API_KEY", "existing-jev-sentinel");
    const handle = createOwnerRpcHandler(
      {
        config: { battyDir: root },
        tools: {},
      } as Runtime,
      {} as OwnerRpcServices,
    );
    const rpc = { signal: new AbortController().signal };

    for (const key of ["rotated-jev-sentinel", "second-rotation-sentinel"]) {
      expect((await handle("settings.typesafe-key", { apiKey: ` ${key} ` }, rpc)).value).toEqual({
        configured: true,
      });
      expect(hasTypesafeApiKey()).toBe(true);
      const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
        expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${key}`);
        expect(init?.body).not.toContain(key);
        return new Response("{}");
      });
      await evaluateWithJev(
        {
          task: "Test",
          steering: null,
          recent_context: "",
          proposal_type: "final_reply",
          proposed: "Done",
        },
        { fetchImpl },
      );
      expect(fetchImpl).toHaveBeenCalledOnce();
      delete process.env.TYPESAFE_API_KEY;
      await loadEnvironmentFile(root);
      expect(process.env.TYPESAFE_API_KEY).toBe(key);
      expect((await stat(environmentFilePath(root))).mode & 0o777).toBe(0o600);
      await expect(
        handle("settings.copy-value", { kind: "environment", name: "TYPESAFE_API_KEY" }, rpc),
      ).rejects.toMatchObject({ code: "BAD_INPUT" });
    }
    await expect(
      handle("settings.typesafe-key", { apiKey: "secret-sentinel\ninvalid" }, rpc),
    ).rejects.toMatchObject({ code: "BAD_INPUT", message: "Enter a valid TypeSafe API key." });
    expect((await handle("settings.typesafe-key", { apiKey: null }, rpc)).value).toEqual({
      configured: false,
    });
    expect(hasTypesafeApiKey()).toBe(false);
    expect(await readEnvironmentFile(root)).toEqual({ OTHER_TOKEN: "unrelated" });
    expect((await handle("environment.list", {}, rpc)).value).toEqual({ names: ["OTHER_TOKEN"] });
    await loadEnvironmentFile(root);
    expect(hasTypesafeApiKey()).toBe(false);

    await writeFile(environmentFilePath(root), '{"TYPESAFE_API_KEY": secret-sentinel}');
    const fileError = "Cannot read environment variables: fix invalid JSON in environment.json.";
    await expect(
      handle("settings.typesafe-key", { apiKey: "another-key" }, rpc),
    ).rejects.toMatchObject({ message: fileError });
    await expect(loadEnvironmentFile(root)).rejects.toThrow(fileError);
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
    await rm(root, { recursive: true, force: true });
  }
});

test("removal suppresses a key injected by the service environment after restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "batty-typesafe-"));
  const injected = "injected-jev-sentinel";
  vi.stubEnv("TYPESAFE_API_KEY", injected);
  vi.resetModules();
  try {
    const config = await import("./config");
    expect(await config.updateEnvironmentFile(root, "TYPESAFE_API_KEY")).toEqual([]);
    expect(process.env.TYPESAFE_API_KEY).toBeUndefined();
    expect(await config.readEnvironmentFile(root)).toEqual({ TYPESAFE_API_KEY: "" });
    process.env.TYPESAFE_API_KEY = injected;
    await config.loadEnvironmentFile(root);
    expect(process.env.TYPESAFE_API_KEY).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
    await rm(root, { recursive: true, force: true });
  }
});

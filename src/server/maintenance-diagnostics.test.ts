import { promisify } from "node:util";
import { expect, test, vi } from "vite-plus/test";
import { identifyMaintenanceJob } from "./maintenance-diagnostics";

const exec = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({
  execFile: Object.assign(() => {}, { [promisify.custom]: exec }),
}));

const unit = "batty2-test-migration.service";

function status(invocation: string, active: string, sub = "running", loadState = "loaded") {
  return {
    stdout: `LoadState=${loadState}\nInvocationID=${invocation}\nActiveState=${active}\nSubState=${sub}\n`,
  };
}

test("linking a job captures its systemd invocation", async () => {
  exec.mockResolvedValueOnce(status("first", "activating"));
  expect(await identifyMaintenanceJob(unit)).toEqual({ unit, invocationId: "first" });
});

test("the operator can only link an existing invocation", async () => {
  exec.mockClear();
  await expect(identifyMaintenanceJob("--all")).rejects.toThrow("name a systemd service");
  expect(exec).not.toHaveBeenCalled();
  exec.mockResolvedValueOnce(status("", "inactive", "dead", "not-found"));
  await expect(identifyMaintenanceJob(unit)).rejects.toThrow("No running systemd invocation");
  exec.mockResolvedValueOnce(status("finished", "active", "exited"));
  await expect(identifyMaintenanceJob(unit)).rejects.toThrow("No running systemd invocation");
});

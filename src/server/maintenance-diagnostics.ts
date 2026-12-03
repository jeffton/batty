import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { MaintenanceJob } from "./maintenance-state";

const exec = promisify(execFile);
const jobProperties = ["LoadState", "InvocationID", "ActiveState", "SubState"];

function validateJobUnit(unit: string) {
  if (!/^[\w:][\w:.@\\-]*\.service$/.test(unit))
    throw new Error("--job-unit must name a systemd service, including .service");
}

function jobInFlight(status: Record<string, string>) {
  return (
    ["activating", "reloading", "deactivating"].includes(status.ActiveState ?? "") ||
    (status.ActiveState === "active" && status.SubState !== "exited")
  );
}

export async function identifyMaintenanceJob(unit: string): Promise<MaintenanceJob> {
  validateJobUnit(unit);
  const status = await readUnit(unit, jobProperties);
  if (
    status.LoadState !== "loaded" ||
    !jobInFlight(status) ||
    !status.InvocationID ||
    /^0+$/.test(status.InvocationID)
  )
    throw new Error(`No running systemd invocation for ${unit}`);
  return { unit, invocationId: status.InvocationID };
}

async function readUnit(unit: string, properties: string[]) {
  const { stdout } = await exec(
    "/usr/bin/systemctl",
    ["show", "--no-pager", ...properties.map((field) => `--property=${field}`), "--", unit],
    {
      env: { LANG: "C" },
      timeout: 3000,
    },
  );
  return Object.fromEntries(
    stdout
      .trim()
      .split("\n")
      .map((line) => {
        const split = line.indexOf("=");
        return [line.slice(0, split), line.slice(split + 1)];
      }),
  );
}

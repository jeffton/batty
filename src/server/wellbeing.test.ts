import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { loadConfig, type AppConfig } from "./config";
import { Wellbeing } from "./wellbeing";

let root: string;
let config: AppConfig;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "batty-wellbeing-"));
  await fs.mkdir(path.join(root, ".batty"));
  await fs.writeFile(
    path.join(root, ".batty/options.json"),
    JSON.stringify({
      webPushSubject: "mailto:test@example.com",
      workspacesRoots: [root],
    }),
  );
  config = await loadConfig(root);
});
afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(root, { recursive: true, force: true });
});

test("only qualifying messages trigger a nudge; dismissal, expiry and breaks reset across clients and restarts", async () => {
  vi.useFakeTimers();
  const open = () => new Wellbeing(config, vi.fn());
  let wellbeing = open();
  const message = (minutes: number) => {
    vi.advanceTimersByTime(minutes * 60_000);
    wellbeing.message(Date.now());
  };
  message(0);
  message(10);
  message(10);
  await wellbeing.close();
  wellbeing = open();
  const first = vi.fn();
  const second = vi.fn();
  const unsubscribe = wellbeing.subscribe(first);
  wellbeing.subscribe(second);
  vi.advanceTimersByTime(5 * 60_000);
  expect(wellbeing.status().nudgeUntil).toBe(0);
  message(0);
  expect(first).toHaveBeenLastCalledWith(
    expect.objectContaining({ nudgeUntil: Date.now() + 600_001 }),
  );
  expect(first.mock.calls).toEqual(second.mock.calls);
  await wellbeing.change({ action: "dismiss" });
  expect(first).toHaveBeenLastCalledWith(expect.objectContaining({ nudgeUntil: 0 }));
  unsubscribe();
  await wellbeing.close();
  wellbeing = open();
  expect(wellbeing.status().nudgeUntil).toBe(0);
  message(1);
  message(10);
  message(10);
  expect(wellbeing.status().nudgeUntil).toBe(0);
  message(5);
  expect(wellbeing.status().nudgeUntil).toBeGreaterThan(Date.now());
  const started = await wellbeing.change({ action: "start", minutes: 5 });
  expect(started.nudgeUntil).toBe(0);
  message(4);
  message(2);
  message(10);
  message(10);
  expect(wellbeing.status().nudgeUntil).toBe(0);
  message(5);
  expect(wellbeing.status().nudgeUntil).toBeGreaterThan(Date.now());
  vi.advanceTimersByTime(600_001);
  expect(wellbeing.status().nudgeUntil).toBe(0);
  message(0);
  expect(wellbeing.status().nudgeUntil).toBe(0);
  await wellbeing.close();
});

test("validating and saving overnight working hours updates live policy, other clients and normal options", async () => {
  const wellbeing = new Wellbeing(config, vi.fn());
  const listener = vi.fn();
  wellbeing.subscribe(listener);
  const schedule = { timeZone: "Europe/Stockholm", days: [1, 2, 7], start: "22:50", end: "06:00" };
  const saved = await wellbeing.change({ action: "hours", schedule });
  expect(listener.mock.calls.at(-1)![0].workingHours).toEqual(schedule);
  expect(saved.workingHours).toEqual(schedule);
  expect(config.workingHours).toEqual(schedule);
  await expect(
    wellbeing.change({ action: "hours", schedule: { ...schedule, days: [] } }),
  ).rejects.toMatchObject({ code: "BAD_INPUT" });
  const reloaded = await loadConfig(root);
  expect(reloaded.workingHours).toEqual(schedule);
  expect(reloaded.authSecret).toBe(config.authSecret);
  await wellbeing.change({ action: "hours", schedule: null });
  expect((await loadConfig(root)).workingHours).toBeUndefined();
  await wellbeing.close();
});

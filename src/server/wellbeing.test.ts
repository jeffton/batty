import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { loadConfig, type AppConfig } from "./config";
import { Wellbeing, type DeferredPush } from "./wellbeing";
import { createOwnerRpcHandler, type OwnerRpcServices } from "./owner-rpc";
import type { Runtime } from "./runtime";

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

test("owner interaction marks join the same durable activity window and ignore stale marks after dismissal", async () => {
  vi.useFakeTimers();
  const wellbeing = new Wellbeing(config, vi.fn());
  const handler = createOwnerRpcHandler(
    { config, tools: {} } as Runtime,
    { webPush: { wellbeing } } as OwnerRpcServices,
  );
  const rpc = { signal: new AbortController().signal };
  const start = Date.now();
  const mark = async (elapsed: number) => {
    vi.setSystemTime(start + elapsed);
    await handler("wellbeing.activity", { at: Date.now() }, rpc);
  };
  await mark(0);
  await mark(9 * 60_000);
  await mark(18 * 60_000);
  expect(wellbeing.status().nudgeUntil).toBe(0);
  await mark(25 * 60_000);
  expect(wellbeing.status().nudgeUntil).toBeGreaterThan(Date.now());
  await wellbeing.change({ action: "dismiss" });
  await handler("wellbeing.activity", { at: start + 24 * 60_000 }, rpc);
  expect(wellbeing.status().nudgeUntil).toBe(0);
  await mark(26 * 60_000);
  await mark(36 * 60_000);
  await mark(46 * 60_000);
  await mark(51 * 60_000);
  expect(wellbeing.status().nudgeUntil).toBeGreaterThan(Date.now());
  await wellbeing.close();

  const reloaded = new Wellbeing(config, vi.fn());
  expect(reloaded.status().nudgeUntil).toBeGreaterThan(Date.now());
  reloaded.message(Date.now() + 10 * 60_000 + 1);
  expect(reloaded.status().nudgeUntil).toBe(0);
  await reloaded.close();
});

test("minute-coalesced continuous activity produces a nudge without idle pings", async () => {
  vi.useFakeTimers();
  const start = Date.now();
  const wellbeing = new Wellbeing(config, vi.fn());
  wellbeing.message(start);
  for (let minute = 1; minute <= 26; minute++) {
    vi.setSystemTime(start + minute * 60_000);
    wellbeing.message(Date.now() - 100);
    if (minute === 25) expect(wellbeing.status().nudgeUntil).toBe(0);
  }
  expect(wellbeing.status().nudgeUntil).toBeGreaterThan(Date.now());
  await wellbeing.close();
});

test("a delayed tab interaction bridges two windows in timestamp order across restart", async () => {
  vi.useFakeTimers();
  const start = Date.now();
  let wellbeing = new Wellbeing(config, vi.fn());
  wellbeing.message(start);
  vi.setSystemTime(start + 10 * 60_000 + 100);
  wellbeing.message(Date.now());
  await wellbeing.close();

  wellbeing = new Wellbeing(config, vi.fn());
  wellbeing.message(start + 10 * 60_000 - 200);
  vi.setSystemTime(start + 20 * 60_000);
  wellbeing.message(Date.now());
  vi.setSystemTime(start + 25 * 60_000);
  wellbeing.message(Date.now());
  expect(wellbeing.status().nudgeUntil).toBeGreaterThan(Date.now());
  await wellbeing.change({ action: "dismiss" });
  wellbeing.message(start + 10 * 60_000);
  expect(wellbeing.status().nudgeUntil).toBe(0);
  await wellbeing.close();
});

test.each([5, 15, 30, 60, 120, 240, 480] as const)(
  "a %i minute break is elapsed time, even across a DST jump",
  async (minutes) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-29T00:45:00Z"));
    const wellbeing = new Wellbeing(config, vi.fn());
    const { breakUntil } = await wellbeing.change({ action: "start", minutes });
    expect(breakUntil).toBe(Date.now() + minutes * 60_000);
    vi.advanceTimersByTime(minutes * 60_000);
    expect(wellbeing.status().breakUntil).toBe(0);
    await wellbeing.close();
  },
);

test.each([
  ["2026-11-16T08:13:52Z", 1, "06:00", "22:50", "2026-11-16T21:50:00Z"],
  ["2026-11-20T22:15:00Z", 5, "22:00", "06:00", "2026-11-21T05:00:00Z"],
  ["2026-11-21T04:59:59Z", 5, "22:00", "06:00", "2026-11-21T05:00:00Z"],
  ["2026-03-28T22:30:00Z", 6, "22:00", "02:30", "2026-03-29T01:00:00Z"],
  ["2026-03-28T22:30:00Z", 6, "22:00", "06:00", "2026-03-29T04:00:00Z"],
  ["2026-10-25T00:15:00Z", 7, "01:00", "02:30", "2026-10-25T00:30:00Z"],
  ["2026-10-25T01:15:00Z", 7, "01:00", "02:30", "2026-10-25T01:30:00Z"],
] as const)(
  "rest of day at %s ends at the scheduled local boundary",
  async (instant, day, start, end, expected) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(instant));
    config.workingHours = { timeZone: "Europe/Stockholm", days: [day], start, end };
    const wellbeing = new Wellbeing(config, vi.fn());
    const { breakUntil } = await wellbeing.change({ action: "restOfDay" });
    expect(breakUntil).toBe(Date.parse(expected));
    vi.advanceTimersByTime(breakUntil - Date.now());
    expect(wellbeing.status().breakUntil).toBe(0);
    expect(wellbeing.pushMode()).toBe("defer");
    await wellbeing.close();
  },
);

test("off-hours minute polling waits quietly until working hours reopen without spamming listeners", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-16T22:00:00Z"));
  config.workingHours = {
    timeZone: "Europe/Stockholm",
    days: [1, 2],
    start: "06:00",
    end: "22:50",
  };
  const delivered: string[] = [];
  const wellbeing = new Wellbeing(config, async (item) => {
    delivered.push(item.payload.tag);
    wellbeing.acknowledge(item.payload.tag, item.endpoints[0]!);
  });
  const listener = vi.fn();
  wellbeing.subscribe(listener);
  wellbeing.enqueue({
    payload: {
      title: "Roy",
      body: "Night note",
      tag: "session:1",
      icon: "/icon.png",
      badge: "/icon.png",
      data: { url: "/", sessionId: "1" },
    },
    endpoints: ["https://fcm.googleapis.com/work"],
  });
  const callsAfterEnqueue = listener.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(delivered).toEqual([]);
  expect(listener.mock.calls.length).toBe(callsAfterEnqueue);
  vi.setSystemTime(new Date("2026-11-17T04:59:30Z"));
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(delivered).toEqual(["session:1"]));
  expect(wellbeing.status().queued).toBe(0);
  await wellbeing.close();
});

test("off-hours queue releases at the first valid working minute when the clock jumps past opening", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-03-29T00:59:30Z"));
  config.workingHours = {
    timeZone: "Europe/Stockholm",
    days: [7],
    start: "02:30",
    end: "03:30",
  };
  const deliver = vi.fn(async (item: DeferredPush) => {
    wellbeing.acknowledge(item.payload.tag, item.endpoints[0]!);
  });
  const wellbeing = new Wellbeing(config, deliver);
  wellbeing.enqueue({
    payload: {
      title: "Roy",
      body: "Ready",
      tag: "session:1",
      icon: "/icon.png",
      badge: "/icon.png",
      data: { url: "/", sessionId: "1" },
    },
    endpoints: ["https://fcm.googleapis.com/work"],
  });
  await vi.advanceTimersByTimeAsync(29_999);
  expect(deliver).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(deliver).toHaveBeenCalledOnce();
  expect(wellbeing.status().queued).toBe(0);
  await wellbeing.close();
});

test("rest of day cannot skip a future workday from a stale menu or disabled schedule", async () => {
  vi.useFakeTimers();
  const wellbeing = new Wellbeing(config, vi.fn());
  const start = () => wellbeing.change({ action: "restOfDay" });
  await expect(start()).rejects.toMatchObject({ code: "BAD_INPUT" });
  config.workingHours = { timeZone: "Europe/Stockholm", days: [1], start: "06:00", end: "22:50" };
  for (const instant of ["2026-11-16T04:59:59Z", "2026-11-16T21:50:00Z", "2026-11-17T10:00:00Z"]) {
    vi.setSystemTime(new Date(instant));
    await expect(start()).rejects.toMatchObject({ code: "BAD_INPUT" });
    expect(wellbeing.status().breakUntil).toBe(0);
  }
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

test("disabled working hours retain their zone and schedule through restart and re-enable", async () => {
  const schedule = {
    timeZone: "America/New_York",
    days: [1, 2, 3, 4, 5, 6, 7],
    start: "06:00",
    end: "22:50",
  };
  let wellbeing = new Wellbeing(config, vi.fn());
  await wellbeing.change({ action: "hours", schedule });
  await wellbeing.change({ action: "hours", schedule: null });
  expect(wellbeing.status().workingHours).toBeUndefined();
  expect(wellbeing.status().savedWorkingHours).toEqual(schedule);
  await wellbeing.close();
  config = await loadConfig(root);
  wellbeing = new Wellbeing(config, vi.fn());
  expect(wellbeing.status().savedWorkingHours).toEqual(schedule);
  expect(wellbeing.status().workingHours).toBeUndefined();
  await wellbeing.change({ action: "hours", schedule: wellbeing.status().savedWorkingHours! });
  await wellbeing.close();
  expect((await loadConfig(root)).workingHours).toEqual(schedule);
});

test("concurrent schedule edit and disable retains the last committed edit", async () => {
  const wellbeing = new Wellbeing(config, vi.fn());
  const initial = { timeZone: "Europe/Paris", days: [1, 2, 3, 4, 5], start: "06:00", end: "22:50" };
  const edited = { ...initial, end: "21:45" };
  await wellbeing.change({ action: "hours", schedule: initial });
  await Promise.all([
    wellbeing.change({ action: "hours", schedule: edited }),
    wellbeing.change({ action: "hours", schedule: null }),
  ]);
  expect(wellbeing.status().workingHours).toBeUndefined();
  expect(wellbeing.status().savedWorkingHours).toEqual(edited);
  await wellbeing.close();
  expect((await loadConfig(root)).savedWorkingHours).toEqual(edited);
});

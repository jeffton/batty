import { expect, test } from "vite-plus/test";
import { workingAvailability } from "@/shared/working-hours-boundary";
import { workingTimeLabel } from "./working-hours-label";

const stockholm = {
  timeZone: "Europe/Stockholm",
  days: [1, 2, 3, 4, 5],
  start: "06:00",
  end: "22:50",
};

test.each([
  ["2026-11-18T21:50:00Z", {}, "2026-11-19T05:00:00Z", "6:00 tomorrow"],
  ["2026-11-20T21:50:00Z", {}, "2026-11-23T05:00:00Z", "6:00 Monday"],
  ["2026-11-20T21:50:00Z", { days: [5, 6] }, "2026-11-21T05:00:00Z", "6:00 tomorrow"],
  [
    "2026-11-21T05:00:00Z",
    { days: [5, 6], start: "22:00", end: "06:00" },
    "2026-11-21T21:00:00Z",
    "22:00",
  ],
  [
    "2026-03-28T22:30:00Z",
    { days: [6, 7], start: "02:30" },
    "2026-03-29T01:00:00Z",
    "3:00 tomorrow",
  ],
  [
    "2026-03-28T15:00:00Z",
    { days: [6, 7], start: "02:15", end: "02:45" },
    "2026-04-04T00:15:00Z",
    "2:15 Saturday",
  ],
  ["2026-10-24T23:00:00Z", { days: [6, 7], start: "02:30" }, "2026-10-25T00:30:00Z", "2:30"],
  [
    "2026-10-25T00:45:00Z",
    { days: [7], start: "02:30", end: "02:45" },
    "2026-10-25T01:30:00Z",
    "2:30",
  ],
  [
    "2026-10-25T00:45:00Z",
    { days: [7], start: "01:00", end: "02:45" },
    "2026-10-25T01:00:00Z",
    "2:00",
  ],
  ["2026-11-23T05:05:00Z", {}, "2026-11-23T05:05:00Z", "6:05"],
  ["2026-11-23T05:00:00Z", {}, "2026-11-23T05:00:00Z", "6:00"],
] as const)("shows the actual return after %s", (after, changes, opening, label) => {
  const days = "days" in changes ? [...changes.days] : stockholm.days;
  const schedule = { ...stockholm, ...changes, days };
  const now = new Date(after);
  const next = workingAvailability(schedule, now);
  expect(next.getTime()).toBe(Date.parse(opening));
  expect(workingTimeLabel(schedule, next, now)).toBe(label);
});

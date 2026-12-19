import { Temporal } from "temporal-polyfill";
import { isWithinWorkingHours, type WorkingHours } from "./working-hours";

export function workingDayEnd(schedule: WorkingHours, now: number): number {
  const local = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(schedule.timeZone);
  const end = Temporal.PlainTime.from(schedule.end);
  const overnight = Temporal.PlainTime.compare(local.toPlainTime(), end) >= 0;
  const date = local.toPlainDate().add({ days: overnight ? 1 : 0 });
  const target = date.toPlainDateTime(end);
  const first = target.toZonedDateTime(schedule.timeZone);
  // A skipped end closes at the clock jump. A repeated end may already have passed once.
  if (!first.toPlainDateTime().equals(target))
    return local.getTimeZoneTransition("next")!.epochMilliseconds;
  if (first.epochMilliseconds <= now)
    return target.toZonedDateTime(schedule.timeZone, { disambiguation: "later" }).epochMilliseconds;
  return first.epochMilliseconds;
}

export function workingAvailability(schedule: WorkingHours, from: Date): Date {
  let at = from;
  const start = Temporal.PlainTime.from(schedule.start);
  while (!isWithinWorkingHours(schedule, at)) {
    const local = Temporal.Instant.fromEpochMilliseconds(at.getTime()).toZonedDateTimeISO(
      schedule.timeZone,
    );
    let day = local.toPlainDate();
    if (Temporal.PlainTime.compare(local.toPlainTime(), start) >= 0) day = day.add({ days: 1 });
    while (!schedule.days.includes(day.dayOfWeek)) day = day.add({ days: 1 });
    // Project the next wall-clock opening at the current offset, but re-evaluate at any earlier clock jump.
    const opening = Temporal.Instant.from(`${day.toPlainDateTime(start)}${local.offset}`);
    const transition = local.getTimeZoneTransition("next");
    at = new Date(Math.min(opening.epochMilliseconds, transition?.epochMilliseconds ?? Infinity));
  }
  return at;
}

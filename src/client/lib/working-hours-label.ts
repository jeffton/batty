import { workingHoursDateKey, type WorkingHours } from "@/shared/working-hours";
export function workingTimeLabel(schedule: WorkingHours, at: Date, now: Date): string {
  const time = at
    .toLocaleTimeString("en-GB", {
      timeZone: schedule.timeZone,
      hour: "numeric",
      minute: "2-digit",
    })
    .replace(/^0/, "");
  const day = workingHoursDateKey(schedule, at);
  const today = workingHoursDateKey(schedule, now);
  if (day === today) return time;
  const tomorrow = new Date(`${today}T00:00:00Z`);
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  if (day === tomorrow.toISOString().slice(0, 10)) return `${time} tomorrow`;
  return `${time} ${at.toLocaleDateString("en-GB", { timeZone: schedule.timeZone, weekday: "long" })}`;
}

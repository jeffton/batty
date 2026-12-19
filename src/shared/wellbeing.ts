import type { WorkingHours } from "./working-hours";

export const BREAK_MINUTES = [5, 10, 15, 30, 60, 120, 240, 480] as const;

export interface WellbeingStatus {
  serverNow: number;
  revision: number;
  breakUntil: number;
  nudgeUntil: number;
  notificationsEnabled: boolean;
  queued: number;
  workingHours?: WorkingHours;
  savedWorkingHours?: WorkingHours;
}

export type WellbeingCommand =
  | { action: "start"; minutes: (typeof BREAK_MINUTES)[number] }
  | { action: "restOfDay" }
  | { action: "resume"; breakUntil: number }
  | { action: "dismiss" }
  | { action: "notifications"; enabled: boolean }
  | { action: "hours"; schedule: WorkingHours | null };

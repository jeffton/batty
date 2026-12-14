import type { AntigravityUsageWindow } from "@/shared/types";

export function usageWindowDisplay(window: AntigravityUsageWindow, now: number) {
  const remaining =
    window.usedPercent === undefined
      ? undefined
      : Math.min(100, Math.max(0, 100 - window.usedPercent));
  const resetMs = window.resetsAt === null ? undefined : window.resetsAt - now;
  const seconds = window.windowSeconds;
  const hours = seconds === undefined ? undefined : seconds / 3600;
  const duration =
    hours === undefined ? window.label : hours >= 24 ? `${hours / 24}d` : `${hours}h`;
  const pace =
    remaining !== undefined && resetMs !== undefined && resetMs > 0 && seconds
      ? Math.min(1, resetMs / (seconds * 1000))
      : undefined;
  const difference =
    remaining === undefined || pace === undefined ? undefined : remaining - pace * 100;
  const deviation = Math.round(Math.abs(difference ?? 0));
  const paceLabel =
    difference === undefined
      ? undefined
      : deviation === 0
        ? "On pace"
        : `${deviation}% ${difference < 0 ? "in deficit" : "surplus"}`;
  const resetMinutes = Math.floor(Math.max(0, resetMs ?? 0) / 60_000);
  const resetHours = Math.floor(resetMinutes / 60);
  const resetDuration =
    resetHours >= 24
      ? `${Math.floor(resetHours / 24)}d ${resetHours % 24}h`
      : `${resetHours}h ${String(resetMinutes % 60).padStart(2, "0")}m`;
  const balance =
    remaining === undefined ? "quota unavailable" : `${remaining.toFixed(0)}% remaining`;
  return {
    id: window.id,
    remaining,
    pace,
    label: `${duration ? `${duration}: ` : ""}${balance}`,
    paceLabel,
    resetLabel:
      resetMs === undefined ? undefined : resetMs <= 0 ? "Reset due" : `Resets in ${resetDuration}`,
  };
}

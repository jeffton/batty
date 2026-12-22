export const BREAK_GAP_MS = 10 * 60_000;
export const BREAK_AFTER_MS = 25 * 60_000;

export interface BreakActivityWindow {
  start: number;
  last: number;
}

export function advanceBreakActivity(
  previous: BreakActivityWindow | undefined,
  at: number,
): BreakActivityWindow {
  if (!previous || at - previous.last > BREAK_GAP_MS) return { start: at, last: at };
  return { start: previous.start, last: Math.max(previous.last, at) };
}

import type { UiMessage } from "@/shared/types";

type Range = { after: number; through: number };

export function rewoundRangeLookup(ranges: readonly Range[]): (message: UiMessage) => boolean {
  const merged: Range[] = [];
  for (const range of [...ranges].sort((a, b) => a.after - b.after)) {
    const last = merged.at(-1);
    if (last && range.after <= last.through) last.through = Math.max(last.through, range.through);
    else merged.push({ ...range });
  }
  return (message) => {
    if (message.role === "assistant" && message.directDelivery) return false;
    if (!/^[1-9]\d*(?::\d+)?$/.test(message.id)) return false;
    const id = Number(message.id.split(":")[0]);
    if (!Number.isSafeInteger(id)) return false;
    let low = 0;
    let high = merged.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (merged[middle]!.after < id) low = middle + 1;
      else high = middle;
    }
    return low > 0 && id <= merged[low - 1]!.through;
  };
}

import type { Context } from "@earendil-works/chord/context";
import type { MemorySnapshot } from "./memory-documents";
import type { MemoryLeaf } from "./memory-projection";
import { key, renderView, type Part } from "./memory-view";

export function snapshotView(view: string, snapshot: MemorySnapshot) {
  return `${view}\n<!-- batty-optchat:${JSON.stringify(snapshot)} -->`;
}

// Workers inherit the prepared tree, not main's native pending messages.
// Pending originals stay searchable and zoomable, including their images.
export function workerMemoryView(view: string, snapshot: MemorySnapshot) {
  const tree = view.slice(0, view.indexOf("\n</chat>") + "\n</chat>".length);
  const pending =
    snapshot.prepared < snapshot.count
      ? `\n<unprepared-main-memory>\nMain messages ${snapshot.prepared}–${snapshot.count - 1} are awaiting tree preparation. Retrieve complete originals and images with memory_zoom(id, 1), or locate them with memory_search.\n</unprepared-main-memory>`
      : "";
  return snapshotView(`${tree}${pending}`, snapshot);
}

export function snapshotFromView(view: string): MemorySnapshot | undefined {
  const metadata = /\n<!-- batty-optchat:(\{.*\}) -->$/.exec(view);
  return metadata ? JSON.parse(metadata[1]!) : undefined;
}

type SnapshotSource = {
  count: number;
  prepared: number;
  generation: number;
  parts: readonly Part[];
  closedTasks?: readonly Part[];
  leaf: (id: number, context: Context) => Promise<MemoryLeaf>;
  node: (part: Part, context: Context, generation: number) => Promise<string>;
};

export async function countThrough(
  source: Pick<SnapshotSource, "count" | "leaf">,
  maximum: number,
  context: Context,
) {
  // Search or another turn may already have indexed entries beyond this input.
  let low = 0,
    high = source.count;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((await source.leaf(middle, context)).source <= maximum) low = middle + 1;
    else high = middle;
  }
  return low;
}

// A summary can cover both sides of a closed task. Use its intact subtrees
// instead of losing adjacent answers or replaying the closed exchange.
export function contextParts(part: Part, closedTasks?: readonly Part[], limit = Infinity): Part[] {
  if (part.start >= limit) return [];
  const end = part.start + part.count;
  const closed = closedTasks?.find(
    (task) => task.count > 0 && task.start < end && task.start + task.count > part.start,
  );
  if (closed && closed.start <= part.start && closed.start + closed.count >= end) return [];
  if (!closed && end <= limit) return [part];
  const count = part.count / 2;
  return [
    ...contextParts({ start: part.start, count }, closedTasks, limit),
    ...contextParts({ start: part.start + count, count }, closedTasks, limit),
  ];
}

export async function captureMemorySnapshot(
  source: SnapshotSource,
  maximum: number,
  context: Context,
) {
  const count = await countThrough(source, maximum, context);
  const prepared = Math.min(source.prepared, count);
  const parts = source.parts.flatMap((part) => contextParts(part, source.closedTasks, prepared));
  const nodes = new Map<string, string>();
  for (const part of parts)
    nodes.set(key(part), await source.node(part, context, source.generation));
  const view = renderView(parts, nodes);
  return {
    view,
    snapshot: {
      generation: source.generation,
      count,
      prepared,
      ...(source.closedTasks?.length ? { closedTasks: source.closedTasks.length } : {}),
    },
  };
}

import type { Context } from "@earendil-works/chord/context";
import {
  defineDoc,
  type ConversationId,
  type Cursor,
  type Harness,
  type Storage,
} from "@earendil-works/pi-durable";
import { WorkerMemory, MemoryIndexDoc, type WorkerMemoryPacket } from "./memory-documents";
import { snapshotFromView, workerMemoryView } from "./memory-snapshot";

type LegacyPacket = WorkerMemoryPacket & {
  tail?: string;
  attachments?: { type: string }[];
};

const Migration = defineDoc<{
  generation: number;
  cursor?: Cursor;
  complete: boolean;
}>({
  kind: "batty.migration.worker-memory-v1",
  version: 1,
  scope: "session",
  checkpointWhen: () => true,
  initial: () => ({ generation: 0, complete: false }),
});

function visibleEnd(view: string): number {
  let end = 0;
  for (const [, start, count] of view.matchAll(/^(\d+)\+(\d+)\|/gm)) {
    end = Math.max(end, Number(start) + Number(count));
  }
  return end;
}

function normalize(packet: LegacyPacket, generation: number): WorkerMemoryPacket | undefined {
  if (packet.view === null) return;
  const close = packet.view.indexOf("\n</chat>");
  if (close < 0) throw new Error("Worker memory view has no closing tree tag");
  const tree = packet.view.slice(0, close + "\n</chat>".length);
  let snapshot = packet.snapshot ?? snapshotFromView(packet.view);
  if (!snapshot) {
    // Pre-snapshot documents pinned just the displayed tree. Never add a
    // suffix of history that wasn't provably visible to that worker.
    const count = visibleEnd(tree);
    snapshot = { generation, count, prepared: count };
  }
  const view = workerMemoryView(tree, snapshot);
  if (
    view === packet.view &&
    packet.snapshot &&
    packet.tail === undefined &&
    !packet.attachments?.length
  )
    return;
  return { view, snapshot };
}

// Only called while the runtime lock is held, before accepting requests or
// resuming tasks. Existing packet revisions stay in Pi's no-checkpoint history.
export async function migrateWorkerMemory(
  harness: Harness,
  storage: Storage,
  mainId: ConversationId,
  context: Context,
) {
  const prior = await harness.snapshot(Migration, context);
  if (prior?.complete) return;
  const generation =
    prior?.generation ?? (await harness.snapshot(MemoryIndexDoc, mainId, context))?.generation ?? 0;
  if (!prior) {
    await harness.commit(async (tx) => {
      (await tx.doc(Migration)).generation = generation;
    }, context);
  }
  let cursor = prior?.cursor;
  let examined = 0;
  let updated = 0;
  do {
    const page = await storage.scanConversations({}, 100, cursor, context);
    for (const { id } of page.items) {
      const record = await storage.findDocument(
        {
          kind: WorkerMemory.definition.kind,
          scope: { kind: "conversation", conversationId: id },
        },
        "current",
        context,
      );
      if (!record) continue;
      examined++;
      try {
        const saved = await storage.document(record.id, "current", context);
        const packet = normalize(saved!.value as LegacyPacket, generation);
        if (!packet) continue;
        await harness.commit(async (tx) => {
          const doc = (await tx.doc(WorkerMemory, id)) as LegacyPacket;
          doc.view = packet.view;
          doc.snapshot = packet.snapshot;
          delete doc.tail;
          delete doc.attachments;
        }, context);
        updated++;
      } catch (cause) {
        throw new Error(`Cannot migrate worker memory document ${record.id} (conversation ${id})`, {
          cause,
        });
      }
    }
    cursor = page.next;
    await harness.commit(async (tx) => {
      const progress = await tx.doc(Migration);
      if (cursor) progress.cursor = cursor;
      else delete progress.cursor;
      progress.complete = cursor === undefined;
    }, context);
  } while (cursor);
  console.log("OptChat worker memory migration:", { examined, updated });
}

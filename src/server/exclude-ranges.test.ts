import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { MemoryIndexDoc, SessionMemory } from "./memory-documents";
import { context } from "./runtime";
import { openInstance, storageRoot } from "./remote-workers.integration-fixtures";
import { createSessionOperations } from "./session-api";
import { observeSession } from "./session-observer";
import { TranscriptImages } from "./transcript-images";
import { fixture, cleanup } from "./memory-test-fixture";
import type { ExcludeRangeInput } from "@/shared/owner-api";

test("main.exclude-ranges excludes mid-history and trailing ranges without rewind notices, preserving SessionMemory.boundary, OptChat tree and auto-recall", async () => {
  vi.stubEnv("PI_OFFLINE", "1");
  const directory = await mkdtemp(join(storageRoot, "batty-exclude-ranges-"));
  let instance = await openInstance(directory, "exclude-ranges");
  const stream = new AbortController();
  const calls: string[] = [];
  const answer = (reply: string) => (request: { messages: unknown[] }) => {
    calls.push(JSON.stringify(request.messages));
    return fauxAssistantMessage(reply);
  };
  const submit = async (content: string) => {
    const { main } = instance.runtime;
    await (await main.submit({ type: "input", content }, context)).wait(context);
    await main.waitForIdle(context);
    return instance.runtime.state();
  };
  const exclude = async (ranges: readonly ExcludeRangeInput[]) => {
    const reply = await createSessionOperations(instance.runtime, {
      transcriptImages: new TranscriptImages(join(directory, "previews")),
    }).get("main.exclude-ranges")!({ ranges }, { signal: new AbortController().signal });
    return reply.value as {
      ok: true;
      excluded: { after: number; through: number; start: number; count: number }[];
      latestEntryId: number;
    };
  };

  try {
    instance.faux.setResponses([
      answer("keep-alpha-reply"),
      answer("drop-bravo-reply"),
      answer("keep-charlie-reply"),
      answer("drop-delta-reply"),
      answer("keep-echo-reply"),
      answer("drop-foxtrot-reply"),
    ]);

    const s1 = await submit("keep-alpha-prompt quartzlantern");
    const afterAlpha = Number(s1.messages.at(-1)!.id);
    const s2 = await submit("drop-bravo-prompt obsidianwalrus");
    const throughBravo = Number(s2.messages.at(-1)!.id);
    const s3 = await submit("keep-charlie-prompt ambercompass");
    const afterCharlie = Number(s3.messages.at(-1)!.id);
    const s4 = await submit("drop-delta-prompt cobaltbadger");
    const throughDelta = Number(s4.messages.at(-1)!.id);
    const s5 = await submit("keep-echo-prompt silverharbor");
    const afterEcho = Number(s5.messages.at(-1)!.id);
    const s6 = await submit("drop-foxtrot-prompt crimsonotter");

    // Prepare the OptChat tree and pin a realistic SessionMemory boundary in the middle
    // so Bravo sits before the boundary (archived) and Delta/Foxtrot sit after it (active tail).
    await instance.runtime.memory.prepare(context);
    const archivedBefore = await instance.runtime.harness.snapshot(
      SessionMemory,
      instance.runtime.main.id,
      context,
    );
    const pinnedBoundary = afterCharlie;
    await instance.runtime.main.commit(async (tx) => {
      const session = await tx.doc(SessionMemory, instance.runtime.main.id);
      session.boundary = pinnedBoundary;
    }, context);

    const open = Promise.withResolvers<void>();
    const liveRanges = Promise.withResolvers<readonly { after: number; through: number }[]>();
    observeSession(
      instance.runtime,
      instance.runtime.main.id,
      new TranscriptImages(join(directory, "previews")),
      s6.historyCursor,
      async (event) => {
        if (event.type === "reset") open.resolve();
        if (event.type === "state" && event.state.rewoundRanges?.length === 3) {
          liveRanges.resolve(event.state.rewoundRanges);
        }
      },
      stream.signal,
      (error) => {
        open.reject(error);
        liveRanges.reject(error);
      },
    );
    await open.promise;

    const result = await exclude([
      { after: afterAlpha, through: throughBravo },
      { after: afterCharlie, through: throughDelta },
      { after: afterEcho, throughLatest: true },
    ]);

    expect(result.ok).toBe(true);
    expect(result.excluded).toHaveLength(3);
    expect(result.excluded[0]).toMatchObject({ after: afterAlpha, through: throughBravo });
    expect(result.excluded[1]).toMatchObject({ after: afterCharlie, through: throughDelta });
    expect(result.excluded[2]).toMatchObject({
      after: afterEcho,
      through: result.latestEntryId,
    });
    expect(result.excluded.every((item) => item.count >= 2)).toBe(true);

    // Live UI watcher receives updated rewoundRanges without any new chat message.
    const observedRanges = await liveRanges.promise;
    stream.abort();
    expect(observedRanges).toEqual(
      result.excluded.map(({ after, through }) => ({ after, through })),
    );

    // No batty.closed-task notice appended and SessionMemory.boundary is untouched.
    const afterExclude = await instance.runtime.state();
    expect(afterExclude.messages).toEqual(s6.messages);
    expect(afterExclude.messages.filter((m) => m.role === "assistant" && m.rewindNotice)).toEqual(
      [],
    );
    const entries = (
      await instance.runtime.main.entries({ order: "ascending" }, 500, undefined, context)
    ).items;
    expect(entries.some((entry) => entry.kind === "batty.closed-task")).toBe(false);
    const sessionAfter = await instance.runtime.harness.snapshot(
      SessionMemory,
      instance.runtime.main.id,
      context,
    );
    expect(sessionAfter!.boundary).toBe(pinnedBoundary);
    expect(archivedBefore).toBeDefined();

    // Explicit memory_search / memory_zoom still see originals in permanent archive.
    const found = await instance.runtime.memory.search({ query: "obsidianwalrus" });
    expect(found).toHaveLength(1);
    expect(await instance.runtime.memory.zoom(found[0]!.id, 1)).toContain("obsidianwalrus");

    // Restart preserves excluded ranges and excludes them from <chat>, native tail, and auto-recall.
    await instance.close();
    instance = await openInstance(directory, "exclude-ranges");
    expect((await instance.runtime.state()).rewoundRanges).toEqual(observedRanges);

    instance.faux.setResponses([answer("fresh-reply")]);
    await submit("remind me about obsidianwalrus cobaltbadger crimsonotter quartzlantern");

    const promptText = calls.at(-1)!;
    expect(promptText).toContain("keep-alpha-prompt");
    expect(promptText).toContain("keep-charlie-prompt");
    expect(promptText).toContain("keep-echo-prompt");
    expect(promptText).not.toMatch(
      /drop-bravo|drop-delta|drop-foxtrot|obsidianwalrus.*drop-bravo|cobaltbadger.*drop-delta|crimsonotter.*drop-foxtrot/,
    );
    // Only the fresh user message itself may contain the probe words — never recalled history.
    expect(promptText).not.toContain("drop-bravo-reply");
    expect(promptText).not.toContain("drop-delta-reply");
    expect(promptText).not.toContain("drop-foxtrot-reply");
  } finally {
    stream.abort();
    await instance.close();
    await rm(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
}, 20000);

test("main.exclude-ranges validates idle state, ordering, bounds, throughLatest and overlaps", async () => {
  vi.stubEnv("PI_OFFLINE", "1");
  const directory = await mkdtemp(join(storageRoot, "batty-exclude-validate-"));
  const instance = await openInstance(directory, "exclude-validate");
  const { main, memory } = instance.runtime;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  try {
    instance.faux.setResponses([
      fauxAssistantMessage("r1"),
      fauxAssistantMessage("r2"),
      fauxAssistantMessage("r3"),
      async () => {
        started.resolve();
        await release.promise;
        return fauxAssistantMessage("busy-done");
      },
    ]);

    const ask = async (content: string) => {
      await (await main.submit({ type: "input", content }, context)).wait(context);
      await main.waitForIdle(context);
      return instance.runtime.state();
    };

    const s1 = await ask("m1");
    const e1 = Number(s1.messages.at(-1)!.id);
    const s2 = await ask("m2");
    const e2 = Number(s2.messages.at(-1)!.id);
    const s3 = await ask("m3");
    const e3 = Number(s3.messages.at(-1)!.id);

    await expect(memory.excludeRanges([], context)).rejects.toThrow("at least one range");
    await expect(memory.excludeRanges([{ after: e1, through: e1 }], context)).rejects.toThrow(
      "after < through",
    );
    await expect(memory.excludeRanges([{ after: e1, through: e3 + 100 }], context)).rejects.toThrow(
      "latestEntryId",
    );
    await expect(
      memory.excludeRanges(
        [
          { after: e1, throughLatest: true },
          { after: e2, through: e3 },
        ],
        context,
      ),
    ).rejects.toThrow("last excluded range");
    await expect(
      memory.excludeRanges(
        [{ after: e1, through: e2, throughLatest: true } as unknown as ExcludeRangeInput],
        context,
      ),
    ).rejects.toThrow("not both");
    await expect(
      memory.excludeRanges(
        [
          { after: e1, through: e2 },
          { after: e2 - 1, through: e3 },
        ],
        context,
      ),
    ).rejects.toThrow("must not overlap");

    // Busy main rejects excludeRanges.
    const active = await main.submit({ type: "input", content: "busy-turn" }, context);
    await started.promise;
    await expect(memory.excludeRanges([{ after: e1, through: e2 }], context)).rejects.toThrow(
      "Wait for the main conversation to finish",
    );
    release.resolve();
    await active.wait(context);
    await main.waitForIdle(context);

    // Adjacent disjoint ranges are accepted; subsequent overlapping call is rejected.
    await memory.excludeRanges(
      [
        { after: e1, through: e2 },
        { after: e2, through: e3 },
      ],
      context,
    );
    await expect(memory.excludeRanges([{ after: e1, through: e2 }], context)).rejects.toThrow(
      "existing rewound ranges",
    );
  } finally {
    release.resolve();
    await instance.close();
    await rm(directory, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
}, 20000);

test("history() never replays entries when persisted closedTasks are unsorted or nested", async () => {
  const f = await fixture();
  const { main, memory, harness } = await f.open({ sessionTailBytes: 1_000_000 });
  cleanup.push(async () => {
    await memory.close();
    await harness.close(context);
  });

  const requests: string[] = [];
  f.faux.setResponses([
    fauxAssistantMessage("kept-first-reply"),
    fauxAssistantMessage("nested-outer-start-reply"),
    fauxAssistantMessage("nested-inner-reply"),
    fauxAssistantMessage("nested-outer-end-reply"),
    fauxAssistantMessage("kept-last-reply"),
    (request) => {
      requests.push(JSON.stringify(request.messages));
      return fauxAssistantMessage("probe-done");
    },
  ]);

  const ask = async (content: string) => {
    await (await main.submit({ type: "input", content }, context)).wait(context);
    await main.waitForIdle(context);
    return (await main.entries({}, 1, undefined, context)).items[0]!.id;
  };

  const e1 = await ask("kept-first");
  const e2 = await ask("nested-outer-start");
  const e3 = await ask("nested-inner");
  const e4 = await ask("nested-outer-end");
  await ask("kept-last");
  await memory.prepare(context);

  // Inject unsorted, nested overlapping closedTasks directly into MemoryIndexDoc,
  // then reload through a fresh memory instance to verify history() stays monotonic.
  await main.commit(async (tx) => {
    const idx = await tx.doc(MemoryIndexDoc, main.id);
    idx.closedTasks = [
      { after: e2, through: e3, start: 4, count: 2 },
      { after: e1, through: e4, start: 2, count: 6 },
    ];
  }, context);

  await memory.close();
  await harness.close(context);
  const reopened = await f.open({ sessionTailBytes: 1_000_000 });
  cleanup.push(async () => {
    await reopened.memory.close();
    await reopened.harness.close(context);
  });

  f.faux.setResponses([
    (request) => {
      requests.push(JSON.stringify(request.messages));
      return fauxAssistantMessage("probe-done");
    },
  ]);
  await (
    await reopened.main.submit({ type: "input", content: "final-check" }, context)
  ).wait(context);
  await reopened.main.waitForIdle(context);

  const sent = requests.at(-1)!;
  expect(sent).toContain("kept-first");
  expect(sent).toContain("kept-last");
  expect(sent).not.toContain("nested-outer-start");
  expect(sent).not.toContain("nested-inner");
  expect(sent).not.toContain("nested-outer-end");
}, 20000);

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { Harness, createRegistry, MemoryStorage } from "@earendil-works/pi-durable";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { loadConfig } from "./config";
import { retainInput } from "./input-receipts";
import { Runtime } from "./runtime";
import { encodeRuntimeNotice } from "./runtime-notices";
import { storageRoot } from "./test-storage";

test("withdrawn queued input has one immutable receipt after an idempotent retry", async () => {
  const storage = new MemoryStorage();
  const harness = await Harness.open(
    storage,
    { models: createModels(), registry: createRegistry() },
    context,
  );
  try {
    const main = await harness.root(context);
    const submissionId = await main.commit(
      async (tx) =>
        (
          await tx.createSubmission({
            conversationId: main.id,
            type: "input",
            status: "queued",
            requestId: "retry-id",
          })
        ).id,
      context,
    );
    await retainInput(main, submissionId, "never lose these words", "retry-id");
    await retainInput(main, submissionId, "never lose these words", "retry-id");
    await main.commit(
      (tx) => tx.settleSubmission(submissionId, { status: "unanswered", reason: "aborted" }),
      context,
    );
    const entries = await storage.scanEntries({ conversationId: main.id }, 20, undefined, context);
    const receipts = entries.items.filter((entry) => entry.kind === "batty.input-admitted");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.data).toMatchObject({
      content: "never lose these words",
      clientMessageId: "retry-id",
    });
  } finally {
    await harness.close(context);
  }
});

test("runtime attaches report sender metadata to monitor handover reports", async () => {
  const directory = await mkdtemp(join(storageRoot, "batty-monitor-report-"));
  vi.stubEnv("PI_OFFLINE", "1");
  let runtime: Runtime | undefined;
  try {
    await mkdir(join(directory, ".batty"));
    await mkdir(join(directory, "work"));
    await writeFile(
      join(directory, ".batty/options.json"),
      JSON.stringify({
        workspacesRoots: [directory],
        webPushSubject: "mailto:test@example.com",
      }),
    );
    const config = {
      ...(await loadConfig(directory)),
      selfPath: join(directory, "work"),
      defaultProvider: "faux",
      defaultModel: "report-test",
      memoryModel: "faux/report-test",
    };
    const faux = fauxProvider({ models: [{ id: "report-test" }] });
    const openRuntime = () =>
      Runtime.open(config, {
        resume: false,
        beforeStart: (opened) => opened.models.registerNativeProvider(faux.provider),
      });
    runtime = await openRuntime();
    const reportMarkdown =
      "Agent monitor switched model from `openai-codex/gpt-6.3-astra` to **DeepSeek V4.1 Flash**.";
    const matchingContent = encodeRuntimeNotice({
      kind: "subagent",
      text: `[subagent 3503846 report]\n${reportMarkdown}`,
      data: {
        runtimePresentation: {},
        runtimeNotice: { text: "Subagent 3503846 report", markdown: reportMarkdown },
        subagent: { sessionId: "3503846" },
      },
    });
    const mismatchedContent = encodeRuntimeNotice({
      kind: "subagent",
      text: "[subagent 9999999 report]\nSpoofed",
      data: {
        runtimePresentation: {},
        runtimeNotice: { text: "Subagent 9999999 report", markdown: "Spoofed" },
        subagent: { sessionId: "9999999" },
      },
    });
    const deliveryTaskId = 9001;
    const mainId = runtime.main.id;
    await runtime.main.commit(async (tx) => {
      const validEntry = await tx.appendEntry(mainId, {
        kind: "pi.message",
        model: [{ role: "user", content: matchingContent, timestamp: 100 }],
      });
      await tx.createSubmission({
        conversationId: mainId,
        type: "input",
        status: "done",
        requestId: `batty-monitor-report:${deliveryTaskId}`,
        entry: validEntry.id,
        answer: validEntry.id,
      });
      const invalidEntry = await tx.appendEntry(mainId, {
        kind: "pi.message",
        model: [{ role: "user", content: mismatchedContent, timestamp: 101 }],
      });
      await tx.createSubmission({
        conversationId: mainId,
        type: "input",
        status: "done",
        requestId: `batty-monitor-report:${deliveryTaskId}:retry:1`,
        entry: invalidEntry.id,
        answer: invalidEntry.id,
      });
    }, context);
    await runtime.close();
    runtime = undefined;

    const db = await openNodeSqliteDatabase(join(directory, ".batty", "runtime.sqlite"));
    try {
      await db.run(
        "INSERT INTO tasks VALUES (?, ?, 'batty.delivery', 'terminal', 0, 0, ?)",
        deliveryTaskId,
        mainId,
        JSON.stringify({
          kind: "batty.delivery",
          input: { workerId: "3503846", childId: 3503846 },
        }),
      );
    } finally {
      await db.close();
    }

    runtime = await openRuntime();
    const page = await runtime.messages("main");
    const reports = page.messages.filter(
      (message): message is Extract<(typeof page.messages)[number], { role: "custom" }> =>
        message.role === "custom" && message.customType === "batty-runtime-notice:subagent",
    );
    expect(reports).toHaveLength(2);
    expect(reports[0]).toMatchObject({
      transferKind: "report",
      steeringSender: { kind: "agent", sessionId: "3503846" },
    });
    expect(reports[1]!.transferKind).toBeUndefined();
    expect(reports[1]!.steeringSender).toBeUndefined();

    const state = await runtime.state("main");
    const stateReports = state.messages.filter(
      (message) =>
        message.role === "custom" && message.customType === "batty-runtime-notice:subagent",
    );
    expect(stateReports[0]).toMatchObject({
      transferKind: "report",
      steeringSender: { kind: "agent", sessionId: "3503846" },
    });
  } finally {
    await runtime?.close();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

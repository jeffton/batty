import { expect, test, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { streamSimple as codexStream } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { defineExtension, defineTool, GenerationTask, hook } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { siteArtifactRef } from "@/shared/artifacts";
import { DeliveryRecord } from "./orchestration-history";
import { OrchestrationDoc } from "./orchestration-state";
import { fixture, until, withAttachments } from "./orchestration-test-fixture";
import { decodeRuntimeNotice } from "./runtime-notices";

test("cron fails when native Codex exhausts its output limit inside malformed tool arguments", async () => {
  const { faux, models, orchestration, open, registry } = await fixture();
  const execute = vi.fn(async () => ({ output: [fauxText("unexpected execution")] }));
  registry.install(
    defineExtension({
      name: "cut-off-tool-fixture",
      tools: [
        defineTool({
          name: "record_report",
          description: "Record a report",
          parameters: Type.Object({ report: Type.String() }),
          execute,
        }),
      ],
    }),
  );
  const toolCall = {
    type: "function_call",
    id: "fc_fixture",
    call_id: "call_fixture",
    name: "record_report",
  };
  const delta = '{"report":"unfinished';
  const events = [
    { type: "response.created", response: { id: "resp_fixture" } },
    { type: "response.output_item.added", output_index: 0, item: { ...toolCall, arguments: "" } },
    { type: "response.function_call_arguments.delta", output_index: 0, delta },
    { type: "response.output_item.done", output_index: 0, item: { ...toolCall, arguments: delta } },
    {
      type: "response.incomplete",
      response: {
        id: "resp_fixture",
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
      },
    },
  ];
  const fetch = vi.fn(
    async () => new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")),
  );
  const apiKey = `test.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } }))}.test`;
  const original = models.streamSimple.bind(models);
  models.streamSimple = (model, request, options) =>
    model.id === "faux-2"
      ? codexStream(
          {
            ...model,
            api: "openai-codex-responses",
            provider: "openai-codex",
            baseUrl: "https://example.test",
          },
          normalizeContext(request),
          { ...options, transport: "sse", apiKey, fetch },
        )
      : original(model, request, options);
  faux.setResponses([fauxAssistantMessage([fauxText("failure acknowledged")])]);
  const { harness, main } = await open();
  const job = await orchestration.addJob({
    title: "Truncated cron",
    prompt: "Record a report",
    model: "faux/faux-2",
    delivery: "direct",
    schedule: { kind: "at", in: "1h" },
  });
  await main.commit(async (tx) => {
    (await tx.doc(OrchestrationDoc)).jobs[job.id]!.nextAt = Date.now() - 1;
  }, context);
  await orchestration.tick();
  await until(async () => (await orchestration.listRunningCron()).length === 0);
  await main.waitForIdle(context);
  const run = (await orchestration.listRunLogs(job.id))[0]!;
  const child = (await harness.conversation(Number(run.sessionId) as never, context))!;
  const { entries, messages } = await child.context(context);
  expect(messages.findLast((message) => message.role === "assistant")).toMatchObject({
    role: "assistant",
    provider: "openai-codex",
    stopReason: "length",
    rawStopReason: "incomplete.max_output_tokens",
    content: [expect.objectContaining({ type: "toolCall", argumentsError: expect.any(String) })],
  });
  expect(
    entries.some((entry) => entry.model?.some((message) => message.role === "toolResult")),
  ).toBe(false);
  expect(execute).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(run).toMatchObject({ status: "failed", output: expect.stringContaining("output limit") });
  expect((await harness.getTask(run.taskId, context))!.state.outcome).toMatchObject({
    status: "failed",
  });
  const failure = (await main.context(context)).messages
    .flatMap((message) => (message.role === "user" ? [decodeRuntimeNotice(message.content)] : []))
    .find((notice) => notice?.kind === "cron");
  expect(failure?.text).toContain(run.output);
  expect(failure?.data?.cron).toMatchObject({ deliveredToUser: false });
  expect(failure?.data?.directDelivery).toBeUndefined();
});

test.each(["truncated", "continued", "attachment-only"] as const)(
  "cron distinguishes partial text from the final result (%s)",
  async (mode) => {
    const site = {
      kind: "site" as const,
      id: "result",
      name: "Result",
      url: "/result",
      public: false as const,
    };
    const ref = siteArtifactRef(site.id);
    const { faux, orchestration, open, registry } = await fixture(
      10_000,
      console.error,
      undefined,
      undefined,
      async () => ({ sites: [site] }),
    );
    const onYield = vi.fn((message) =>
      message.stopReason === "length"
        ? { kind: "continue" as const, continue: "Finish the response" }
        : undefined,
    );
    if (mode === "continued") {
      registry.install(
        defineExtension({
          name: "length-continuation-fixture",
          hooks: [hook(GenerationTask, { onYield })],
        }),
      );
    }
    const { harness, main } = await open();
    const truncated = fauxAssistantMessage(
      [fauxText(withAttachments("NO_REPLY", { artifactRefs: [ref] }))],
      {
        stopReason: "length",
      },
    );
    const completed = fauxAssistantMessage([
      fauxText(withAttachments("", { artifactRefs: [ref] })),
    ]);
    faux.setResponses(
      mode === "attachment-only"
        ? [completed]
        : [
            truncated,
            mode === "continued"
              ? completed
              : fauxAssistantMessage([fauxText("failure acknowledged")]),
          ],
    );
    const job = await orchestration.addJob({
      title: "Final result",
      prompt: "Return an attachment",
      delivery: "direct",
      schedule: { kind: "at", in: "1h" },
    });
    await main.commit(async (tx) => {
      (await tx.doc(OrchestrationDoc)).jobs[job.id]!.nextAt = Date.now() - 1;
    }, context);
    await orchestration.tick();
    await until(async () => (await orchestration.listRunningCron()).length === 0);
    await main.waitForIdle(context);
    const run = (await orchestration.listRunLogs(job.id))[0]!;
    const receipt = await harness.snapshot(DeliveryRecord, String(run.taskId), context);
    if (mode === "truncated") {
      expect(run).toMatchObject({
        status: "failed",
        output: expect.stringContaining("output limit"),
      });
      expect(run.output).not.toContain("NO_REPLY");
      expect(receipt?.presentation).toBeUndefined();
      expect(receipt?.directDelivered).toBeUndefined();
    } else {
      expect(run).toMatchObject({ status: "completed", output: "" });
      expect(receipt).toMatchObject({ directDelivered: true, presentation: { sites: [site] } });
      const delivery = (await main.context(context)).messages
        .flatMap((message) =>
          message.role === "user" ? [decodeRuntimeNotice(message.content)] : [],
        )
        .find((notice) => notice?.kind === "cron");
      expect(delivery?.data).toMatchObject({
        directDelivery: { text: "" },
        runtimePresentation: { sites: [site] },
      });
      if (mode === "continued")
        expect(onYield).toHaveBeenCalledWith(
          expect.objectContaining({ stopReason: "length" }),
          expect.anything(),
          expect.anything(),
        );
    }
  },
);

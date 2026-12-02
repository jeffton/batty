import { expect, test } from "vite-plus/test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { readAttachmentText } from "@/shared/message-attachments";
import { extractMessageAttachments } from "./message-presentation";
import { normalizeMessage } from "./pi-state";
import { fixture, withAttachments } from "./orchestration-test-fixture";
import { projectRuntimeNoticeContext, projectRuntimeNoticeRequest } from "./runtime-notices";
import type { SentFileDescriptor, SiteAttachmentDescriptor } from "@/shared/types";

const proof = {
  id: "proof",
  name: "Proof.txt",
  downloadUrl: "/api/sent-files/proof",
  size: 3,
  mimeType: "text/plain",
  kind: "file",
} satisfies SentFileDescriptor;

test("attachment envelopes are suppressed during streaming, even when the marker is split", () => {
  const signed = withAttachments("Done", { artifactRefs: ["file:proof"] });
  for (let length = "Done\n\n<".length; length <= signed.length; length++)
    expect(readAttachmentText(signed.slice(0, length), true).text).toBe("Done");
  expect(readAttachmentText("Ordinary \n\nparagraph", true).text).toBe("Ordinary \n\nparagraph");

  const streamed = normalizeMessage(
    fauxAssistantMessage([
      fauxText(signed),
      fauxThinking("reasoning between visible blocks"),
      fauxText("Still streaming\n\n<batty-attach"),
    ]),
    0,
    { streamingAssistant: true },
  );
  expect(streamed).toMatchObject({
    blocks: [
      fauxText("Done"),
      fauxThinking("reasoning between visible blocks"),
      fauxText("Still streaming"),
    ],
  });
});

test("literal code examples are not interpreted as selections", () => {
  const example = withAttachments("Example:", { artifactRefs: ["file:proof"] });
  const fenced = `Example:\n\n\`\`\`text\n${example}\n\`\`\`\n\nMore instructions.`;
  const exampleMessage = fauxAssistantMessage(fenced);
  expect(extractMessageAttachments(exampleMessage).selections).toEqual([]);
  expect(exampleMessage.content).toEqual([fauxText(fenced)]);
  expect(readAttachmentText(fenced, true).text).toBe(fenced);
  const inline = "Here is the syntax: `" + example.split("\n\n")[1] + "`";
  expect(readAttachmentText(inline)).toEqual({ text: inline, selections: [], errors: [] });
  const quoted = example.replace(/^<batty/m, "> <batty");
  expect(readAttachmentText(quoted).text).toBe(quoted);
  const incomplete = 'before\n\n<batty-attachments>{"artifactRefs": [\n\nafter';
  expect(readAttachmentText(incomplete)).toEqual({
    text: "before\n\nafter",
    selections: [],
    errors: ["Incomplete message attachment metadata"],
  });
  expect(readAttachmentText(example + " prose after the tag")).toEqual({
    text: "Example:\n\nprose after the tag",
    selections: [],
    errors: ["Message attachment metadata must be on its own line"],
  });
});

test("delivery metadata comes from stored selections, not assistant prose, and stays out of UI replies", async () => {
  const site: SiteAttachmentDescriptor = {
    kind: "site",
    id: "weather-id",
    name: "Lys & Skyer",
    url: "/api/sites/weather-private",
    public: false,
  };
  let resolved = 0;
  const { faux, models, open } = await fixture(
    undefined,
    undefined,
    undefined,
    undefined,
    async () => {
      resolved++;
      return { sites: [site], sentFiles: [proof] };
    },
  );
  const stream = models.streamSimple.bind(models);
  models.streamSimple = (model, request, options) =>
    stream(model, projectRuntimeNoticeRequest(request), options);
  const { main } = await open();
  const marker = withAttachments("", { artifactRefs: ["file:proof", "site:weather-id"] });
  const reasoning = { ...fauxThinking("attachment selection"), thinkingSignature: "opaque" };
  const copied = '[Batty delivery receipt: attached file "Proof.txt", site "Lys & Skyer"]';
  const deliveryFields = {
    deliveredAttachments: [
      { kind: "file", name: "Proof.txt" },
      { kind: "site", name: "Lys & Skyer" },
    ],
  };
  faux.setResponses([
    fauxAssistantMessage([reasoning, fauxText(marker)]),
    fauxAssistantMessage([fauxText("Commentary"), reasoning, fauxText(marker)]),
    fauxAssistantMessage(copied),
    (request) => {
      const body = request.messages.filter((message) => message.role === "assistant");
      expect(body.map((message) => message.content)).toEqual([
        [fauxText("Commentary")],
        [fauxText(copied)],
      ]);
      const metadata = request.messages.filter(
        (message) =>
          message.role === "user" &&
          String(message.content).startsWith("Batty runtime attachment metadata"),
      );
      expect(metadata).toHaveLength(2);
      for (const frame of metadata)
        expect(String(frame.content)).toContain(JSON.stringify(deliveryFields).slice(1));
      expect(JSON.stringify(request.messages)).not.toMatch(
        /battyPresentation|weather-private|weather-id|batty-attachments/,
      );
      return fauxAssistantMessage("No further delivery");
    },
  ]);
  const submit = async (content: string) =>
    expect(
      (await (await main.submit({ type: "input", content }, context)).wait(context)).status,
    ).toBe("done");
  await submit("Send the site and file");
  const estimate = projectRuntimeNoticeContext(await main.context(context));
  expect(estimate.messages.findLast((message) => message.role !== "system")?.role).toBe(
    "assistant",
  );
  expect(
    estimate.contributions.findLast((messages) => messages[0]?.role === "assistant"),
  ).toMatchObject([
    { role: "assistant", content: [reasoning] },
    { role: "user", content: expect.stringMatching(/^Batty runtime attachment metadata/) },
  ]);
  await submit("Send with commentary");
  await submit("Emit plain text");
  await submit("Check prior delivery");

  const replies = (await main.context(context)).entries.flatMap((entry) =>
    (entry.model ?? []).filter((message) => message.role === "assistant"),
  );
  expect(resolved).toBe(2);
  expect(replies).toHaveLength(4);
  expect(replies[0]).toMatchObject({
    battyPresentation: { sites: [site], sentFiles: [proof] },
    content: [reasoning],
  });
  expect(normalizeMessage(replies[0]!, 0)).toMatchObject({
    blocks: [fauxThinking(reasoning.thinking)],
    sentFiles: [proof],
    sites: [site],
  });
  expect(replies[1]).toMatchObject({
    battyPresentation: { sites: [site], sentFiles: [proof] },
    content: [fauxText("Commentary"), reasoning],
  });
  expect(replies[2]).not.toHaveProperty("battyPresentation");
  expect(normalizeMessage(replies[2]!, 2)).toMatchObject({ blocks: [fauxText(copied)] });
  expect(replies[3]).not.toHaveProperty("battyPresentation");
});

test("persisted interim and final assistant messages carry only their own selections", async () => {
  const { faux, registry, models, open } = await fixture(
    undefined,
    undefined,
    undefined,
    undefined,
    async (_conversation, selection) => {
      expect(selection).toEqual({ artifactRefs: ["file:proof"] });
      return { sentFiles: [proof] };
    },
  );
  registry.install(
    defineExtension({
      name: "presentation-test",
      tools: [
        defineTool({
          name: "work",
          description: "Continue after an interim delivery",
          parameters: Type.Object({}),
          execute: async () => ({ output: [fauxText("work complete")] }),
        }),
      ],
    }),
  );
  const stream = models.streamSimple.bind(models);
  models.streamSimple = (model, request, options) =>
    stream(model, projectRuntimeNoticeRequest(request), options);
  let { main, harness } = await open();
  faux.setResponses([
    fauxAssistantMessage(
      [
        fauxText(withAttachments("Interim text", { artifactRefs: ["file:proof"] })),
        fauxThinking("Thought between prose blocks"),
        fauxText(
          withAttachments("More interim prose", { artifactRefs: ["file:proof"] }) +
            "\n\nStill the same commentary",
        ),
        fauxToolCall("work", {}),
      ],
      { stopReason: "toolUse" },
    ),
    (request) => {
      const result = request.messages.findIndex((message) => message.role === "toolResult");
      expect(result).toBeGreaterThan(0);
      expect(request.messages[result - 1]?.role).toBe("assistant");
      expect(request.messages[result + 1]).toMatchObject({
        role: "user",
        content: expect.stringMatching(/^Batty runtime attachment metadata/),
      });
      return fauxAssistantMessage("Final text");
    },
    fauxAssistantMessage(
      'Bad metadata\n\n<batty-attachments>{"notSupported":true}</batty-attachments>',
    ),
  ]);
  await (await main.submit({ type: "input", content: "Start" }, context)).wait(context);
  await (await main.submit({ type: "input", content: "Try invalid" }, context)).wait(context);
  await harness.close(context);
  ({ main } = await open());
  const replies = (await main.context(context)).entries.flatMap((entry) =>
    (entry.model ?? []).filter((message) => message.role === "assistant"),
  );
  expect(replies).toHaveLength(3);
  expect(replies[0]).toMatchObject({
    battyPresentation: { sentFiles: [proof] },
    content: [
      { type: "text", text: "Interim text" },
      fauxThinking("Thought between prose blocks"),
      { type: "text", text: "More interim prose\n\nStill the same commentary" },
      { type: "toolCall", name: "work" },
    ],
  });
  expect(replies[1]).toMatchObject({ content: [{ type: "text", text: "Final text" }] });
  expect(replies[1]).not.toHaveProperty("battyPresentation");
  expect(replies[2]).not.toHaveProperty("battyPresentation");
  expect(replies[2]).toMatchObject({
    content: [
      { type: "text", text: "Bad metadata" },
      {
        type: "text",
        text: "\n\nAttachment selection failed: Invalid message attachment metadata",
      },
    ],
  });
});

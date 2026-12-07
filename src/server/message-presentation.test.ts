import { expect, test } from "vite-plus/test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { convertMessages as convertGeminiMessages } from "@earendil-works/pi-ai/api/google-shared";
import { convertResponsesMessages } from "@earendil-works/pi-ai/api/openai-responses-shared";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { readAttachmentText } from "@/shared/message-attachments";
import {
  applyMessageAttachments,
  extractMessageAttachments,
  type PresentedAssistant,
} from "./message-presentation";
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

test("marker-first replies hide the selector and its separator without trimming the caption", () => {
  const selection = { artifactRefs: ["file:proof"], browserId: "browser-id" };
  const marker = withAttachments("", selection).trimStart();
  const caption = "Sådan 🦾\n\n  Indrykning";
  for (const suffix of ["", "\n", "\n\n"])
    expect(readAttachmentText(marker + suffix)).toEqual({
      text: "",
      selections: [selection],
      errors: [],
    });
  for (const separator of ["\n", "\n\n"])
    expect(readAttachmentText(marker + separator + caption)).toEqual({
      text: caption,
      selections: [selection],
      errors: [],
    });
  for (let length = 1; length <= marker.length; length++)
    expect(readAttachmentText(marker.slice(0, length), true).text).toBe("");
  expect(readAttachmentText(marker + "\n\n\n" + caption, true).text).toBe("\n" + caption);

  const other = { artifactRefs: ["site:second"] };
  expect(readAttachmentText(withAttachments(marker, other) + "\n\n" + caption)).toEqual({
    text: caption,
    selections: [selection, other],
    errors: [],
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

test("live model history replays successful selections as assistant text without sending them again", async () => {
  const site: SiteAttachmentDescriptor = {
    kind: "site",
    id: "weather-id",
    name: "Lys & Skyer",
    url: "/api/sites/weather-private",
    public: false,
  };
  const browser: SiteAttachmentDescriptor = {
    kind: "browser",
    id: "browser-descriptor-id",
    browserId: "browser-session-id",
    name: "Browser",
    url: "/api/browsers/private-session",
    public: false,
  };
  const selection = {
    artifactRefs: ["file:proof", "site:weather-id"],
    browserId: browser.browserId,
  };
  let resolved = 0;
  const { faux, models, open } = await fixture(
    undefined,
    undefined,
    undefined,
    undefined,
    async (_conversation, selected) => {
      expect(selected).toEqual(selection);
      resolved++;
      return { sites: [site, browser], sentFiles: [proof] };
    },
  );
  const stream = models.streamSimple.bind(models);
  models.streamSimple = (model, request, options) =>
    stream(model, projectRuntimeNoticeRequest(request), options);
  const { main } = await open();
  const marker = withAttachments("", selection).trimStart();
  const caption = { ...fauxText("Commentary"), textSignature: "opaque-text" };
  const reasoning = { ...fauxThinking("attachment selection"), thinkingSignature: "opaque" };
  const copied = '[Batty delivery receipt: attached file "Proof.txt", site "Lys & Skyer"]';
  const deliveryFields = {
    deliveredAttachments: [
      { kind: "file", name: "Proof.txt" },
      { kind: "site", name: "Lys & Skyer" },
      { kind: "browser" },
    ],
  };
  faux.setResponses([
    fauxAssistantMessage([reasoning, fauxText(marker)]),
    fauxAssistantMessage([reasoning, { ...caption, text: marker + "\n\n" + caption.text }]),
    fauxAssistantMessage(copied),
    (request) => {
      const body = request.messages.filter((message) => message.role === "assistant");
      expect(body.map((message) => message.content)).toEqual([
        [reasoning, fauxText(marker)],
        [reasoning, fauxText(marker), caption],
        [fauxText(copied)],
      ]);
      const metadata = request.messages.filter(
        (message) =>
          message.role === "user" &&
          String(message.content).startsWith("Batty runtime attachment metadata"),
      );
      expect(metadata).toHaveLength(2);
      for (const frame of metadata) {
        expect(String(frame.content)).toContain(JSON.stringify(deliveryFields).slice(1));
        expect(String(frame.content)).not.toMatch(
          /weather-id|browser-session-id|batty-attachments/,
        );
      }
      expect(JSON.stringify(request.messages)).not.toMatch(
        /battyPresentation|weather-private|private-session|browser-descriptor-id/,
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
    { role: "assistant", content: [reasoning, fauxText(marker)] },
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
    battyPresentation: { sites: [site, browser], sentFiles: [proof] },
    content: [reasoning],
  });
  expect(normalizeMessage(replies[0]!, 0)).toMatchObject({
    blocks: [fauxThinking(reasoning.thinking)],
    sentFiles: [proof],
    sites: [site, browser],
  });
  expect(replies[1]).toMatchObject({
    battyPresentation: { sites: [site, browser], sentFiles: [proof] },
    content: [reasoning, caption],
  });
  expect(normalizeMessage(replies[1]!, 1)).toMatchObject({
    blocks: expect.arrayContaining([fauxText("Commentary")]),
  });
  expect(replies[2]).not.toHaveProperty("battyPresentation");
  expect(normalizeMessage(replies[2]!, 2)).toMatchObject({ blocks: [fauxText(copied)] });
  expect(replies[3]).not.toHaveProperty("battyPresentation");
});

test("provider payloads keep native signed items intact alongside an unsigned selector", () => {
  const marker = withAttachments("", { artifactRefs: ["file:proof"] }).trimStart();
  const codex = openaiCodexProvider().getModels()[0]!;
  const caption = {
    ...fauxText("Signed caption"),
    textSignature: JSON.stringify({ v: 1, id: "msg_caption", phase: "final_answer" }),
  };
  const presented = {
    ...fauxAssistantMessage([caption]),
    provider: codex.provider,
    api: codex.api,
    model: codex.id,
    battyPresentation: { sentFiles: [proof] },
  };
  const rendered = convertResponsesMessages(
    codex,
    normalizeContext(projectRuntimeNoticeRequest({ messages: [presented] })),
    new Set(),
  );
  expect(rendered.slice(0, 2)).toMatchObject([
    { type: "message", role: "assistant", content: [{ type: "output_text", text: marker }] },
    {
      type: "message",
      role: "assistant",
      id: "msg_caption",
      phase: "final_answer",
      content: [{ type: "output_text", text: caption.text }],
    },
  ]);
  expect(rendered[0]).toMatchObject({ phase: undefined });

  const gemini = googleProvider()
    .getModels()
    .find((model) => /^gemini-[34]/.test(model.id))!;
  const tool = { ...fauxToolCall("work", {}), thoughtSignature: "dG9vbC1zaWduYXR1cmU=" };
  const textSignature = "Y2FwdGlvbi1zaWduYXR1cmU=";
  const commentary = {
    ...presented,
    provider: gemini.provider,
    api: gemini.api,
    model: gemini.id,
    content: [{ ...caption, textSignature }, tool],
    stopReason: "toolUse" as const,
  };
  expect(
    convertGeminiMessages(
      gemini,
      normalizeContext(
        projectRuntimeNoticeRequest({
          messages: [
            { role: "user", content: "Work", timestamp: 0 },
            commentary,
            {
              role: "toolResult",
              toolName: tool.name,
              toolCallId: tool.id,
              content: [fauxText("Complete")],
              isError: false,
              timestamp: 2,
            },
          ],
        }),
      ),
    ),
  ).toMatchObject([
    { role: "user", parts: [{ text: "Work" }] },
    {
      role: "model",
      parts: [
        { text: marker },
        { text: caption.text, thoughtSignature: textSignature },
        { functionCall: { name: tool.name }, thoughtSignature: tool.thoughtSignature },
      ],
    },
    { role: "user", parts: [{ functionResponse: { name: tool.name } }] },
    {
      role: "user",
      parts: [{ text: expect.stringMatching(/^Batty runtime attachment metadata/) }],
    },
  ]);
});

test("failed, undelivered, and archived selections never become live history examples", async () => {
  const marker = withAttachments("", { artifactRefs: ["file:proof"] }).trimStart();
  const missing = withAttachments("", { artifactRefs: ["file:missing"] }).trimStart();
  const answer = fauxAssistantMessage(marker + "\n" + missing + "\n\nHere is what I found.");
  await applyMessageAttachments(answer, async ({ artifactRefs }) => {
    if (artifactRefs?.includes("file:missing")) throw new Error("Artifact not found");
    return { sentFiles: [proof] };
  });
  const undelivered = fauxAssistantMessage(missing);
  const archived: PresentedAssistant = {
    ...fauxAssistantMessage("Archived reply"),
    battyPresentation: { sentFiles: [{ ...proof, id: "archive-only" }], historical: true },
  };
  const request = projectRuntimeNoticeRequest({ messages: [answer, undelivered, archived] });
  const history = request.messages.filter((message) => message.role === "assistant");
  expect(history.map((message) => message.content)).toEqual([
    [
      fauxText(marker),
      fauxText("Here is what I found."),
      fauxText("\n\nAttachment selection failed: Artifact not found"),
    ],
    [],
    [fauxText("Archived reply")],
  ]);
  expect(JSON.stringify(request.messages)).not.toMatch(/file:missing|file:archive-only/);
  expect(answer.content[0]).toEqual(fauxText("Here is what I found."));
  expect(undelivered.content[0]).toEqual(fauxText(missing));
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
      expect(request.messages[result - 1]).toMatchObject({
        role: "assistant",
        content: [
          fauxText(withAttachments("", { artifactRefs: ["file:proof"] }).trimStart()),
          fauxText("Interim text"),
          fauxThinking("Thought between prose blocks"),
          fauxText("More interim prose\n\nStill the same commentary"),
          { type: "toolCall", name: "work" },
        ],
      });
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

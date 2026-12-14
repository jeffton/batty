import { expect, test } from "vite-plus/test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ExternalAssistantMessage, ExternalTurnRequest } from "@earendil-works/pi-durable";
import type { Message } from "@earendil-works/pi-ai";
import { externalPrompt } from "./external-prompt";
import type { PresentedAssistant } from "./message-presentation";

const system: Message = { role: "system", content: "Use Batty tools", timestamp: 0 };
const memory: Message = { role: "user", content: "<chat>original memory</chat>", timestamp: 1 };
const ask: Message = { role: "user", content: "What does this show?", timestamp: 4 };
const model = "gemini-4-neon-high";
const cwd = "/fixture";

test("resuming a native AGY session confirms the previous delivery without replaying the reply", async () => {
  const past = await externalPrompt([system, memory], undefined, model, cwd);
  const answer: ExternalAssistantMessage & PresentedAssistant = {
    ...fauxAssistantMessage("previous answer"),
    api: "external-harness",
    provider: "antigravity",
    model,
    externalSessionId: "test-session",
    externalContextKey: past.contextKey,
    externalCwd: cwd,
    battyPresentation: {
      sites: [{ kind: "site", id: "private-id", name: "Example", url: "/private", public: false }],
    },
  };
  const messages = [system, memory, answer, ask];
  const delivery = {
    at: new Date(answer.timestamp).toISOString(),
    deliveredAttachments: [{ kind: "site", name: "Example" }],
  };
  const resumed = await externalPrompt(messages, answer, model, cwd);
  expect(resumed.sessionId).toBe("test-session");
  expect(resumed.prompt[0]).toEqual({
    type: "text",
    text: JSON.stringify({ role: "runtime", battyDelivery: delivery }),
  });
  expect(JSON.stringify(resumed.prompt)).not.toMatch(/previous answer|private-id|\/private/);
  const rehydrated = await externalPrompt(messages, undefined, model, cwd);
  expect(rehydrated.prompt[2]).toEqual({
    type: "text",
    text:
      "\n\n" +
      JSON.stringify({
        role: "assistant",
        content: ["previous answer"],
        battyDelivery: delivery,
      }),
  });
  expect(JSON.stringify(rehydrated.prompt)).not.toMatch(/private-id|\/private/);

  const call = fauxToolCall("read", { path: "picture.png" });
  const image = { type: "image" as const, mimeType: "image/png", data: "AQID" };
  const continuation = {
    sessionId: "test-session",
    contextKey: past.contextKey,
    modelId: model,
    cwd,
    toolCallId: call.id,
  } satisfies ExternalTurnRequest["externalContinuation"];
  const withImage = await externalPrompt(
    [
      system,
      memory,
      { ...answer, content: [call], stopReason: "toolUse" },
      {
        role: "toolResult",
        toolName: "read",
        toolCallId: call.id,
        content: [image],
        isError: false,
        timestamp: 3,
      },
    ],
    undefined,
    model,
    cwd,
    undefined,
    continuation,
  );
  expect(withImage.sessionId).toBe("test-session");
  expect(withImage.prompt[1]).toEqual(resumed.prompt[0]);
  expect(withImage.prompt.at(-1)).toEqual(image);

  const oversized = await externalPrompt(
    [
      system,
      memory,
      { ...answer, content: [call], stopReason: "toolUse" },
      {
        role: "toolResult",
        toolName: "read",
        toolCallId: call.id,
        content: [{ type: "text", text: "å".repeat(100_000) }, image],
        isError: false,
        timestamp: 3,
      },
    ],
    undefined,
    model,
    cwd,
    undefined,
    continuation,
  );
  expect(oversized.sessionId).toBeUndefined();
  expect(oversized.prompt.at(-1)).toEqual(image);
  expect(JSON.stringify(oversized.prompt)).toContain("original memory");
});

test("resume sends only new inputs and images; changed memory, workspace or intervening engine rehydrates current history", async () => {
  const past = await externalPrompt([system, memory], undefined, model, cwd);
  expect(past.prompt[1]).toMatchObject({ type: "text", text: /^\n\n\{"role":"user"/ });
  const answer: ExternalAssistantMessage = {
    ...fauxAssistantMessage("previous answer"),
    api: "external-harness",
    provider: "antigravity",
    model,
    externalSessionId: "test-session",
    externalContextKey: past.contextKey,
    externalCwd: cwd,
  };
  const image = { type: "image" as const, mimeType: "image/png", data: "AQID" };
  const upload: Message = {
    ...ask,
    role: "user",
    content: [image],
  };
  const messages = [system, memory, answer, ask, upload];
  const next = await externalPrompt(messages, answer, model, cwd);
  expect(next.sessionId).toBe("test-session");
  expect(next.prompt.at(-1)).toEqual(upload.content[0]);
  expect(JSON.stringify(next.prompt)).not.toContain("previous answer");
  const large = { ...ask, content: "x".repeat(192_000) + "actual question" };
  const full = await externalPrompt([...messages, upload, large], answer, model, cwd);
  expect(full.sessionId).toBeUndefined();
  expect(full.prompt.filter((block) => block.type === "image")).toEqual([image, image]);
  const frames = full.prompt.filter((block) => block.type === "text").map((b) => b.text);
  expect(frames.join("")).toContain("previous answer");
  expect(JSON.parse(frames.at(-3)!).content).toEqual([{ image: 1 }]);
  expect(JSON.parse(frames.at(-2)!).content).toEqual([{ image: 2 }]);
  expect(JSON.parse(frames.at(-1)!).content).toEqual([large.content]);

  for (const independent of [
    await externalPrompt(messages, answer, model, "/different"),
    await externalPrompt(messages, { ...answer, stopReason: "aborted" }, model, cwd),
    await externalPrompt(
      [system, { ...memory, content: "replacement archive" }, answer, ask],
      answer,
      model,
      cwd,
    ),
    await externalPrompt(
      [system, memory, answer, fauxAssistantMessage("Pi perspective"), ask],
      answer,
      model,
      cwd,
    ),
  ]) {
    expect(independent.sessionId).toBeUndefined();
    expect(JSON.stringify(independent.prompt)).toContain("previous answer");
  }
});

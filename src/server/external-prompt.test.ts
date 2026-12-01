import { expect, test } from "vite-plus/test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { ExternalAssistantMessage } from "@earendil-works/pi-durable";
import type { Message } from "@earendil-works/pi-ai";
import { externalPrompt } from "./external-prompt";
import type { PresentedAssistant } from "./message-presentation";
import { projectRuntimeNoticeRequest } from "./runtime-notices";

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
  const { messages } = projectRuntimeNoticeRequest({ messages: [system, memory, answer, ask] });
  const resumed = await externalPrompt(messages, answer, model, cwd);
  expect(resumed.sessionId).toBe("test-session");
  expect(resumed.prompt[0]).toEqual({
    type: "text",
    text: '[Batty delivery receipt: attached site "Example"]',
  });
  expect(JSON.stringify(resumed.prompt)).not.toMatch(/previous answer|private-id/);
  const rehydrated = await externalPrompt(messages, undefined, model, cwd);
  expect(JSON.stringify(rehydrated.prompt)).toContain("previous answer");
  expect(JSON.stringify(rehydrated.prompt)).toContain("Batty delivery receipt");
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
  const upload: Message = {
    ...ask,
    role: "user",
    content: [{ type: "image", mimeType: "image/png", data: "AQID" }],
  };
  const messages = [system, memory, answer, ask, upload];
  const next = await externalPrompt(messages, answer, model, cwd);
  expect(next.sessionId).toBe("test-session");
  expect(next.prompt.at(-1)).toEqual(upload.content[0]);
  expect(JSON.stringify(next.prompt)).not.toContain("previous answer");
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

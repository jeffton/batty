import {
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { applyMessageAttachments } from "../../server/message-presentation";
import { normalizeMessage } from "../../server/pi-state";
import { encodeRuntimeNotice } from "../../server/runtime-notices";
import { image, video } from "./commentary-attachments";

export async function markerTransportFixture() {
  const envelope = (id: string) =>
    `\n\n<batty-attachments>\u007b"artifactRefs":["file:${id}"]}</batty-attachments>`;
  const resolve = async ({ artifactRefs }: { artifactRefs?: string[] }) => ({
    sentFiles: [video, image].filter((file) => artifactRefs?.includes(`file:${file.id}`)),
  });
  const commentary = fauxAssistantMessage(
    [
      fauxText("Before the commentary marker" + envelope(video.id)),
      fauxThinking("Reasoning between visible blocks"),
      fauxText("After the commentary marker"),
      fauxToolCall("read", { path: "fixture" }),
    ],
    { stopReason: "toolUse" },
  );
  const active = normalizeMessage(
    {
      ...commentary,
      content: [
        ...commentary.content.slice(0, 2),
        fauxText("Streaming another block\n\n<batty-atta"),
      ],
    },
    0,
    { streamingAssistant: true },
  );
  await applyMessageAttachments(commentary, resolve);
  const final = fauxAssistantMessage([
    fauxText("Before the final marker" + envelope(image.id) + "\n\nAfter the final marker"),
  ]);
  await applyMessageAttachments(final, resolve);
  const notices = [
    normalizeMessage(
      {
        role: "user",
        timestamp: 1,
        content: encodeRuntimeNotice({
          kind: "subagent",
          text: "Worker report",
          data: {
            runtimeNotice: { text: "Worker report", markdown: "Worker selected existing data" },
            runtimePresentation: { sentFiles: [{ ...image, id: "worker", name: "Worker.svg" }] },
          },
        }),
      },
      1,
    )!,
    normalizeMessage(
      {
        role: "user",
        timestamp: 2,
        content: encodeRuntimeNotice({
          kind: "cron",
          text: "Scheduled report",
          data: {
            cron: { sessionId: "cron", runId: "fixture" },
            directDelivery: { text: "Cron selected existing data" },
            runtimePresentation: { sentFiles: [{ ...image, id: "cron", name: "Cron.svg" }] },
          },
        }),
      },
      2,
    )!,
  ];
  return {
    active,
    commentary: { ...normalizeMessage(commentary, 3)!, id: "201" },
    done: [...notices, normalizeMessage(final, 4)!].map((message, index) => ({
      ...message,
      id: String(202 + index),
    })),
  };
}

import { expect, test } from "vite-plus/test";
import { rewindableReplies } from "./rewind-reply";
import type { SessionState, UiAssistantMessage, UiMessage } from "@/shared/types";
const reply = (id: string, changes: Partial<UiAssistantMessage> = {}): UiAssistantMessage => ({
  id,
  role: "assistant",
  timestamp: 1,
  turnPhase: "final",
  stopReason: "stop",
  blocks: [{ type: "text", text: `Reply ${id}` }],
  ...changes,
});
const user = (id: string): UiMessage => ({
  id,
  role: "user",
  timestamp: 1,
  blocks: [{ type: "text", text: "Next" }],
});
const session = (messages: UiMessage[], changes: Partial<SessionState> = {}) =>
  ({ messages, isStreaming: false, pendingMessageCount: 0, ...changes }) as SessionState;
test("eligible terminal replies with later active user or genuine reply, not passive or rewound", () => {
  const anchor = reply("1");
  const extra = user("2");
  expect(rewindableReplies(session([anchor, extra]), true)(anchor)).toBe(true);
  expect(
    rewindableReplies(
      session([anchor, reply("2", { directDelivery: { kind: "system" } })]),
      true,
    )(anchor),
  ).toBe(false);
  expect(
    rewindableReplies(
      session([anchor, extra], { rewoundRanges: [{ after: 1, through: 2 }] }),
      true,
    )(anchor),
  ).toBe(false);
  const cases: UiAssistantMessage[] = [
    reply("1", { stopReason: "length" }),
    reply("1", {
      blocks: [],
      sentFiles: [
        {
          id: "f",
          name: "file.txt",
          downloadUrl: "/f",
          size: 1,
          mimeType: "text/plain",
          kind: "file",
        },
      ],
    }),
    reply("1", { stopReason: "error" }),
    reply("1", { stopReason: "aborted" }),
    reply("1", { turnPhase: "intermediate" }),
    reply("1", { blocks: [{ type: "text", text: "NO_REPLY" }] }),
    reply("1", { blocks: [] }),
  ];
  expect(
    cases.map((message) => rewindableReplies(session([message, extra]), true)(message)),
  ).toEqual([true, true, false, false, false, false, false]);
});

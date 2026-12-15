import { expect, test } from "vite-plus/test";
import { rewindableReplies } from "./rewind-reply";
import { buildTranscriptDisplayEntries } from "./transcript-display";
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
const view = (message: UiMessage) => ({ message, toolStatesByCallId: new Map() });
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
test("each reply gets its own toggle even within one section and always-show-details", () => {
  const entries = [view(user("1")), view(reply("2")), view(reply("3")), view(user("4"))];
  const canRewindReply = rewindableReplies(session(entries.map((entry) => entry.message)), true);
  for (const alwaysShowDetails of [false, true]) {
    const result = buildTranscriptDisplayEntries(entries, {
      canRewindReply,
      alwaysShowDetails,
      openDetailsSectionKey: "reply:2",
    });
    const replies = result.entries.filter(
      (entry) => entry.kind === "message" && entry.entry.message.role === "assistant",
    );
    expect(replies.map((entry) => entry.kind === "message" && entry.detailsToggle)).toEqual([
      { sectionKey: "reply:2", expanded: true, rewind: true },
      { sectionKey: "reply:3", expanded: false, rewind: true },
    ]);
  }
});

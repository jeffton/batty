import { expect, test } from "vite-plus/test";
import { rewoundRangeLookup } from "./rewound-ranges";
import { buildToolStateLookup, buildTranscriptMessages } from "./transcript";
import type { UiMessage } from "@/shared/types";
const user = (id: string): UiMessage => ({
  id,
  role: "user",
  timestamp: 0,
  blocks: [{ type: "text", text: id }],
});
const assistant = (id: string, changes: Record<string, unknown> = {}) =>
  ({
    id,
    role: "assistant",
    timestamp: 0,
    turnPhase: "final",
    stopReason: "stop",
    blocks: [{ type: "text", text: "Rewind complete." }],
    ...changes,
  }) as UiMessage;
test("merged exclusive/inclusive ranges handle projected IDs and leave direct deliveries untouched", () => {
  const includes = rewoundRangeLookup([
    { after: 10, through: 13 },
    { after: 3, through: 8 },
    { after: 7, through: 11 },
  ]);
  expect(
    ["3", "4", "8:1", "11", "13:2", "14", "9:bad", "optimistic:9", "9007199254740992"].map((id) =>
      includes(user(id)),
    ),
  ).toEqual([false, true, true, true, true, false, false, false, false]);
  expect(includes(assistant("9", { directDelivery: { kind: "system" } }))).toBe(false);
});
test("only trusted marker bubbles are removed before error aggregation; source stays intact", () => {
  const entries = [
    assistant("1", { stopReason: "error", errorMessage: "provider error", blocks: [] }),
    assistant("2", { rewindNotice: true }),
    assistant("3", { rewindNotice: true }),
    user("4"),
    assistant("5"),
  ];
  const rendered = buildTranscriptMessages(entries, buildToolStateLookup(entries, []));
  expect(rendered.map(({ message }) => message.id)).toEqual(["1", "4", "5"]);
  expect(entries).toHaveLength(5);
});

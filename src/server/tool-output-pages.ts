import { defineTool, type EntryId, type Storage } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { outputBytes, readToolOutput, toolOutputPage } from "./tool-output-format";

export function createReadToolOutput(storage: Pick<Storage, "entry">) {
  return defineTool({
    name: readToolOutput,
    description:
      "Read a byte page from a previous Batty tool result in this conversation. Use the entry and offset from the output continuation notice. Does not rerun the tool.",
    parameters: Type.Object({
      entry: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
      offset: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    }),
    callers: ["model"],
    replay: "safe",
    async execute({ entry, offset }, api, context) {
      const stored = await storage.entry(api.conversationId, entry as EntryId, context);
      const result = stored?.entry.model?.[0];
      if (stored?.entry.conversationId !== api.conversationId || result?.role !== "toolResult")
        throw new Error("No tool result from this conversation at that entry");
      const bytes = outputBytes(result.content);
      if (offset > bytes.length) throw new Error("Offset is past the end of the tool output");
      return { output: [toolOutputPage(bytes, entry, offset)] };
    },
  });
}

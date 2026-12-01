import { defineTool, type EntryId, type Storage } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import type { ExternalMcpResult } from "./external-mcp";

export const readToolOutput = "read_tool_output";
// AGY 1.5.21 cuts the combined MCP reply at about 10 KB; leave room for the continuation.
const pageBytes = 9 * 1024;

type Block = ExternalMcpResult["content"][number];

function outputBytes(blocks: readonly Block[]) {
  return Buffer.from(
    blocks
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n"),
    "utf8",
  );
}

function utf8Boundary(bytes: Buffer, offset: number) {
  while (offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80) offset--;
  return offset;
}

function page(bytes: Buffer, entry: number, offset: number) {
  const start = utf8Boundary(bytes, offset);
  const end = utf8Boundary(bytes, Math.min(start + pageBytes, bytes.length));
  const continuation =
    end === bytes.length
      ? ""
      : `\n\n[Batty output continues at byte ${end} of ${bytes.length}. Call ${readToolOutput} with entry=${entry}, offset=${end} to retrieve more without rerunning the tool.]`;
  return { type: "text" as const, text: bytes.toString("utf8", start, end) + continuation };
}

export function previewToolOutput(blocks: Block[], entry: number | undefined) {
  if (entry === undefined || blocks.some((block) => block.type !== "text")) return blocks;
  const bytes = outputBytes(blocks);
  return bytes.length > pageBytes ? [page(bytes, entry, 0)] : blocks;
}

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
      return { output: [page(bytes, entry, offset)] };
    },
  });
}

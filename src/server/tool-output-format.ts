import type { ExternalMcpResult } from "./external-mcp";

export const readToolOutput = "read_tool_output";
// AGY 1.5.21 cuts the combined MCP reply at about 10 KB; leave room for the continuation.
const pageBytes = 9 * 1024;

type Block = ExternalMcpResult["content"][number];

export function outputBytes(blocks: readonly Block[]) {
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

export function toolOutputPage(bytes: Buffer, entry: number, offset: number) {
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
  return bytes.length > pageBytes ? [toolOutputPage(bytes, entry, 0)] : blocks;
}

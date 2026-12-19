import type { AntigravityPromptBlock } from "./antigravity-acp";

// AGY 1.5.30 joins ACP text blocks before clipping each rendered USER_INPUT.
// An injected userMessage has a 130-byte wrapper, including the local timestamp.
const inputBytes = 192_000 - 130;
const hookOutputBytes = 1_048_576;
const pageStart = '{"injectSteps":[';
const pageEnd = "]}";
const pageOverhead = pageStart.length + pageEnd.length;
const hookStepCodeUnits = Math.floor(
  (hookOutputBytes - pageOverhead - JSON.stringify({ userMessage: "" }).length) / "\\u0000".length,
);

export function requiresInputSteps(prompt: readonly AntigravityPromptBlock[]) {
  return (
    prompt.reduce(
      (bytes, block) => bytes + (block.type === "text" ? Buffer.byteLength(block.text) : 0),
      0,
    ) > inputBytes
  );
}

function packFrames(prompt: readonly AntigravityPromptBlock[]) {
  const steps: string[] = [];
  let current = "";
  let size = 0;
  for (const block of prompt) {
    if (block.type !== "text") continue;
    const bytes = Buffer.byteLength(block.text);
    if (size && size + bytes > inputBytes) {
      steps.push(current);
      current = "";
      size = 0;
    }
    if (bytes <= inputBytes) {
      current += block.text;
      size += bytes;
      continue;
    }
    const frame = Buffer.from(block.text);
    let offset = 0;
    while (frame.length - offset > inputBytes) {
      let end = offset + inputBytes;
      while ((frame[end]! & 0xc0) === 0x80) end--;
      steps.push(frame.toString("utf8", offset, end));
      offset = end;
    }
    current = frame.toString("utf8", offset);
    size = frame.length - offset;
  }
  if (current) steps.push(current);
  return steps;
}

function inputPages(prompt: readonly AntigravityPromptBlock[]) {
  const steps: string[] = [];
  const pages: string[] = [];
  let page: string[] = [];
  let size = pageOverhead;

  function flush() {
    pages.push(pageStart + page.join(",") + pageEnd);
    page = [];
    size = pageOverhead;
  }

  function append(text: string, encoded: string) {
    const bytes = Buffer.byteLength(encoded);
    if (size + (page.length ? 1 : 0) + bytes > hookOutputBytes) flush();
    size += (page.length ? 1 : 0) + bytes;
    page.push(encoded);
    steps.push(text);
  }

  for (const text of packFrames(prompt)) {
    const encoded = JSON.stringify({ userMessage: text });
    if (Buffer.byteLength(encoded) + pageOverhead <= hookOutputBytes) {
      append(text, encoded);
      continue;
    }
    let offset = 0;
    while (offset < text.length) {
      let end = Math.min(offset + hookStepCodeUnits, text.length);
      const before = text.charCodeAt(end - 1);
      const after = text.charCodeAt(end);
      if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end--;
      const part = text.slice(offset, end);
      append(part, JSON.stringify({ userMessage: part }));
      offset = end;
    }
  }
  if (page.length) flush();
  return { steps, pages };
}

export function antigravityInput(prompt: readonly AntigravityPromptBlock[], sessionId?: string) {
  const oversized = requiresInputSteps(prompt);
  if (oversized && sessionId)
    throw new Error("An oversized Antigravity input requires a fresh session");
  const { steps, pages } = oversized ? inputPages(prompt) : { steps: [], pages: [] };
  const blocks = steps.length
    ? [
        {
          type: "text" as const,
          text: "One Batty request follows in consecutive parts. Read them as a single transcript in order, without inserting separators. The attached images correspond to its numbered image references.",
        },
        ...prompt.filter((part) => part.type === "image"),
      ]
    : prompt;
  let received = 0;
  return {
    blocks,
    steps,
    pages,
    accept(text: string) {
      if (text !== steps[received]) throw new Error("Antigravity changed an input step");
      return ++received === steps.length;
    },
    requireComplete() {
      if (received !== steps.length)
        throw new Error(`Antigravity received only ${received} of ${steps.length} input steps`);
    },
  };
}

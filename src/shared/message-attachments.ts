export interface AttachmentSelection {
  artifactRefs?: string[];
  browserId?: string;
}

const opener = "<batty-attachments>";
const closer = "</batty-attachments>";

export function attachmentSelectionText(selection: AttachmentSelection) {
  return `${opener}${JSON.stringify(selection)}${closer}`;
}

function parseSelection(metadata: string): AttachmentSelection {
  let value: AttachmentSelection;
  try {
    value = JSON.parse(metadata);
  } catch {
    throw new Error("Invalid message attachment JSON");
  }
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => key !== "artifactRefs" && key !== "browserId") ||
    (value.artifactRefs !== undefined &&
      (!Array.isArray(value.artifactRefs) ||
        value.artifactRefs.some((ref) => typeof ref !== "string"))) ||
    (value.browserId !== undefined && typeof value.browserId !== "string")
  )
    throw new Error("Invalid message attachment metadata");
  return value;
}

export function readAttachmentText(text: string, streaming = false) {
  const selections: AttachmentSelection[] = [];
  const errors: string[] = [];
  if (!text.includes(opener) && (!streaming || !text.includes("<")))
    return { text, selections, errors };

  const lines = /^ {0,3}(?:(`{3,}|~{3,})([^\n]*)|(<[^\n]*))/gm;
  let fence: string | undefined;
  let body = "";
  let offset = 0;
  for (const { 1: delimiter, 2: tail, 3: tag, index, 0: line } of text.matchAll(lines)) {
    if (delimiter) {
      if (fence && delimiter.startsWith(fence) && !tail!.trim()) fence = undefined;
      else if (!fence && !(delimiter.startsWith("`") && tail!.includes("`"))) fence = delimiter;
      continue;
    }
    if (fence || !tag) continue;
    const end = index + line.length;
    const last = end === text.length;
    const completeOpener = tag.startsWith(opener);
    if (!completeOpener && !(streaming && last && opener.startsWith(tag))) continue;
    body += text.slice(offset, index);
    offset = last ? end : end + 1;
    if ((!body || body.endsWith("\n\n")) && text[offset] === "\n") offset++;
    const metadata = tag.slice(opener.length);
    const close = metadata.indexOf(closer);
    if (close === -1) {
      if (!streaming || !last) errors.push("Incomplete message attachment metadata");
      continue;
    }
    const trailing = metadata.slice(close + closer.length).trim();
    if (trailing) {
      body += trailing + (last ? "" : "\n");
      errors.push("Message attachment metadata must be on its own line");
      continue;
    }
    try {
      selections.push(parseSelection(metadata.slice(0, close)));
    } catch (error) {
      errors.push((error as Error).message);
    }
  }
  const suffix = text.slice(offset);
  return {
    text: offset ? (suffix.trim() ? body + suffix : body.trimEnd()) : text,
    selections,
    errors,
  };
}

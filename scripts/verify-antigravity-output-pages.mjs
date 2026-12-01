import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { AGY, text } from "./verify-antigravity-fixture.mjs";

export async function verifyOutputPages(fixture) {
  function source(file) {
    const markers = {
      start: `START-${randomBytes(6).toString("hex")}`,
      middle: `CENTER-${randomBytes(6).toString("hex")} Ærø 🦾`,
      end: `END-${randomBytes(6).toString("hex")} Øresund 🌊`,
    };
    const filler = "Linje med danske tegn. Blåbær i æsken, bølger i Øresund.\n".repeat(222);
    const content = [markers.start, filler, markers.middle, filler, markers.end].join("\n");
    assert(Buffer.byteLength(content.slice(0, content.indexOf(markers.middle))) > 10_000);
    return { file, markers, content };
  }
  const sources = [source("long-read.txt"), source("long-codemode.txt")];
  await Promise.all(
    sources.map(({ file, content }) =>
      writeFile(path.join(fixture.root, "workspaces", fixture.workspaceId, file), content),
    ),
  );
  await fixture.select(AGY);
  const id = await fixture.submit(
    'Use Batty read with path "long-read.txt", offset=1 and explicit limit=600, exactly once. ' +
      "Then call Batty codemode once to collect long-codemode.txt as one entry, using code " +
      '`const data = await tools.read({path: "long-codemode.txt", offset: 1, limit: 600}); text(data.slice(0, 7000)); text(data.slice(7000, 14000)); text(data.slice(14000));`. ' +
      "For each result use Batty read_tool_output with the entry and offset from the continuation notice until you have all 3 records. " +
      "Do not rerun file reads, use native tools, or use any other tool. Reply with exactly the 6 START-, CENTER- and END- record lines, preserving their non-ASCII text.",
  );
  const { response, messages } = await fixture.waitTurn(id, "Neon paged long tool outputs");
  assert.equal(response.provider, "antigravity");
  assert.equal(response.model, AGY.split("/")[1]);
  const final = text(response);
  const results = messages.filter(({ role }) => role === "toolResult");
  const pager = results.filter(({ toolName }) => toolName === "read_tool_output");
  assert.equal(pager.length, 4, "Expected two continuation pages per original result");
  for (const [index, name] of ["read", "codemode"].entries()) {
    const original = results.filter(({ toolName }) => toolName === name);
    assert.equal(original.length, 1, `Expected a single durable ${name} result`);
    const { markers, content } = sources[index];
    const archived = text(original[0]);
    if (name === "read") assert.equal(archived, content);
    else
      assert.equal(
        archived,
        [content.slice(0, 7000), content.slice(7000, 14000), content.slice(14000)].join("\n"),
      );
    for (const mark of Object.values(markers))
      assert(final.includes(mark), `Missing ${name} record ${mark}`);
  }
}

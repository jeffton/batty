// Linux: unshare -Urn sh -c 'ip link set lo up && node --import tsx scripts/verify-antigravity-input.mjs'
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { runAntigravityTurn } from "../src/server/antigravity-acp.ts";
import { antigravityInput } from "../src/server/antigravity-input.ts";

assert.deepEqual(
  Object.keys(networkInterfaces()),
  ["lo"],
  "Run inside an isolated network namespace",
);
const root = await mkdtemp(join(tmpdir(), "batty-agy-input-"));
const executable = join(root, "agy-fixture");
const received = [];
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  received.push({ url: req.url, body });
  const response = {
    candidates: [
      { content: { role: "model", parts: [{ text: "OFFLINE_OK" }] }, finishReason: "STOP" },
    ],
    usageMetadata: { promptTokenCount: 2000, candidatesTokenCount: 4, totalTokenCount: 2004 },
  };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(`data: ${JSON.stringify(response)}\n\n`);
});

async function png(background) {
  const bytes = await sharp({ create: { width: 64, height: 64, channels: 3, background } })
    .png()
    .toBuffer();
  return { type: "image", mimeType: "image/png", data: bytes.toString("base64") };
}

async function verify(modelId, extra) {
  const first = Array.from({ length: 5 }, (_, i) => `start ${i} 🌊 æøå "\\\n`.padEnd(191_850, "x"));
  const overhead = Buffer.byteLength(
    JSON.stringify({ injectSteps: [...first, ""].map((userMessage) => ({ userMessage })) }),
  );
  const steps = [...first, "6".repeat(1_048_576 - overhead + extra), "7" + "🦾".repeat(47_000)];
  const images = await Promise.all([png("red"), png("blue")]);
  const prompt = steps.map((text) => ({ type: "text", text }));
  prompt.splice(2, 0, images[0]);
  prompt.push(images[1]);
  const input = antigravityInput(prompt);
  assert.deepEqual(input.steps, steps);
  assert.equal(input.pages.length, 2);
  if (!extra) assert.equal(Buffer.byteLength(input.pages[0]), 1_048_576);
  received.length = 0;
  const options = {
    modelId,
    effort: "high",
    workspaceRoot: root,
    executable,
    signal: AbortSignal.timeout(30_000),
  };
  const result = await runAntigravityTurn({ ...options, prompt });
  assert.equal(result.stopReason, "end_turn");
  verifyRequest(modelId, steps, images);
  received.length = 0;
  const resumed = await runAntigravityTurn({
    ...options,
    sessionId: result.sessionId,
    prompt: [{ type: "text", text: "Verify resume." }],
  });
  assert.equal(resumed.stopReason, "end_turn");
  verifyRequest(modelId, steps, images);
  console.log(
    `PASS ${modelId}: pages ${input.pages.map((page) => Buffer.byteLength(page))}, seven exact ordered steps, two images, resume`,
  );
}

function verifyRequest(modelId, steps, images) {
  const request = received.find(({ url }) => url.includes(`/${modelId}:`));
  assert.ok(
    request,
    `No ${modelId} request. Actual model paths: ${received.map(({ url }) => url.split("?")[0]).join(", ")}`,
  );
  const parts = request.body.contents.flatMap(({ parts }) => parts);
  const full = parts.map(({ text }) => text).join("");
  let offset = 0;
  for (const [i, step] of steps.entries()) {
    const found = full.indexOf(step, offset);
    assert.notEqual(found, -1, `Missing or changed input step ${i + 1} of ${steps.length}`);
    offset = found + step.length;
  }
  const imageData = parts.map(({ inlineData }) => inlineData?.data).filter(Boolean);
  assert.deepEqual(
    imageData,
    images.map((image) => image.data),
  );
}

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const config = join(root, "home", ".gemini", "antigravity-cli");
  await mkdir(config, { recursive: true });
  await writeFile(join(config, "settings.json"), JSON.stringify({ modelProvider: "gemini" }));
  await writeFile(
    executable,
    `#!/bin/sh
export HOME="$(dirname "$0")/home"
unset XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME XDG_CACHE_HOME HTTP_PROXY HTTPS_PROXY ALL_PROXY
export GOOGLE_GEMINI_BASE_URL="http://127.0.0.1:${server.address().port}"
export GEMINI_API_KEY=offline-fixture
exec agy "$@" --disable-telemetry
`,
    { mode: 0o700 },
  );
  await verify("gemini-4-neon", 0);
  await verify("gemini-4-hydrogen", 1);
} finally {
  server.close();
  await rm(root, { recursive: true, force: true });
}

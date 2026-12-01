// From the repo after pnpm build, as the Unix user logged in with official agy.
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import path from "node:path";
import sharp from "sharp";
import {
  AGY,
  createFixture,
  fixtureProcesses,
  processIdentity,
  text,
  waitFor,
} from "./verify-antigravity-fixture.mjs";

const fixture = await createFixture(process.cwd(), { keepBrowserAcrossRestart: true });
const token = `BROWSER-RECONNECT-${fixture.marker}`;
let documentRequests = 0;
const held = new Set();
const server = http.createServer((request, response) => {
  if (request.url === "/target") {
    documentRequests++;
    held.add(response);
    response.on("close", () => held.delete(response));
  } else if (request.url === "/baseline") {
    response.setHeader("Content-Type", "text/html");
    response.end("<h1>Before restart</h1>");
  } else {
    response.writeHead(404).end();
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;

const viaCodemode = (args, fn = "text") => `${fn}(await tools.browser(${JSON.stringify(args)}));`;

try {
  await fixture.start();
  await fixture.select(AGY);
  const parentTurn = await fixture.submit(
    [
      `Start exactly one Batty subagent via action=run, model=${AGY}, with the following assignment (do not run browser tools yourself):`,
      "First call Batty codemode with this JavaScript:",
      viaCodemode({ action: "open", url: `${origin}/baseline`, cloud: true }),
      "Once done, call Batty codemode with this JavaScript, exactly once; wait for its result:",
      viaCodemode({ action: "open", url: `${origin}/target`, newPage: true }),
      "After it succeeds, use Batty browser's screenshot action without a page ID so it uses your selected tab.",
      "Use Batty browser pages to confirm you have exactly two tabs. Do not retry opening any tabs.",
      `In your final response include ${token} and the screenshot's Saved to path.`,
      "End of assignment. Once started, reply briefly without waiting.",
    ].join("\n"),
  );
  const workerId = await waitFor(
    "isolated Neon worker",
    async () => (await fixture.call("session.subagents", { sessionId: "main" }))[0]?.sessionId,
  );
  await waitFor("worker dispatched open; main HTTP headers are still held", () => held.size > 0);
  await fixture.waitTurn(parentTurn, "parent completes after spawning the worker");
  assert.equal(documentRequests, 1);
  const pending = await fixture.session(workerId);
  assert(pending.isStreaming);
  assert(
    !(await fixture.history(workerId)).some(
      (message) =>
        message.role === "toolResult" && text(message).includes("Durable browser target"),
    ),
    "the browser call already had a receipt",
  );

  const processes = await fixtureProcesses(fixture.root);
  const keepers = new Set(
    processes
      .filter(({ args }) => path.basename(args[1] ?? "") === "antigravity-keeper.mjs")
      .map(({ pid }) => pid),
  );
  const acp = processes.filter(
    ({ parent, args }) =>
      keepers.has(parent) && path.basename(args[0]) === "agy" && args[1] === "acp",
  );
  assert.equal(acp.length, 1, "expected only the worker’s ACP process");
  await fixture.stop("SIGTERM", { expectCleanExit: true });
  const retained = [];
  for (const { pid, started } of acp) {
    if ((await processIdentity(pid))?.started === started) retained.push(pid);
  }
  assert(retained.length > 0, "the running ACP process was not retained across shutdown");
  assert(held.size > 0, "Chromium's in-flight document request did not survive shutdown");
  await fixture.start();
  for (const response of held) {
    response.setHeader("Content-Type", "text/html");
    response.end("<h1>Durable browser target</h1>");
  }

  const messages = await waitFor("same Neon worker completes open and screenshot", async () => {
    const history = await fixture.history(workerId);
    return (
      history.some(
        (message) =>
          message.role === "assistant" &&
          message.turnPhase === "final" &&
          message.provider === "antigravity" &&
          text(message).includes(token),
      ) && history
    );
  });
  assert.equal(documentRequests, 1, "the committed navigation was requested again");
  const toolResults = messages
    .filter((message) => message.role === "toolResult" && !message.isError)
    .map(text);
  const opened = toolResults.filter((s) => s.includes('heading "Durable browser target"'));
  assert.equal(opened.length, 1, "expected exactly one committed open result");
  const screenshot = toolResults.find(
    (s) => s.includes("Screenshot captured.") && s.includes(`${origin}/target`),
  );
  assert(screenshot, "screenshot must target the worker's selected recovered tab");
  const file = /Saved to: ([^\r\n]+)/.exec(screenshot)?.[1];
  assert(file);
  assert.equal((await sharp(await fixture.readScreenshot(file)).metadata()).format, "png");
  const pages = toolResults.find(
    (s) =>
      s.includes(`${origin}/baseline`) && s.includes(`${origin}/target`) && s.includes("(active)"),
  );
  assert(pages, "expected the workspace tab list after restart");
  assert.equal((pages.match(new RegExp(`${origin}/target`, "g")) ?? []).length, 1);
  console.log(
    `PASS: isolated AGY worker ${workerId} recovered after graceful restart before browser.open receipt; retained ACP PID(s) ${retained.join(", ")}; one navigation, correct selected tab, PNG verified.`,
  );
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await fixture.finish();
}

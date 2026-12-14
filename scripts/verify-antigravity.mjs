// From the repo after pnpm build, as the Unix user logged in with official agy:
//   node scripts/verify-antigravity.mjs
// --pi-only checks the packaged harness without vendor requests; --browser-only runs the isolated cloud screenshot probe.
// --durable-only runs just the Linux live restart and Stop checks.
// --output-pages runs just the live Neon large tool output probe.
// --large-input checks oversized replay and resume against real Neon.
// --restart-probe=stream|tool|stop|loss runs one of those checks. long-tool and long-codemode also cross AGY’s default MCP timeout.
// BATTY_AGY_KEEP_FIXTURE=1 retains owner-only logs/state for diagnosis.
import assert from "node:assert/strict";
import {
  createFixture,
  waitFor,
  text,
  AGY,
  ORCHESTRATOR,
  PI,
} from "./verify-antigravity-fixture.mjs";
import { verifyRestart } from "./verify-antigravity-restart.mjs";
import { verifyOutputPages } from "./verify-antigravity-output-pages.mjs";

const probe = process.argv.find((arg) => arg.startsWith("--restart-probe="))?.split("=")[1];
assert(
  probe === undefined ||
    ["stream", "tool", "long-tool", "long-codemode", "stop", "loss"].includes(probe),
);
const durableOnly = probe !== undefined || process.argv.includes("--durable-only");
const piOnly = process.argv.includes("--pi-only");
const browserOnly = process.argv.includes("--browser-only");
const fixture = await createFixture(process.cwd());
const failures = [];
const pass = (value) => console.log(`PASS: ${value}`);

async function stage(name, run, failFast = false) {
  const started = performance.now();
  const duration = () => `${((performance.now() - started) / 1000).toFixed(3)} s`;
  try {
    await run();
    pass(`${name} (${duration()})`);
  } catch (error) {
    failures.push(name);
    console.error(`FAIL: ${name} (${duration()}): ${error.message}`);
    const state = await fixture.session().catch(() => undefined);
    const messages = await fixture.history().catch(() => []);
    console.error(
      JSON.stringify({
        model: state?.model,
        running: state?.isStreaming,
        failed: Boolean(state?.runFailure),
        recent: messages.slice(-12).map((message) => ({
          role: message.role,
          phase: message.turnPhase,
          tools: message.blocks?.filter(({ type }) => type === "toolCall").map(({ name }) => name),
          toolName: message.toolName,
          toolError: message.isError,
          model: message.model,
          provider: message.provider,
        })),
      }),
    );
    if (state?.isStreaming) {
      await fixture.call("main.stop");
      await waitFor(
        "main idle after failed stage",
        async () => !(await fixture.session()).isStreaming,
      );
    }
    if (failFast) throw error;
  }
}

const restartStage = (name, run) => stage(name, run, true);

function hold(path) {
  return `curl -sS -X POST ${fixture.fixturesOrigin}${path}`;
}

async function waitForSubagentAction(action, confirmation) {
  await waitFor(`main visibly accepted subagent ${action}`, async () => {
    const state = await fixture.session();
    const messages = await fixture.history();
    return (
      state.activeTools.some(
        (tool) =>
          tool.toolName.endsWith("subagent") &&
          tool.args.action === action &&
          tool.status === "success",
      ) ||
      messages.some(
        (message) =>
          !message.isError &&
          message.toolName?.endsWith("subagent") &&
          confirmation.test(text(message)),
      )
    );
  });
}

async function turn(label, prompt, pattern) {
  const id = await fixture.submit(prompt);
  return fixture.waitTurn(id, label, pattern);
}

function assertTool(messages, name) {
  assert(
    messages.some(
      (message) =>
        message.toolName === name ||
        message.toolName?.endsWith(`__${name}`) ||
        message.blocks?.some(
          (block) =>
            block.type === "toolCall" && (block.name === name || block.name.endsWith(`__${name}`)),
        ),
    ),
    `Missing visible ${name} trace`,
  );
}

async function verify() {
  await fixture.start();
  assert.equal((await (await fixture.get("/api/bootstrap")).json()).authenticated, true);
  assert.equal((await (await fixture.get("/api/bootstrap", false)).json()).authenticated, false);
  if (process.argv.includes("--large-input")) {
    return stage(
      "real Neon receives the entire oversized turn without extra Batty inputs",
      async () => {
        await fixture.select(AGY);
        const first = `FIRST-${fixture.marker}`;
        const middle = `MIDDLE-${fixture.phrase}`;
        const last = `LAST-${fixture.piAnswer}`;
        const seed = `Do not use tools. Reply with this marker: ${first}`;
        await turn("AGY seed", seed, new RegExp(first));
        const padding = "A book on the train in Malmö. ".repeat(4800);
        const large = [
          "This is a synthetic transport test.",
          padding,
          middle,
          padding,
          "Use Batty memory_search once for the exact marker from the previous turn. Reply with all three markers in order, including this final one:",
          last,
        ].join("\n");
        const { response, messages } = await turn("oversized AGY user input", large);
        assertTool(messages, "memory_search");
        assert.match(text(response), new RegExp(`${first}.*${middle}.*${last}`, "s"));
        const followup = "Without using tools, quote the LAST marker from my preceding message.";
        await turn("resume after split input", followup, new RegExp(last));
        const history = await fixture.history();
        assert.deepEqual(history.filter((message) => message.role === "user").map(text), [
          seed,
          large,
          followup,
        ]);
        assert.equal(history.filter((message) => message.turnPhase === "final").length, 3);
      },
    );
  }
  if (process.argv.includes("--output-pages"))
    return stage("real Neon reads paged file and codemode results", () =>
      verifyOutputPages(fixture),
    );
  if (durableOnly) {
    await fixture.select(AGY);
    return verifyRestart(fixture, restartStage, probe);
  }
  await fixture.select(PI);
  const seed = await turn(
    "Pi seed",
    `Native Pi seed. Synthetic test keyword: marmot-${fixture.marker}. Its answer is ${fixture.phrase}. Acknowledge this seed briefly.`,
    /PI-SEED-OK/,
  );
  assert.equal(seed.response.provider, "qa-stub");
  assert.equal(text(seed.response), fixture.piAnswer);
  assert(fixture.piRequests > 0);
  assert.equal((await fixture.session()).workspaceId, fixture.workspaceId);
  pass(
    "packaged Batty, private owner, Pi model selection and actual Pi loop against loopback stub",
  );

  if (!piOnly) {
    await fixture.select(AGY);

    if (!browserOnly)
      await stage(
        "real AGY main RPC, model identity, streaming and memory_search/zoom",
        async () => {
          const cursor = fixture.events.length;
          const result = await turn(
            "real AGY memory probe",
            `Use Batty's memory_search to find the previous original message whose keyword is formed by joining "marmot" and "${fixture.marker}" with a hyphen, then use Batty's memory_zoom with that result's id and n=1. In your final answer include AGY-CONTINUITY-OK, the synthetic answer recovered from that original message, and the previous assistant's exact Pi acknowledgment from this conversation.`,
            /AGY-CONTINUITY-OK/,
          );
          assert.match(text(result.response), new RegExp(fixture.phrase));
          assert.match(text(result.response), new RegExp(fixture.piAnswer));
          assert.equal(result.response.provider, "antigravity");
          assert.equal(result.response.model, AGY.split("/")[1]);
          assert.equal((await fixture.session()).thinkingLevel, "high");
          assertTool(result.messages, "memory_search");
          assertTool(result.messages, "memory_zoom");
          assert(
            result.messages.some(
              (message) =>
                message.role === "toolResult" &&
                !message.isError &&
                message.toolName?.endsWith("memory_zoom") &&
                text(message).includes("Native Pi seed") &&
                text(message).includes(fixture.phrase),
            ),
            "memory_zoom did not retrieve the original Pi seed",
          );
          assert(
            fixture.events.slice(cursor).some((event) => {
              if (event.type === "assistant-delta") return Boolean(event.delta);
              const assistant =
                event.type === "assistant"
                  ? event.assistant
                  : event.type === "reset" && event.state.isStreaming
                    ? event.state.activeAssistant
                    : undefined;
              return assistant && Boolean(text(assistant));
            }),
            "owner stream did not deliver live assistant text",
          );
        },
      );

    if (!browserOnly) await verifyRestart(fixture, restartStage);

    let browserResult;
    await stage(
      "isolated cloud browser, screenshot capture and keyed private attachment",
      async () => {
        const result = (browserResult = await turn(
          "real AGY browser probe",
          [
            "Use Batty's browser tool, not Antigravity's native browser.",
            `Open ${fixture.fixturesOrigin}/screenshot-source with cloud=true and viewport width 500 height 350.`,
            "Then take a screenshot using Batty's browser tool. A five-digit number is visible only in the image pixels.",
            "Read that number from the screenshot itself; do not inspect page source, fetch the underlying image or run OCR.",
            "Use Batty import_files on the screenshotPath returned by browser. Publish the exact file: reference and the browserId in the same final answer via the Batty attachment selection marker.",
            "Always select both attachments as requested even if you cannot see the number. Include the number in your final answer if visible. Leave the cloud session open.",
          ].join(" "),
        ));
        assert.equal(result.response.provider, "antigravity");
        assert.equal(result.response.model, AGY.split("/")[1]);
        assertTool(result.messages, "browser");
        assertTool(result.messages, "import_files");
        const files = result.response.sentFiles ?? [];
        assert.equal(files.length, 1, "select exactly the newly captured screenshot");
        const [file] = files;
        assert.equal(file.mimeType, "image/png");
        const screenshotCall = result.messages
          .flatMap((message) => message.blocks ?? [])
          .find(
            (block) =>
              block.type === "toolCall" &&
              block.name === "browser" &&
              block.arguments.action === "screenshot",
          );
        const screenshotResult = result.messages.find(
          (message) =>
            message.role === "toolResult" &&
            message.toolCallId === screenshotCall?.id &&
            !message.isError,
        );
        assert(screenshotResult, "expected a successful screenshot from Batty's browser tool");
        const screenshotPath = /Saved to: ([^\r\n]+)/.exec(text(screenshotResult))?.[1];
        assert(screenshotPath, "browser screenshot result should report its saved path");
        assert.equal(file.name, screenshotPath.split("/").at(-1));
        assert(
          result.messages
            .flatMap((message) => message.blocks ?? [])
            .some(
              (block) =>
                block.type === "toolCall" &&
                block.name === "import_files" &&
                block.arguments.paths.includes(screenshotPath),
            ),
          "must import the screenshot captured during this turn",
        );
        const sites = result.response.sites ?? [];
        assert.equal(sites.length, 1, "select exactly the newly opened cloud browser");
        const [browser] = sites;
        assert.equal(browser?.kind, "browser");
        assert.equal(browser.public, false);
        const current = await fixture.call("browser.state", { browserId: browser.browserId });
        assert.equal(current.title, fixture.title);
        assert.equal(current.url, `${fixture.fixturesOrigin}/screenshot-source`);
        const download = await fixture.get(file.downloadUrl);
        assert.equal(download.status, 200);
        const bytes = Buffer.from(await download.arrayBuffer());
        assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
        assert.equal(bytes.length, file.size);
        assert(
          bytes.equals(await fixture.readScreenshot(screenshotPath)),
          "attachment must contain the captured screenshot bytes",
        );
        assert.equal((await fixture.get(file.downloadUrl, false)).status, 401);
      },
    );
    await stage("AGY sees the browser image pixels", () => {
      assert(browserResult, "browser turn did not produce a final reply");
      assert.match(
        text(browserResult.response),
        new RegExp(`\\b${fixture.imageValue}\\b`),
        "AGY did not return the random five-digit value visible only in the screenshot pixels",
      );
    });

    if (!browserOnly) {
      let workerId;
      await stage(
        "AGY delegates to AGY; report and await use Batty's worker lifecycle",
        async () => {
          const report = `QA-REPORT-${fixture.marker}`;
          const final = `QA-WORKER-DONE-${fixture.marker}`;
          const id = await fixture.submit(
            [
              `Use Batty subagent run once with model ${AGY} and effort high.`,
              `Its assignment: call Batty subagent report with prompt exactly ${report}, then use Batty bash once to run ${hold("/worker-await")}, then reply exactly ${final}.`,
              "Use Batty subagent await on that same session ID; don't use native agents or polling.",
              "Once the completed result arrives, reply with the exact worker final text followed by its numeric session ID.",
            ].join(" "),
          );
          await waitFor("worker appears in owner running list", async () => {
            const workers = await fixture.call("session.subagents", { sessionId: "main" });
            workerId = workers[0]?.sessionId;
            return workerId;
          });
          try {
            await waitFor("worker is held before completing", () => fixture.held("/worker-await"));
            await waitForSubagentAction("await", /Awaiting subagent/);
          } finally {
            fixture.release("/worker-await");
          }
          const result = await fixture.waitTurn(
            id,
            "worker awaited and delivered",
            new RegExp(final),
          );
          const workerMessages = await fixture.history(workerId);
          assertTool(result.messages, "subagent");
          assertTool(workerMessages, "subagent");
          assert.equal((await fixture.session(workerId)).thinkingLevel, "high");
          assert(
            workerMessages.some(
              (message) =>
                message.role === "assistant" &&
                message.provider === "antigravity" &&
                text(message).includes(final),
            ),
          );
          assert(
            workerMessages.some(
              (message) =>
                message.role === "toolResult" &&
                !message.isError &&
                message.toolName?.endsWith("subagent") &&
                text(message).includes("Reported to parent"),
            ),
          );
          assert(
            result.messages.some(
              (message) =>
                message.role === "custom" &&
                message.transferKind === "report" &&
                message.text.includes(report),
            ),
          );
          assert.match(text(result.response), new RegExp(`\\b${workerId}\\b`));
          assert.equal((await fixture.call("session.subagents", { sessionId: "main" })).length, 0);
        },
      );

      if (workerId) {
        await stage("resume and steer the same AGY worker session", async () => {
          const steered = `QA-STEERED-${fixture.marker}`;
          const resume = await fixture.submit(
            [
              `Use Batty subagent resume on session ${workerId} with prompt:`,
              `"Use Batty bash once to run ${hold("/worker-steer")}. Await the correction before choosing final text."`,
              "Reply RESUME-SUBMITTED without waiting for the worker.",
            ].join(" "),
          );
          const resumed = await fixture.waitTurn(resume, "resume admitted", /RESUME-SUBMITTED/);
          assert(
            resumed.messages.some(
              (message) =>
                message.role === "toolResult" &&
                !message.isError &&
                message.toolName?.endsWith("subagent") &&
                text(message).includes(`Session ID: ${workerId}`),
            ),
          );
          let id;
          try {
            await waitFor("resumed worker awaiting the synthetic gate", () =>
              fixture.held("/worker-steer"),
            );
            id = await fixture.submit(
              [
                `Use Batty subagent steer on session ${workerId} with prompt "Reply exactly ${steered} when done".`,
                "Then use Batty subagent await on that session. Include the worker's final answer in your own.",
              ].join(" "),
            );
            await waitForSubagentAction("steer", /Steered/);
          } finally {
            fixture.release("/worker-steer");
          }
          const result = await fixture.waitTurn(
            id,
            "resumed and steered worker",
            new RegExp(steered),
          );
          assertTool(result.messages, "subagent");
          const worker = await fixture.history(workerId);
          assert(
            worker.some(
              (message) =>
                message.role === "assistant" &&
                message.provider === "antigravity" &&
                text(message).includes(steered),
            ),
          );
        });
      } else failures.push("resume and steer (worker did not launch)");

      await stage(
        "one-shot cron uses real AGY and delivers to canonical main history",
        async () => {
          const token = `QA-CRON-${fixture.marker}`;
          const job = await fixture.call("cron.command", {
            action: "add",
            title: "Synthetic Antigravity cron",
            prompt: `Do not use tools. Reply exactly ${token}.`,
            workspaceId: fixture.workspaceId,
            delivery: "direct",
            model: AGY,
            thinkingLevel: "high",
            schedule: { kind: "at", at: new Date(Date.now() + 4000).toISOString() },
          });
          const run = await waitFor("real AGY cron direct-delivery", async () => {
            const logs = await fixture.call("workspace.cron.logs", {
              workspaceId: fixture.workspaceId,
            });
            const candidate = logs.find((entry) => entry.jobId === job.id && entry.completedAtMs);
            if (!candidate) return;
            assert.equal(candidate.status, "success");
            return candidate;
          });
          await waitFor("canonical cron message", async () =>
            (await fixture.history()).find(
              (message) =>
                message.role === "assistant" &&
                message.directDelivery?.runId === run.runId &&
                text(message).includes(token),
            ),
          );
          const messages = await fixture.history(run.sessionId);
          assert(
            messages.some(
              (message) => message.provider === "antigravity" && text(message).includes(token),
            ),
          );
        },
      );

      await stage("real AGY Orchestrator without effort", async () => {
        await fixture.select(ORCHESTRATOR);
        const token = `QA-ORCHESTRATOR-${fixture.marker}`;
        const result = await turn(
          "Orchestrator",
          `Do not use tools. Reply exactly ${token}.`,
          new RegExp(token),
        );
        assert.equal(result.response.model, ORCHESTRATOR.split("/")[1]);
        assert.equal((await fixture.session()).thinkingLevel, "off");
      });

      await stage("AGY to Pi preserves canonical history", async () => {
        await fixture.select(PI);
        const result = await turn(
          "native Pi history",
          "Native Pi continuity. Reply based on the preserved history.",
          /PI-HISTORY-(OK|MISSING)/,
        );
        assert.equal(result.response.provider, "qa-stub");
        assert.equal(text(result.response), "PI-HISTORY-OK");
      });
    }
  }
}

try {
  await verify();
} finally {
  await fixture.finish();
}
if (failures.length) {
  console.error(`Failed or blocked phases: ${failures.join("; ")}`);
  process.exitCode = 1;
}

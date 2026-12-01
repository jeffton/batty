import assert from "node:assert/strict";
import path from "node:path";
import { readFile, readdir } from "node:fs/promises";
import { fixtureProcesses, processIdentity, text, waitFor } from "./verify-antigravity-fixture.mjs";

export async function verifyRestart(fixture, stage, scope) {
  const probe = (key, name, run) => (!scope || scope === key ? stage(name, run) : undefined);
  const agy = async () => {
    const processes = await fixtureProcesses(fixture.root);
    const keepers = new Set(
      processes
        .filter(({ args }) => path.basename(args[1] ?? "") === "antigravity-keeper.mjs")
        .map(({ pid }) => pid),
    );
    const cli = processes.filter(
      ({ args, parent }) =>
        keepers.has(parent) && path.basename(args[0]) === "agy" && args[1] === "acp",
    );
    assert(cli.length <= 1, "more than one isolated ACP process");
    return cli[0];
  };
  const sameCli = async (before) => {
    const actual = await agy();
    assert.equal(actual?.pid, before.pid, "ACP PID changed or disappeared");
    assert.equal(actual.started, before.started, "ACP process was replaced");
  };
  const agyExited = async (before) =>
    (await processIdentity(before.pid))?.started !== before.started;
  const finalFor = async (id, label, pattern) => {
    const result = await fixture.waitTurn(id, label, pattern);
    assert.equal(result.response.provider, "antigravity");
    const messages = await fixture.history();
    assert.equal(messages.filter(({ clientMessageId }) => clientMessageId === id).length, 1);
    assert.equal(
      result.messages.filter(({ role, turnPhase }) => role === "assistant" && turnPhase === "final")
        .length,
      1,
    );
    return result;
  };
  const restart = async (inspectOffline) => {
    await fixture.stop("SIGTERM", { expectCleanExit: true });
    const cursor = fixture.events.length;
    try {
      await inspectOffline?.();
    } finally {
      await fixture.start();
    }
    return cursor;
  };
  const terminal = async (id, forbidden, gate, intentionalStop = false) => {
    const state = await waitFor("turn is terminal", async () => {
      assert.equal(fixture.count(gate), 1, "side effect was repeated");
      const current = await fixture.session();
      return !current.isStreaming && current;
    });
    const messages = await fixture.history();
    assert.equal(messages.filter(({ clientMessageId }) => clientMessageId === id).length, 1);
    const turn = messages.slice(
      messages.findIndex(({ clientMessageId }) => clientMessageId === id) + 1,
    );
    assert(
      !turn.some(
        (message) =>
          message.role === "assistant" &&
          message.turnPhase === "final" &&
          text(message).includes(forbidden),
      ),
    );
    if (!intentionalStop) {
      const message = [state.runFailure, ...turn.map(({ errorMessage }) => errorMessage)].join(" ");
      assert.match(message, /helper was lost.*not repeated.*outcomes may be unknown/i);
    }
  };
  const beginTool = async (gate, token) => {
    const id = await fixture.submit(
      [
        scope === "long-codemode"
          ? `Use Batty's codemode tool ONCE. In that single codemode call await tools.bash({command: "curl --silent --show-error --request POST ${fixture.fixturesOrigin}${gate}", timeout: 260}) and return its actual output with text(). Set // @options: {"timeout_ms": 270000} as the first line. Do not call bash directly.`
          : `Use Batty's bash tool once to run exactly: curl --silent --show-error --request POST ${fixture.fixturesOrigin}${gate}`,
        `Wait for the response, then reply exactly ${token}. Do not retry if interrupted.`,
      ].join(" "),
    );
    await waitFor(`tool effect ${gate} received and blocked`, () => fixture.held(gate));
    assert.equal(fixture.count(gate), 1);
    const process = await waitFor("isolated ACP process", agy);
    assert((await fixture.session()).isStreaming);
    return { id, process };
  };

  await probe(
    "stream",
    "normal SIGTERM preserves the same ACP process and live assistant text",
    async () => {
      const tag = `QA-${fixture.marker}`;
      const cursor = fixture.events.length;
      const first = `${tag}-001`;
      const last = `${tag}-200`;
      const id = await fixture.submit(
        [
          "Do not use tools. Stream the following QA sequence verbatim, one entry per line and no code fences or commentary:",
          ...Array.from(
            { length: 200 },
            (_, index) => `${tag}-${String(index + 1).padStart(3, "0")}`,
          ),
        ].join("\n"),
      );
      const deltas = (start) =>
        fixture.events
          .slice(start)
          .flatMap((event) =>
            event.type === "assistant-delta" && event.blockType === "text" ? [event.delta] : [],
          )
          .join("");
      const streamed = (start) => {
        let visible = "";
        for (const event of fixture.events.slice(start)) {
          if (event.type === "assistant-delta" && event.blockType === "text")
            visible += event.delta;
          if (event.type === "assistant" && event.assistant) visible = text(event.assistant);
          if (event.type === "reset" && event.state.activeAssistant)
            visible = text(event.state.activeAssistant);
        }
        return visible;
      };
      await waitFor(
        "visible first lines while the model is streaming",
        async () => {
          if (streamed(cursor).includes(first)) return true;
          const state = await fixture.session();
          return state.activeAssistant && text(state.activeAssistant).includes(first);
        },
        40_000,
      );
      const process = await waitFor("isolated ACP process", agy);
      assert(!streamed(cursor).includes(last), "model already finished streaming before restart");
      const restarted = await restart(() => sameCli(process));
      const running = await agy();
      if (running) await sameCli(process);
      const result = await finalFor(
        id,
        "streaming turn after normal restart",
        new RegExp(last, "i"),
      );
      const lines = [...text(result.response).matchAll(new RegExp(`${tag}-(\\d{3})`, "g"))].map(
        (match) => Number(match[1]),
      );
      assert.deepEqual(
        lines,
        Array.from({ length: 200 }, (_, index) => index + 1),
      );
      const postReconnect = streamed(restarted);
      if (running) assert(postReconnect, "no active text was visible after restart");
      const streamOutcome = deltas(restarted)
        ? "live text deltas after reconnect"
        : postReconnect
          ? "restored active text after reconnect"
          : "completed offline; restored from spool";
      console.log(
        `  Same ACP PID ${process.pid} across shutdown; ${streamOutcome}; 200 ordered entries in history`,
      );
    },
  );

  await probe(
    scope?.startsWith("long-") ? scope : "tool",
    "normal SIGTERM during an in-flight tool keeps its ACP process and executes once",
    async () => {
      const gate = "/restart-effect";
      const done = `RESTART-DONE-${fixture.marker}`;
      try {
        const { id, process } = await beginTool(gate, done);
        await restart(() => sameCli(process));
        if (scope?.startsWith("long-")) {
          const spool = path.join(fixture.root, ".batty/antigravity-turns");
          const [job] = await readdir(spool);
          const directory = path.join(spool, job);
          const receipt = await waitFor(
            "AGY MCP reply deadline",
            async () => {
              try {
                return JSON.parse(await readFile(path.join(directory, "receipt.json"), "utf8"));
              } catch (error) {
                if (error.code !== "ENOENT") throw error;
              }
            },
            210_000,
          );
          assert.equal(receipt.status, "mcp-deadline");
          const events = (await readFile(path.join(directory, "events.jsonl"), "utf8"))
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line));
          assert(
            events.some(
              (event) =>
                event.type === "tool" &&
                event.name === (scope === "long-codemode" ? "codemode" : "bash") &&
                receipt.toolIds.includes(event.id),
            ),
          );
          assert(!(await readdir(directory)).includes("cancel-tools"));
          await restart();
        } else await sameCli(process);
        assert(fixture.held(gate), "the original tool connection must still be held");
        assert((await fixture.session()).isStreaming);
        fixture.release(gate);
        const result = await finalFor(id, "resumed effect result", new RegExp(done));
        assert.equal(fixture.count(gate), 1);
        const receipts = result.messages.filter(
          ({ role, toolName, isError }) =>
            role === "toolResult" &&
            toolName === (scope === "long-codemode" ? "codemode" : "bash") &&
            !isError,
        );
        assert.equal(receipts.length, 1);
        assert.match(text(receipts[0]), /synthetic gate released/);
        console.log(
          `  Original ACP PID ${process.pid} survived the first restart; POST executed once with one successful tool receipt${scope?.startsWith("long-") ? " after the AGY deadline and a second restart" : ""}`,
        );
      } finally {
        fixture.release(gate);
      }
    },
  );

  await probe("stop", "owner Stop interrupts the detached AGY turn", async () => {
    const gate = "/stop-effect";
    const done = `STOP-MUST-NOT-COMPLETE-${fixture.marker}`;
    try {
      const { id, process } = await beginTool(gate, done);
      await fixture.call("main.stop");
      await waitFor("stopped ACP process exited", () => agyExited(process));
      await terminal(id, done, gate, true);
      assert.equal(fixture.count(gate), 1);
    } finally {
      fixture.release(gate);
    }
  });

  await probe(
    "loss",
    "keeper loss with an unknown tool outcome reports failure and does not replay",
    async () => {
      const gate = "/unknown-effect";
      const done = `UNKNOWN-MUST-NOT-COMPLETE-${fixture.marker}`;
      try {
        const { id, process: cli } = await beginTool(gate, done);
        const keeper = (await fixtureProcesses(fixture.root)).find(({ pid }) => pid === cli.parent);
        assert(
          keeper?.args.some((arg) => arg.includes("antigravity") && arg.includes("keeper")),
          "ACP has no verified isolated keeper parent",
        );
        assert.equal((await processIdentity(keeper.pid))?.started, keeper.started);
        process.kill(keeper.pid, "SIGKILL");
        await waitFor("isolated keeper exited", async () => !(await processIdentity(keeper.pid)));
        await terminal(id, done, gate);
        await waitFor(
          "orphaned ACP process exited after keeper death",
          () => agyExited(cli),
          15_000,
        );
        fixture.release(gate);
        await restart();
        const followup = await fixture.submit(
          [
            "Do not use tools or repeat any previous tool calls. Reply with AGY-READY-AFTER-FAILURE.",
            scope
              ? ""
              : "Include the exact token ending in -200 from the QA sequence earlier in this conversation.",
          ].join(" "),
        );
        const { response } = await finalFor(
          followup,
          "AGY works after keeper loss",
          /AGY-READY-AFTER-FAILURE/,
        );
        if (!scope) assert.match(text(response), new RegExp(`QA-${fixture.marker}-200`));
        assert.equal(fixture.count(gate), 1);
      } finally {
        fixture.release(gate);
      }
    },
  );
}

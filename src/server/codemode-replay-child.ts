import { writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { BACKGROUND_CONTEXT as context, withAbortSignal } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, type SubmissionId } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import type { AppConfig } from "./config";
import { openDiffContentSqliteDatabase } from "./diff-content-sqlite";
import { createTools } from "./tools";

const [, , directory, phase] = process.argv as [
  string,
  string,
  string,
  "start" | "commit" | "resume",
];
const config = {
  battyDir: directory,
  browserMaxTabs: 4,
  workspacesRoots: [directory],
} as AppConfig;
const tools = await createTools(config);
const registry = createRegistry();
tools.install(registry);
const faux = fauxProvider({ tokensPerSecond: 100_000 });
const models = createModels();
models.setProvider(faux.provider);
const database = await openDiffContentSqliteDatabase(path.join(directory, "runtime.sqlite"));
const storage = await SqliteStorage.open(database);
database.enableDiffContentWrites();
const harness = await Harness.open(
  storage,
  {
    registry,
    models,
    settings: { extensions: registry.snapshot().installed() },
    env: () => new NodeExecutionEnv({ cwd: directory }),
  },
  context,
);
tools.bindHarness(harness);
const main = await harness.root(context, {
  agent: { cwd: directory, model: { provider: "faux", modelId: "faux-1" } },
});

async function submit(code: string) {
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("done")]),
  ]);
  return main.submit({ type: "input", content: "Run the fixture" }, context);
}

const controller = new AbortController();
const deadline = setTimeout(
  () => controller.abort(new Error(`Fixture ${phase} timed out`)),
  15_000,
);
const waitContext = withAbortSignal(controller.signal, context);

try {
  if (phase === "start") {
    await (await submit('store("count", 40);')).wait(waitContext);
    const submission = await submit(String.raw`
const start = { at: Date.now(), random: Math.random() };
const order = [];
const slow = tools.bash({
  command: "echo ran >> effects; while [ ! -f release ]; do sleep .02; done; touch shell-finished; echo slow",
  timeout: 30,
}).then(({ output }) => { order.push(output.trim()); });
const imageNote = await tools.read({ path: "input.png" }).then((note) => {
  order.push("image");
  return note;
});
const before = { start, afterRead: { at: Date.now(), random: Math.random() }, order: [...order], count: load("count") };
await tools.write({ path: "checkpoint.json", content: JSON.stringify(before) });
await tools.bash({ command: "touch ready" });
await slow;
store("count", before.count + 1);
return { before, order, count: load("count"), imageNote };
`);
    writeFileSync(path.join(directory, "submission"), String(submission.id));
    await submission.wait(waitContext);
    throw new Error("The running submission completed before SIGKILL");
  }

  faux.setResponses([fauxAssistantMessage([fauxText("recovered")])]);
  const id = Number(await fs.readFile(path.join(directory, "submission"), "utf8")) as SubmissionId;
  const submission = (await harness.submission(id, context))!;
  if (phase === "commit") {
    harness.observeCommits({
      advance({ changes }) {
        const updated = changes.flatMap((change) =>
          change.type === "document" && change.kind === "change" ? [change.record.kind] : [],
        );
        if (!updated.includes("pi.codemode.run") || !updated.includes("batty.codemode-store"))
          return;
        // Hold the process after the SQLite commit but before the task can publish its result.
        writeFileSync(path.join(directory, "outcome-committed"), "");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      },
      end() {},
    });
  }
  harness.resume();
  const recovered = await submission.wait(waitContext);
  if (phase === "commit") throw new Error("Result published without a store-and-outcome commit");
  const checkStore = await (await submit('return load("count");')).wait(waitContext);
  const view = await main.watch(context);
  const results = view.value.entries
    .flatMap((entry) => (entry.kind === "pi.tool-result" ? (entry.model ?? []) : []))
    .filter((message) => message.role === "toolResult" && message.toolName === "codemode");
  process.stdout.write(
    JSON.stringify({
      recovered: recovered.status,
      checkStore: checkStore.status,
      result: results.at(-2),
      store: results.at(-1),
    }),
  );
  view.stop();
} finally {
  clearTimeout(deadline);
  await harness.close(context);
  await tools.close();
}

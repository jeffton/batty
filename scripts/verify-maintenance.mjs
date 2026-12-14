// Run after pnpm build. No production paths, credentials, model calls or database.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setInterval } from "node:timers/promises";
import { chromium } from "playwright-core";
import { tsImport } from "tsx/esm/api";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";

const { createMaintenanceApp } = await tsImport(
  "../src/server/maintenance-app.ts",
  import.meta.url,
);
const { createMaintenanceChat } = await tsImport(
  "../src/server/maintenance-chat.ts",
  import.meta.url,
);
const { PasskeyAuthService } = await tsImport("../src/server/passkeys.ts", import.meta.url);
const { maintenanceDir, maintenanceFile, writeMaintenance } = await tsImport(
  "../src/server/maintenance-state.ts",
  import.meta.url,
);
const { createAuthToken } = await tsImport("../src/server/auth.ts", import.meta.url);

const root = await fs.mkdtemp(path.join(os.tmpdir(), "batty-maintenance-fixture-"));
const secret = "fixture auth secret";
const state = {
  id: "fixture",
  phase: "offline",
  task: "Database migration",
  context: "Original database is unchanged; validate the copy before swapping.",
  message: "Copying the test database",
  progress: 37,
  startedAt: Date.now(),
  updatedAt: Date.now(),
  model: { provider: "faux", modelId: "main-fixture", thinkingLevel: "high" },
};
const firstQuestion = "Inspect the repair and write a marker.";
const firstAnswer = "**Done.** The copy is 37% complete.";
let spill;
let app;
let browser;

function bash(command) {
  return fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" });
}

function result(messages) {
  return messages.findLast((message) => message.role === "toolResult");
}

try {
  const faux = fauxProvider({ models: [{ id: "main-fixture" }], tokensPerSecond: 10000 });
  const responses = [
    ({ messages: [{ content: systemPrompt, toolsAdded }] }) => {
      assert.deepEqual(
        toolsAdded.map(({ name }) => name),
        ["bash"],
      );
      assert.ok(systemPrompt.includes(state.context));
      assert.ok(systemPrompt.includes(state.task));
      assert.ok(systemPrompt.includes('"progress":37'));
      return bash("printf 'repair-marker\\n' > fixture-marker && pwd -P");
    },
    ({ messages }) => {
      const output = result(messages);
      assert.equal(output.isError, false);
      assert.equal(output.content[0].text.trim(), root);
      return bash("printf 'fixture-stdout\\n'; printf 'fixture-stderr\\n' >&2; exit 23");
    },
    ({ messages }) => {
      const output = result(messages);
      assert.equal(output.isError, true);
      assert.match(output.content[0].text, /fixture-stdout/);
      assert.match(output.content[0].text, /fixture-stderr/);
      assert.match(output.content[0].text, /Command exited with code 23/);
      return bash("seq 1 2105");
    },
    ({ messages }) => {
      const output = result(messages).content[0].text;
      assert.match(output, /Showing lines 106-2105 of 2105/);
      spill = output.match(/Full output: (.+)\]/)[1];
      return fauxAssistantMessage([fauxText(firstAnswer)]);
    },
    ({ messages: [system, user, assistant] }) => {
      const systemPrompt = system.content;
      assert.equal(user.content, firstQuestion);
      assert.equal(assistant.content[0].text, firstAnswer);
      assert.ok(systemPrompt.includes('"phase":"starting"'));
      return bash("cat fixture-marker");
    },
    ({ messages }) => {
      assert.equal(result(messages).content[0].text.trim(), "repair-marker");
      return fauxAssistantMessage([fauxText("The repair marker is still there.")]);
    },
  ];
  faux.setResponses(
    responses.map((step) => (context) => {
      try {
        return step(context);
      } catch (error) {
        console.error(error);
        throw error;
      }
    }),
  );
  const models = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  models.registerNativeProvider(faux.provider);
  await fs.mkdir(path.join(root, ".batty"));
  await fs.writeFile(
    path.join(root, ".batty/options.json"),
    JSON.stringify({
      authSecret: secret,
      workspacesRoots: [root],
      webPushSubject: "mailto:fixture@example.invalid",
    }),
  );
  await fs.mkdir(maintenanceDir(root));
  await writeMaintenance(root, state);
  const guarded = await promisify(execFile)(process.execPath, ["dist/server/main.mjs", root], {
    timeout: 10_000,
    env: { PATH: process.env.PATH, HOME: root, BATTY_SELF_PATH: process.cwd() },
  });
  assert.match(guarded.stdout, /Run batty2 maintenance allow-start/);

  // No main process or runtime database exists. This app loads the production browser bundle.
  const mainUrl = "http://127.0.0.1:1";
  app = await createMaintenanceApp(
    root,
    path.resolve("dist/client"),
    mainUrl,
    createMaintenanceChat(root, mainUrl, { models, cwd: root }),
  );
  const listener = await app.listen({ host: "127.0.0.1", port: 0 });
  const origin = listener.replace("127.0.0.1", "localhost");
  const currentCookie = `batty2-auth=${createAuthToken(secret)}`;
  function requestChat(headers, id = state.id) {
    return fetch(origin + "/api/maintenance/chat", {
      method: "POST",
      headers: { origin, "content-type": "application/json", ...headers },
      body: JSON.stringify({ id, messages: [{ role: "user", text: firstQuestion }] }),
    });
  }
  assert.equal(
    (await requestChat({ origin: "https://another.test", cookie: currentCookie })).status,
    403,
  );
  assert.equal((await requestChat({})).status, 401);
  assert.equal((await requestChat({ cookie: "batty2-auth=invalid" })).status, 401);
  assert.equal((await requestChat({ cookie: currentCookie }, "expired-session")).status, 409);
  assert.equal(faux.state.callCount, 0);
  const guest = await fetch(origin + "/api/maintenance/status");
  assert.deepEqual(await guest.json(), { active: true, authenticated: false });
  const blocked = await fetch(origin + "/api/bootstrap");
  assert.equal(blocked.status, 503);
  assert.equal(blocked.headers.get("x-batty-maintenance"), "1");

  browser = await chromium.launch({ headless: true });
  const desktop = await browser.newContext({ viewport: { width: 1100, height: 700 } });
  await desktop.addCookies([
    { name: "batty2-auth", value: currentCookie.split("=")[1], url: origin },
  ]);
  const page = await desktop.newPage();
  const failures = [];
  page.on("pageerror", (error) => failures.push(error.message));
  assert.equal((await page.goto(origin)).status(), 503);
  await page.getByText(state.message).waitFor();
  await page.getByText(state.task).waitFor();
  assert.equal(await page.getByRole("progressbar").getAttribute("value"), "37");
  await page.keyboard.press("Tab");
  const question = page.getByRole("textbox", { name: "Question" });
  assert.equal(await question.evaluate((input) => input.matches(":focus-visible")), true);
  async function askFixture(prompt) {
    await question.fill(prompt);
    const response = page.waitForResponse((response) =>
      response.url().endsWith("/api/maintenance/chat"),
    );
    await question.press("Enter");
    const answered = await response;
    assert.equal(answered.status(), 200, await answered.text());
  }
  await askFixture(firstQuestion);
  await page.locator(".markdown-body strong").filter({ hasText: "Done." }).waitFor();
  assert.equal(await fs.readFile(path.join(root, "fixture-marker"), "utf8"), "repair-marker\n");
  assert.match(await fs.readFile(spill, "utf8"), /^1\n2\n[\s\S]+2105\n$/);
  assert.equal(await page.getByText("fixture-stderr").count(), 0);

  await writeMaintenance(root, { ...state, phase: "starting", message: "Restarting the fixture" });
  await page.getByText("Restarting the fixture").waitFor();
  await askFixture("Is the marker still there?");
  await page.getByText("The repair marker is still there.").waitFor();
  assert.equal(faux.getPendingResponseCount(), 0);
  assert.deepEqual(failures, []);

  if (process.platform === "linux") {
    await fs.writeFile(
      path.join(root, "fixture-child.cjs"),
      `const { renameSync, writeFileSync } = require("node:fs");
setTimeout(() => {}, 60_000);
writeFileSync("fixture-child.tmp", String(process.pid));
renameSync("fixture-child.tmp", "fixture-child.pid");
`,
    );
    faux.appendResponses([bash("node fixture-child.cjs & wait")]);
    const childPid = (async () => {
      for await (const event of fs.watch(root, { signal: AbortSignal.timeout(10000) })) {
        if (event.filename === "fixture-child.pid")
          return Number(await fs.readFile(path.join(root, event.filename), "utf8"));
      }
    })();
    await question.fill("Start a long-running fixture command.");
    await question.press("Enter");
    const child = `/proc/${await childPid}`;
    const stat = `${child}/stat`;
    assert.equal(
      (await fs.readFile(`${child}/cmdline`, "utf8")).split("\0")[1],
      "fixture-child.cjs",
    );
    await page.getByRole("button", { name: "Stop" }).click();
    await page.getByRole("alert").getByText("Stopped. Commands may already have run.").waitFor();
    assert.equal(await question.inputValue(), "");
    for await (const _ of setInterval(10, undefined, { signal: AbortSignal.timeout(10000) })) {
      const status = await fs.readFile(stat, "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!status || /\) Z /.test(status)) break;
    }
  }

  await writeMaintenance(root, {
    ...state,
    model: { provider: "antigravity", modelId: "gemini-4-neon-high", thinkingLevel: "high" },
  });
  await page.reload();
  await page.getByText(/Antigravity runner is offline/).waitFor();
  assert.equal(await question.count(), 0);
  assert.equal(await page.getByRole("progressbar").getAttribute("value"), "37");
  await writeMaintenance(root, state);

  // A fresh mobile tab cannot see private status until a real WebAuthn sign-in.
  const mobile = await browser.newContext({
    viewport: { width: 390, height: 700 },
    isMobile: true,
    hasTouch: true,
    colorScheme: "dark",
  });
  const phone = await mobile.newPage();
  await phone.goto(origin + "/maintenance/");
  await phone.getByRole("button", { name: "Sign in with a passkey" }).waitFor();
  assert.equal(await phone.getByText(state.message).count(), 0);
  assert.equal(await phone.getByText(state.task).count(), 0);
  const cdp = await mobile.newCDPSession(phone);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  const passkeys = new PasskeyAuthService(root, secret);
  const setup = await passkeys.initialize();
  const enrollment = await passkeys.beginRegistration(setup.code, origin, "localhost");
  const credential = await phone.evaluate(async (options) => {
    const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(options);
    return (await navigator.credentials.create({ publicKey })).toJSON();
  }, enrollment.optionsJSON);
  await passkeys.finishRegistration(enrollment.requestId, credential, origin, "localhost");
  await phone.getByRole("button", { name: "Sign in with a passkey" }).tap();
  await phone.getByText(state.message).waitFor();
  const wrappedOutput = "fixture-output".repeat(24);
  faux.appendResponses([
    fauxAssistantMessage(
      "**Verified.**\n\n```text\n" +
        wrappedOutput +
        "\n```\n\n" +
        "[Runbook](https://fixture.invalid/recovery) " +
        '<a href="javascript:alert(1)">Unsafe link</a>',
    ),
  ]);
  const mobileQuestion = phone.getByRole("textbox", { name: "Question" });
  await mobileQuestion.fill("Show the output.");
  await mobileQuestion.press("Enter");
  await phone.locator(".markdown-body strong").filter({ hasText: "Verified." }).waitFor();
  assert.equal(
    (await phone.locator(".markdown-body pre code").textContent()).trim(),
    wrappedOutput,
  );
  assert.equal(
    await phone.getByRole("link", { name: "Runbook" }).getAttribute("href"),
    "https://fixture.invalid/recovery",
  );
  assert.equal(await phone.getByText("Unsafe link").getAttribute("href"), null);
  assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth), 390);
  await phone.locator(".illustration").evaluate((image) => image.decode());
  assert.equal(
    await phone.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.length)),
    0,
  );

  await writeMaintenance(root, { ...state, message: "Verifying fixture", progress: null });
  await phone.getByText("Verifying fixture").waitFor();
  assert.equal(await phone.getByRole("progressbar").getAttribute("value"), null);
  await page.reload();
  await page.getByText("Verifying fixture").waitFor();
  assert.equal(await page.locator(".markdown-body").count(), 0);

  const betweenCommands = Promise.withResolvers();
  const nextCommand = Promise.withResolvers();
  faux.appendResponses([
    bash("printf 'first' > fixture-before-change"),
    async () => {
      betweenCommands.resolve();
      await nextCommand.promise;
      return bash("printf 'second' > fixture-after-change");
    },
    () => fauxAssistantMessage("Both commands ran."),
  ]);
  const priorTurn = requestChat({ cookie: currentCookie });
  await Promise.race([
    betweenCommands.promise,
    priorTurn.then((response) => assert.fail(`Turn finished early: ${response.status}`)),
  ]);
  try {
    assert.equal(await fs.readFile(path.join(root, "fixture-before-change"), "utf8"), "first");
    await writeMaintenance(root, { ...state, id: "replacement" });
  } finally {
    nextCommand.resolve();
  }
  assert.equal((await priorTurn).status, 409);
  await assert.rejects(fs.access(path.join(root, "fixture-after-change")), { code: "ENOENT" });
  assert.equal(faux.getPendingResponseCount(), 1);

  await phone.route(origin + "/", (route) => route.fulfill({ body: "Normal Batty" }));
  await fs.unlink(maintenanceFile(root));
  await phone.getByText("Normal Batty").waitFor();
  await fs.access(path.join(root, ".batty/runtime.sqlite")).then(
    () => {
      throw new Error("Maintenance created the main database");
    },
    (error) => assert.equal(error.code, "ENOENT"),
  );
  console.log("Maintenance Bash, multi-turn chat, passkey, mobile and return to Batty verified");
} finally {
  await browser?.close();
  await app?.close();
  if (spill) await fs.unlink(spill);
  await fs.rm(root, { recursive: true, force: true });
}

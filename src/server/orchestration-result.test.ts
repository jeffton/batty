import { expect, test } from "vite-plus/test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { InboxDoc, type TaskId } from "@earendil-works/pi-durable";
import { DeliveryRecord } from "./orchestration-history";
import {
  localResultKey,
  stageWorkerResults,
  workerResultNotice,
  workerResultReceipt,
} from "./orchestration-result";
import { fixture } from "./orchestration-test-fixture";

const result = {
  requestId: localResultKey(104),
  content: workerResultNotice("42", 104, { status: "completed", text: "worker findings" }),
};

const { requestId, content } = result;

test("another recipient's staged result does not release a queued push from my barrier", async () => {
  const { open } = await fixture();
  const { harness, main } = await open();
  const parent = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
  const pushId = await harness.commit(async (tx) => {
    const { id } = await tx.createSubmission({
      conversationId: parent.id,
      requestId,
      type: "input",
      status: "queued",
    });
    (await tx.doc(InboxDoc, parent.id)).items.push({ id, content, mode: "steer", onAbort: "keep" });
    return id;
  }, context);

  const [mainId] = await harness.commit((tx) => stageWorkerResults(tx, main.id, [result]), context);
  expect(mainId).toBeDefined();
  expect(mainId).not.toBe(pushId);
  await harness.commit(async (tx) => {
    expect(await workerResultReceipt(tx, main.id, requestId)).toMatchObject({
      committed: true,
      submission: { id: mainId, status: "queued" },
    });
    expect(await workerResultReceipt(tx, parent.id, requestId)).toMatchObject({
      committed: false,
      submission: { id: pushId, status: "queued" },
    });
    const inbox = await tx.doc(InboxDoc, parent.id);
    inbox.items = inbox.items.filter(({ id }) => id !== pushId);
  }, context);

  expect(
    await harness.commit((tx) => stageWorkerResults(tx, parent.id, [result]), context),
  ).toEqual([pushId]);
  expect((await harness.snapshot(InboxDoc, main.id, context))?.items).toMatchObject([
    { id: mainId },
  ]);
  expect((await harness.snapshot(InboxDoc, parent.id, context))?.items).toMatchObject([
    { id: pushId, content },
  ]);
});

test("an unplaced result withdrawn by cancellation can be staged again without duplicate cards", async () => {
  const { open, faux } = await fixture();
  let { harness, main } = await open();
  const stage = () => harness.commit((tx) => stageWorkerResults(tx, main.id, [result]), context);
  const receipt = () =>
    harness.commit((tx) => workerResultReceipt(tx, main.id, requestId), context);
  const [withdrawn] = await stage();
  await (await harness.submission(withdrawn!, context))!.abort(context);
  await harness.close(context);
  ({ harness, main } = await open());

  const canceled = await receipt();
  expect(canceled).toMatchObject({
    committed: false,
    submission: { id: withdrawn, status: "unanswered", reason: "aborted" },
  });
  expect(canceled.submission?.entry).toBeUndefined();
  const [retried] = await stage();
  expect(retried).toBeDefined();
  expect(retried).not.toBe(withdrawn);
  expect(await stage()).toEqual([]);
  expect(await receipt()).toMatchObject({
    committed: true,
    submission: { id: retried, status: "queued" },
  });
  faux.setResponses([fauxAssistantMessage([fauxText("noted")])]);
  await (await main.submit({ type: "continue" }, context)).wait(context);

  expect(await stage()).toEqual([]);
  expect((await receipt()).submission?.entry).toBeDefined();
  const messages = (await main.context(context)).messages;
  expect(messages.filter((message) => message.role === "user")).toMatchObject([{ content }]);
});

test("a placed legacy join is not delivered again under the canonical key", async () => {
  const { open, faux } = await fixture();
  const { harness, main } = await open();
  const join = 105 as TaskId;
  faux.setResponses([fauxAssistantMessage([fauxText("noted")])]);
  await (
    await main.submit({ type: "input", content, requestId: `batty-join:${join}` }, context)
  ).wait(context);
  await harness.commit(async (tx) => {
    (await tx.doc(DeliveryRecord, "104", {})).join = join;
  }, context);

  await harness.commit(async (tx) => {
    expect(await workerResultReceipt(tx, main.id, requestId)).toMatchObject({ committed: true });
    expect(await stageWorkerResults(tx, main.id, [result])).toEqual([]);
    expect(await tx.submissionByRequest(main.id, requestId)).toBeUndefined();
  }, context);
});

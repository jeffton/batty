import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, vi } from "vite-plus/test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { context } from "./runtime";
import {
  connect,
  eventually,
  openInstance,
  storageRoot,
  test,
} from "./remote-workers.integration-fixtures";
import type { NodeInputs } from "../shared/node-api";
import type { WorkerCommand } from "./orchestration-workers";
import type { RunningSubagent } from "../shared/types";
import { createSessionOperations } from "./session-api";
import { TranscriptImages } from "./transcript-images";

const answer = (text: string) => fauxAssistantMessage([fauxText(text)]);
type TaskCommand = Pick<
  WorkerCommand,
  "action" | "nodeId" | "sessionId" | "workspaceId" | "prompt"
>;
const call = (command: TaskCommand) =>
  fauxAssistantMessage([fauxToolCall("subagent", command)], { stopReason: "toolUse" });

export function registerRemoteTaskTests() {
  test("a reused remote session belongs only to its current assignment across parents and grants", async () => {
    const directory = await mkdtemp(join(storageRoot, "batty-current-assignment-"));
    const instances: Awaited<ReturnType<typeof openInstance>>[] = [];
    const open = async (name: string) => {
      const instance = await openInstance(directory, name);
      instances.push(instance);
      return instance;
    };
    const prompts = [
      "start on Mac",
      "queue from another parent",
      "resume from Windows",
      "resume locally on Mac",
    ];
    const gates = prompts.map(() => Promise.withResolvers<void>());
    const reply = Promise.withResolvers<void>();
    try {
      const [origin, peer, other] = await Promise.all([
        open("origin"),
        open("mac"),
        open("windows"),
      ]);
      await Promise.all([connect(origin, peer), connect(other, peer)]);
      origin.faux.setResponses(Array.from({ length: 10 }, () => answer("ready to delegate")));
      const started = await origin.runtime.orchestration.nodeCommand("fixture", "nested-parent", {
        action: "run",
        prompt: "nested parent",
        workspaceId: "work",
      });
      const parent = await origin.runtime.conversation(
        /Session ID: (\d+)/.exec(JSON.stringify(started.output))![1]!,
      );
      await eventually(
        async () => (await origin.runtime.orchestration.listRunning()).length === 0,
        "nested parent ready",
      );
      const commands = new Map<string, TaskCommand>();
      const entered = new Set<number>();
      const provide = (instance: typeof peer) =>
        instance.faux.setResponses(
          Array.from({ length: 50 }, () => async (request) => {
            const last = request.messages.findLast((message) => message.role !== "system")!;
            const text = JSON.stringify(last.content);
            if (last.role === "user") {
              for (const [label, command] of commands)
                if (text.includes(label)) return call(command);
              if (instance === peer) {
                const index = prompts.findIndex((prompt) => text.includes(prompt));
                if (index >= 0) {
                  entered.add(index);
                  await gates[index]!.promise;
                  return answer(`assignment result ${index}`);
                }
              }
            }
            return answer("noted");
          }),
        );
      for (const instance of instances) provide(instance);
      const submit = async (session: typeof parent, label: string, command: TaskCommand) => {
        commands.set(label, command);
        await (await session.submit({ type: "input", content: label }, context)).wait(context);
      };
      const tasks = (instance: typeof peer, session = instance.runtime.main) =>
        instance.runtime.remotes.tasks(session.id);
      const current = (instance: typeof peer) =>
        instance.runtime.remotes.list().find((worker) => worker.nodeId === peer.id);
      const finished = (instance: typeof peer) => current(instance)?.status === "completed";
      const catalogRow = async (instance: typeof peer, sessionId: string) => {
        const { events } = await instance.runtime.remotes.requestNode(
          instance.runtime.remotes.connection(peer.id),
          "node.catalog.watch",
          {},
        );
        const reader = events!.getReader();
        try {
          return (await reader.read()).value!.workers.find(
            (worker) => worker.sessionId === sessionId,
          );
        } finally {
          await reader.cancel();
        }
      };
      const results = async (instance: typeof peer, sessionId: string) =>
        (await instance.runtime.messages(sessionId)).messages.flatMap((message) =>
          message.role === "custom" && message.transferKind === "result"
            ? [...message.text.matchAll(/assignment result (\d+)/g)].map((match) =>
                Number(match[1]),
              )
            : [],
        );

      await submit(origin.runtime.main, "delegate alpha", {
        action: "run",
        nodeId: peer.id,
        workspaceId: "work",
        prompt: prompts[0],
      });
      await eventually(
        async () => entered.has(0) && tasks(origin).length === 1,
        "origin owns first assignment",
      );
      const id = tasks(origin)[0]!.sessionId;
      const sessionId = id.split(":").at(-1)!;
      expect(tasks(origin)[0]!.prompt).toBe(prompts[0]);
      expect(tasks(other)).toEqual([]);
      expect(await catalogRow(origin, sessionId)).toHaveProperty(
        "originRequestId",
        expect.stringMatching(/^tool:/),
      );
      expect(await catalogRow(other, sessionId)).not.toHaveProperty("originRequestId");
      expect(current(origin)).not.toHaveProperty("originRequestId");

      const handler = vi.mocked(peer.runtime.remotes.handleNode);
      const handle = handler.getMockImplementation()!;
      handler.mockImplementation(async (...args) => {
        const response = await handle(...args);
        if (
          args[1] === "node.command" &&
          (args[2] as NodeInputs["node.command"]).command.action === "queue"
        )
          await reply.promise;
        return response;
      });
      const queued = submit(parent, "delegate beta", {
        action: "queue",
        sessionId: id,
        prompt: prompts[1],
      });
      void queued.catch(() => {});
      await eventually(
        async () => tasks(origin, parent).length === 1,
        "recover queued receipt from catalog before command reply",
      );
      expect(tasks(origin)).toEqual([]);
      expect(tasks(origin, parent)[0]).toMatchObject({ sessionId: id, prompt: prompts[1] });
      expect(entered.has(1)).toBe(false);
      expect(tasks(other)).toEqual([]);
      reply.resolve();
      await queued;
      gates[0]!.resolve();
      await eventually(
        async () => entered.has(1),
        "queued assignment starts after predecessor completes",
      );
      expect(tasks(origin, parent)[0]!.prompt).toBe(prompts[1]);
      gates[1]!.resolve();
      await eventually(
        async () => finished(origin) && finished(other),
        "both peers observe terminal assignment",
      );
      expect(tasks(origin, parent)).toEqual([]);
      expect(await catalogRow(origin, sessionId)).not.toHaveProperty("originRequestId");

      await submit(other.runtime.main, "delegate gamma", {
        action: "resume",
        sessionId: id,
        prompt: prompts[2],
      });
      await eventually(
        async () =>
          entered.has(2) && current(origin)?.status === "running" && tasks(other).length === 1,
        "reuse under another grant",
      );
      expect(tasks(origin)).toEqual([]);
      expect(tasks(origin, parent)).toEqual([]);
      expect(tasks(other)[0]).toMatchObject({ sessionId: id, prompt: prompts[2] });

      gates[2]!.resolve();
      await eventually(
        async () => finished(origin) && finished(other),
        "external resume completes",
      );
      await submit(peer.runtime.main, "delegate delta", {
        action: "resume",
        sessionId,
        prompt: prompts[3],
      });
      await eventually(
        async () =>
          entered.has(3) &&
          current(origin)?.status === "running" &&
          current(other)?.status === "running",
        "both peers see local reuse",
      );
      expect(tasks(origin)).toEqual([]);
      expect(tasks(origin, parent)).toEqual([]);
      expect(tasks(other)).toEqual([]);
      expect(await peer.runtime.orchestration.listRunning(peer.runtime.main.id)).toMatchObject([
        { sessionId },
      ]);
      gates[3]!.resolve();
      await eventually(async () => finished(origin) && finished(other), "local resume completes");
      const parentIds = [
        String(origin.runtime.main.id),
        String(parent.id),
        String(other.runtime.main.id),
        String(peer.runtime.main.id),
      ];
      const sources = [origin, origin, other, peer];
      const allResults = () =>
        Promise.all(sources.map((source, i) => results(source, parentIds[i]!)));
      await eventually(
        async () => (await allResults()).every((received, i) => received.includes(i)),
        "results reach their initiating conversations",
      );
      expect(await allResults()).toEqual([[0], [1], [2], [3]]);
    } finally {
      reply.resolve();
      for (const gate of gates) gate.resolve();
      await Promise.all(instances.map((instance) => instance.close()));
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  test("peer task projection exposes only direct native children and opt-in invalidation", async () => {
    const directory = await mkdtemp(join(storageRoot, "batty-peer-children-"));
    const [origin, peer] = await Promise.all([
      openInstance(directory, "origin"),
      openInstance(directory, "peer"),
    ]);
    const parentGate = Promise.withResolvers<void>();
    const childGate = Promise.withResolvers<void>();
    try {
      await connect(origin, peer);
      peer.faux.setResponses(
        Array.from({ length: 40 }, () => async (request) => {
          const last = request.messages.findLast((message) => message.role !== "system")!;
          const text = JSON.stringify(last.content);
          if (last.role === "user" && text.includes("nested parent"))
            return call({ action: "run", workspaceId: "work", prompt: "direct child" });
          if (last.role === "user" && text.includes("direct child")) {
            await childGate.promise;
            return answer("child done");
          }
          if (last.role === "toolResult" && text.includes("Started. Session ID:")) {
            await parentGate.promise;
            return answer("parent done");
          }
          return answer("ready");
        }),
      );
      const started = await peer.runtime.orchestration.nodeCommand("fixture", "parent", {
        action: "run",
        workspaceId: "work",
        prompt: "nested parent",
      });
      const parentId = /Session ID: (\d+)/.exec(JSON.stringify(started.output))![1]!;
      await eventually(
        async () =>
          (await peer.runtime.orchestration.listRunning(Number(parentId) as never)).length === 1,
        "direct child started",
      );
      const operations = createSessionOperations(origin.runtime, {
        transcriptImages: new TranscriptImages(join(directory, "previews")),
      });
      const rpc = { signal: new AbortController().signal };
      const remoteId = `remote:${peer.id}:${parentId}`;
      const query = async () =>
        (await operations.get("session.subagents")!({ sessionId: remoteId }, rpc))
          .value as RunningSubagent[];
      const tasks = await query();
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toMatchObject({ prompt: "direct child", parentSessionId: remoteId });
      expect(tasks[0]!.sessionId).toMatch(new RegExp(`^remote:${peer.id}:\\d+$`));
      const connection = origin.runtime.remotes.connection(peer.id);
      const legacy = await origin.runtime.remotes.requestNode(connection, "node.session.watch", {
        sessionId: parentId,
      });
      const legacyReader = legacy.events!.getReader();
      expect((await legacyReader.read()).value?.type).toBe("reset");
      await legacyReader.cancel();
      const watched = await origin.runtime.remotes.requestNode(connection, "node.session.watch", {
        sessionId: parentId,
        includeTasks: true,
      });
      const reader = watched.events!.getReader();
      expect((await reader.read()).value?.type).toBe("reset");
      childGate.resolve();
      await eventually(async () => (await query()).length === 0, "completed child removed");
      await reader.cancel();
    } finally {
      parentGate.resolve();
      childGate.resolve();
      await Promise.all([origin.close(), peer.close()]);
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);
}

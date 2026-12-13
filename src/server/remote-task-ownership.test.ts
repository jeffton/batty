// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import { RemoteWorkers } from "./remote-workers";
import type { Runtime } from "./runtime";

test("Tasks require a durable local assignment, not peer discovery or matching session/workspace IDs", async () => {
  const root = await mkdtemp(join(tmpdir(), "batty-remote-task-ownership-"));
  const directory = join(root, ".batty", "remote-mirrors");
  await mkdir(directory, { recursive: true });
  const deliveries = join(root, ".batty", "remote-deliveries");
  await mkdir(deliveries);
  const runtime = { config: { battyDir: root }, main: { id: 1 } } as unknown as Runtime;
  let remotes: RemoteWorkers | undefined;
  try {
    const assignments = [
      { node: "windows", requestId: "main-run", parentId: 1, session: "20", prompt: "main child" },
      {
        node: "windows",
        requestId: "nested-run",
        parentId: 2,
        session: "21",
        prompt: "nested child",
      },
      { node: "windows", requestId: "cron-run", parentId: 3, session: "22", prompt: "cron child" },
      // The session is not known until the command response arrives.
      { node: "windows", requestId: "in-flight", parentId: 1, prompt: "pending" },
      { node: "mac", requestId: "other-peer", parentId: 1, session: "23", prompt: "other peer" },
      { node: "windows", requestId: "done", parentId: 1, session: "24", prompt: "completed" },
    ];
    await writeFile(
      join(directory, "assignments.json"),
      JSON.stringify({
        assignments: [
          ...assignments.map((assignment) => ({
            ...assignment,
            grantId: `${assignment.node}-grant`,
          })),
          {
            node: "windows",
            requestId: "revoked",
            parentId: 1,
            session: "26",
            grantId: "former-grant",
          },
        ],
        origins: {},
      }),
    );
    for (const [node, session, status, originRequestId] of [
      ["windows", "1", "running", undefined], // Peer-local ID collides with our main conversation.
      ["windows", "20", "running", "main-run"],
      ["windows", "21", "running", "nested-run"],
      ["windows", "22", "running", "cron-run"],
      ["windows", "23", "running", "other-peer"], // Same session ID and receipt ID, wrong node.
      ["windows", "24", "completed", "done"],
      ["windows", "25", "running", "in-flight"], // No session on the receipt yet.
      ["windows", "26", "running", "revoked"], // A new pairing must not revive old tasks.
      ["windows", "27", "running", "main-run"], // Valid receipt, wrong session.
      ["mac", "23", "running", "other-peer"],
    ]) {
      await writeFile(
        join(deliveries, `${node}-${session}.json`),
        JSON.stringify({
          node,
          session,
          summary: { sessionId: session, workspaceId: "work", status, originRequestId },
        }),
      );
    }
    remotes = await RemoteWorkers.open(runtime);
    for (const node of ["windows", "mac"]) {
      await remotes.access.addConnection({
        id: node,
        label: node,
        url: `https://${node}.example/`,
        token: "fixture",
        grantId: `${node}-grant`,
      });
    }
    for (let restart = 0; restart < 2; restart++) {
      expect(remotes.list()).toHaveLength(10);
      expect(remotes.list().some((worker) => "originRequestId" in worker)).toBe(false);
      expect(
        remotes
          .tasks(1)
          .map((task) => task.sessionId)
          .sort(),
      ).toEqual(["remote:mac:23", "remote:windows:20"]);
      expect(remotes.tasks(2).map((task) => task.sessionId)).toEqual(["remote:windows:21"]);
      expect(remotes.tasks(3).map((task) => task.sessionId)).toEqual(["remote:windows:22"]);
      expect(remotes.tasks(4)).toEqual([]);
      expect(remotes.tasks(1)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            prompt: "main child",
            remote: expect.objectContaining({ connectionState: "offline" }),
          }),
          expect.objectContaining({
            prompt: "other peer",
            remote: expect.objectContaining({ connectionState: "offline" }),
          }),
        ]),
      );
      await remotes.close();
      remotes = await RemoteWorkers.open(runtime);
    }
  } finally {
    await remotes?.close();
    await rm(root, { recursive: true, force: true });
  }
});

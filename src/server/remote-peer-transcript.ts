import type { RemoteWorkers } from "./remote-workers";
import type { RemoteTranscriptFiles } from "./remote-transcript-files";
import type { NodeEvent, NodeOutputs } from "../shared/node-api";
import type { ServerEvent, SessionMessagesPage, SessionState } from "../shared/types";
import { parseRemoteSession } from "./remote-transcript-projection";
import { nodeSessionEvent } from "./remote-presentation";

export class RemotePeerTranscript {
  constructor(
    private readonly remotes: RemoteWorkers,
    private readonly files: RemoteTranscriptFiles,
    private readonly workerStatus: (id: string) => string | undefined,
  ) {}

  private peerSession(id: string) {
    const { node, session } = parseRemoteSession(id)!;
    return { node, session, connection: this.remotes.connection(node) };
  }

  private projectMetadata<T extends { workspaceId: string }>(id: string, node: string, state: T) {
    return {
      ...state,
      id,
      sessionId: id,
      path: id,
      workspaceId: `${node}/${state.workspaceId}`,
      remote: {
        nodeId: node,
        status: this.workerStatus(id),
        connectionState: "online" as const,
      },
    };
  }

  private async projectState(
    id: string,
    node: string,
    state: NodeOutputs["node.session.get"],
  ): Promise<SessionState> {
    const messages = await Promise.all(
      state.messages.map((message) => this.files.importMessage(node, message)),
    );
    return {
      ...this.projectMetadata(id, node, state),
      streamId: this.remotes.runtime.streamId,
      revision: this.remotes.runtime.nextRevision(),
      messages,
    };
  }

  async state(id: string, after?: string, signal?: AbortSignal): Promise<SessionState> {
    const { node, session, connection } = this.peerSession(id);
    return this.projectState(
      id,
      node,
      (
        await this.remotes.requestNode(
          connection,
          "node.session.get",
          { sessionId: session, after },
          { signal },
        )
      ).value,
    );
  }

  async messages(
    id: string,
    before?: string,
    limit?: number,
    signal?: AbortSignal,
  ): Promise<SessionMessagesPage> {
    const { node, session, connection } = this.peerSession(id);
    const { value: page } = await this.remotes.requestNode(
      connection,
      "node.session.messages",
      { sessionId: session, before, limit },
      { signal },
    );
    return {
      ...page,
      messages: await Promise.all(
        page.messages.map((message) => this.files.importMessage(node, message)),
      ),
    };
  }

  async watch(
    id: string,
    after: string | undefined,
    signal: AbortSignal,
    present: (state: SessionState) => Promise<SessionState>,
  ) {
    const { node, session, connection } = this.peerSession(id);
    const { events } = await this.remotes.requestNode(
      connection,
      "node.session.watch",
      { sessionId: session, after, includeTasks: true },
      { signal },
    );
    return events!.pipeThrough(
      new TransformStream<NodeEvent<"node.session.watch">, ServerEvent>({
        transform: async (wire, controller) => {
          const event = nodeSessionEvent(wire, true)!;
          if (event.type === "reset") {
            const state = await present(await this.projectState(id, node, event.state));
            controller.enqueue({
              type: "reset",
              state,
              streamId: state.streamId,
              revision: state.revision,
            });
          } else if (event.type === "orchestration-changed") {
            controller.enqueue(event);
          } else {
            const clock = {
              streamId: this.remotes.runtime.streamId,
              revision: this.remotes.runtime.nextRevision(),
            };
            if (event.type === "state")
              controller.enqueue({
                ...event,
                ...clock,
                state: this.projectMetadata(id, node, event.state),
              });
            else controller.enqueue({ ...event, ...clock });
          }
        },
      }),
    );
  }
}

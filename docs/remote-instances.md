# Remote instances

A remote Batty runs ordinary workers with its own workspaces, tools, instructions, models and credentials. The initiating installation sends commands and keeps a local read mirror; it does not provide the remote's model credentials or replace its agent runtime.

## Pairing

1. On the Batty you can reach, open **Settings → Remote** and select **Generate token**.
2. On the other Batty, enter its **URL** and the token, then select **Add**.

This single pairing permits subagent operations in both directions. The token is a single-use invitation, displayed only until the Remote tab closes; copy it with **Copy token**. An unused invitation can be cancelled. Tokens are never owner-login credentials.

The instance selecting Add opens an outbound authenticated WebSocket to the other Batty. If only Mac can reach Windows over the work VPN, generate the token on Windows and select Add on Mac. Windows sends requests back over that same duplex connection; Windows does not need to dial Mac. The initiating machine does not advertise or need a reachable URL. Installation IDs, names and scoped credentials are exchanged and stored automatically. Connection names use the hostname and a short stable installation ID.

The peer list shows online/offline status. **Refresh** updates it without background status polling. **Remove** immediately revokes local access and closes streams; an online peer is notified to remove its reciprocal pairing. Offline removal prevents further local access. A disconnected peer cannot use its retained credential for agent operations without a live authenticated control channel; reconnecting to a removed pairing is denied and removes the stale local pairing. Pairing again requires a fresh invitation.

The invitation can retry only its exact persisted claim after a lost response. A different claimant cannot reuse it or replace a known installation. Neither command submissions nor agent execution are replayed during reconnection. Each node retains its own workspaces, models, credentials and worker state.

### Connection requirements

URLs require HTTPS with trusted certificates. HTTP is accepted only on loopback for development. Existing URL base paths are supported. A WebSocket upgrade must pass through the HTTPS proxy; no public relay, SSH tunnel or reachable inbound URL on the initiating machine is required.

IIS or another HTTPS proxy must forward WebSocket upgrades beneath Batty's base path and permit long-lived connections. Heartbeats and reconnect backoff detect network loss and standby; they do not poll agent status. The actual work VPN and IIS configuration require machine testing; local integration tests do not verify them.

### CLI

The running local service exposes the same owner-authenticated flow:

```sh
batty2 remote token generate
batty2 remote token list
batty2 remote token revoke --id TOKEN_ID
batty2 remote connection add --url https://work.example.com/batty/ --token-stdin < /private/path/pairing-token
batty2 remote connection list
batty2 remote connection remove --id PEER_ID
```

Use `--root PATH` before `remote` to select another installation root. `--token TOKEN` is available but exposes the invitation in shell history and process arguments. The CLI uses the local owner credential only against its local loopback service.

### Breaking remote setup change

Manually configured directional remote grants and connections require fresh pairing. Their saved data is preserved, but unpaired grants cannot authorize node operations and unpaired connections do not start channels. Remove those entries and pair using URL and one generated token. Worker history, mirrors, sessions and other integrations are preserved. Legacy CLI grant commands and user-supplied connection IDs/names are not supported.

## Workers

The subagent tool's `workspaces` action discovers configured nodes, their workspaces (including the remote assistant workspace), available models and `defaultModel`. Model entries include provider-qualified IDs, supported thinking levels and image support from the receiving installation's model catalog. Pass an ID as `model` when starting a worker; omitting it uses the receiving main agent's model. Set `nodeId` on discovery to query one connection. Set `nodeId` to the connection ID and `workspaceId` to the receiving installation's workspace ID when starting a remote worker. Omit `nodeId` for local execution. Main and all assigned workers can discover and delegate to connected installations, regardless of their workspace. Non-main callers can await only their own remote children; inspection and lifecycle management are not child-restricted. Authenticated node commands cannot forward commands to another peer; a running worker delegates through its own installation.

Remote session IDs have the form `remote:NODE_ID:SESSION_ID`, for example `remote:work:123`. Use that ID with the ordinary lifecycle actions (`inspect`, `await`, `steer`, `queue`, `resume`, `stop`), or include it in `await`'s `sessionIds` list. Workers can await remote assignments they initiated; the receiving peer must support returning the assignment's origin. Workers are visible on both installations; the initiating installation can also discover and control existing workers on the receiver.

The running Tasks menu associates a remote session with its current registered assignment, including queued work. Only the conversation that submitted that assignment sees the task, with that assignment's prompt. An older assignment or discovery alone does not add a task. While a peer is offline, Tasks use its last reported assignment. Both installations must support assignment-aware catalogs for these task rows to appear.

Commands carry durable request IDs. Transport reconnection never replays commands; an interrupted submission reports an error rather than silently starting replacement work. Reports stay bound to their assignment's initiating conversation, including later queue/resume assignments. The peer holds its own worker transcripts. Opening a worker fetches and streams its history from that peer; discovery does not download transcripts. A separate resumable delivery stream records only a cursor and the assigned worker’s status locally. It retires after delivery catches up to the peer’s terminal cursor. Reports and completion results are saved in the initiating conversation for the corresponding assignment. Artifact delivery is per response: only files explicitly selected by the worker for a report or final result are relayed; files supplied as worker inputs remain available as inputs and are not automatically returned. See [artifact selection and delivery](artifacts.md). The attachment wire format requires both peers to upgrade for selected file relay. Opening or paging a remote transcript requires the peer to be online and still have the native session. An offline peer may have a last-known worker status; reports, results and files already delivered to the initiating conversation remain available there. Existing transcript copy files in `.batty/remote-mirrors` are left untouched but are not loaded. Update both Batty peers together. The authenticated socket rejects mismatched remote protocol versions with an upgrade-required error and keeps the saved pairing. Await uses catalog events and reconnect snapshots rather than periodic status polling; it survives temporary disconnection and ends with an error if the configured connection is removed or access is revoked.

### Files sent to workers

`subagent` accepts `files: [{ path: "drawing.png" }, { ref: "file:…" }]` on `run`, `queue`, `resume` and `steer`, locally and remotely. Paths resolve against the caller's working directory. File refs resolve in the caller's local artifact storage. A prompt is still required.

Each tool call freezes the selected bytes in attachment storage before submission. Queued inputs and retries use those snapshots, not mutable workspace originals. The worker receives its own local paths and native image blocks. Model-visible images use the same conversion and resizing as `read`, while attachments retain their original bytes. Images that cannot be prepared are rejected before assignment admission. Inputs appear as attachments in the worker transcript and are fetched through the authenticated peer file operation when viewed. Input files are retained with attachment history, not deleted when the assignment finishes.

Remote input uses multipart on the existing node command endpoint: a `command` metadata field followed by ordered binary `file-0`, `file-1`, … parts. The manifest carries names, MIME types, byte lengths and SHA-256 hashes, never sender filesystem paths. The receiver streams and validates every file before admitting the durable command. The node bearer grant authenticates the entire request; owner cookies are not transferred. Commands without files retain the JSON transport. Both installations must support multipart worker commands to send files; there is no legacy transport fallback.

Limits are 32 files and 100 MiB total per message. Failed transfers do not submit partial assignments. Retries preserve request identity and reject changed files or commands. Queue/resume/steer retain their existing lifecycle rules, including errors when the worker changes state during transfer. Files are data: they are not unpacked, executed or written over workspace files. Site references are local to an installation and are not imported to a remote installation. Live browser IDs are workspace-local and are not federated.

Attachment import failures do not prevent result delivery or terminal status. Unavailable files are omitted and reported by name and error. Permanent HTTP 4xx errors (except 408 and 429) are cached for the process lifetime; opening the peer transcript again can retry a transient failure without redelivering the result. Sent-file URLs use the same URL-safe segments as attachment storage, avoiding encoded slashes through proxies.

Each paired installation exports only its own native workers, not its imported mirrors. Workspace discovery does not recursively follow other peer connections.

## Credentials and URLs

`<battyDir>/.batty/remote-access.json` stores the installation UUID, invitation hashes, paired node grants, outgoing scoped credentials and pending pairing claims. Outgoing tokens and pending claim credentials are stored in plaintext for transport use. The file is private (`0600`), replaced atomically, and mutations are serialized. Protect it like other installation credentials; do not include it in public artifacts or logs. Public grant and connection listings omit tokens and hashes.

Connection URLs require HTTPS. HTTP is accepted only for `localhost`, `127.0.0.1` and `::1` development endpoints. Base paths are supported and normalized with a trailing slash; URL credentials, queries and fragments are rejected. Connection IDs contain letters, digits, underscores or hyphens and begin with a letter or digit.

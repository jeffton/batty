# Dependency patches

## pi-ai 1.11.0: Codex event replay

Ignore repeated sequence numbers within a response before notifying the stream watchdog or normalizing tool calls. Remove this patch when the adapter deduplicates both paths.

## pi-coding-agent 1.11.0: cancellable file search

Batty supplies the deadline in [search-tool.ts](../src/server/search-tool.ts). The SDK patch makes PATH probes and first-use installation asynchronous and cancellable, covers the gap before ripgrep starts, and force-stops the search process on abort, including after a result-limit stop. A search deadline retains already-read matches without treating a torn final record as a result. Remove it when upstream cancellation covers those cases. The bundled interactive CLI is not used by Batty.

## pi-durable 1.11.0: external agent turns

Antigravity sends ordered text, usage and tool events through one `applyEvent` protocol. `Harness.open` dispatches matching model references to a host-owned whole-turn runner inside `pi.generation`. The generation checkpoints the external event cursor with each live text update or native tool receipt. On restart the runner reconnects to its original helper; it does not resend the prompt. Pi owns inbox admission, tool replay policy, terminal answers, worker joins and hook delivery. If the helper is lost or an unsafe tool has an unknown outcome, the generation stops with a visible interruption. This is not a Pi AI provider or a replacement for the scheduler. Retire this patch when Pi Durable has an equivalent external-turn hook.

## pi-durable 1.11.0: Code Mode host contracts

Batty uses Pi’s `createCodemodeTool` for script execution, journaling and replay. The patch lets Pi use the existing rewindable store document in its atomic outcome commit, sets the default script deadline, and preserves individual output blocks and full call arguments for Batty’s UI. Nested progress stays private. Completed nested receipts retain turn controls for the owner to forward. An interrupted or restart-limited nested effect stops the script instead of exposing an ambiguous result to a script retry.

Remove these hunks when the SDK offers equivalent hooks. The two-crash SQLite fixture, worker await, cancellation and tool bridge tests cover the contracts. See [Code Mode recovery](../docs/codemode-receipts.md).

## pi-durable 1.11.0: browser replay

Pi records one replay policy per tool. Batty selects it after argument validation: browser opens and plain reads can resume, but a click with an unknown outcome must not repeat. The scheduler checks both the saved and current policy. Remove this hook when Pi supports argument-dependent replay.

## pi-durable 1.11.0: model stream idle watchdog and stall retries

Main `openai-codex` requests enforce Batty's 60-second idle deadline across request preparation and response finalization, fencing late tool admission on the Session line and releasing main's FIFO queue on stall. Across main, workers and cron, when a model stream ends with `rawStopReason === "model_stream_stalled"`, `GenerationTask` clears the abandoned attempt's live partial, records `live.generation.stallAttempt` and `live.generation.stallRetry` (carrying `stallAttempt` across host-restart recovery checkpoints), and retries that same model invocation up to `stream.stallMaxAttempts` total attempts (10 in Batty) without replaying in-process `beforeRequest` hooks or completed tools. After a host restart, Pi can reissue the interrupted attempt in the same generation and provider session, even on the last allowed attempt. This is a new transport call, not a reset of the watchdog budget. A recorded refusal stays terminal. Non-stall errors, refusals and user aborts exit the stall-retry loop immediately. Remove these hunks when upstream provides equivalent stall-watchdog retry and main-FIFO release hooks.

## pi-durable 1.11.0: per-run model fallback

After a failed main request (native or external) and any existing retries, the `onModelFailure` hook can select an explicitly configured alternative. One commit records the primary error and handoff, pins the alternative to the existing run, and prepares its next request from the durable transcript. Explicit aborts never trigger fallback, and the original model preference, submissions, and completed tool receipts stay intact. Remove this patch when the SDK offers an equivalent same-run transition.

## pi-durable 1.11.0: recent-work retention and context estimation

`selectCut` counts user, assistant and tool-result tokens toward `keepRecentTokens`, excluding system instructions and tool schemas. These form the replayed baseline, not recent conversation work.

Workers inject pinned main-memory background in `beforeRequest`. Provider usage correctly includes this background and can reach the compaction threshold while the worker's own task is still short. Counting a large system/tool baseline as recent work lets native compaction replace the task before its first tool result. Repeated compaction then loses investigation progress.

The patch preserves full-request usage, thresholds, pinned background and native compaction for long conversations. It excludes the replayed baseline when selecting retained work and exposes `beforeContextEstimate` for model-visible projection during estimation and range selection. The projection does not change stored history. `src/server/runtime-notice-provider.test.ts` covers estimation and projection. `src/server/compaction-retention.test.ts` exercises repeated tool rounds, persistence across restart, unchanged measured usage and compaction of genuinely long work. Remove the patch when upstream provides equivalent retention accounting.

# Dependency patches

## patchright-core 1.64.3: context-less service workers

Chrome can report an existing service worker without `browserContextId` during CDP reconnect. Patchright asserts on that optional field inside its event handler, killing the host process. This occurred with Amazon\u2019s service worker after a Batty restart.

The patch detaches only context-less service-worker targets. Detaching resumes workers paused by auto-attach; ordinary pages and service workers retain their existing handling. No worker registration, cache, cookies or profile data is removed. `src/server/browser-cdp-worker.test.ts` exercises the installed library in a child process against the observed CDP target shape and checks resume/detach.

Upstream: https://github.com/microsoft/playwright/issues/43638. Remove the patch when the dependency handles this target shape without crashing.

## pi-durable 1.10.0: external agent turns

Antigravity sends ordered text, usage and tool events through one `applyEvent` protocol. `Harness.open` dispatches matching model references to a host-owned whole-turn runner inside `pi.generation`. The generation checkpoints the external event cursor with each live text update or native tool receipt. On restart the runner reconnects to its original helper; it does not resend the prompt. Pi owns inbox admission, tool replay policy, terminal answers, worker joins and hook delivery. If the helper is lost or an unsafe tool has an unknown outcome, the generation stops with a visible interruption. This is not a Pi AI provider or a replacement for the scheduler. Retire this patch when Pi Durable has an equivalent external-turn hook.

## pi-durable 1.10.0: Code Mode host contracts

Batty uses Pi’s `createCodemodeTool` for script execution, journaling and replay. The patch lets Pi use the existing rewindable store document in its atomic outcome commit, sets the default script deadline, and preserves individual output blocks and full call arguments for Batty’s UI. Nested progress stays private. Completed nested receipts retain turn controls for the owner to forward. An interrupted or restart-limited nested effect stops the script instead of exposing an ambiguous result to a script retry.

Remove these hunks when the SDK offers equivalent hooks. The two-crash SQLite fixture, worker await, cancellation and tool bridge tests cover the contracts. See [Code Mode recovery](../docs/codemode-receipts.md).

## pi-durable 1.10.0: browser replay

Pi records one replay policy per tool. Batty selects it after argument validation: browser opens and plain reads can resume, but a click with an unknown outcome must not repeat. The scheduler checks both the saved and current policy. Remove this hook when Pi supports argument-dependent replay.

## pi-durable 1.10.0: recent-work retention and context estimation

`selectCut` counts user, assistant and tool-result tokens toward `keepRecentTokens`, excluding system instructions and tool schemas. These form the replayed baseline, not recent conversation work.

Workers inject pinned main-memory background in `beforeRequest`. Provider usage correctly includes this background and can reach the compaction threshold while the worker's own task is still short. Counting a large system/tool baseline as recent work lets native compaction replace the task before its first tool result. Repeated compaction then loses investigation progress.

The patch preserves full-request usage, thresholds, pinned background and native compaction for long conversations. It excludes the replayed baseline when selecting retained work and exposes `beforeContextEstimate` for model-visible projection during estimation and range selection. The projection does not change stored history. `src/server/runtime-notice-provider.test.ts` covers estimation and projection. `src/server/compaction-retention.test.ts` exercises repeated tool rounds, persistence across restart, unchanged measured usage and compaction of genuinely long work. Remove the patch when upstream provides equivalent retention accounting.

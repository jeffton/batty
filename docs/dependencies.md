# Dependency review — 2026-12-28

Reviewed npm direct dependencies, catalogs, maintained-major overrides and pnpm against the December 27 09:00 UTC release-age cutoff. No release-age holds.

| Package                                           | Update                                                           |
| ------------------------------------------------- | ---------------------------------------------------------------- |
| Source Sans 3; Lucide Vue; Pierre Trees           | 5.3.2 → 6.0.1; 1.94.0 → 1.96.0; 1.4.0 → 1.5.0                    |
| Croner; DOMPurify; Marked; TypeBox                | 11.2.0 → 11.2.1; 3.5.1 → 3.5.2; 18.4.2 → 18.4.4; 1.4.10 → 1.4.13 |
| Vue Router; vue-tsc                               | 5.7.6 → 5.7.7; 3.4.3 → 3.4.4                                     |
| Vite Plus and Core; pnpm                          | 1.11.1/8.4.4001 → 1.12.0/8.4.5000; 12.30.1 → 12.31.0             |
| serialize-javascript; find-my-way 9; minimatch 11 | 7.1.5 → 7.1.6; 9.10.2 → 9.11.0; 11.0.19 → 11.0.28                |

[Fontsource 6](https://fontsource.org/docs/getting-started/migrate-v6) drops WOFF, but still ships Batty's four Latin CSS imports and their WOFF2 assets. Trees' new worker and Vue Router's changed experimental parser are unused. DOMPurify and serialize-javascript improve sanitizer and serialization safety. Marked fixes Markdown parsing and pathological scan time. The `@types/jsdom` chain now shares the existing [parse5 8.1.1 security release](https://github.com/inikulin/parse5/releases/tag/v8.1.1) with jsdom; no override was necessary. The production audit is clean; development Glob and Minimatch advisories remain.

[Vite Plus 1.12](https://github.com/voidzero-dev/vite-plus/releases/tag/v1.12.0) bundles Vite 8.4.5, Vitest 5.1.2 and tsrs 7.1.0, distinct from Batty's stock TypeScript 6.0.3. Stock TypeScript 7 still lacks the `typescript/lib/tsc` entry point consumed by vue-tsc. [vue-tsc 3.4.5](https://github.com/vuejs/language-tools/releases/tag/v3.4.5) moves to a Volar 2.5 alpha; the paired Vite Plus Core expects Volar 2.4, so use 3.4.4. Vue, its compiler and Workbox are unchanged. [pnpm 12.31](https://github.com/pnpm/pnpm/releases/tag/v12.31.0) hardens release-age enforcement, registry authentication, and installer shims.

[Patchright and Playwright Core 1.66.1](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright/releases/tag/v1.66.1) remain current, with matching Chromium 161.0.8219.4/r1260 manifests. Installed Chrome Stable and running browser instances match the [Linux stable security release 159.0.8154.112](https://chromereleases.googleblog.com/2026/12/stable-channel-update-for-desktop_01147941507.html); no package change or browser restart was needed.

The standalone [Antigravity CLI](https://antigravity.google/docs/cli/commands/changelog/) moved from 1.6.1 to 1.6.4. MCP cancellation, strict schemas and permission/elicitation handling improved; the native CLI headless-session listing change does not affect Batty's ACP-created sessions. Authenticated ACP startup, catalog and usage passed without a model prompt. An isolated synthetic fixture verified complete ordered input, exact pixels and resume, including opening 1.6.1 sessions in 1.6.4. The new media-size limit does not establish native MCP image or prompt-cache parity. There is no verified replacement for Batty's image handoff, output paging or exactly-once timeout continuation.

All eight direct Pi/Chord packages plus TUI and Telemetry use [1.12.0](https://github.com/earendil-works/pi/releases/tag/v1.12.0). [Durable](https://github.com/earendil-works/pi/blob/v1.12.0/packages/durable/CHANGELOG.md) leaves summary output sizing to the provider. SQLite format, queue, retry and session lifecycle are unchanged. Durable's native shell expands structured output and preserves exit status on inherited-pipe timeout. The coding-agent shell starts its existing timeout immediately after spawn. Neither change requires a Batty bridge migration. [Chord](https://github.com/earendil-works/pi/blob/v1.12.0/packages/chord/CHANGELOG.md) removes unused app and worker APIs. The existing Codex replay, search cancellation and Durable host patches are retained. A disposable SQLite fixture upgraded a script from 1.11.0 across two process kills with one shell effect, its original image receipt and one committed store update.

Release validation against `6a77815` (non-review-document diff SHA-256 `786393038a2e40048c337716fecdb1e85009260a902bd03cb6990d1ea009a530`): frozen install, independent Sol review, `pnpm check`, Linux deploy regressions, build, packaged startup/offline/maintenance and Chrome isolation passed. The full suite passed in 123 seconds with four workers (1,744 passed, two existing skips). The gate exposed two test fixture bugs: a shared module cache bypassed the Antigravity Memory mock, and the browser-owner fixture polled for startup with a one-second deadline. Mock isolation and an explicit browser readiness handshake preserve the original assertions. Both files passed all 19 focused tests with the original memory cleanup hook and the typed timeout options in place.

# Pi SDK — 2026-12-23

All eight direct Pi and Chord packages, Pi TUI and Telemetry use [1.11.0](https://github.com/earendil-works/pi/releases/tag/v1.11.0).

- [Durable](https://github.com/earendil-works/pi/blob/v1.11.0/packages/durable/CHANGELOG.md): `Conversation.abort()` returns `{ withdrawn }` instead of `void`. Main Stop ignores the return value; queued reports keep their `onAbort: "keep"` policy. SQLite schema 3, `pi.live` v4, generation v3, tool v5 and Code Mode journal format v3 match 1.10. A disposable SQLite upgrade resumed a script across two crashes with one shell effect, its original image receipt and one committed store update. Timed scripts need the full Code Mode extension to park; Batty registers the tool with its own deadline, store and filtered discovery.
- [Coding agent](https://github.com/earendil-works/pi/blob/v1.11.0/packages/coding-agent/CHANGELOG.md): leading `@` and Unicode spaces are literal file names. Image notes include the path. On shutdown, `ModelRuntime.dispose()` stops catalog refreshes and drains pending credential writes. [Pi AI](https://github.com/earendil-works/pi/blob/v1.11.0/packages/ai/CHANGELOG.md) adds Claude 5.6 and Gemini Helium; its Codex Responses adapter still needs sequence deduplication. See [SDK patches](../patches/README.md).
- [Chord](https://github.com/earendil-works/pi/blob/v1.11.0/packages/chord/CHANGELOG.md) store format 4 is incompatible with older versions. Batty uses Chord contexts, JSON and deltas, not its store.

# Dependency review — 2026-12-21

Reviewed direct and development dependencies, the pnpm catalogs, maintained-major overrides and the package manager. The 24-hour cutoff is December 20 at 09:00 UTC. DOMPurify 3.5.2, vue-tsc 3.4.4 and Minimatch 11.0.20 are on release-age hold.

| Package                                       | Update                                                                             |
| --------------------------------------------- | ---------------------------------------------------------------------------------- |
| Fastify; Cookie; ws                           | 5.12.9 → 5.12.10; 11.1.5 → 11.1.6; 8.23.2 → 8.23.4                                 |
| WebAuthn server; Croner                       | 14.2.0 → 14.2.1; 11.1.0 → 11.2.0                                                   |
| Lucide Vue; OddBird; Pierre Trees             | 1.91.0 → 1.94.0; 0.10.2 → 0.11.0; 1.3.0 → 1.4.0                                    |
| Highlight.js; Marked; jsdom; TypeBox          | 11.12.0 → 11.13.0; 18.4.1 → 18.4.2; 31.2.0 → 31.3.0; 1.4.9 → 1.4.10                |
| Pinia; Virtua; Vue and compiler; Vue Router   | 4.1.0 → 4.1.1; 0.56.0 → 0.56.1; 3.5.47 → 3.5.48; 5.7.1 → 5.7.6                     |
| Vue plugin; vue-tsc; Vite Plus and Core; pnpm | 6.1.1 → 6.1.2; 3.4.1 → 3.4.3; 1.10.0/8.4.2000 → 1.11.1/8.4.4001; 12.29.0 → 12.30.1 |
| brace-expansion 5; minimatch 11; semver 6/7   | 5.1.4 → 5.1.6; 11.0.13 → 11.0.19; patched 6.3.2 and 7.8.6                          |

[Fastify](https://github.com/fastify/fastify/releases/tag/v5.12.10) and [ws](https://github.com/websockets/ws/releases/tag/8.23.4) carry security fixes; direct and Fastify WebSockets share the patched version. Cookie rounds fractional lifetimes; Batty uses whole seconds. WebAuthn's new attestation support is not used. [Croner 11.2](https://github.com/Hexagon/croner/releases/tag/11.2.0) changes named job lifecycle, validation and scheduling internals; Batty owns its timers and uses Croner for parsing and next occurrences. [jsdom 31.3](https://github.com/jsdom/jsdom/releases/tag/v31.3.0) removes unused XPath constructors. Vue Router's breaking changes are confined to its experimental query API. Vue Router's bundled migration skill is not registered or approved for Batty. All 12,530 occurrences of the enabled cron expressions matched over a year across both DST transitions. No application API or stored schedule changes were required.

[Vite Plus 1.11.1](https://github.com/voidzero-dev/vite-plus/releases/tag/v1.11.1) pairs with Core 8.4.4001 and keeps Vitest 5.1.2. Stock TypeScript stays at 6.0.3: vue-tsc 3.4.3 still resolves `typescript/lib/tsc`, which stock 7.1.2 does not export. Pi/Chord remain 1.10.0 and Workbox 7.4.1. pnpm retains lockfile format 9.0. The maintained-major [semver overrides](https://github.com/advisories/GHSA-rfgr-cjwv-66j6) patch Pi's exact 7.8.5 dependency and the development chains within their respective majors.

[Patchright 1.66.1](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright/releases/tag/v1.66.1) rebases on [Playwright 1.66.1](https://github.com/microsoft/playwright/releases/tag/v1.66.1). Published and installed browser manifests match; test Chromium is 161.0.8219.4/r1260. Installed and running Chrome match the latest official [Linux Stable 159.0.8154.112](https://chromereleases.googleblog.com/2026/12/stable-channel-update-for-desktop_01147941507.html). The nightly system update already applied it; no Chrome restart was required in this review.

The standalone [Antigravity CLI](https://antigravity.google/docs/cli/commands/changelog/) moved from 1.6.0 to 1.6.1. The release fixes the working directory on ACP resume and improves teardown for dropped HTTP/2 MCP sessions. Portable plugin hooks and interactive media-only turns do not replace Batty's adapter. Service-user usage and ACP startup/resume passed. An offline Batty fixture confirmed all seven input parts and both images on Neon and Hydrogen. Native Gemini carried the exact MCP image in a single invocation and retained it on resume, but the same reply lost part of its 128 KB text and omitted structured content. ACP did not honor the MCP timeout setting in the probe. Retain the image handoff, output paging and exactly-once continuation: the image probe did not measure cache reuse or prove equivalent delivery through Batty's browser and keeper across model routes.

The initial gate exposed existing SQLite migration-test timeouts on the VPS's disk-backed `/var/tmp`; the unchanged baseline reproduced them. The file-backed migration and process-crash fixtures use `/tmp` on Linux. Browser fixtures retain their existing filesystem and test deadlines are unchanged.

Validation against `773c775` (non-documentation diff SHA-256 `91f5af308aca67c6309529ae950012e78b8c2c9287fe499d14b7a0a42236409d`): independent Sol review, frozen install and peer checks passed. The production audit is clean; five moderate advisories remain in development-only Glob and Minimatch chains. The parallel release gate passed in 284 seconds: `pnpm check`, `pnpm test --maxWorkers=4` (282 files, 1,667 passed, two existing skips), both Linux deploy regression scripts, `pnpm build`, and packaged startup, offline and maintenance verification. The system Chrome isolation smoke passed.

# Antigravity CLI review — 2026-12-18

The VPS uses [Antigravity CLI 1.6.0](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.6.0). The [1.5.31](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.31) model selection changes respect explicit reasoning levels; [1.5.32](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.32) fixes ACP session listing and media validation. The 1.6.0 shared CLI server defaults to off and is not part of Batty's ACP launch.

The authenticated ACP catalog advertises Gemini Helium as `antigravity/gemini-helium` with `low`, `medium`, `high` and `xhigh`. The existing model picker discovers it without a model table change. The staged binary retained the catalog and usage response, and Batty's ACP adapter resumed a synthetic 1.5.30 session and completed a Helium/low turn. The 38 focused ACP, settings, usage and keeper tests passed. The five-minute watchdog is unchanged.

# Dependency review — 2026-12-14

Reviewed the direct and development dependencies, catalogs, maintained-major overrides and pnpm against npm. The 24-hour cutoff is December 13 at 09:00 UTC. jsdom 31.3.0 was not eligible at that cutoff; jsdom 31.2.0 is selected.

| Package                                       | Update                                                              |
| --------------------------------------------- | ------------------------------------------------------------------- |
| Fastify; multipart; ws                        | 5.12.8 → 5.12.9; 10.1.9 → 10.1.10; 8.23.1 → 8.23.2                  |
| Source Sans 3; Lucide Vue; Pierre Diffs/Trees | 5.3.1 → 5.3.2; 1.88.0 → 1.91.0; 1.7.2 → 1.7.3; 1.1.1 → 1.3.0        |
| WebAuthn browser/server                       | 14.0.0/14.1.0 → 14.2.0                                              |
| jsdom; Marked; TypeBox; unpdf                 | 31.0.1 → 31.2.0; 18.4.0 → 18.4.1; 1.4.8 → 1.4.9; 2.2.3 → 3.1.0      |
| Vue Router; vue-tsc; Node types; tsx          | 5.6.1 → 5.7.1; 3.3.14 → 3.4.1; 26.6.11 → 26.6.12; 4.23.15 → 4.23.16 |
| Vite Plus; aliased Core; pnpm                 | 1.9.0 → 1.10.0; 8.4.0 → 8.4.2000; 12.26.0 → 12.29.0                 |
| PostCSS; brace-expansion 5; minimatch 11      | 8.5.34 → 8.5.35; 5.1.2 → 5.1.4; 11.0.10 → 11.0.13                   |

[`ws` 8.23.2](https://github.com/websockets/ws/releases/tag/8.23.2) fixes retained receive buffers and a receiver crash. The lockfile uses it for both the direct dependency and Fastify's WebSocket listener. [unpdf 3](https://github.com/unjs/unpdf/compare/v2.2.3...v3.1.0) removes unused viewer-layer exports; Batty's isolated PDF text worker keeps the same document, text and cleanup calls. [Fastify 5.12.9](https://github.com/fastify/fastify/releases/tag/v5.12.9) fixes request lifecycle and schema security issues; Batty does not enable the affected handler timeout. [Multipart](https://github.com/fastify/fastify-multipart/releases/tag/v10.1.10) restricts temporary upload file permissions; Batty streams uploads. [WebAuthn 14.2](https://github.com/MasterKale/SimpleWebAuthn/releases/tag/v14.2.0) adds ES384 and stricter verification. Batty uses top-level RP registration with no attestation; existing credentials require no migration. [Vite Plus 1.10](https://github.com/voidzero-dev/vite-plus/releases/tag/v1.10.0) changes plugin config hooks without changing Batty's direct configuration. pnpm retains the catalog and lockfile formats. Vue, its compiler and Workbox are unchanged. `vue-tsc` 3.4.1 checks SFC templates with stock TypeScript 6.0.3; stock 7.0.2 does not expose the checker entry point and remains held. All Pi/Chord packages remain at 1.10.0; no durable state migration is crossed.

[Patchright 1.66.0](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright/releases/tag/v1.66.0) and [Playwright Core 1.66.0](https://github.com/microsoft/playwright/releases/tag/v1.66.0) have matching integrity-verified published and installed browser manifests. The isolated test build is Chromium 160.0.8195.19/r1259. Patchright uses an options object for the execution world; Batty's explicit main-world operations retain that behavior. [Upstream CDP detach handling](https://github.com/microsoft/playwright/pull/43674) replaces the local context-less service worker patch; the reconnect regression stays. Installed and running Chrome match [Linux Stable 159.0.8154.58](https://chromereleases.googleblog.com/2026/12/stable-channel-update-for-desktop_01009249016.html) and the nightly update receipt, so no Chrome update or browser restart is required.

The [Antigravity CLI](https://antigravity.google/docs/cli/commands/changelog/) moved from 1.5.25 to 1.5.30. The [ACP](https://antigravity.google/docs/cli/acp/) integration uses the [1.5.26 eager loading option](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.26) only for MCP servers attached to the session. That keeps individual tool names visible to Batty's allowlist instead of approving Antigravity's generic MCP dispatcher. The [1.5.28 usage response](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.28) omits unknown quota balances; Batty displays those balances as unknown. ACP resumed a synthetic 1.5.25 session on 1.5.30 and ran synthetic tools through the existing policy. Keep image handoff, output paging and exactly-once continuation: the probes do not establish native delivery of complete structured tool results, equivalent image/cache behavior or a configurable deadline in ACP.

The production audit is clean. Five existing moderate advisories remain in development-only Glob and Minimatch chains where patched releases cross the upstream dependency majors.

Validation on `d79ec36` (non-documentation diff SHA-256 `cb02107f07b61e8a87e8e3f49d4359a5df2cd5634f7d453ecd09629ae304c9aa`): independent Sol review, frozen install and peer checks passed. The full gate passed in 248 seconds: `pnpm check`, `pnpm test --maxWorkers=4` (261 files, 1,429 passed, two existing skips), both Linux deploy regression scripts, `pnpm build`, and packaged startup, offline and maintenance verification. The system Chrome smoke passed with sandbox, H.264, upload and download. The packaged AGY paging fixture passed on 1.5.30 with four continuation pages and exactly one durable result per original tool.

# Pi dependency review — 2026-12-12

All eight direct Pi and Chord packages plus TUI and Telemetry use [1.10.0](https://github.com/earendil-works/pi/releases/tag/v1.10.0).

- [Durable](https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/CHANGELOG.md) migrates active `pi.tool` v4 tasks to v5 with optional namespace and resolved-name fields. SQLite schema 3 and `pi.live` v4 are unchanged. Finish running Code Mode v2 scripts before restarting: [v3](https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/src/codemode/codemode.ts#L400-L447) cannot replay their uncommitted journals.
- [Code Mode](https://github.com/earendil-works/pi/blob/v1.10.0/packages/codemode/CHANGELOG.md) resolves segmented tool names regardless of case. Durable can park calls to pending namespaces; waiting for a named `api()` lookup is a [CLI extension feature](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/src/extensions/codemode/execute.ts). Batty resolves MCP through the conversation's filtered registry before launching the script, including its initial `ALL_TOOLS` list. Neither the CLI's `reachesTools` change nor Chord's plugin build restrictions affect this path.
- [Pi AI](https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/CHANGELOG.md) includes GPT-6.3 Astra on OpenAI and Codex. The configured Codex effort list exposes low through max rather than offering minimal as an alias for low.

# Pi dependency review — 2026-12-11

All eight direct Pi and Chord packages and the indirect TUI and Telemetry packages use the official [Pi 1.9.1 release](https://github.com/earendil-works/pi/releases/tag/v1.9.1).

- [Durable](https://github.com/earendil-works/pi/blob/v1.9.1/packages/durable/CHANGELOG.md) adds optional fuzzy file-search and per-tool Code Mode namespaces, and accepts any non-empty key for untagged prompt sections. Batty's existing tool discovery and filesystem integration are unchanged. The local patches retain their behavior and the replay policy declaration is rebased onto the new tool type. SQLite schema 3, `pi.live` version 4, and task checkpoint versions are unchanged; there is no data migration from 1.9.0.
- [MCP](https://github.com/earendil-works/pi/blob/v1.9.1/packages/mcp/CHANGELOG.md) fixes stdio close hanging when a launcher leaves a child holding the output open and improves Windows process-tree cleanup. The coding agent's prompt, Radius and export changes only affect standalone sessions, not Batty's native Durable turns. The [Chord](https://github.com/earendil-works/pi/blob/v1.9.1/packages/chord/CHANGELOG.md) web bundle breaking change does not apply to Batty's client.

# Pi dependency review — 2026-12-09

All eight direct Pi and Chord packages and the indirect TUI and Telemetry packages use the official [Pi 1.9.0 release](https://github.com/earendil-works/pi/releases/tag/v1.9.0).

- [Durable](https://github.com/earendil-works/pi/blob/v1.9.0/packages/durable/CHANGELOG.md) sends incremental system and tool changes without resending reordered sections. Its `pi.live` version 4 adds the start of retry backoff; SQLite schema 3 and the generation and tool checkpoints are unchanged. Batty's external-turn and compaction patches are applied to this release.
- Batty's receipt-backed CodeMode uses [Pi's `api()` discovery](https://github.com/earendil-works/pi/blob/v1.9.0/packages/codemode/CHANGELOG.md) and lists MCP namespaces without opening connections during prompt preparation. Hidden MCP tools remain unavailable and existing script helpers retain their behavior. [MCP 1.9](https://github.com/earendil-works/pi/blob/v1.9.0/packages/mcp/CHANGELOG.md) fixes stdio process-group cleanup and malformed OAuth callback requests. The direct-tool schema fix does not change Batty's MCP exposure.
- The standalone CLI's Google AI Ultra login and model picker changes do not configure Batty's providers. Batty keeps its existing Antigravity authentication. [Pi AI](https://github.com/earendil-works/pi/blob/v1.9.0/packages/ai/CHANGELOG.md) adds opt-in Ultra registration and optional model labels and ranks. [Chord's](https://github.com/earendil-works/pi/blob/v1.9.0/packages/chord/CHANGELOG.md) plugin layout and link protocol are not used by Batty's worker transport. The storage and state APIs compile without changes.
- [Patchright 1.65.2](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright/releases/tag/v1.65.2) tracks [Playwright 1.65.2](https://github.com/microsoft/playwright/releases/tag/v1.65.2) and is inside the 24-hour age hold. Patchright 1.64.3 and Playwright Core 1.64.1 still match Chromium r1248. Installed Chrome matches [Linux Stable 159.0.8154.58](https://chromereleases.googleblog.com/2026/12/stable-channel-update-for-desktop_01009249016.html).

# Dependency review — 2026-12-07

Reviewed direct npm dependencies, both catalog entries, maintained-major overrides and the package manager. The 24-hour cutoff is December 6 at 09:00 UTC; the configured exceptions are unchanged.

| Package                                     | Update                                                         |
| ------------------------------------------- | -------------------------------------------------------------- |
| Fastify WebSocket; Lucide Vue; Pierre Trees | 11.3.7 → 11.3.8; 1.84.0 → 1.88.0; 1.0.0 → 1.1.1                |
| Croner; DOMPurify; Marked; TypeBox          | 11.0.1 → 11.1.0; 3.5.0 → 3.5.1; 18.3.0 → 18.4.0; 1.4.7 → 1.4.8 |
| Vue/compiler; Vue Router; Vite Vue plugin   | 3.5.46 → 3.5.47; 5.5.3 → 5.6.1; 6.0.11 → 6.1.1                 |
| Vite Plus; aliased Core; pnpm               | 1.8.0 → 1.9.0; 8.3.8001 → 8.4.0; 12.24.0 → 12.26.0             |
| serialize-javascript; brace-expansion 5     | 7.1.4 → 7.1.5; 5.1.0 → 5.1.2                                   |
| minimatch 11; Terser 5                      | 11.0.9 → 11.0.10; 5.51.2 → 5.51.4                              |

Fastify's WS injector sends the version as a string; the real loopback coverage remains. Croner changes some day-list and date-string interpretation, but Batty's unnamed jobs use fresh options and pass Date instances to `nextRun`. DOMPurify hardens in-place and DOM-root sanitization; Batty uses its string overload. Marked's generic output types preserve normal string rendering. TypeBox's URL-format fast path is not used directly. Trees uses native ellipsis and speeds the existing batch API; all 47 Lucide imports remain available. Vue Router's Colada and file-based route changes do not affect Batty's handwritten router. The Vue plugin applies Vite's filesystem rules to SFC source imports; Batty has no external SFC source blocks. The Vite Plus formatter reformats two tests without changing assertions. pnpm's stable releases retain the catalog and lockfile format.

Two maintained-major overrides close [minimatch cache poisoning](https://github.com/advisories/GHSA-3924-r96c-gp9w) and [Terser source-map disclosure](https://github.com/advisories/GHSA-6jpm-p5cq-9q44). The production audit is clean. Five moderate dev-only advisories remain on older Glob and Minimatch majors used by Workbox and test tooling; they need major upgrades in those dependency chains. Workbox remains 7.4.1. `brace-expansion` 5.1.3/5.1.4 and Source Sans 3 5.3.2 are on the release-age hold. Terser 5.51.4 also removes an accidentally shipped source map.

All Pi/Chord packages remain on stable 1.8.0; no durable schema, session, queue, compaction, provider or local patch migration is crossed. Vite Plus Core 8.4.0 declares vue-tsc peers on 3.2/3.3, so keep 3.3.14; 3.4.1 also fails the age cutoff. Stock TypeScript 7.0.2 does not expose the legacy compiler entry point used by vue-tsc 3.4, so TypeScript stays on 6.0.3. pnpm 12.27.0 is a Next-channel release.

Sources: [WebSocket](https://github.com/fastify/fastify-websocket/releases/tag/v11.3.8) · [Croner](https://github.com/Hexagon/croner/releases/tag/11.1.0) · [DOMPurify](https://github.com/cure53/DOMPurify/releases/tag/3.5.1) · [Marked](https://github.com/markedjs/marked/releases/tag/v18.4.0) · [TypeBox](https://github.com/sinclairzx81/typebox/blob/1.4.8/changelog/1.4.0.md) · [Lucide](https://github.com/lucide-icons/lucide/compare/1.84.0...1.88.0) · [Trees](https://github.com/pierrecomputer/pierre/blob/main/packages/trees/CHANGELOG.md) · [Vue](https://github.com/vuejs/core/releases/tag/v3.5.47) · [Vue Router](https://github.com/vuejs/router/compare/v5.5.3...v5.6.1) · [Vite Vue plugin](https://github.com/vitejs/vite-plugin-vue/compare/plugin-vue@6.0.11...plugin-vue@6.1.1) · [Vite Plus](https://github.com/voidzero-dev/vite-plus/releases/tag/v1.9.0) · [pnpm](https://github.com/pnpm/pnpm/compare/v12.24.0...v12.26.0) · [serialize-javascript](https://github.com/yahoo/serialize-javascript/releases/tag/v7.1.5) · [brace-expansion](https://github.com/juliangruber/brace-expansion/compare/v5.1.0...v5.1.2).

Patchright 1.64.3 uses upstream Playwright 1.64.1. The integrity-checked package manifests and installed manifests are byte-identical (Chromium 156.0.8078.4/r1248); Playwright 1.65.2 selects r1255 and is not the matching driver. The isolated test browser is prepared. Installed and running Chrome match [Linux Stable 158.0.8127.107](https://chromereleases.googleblog.com/2026/12/stable-channel-update-for-desktop.html); no Chrome package update or browser restart is needed.

The standalone [Antigravity CLI](https://antigravity.google/docs/cli/commands/changelog/) moved from 1.5.22 to 1.5.25 after reviewing all three crossed releases. ACP resumed a synthetic 1.5.22 session; usage verification passed as the service user. The Batty ACP bridge delivered one synthetic image natively in one tool execution, preserving session context; the follow-up reported 1,435 cached tokens. Keep the image handoff: the native probe did not cover large or multiple images or compare cache reuse with the handoff. The packaged browser fixture passed with the handoff. A 40 KB MCP reply lost data without paging, and ACP still expired a tool call around 180 seconds despite the native MCP timeout setting. Keep result paging and exactly-once continuation.

Validation on base `309c07a` (non-docs diff SHA-256 `aefb97599842e57d9da49dd43ad7b64ceca7ed7d458ffc9ac9e4816623fb9237`): frozen install, peer check and production audit passed. Parallel gate passed in 233 seconds: `pnpm check` (11 warnings), `pnpm test --maxWorkers=4` (258 files, 1,388 passed, 2 skipped), both Linux deploy regression scripts and `pnpm build`, followed by packaged startup, offline and maintenance verification.

# Pi dependency review — 2026-12-03

All eight direct Pi and Chord packages and the indirect TUI and Telemetry packages use **1.8.0**, the [current stable Pi release](https://github.com/earendil-works/pi/releases/tag/v1.8.0). Durable brings in [pi-images 0.1.1](https://github.com/earendil-works/pi-images/releases/tag/v0.1.1) as an optional processor in the SDK; Batty keeps its existing image handling.

- [Durable](https://github.com/earendil-works/pi/blob/v1.8.0/packages/durable/CHANGELOG.md) migrates SQLite to schema 3. `pi.tool` v4 and `pi.generation` v3 are unchanged. The local external-turn and memory/compaction patch applies without behavioral changes. The deployment check reads the installed schema; archive-only Codemode receipt maintenance remains schema 2. See [schema and recovery](operations.md#durable-schema-and-recovery) before activation.
- [Codemode](https://github.com/earendil-works/pi/blob/v1.8.0/packages/codemode/CHANGELOG.md) allows local `tools` and `console` bindings. Batty keeps native nested task receipts and its existing rule that intercepted tool adapters cannot report a park as completion. The Durable truncation warning is in Pi's own Codemode wrapper, which Batty doesn't use.
- [Pi AI](https://github.com/earendil-works/pi/blob/v1.8.0/packages/ai/CHANGELOG.md) fixes Codex WebSocket continuation and native provider signatures/retry handling. The renamed OpenRouter image API, [Coding Agent](https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/CHANGELOG.md) session-directory changes and Chord's [link protocol and plugin APIs](https://github.com/earendil-works/pi/blob/v1.8.0/packages/chord/CHANGELOG.md) are not used by Batty. [MCP](https://github.com/earendil-works/pi/blob/v1.8.0/packages/mcp/CHANGELOG.md) adds the stateless protocol for compatible servers. [TUI](https://github.com/earendil-works/pi/blob/v1.8.0/packages/tui/CHANGELOG.md) fixes terminal input/rendering. [Agent Core](https://github.com/earendil-works/pi/blob/v1.8.0/packages/agent/CHANGELOG.md), [Schema](https://github.com/earendil-works/pi/blob/v1.8.0/packages/schema/CHANGELOG.md) and [Telemetry](https://github.com/earendil-works/pi/blob/v1.8.0/packages/telemetry/CHANGELOG.md) have no additional release entries.
- Pi's security updates include `cross-spawn` 7.1.2 and `minimatch` 11.0.9. The lock refresh shares these versions with consumers on the same major and takes [glob 14.0.7](https://github.com/isaacs/node-glob/compare/v14.0.4...v14.0.7) and [13.0.7](https://github.com/isaacs/node-glob/compare/v13.0.6...v13.0.7), covering [ignore-pattern expansion](https://github.com/advisories/GHSA-qxr8-q827-836c) in glob 14 and abort handling. Production audit is clean.
- [Pi #12614](https://github.com/earendil-works/pi/pull/12614) is an unmerged direct Google OAuth proposal, not an AGY ACP runner. The Batty keeper and the image/large-result handoff stay in place. The separate AGY CLI is 1.5.22; stable 1.5.23 adds ACP session forking but does not replace the keeper or change the contract used by this upgrade. Patchright 1.64.3 and Playwright Core 1.64.1 still share Chromium r1248; Playwright 1.65.2 does not. Installed and running Chrome match [Linux Stable 158.0.8127.107](https://chromereleases.googleblog.com/2026/12/stable-channel-update-for-desktop.html).

# Dependency review — 2026-11-30

Checked 72 npm pins and maintained-major entries against the registry, including the catalogs, overrides, patched targets and pnpm. The 24-hour cutoff is November 29 at 09:00 UTC; exclusions are unchanged. pnpm 12.25.0/12.25.1 and brace-expansion 5.1.1/5.1.2 are on the release-age hold.

| Package                                          | Update                                                |
| ------------------------------------------------ | ----------------------------------------------------- |
| Pi and Chord (eight packages)                    | 1.6.0 → 1.7.0                                         |
| Fastify Static; Lucide Vue; Pierre Diffs         | 10.1.12 → 11.0.0; 1.77.0 → 1.84.0; 1.6.4 → 1.7.2      |
| DOMPurify; Marked; Sharp                         | 3.4.18 → 3.5.0; 18.2.1 → 18.3.0; 0.35.5 → 0.35.6      |
| unpdf; Virtua; Vue Router                        | 2.2.1 → 2.2.3; 0.55.0 → 0.56.0; 5.5.1 → 5.5.3         |
| ws; Node types                                   | 8.23.0 → 8.23.1; 26.6.6 → 26.6.11                     |
| Vite Plus; aliased Core; pnpm                    | 1.7.0 → 1.8.0; 8.3.8000 → 8.3.8001; 12.22.0 → 12.24.0 |
| fast-uri 4; PostCSS; brace-expansion 5 overrides | 4.2.3 → 4.2.4; 8.5.33 → 8.5.34; 5.0.13 → 5.1.0        |

**Pi Durable migration:** Transactional queue submissions use `admit`; codemode checks tagged park results, and the compaction hook returns a tagged decline. The existing context-projection and retention patch applies unchanged. Chord's v2 wire protocol is incompatible with v1 but is unused by Batty. A disposable SQLite smoke ran 1.6.0 → 1.7.0 → 1.6.0 across three processes: transcript and compaction head were preserved and parked tools and queued follow-ups completed exactly once in both directions. Schema and integrity checks passed. [Pi release](https://github.com/earendil-works/pi/releases/tag/v1.7.0) · [Durable changelog](https://github.com/earendil-works/pi/blob/v1.7.0/packages/durable/CHANGELOG.md) · [Chord changelog](https://github.com/earendil-works/pi/blob/v1.7.0/packages/chord/CHANGELOG.md).

**WebSocket and static serving:** ws validates the exact version string. Successful handshake tests connect over loopback instead of Fastify's synthetic injector, which passes a number. Fastify Static defaults to ignoring dotfiles; Batty serves none. [ws](https://github.com/websockets/ws/releases/tag/8.23.1) · [Fastify Static](https://github.com/fastify/fastify-static/releases/tag/v11.0.0).

Pierre Diffs changes low-level renderers that Batty does not use and clips very long lines by default. DOMPurify carries security fixes; Marked improves parsing, Sharp updates libvips, and unpdf keeps PDF polyfills local. Virtua's Vue implementation is unchanged. Vue Router fixes initial Node ESM navigation and removes an unused experimental type. The other override changes cover host validation, CSS parsing and a new default export; the existing overrides stay in force. [Lucide](https://github.com/lucide-icons/lucide/compare/1.77.0...1.84.0) · [Pierre](https://github.com/pierrecomputer/pierre/compare/diffs-v1.6.4...diffs-v1.7.2) · [DOMPurify](https://github.com/cure53/DOMPurify/releases/tag/3.5.0) · [Marked](https://github.com/markedjs/marked/releases/tag/v18.3.0) · [Sharp](https://sharp.pixelplumbing.com/changelog/v0.35.6/) · [unpdf](https://github.com/unjs/unpdf/compare/v2.2.1...v2.2.3) · [Virtua](https://github.com/inokawa/virtua/releases/tag/0.56.0) · [Vue Router](https://github.com/vuejs/router/compare/v5.5.1...v5.5.3) · [Node types](https://github.com/DefinitelyTyped/DefinitelyTyped/commits/master/types/node) · [fast-uri](https://github.com/fastify/fast-uri/releases/tag/v4.2.4) · [PostCSS](https://github.com/postcss/postcss/blob/8.5.34/CHANGELOG.md) · [brace-expansion](https://github.com/juliangruber/brace-expansion/compare/v5.0.13...v5.1.0).

Vite Plus bundles Vitest 5.1.1 and updated tsrs diagnostics; the pnpm updates harden installation and preserve Batty's catalog and lockfile format. Vue/compiler 3.5.46, vue-tsc 3.3.14 and TypeScript 6.0.3 remain aligned: stock TypeScript 7.0.2 still requires a bridge. Workbox remains 7.4.1. [Vite Plus](https://github.com/voidzero-dev/vite-plus/releases/tag/v1.8.0) · [pnpm 12.23](https://pnpm.io/blog/releases/12.23.0) · [pnpm 12.24](https://pnpm.io/blog/releases/12.24.0) · [Vue bridge](https://github.com/vuejs/language-tools/pull/6129).

Patchright 1.64.3 and Playwright Core 1.64.1 have identical manifests (Chromium r1248); standalone Playwright 1.65.1 has different revisions. Both isolated executables were prepared. Installed and running Chrome 158.0.8127.88 matches [Google Linux Stable](https://chromereleases.googleblog.com/2026/11/stable-channel-update-for-desktop_01734282054.html); no Chrome update or browser restart is needed. [Patchright provenance](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright/actions/runs/41527391957) · [Playwright](https://github.com/microsoft/playwright/releases/tag/v1.65.1).

Validation on base `5d8c06a`: independent Sol review approved; frozen install, peer checks, production audit and Pi storage round trip passed. The parallel gate passed in 191 seconds: `pnpm check`, `pnpm test --maxWorkers=4` (246 files, 1,298 passed, 2 skipped), `pnpm build`, both deployment regression scripts, and packaged startup, offline and maintenance verification. The initial gate exposed the WebSocket injector mismatch; the focused workspace fixture also passed without a deadline change.

# Dependency review — 2026-11-23

Checked 72 npm pin and maintained-major entries, including both catalog entries, both patched-package targets and pnpm. The 24-hour cutoff is November 22 at 09:00 UTC; the configured exceptions are unchanged.

| Package                      | Update                             |
| ---------------------------- | ---------------------------------- |
| Fastify multipart; static    | 10.1.8 → 10.1.9; 10.1.11 → 10.1.12 |
| Lucide Vue; Marked           | 1.73.0 → 1.77.0; 18.2.0 → 18.2.1   |
| Virtua; Vue/compiler         | 0.54.2 → 0.55.0; 3.5.45 → 3.5.46   |
| Vite Plus; aliased Vite Core | 1.6.0 → 1.7.0; 1.6.0 → 8.3.8000    |
| find-my-way 9 override; pnpm | 9.10.0 → 9.10.2; 12.21.0 → 12.22.0 |

Vite Plus publishes its Core with a Vite-compatible version. The catalog uses Core 8.3.8000 and drops the broad Vite peer exception; `pnpm peers check` passes. Vite Plus bundles tsrs in place of tsgolint, but Vue SFC type checking still runs through `vue-tsc` 3.3.14 with stock TypeScript 6.0.3. Stable TS 7.0.2 still requires a compiler bridge for Vue. Vite's CSS entry restriction and the `pack.envPrefix` fix do not affect Batty's configuration.

Multipart hardens `saveRequestFiles`; Batty streams `request.parts`. Static fixes denied dot-directory listings; Batty does not enable listings. The router patch fixes path matching and lookup normalization within Fastify's supported range. Vue fixes scoped compiler types, transitions and Teleport/Suspense. Virtua changes scroll anchoring and offsets without replacing Batty's Vue Virtualizer API. Marked fixes parser correctness and performance; Lucide's rename and metadata updates require no icon changes. pnpm 12.22 fixes policy revalidation after registry changes; the lockfile format and patches are unchanged. The maintained overrides remain in place.

Pi/Chord remain aligned at **1.6.0**; no SDK, durable storage, transcript, queue, event, compaction or provider migration is crossed. Workbox remains **7.4.1**. Patchright **1.64.3** still uses Playwright Core **1.64.1**, with identical browser manifests (Chromium revision 1248); newer Playwright **1.65.1** has different revisions. Installed and running Linux Chrome **158.0.8127.36** matches Google's current Stable package. No Chrome update or browser restart is needed.

Release-age holds: Lucide 1.78.0, Pierre Diffs 1.7.0/1.7.1, DOMPurify 3.5.0 and pnpm 12.23.0. DOMPurify 3.5.0 contains security fixes and has no configured exception.

Sources: [multipart](https://github.com/fastify/fastify-multipart/compare/v10.1.8...v10.1.9), [static](https://github.com/fastify/fastify-static/releases/tag/v10.1.12), [Lucide 1.74–1.77](https://github.com/lucide-icons/lucide/compare/1.73.0...1.77.0), [Marked](https://github.com/markedjs/marked/releases/tag/v18.2.1), [Virtua](https://github.com/inokawa/virtua/releases/tag/0.55.0), [Vue](https://github.com/vuejs/core/blob/v3.5.46/CHANGELOG.md), [Vite Plus and bundled tools](https://github.com/voidzero-dev/vite-plus/releases/tag/v1.7.0), [find-my-way 9.10.1](https://github.com/delvedor/find-my-way/releases/tag/v9.10.1) and [9.10.2](https://github.com/delvedor/find-my-way/releases/tag/v9.10.2), [pnpm](https://github.com/pnpm/pnpm/releases/tag/v12.22.0), [DOMPurify](https://github.com/cure53/DOMPurify/releases/tag/3.5.0), [Chrome Stable](https://chromereleases.googleblog.com/2026/11/stable-channel-update-for-desktop_01699533288.html).

Validation: independent Sol review approved. Frozen installation, peer checks, `pnpm check`, `pnpm build`, both Linux deployment regression scripts, packaged startup and offline verification passed. The full gate (`pnpm test --maxWorkers=4`) passed all 236 files: 1,270 tests passed and two skipped in 140 seconds. The worker count was reduced for concurrent host load; test assertions and deadlines are unchanged. Production audit is clean; two existing moderate build-chain advisories require major dependency changes outside this update.

# Pi dependency review — 2026-11-20

All eight pinned Pi/Chord packages move from **1.5.2 to 1.6.0**, the current npm stable release. [Pi 1.6.0](https://github.com/earendil-works/pi/releases/tag/v1.6.0) places the system prompt in the first `developer` input item for Codex OAuth instead of top-level `instructions` ([upstream fix](https://github.com/earendil-works/pi/pull/12319)). User/history roles and session cache keys are unchanged. Existing sessions can see a cold cache because the serialized prefix changed; the new stable prefix is cacheable across turns. Batty's explicitly selected models and prompt assembly are unchanged. GPT-6.2 supports neither `none` nor `minimal` reasoning, and OpenAI may drop replayed reasoning after an earlier prefix changes (for example on compaction), without changing persisted messages.

[Durable 1.6](https://github.com/earendil-works/pi/blob/v1.6.0/packages/durable/CHANGELOG.md) migrates `pi.generation` to version 3 and `pi.tool` to version 4 on recovery. There is no SQLite schema change and Batty's task identities, OptChat entries, cron and worker records need no rewrite. A 1.5 runtime must not open data written by 1.6; use a verified SQLite online backup for disaster rollback, not a binary-only downgrade. Rollback from a backup discards later commits. The existing install-time context-projection and recent-work retention patch is rebased because neither behavior is upstream.

The Codemode adapters preserve nested receipts and result envelopes while supporting the new nonblocking nested-call handle. Existing synthetic adapters cannot park their intercepted tool calls. Batty does not use the changed Chord worker/telemetry APIs, Coding Agent terminal rendering or removed Durable namespace options. Agent Core records aborted tool calls; MCP adds a server-summary helper; Codemode and Schema have no separate 1.6 changes. The aligned dependency set also includes the upstream Undici security update.

Browser dependencies are unchanged: Patchright 1.64.3 is stable and pinned to upstream Playwright 1.64.1’s Chromium revision; Playwright Core 1.65.1 is independently newer, not the matching driver. Production Linux uses [Chrome Stable 158.0.8127.36](https://chromereleases.googleblog.com/2026/11/stable-channel-update-for-desktop_01699533288.html).

# Dependency review — 2026-11-16

Checked all direct dependencies, devDependencies, catalogs, overrides and pnpm against npm at 09:00 UTC. Selection uses the 1,440-minute release age and existing exclusions. Registry evidence is recorded in `/var/tmp/batty-dependency-registry-20261116.json`.

## Updates and migration

| Package                            | Version                                           |
| ---------------------------------- | ------------------------------------------------- |
| Eight Pi/Chord packages            | 1.5.0 → 1.5.2                                     |
| Multipart; static                  | 10.1.7 → 10.1.8; 10.1.10 → 10.1.11                |
| Lucide; Trees                      | 1.70.0 → 1.73.0; 1.0.0-beta.6 → 1.0.0             |
| WebAuthn server; Croner            | 14.0.3 → 14.1.0; 11.0.0 → 11.0.1                  |
| DOMPurify; jsdom; Marked           | 3.4.17 → 3.4.18; 31.0.0 → 31.0.1; 18.1.3 → 18.2.0 |
| TypeBox; unpdf; Vue Router         | 1.4.4 → 1.4.7; 2.1.0 → 2.2.1; 5.4.0 → 5.5.1       |
| web-push; ws                       | 3.6.7 → 4.0.0; 8.22.1 → 8.23.0                    |
| Vue plugin; test-utils             | 6.0.10 → 6.0.11; 2.5.1 → 2.6.0                    |
| Vite Plus and aliased Vite catalog | 1.5.0 → 1.6.0                                     |
| PostCSS; brace-expansion overrides | 8.5.32 → 8.5.33; 2.1.7 → 2.1.8; 5.0.12 → 5.0.13   |
| pnpm                               | 12.18.0 → 12.21.0                                 |

**Breaking Chord change:** 1.5.1 switches root exports to v2 and removes v1. Foundation type imports use `/context` and `/json`; Batty does not adopt the unrelated v2 query API. Durable fixes lost scheduler notifications and commit batching, and adds per-conversation compaction settings. Its storage schema, harness, transcript, queue and tool-event contracts remain compatible. Batty's existing projection/system-retention patch is rebased onto 1.5.2's compaction-policy call; neither fix is upstream. Provider changes improve Anthropic threads, retry/cancellation, context budgeting and strict-tool metadata. Existing real storage/restart, compaction/projection, cancellation and provider regressions cover these boundaries.

**Breaking web-push change:** version 4 is native ESM with named exports only. Service, mock and transport-test imports follow that API. Real-package validation generates VAPID keys and encrypted requests without sending notifications; redirect-rejection coverage remains. Stored subscriptions and VAPID credentials are unchanged. Compatible external declarations remain necessary.

**Breaking test-utils behavior:** mount props are shallow-reactive rather than artificially deeply reactive. Existing client tests pass without fixture or product changes. Trees stable preserves the vanilla API and fixes interaction behavior; its own optional React peers and theming 1.0.2 dependency replace both local workarounds. WebAuthn adds optional metadata support and stricter expected-origin/RPID validation; Batty's explicit verification configuration remains supported.

Croner rejects malformed patterns rather than guessing their meaning; regressions cover this and valid day-of-month/day-of-week OR traversal. Its default DST rule is unchanged. unpdf updates bundled PDF.js to 6.5 and sequential high-level extraction; Batty's worker already processes pages sequentially. Vue Router's history, matching and scroll-restoration fixes retain Batty's standard router API. TypeBox inference/reference fixes require no schema conversion.

Vite Plus crosses 1.5.1 and 1.6.0, bundling Vite 8.3.7, Rolldown 1.2.18, Vitest 5.1.0, tsdown 0.23.4, oxlint 1.93.0, tsgolint 7.0.2006 and oxfmt 0.78.0. Its native Vue formatter requires one template-format change. Existing catalog aliases, projects and pack configuration remain. pnpm 12.19–12.21 fix security, peer binding, overrides and frozen installation; the existing YAML lockfile format is retained.

ws fixes Ping/Pong memory-exhaustion DoS; DOMPurify fixes template/clobbering/allow-list handling, multipart sanitizes temporary extensions, and brace-expansion bounds excessive expansion work. PostCSS parser fixes and the remaining rendering/parser/icon patches require no Batty API migration. Maintained-major overrides still prevent parent ranges selecting earlier versions; no other override removal is warranted.

## Retained versions and holds

Patchright **1.64.3** uses upstream Playwright **1.64.1**. Current Playwright **1.65.1** is age-eligible but selects incompatible browser revisions; retain the aligned pair. Fresh integrity-verified tarballs and provenance confirm Patchright's official build at `f14e043`; the existing manifests agree on Chromium **156.0.8078.4/r1248**, Firefox **157.0/r1555**, WebKit **27.2/r2370**. Playwright 1.65.1 selects Chromium r1255/WebKit r2388. No test-browser revision changes are needed.

Chrome Stable installed and running is **157.0.8103.78** (Arch package `157.0.8103.78-1`), matching Google's package metadata. Official Stable notes document 83 security fixes. Running browser executable inodes match the installed executable; no Chrome update or detached-browser restart is required.

Vue/compiler **3.5.45**, vue-tsc **3.3.14**, TypeScript **6.0.3** retained. Stable stock TS7 **7.0.2** still lacks vue-tsc's classic compiler hooks; the official integration requires the separate native bridge. The explicit TS6 hold remains. All six Workbox packages remain **7.4.1**.

Other direct pins checked and retained: cookie 11.1.5, websocket 11.3.7, Source Sans 3 5.3.1, Readability 0.6.0, CSS anchor positioning 0.10.2, Pierre diffs 1.6.4, WebAuthn browser 14.0.0, Fastify 5.12.8, Highlight.js 11.12.0, mime-types 3.0.2, Pinia 4.1.0, persisted-state 4.7.1, Sharp 0.35.5, Turndown/GFM 7.2.5/1.0.2, Virtua 0.54.2; jsdom/Node/Turndown/web-push/ws types 30.0.0/26.6.6/5.0.6/3.6.4/8.18.2, Happy DOM 21.0.4, tsx 4.23.15 and PWA plugin 2.0.0. Overrides retained: fast-uri 3.1.9/4.2.3, Nano ID 3.3.20, serialize-javascript 7.1.4 and find-my-way 9.10.0. **find-my-way 9.10.1** is held until November 16, 09:24 UTC under the review cutoff.

## Official sources

All crossed releases, including intermediates, were reviewed:

- Pi/Chord [1.5.0…1.5.2 source and changelogs](https://github.com/earendil-works/pi/compare/v1.5.0...v1.5.2).
- [Multipart 10.1.8](https://github.com/fastify/fastify-multipart/releases/tag/v10.1.8), [static 10.1.11](https://github.com/fastify/fastify-static/releases/tag/v10.1.11), Lucide [1.71](https://github.com/lucide-icons/lucide/releases/tag/1.71.0), [1.72](https://github.com/lucide-icons/lucide/releases/tag/1.72.0), [1.73](https://github.com/lucide-icons/lucide/releases/tag/1.73.0).
- [Trees changelog](https://github.com/pierrecomputer/pierre/blob/main/packages/trees/CHANGELOG.md), [WebAuthn 14.1](https://github.com/MasterKale/SimpleWebAuthn/releases/tag/v14.1.0), [Croner 11.0.1](https://github.com/Hexagon/croner/releases/tag/11.0.1).
- [DOMPurify 3.4.18](https://github.com/cure53/DOMPurify/releases/tag/3.4.18), [jsdom 31.0.1](https://github.com/jsdom/jsdom/releases/tag/v31.0.1), [Marked 18.2](https://github.com/markedjs/marked/releases/tag/v18.2.0), [TypeBox 1.4 patches](https://github.com/sinclairzx81/typebox/blob/main/changelog/1.4.0.md).
- unpdf [2.2.0](https://github.com/unjs/unpdf/releases/tag/v2.2.0), [2.2.1](https://github.com/unjs/unpdf/releases/tag/v2.2.1); router [5.5.0](https://github.com/vuejs/router/releases/tag/v5.5.0), [5.5.1](https://github.com/vuejs/router/releases/tag/v5.5.1); [web-push 4](https://github.com/web-push-libs/web-push/releases/tag/v4.0.0); ws [8.22.2](https://github.com/websockets/ws/releases/tag/8.22.2), [8.23.0](https://github.com/websockets/ws/releases/tag/8.23.0).
- [Vue plugin changelog](https://github.com/vitejs/vite-plugin-vue/blob/plugin-vue@6.0.11/packages/plugin-vue/CHANGELOG.md), [test-utils tagged source](https://github.com/vuejs/test-utils/compare/v2.5.1...v2.6.0) and npm provenance (`9f2a994558af3d79e0139721ef1ce4f6da3465f7`).
- Vite Plus [1.5.1](https://github.com/voidzero-dev/vite-plus/releases/tag/v1.5.1), [1.6](https://github.com/voidzero-dev/vite-plus/releases/tag/v1.6.0), including linked Vite 8.3.6/8.3.7, Rolldown 1.2.18 (includes crates-only 1.2.17), oxlint 1.92/1.93, oxfmt 0.77/0.78 and tsgolint 7.0.2006 notes.
- pnpm [12.19](https://github.com/pnpm/pnpm/releases/tag/v12.19.0), [12.20](https://github.com/pnpm/pnpm/releases/tag/v12.20.0), [12.21](https://github.com/pnpm/pnpm/releases/tag/v12.21.0); [PostCSS 8.5.33](https://github.com/postcss/postcss/blob/8.5.33/CHANGELOG.md); brace-expansion security/source changes [2.1.8](https://github.com/juliangruber/brace-expansion/compare/v2.1.7...v2.1.8), [5.0.13](https://github.com/juliangruber/brace-expansion/compare/v5.0.12...v5.0.13).
- [Patchright source/provenance](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright/actions/runs/41527391957), Playwright [1.65](https://github.com/microsoft/playwright/releases/tag/v1.65.0), [1.65.1](https://github.com/microsoft/playwright/releases/tag/v1.65.1), [Chrome Stable/security notes](https://chromereleases.googleblog.com/2026/11/stable-channel-update-for-desktop_01744469280.html), [Vue native-bridge integration](https://github.com/vuejs/language-tools/pull/6129).

## Validation

Independent complete Sol review **APPROVE**; scoped Pi/patch review also approved. Source basis: `e1284486e090f52a280a932a6dbb8d343f36960c` plus the uncommitted dependency diff (tracked non-documentation diff SHA-256 `624fcda491e3cd937c1aaaf78bf974b7c70b616c8c0d13805339d17f44656c16`) and the new 1.5.2 patch.

The complete parallel gate took **103.39 seconds**: `pnpm test` finished with **1,173 passed, 4 failed, 2 skipped**; both Linux deployment regression scripts passed (0.44/0.24 seconds). Production build passed, but the chained `node scripts/verify-startup.mjs` failed its health deadline under parallel load (31.57 seconds combined). `pnpm check` found only documentation formatting; formatting is corrected and the check passes with nine warnings.

Failures were diagnosed by file rather than repeating the suite. BrowserPopover's two canvas-revision assertions and SessionTranscript/WorkspaceCodePopover's two fixture-load timeouts pass in focused runs; comparison against a clean frozen-install baseline also passes, and previous UI-release results document the canvas failures before these updates. No dependency-specific cause or justified source fix was established. Focused packaged startup passes for both base paths (9.7 seconds); `node scripts/verify-offline.mjs` passes desktop/mobile and expired-login checks. Frozen installation passes. Focused web-push/Croner tests pass (60 cases), client tests pass (325), and Pi migration/provider regressions pass (75). An initial broad unit run was killed with exit 137; its web-push mock failures were fixed and validated separately.

The complete sequential sharded gate passes: **1,177 passed, 0 failed, 2 skipped**, covering all four test projects. Server/server-mocked ran in three shards; browser ran in four shards with two workers; client ran separately. Every invocation finished within 38 seconds. No assertions, deadlines or source behavior were changed to resolve the original failures. Independent diagnosis found fixture-load and frame-revision deadlines, with unchanged tests passing on both the updated tree and frozen-install baseline; no dependency-specific product defect was established.

Production build, formatting/lint/typecheck (nine warnings), frozen installation, both Linux deployment regressions, packaged startup at `/` and `/batty`, and desktop/mobile offline plus expired-login checks pass when run separately. Fresh independent Sol review approves the complete dependency diff and 1.5.2 patch, including unchanged durable schema/data contracts. Final gate evidence: `/var/tmp/batty-deps-final/`; original failed parallel gate: `/var/tmp/batty-deps-gate/`; baseline diagnostics: `/var/tmp/batty-deps-*.log`.

# Vue type checking — 2026-11-10

`pnpm typecheck` runs `vue-tsc@3.3.14` with stock `typescript@6.0.3`; `pnpm check` runs formatting/lint and that checker once. It covers all 59 Vue SFCs, their templates and component props, plus the existing server/client TypeScript inputs. The generic `*.vue` shim is removed. Negative probes confirmed errors in SFC scripts, template expressions, imported component props and server TypeScript.

TypeScript 7.0.2's CLI does not implement Vue's classic compiler hooks. The supported [native bridge](https://github.com/johnsoncodehk/typescript-native-bridge) replaces the TypeScript package with a patched fork and platform-specific native libraries. On the same source, `vue-tsc` took 25.1 seconds with TS6 versus 4.9 seconds with bridge `6.0.3-bridge.19.tsgo.7.0.2`; both reported the same two existing Vue errors. The previous plain TS7 check took 2.7 seconds but skipped SFC checking. Stock TS6 is selected for the simpler, stable toolchain; the bridge is not installed. Tests do not run an additional type checker.

Reviewed [Vue Language Tools 3.3.14 release notes](https://github.com/vuejs/language-tools/releases/tag/v3.3.14), [Vue's bridge integration](https://github.com/vuejs/language-tools/pull/6129) and [TypeScript 6 release notes](https://devblogs.microsoft.com/typescript/announcing-typescript-6-0/). No compiler-option migration is required. The existing Trees expansion check uses its structural directory-only member for narrowing, and the model UI fixture supplies its required model capabilities.

Validation on the reviewed tree based on `e8cc28b`: `pnpm check` passed in 26.1 seconds. The full parallel suite took 90.5 seconds: 1,096 passed, two existing skips, and one fixture-navigation timeout during cold Vite dependency optimization after the lockfile change. Its focused browser file then passed all nine cases without source changes (19.7 seconds); the complete suite was not repeated. Build, startup, offline and both deployment regression gates passed. Independent Sol review approved.

# Workspace code browsing — 2026-11-09

Added `@pierre/trees@1.0.0-beta.6`, the registry’s current `latest`; Trees has no stable release. Its [vanilla API](https://trees.software/docs#get-started-with-vanilla) mounts directly into Vue-owned hosts. React wrappers are unused, so the package extension marks React peers optional. Trees uses Preact internally. Existing `@pierre/diffs@1.6.4` renders selected files through CodeView.

The scoped Trees → `@pierre/theming@1.0.2` override reuses the existing patch with the same color API and widens its optional Pierre theme peer to support version 2. [Published metadata](https://unpkg.com/@pierre/theming@1.0.2/package.json) and [color module](https://unpkg.com/@pierre/theming@1.0.2/dist/color.js) were checked; no separate patch release notes are published. Batty supplies its own theme variables. `pnpm peers check` passes.

# Dependency review — 2026-11-09

Checked every direct dependency, devDependency, catalog, override and pnpm against npm at 09:00 UTC. Selection honors the 4320-minute age policy (November 6, 09:00 UTC cutoff) and existing exclusions.

## Updates and integration

| Package                               | Version                                                             |
| ------------------------------------- | ------------------------------------------------------------------- |
| Fastify; multipart; static; websocket | 5.12.7 → 5.12.8; 10.1.6 → 10.1.7; 10.1.8 → 10.1.10; 11.3.4 → 11.3.7 |
| Lucide Vue; Pierre diffs              | 1.65.0 → 1.70.0; 1.6.2 → 1.6.4                                      |
| jsdom; Marked; Turndown               | 30.1.3 → 31.0.0; 18.1.2 → 18.1.3; 7.2.4 → 7.2.5                     |
| TypeBox; Virtua                       | 1.4.3 → 1.4.4; 0.54.0 → 0.54.2                                      |
| Vue/compiler                          | 3.5.44 → 3.5.45                                                     |
| Vite Plus and aliased Vite catalog    | 1.4.0 → 1.5.0                                                       |
| Patchright                            | 1.64.2 → 1.64.3                                                     |
| pnpm                                  | 12.16.1 → 12.18.0                                                   |

Pierre 1.6.3 changes `parsePatchFiles`' second argument from a string to an options object; the diff popover passes `cacheKeyPrefix`. Its regression uses the real parser to verify distinct cache keys and contents for immutable same-path edits. Version 1.6.4 repairs publication.

**Breaking upstream jsdom changes:** version 31 replaces optional Canvas with `@napi-rs/canvas`, replaces CSS/style internals, and changes constructor completion when blocking scripts await resources. Batty only parses HTML with `{ url }`, without script/resource loading or Canvas. No Canvas dependency or asynchronous lifecycle conversion is needed. The HTTP extraction regression exercises real jsdom/Readability/Turndown, relative links, code, tables, navigation removal and disabled script/resource loading.

Multipart fixes malformed-body errors reaching delayed file consumers (GHSA-5849-5m6q-9632). Fastify fixes streaming timeout crashes (GHSA-3qgw-9275-xf8w); Batty retains its default disabled handler timeout. Static's forbidden-path errors retain `statusCode`, already used by Batty; directory/compression and websocket HEAD/listener fixes require no integration migration. Marked fixes parsing/backtracking, Turndown improves concatenation, TypeBox expands IRI coverage, Virtua fixes scrolling/rendering and Vue fixes lifecycle/compiler behavior. Lucide's renamed alert icons retain nondeprecated aliases.

Vite Plus 1.5 retains Vite 8.3.5 and bundles Vitest 5.1.0, Rolldown 1.2.16, tsdown 0.23.4, oxlint 1.91.0, tsgolint 7.0.2005, oxfmt 0.76.0 and oxc-node 1.0.1. Its HTML formatter changes upstream formatting behavior; Batty passes formatting/type checks without unrelated rewrites. Existing test projects, mocks, pack settings and catalog alias remain supported. pnpm 12.17/12.18 preserve catalogs, overrides and frozen installation.

## Browser selection

Patchright 1.64.3 still uses Playwright **1.64.1**. Playwright Core **1.65.0** is age-eligible but held for manifest alignment: it selects Chromium revision 1254 and WebKit 2388, unlike Patchright. Installed Patchright Core 1.64.3 and Playwright Core 1.64.1 manifests are byte-identical: Chromium **156.0.8078.4 / revision 1248**, WebKit **27.2 / revision 2370**, Firefox **157.0 / revision 1555**.

Patchright's missing GitHub release page is not a hold. Official release-workflow provenance at `f14e043660ff14cc252d7610c4356835f2d04cf8`, upstream PRs and integrity-verified published tarballs establish the changes: selector/closed-shadow-root efficiency, execution-context and handle-disposal corrections, deadline-aware selector counting, and authenticated-proxy request restart fixes. Only the Core bundle and version metadata change; public types, browser manifests and Node requirements remain unchanged. No Batty API migration is required.

Chrome Stable installed and running is **157.0.8103.38** (Arch package **157.0.8103.38-1**), matching Google's current Linux Stable package metadata. Official November 5 notes document 213 security fixes. No Chrome package update or detached-browser restart is required. Production retains system Chrome; bundled Chromium/WebKit remain test-only.

## Checked versions and holds

All **eight Pi/Chord packages remain 1.5.0**, including pi-schema. No SDK, SQLite/document/task, harness/transcript/queue, session/tool event, compaction/retry or provider/model migration boundary is crossed. All six Workbox packages remain **7.4.1**.

Age holds: multipart **10.1.8** until November 9, 09:22 UTC; WebAuthn server **14.1.0** until November 9, 20:23 UTC; TypeBox **1.4.5/1.4.6** until November 9, 10:28 / November 11, 10:59 UTC; web-push **4.0.0** until November 9, 11:44 UTC. The WebAuthn exclusion applies only to 14.0.2.

Other retained pins checked: cookie 11.1.5, Source Sans 3 5.3.1, Readability 0.6.0, CSS anchor positioning 0.10.2, WebAuthn browser/server 14.0.0/14.0.3, Croner 11.0.0, DOMPurify 3.4.17, Highlight.js 11.12.0, mime-types 3.0.2, Pinia 4.1.0, persisted-state 4.7.1, Sharp 0.35.5, Turndown GFM 1.0.2, unpdf 2.1.0, Vue Router 5.4.0, web-push 3.6.7; jsdom/Node/Turndown/web-push/ws types 30.0.0/26.6.6/5.0.6/3.6.4/8.18.2, Vue plugin 6.0.10, Vue test-utils 2.5.1, Happy DOM 21.0.4, tsx 4.23.15, TypeScript 7.0.2 and PWA plugin 2.0.0.

Maintained-major overrides remain current: fast-uri 3.1.9/4.2.3, Nano ID 3.3.20, PostCSS 8.5.32, serialize-javascript 7.1.4, brace-expansion 2.1.7/5.0.12 and find-my-way 9.10.0. Vite Plus Core still permits PostCSS `^8.5.30`; Vue compiler's raised floor does not eliminate that override's purpose. Vue compiler and Vite overrides retain the aligned runtime/catalog configuration.

## Validation

`pnpm check`, `TMPDIR=/var/tmp pnpm test` (929 passed, 2 skipped), `pnpm test:all:isolated` (998 passed, 2 skipped), Linux deployment lifecycle/privilege regressions, `pnpm build`, packaged startup/offline checks and frozen installation pass. The system-Chrome smoke verifies Chrome 157.0.8103.38, namespace/seccomp sandbox, isolated UID/groups, H.264 and upload/download. Full-suite shared-headless navigation passes. Test-only Chromium isolation is prepared; WebKit runs in the pinned Ubuntu container on Arch. Independent Sol review found no actionable findings and reran both changed test files successfully.

The initial plain `pnpm test` failed one profile-move fixture with `EXDEV` because `/tmp` is on another filesystem. Using the documented `/var/tmp` test environment resolves it without source changes. Ten existing lint warnings and the caught localhost version-check refusal remain. The native WebKit installer reports missing Ubuntu libraries on Arch; the required isolated Ubuntu suite passes instead.

## Official sources

Reviewed every crossed intermediate release:

- Multipart [10.1.7](https://github.com/fastify/fastify-multipart/releases/tag/v10.1.7); static [10.1.9](https://github.com/fastify/fastify-static/releases/tag/v10.1.9), [10.1.10](https://github.com/fastify/fastify-static/releases/tag/v10.1.10); websocket [11.3.5](https://github.com/fastify/fastify-websocket/releases/tag/v11.3.5), [11.3.6](https://github.com/fastify/fastify-websocket/releases/tag/v11.3.6), [11.3.7](https://github.com/fastify/fastify-websocket/releases/tag/v11.3.7); [Fastify 5.12.8](https://github.com/fastify/fastify/releases/tag/v5.12.8).
- Lucide [1.66](https://github.com/lucide-icons/lucide/releases/tag/1.66.0), [1.67](https://github.com/lucide-icons/lucide/releases/tag/1.67.0), [1.68](https://github.com/lucide-icons/lucide/releases/tag/1.68.0), [1.69](https://github.com/lucide-icons/lucide/releases/tag/1.69.0), [1.70](https://github.com/lucide-icons/lucide/releases/tag/1.70.0) and [alias policy](https://github.com/lucide-icons/lucide/pull/5143); Pierre [1.6.3](https://github.com/pierrecomputer/pierre/releases/tag/diffs-v1.6.3), [1.6.4](https://github.com/pierrecomputer/pierre/releases/tag/diffs-v1.6.4).
- [jsdom 31 and migration](https://github.com/jsdom/jsdom/releases/tag/v31.0.0); [Marked 18.1.3](https://github.com/markedjs/marked/releases/tag/v18.1.3); [Turndown 7.2.5](https://github.com/mixmark-io/turndown/releases/tag/v7.2.5); [TypeBox changelog](https://github.com/sinclairzx81/typebox/blob/main/changelog/1.4.0.md); Virtua [0.54.1](https://github.com/inokawa/virtua/releases/tag/0.54.1), [0.54.2](https://github.com/inokawa/virtua/releases/tag/0.54.2); [Vue/compiler 3.5.45](https://github.com/vuejs/core/blob/v3.5.45/CHANGELOG.md).
- [Vite Plus 1.5](https://github.com/voidzero-dev/vite-plus/releases/tag/v1.5.0), [Vitest 5.1](https://github.com/vitest-dev/vitest/releases/tag/v5.1.0), [Rolldown 1.2.16](https://github.com/rolldown/rolldown/releases/tag/v1.2.16), tsdown [0.23.2](https://github.com/rolldown/tsdown/releases/tag/v0.23.2), [0.23.3](https://github.com/rolldown/tsdown/releases/tag/v0.23.3), [0.23.4](https://github.com/rolldown/tsdown/releases/tag/v0.23.4); oxlint [1.90](https://github.com/oxc-project/oxc/releases/tag/oxlint_v1.90.0), [1.91](https://github.com/oxc-project/oxc/releases/tag/oxlint_v1.91.0), oxfmt [0.75](https://github.com/oxc-project/oxc/releases/tag/oxfmt_v0.75.0), [0.76](https://github.com/oxc-project/oxc/releases/tag/oxfmt_v0.76.0), [tsgolint 7.0.2005](https://github.com/oxc-project/tsgolint/releases/tag/v7.0.2005), [oxc-node 1.0.1](https://github.com/oxc-project/oxc-node/releases/tag/v1.0.1).
- pnpm [12.17](https://github.com/pnpm/pnpm/releases/tag/v12.17.0), [12.18](https://github.com/pnpm/pnpm/releases/tag/v12.18.0).
- Patchright [PR 258](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright/pull/258), [PR 260](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright/pull/260), [source comparison](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright/compare/e2876b7bc0bef67b38164794b3108eadbc2eb647...f14e043660ff14cc252d7610c4356835f2d04cf8), [release workflow](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright/actions/runs/41527391957); [Playwright 1.65](https://github.com/microsoft/playwright/releases/tag/v1.65.0); [Chrome Stable/security notes](https://chromereleases.googleblog.com/2026/11/stable-channel-update-for-desktop.html).

# Pi upgrade — 2026-11-02

Pi AI, Agent Core, Coding Agent, Durable, Code Mode, MCP and Chord are aligned at **1.5.0**; `pi-schema` 1.5.0 supplies the shared JSON Schema validator. This explicit upgrade overrides the release-age hold for these packages only. Other dependencies are unchanged.

Reviewed the [1.5 release](https://github.com/earendil-works/pi/releases/tag/v1.5.0) and each package's changelog. Batty retains directly imported TypeBox schemas, adopts tagged commit observers and watches, and streams memory-adopted progress independently of deferred SQLite writes. Transcript pagination and OptChat remain Batty-owned. Restart-limited tasks terminate rather than park; persisted document/task versions prevent executable-only downgrade. See [migration, regression fixtures and restore boundary](pi-1.5-migration.md).

# Dependency review — 2026-11-02

Reviewed every direct dependency, devDependency, catalog, override and pnpm against npm at 09:00 UTC. Selection honors the 4320-minute age policy (October 30, 09:00 UTC cutoff) and existing exclusions.

## Updates

| Package                                 | Version                          |
| --------------------------------------- | -------------------------------- |
| Fastify cookie; static                  | 11.1.3 → 11.1.5; 10.1.7 → 10.1.8 |
| Lucide Vue; Pierre diffs                | 1.61.0 → 1.65.0; 1.6.1 → 1.6.2   |
| Croner; Marked                          | 10.0.1 → 11.0.0; 18.1.1 → 18.1.2 |
| unpdf; Virtua                           | 1.9.1 → 2.1.0; 0.53.6 → 0.54.0   |
| Node declarations                       | 26.6.5 → 26.6.6                  |
| PostCSS; serialize-javascript overrides | 8.5.31 → 8.5.32; 7.1.3 → 7.1.4   |
| pnpm                                    | 12.15.0 → 12.16.1                |

**Breaking scheduling behavior:** Croner 11 runs fixed-time jobs in spring-forward gaps at the first valid local time, rather than shifting by the gap length. Interval expressions traverse both occurrences of a repeated fall hour; fixed-time expressions run once. Batty uses paused `nextRun(Date)` calculations, not Croner's timers, `startAt`, `dayOffset` or `previousRun`. Three regressions exercise actual schedule advancement across Stockholm DST transitions. Existing stored cron expressions inherit these semantics; no schedule-data conversion is required.

unpdf 2 requires Node 24 and ESM. Batty already requires Node ≥24.15 and dynamically imports it inside the PDF worker. Its document/page/text/destruction APIs remain supported; removed configuration helpers and changed image/link/render/metadata APIs are unused. The HTTP-to-worker regression extracts a real local PDF, reports invalid document errors and extracts again after failure. Reviewed intermediate versions: 2.0.0, 2.0.1 and 2.1.0.

Lucide 1.62–1.65 adds icons and metadata/build corrections; the renamed `archive-restore` icon is unused. Virtua fixes offset/reorder/removal behavior without changing Batty's vertical Vue Virtualizer API. Pierre's worker-memory and remount fixes preserve CodeView. Cookie serialization, Markdown parsing, Node types and override patches require no application API migration. pnpm 12.16.0/12.16.1 fix zstd/signing security issues and preserve catalogs and frozen installs.

The updated overrides remain necessary: Vite Plus Core permits PostCSS `^8.5.30`, Vue compiler permits `^8.5.29`, and plugin-terser permits serialize-javascript `^7.0.3`, all allowing earlier affected versions. Other maintained-major overrides remain current; no unrelated override changes are needed.

## Checked versions and holds

Pi/Chord's seven packages remain aligned at **1.4.0**: no SDK, durable schema, harness/transcript/queue, compaction/retry or provider/model migration boundary is crossed. Vite Plus and its Vite alias remain **1.4.0**, Vue/compiler **3.5.44**, and all six Workbox packages **7.4.1**.

Patchright **1.64.1 → 1.64.2**; Playwright Core remains **1.64.1**, the underlying upstream release. Registry `latest` is 1.64.2; wrapper/core were published October 25 at 12:40/12:41 UTC and passed the 4320-minute age hold October 28. The missing GitHub release page is not a compatibility blocker. Registry provenance identifies the official release workflow at `e2876b7`; the registry `gitHead` is unchanged between versions and does not identify that build. [Upstream PR #256](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright/pull/256) and the [source comparison](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright/compare/v1.64.1...e2876b7bc0bef67b38164794b3108eadbc2eb647) explain the change: preserve Chrome's native Presentation API behavior by removing MediaRouter from disabled features, with a patch-generator correction for Playwright 1.64.1. Integrity-checked published tarballs contain that filter change in the core bundle and Electron loader, plus version/README metadata; APIs, Node ≥20 requirements and browser manifests are unchanged. Installed Patchright Core/Playwright Core manifests agree on Chromium **156.0.8078.4 / revision 1248** and WebKit **27.2 / revision 2370**. No Batty API migration or browser download change is required.

Chrome Stable installed and verified through the isolated runtime is **156.0.8078.79**, also the current APT candidate after refreshing metadata. Google's October 29 release documents 21 security fixes, including critical CVE-2026-76024. No Chrome package change or browser-refresh maintenance is required. Production retains system Chrome; Chromium/WebKit remain pinned test dependencies.

Age holds: websocket **11.3.5/11.3.6** until November 3, 11:22/17:05 UTC; Lucide **1.66.0** until November 3, 06:17 UTC; Virtua **0.54.1** until November 5, 00:31 UTC; pnpm **12.17.0** until November 2, 14:23 UTC (registry latest remains 12.16.1).

Other checked pins retained: multipart 10.1.6, Source Sans 3 5.3.1, Readability 0.6.0, CSS anchor positioning 0.10.2, WebAuthn browser/server 14.0.0/14.0.3, DOMPurify 3.4.17, Fastify 5.12.7, Highlight.js 11.12.0, jsdom 30.1.3, mime-types 3.0.2, Pinia 4.1.0, persisted-state 4.7.1, Sharp 0.35.5, Turndown/GFM 7.2.4/1.0.2, TypeBox 1.4.3, Vue Router 5.4.0, web-push 3.6.7; jsdom/Turndown/web-push/ws types 30.0.0/5.0.6/3.6.4/8.18.2, Vue plugin 6.0.10, Vue test-utils 2.5.1, Happy DOM 21.0.4, tsx 4.23.15, TypeScript 7.0.2, PWA plugin 2.0.0. Maintained-major overrides retain fast-uri 3.1.9/4.2.3, Nano ID 3.3.20, brace-expansion 2.1.7/5.0.12 and find-my-way 9.10.0.

## Validation

Patchright 1.64.2 follow-up: `pnpm check`, `pnpm test:all` (957 passed, 2 skipped), Linux deployment regressions, production build, packaged startup/offline checks, frozen installation and the packaged system-Chrome isolation/H.264/upload/download smoke pass. Browser manifests match Playwright Core 1.64.1 exactly.

`pnpm check`, `pnpm test` (902 passed, 2 skipped), `pnpm test:all` (957 passed, 2 skipped), Linux deployment regression checks, production build, packaged startup and offline verification pass. Frozen installation and the isolated system-Chrome sandbox/H.264/upload/download smoke pass. Independent Sol review found no actionable findings. Ten existing lint warnings and the existing caught localhost version-check connection refusal remain; no assertions failed.

## Official sources

All crossed intermediate releases were reviewed:

- Cookie [11.1.4](https://github.com/fastify/fastify-cookie/releases/tag/v11.1.4), [11.1.5](https://github.com/fastify/fastify-cookie/releases/tag/v11.1.5); [static 10.1.8](https://github.com/fastify/fastify-static/releases/tag/v10.1.8).
- Lucide [1.62](https://github.com/lucide-icons/lucide/releases/tag/1.62.0), [1.63](https://github.com/lucide-icons/lucide/releases/tag/1.63.0), [1.64](https://github.com/lucide-icons/lucide/releases/tag/1.64.0), [1.65](https://github.com/lucide-icons/lucide/releases/tag/1.65.0); [Pierre 1.6.2](https://github.com/pierrecomputer/pierre/releases/tag/diffs-v1.6.2).
- [Croner 11 and migration guide](https://github.com/Hexagon/croner/releases/tag/11.0.0); [Marked 18.1.2](https://github.com/markedjs/marked/releases/tag/v18.1.2).
- unpdf [2.0.0 and migration guide](https://github.com/unjs/unpdf/releases/tag/v2.0.0), [2.0.1](https://github.com/unjs/unpdf/releases/tag/v2.0.1), [2.1.0](https://github.com/unjs/unpdf/releases/tag/v2.1.0); [Virtua 0.54.0](https://github.com/inokawa/virtua/releases/tag/0.54.0).
- [Node declarations](https://github.com/DefinitelyTyped/DefinitelyTyped/commit/abfd87afc9bfead6b07c24babc07d31aa39655ee); [PostCSS 8.5.32 changelog](https://github.com/postcss/postcss/blob/8.5.32/CHANGELOG.md); [serialize-javascript 7.1.4](https://github.com/yahoo/serialize-javascript/releases/tag/v7.1.4).
- pnpm [12.16.0](https://github.com/pnpm/pnpm/releases/tag/v12.16.0), [12.16.1](https://github.com/pnpm/pnpm/releases/tag/v12.16.1).
- [Patchright releases](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright/releases); [Playwright releases](https://github.com/microsoft/playwright/releases); [Chrome October 29 security notes](https://chromereleases.googleblog.com/2026/10/stable-channel-update-for-desktop_02107719452.html).

# Browser maintenance — 2026-10-29

Production uses package-managed Google Chrome Stable **156.0.8078.73** on Linux, with Patchright **1.64.1** as driver. Google's [October 27 release notes](https://chromereleases.googleblog.com/2026/10/stable-channel-update-for-desktop_0562499947.html) document 52 security fixes, including CVE-2026-118320. The [Linux update policy](https://support.google.com/chrome/a/answer/9052345?hl=en) uses Google's APT repository; the existing nightly system-update workflow applies those updates without npm release-age holds. macOS/Windows use installed Chrome Stable and Google Updater. Test fixtures retain pinned Chromium/WebKit.

# Dependency review — 2026-10-26

Reviewed all direct/runtime and development dependencies, catalogs, overrides and pnpm against npm. Selection uses the 4320-minute release age, the existing exclusions and a cutoff of October 23, 09:00 UTC.

## Updates

| Package                                       | Version                                                       |
| --------------------------------------------- | ------------------------------------------------------------- |
| Fastify; multipart; static                    | 5.12.5 → 5.12.7; 10.1.3 → 10.1.6; 10.1.6 → 10.1.7             |
| Source Sans 3; Lucide Vue; Pierre diffs       | 5.3.0 → 5.3.1; 1.54.0 → 1.61.0; 1.5.2 → 1.6.1                 |
| DOMPurify; jsdom; Marked                      | 3.4.16 → 3.4.17; 30.1.2 → 30.1.3; 18.1.0 → 18.1.1             |
| Pinia; TypeBox; unpdf; Virtua                 | 4.0.3 → 4.1.0; 1.3.36 → 1.4.3; 1.8.1 → 1.9.1; 0.53.3 → 0.53.6 |
| Vue/compiler; Vue plugin                      | 3.5.43 → 3.5.44; 6.0.9 → 6.0.10                               |
| Happy DOM                                     | 20.14.6 → 21.0.4                                              |
| Vite Plus and aliased Vite catalog            | 1.1.0 → 1.4.0                                                 |
| fast-uri@3/@4; PostCSS overrides              | 3.1.8 → 3.1.9; 4.2.1 → 4.2.3; 8.5.29 → 8.5.31                 |
| serialize-javascript; find-my-way@9 overrides | 7.1.2 → 7.1.3; 9.9.0 → 9.10.0                                 |
| pnpm                                          | 12.11.2 → 12.15.0                                             |

Happy DOM 21 disables external CSS/iframe loading by default. The site-message bridge fixture uses local `srcdoc` to obtain a real child window without enabling network loading. The secure defaults remain enabled.

Pierre 1.6 changes annotation callbacks, standalone file constructors, theme/highlighter APIs and metadata. Batty uses the unchanged `CodeView` API and parser-produced metadata. TypeBox 1.4 shares subschemas rather than recursively cloning; Batty does not mutate composed schemas. unpdf upgrades PDF.js to 6.4; the existing worker's document/page/text/destruction lifecycle remains compatible. Vue's stricter `defineModel` compilation does not affect Batty's constant options. No application API migration is required.

Vite Plus crosses 1.2.0, 1.3.0 and 1.4.0, including Vitest 5.0.5, Vite 8.3.5, Rolldown 1.2.15 and tsdown 0.23.1. Existing projects, mocks, pack settings and catalog alias remain supported; optional `vpx` adoption is outside this review. pnpm's crossed releases preserve the workspace configuration and deployment's frozen-install workflow.

Fastify's fixes include GHSA-389g-gv7q-r4x8; fast-uri fixes scheme/host/reference normalization vulnerabilities, and serialize-javascript fixes script-end escaping. Updated parent ranges still permit earlier affected versions, so the reviewed overrides remain pinned. Other updates provide compatible rendering, parsing, type, performance and asset fixes.

## Checked versions retained

Pi/Chord's seven packages remain aligned at 1.4.0; no durable schema, task, transcript, queue, provider or lifecycle migration boundary is crossed. Workbox's six packages remain aligned at 7.4.1. Patchright/Playwright Core remain at 1.64.1: installed manifests agree on Chromium 156.0.8078.4 revision 1248 and WebKit 27.2 revision 2370. Patchright 1.64.2 is age-held until October 28, 12:40 UTC; its official release notes are unavailable. serialize-javascript 7.1.4 is age-held until October 26, 14:53 UTC.

Remaining stable pins checked: cookie 11.1.3, websocket 11.3.4, Readability 0.6.0, CSS anchor positioning 0.10.2, WebAuthn browser/server 14.0.0/14.0.3, Croner 10.0.1, Highlight.js 11.12.0, mime-types 3.0.2, persisted-state 4.7.1, Sharp 0.35.5, Turndown/GFM 7.2.4/1.0.2, Vue Router 5.4.0, web-push 3.6.7, jsdom/Node/Turndown/web-push/ws types 30.0.0/26.6.5/5.0.6/3.6.4/8.18.2, Vue test-utils 2.5.1, tsx 4.23.15, TypeScript 7.0.2 and PWA plugin 2.0.0. Maintained-major overrides retain Nano ID 3.3.20 and brace-expansion 2.1.7/5.0.12.

## Validation

`pnpm check`, `pnpm test` (769 passed, 2 skipped), `pnpm test:all` (812 passed, 2 skipped), Linux deployment lifecycle checks, build, packaged startup and offline verification pass. Frozen lockfile installation passes. Independent Sol review found no actionable findings. Ten lint warnings remain; an unchanged lifecycle test logs a caught localhost version-check connection refusal without failed assertions.

## Official sources

All crossed stable release notes/changelog entries were reviewed, including intermediate releases:

- Fastify [5.12.6](https://github.com/fastify/fastify/releases/tag/v5.12.6), [5.12.7](https://github.com/fastify/fastify/releases/tag/v5.12.7); multipart [10.1.4](https://github.com/fastify/fastify-multipart/releases/tag/v10.1.4), [10.1.5](https://github.com/fastify/fastify-multipart/releases/tag/v10.1.5), [10.1.6](https://github.com/fastify/fastify-multipart/releases/tag/v10.1.6); [static 10.1.7](https://github.com/fastify/fastify-static/releases/tag/v10.1.7).
- [Fontsource patch policy](https://github.com/fontsource/fontsource/blob/main/CHANGELOG.md); [Lucide releases](https://github.com/lucide-icons/lucide/releases) (1.55–1.61); Pierre [1.6.0](https://github.com/pierrecomputer/pierre/releases/tag/diffs-v1.6.0), [1.6.1](https://github.com/pierrecomputer/pierre/releases/tag/diffs-v1.6.1).
- [DOMPurify 3.4.17](https://github.com/cure53/DOMPurify/releases/tag/3.4.17), [jsdom 30.1.3](https://github.com/jsdom/jsdom/releases/tag/v30.1.3), [Marked 18.1.1](https://github.com/markedjs/marked/releases/tag/v18.1.1), [Pinia 4.1.0](https://github.com/vuejs/pinia/releases/tag/v4.1.0).
- TypeBox changelogs [1.3.37](https://github.com/sinclairzx81/typebox/blob/main/changelog/1.3.0.md), [1.4.0–1.4.3](https://github.com/sinclairzx81/typebox/blob/main/changelog/1.4.0.md); unpdf [1.9.0](https://github.com/unjs/unpdf/releases/tag/v1.9.0), [1.9.1](https://github.com/unjs/unpdf/releases/tag/v1.9.1); [Virtua releases](https://github.com/inokawa/virtua/releases) (0.53.4–0.53.6).
- [Vue 3.5.44 changelog](https://github.com/vuejs/core/blob/v3.5.44/CHANGELOG.md), [Vue plugin 6.0.10 changelog](https://github.com/vitejs/vite-plugin-vue/blob/plugin-vue@6.0.10/packages/plugin-vue/CHANGELOG.md); [Happy DOM releases](https://github.com/capricorn86/happy-dom/releases) (21.0.0–21.0.4).
- Vite Plus [1.2.0](https://github.com/voidzero-dev/vite-plus/releases/tag/v1.2.0), [1.3.0](https://github.com/voidzero-dev/vite-plus/releases/tag/v1.3.0), [1.4.0](https://github.com/voidzero-dev/vite-plus/releases/tag/v1.4.0); [pnpm releases](https://github.com/pnpm/pnpm/releases) (12.12.0, 12.12.1, 12.13.0, 12.14.0, 12.15.0).
- fast-uri [3.1.9](https://github.com/fastify/fast-uri/releases/tag/v3.1.9), [4.2.2](https://github.com/fastify/fast-uri/releases/tag/v4.2.2), [4.2.3](https://github.com/fastify/fast-uri/releases/tag/v4.2.3); [PostCSS changelog](https://github.com/postcss/postcss/blob/8.5.31/CHANGELOG.md) (8.5.30–8.5.31); [serialize-javascript 7.1.3](https://github.com/yahoo/serialize-javascript/releases/tag/v7.1.3); [find-my-way 9.10.0](https://github.com/delvedor/find-my-way/releases/tag/v9.10.0).
- [Patchright 1.64.1 upstream declaration](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright/releases/tag/v1.64.1) and npm registry release timestamps for every reviewed package.

# Pi dependency review — 2026-10-22

All seven Pi/Chord packages: **1.2.0 → 1.4.0**, pinned together at the current stable release. Durable's SQLite schema 2 rebuilds the task table and prevents opening it with older SDKs; deployment requires a verified SQLite-aware backup and space for the table rewrite. Rollback across this boundary requires restoring that backup, not merely selecting an older release.

Batty declares explicit document checkpoint policies, retaining delta storage and existing periodic policies. Delivery retries use persistent `sleepUntil()` with the existing checkpoint; nested tools expose the harness clock through `now()`. Sleeping tasks remain nonterminal in worker/cron status handling. Runtime reports include task/reason metadata for crash-loop parkings. Codemode retains worker ownership until `onWorkerStarted`'s exit promise settles, since SDK `close()` requests shutdown without waiting for exit.

Chord's removed object/link APIs and Pi AI's removed frame/transcript-tool APIs are not used by Batty. Existing Contexts come from Chord. The built-in generation/backoff task migrations are upstream-owned; Batty's task identities/checkpoints remain unchanged. No host compatibility layer or history conversion is introduced.

Regression coverage includes a real 1.2 SQLite fixture migrating without rewriting persisted records, sleeping task recovery, and an actual interrupted process reaching the restart limit followed by explicit retry. Existing nested-tool replay/cancellation, worker/cron recovery, memory and browser tests exercise the updated package set.

Sources: [Pi 1.4.0](https://github.com/earendil-works/pi/releases/tag/v1.4.0), [Durable changelog](https://github.com/earendil-works/pi/blob/v1.4.0/packages/durable/CHANGELOG.md), [Chord changelog](https://github.com/earendil-works/pi/blob/v1.4.0/packages/chord/CHANGELOG.md), [Codemode changelog](https://github.com/earendil-works/pi/blob/v1.4.0/packages/codemode/CHANGELOG.md), [AI changelog](https://github.com/earendil-works/pi/blob/v1.4.0/packages/ai/CHANGELOG.md).

# Browser dependency review — 2026-10-22

Patchright and Playwright Core: **1.63.0 → 1.64.1**. Both installed browser manifests pin Chromium **156.0.8078.4**, revision **1248**, and WebKit **27.2**, revision **2370**. Chromium is deployed through the existing isolated-browser setup; WebKit is used for tests. Isolation grants read/traverse permissions to root-owned browser files copied from a private installer cache, while retaining the prohibition on non-root writes.

Patchright 1.64.1 follows Playwright 1.64.1. Playwright 1.64 adds WebMCP, recording and locator APIs; 1.64.1 fixes routed cross-origin redirects and Electron startup. Its breaking changes affect device-descriptor screen emulation, JSX test compilation, snapshot-update modes and hidden-iframe visibility. Batty does not use Playwright Test's JSX/snapshot runner; browser regressions cover the integration.

The live-attachment fixture closes all owned backend connections during teardown: Chromium 156 can leave speculative TCP connections without an HTTP request. No runtime timeout or retry changes are required.

Validation: `pnpm check`, all 760 tests (2 skips), Linux deployment regression checks, production build, startup and offline verification pass, including Chromium isolation and WebKit H.264 coverage.

Dependency reviews check Patchright's current upstream release and browser revisions together. Historical version holds are not maintenance instructions; `AGENTS.md` defines the recurring checks.

Sources: [Patchright 1.64.1](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright/releases/tag/v1.64.1), [Playwright 1.64.0](https://github.com/microsoft/playwright/releases/tag/v1.64.0), [Playwright 1.64.1](https://github.com/microsoft/playwright/releases/tag/v1.64.1).

# Dependency review — 2026-10-13

Direct dependencies, development dependencies, catalogs, overrides and pnpm were checked against npm. Updates honor the 4320-minute minimum release age and explicit Pi/Chord exclusions.

## Updates

| Package                                           | Version           |
| ------------------------------------------------- | ----------------- |
| All seven `@earendil-works/pi-*` / Chord packages | 1.1.0 → 1.2.0     |
| `@fastify/static`                                 | 10.1.5 → 10.1.6   |
| `@types/node`                                     | 26.6.4 → 26.6.5   |
| pnpm                                              | 12.11.0 → 12.11.2 |

## Integration

Pi Durable's `ToolExecutionResult.content` becomes `output`; Batty's coding-agent bridge, MCP bridge, memory, orchestration, artifact forwarding, codemode and test tools use that boundary. Transcript messages and coding-agent/MCP results retain `content`. Codemode's nested API retains streamed output and diagnostics and supports the new `retainedOutput()` and durable `executeTool()` methods. Regression coverage exercises streamed results, delegation in the conversation's working directory, structured program output, unsafe restart abandonment and cancellation of unawaited child calls. Batty's nested task uses version 2 and native `output` receipts. Version 1 task migration and `content` receipt conversion are unsupported.

The built-in `pi.tool` task migrates version 1 live tasks to its model/nested tagged unions. Batty does not inspect those input/result fields. Batty uses upstream SQLite storage and Chord's retained JSON/context APIs, not the removed service/facet runtime. Existing restart, replay, cancellation, transcript, queue, cron, memory and artifact tests cover these boundaries. Display-only submissions, stricter storage-failure behavior, scheduler/cache fixes and compaction failures are inherited from Durable.

Coding-agent startup hooks and theme schemas are not used by Batty. Its custom read/mutation/shell bridges retain the coding-agent contracts, including nonzero shell exits; Durable's native shell return-shape change does not change Batty's shell result contract. Codemode retains explicit MCP result declarations, compatible with arbitrary JSON structured content. The provider retry, auth, stream and MCP cancellation fixes are inherited without configuration changes.

Fastify Static's patch changes release publishing only. Node declarations permit hex colors in `util.styleText()` format arrays and require no Batty source changes. pnpm 12.11.1/12.11.2 fix installation, registry and workspace handling; Batty's catalog and deployment setup are unchanged.

Validation: `pnpm check`, all 511 tests (2 Windows-only skips), Linux deployment regression checks, production build and offline browser verification pass. Existing lint and build warnings remain.

## Held versions

Release age holds Source Sans 3 5.3.1, Lucide 1.55.0, DOMPurify 3.4.17, Marked 18.1.1, TypeBox 1.3.37, Virtua 0.53.4/0.53.5, Vue plugin 6.0.10, Happy DOM 21.0.0/21.0.1, pnpm 12.12.0/12.12.1, fast-uri@4 4.2.2, PostCSS 8.5.30 and find-my-way@9 9.10.0. Remaining direct packages, catalogs and maintained-major overrides are current under the policy; no override removal is warranted.

## Official sources

- [Pi 1.2.0 release](https://github.com/earendil-works/pi/releases/tag/v1.2.0) and tagged changelogs: [Durable](https://github.com/earendil-works/pi/blob/v1.2.0/packages/durable/CHANGELOG.md), [Chord](https://github.com/earendil-works/pi/blob/v1.2.0/packages/chord/CHANGELOG.md), [AI](https://github.com/earendil-works/pi/blob/v1.2.0/packages/ai/CHANGELOG.md), [agent](https://github.com/earendil-works/pi/blob/v1.2.0/packages/agent/CHANGELOG.md), [codemode](https://github.com/earendil-works/pi/blob/v1.2.0/packages/codemode/CHANGELOG.md), [coding agent](https://github.com/earendil-works/pi/blob/v1.2.0/packages/coding-agent/CHANGELOG.md), [MCP](https://github.com/earendil-works/pi/blob/v1.2.0/packages/mcp/CHANGELOG.md).
- [Fastify Static 10.1.6](https://github.com/fastify/fastify-static/releases/tag/v10.1.6), [Node declarations](https://github.com/DefinitelyTyped/DefinitelyTyped/commit/8cbe9250b21658bb36f7995a0b5cddcc22c8aa2e), [pnpm 12.11.1](https://github.com/pnpm/pnpm/releases/tag/v12.11.1), [pnpm 12.11.2](https://github.com/pnpm/pnpm/releases/tag/v12.11.2).

# Dependency review — 2026-10-12

Direct dependencies, development dependencies, catalog entries, overrides and pnpm were checked against npm. Selection honors the 4320-minute minimum release age and workspace exclusions.

## Updates

| Package                                           | Version                                          |
| ------------------------------------------------- | ------------------------------------------------ |
| All seven `@earendil-works/pi-*` / Chord packages | 1.0.2 → 1.1.0                                    |
| `@fastify/cookie`, `@fastify/multipart`           | 11.1.2 → 11.1.3; 10.1.2 → 10.1.3                 |
| `@lucide/vue`                                     | 1.49.0 → 1.54.0                                  |
| `@pierre/diffs`                                   | 1.5.1 → 1.5.2                                    |
| `jsdom`, `marked`                                 | 30.1.1 → 30.1.2; 18.0.14 → 18.1.0                |
| `typebox`, `virtua`, `vue-router`                 | 1.3.34 → 1.3.36; 0.52.10 → 0.53.3; 5.3.1 → 5.4.0 |
| `@types/node`, `happy-dom`                        | 26.6.3 → 26.6.4; 20.14.5 → 20.14.6               |
| Vite Plus and aliased Vite catalog                | 1.0.0 → 1.1.0                                    |
| `vite-plugin-pwa`, pnpm                           | 1.3.0 → 2.0.0; 12.8.1 → 12.11.0                  |
| `nanoid@3`, `postcss`, `find-my-way@9` overrides  | 3.3.18 → 3.3.20; 8.5.26 → 8.5.29; 9.7.0 → 9.9.0  |

The unused `shell-quote` override is removed. Maintained-major overrides remain scoped; upstream parent ranges still permit older releases.

## Integration

Pi's crossed releases are 1.0.3, 1.0.4 and 1.1.0. Nested codemode tool APIs expose the harness model catalog and explicitly disable environment output-window omission: they retain returned content, not a running-output tail. MCP authorization cancellation and disposal abort discovery/token exchange through Pi's sign-in signal. Regression tests cover nested model resolution/shell output and cancellation before the redirect prompt.

Breaking upstream changes reviewed:

- Pi renames the Azure **provider** to `azure`, but retains the `azure-openai-responses` API ID. Batty source, deployed root JSON configuration and durable records contain no old provider field.
- Custom environments require binary/directory readers, watch support and argv execution; custom storage must implement ordered scans. Batty uses upstream `NodeExecutionEnv` and SQLite storage.
- `TaskRuntime.context()` uses `{ at }`; Batty uses compatible conversation context calls. Scan defaults and opaque cursors remain compatible.
- Streams require `AssistantMessageEventStream`; Batty retains ModelRuntime's stream. Context caching freezes messages and keeps the baseline system message first; Batty's request hooks construct replacements. Existing transcript, queue, compaction, retry and reopen tests exercise the integration.
- Task wall-clock timing differs from response/tool execution duration; no timing UI migration is required. Provider retry and catalog fixes are inherited, and the picker stays chat-only.
- PWA 2 requires Node ≥20.19; Batty requires ≥24.15. Experimental router query changes do not affect Batty's standard router. Virtua's horizontal VList changes do not affect its vertical Virtualizer.
- Vite Plus's formatter requires a CSS-only formatting adjustment. pnpm keeps the existing catalog, alias, build approvals and deployment installation workflow.

Validation fixtures supply the required memory language, mock lifecycle version checks and stub the site preview in an action-stack test, avoiding real network requests and settings-render errors during offline/Happy DOM checks.

Validation: `pnpm check`, all 499 tests across 95 files, `pnpm build`, offline verification and deployment lifecycle tests pass. The full suite runs serially as in deployment; a concurrent run hit two browser-render timeouts that passed in isolation and serially. Nine existing lint warnings and build chunk-size/PWA deprecation warnings remain.

## Held versions

Age policy holds `@fastify/static` 10.1.5 (latest 10.1.6), Source Sans 3 5.3.0 (5.3.1), Vue plugin 6.0.9 (6.0.10), Lucide at 1.54.0 (1.55.0), Virtua at 0.53.3 (0.53.4), Node types at 26.6.4 (26.6.5), Happy DOM at 20.14.6 (21.0.1), `fast-uri@4` 4.2.1 (4.2.2), `find-my-way@9` at 9.9.0 (9.10.0) and pnpm at 12.11.0 (12.11.2).

Other checked packages are current: Readability 0.6.0; CSS anchor positioning 0.10.2; WebAuthn browser/server 14.0.0/14.0.3; Croner 10.0.1; DOMPurify 3.4.16; Fastify 5.12.5; Highlight.js 11.12.0; mime-types 3.0.2; Pinia 4.0.3 and persisted-state 4.7.1; Sharp 0.35.5; Turndown 7.2.4 and GFM 1.0.2; unpdf 1.8.1; Vue/compiler 3.5.43; web-push 3.6.7; all six Workbox packages 7.4.1; jsdom/Turndown/web-push types 30.0.0/5.0.6/3.6.4; Vue test-utils 2.5.1; tsx 4.23.15; TypeScript 7.0.2. Retained overrides: fast-uri@3 3.1.8, serialize-javascript 7.1.2, brace-expansion@2/@5 2.1.7/5.0.12, Vue compiler and Vite alias.

## Official sources

Every crossed release was reviewed, including intermediate releases:

- [Pi release](https://github.com/earendil-works/pi/releases/tag/v1.1.0) and tagged changelogs for [AI](https://github.com/earendil-works/pi/blob/v1.1.0/packages/ai/CHANGELOG.md), [agent](https://github.com/earendil-works/pi/blob/v1.1.0/packages/agent/CHANGELOG.md), [coding agent](https://github.com/earendil-works/pi/blob/v1.1.0/packages/coding-agent/CHANGELOG.md), [durable](https://github.com/earendil-works/pi/blob/v1.1.0/packages/durable/CHANGELOG.md), [codemode](https://github.com/earendil-works/pi/blob/v1.1.0/packages/codemode/CHANGELOG.md), [MCP](https://github.com/earendil-works/pi/blob/v1.1.0/packages/mcp/CHANGELOG.md) and [Chord comparison](https://github.com/earendil-works/pi/compare/v1.0.2...v1.1.0).
- [Vite Plus 1.1.0](https://github.com/voidzero-dev/vite-plus/releases/tag/v1.1.0), [PWA 2.0.0](https://github.com/vite-pwa/vite-plugin-pwa/releases/tag/v2.0.0), [pnpm releases](https://github.com/pnpm/pnpm/releases) (12.8.2, 12.9.0, 12.9.1, 12.10.0, 12.10.1, 12.11.0).
- [Cookie 11.1.3](https://github.com/fastify/fastify-cookie/releases/tag/v11.1.3), [multipart 10.1.3](https://github.com/fastify/fastify-multipart/releases/tag/v10.1.3), [Lucide releases](https://github.com/lucide-icons/lucide/releases) (1.50–1.54), [diffs 1.5.2](https://github.com/pierrecomputer/pierre/releases/tag/diffs-v1.5.2).
- [jsdom 30.1.2](https://github.com/jsdom/jsdom/releases/tag/v30.1.2), [Marked 18.1.0](https://github.com/markedjs/marked/releases/tag/v18.1.0), [TypeBox releases](https://github.com/sinclairzx81/typebox/releases) (1.3.35–1.3.36), [Virtua releases](https://github.com/inokawa/virtua/releases) (0.53.0–0.53.3), [router 5.4.0](https://github.com/vuejs/router/releases/tag/v5.4.0).
- [Node declarations](https://github.com/DefinitelyTyped/DefinitelyTyped/commit/57ddf7c02e59563a0736a9019df35173c8cd4739), [Happy DOM 20.14.6 security fix](https://github.com/capricorn86/happy-dom/releases/tag/v20.14.6), [Patchright alignment](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright/releases/tag/v1.63.0).
- [Nano ID releases](https://github.com/ai/nanoid/releases) (3.3.19–3.3.20), [PostCSS releases](https://github.com/postcss/postcss/releases) (8.5.27–8.5.29), [find-my-way releases](https://github.com/delvedor/find-my-way/releases) (9.8.0–9.9.0), [shell-quote changelog](https://github.com/ljharb/shell-quote/blob/main/CHANGELOG.md).

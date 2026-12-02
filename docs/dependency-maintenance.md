# Batty dependency maintenance

Run from `/home/roy/github/batty`. Pull first with `git pull --ff-only` and follow [AGENTS.md](../AGENTS.md). Keep this practical dependency maintenance, not architectural refactoring or unrelated changes.

## Antigravity CLI

Review AGY even when there are no npm updates. On the Batty2 Linux VPS, use `bash scripts/update-antigravity.sh` to print the installed and Google stable Linux versions of the standalone, root-owned `/usr/local/bin/agy`. Before updating, read [Google's CLI changelog](https://antigravity.google/docs/cli/commands/changelog/) with `agy changelog`; cover all crossed versions. If the official stable channel offers a newer version, run `bash scripts/update-antigravity.sh <reviewed-version>`. The helper checks Google's manifest and SHA-512, stages and verifies the binary, then uses the VPS operator's existing sudo access to replace the executable atomically. Existing processes keep running; new AGY processes use the updated binary. Check resume compatibility when the release changes session state. Verify the resulting version, ACP startup and `agy usage --output-format json` as the Batty2 service user without printing private account data. Do not initiate OAuth or handle tokens. If ACP or usage verification fails, diagnose the release before deploying code that depends on it. Manually managed installations elsewhere are out of scope.

Compare the release notes and [current official ACP documentation](https://antigravity.google/docs/cli/acp/) against Batty's [AGY integration](runtime.md#google-antigravity) and source. Review in particular:

- [MCP images (#1828)](https://github.com/google-antigravity/antigravity-cli/issues/1828) and the image handoff/process restart that can invalidate cache. Prove native model delivery of synthetic pixels without a duplicate tool call or loss of conversation state before removing the handoff. Measure cache reuse separately; keeping the session ID does not prove a cache hit.
- Large or structured MCP outputs and Batty's continuation pages. Retire the workaround only after proving the upstream behavior preserves the complete result.
- The [MCP reply deadline](https://antigravity.google/docs/mcp/#mcp-server-timeouts) and exactly-once continuation for long-running tools. Verify support in the ACP path, not only in a native MCP config.
- New native ACP or CLI facilities that could simplify model discovery, usage, authentication, sessions or tooling without changing Batty's durable semantics or tool policy.

Implement improvements supported by the evidence. Use focused tests and, when AGY behavior must be proven, a synthetic fixture in an isolated Batty workspace—not a production conversation. Note what remains unresolved. If the AGY step is blocked, report the blocker and continue the independent dependency review. An AGY binary-only update does not require an app deployment.

## Package dependencies

Review all direct dependencies and devDependencies in `package.json`, catalog entries, overrides, and the package-manager version in `pnpm-workspace.yaml`/`package.json` against current registries for appropriate newer stable releases. Use official release notes/changelogs and migration documentation for every crossed version, not training-data version knowledge. Honor the repository's 24-hour minimumReleaseAge policy and its explicit exclusions. Keep related package families aligned, including `@earendil-works/pi-*`/Chord, Vue/compiler, Vite Plus and its Vite catalog alias, and Workbox. Preserve the actual pnpm/catalog setup and update the lockfile with `pnpm install`. Reassess overrides against current upstream fixes when relevant to an update.

Keep TypeScript on 6 until the stable official Vue/vue-tsc toolchain supports TypeScript 7 directly without a preview or compiler bridge. Once that support is available and the repository's release-age policy permits, treat TypeScript 7 as an ordinary dependency update and make any required migration; no extra approval is needed.

For each update, implement the required dependency migration changes in Batty2 rather than only bumping versions: inspect changed SDK/API lifecycle, durable harness/transcript/queue semantics, session/tool events, compaction/retry behavior and provider/model metadata where relevant; adapt server/client integrations and meaningful regression coverage. Consult the actual current source and package configuration. Do not introduce legacy Batty1 Pi patches, patch-install workarounds, or speculative upstream/background-tool investigations. Do not create or comment on third-party issues or pull requests.

## Validation and release

For app changes, run the complete release gate in [AGENTS.md](../AGENTS.md) and any migration-specific validation warranted by the updates. For workflow-only changes, validate the changed workflow and scripts. Before completing code changes, start a fresh independent Sol medium subagent to review the complete maintenance diff and address its feedback. Do not commit or deploy failed validation or unresolved review findings. Commit and push successful reviewed changes to the current branch.

Deploy only after a successful push and only from `/home/roy/github/batty` using `./scripts/deploy.sh`; the target is `batty2.service`, NEVER `batty.service`. Let the deployment script perform release installation, service restart, and production health verification; do not deploy manually or restart other services. If nothing needs updating or changing, leave the checkout and deployment untouched. Report checked versions (including AGY), upstream improvements or unresolved AGY workarounds, updates and required migrations, validation/review results, commit and deployment outcome concisely. Do not hide or bypass failures.

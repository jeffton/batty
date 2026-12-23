# Development and deployment

Pull changes before starting work. Preserve concurrent changes.

For one-off Linux QA scripts that create temporary `BrowserService` profiles, run `BATTY_EPHEMERAL_BROWSER=1 node ...` (or `tsx ...`). This gives Chrome/Xvfb an owner-pipe supervisor that stops only their own process groups if the harness crashes or is killed. The test runner enables this automatically. Use `removeTestBrowserRoot()` after closing fixture services; never delete a live fixture\'s ownership receipts. Do not set this flag for production or browser-restart persistence tests spanning separate processes.

## Release validation

Match validation to risk and scope. For a small fix, run tests that cover the changed behavior, with build or static checks as needed. For broader or higher-risk changes, run wider checks on the final integrated source. Run the full `pnpm test` suite when the impact is broad or uncertain. Use the [operations checks](docs/operations.md#checks) for the surfaces affected by a release.

Get independent review for code changes. Keep meaningful assertions and integration coverage. Diagnose failures in the failing cases; don't hide them with retries or skips. Record the revision, checks and results, and reuse validation for unchanged source. For documentation-only changes, check formatting and links.

Run Linux deployment regression checks on Linux. Browser integration uses Chromium only; mobile viewport/touch coverage is retained without a second engine matrix. See `docs/operations.md`.

Installations deploy validated commits. Deployment installs locked dependencies, builds and verifies service health and the expected build ID; do not rerun source checks, test suites or fixture-based offline tests there. The offline browser gate belongs before push.

Native cloud-browser viewing (H.264 capture/streaming) is intentionally Linux-only. macOS and Windows deployments must not add support, port it, or introduce a fallback unless the user explicitly requests that work. This restriction does not apply to ordinary headless browser tools, which remain cross-platform.

# Browser dependency maintenance

Check current stable Patchright and Playwright releases together on every dependency review. Select Playwright Core using Patchright's upstream Playwright release and verify their installed `browsers.json` revisions agree; package version numbers need not match. Missing release notes or a GitHub release page alone do not justify a hold: inspect upstream commits/PRs, registry publication provenance and published package diffs, and document the actual changes and compatibility. Keep release-age and explicit migration holds. Dated reviews in `docs/dependencies.md` record past decisions, not ongoing holds. Reassess any hold against current releases rather than carrying it forward.

Production uses standalone installed Google Chrome Stable with the Patchright driver on Linux, macOS and Windows. Include Chrome in every dependency review: read official Stable/security release notes, compare installed and running versions, update through the system package manager/Google Updater, and verify browser compatibility. Security fixes do not wait for npm release-age holds. Linux Chrome is updated by the existing distro-specific nightly workflow; do not add a second updater. After a Chrome package change, restart all Batty browser processes with the documented offline maintenance flow, retaining profiles; a service restart alone leaves detached browsers running.

Install the selected test-only Chromium revision before the full test suite; on Linux run `sudo -n bash scripts/setup-browser-isolation.sh --test` for pinned Chromium and `sudo -n bash scripts/setup-browser-isolation.sh` for system Chrome. Deployment installs missing Chrome Stable and prepares its isolation. Verify the selected executable/version after deploy; never relabel bundled cache revisions. Overrides cover persistent tools and shared headless work, not direct-launch test fixtures. macOS/Windows desktop extensions may use the same Chrome installation but not Batty's separate CDP profile.

See [operations](docs/operations.md) for deployment commands and platform-specific verification.

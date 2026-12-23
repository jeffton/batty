# Test performance

Measured on the maintained eight-vCPU VPS, 10 November 2026. Commands run sequentially; no concurrent test jobs.

## Results

- Previous complete suite: 133–150 seconds with four workers; 436–505 seconds serially.
- Streamlined complete suite: **84.53 seconds**, 219 files, **1,096 passing tests**, two existing platform skips. Time includes the Node runner and CLI startup.
- Intermediate cleanup runs: six workers 102.23 seconds; eight workers 96.07 seconds; twelve workers 93.09 seconds. Twelve triggered integration timeouts and browser failures for little gain.
- Final source at twelve workers: **85.03 seconds**, with a durable shell/reopen test failure. Eight workers passed in **84.53 seconds** on the same test source, so twelve offers no speed advantage and is less reliable. Eight is the default; remote fixtures have concurrency two within their worker.
- The one-minute target is not met. The suite retains durable recovery, auth/peer boundaries, binary streams, cancellation, browser persistence, PWA privacy/offline recovery and native video/input coverage.

## Removed redundancy

The suite has 33 fewer test executions. Chromium replaces the WebKit matrix and its container runner. Mobile viewport/touch coverage remains. Browser-only emoji, artifact-display and warning-layout suites are removed. Shared-site sandbox/function-call and stale-document protection remain in one nested-prefix browser case. Long native-browser walkthroughs, repeated desktop/mobile credential geometry, a real-time suspended-renderer wait and repeated clipboard viewports are reduced; credential privacy, native touch/DPR and real clipboard assertions remain.

The cron discovery case checks representative caller depths against target scopes instead of 100 worker-pair inspections through model/durable history. Independent remote fixtures overlap without running global-fetch-spy cases concurrently.

## Fixture reliability

- Service-worker fetch completion does not imply its background cache writes completed; assertions await the cache state.
- SSH child startup publishes an atomic receipt; the fixture observes that rename rather than polling with a one-second deadline.
- Credential geometry was sampled across an asynchronous viewport/revision remount, yielding a null bounding box. The functional credential test uses a stable mobile viewport and retains fill, step changes, no-submit/no-secret-control assertions and newsletter dismissal. The original WebKit dismissal failure was intermittent; no production defect was established.
- Linux test commands share `/var/tmp` for browser profile moves. Generated `.tmp` scratch files are outside source formatting/lint checks.

## December 23, 2026 profile

The maintained eight-vCPU VPS ran 286 test files and 1,717 tests with the normal eight-worker `pnpm test` command, using `TMPDIR=/dev/shm` for fixture data. The intermediate comparison keeps the same files, assertions and two existing platform skips.

| Profile placement          | Wall time | I/O pressure | Device flushes | Reaped child CPU |
| -------------------------- | --------: | -----------: | -------------: | ---------------: |
| Chromium profiles on ext4  |  199.82 s |        37.8% |          3,372 |            682 s |
| Chromium profiles on tmpfs |  152.04 s |         0.7% |             94 |            710 s |

The ext4 run failed two Chromium relaunch cases during cleanup; both passed on tmpfs. The tmpfs run had one failed assertion that hard-coded the installed profile location. The headless security check uses that installed-path configuration explicitly; the affected browser cases passed in a focused run. Other focused runs kept Chromium sandbox, profile persistence, input and rendering coverage. No Chrome flags or deadlines were relaxed.

In a focused two-file comparison with real Chromium, the same source and two workers, browser identity and relaunch took 53.13 s on ext4 (two close failures) and 12.06 s on tmpfs (all nine passing). The benchmark used a private mount namespace; the runner uses test-only profile directories, without modifying installed profiles or the host mounts.

The 60-second target is not met. The tmpfs run reached 127 test processes and 1,320 threads, with 54.9% CPU pressure. The 710 measured CPU-seconds put its ideal eight-vCPU floor near 89 seconds, before scheduling and wall-time waits. BrowserPopover and SessionTranscript used about 38 and 30 reaped CPU-seconds in separate focused runs. A shared Chromium-server prototype still took 71 CPU-seconds for those two files together and did not justify the added harness complexity. The remaining work is reducing actual browser/runtime execution, not adding workers or moving tests out of the default suite.

### Focused follow-up

Sequential measurements on the same host with `TMPDIR=/dev/shm`:

| Change                                                   | Baseline wall / CPU | Candidate wall / CPU | Coverage                                                                                                                                                                                                                      |
| -------------------------------------------------------- | ------------------: | -------------------: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native equality in remote-worker integration (`d161fdf`) |     22.88 / 30.74 s |      18.50 / 25.32 s | All 37 remote cases; bytes, length and transport retained. RPC window tests also retain chunk type and timing.                                                                                                                |
| Shared Chromium relaunch fixture (`a23d634`)             |     13.34 / 19.25 s |      10.12 / 14.63 s | Three cases became two. Both recovery modes keep exact routing, tab, login, PID and live reuse assertions. The crash still kills a viewer-only replacement before any tab interaction; explicit close/reopen is checked once. |

The wide/narrow native popup and peer direction matrices are unchanged. Reusing the popup fixture without dropping width-specific tab and foreground assertions was slower. Reusing one peer pair per direction for both full stories was also slower; running a shorter reverse transfer saved about one CPU-second but no wall time and dropped reverse queue/steer/resume combinations. The complete suite was not rerun for these focused changes.

## Validation workflow

Follow [release validation](../AGENTS.md#release-validation) for checks proportional to the change. The one-minute target measures the complete `pnpm test` command, independent of the release checks used.

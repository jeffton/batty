# Test performance

## 23 December 2026 · eight-vCPU VPS

The 60-second target applies to the complete, unchanged `pnpm test` command.

| Revision  |         Wall | CPU-seconds | Files | Passed |
| --------- | -----------: | ----------: | ----: | -----: |
| `a9d110b` |     176.37 s |           — |     — |  1,714 |
| `529d9f1` |     199.49 s |       1,277 |   286 |  1,705 |
| `c61fb8e` |     116.71 s |      717.97 |   286 |  1,706 |
| `82ddf85` |     116.27 s |      723.02 |   286 |  1,706 |
| `88347b9` |     114.93 s |      720.77 |   286 |  1,706 |
| `f26e7c8` | **111.78 s** |      701.97 |   286 |  1,706 |

Each run had the two existing platform skips. The last four runs used six workers in a transient systemd unit with `Nice=10` and `TMPDIR=/var/tmp`. Wall time includes runner startup; systemd CPU accounting includes detached Chromium, Xvfb and encoder descendants. At the measured workload, eight vCPUs can supply 480 CPU-seconds in a minute; perfect scheduling alone would still require 87.75 s. The target needs less work, not just better scheduling.

The main reductions were one build of the real Code Mode crash child, a lighter Chromium driver for UI fixtures, test-only in-memory or tmpfs SQLite where disk persistence is not the subject, and less setup/polling while retaining the browser checks. The two SIGKILLs, restarts and file-backed durability assertions remain. Native H.264 frames stay binary and keep the same wire format. Five workers and interleaving browser/server blocks both ran slower.

Separate diagnostic runs at `88347b9`: `pnpm test:unit` took 74.07 s and 459.96 CPU-seconds (1,576 passed, two skips, including server-side native browser tests). `pnpm test:browser` took 45.37 s and 290.86 CPU-seconds (130 passed). Neither substitutes for the full gate.

### Focused measurements

Four workers, sequential comparisons. CPU totals include descendants. These are subsets of the ordinary suite, not replacement gates.

| Selection                                   | Passed    | Wall            | CPU-seconds   |
| ------------------------------------------- | --------- | --------------- | ------------- |
| All happy-dom client tests                  | 371 → 371 | 17.11 → 9.74 s  | 75.5 → 39.5   |
| Eight Chromium files and three server files | 106 → 97  | 59.13 → 42.83 s | 296.6 → 217.0 |

The second comparison ran `a9d110b` and `529d9f1` back to back with:

```sh
pnpm test --maxWorkers=4 MessageComposer.browser.test SiteSwitcher.browser.test \
  SettingsPopover.browser.test SessionTranscript.browser.test WorkspaceCodePopover.browser.test \
  Wellbeing.browser.test GeneralRewind.browser.test RewoundTranscript.browser.test \
  memory-scaling.test orchestration-scaling.test model-stream-retry-restart.test
```

### Coverage and tradeoffs

- Browser tests share a fixture build and reuse Node modules, not browser contexts. Global stubs must be restored even on failure. Client tests use isolated VM contexts except for three files that need native globals or error identity. Use `pnpm test --project "client*"` to include both pools; `pnpm test:unit` includes both.
- Rewind, transcript, wellbeing and code views sample widths and themes rather than every combination. Composer checks five widths, three with full interactions. The real clipboard test checks all three values at 320 px. This reduces detection of faults unique to omitted width/theme pairs. Working-hours screenshots require `BATTY_UI_SCREENSHOTS=1`.
- SQLite restart tests sample the first retry and the final attempt instead of repeating the same success path at attempts 3–5. Separate failure and interruption cases remain.
- The memory fixture uses 4,096 rather than 16,384 entries and verifies that an evicted branch is read again. Archive migration uses 205 rather than 5,000 deliveries and asserts exact one- and two-page read counts. These are regression tests, not throughput benchmarks.
- A preliminary full run failed to observe a remote Enter submission. The real mobile input test waits on the target form's submission marker and asserts the exact value submitted. No retry or skip was added.

## 10 November 2026 · earlier suite

- Previous complete suite: 133–150 seconds with four workers; 436–505 seconds serially.
- Streamlined complete suite: **84.53 seconds**, 219 files, **1,096 passing tests**, two existing platform skips. Time includes the Node runner and CLI startup.
- Intermediate cleanup runs: six workers 102.23 seconds; eight workers 96.07 seconds; twelve workers 93.09 seconds. Twelve triggered integration timeouts and browser failures for little gain.
- Final source at twelve workers: **85.03 seconds**, with a durable shell/reopen test failure. Eight workers passed in **84.53 seconds** on the same test source, so twelve offers no speed advantage and is less reliable. Eight is the default; remote fixtures have concurrency two within their worker.
- The one-minute target is not met. The suite retains durable recovery, auth/peer boundaries, binary streams, cancellation, browser persistence, PWA privacy/offline recovery and native video/input coverage.

### Removed redundancy

The suite has 33 fewer test executions. Chromium replaces the WebKit matrix and its container runner. Mobile viewport/touch coverage remains. Browser-only emoji, artifact-display and warning-layout suites are removed. Shared-site sandbox/function-call and stale-document protection remain in one nested-prefix browser case. Long native-browser walkthroughs, repeated desktop/mobile credential geometry, a real-time suspended-renderer wait and repeated clipboard viewports are reduced; credential privacy, native touch/DPR and real clipboard assertions remain.

The cron discovery case checks representative caller depths against target scopes instead of 100 worker-pair inspections through model/durable history. Independent remote fixtures overlap without running global-fetch-spy cases concurrently.

### Fixture reliability

- Service-worker fetch completion does not imply its background cache writes completed; assertions await the cache state.
- SSH child startup publishes an atomic receipt; the fixture observes that rename rather than polling with a one-second deadline.
- Credential geometry was sampled across an asynchronous viewport/revision remount, yielding a null bounding box. The functional credential test uses a stable mobile viewport and retains fill, step changes, no-submit/no-secret-control assertions and newsletter dismissal. The original WebKit dismissal failure was intermittent; no production defect was established.
- Linux Chromium tests put prefilled profiles on the same tmpfs as their isolated destination so profile moves exercise the normal atomic rename. Generated `.tmp` scratch files are outside source formatting/lint checks.

## Validation workflow

Follow [release validation](../AGENTS.md#release-validation) for checks proportional to the change. The one-minute target measures the complete `pnpm test` command, independent of the release checks used.

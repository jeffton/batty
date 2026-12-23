# Setup, development and operation

## Local setup

Requires Node.js **26.13.0+**, pnpm **12.18.0** and installed Google Chrome Stable for browser tools. Install JavaScript dependencies with `pnpm install`; install Chrome with `scripts/setup-chrome.sh` (Linux/macOS) or `scripts/setup-chrome.ps1` (Windows). Linux root installations also require the [browser isolation setup](#chromium-isolation).

Node 26 does not bundle Corepack. Install it separately with `npm install --global corepack@0.36.0`, run `corepack enable`, then `corepack install` in the checkout to select the project's pinned pnpm. On Windows, use an elevated shell for the global installation.

The server takes a data-root argument and stores state in its `.batty` directory. The package scripts use `/var/lib/batty2`; to use another root, run `pnpm exec tsx watch src/server/main.ts /absolute/data/root`.

Create `<data-root>/.batty/options.json` with the required workspace roots and VAPID contact subject:

```json
{
  "workspacesRoots": ["/absolute/path/to/projects"],
  "webPushSubject": "mailto:you@example.com",
  "baseUrl": "/"
}
```

Workspace directories are direct children of the configured roots. Choose the assistant workspace in Settings. Global instructions and skills live in `<data-root>/.batty/AGENTS.md` and `<data-root>/.batty/skills/`. Main, subagents and scheduled jobs discover skills in their execution workspace’s `.batty/skills/` and `skills/`, in that order after global skills.

```sh
pnpm dev
pnpm dev:client
```

Run the two development servers in separate terminals and open `http://localhost:5173`. The backend defaults to `127.0.0.1:3148`. First startup prints a setup code for passkey registration. Use HTTPS for a hosted installation, then connect model providers and select the default model in Settings. Configure a Brave Search key there to enable web search.

Main chat submissions use the default model and thinking level selected in Settings, replacing any previous session selection. Steered and queued messages use the same defaults. Explicit subagent and cron model settings are independent.

`baseUrl` is a path prefix, not a hostname or public origin; `/` serves Batty at the root. The hostname and HTTPS origin come from hosting/proxy configuration and request headers.

### Assistant identity

**Settings → Assistant** controls the name, costume and color for one installation. `assistantName` names the page, installed web app and push sender. The first startup migrates a custom `appTitle`, otherwise the old `pushTitle`, and removes both legacy fields. The owner API uses `settings.appearance` with independent `assistantName`, `color` and `costume` patches; `settings.push-title` is removed. Stored `appColor` and `appCostume` are independent of the name.

The manifest keeps the installation’s start URL as its ID. [Chrome may request approval](https://developer.chrome.com/blog/improvements-to-web-app-updates) for a name or icon change. On [iOS and iPadOS](https://web.dev/learn/pwa/update#safari_on_ios_ipados_and_android_browsers), add the web app to the Home Screen again to pick up the new name and icon.

### Working hours

Set optional global `workingHours` in `<data-root>/.batty/options.json`:

```json
{
  "workingHours": {
    "timeZone": "Europe/Stockholm",
    "days": [1, 2, 3, 4, 5],
    "start": "08:00",
    "end": "16:00"
  }
}
```

Edit the schedule live in **Wellbeing → Working hours**. When editing `options.json` directly, merge the field with the other options and restart the server. Omit the field to disable working hours. Invalid configuration fails visibly rather than disabling the schedule.

A manual break applies to every signed-in client on the installation; agents and scheduled jobs keep running. The **Until …** button shows the next scheduled opening. The manual break ends at the current window’s closing time, when the sleeping screen takes over. Eligible pushes received during a break or outside working hours wait in a persistent queue until both the break has ended and working hours allow delivery. Turning notifications off stops new pushes without changing browser permissions or subscriptions. Pending pushes wait for notifications to be turned back on.

Use an explicit IANA time zone, unique ISO weekdays (Monday `1` through Sunday `7`, at least one), and 24-hour `HH:mm` times. The start is inclusive and the end exclusive. Overnight windows belong to the start day: Friday `22:00`–`02:00` includes early Saturday. Equal start/end is invalid. Local wall-clock time follows the zone's daylight-saving changes; skipped times do not occur and repeated times are evaluated on each occurrence.

Outside the window, the UI is blocked and push dispatch is suppressed for every workspace and completion channel. “Wake up it's important” restores UI access until reload or the next calendar day in the configured zone, whichever comes first; it does not enable push. The open UI follows schedule boundaries automatically. API access, active agents and scheduled jobs continue. This is a focus aid, not an API authorization boundary. The schedule applies to the whole server installation, not individual users or workspaces.

### Multiple installations on one hostname

Use separate data roots, listener ports and proxy routes with distinct `baseUrl` values, such as `/batty` and `/batty-safe`. Browser history caches, drafts, submission receipts, logout synchronization, update markers and service-worker caches are namespaced by the canonical base path, including `/`. Tabs within one installation share logout state; other installations remain independent. Update every installation to enable this isolation.

The client reads and writes only its installation-scoped storage. Origin-wide legacy caches and drafts are not imported or modified. Server settings, conversations, passkeys and path-scoped login cookies are independent of browser caching.

Paths isolate application state, not browser security origins. Same-origin JavaScript can access another path's storage, and notification permission is shared by the hostname. Use separate origins for mutually untrusted installations.

`BATTY_HOST` and `BATTY_PORT` control the listener; `BATTY_SELF_PATH` selects the application files. `BATTY_PROVIDER_AUTH_PATH` selects the SDK's locked provider credential store. Application secrets and passkeys remain in the data root. Environment settings are stored in `.batty/environment.json`.

## Provider subscriptions

Settings offers **ChatGPT subscription** (`openai`), **OpenAI Codex (legacy)** (`openai-codex`) and **Anthropic (Claude Pro/Max)** (`anthropic`). Credentials stay provider-scoped in the SDK store. ChatGPT and Codex use the SDK browser flow with a pasted callback URL when signing in from another machine. Anthropic uses the SDK’s copy-code flow.

The ChatGPT flow can require organization approval (`3p_delegated_access_policy_denied`); Codex uses a separate authorization flow and remains subject to workspace Codex permissions. See [OpenAI authentication](https://developers.openai.com/codex/auth) and [Pi’s report](https://github.com/earendil-works/pi/issues/11033).

Pi 1.4 supports Anthropic subscription OAuth technically, but [Anthropic’s authentication policy](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use) does not permit third-party apps to offer Claude.ai login or route Pro/Max subscription requests. SDK support is not permission for that use.

Flows and IDs follow the installed [Pi SDK documentation](https://github.com/earendil-works/pi/blob/v1.4.0/packages/ai/README.md#oauth-providers) and [1.4.0 release notes](https://github.com/earendil-works/pi/releases/tag/v1.4.0). The generic provider-auth API uses `POST /api/provider-auth/start` with `{ providerId }`, `POST /api/provider-auth/complete` and `GET /api/provider-auth/attempt/:attemptId`; the OpenAI-specific paths are removed.

## Remote instances

See [remote instances](remote-instances.md) for node-token provisioning, remote transcripts and durable result delivery.

## Browser action deadlines

Every browser action applies `timeoutMs` (default 30 seconds, range 1–60 seconds) across queue admission, startup, CDP calls, evaluation and result/registry generation. A queued timeout or cancellation leaves its predecessor’s browser untouched. Running locator and navigation actions receive an AbortSignal; cancellation preserves their tabs once the driver acknowledges it. Arbitrary `evaluate` cannot be cancelled cooperatively, so cancellation closes only its target tab to destroy the running JavaScript context. If target recovery fails or the operation remains stuck, cleanup closes the browser process. Disk profiles and login data survive; process-level cleanup loses live tabs and JavaScript state. Cancellation cannot undo clicks, requests or other effects already performed.

Cancellation cleanup has a further 15-second grace period. If cleanup exceeds it, the caller receives an explicit error while the queue remains fenced until the actual cleanup finishes. `action="close"` bypasses the action queue so it can interrupt stalled operations; its caller’s wait is also bounded by `timeoutMs`.

## Cloud-browser operation deadlines

Cloud state, WebSocket admission, controls, touch input and capture setup share a 15-second deadline, including queue admission and persistent-session reconnection. A running operation that exceeds it closes only that unresponsive browser session and releases its queue; bounded process cleanup can add a few seconds. A queued request that expires does not close the browser being used by its predecessor. Timeouts return HTTP 504 or an explicit socket error, without automatic reconnect retries. Reopening an ended browser requires an explicit new session; no login or empty browser is silently substituted.

## Chromium isolation

Linux installations launch tool Chromium and private Xvfb as the dedicated `batty-browser` account, with supplementary groups cleared, no new privileges and a minimal environment. A non-root control plane uses explicit `sudo -n` for account switching, profile administration and process signals. Chromium's namespace and seccomp sandbox remain enabled; missing isolation or sudo access fails explicitly, without launching as the service user or root. macOS/Windows use their current user with Chromium's sandbox enabled.

The shared headless browser used for rendered web extraction has a separate ephemeral profile. Linux launches it through `setpriv` as `batty-browser`, with cleared supplementary groups, no new privileges and the same minimal environment as cloud Chrome. It connects through loopback CDP without disabling Chrome's sandbox; close/disconnect terminates the child and removes its temporary profile. It never attaches to a workspace browser or its login data. Other platforms explicitly enable `chromiumSandbox` when launching. Isolation setup failures fail the extraction rather than starting a root or unsandboxed browser.

Run `pnpm exec vp test --run --project server src/server/browser-headless.test.ts` on root Linux to verify the actual headless process UID, groups/capabilities, environment exclusion, namespace/seccomp sandbox, navigation and cleanup. As the non-root service user, build `pnpm exec vp pack --no-config scripts/verify-browser-unprivileged.ts --out-dir dist/browser-fixtures --no-clean` and run `node dist/browser-fixtures/verify-browser-unprivileged.mjs`; it checks shared launch/relaunch, failed CDP cleanup and forged profile-lock rejection with isolated fixtures. Linux rejects service-UID browser launches when isolation fails; Windows/macOS launch-option regressions run on every platform.

### Installed Chrome and updates

Production browser tools and shared headless work use **installed Google Chrome Stable**, controlled by Patchright. Discovery uses `/opt/google/chrome/chrome` on Linux, system/user Applications on macOS, and Program Files/LocalAppData on Windows. Missing Chrome fails explicitly; bundled Chromium is reserved for test fixtures. `BATTY_BROWSER_EXECUTABLE_PATH` overrides discovery with an existing absolute executable; isolated Linux tools require the package-managed `/opt/google/chrome/chrome`.

Deployment installs missing Chrome with `bash scripts/setup-chrome.sh` (Linux/macOS) or `scripts/setup-chrome.ps1` (Windows). The Linux helper supports Debian/Ubuntu x86_64 and installs Google's official DEB/repository; other Linux distributions require installation with their package manager. Google does not provide Linux ARM Chrome. The macOS helper uses Homebrew for missing Chrome; an existing manually installed Chrome is accepted. Windows uses winget when installation is needed. Normal Chrome installations retain their Google Updater on macOS/Windows.

Linux updates follow the distribution's nightly maintenance workflow, independently of npm/Patchright. Debian/Ubuntu uses APT; Arch requires a reviewed Google Chrome package rebuild with a verified Google payload. The dependency review checks Chrome Stable release notes and installed/running versions as well as Patchright. Explicit updates: `sudo -n bash scripts/setup-chrome.sh --update` on Debian/Ubuntu, a reviewed package rebuild on Arch, `bash scripts/setup-chrome.sh --update` for Homebrew-managed macOS installations, or `./scripts/setup-chrome.ps1 -Update` on Windows. Manually installed macOS Chrome uses Google Updater. Chrome for Testing does not auto-update and is not the production default.

Linux deployment runs `sudo bash scripts/setup-browser-isolation.sh`: it creates the locked browser account/private profile directories and loads the executable-scoped AppArmor allowance. It uses Ubuntu's existing Chrome profile where present, avoiding duplicate attachments. The Chrome installation stays package-managed; it is not copied into a frozen browser cache. To prepare pinned test Chromium separately, run `pnpm exec patchright install chromium` and `sudo bash scripts/setup-browser-isolation.sh --test`.

Chrome updates require browser-process restart, not just a Batty service restart: detached browsers survive the latter. On the maintained Linux installation, run this detached maintenance after a Chrome package change:

```sh
sudo -n systemd-run --unit=batty-browser-refresh --collect --property=Type=exec \
  /bin/bash /home/roy/github/batty/scripts/restart-browsers.sh /var/lib/batty2
```

The script stops only `batty2.service`, closes all stored workspace browser processes with CDP `Browser.close` to flush cookies, then starts the service. The CLI refuses to run while the service owns its runtime lock. Profiles/login remain; live tabs/viewer handles end. Observe the unit result, service health and the sandbox smoke afterward. On macOS/Windows, stop that installation's Batty service, run `node dist/server/close-browsers.mjs BATTY_ROOT`, and start it again.

Desktop extensions can use the same installed Chrome **binary**, but Batty keeps its own profile. CDP does not attach to the user's normal Chrome profile. macOS/Windows cloud live-view capture remains unsupported.

Installed Chrome releases independently of Patchright's pinned Chromium, so verify browser compatibility after upgrades. The isolation smoke covers CDP, evaluation, upload/download, namespace/seccomp sandboxing and H.264; verify shared headless navigation as well. Control receipts remain private to the service user. Named ACLs permit the control plane to administer browser artifacts without granting the browser access to service credentials; browser-controlled downloads and profile reads use the browser UID. Close/expiry preserves browser profiles and login.

After building/deploying, verify as the service user with `node dist/server/verify-browser-isolation.mjs`; for the installed release, run `sudo -u roy -H node /opt/batty2/current/dist/server/verify-browser-isolation.mjs`. Set `BATTY_BROWSER_SSH_DESTINATION=user@host` to include an SSH SOCKS navigation check. The isolated smoke command checks UID, cleared groups/capabilities, `chrome://sandbox` namespace/seccomp status, unprivileged Xvfb, H.264 frames and private upload/download fixtures. It never opens installation data or uses credentials. The account boundary protects service/root files, not sessions from other sessions sharing that browser UID; CDP and authenticated agent access remain trusted.

## Native cloud-browser video

Linux browser sessions require `Xvfb`, `xauth` and FFmpeg with `x11grab` and `libx264` (Ubuntu: `apt install xvfb xauth ffmpeg`). The Linux deployment preflight checks these binaries and performs a small H.264 encode before activating a release. Chromium owns a private authenticated 4096×4096 X display; display receipts and authority files stay in its private session directory. Browser and display processes survive service restarts; explicit browser close or expiry removes them. FFmpeg runs only while a viewer is attached.

Cloud video uses H.264/WebCodecs, not JPEG. Viewers require H.264 `VideoDecoder` support. Cloud viewports fit proportionally within 1365 CSS pixels per dimension and scale to the viewer; oversized tool/API requests are fitted too. Headless sessions without cloud viewing retain the larger viewport range. Native cloud-browser viewing is intentionally Linux-only for this installation; macOS/Windows deployments must not port it or add a fallback unless the user explicitly requests it. macOS/Windows tool browsing and ordinary headless browser sessions remain available and are not Linux-only. A headless process created before native capture cannot acquire an X display; viewing returns an explicit error and preserves the process, tabs and cookies. Replacing it requires an explicit browser close/open. This is a breaking transport/platform change; there is no automatic migration or compatibility fallback.

### Native browser prompts

New Chromium processes read profile preferences `credentials_enable_service=false` and `translate.enabled=false`. These disable Chrome’s password-saving offers and automatic Translate bubbles, not webpage password fields, Batty’s client-side Login/AutoFill panel, or a website’s language controls. Manual Chrome translation remains available.

Preferences are written before process launch, never into a profile owned by a running browser. Existing browsers retain their runtime preferences, tabs and login across deploy/reconnect; applying these defaults requires a new browser process. An existing native bubble must be dismissed separately; no page reload or browser restart is needed just to close it.

The preference names and behavior are documented in Chromium’s [password-manager preferences](https://chromium.googlesource.com/chromium/src/+/refs/tags/153.0.8010.12/components/password_manager/core/common/password_manager_pref_names.h) and [Translate preferences](https://chromium.googlesource.com/chromium/src/+/refs/tags/153.0.8010.12/components/translate/core/browser/translate_pref_names.h). They are not command-line feature switches.

### Remote website passkeys

Tool-controlled browsers do not support WebAuthn/passkeys, including when a cloud viewer attaches later. A context-wide script hides `PublicKeyCredential` and rejects public-key credential requests and creation with `NotAllowedError`, including conditional mediation. Password and other credential types retain their browser behavior. Websites must offer their own password or alternative login; passkey-only sites are unsupported. This does not affect passkey authentication to Batty itself.

The policy runs before website scripts in frames and on navigation. Reconnected browser documents also receive it without reloading or clearing page state. An already pending WebAuthn request/native dialog is not cancelled, and scripts that cached the original API before installation can retain it; reload explicitly or replace the browser if needed. This capability policy is not a security boundary against hostile page scripts. Device passkeys are not forwarded to the VPS.

### Local credential inputs

A detected sign-in form replaces the bottom keyboard bridge with local username/password inputs using `autocomplete="username"` and `autocomplete="current-password"`. The address bar shows the remote origin. Enter or choose credentials for that site; Batty fills the remote fields after the required values have settled. Sign in on the remote page separately. Both local inputs remain available on username-only and password-only steps for password-manager compatibility; only the fields present in that remote step are sent. Password-manager suggestions depend on the client; Batty does not impersonate the remote origin for AutoFill.

Detection requires a password sign-in signal or an identifiable username sign-in form, not an arbitrary email/search field. Signup, reset, ambiguous, embedded and shadow-DOM forms are unsupported and retain the ordinary keyboard bridge. The authenticated, same-origin endpoint binds each one-use fill to the session, document, form identity, page revision and exact URL. Navigation and replaced targets are rejected.

Credentials bypass chat, agent tools and request/error logs. Local inputs remain editable for the active login step and clear on navigation, form replacement or disconnection. Existing remote password values are not returned in viewer state. Credentials are sent to the VPS and remote page, which remain trusted recipients; this is not a vault or protection against an agent inspecting the page. No credentials are stored server-side. The website controls its own input-event behavior, login and cookies.

## Foreground push suppression

Before delivering a completion push, the server sends a one-use foreground challenge over the existing authenticated session WebSocket event streams. A client acknowledges only while `document.visibilityState === "visible"` and `document.hasFocus()` is true; a partially visible but unfocused window does not suppress push. Any valid acknowledgement within one second suppresses that completion's push to all of the owner's devices. Hidden, suspended or disconnected clients do not suppress delivery; without an acknowledgement, push goes to all subscriptions normally. Suppressed completions are not queued for later delivery.

This uses no periodic client presence traffic. Challenges are bound to live stream IDs and a specific delivery, expire after one second and cannot be reused. Batty has one authenticated owner per installation; stream/challenge state belongs to that installation's push service, not a global cross-installation registry. The authenticated `push.ack` operation shares the normal owner-RPC authentication boundary. Actual Web Push delivery and service-worker `showNotification()` are unchanged; there are no silent pushes.

## Checks

Shared server fixtures register disposers with `test-cleanup.ts`; `test-setup.ts` installs the cleanup hook for each file, including when modules are cached. Spawned smoke servers keep `TMPDIR` inside their disposable fixture root. Browser tests remove their isolated profiles before deleting fixture receipts; ordinary browser close/expiry retains production profiles and logins.

`pnpm test` runs all server/shared, component and Chromium browser tests. `pnpm test:unit` selects the non-browser groups; file paths and Vitest filters can be passed to either command. The runner prints elapsed wall time. Linux Chromium tests use `/dev/shm` for isolated test profiles, including profile moves and reopen tests; installed instances retain profiles in `/var/lib/batty-browser/sessions`. Use a RAM-backed temporary directory for ordinary fixtures on hosts with slow disk flushes, for example `TMPDIR=/dev/shm pnpm test`.

Remote-worker integration fixtures use writable `/dev/shm` on Linux to avoid disk-flush latency while retaining real SQLite/WAL, files and close/reopen behavior. Container shared-memory capacity must accommodate concurrent fixtures. Other platforms use the OS temporary directory; disk-backed storage tests remain separate.

```sh
pnpm test src/server/remote-await.test.ts  # Focused development feedback
pnpm test:unit                           # Non-browser groups
pnpm test:browser                        # Chromium integration only
pnpm test                                # Complete parallel gate
```

Server tests reuse Node threads; files with module mocks belong in `mockedServerTests` in `vite.config.ts` and use isolated module graphs. Component tests use isolated happy-dom environments. Eight workers serve the maintained eight-core host; CLI `--maxWorkers` overrides support other hosts. Independent remote integration fixtures run with concurrency two; global-spy cases stay serial. Browser fixtures keep separate dependency caches under `node_modules/.vite/batty-fixtures` and use observable state rather than fixed sleeps. Browser coverage includes mobile touch/layout, real IndexedDB, private previews, reconnect, clipboard and native video; it uses Chromium, not a cross-engine matrix.

Use focused tests during implementation and complete independent review before the final gate. Run this gate once on the finished, integrated source, recording its revision, results and wall time:

```sh
pnpm check
pnpm test
bash scripts/deploy.test.sh
bash scripts/deploy-privileges.test.sh  # Linux
bash scripts/deploy-macos.test.sh       # macOS
pnpm build
node scripts/verify-startup.mjs
node scripts/verify-offline.mjs
```

Reuse successful validation for unchanged source at commit, push and deploy. Investigate a failure with its file/case, not a full serial rerun; after a behavior fix, validate the integrated result. Documentation-only follow-ups require formatting/link checks. Installations pull validated commits and verify the built release and live service without repeating source tests. There are no automatic retries or skipped engines.

The startup smoke check launches the packaged server with isolated runtime data at root and prefixed base paths. It verifies health/build ID, the rendered public base, authentication and HTTPS-origin browser controls without accessing installation data or model providers.

The pre-push offline verification script exercises the production build's offline reload, private image previews and incremental reconnect against local fixtures. It is a browser regression gate, not an installation health check. Client API details are in [src/client/API.md](../src/client/API.md).

## Deployment

The Linux deployment uses systemd. [deploy/batty2.service](../deploy/batty2.service) and [deploy/nginx.conf](../deploy/nginx.conf) are installation templates; adapt paths, hostname and certificate paths to your installation. The nginx template contains an example hostname, not the live site's canonical origin.

For the maintained installation, source is `/home/roy/github/batty`, tracking `main` in `jeffton/batty`; state is `/var/lib/batty2/.batty`. Batty and its shell tools run as `roy`, with `HOME=/home/roy`. Administration uses explicit passwordless `sudo -n`; this lowers default privileges without removing the agent's root access. The canonical URL is `https://batty.roybot.se`, proxied to loopback port 3148. The service is **`batty2.service`**. Batty1 history is retained in Git; archived data is not a deployment target.

```sh
./scripts/deploy.sh
```

Run deployment as `roy`. Git, locked dependency installation and builds run as the invoking user. The script checks disk space and uses explicit `sudo -n` for Chrome preparation, root-owned release installation and service activation. It atomically switches `/opt/batty2/current`, restarts `batty2.service` and waits up to five minutes for health and the expected build ID, including time for durable database migrations. It retains the active release and two healthy rollbacks. Pi Durable resumes committed work; shell jobs use stable execution receipts and detached Chromium can retain tabs, cookies and live page state. A kernel lifetime lock prevents concurrent database writers. Unsafe interrupted external actions are reported as errors rather than automatically repeated.

### macOS and launchd

Install Homebrew's `flock` (`brew install flock`) alongside Node and pnpm. Run deployment as the logged-in service user, without sudo:

```sh
./scripts/deploy-macos.sh
```

The script pulls source, builds an immutable release and hands activation to a launchd-owned worker. The worker switches the release, reloads the agent and verifies `/healthz` and its build ID. Failed activation restores the previous agent and release. A kernel lock rejects overlapping activations. The active release and two healthy rollback candidates are retained, including their client assets.

Defaults are `~/Library/Application Support/Batty2/app` for releases, `~/Library/Application Support/Batty2/root` for state and `se.roybot.batty` for the launch agent. Configure `.batty/options.json` in the state root before deploying. `BATTY2_INSTALL_ROOT`, `BATTY2_ROOT` and `BATTY2_LABEL` override these defaults. An existing agent's listener and environment are preserved; a first install listens on loopback port 3147. The deployment command returns after handing off the worker, before activation completes. Logs are in `~/Library/Logs/Batty2`; the release's `ACTIVATION_RESULT` records `PENDING`, `SUCCEEDED` or `FAILED`, with details in `DEPLOY.log`. The cron CLI is installed at `~/.local/bin/batty2` with the installation's state root and listener.

`BATTY2_ALLOW_DIRTY=1` explicitly permits deploying tracked edits and nonignored new files. Deployment does not copy state or import chats.

#### Optional LAN HTTPS with Caddy

Install Caddy (`brew install caddy`) and create `https/Caddyfile` beside the installation's `app` directory (default `~/Library/Application Support/Batty2/https/Caddyfile`). Deployment validates this file and installs a second launch agent, `<BATTY2_LABEL>.https`, which restarts with each deployment and at login. Without a Caddyfile, deployment leaves HTTPS services untouched. Configuration and CA storage remain outside releases and Git.

Example Caddyfile; replace `my-mac.local` with the Mac's LAN hostname (`scutil --get LocalHostName`, plus `.local`):

```caddyfile
{
    admin off
    persist_config off
    auto_https disable_redirects
    skip_install_trust
    storage file_system ./data
}

https://my-mac.local:3443 {
    tls internal
    reverse_proxy 127.0.0.1:3147
}
```

Caddy runs with the HTTPS directory as its working directory. Keep `data` when reinstalling: it contains the CA and private keys. Only distribute `data/pki/authorities/local/root.crt` to clients that should trust this installation; never distribute private keys. Trust installation is manual, including on the Mac. Passkeys belong to the HTTPS hostname; localhost passkeys do not transfer.

Keep Batty's `BATTY_HOST` on `127.0.0.1` in its launch agent (and `.batty/environment.json`, if configured), and match the proxy's upstream to `BATTY_PORT`. Caddy listens on all interfaces by default; use its `bind` directive to restrict it to a particular LAN address if needed. The script does not open firewall ports, create tunnels or configure router forwarding. Use only on trusted networks. Batty authentication is unchanged.

Activation verifies Batty's health/build ID and that the HTTPS launch agent starts. A failure restores the previous release and launch agents; the user-owned Caddyfile is not rolled back. HTTPS logs are `https.log` and `https-error.log` alongside the Batty logs. After setup or configuration changes, verify the actual hostname and CA trust from each client:

```sh
curl --cacert "$HOME/Library/Application Support/Batty2/https/data/pki/authorities/local/root.crt" \
  https://my-mac.local:3443/healthz
```

To remove HTTPS, boot out the HTTPS launch agent, delete its plist from `~/Library/LaunchAgents`, and remove the Caddyfile. Retain the CA storage if its trust should survive a later reinstall.

### Windows and IIS

Windows requires PowerShell 7 (`pwsh.exe` on the service account’s PATH) and the same Node/pnpm versions as local setup. Agents use the `powershell` tool; interrupted commands are reported as errors rather than replayed after a restart. Detached Chromium survives service restarts, and Windows kernel file-sharing locks prevent concurrent database writers. Linux agents use durable Bash supervisors; `BATTY_BASH_PATH` selects a custom executable (default `/bin/bash`).

The Windows script updates an installed WinSW service without changing its XML, account, environment or data root. IIS requires URL Rewrite, ARR proxying and the `HTTP_X_FORWARDED_HOST`/`HTTP_X_FORWARDED_PROTO` server variables. Point the IIS application at the `current` junction. `deploy/web.config` forwards the application-relative path to the backend; set `baseUrl` to the public IIS prefix, such as `/batty`.

The maintained installation uses source `D:\github\batty`, application `D:\Batty\app`, state `D:\Batty2\root\.batty`, service `Batty`, pool `BattyProxy` and IIS application `/batty`. The service XML points its start and authenticated stop commands at `current\dist\server\main.mjs` and `stop-service.mjs`, both with `D:\Batty2\root` as their data-root argument. The Batty1 root and backups are frozen archives.

```powershell
.\scripts\deploy-windows.ps1 -StageOnly
.\scripts\deploy-windows.ps1 -ReleasePath D:\Batty\app\releases\RELEASE
```

Staging pulls validated source, installs locked dependencies and builds without interrupting the service. Production dependencies are hardlinked from pnpm's store; do not edit release `node_modules` files. Use `-AllowDirty` for explicitly approved uncommitted work. Activation runs from elevated Windows PowerShell with WebAdministration installed: it stops the service, switches the junction, recycles the IIS pool and checks the backend and IIS build IDs, app shell, script and manifest. `-IisUrl` selects the IIS application URL (default `http://localhost/batty/`). The upgrade check reads the absolute data root from the WinSW start arguments before stopping the service. A failed health gate restores the previous release. Releases and live state are retained; updates do not copy data, import history or modify schedules.

Run activation outside the WinSW process tree. From the running assistant, use a one-shot Windows Task Scheduler task targeting the second command. A detached child process can still be terminated when the service stops.

## Durable schema and recovery

Pi Durable 1.9.0 keeps SQLite schema 3 and migrates `pi.live` documents to version 4 as it writes them. Pi Durable 1.8 cannot read a written version 4 document; do not roll back only the release after those writes. Pi Durable 1.9.1 keeps the data formats used by 1.9.0.

Pi Durable 1.8 migrates SQLite from schema 2 to 3 on open. It rewrites the indexed task kind, submission request ID and document kind/key strings, not task checkpoints or transcript payloads. It refuses to migrate stored indexed values containing NUL or a lone surrogate. Pi Durable 1.4 migrates schema 1 to 2 by rebuilding the task table.

Before crossing a SQLite schema or `pi.live` version boundary, take a consistent SQLite backup outside the release directory, run `PRAGMA integrity_check` on the backup and record its checksum. Do not copy the main database file while the runtime is live; use SQLite's backup API. Allow disk space for the backup and migration WAL or journal. For a large database, rehearse the migration on a disposable snapshot and confirm the startup fits the deployment health window.

Pi Durable 1.7 cannot open schema 3; Pi Durable 1.3 cannot open schema 2. A release-only rollback, including automatic release rollback on desktop, does not restore SQLite. A database rollback requires the stopped service, a verified pre-migration database and its matching release. Keep the failed database and any WAL/SHM together and do not attach their sidecars to the restored copy. Restoring drops commits after the snapshot, including receipts for effects that may already have run. Prefer fixing forward after the upgraded runtime has processed work.

The first startup after the OptChat worker-packet upgrade converts every saved worker packet, including workers that have not resumed. The runtime lock excludes another writer, and the checkpoint is stored in the same database. Startup resumes a partial conversion before resuming tasks or serving requests. This updates cached worker prompts, not original messages, attachment receipts, search IDs, or workspace and assignment records. Pre-snapshot bare trees retain their displayed text and ID range. They did not store a generation or a cutoff for omitted messages, so grouped zoom uses the main generation at the start of migration, without extending the displayed range.

Restore a full old snapshot on an isolated instance and run the matching Pi/artifact schema upgrades first. If a later Batty release has retired the worker-packet migration, start the first release that contains it against that restored database before starting the later release. The migration is scoped to the complete restored database; do not graft old worker documents into a database already marked migrated.

Sleeping tasks retain their checkpoint and deadline without holding an invocation. Five consecutive crash-interrupted restarts without a new commit park a task with `restart_limit`; clean shutdowns do not count. Runtime reports log the task identity and reason. Inspect the cause before explicitly retrying a parked task through `Harness.retryTask()`; no automatic retry bypasses this guard.

## Codemode task receipts

Codemode uses Pi Durable native nested tool tasks. Upgrading past the pre-native runner requires those calls and their journal owners to settle on the previous release. See [Codemode recovery](codemode-receipts.md). Completed transcripts, artifacts and task records are kept in place.

## AI tool names

Batty-owned tools use snake_case. MCP names retain the `mcp__` prefix. For file imports and message selection see [Artifacts](artifacts.md).

This is a breaking change without aliases. Instructions and scripts must use the new names. Persisted calls retain their original names: unfinished calls or codemode scripts using renamed tools cannot resume under this release. Completed results and artifacts remain stored, but name-specific UI rendering uses the new names.

## File search deadlines

`find` and `grep` accept an optional positive `timeout` in seconds (default 30). The workspace's Batty process applies it to each search, including direct calls, codemode and Antigravity. Remote workers use their own installation. On timeout Batty stops `fd` or `rg` and returns the matches already read, marked as incomplete. In codemode the partial output is the error message, not a complete result. Normal result and byte limits still return marked, truncated results. A longer search inside codemode also needs to fit the script's `timeout_ms`.

## Image reads in codemode

`tools.read` returns a string: file text or an image's text note. Image blocks are forwarded automatically to the model, even when the script ignores the return value or fails after the read completes. Image bytes do not enter the script. `text(await tools.read(...))` prints only the note; `await tools.read(...)` alone displays the image.

This breaks scripts expecting an image object from `read`: remove `image(await tools.read(...))`. The `image(block)` helper remains available for explicitly supplied image data. Direct `read` calls are unchanged.

## Web search in codemode

`tools.web_search` returns structured data, not formatted text. Search returns `{ action, query, count, country, freshness?, includeContent, results }`, with `{ title, link, snippet, age, content? }` per result. Content extraction returns `{ action, url, content }`. Scripts receive the complete extracted text or a page-specific error in `content`, so a failed page does not discard other results. Model-facing text keeps its output limit and full-text file.

`web_search` accepts public HTTP and HTTPS destinations only. Each redirect and browser connection uses validated DNS addresses. Private, loopback and link-local addresses are unavailable to this tool.

Batty stops reading at 5 MiB per decompressed page or Brave response (25 MiB for PDFs). Chromium checks rendered text or markup before sending it to Batty. Extracted Markdown has the same 5 MiB limit. Up to four pages are in flight, including downloads awaiting extraction. Decoding and parsing run in disposable workers, two at a time, with 15 seconds per extraction. Cancelling a tool stops its fetch and worker. Pi Durable can replay an interrupted search under the same limits.

This is a breaking return-type change for scripts expecting a string.

## Cron CLI

Deployment installs `/usr/local/bin/batty2`. It authenticates with the local state secret and calls the running scheduler; it does not start another scheduler.

```sh
batty2 cron add --workspace my-project --title 'Task review' --prompt 'Review outstanding tasks' --in 3m
batty2 cron list
batty2 cron list --workspace my-project
batty2 cron get JOB_ID
batty2 cron update JOB_ID --title 'Weekly task review'
batty2 cron update JOB_ID --enabled false
batty2 cron get JOB_ID > job.json
batty2 cron remove JOB_ID
batty2 cron import --json job.json
batty2 cron add --title 'Offer watch' --prompt 'Check relevant deals' \
  --at 2026-11-20T10:00:00+01:00 --at 2026-11-23T10:00:00+01:00 \
  --cron '0 8,12,16,20 27 11 *' --timezone Europe/Stockholm
batty2 --help
```

Jobs require a nonempty `title` on creation and import. `list` includes all workspaces by default; `--workspace ID` (AI/API: `workspaceId`) explicitly filters it. It returns only ID, title, workspace, enabled status, schedule and next/retry times; `get JOB_ID` returns the full job including prompt and execution settings. The AI cron tool uses the same `title`, `list` and `get` fields/actions. This is a breaking list-response change; full job data is fetched explicitly, with no legacy aliases or title inference.

Use `get JOB_ID` to create a backup for `import`; the separate `export` action is removed. Cron interprets `thinkingLevel` as a native provider effort override, including for Antigravity. For jobs created before native Antigravity effort support, clear any previously ignored override or set a supported effort. To import an old Antigravity backup with a variant model ID, select a current model ID and its native effort.

`--root` defaults to `/var/lib/batty2`. `--json FILE` accepts request fields (`-` reads stdin); flags override them. Repeat or combine `--at`, `--in`, `--every` and `--cron` for multiple triggers on one job. `--timezone` applies to every `--cron` flag; use JSON for per-trigger timezones.

The API and AI tool accept `schedule: {kind: "multiple", triggers: [{kind: "at", at: "2026-11-20T10:00:00+01:00"}, {kind: "cron", expression: "0 10 * * 1", timezone: "Europe/Stockholm"}]}`. Nested multiple schedules and empty trigger lists are rejected. Due triggers coalesce into one run; future triggers keep their deadlines. Editing only a title or prompt preserves deadlines, while replacing `schedule` resets all of them. See [migration](migration.md) for schedule imports.

Cron expressions follow the selected timezone (default UTC). At spring-forward, a fixed-time expression such as `30 2 * * *` runs at the first valid time after a missing 02:30. At fall-back it runs only at the first 02:30; interval expressions such as `*/30 * * * *` run through both occurrences of the repeated hour. These are Croner 11 scheduling semantics; `every` schedules retain their elapsed-time cadence.

## Push notifications

Web push uses the PWA service worker. Sending a message requests permission; authenticated startup resynchronizes granted subscriptions without prompting. Main assistant replies notify even with the app closed. Direct cron deliveries can also notify; tool handoffs, ordinary subagent replies, empty completions and `NO_REPLY` do not. Notification clicks open the permanent chat. VAPID keys and subscriptions live in `.batty/web-push`; `webPushSubject` is the configured VAPID contact subject.

## Browser diagnostics

Authenticated online clients report window errors, unhandled rejections, Vue errors and caught file-read/submission failures to `/api/browser-errors`. Reports include build/time, browser/platform family, stage, native error name, allowlisted diagnostic messages, asset-only stack locations, HTTP status and a random correlation ID. Failed requests used by main-chat banner handlers also include an allowlisted operation (bootstrap, history, push sync, version check, etc.), request-start/error visibility, whether the page suspended during the request, and the latest lifecycle/connection event. URLs, cursors and request bodies are not logged. Prompt text, filenames, images, response bodies and URL queries are excluded. Unknown messages are redacted. Background version and app-shell check failures are diagnostic-only; user and data request failures remain visible in the UI.

The private log is `.batty/browser-errors.json`: up to 200 reports, seven days of retention and hourly expiry. Inspect it with `jq . /var/lib/batty2/.batty/browser-errors.json`. Submission `correlationId` values also appear in `journalctl -u batty2.service`. Client/server limits are 10/20 reports per minute with duplicate suppression; telemetry failures are discarded without retries.

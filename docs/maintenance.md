# Maintenance mode

Batty's maintenance sidecar serves the same HTTPS origin while the main process and SQLite are offline. It runs independently of the Batty runtime, cron, sites, peers and the main database. The maintenance page takes precedence over working hours.

## Install on Linux

From a deployed Batty release with maintenance support, install `deploy/batty2-maintenance.service` under `/etc/systemd/system/`. Match its user, deployment root, main port if different (`BATTY_MAIN_PORT`), and provider auth path to the main unit. Give the sidecar the same provider credentials or provider-specific environment as the main model; do not load main's general-purpose environment file. Both processes use the SDK's credential store (including OAuth refreshes) and model catalog; the sidecar doesn't copy login material into maintenance status.

Create the marker directory with `sudo install -d -o roy -g roy -m 755 /var/lib/batty2/maintenance`. The nginx worker needs to traverse that path to stat `active.json`. The status file itself is owner-readable only.

Include `deploy/nginx-maintenance.conf` inside Batty's HTTPS server block. Add this to the start of its existing `location /`:

```nginx
if (-f /var/lib/batty2/maintenance/active.json) { return 418; }
```

Keep the primary Batty port private/loopback. The snippet expects Batty at the web origin's root and reserves `/maintenance/` and `/api/maintenance/`. It does not intercept a different installation's routes. Run `nginx -t` before reload. Enable and start `batty2-maintenance.service`. Verify `/api/maintenance/status` returns `{"active":false}` through the HTTPS origin and that regular Batty still works. The Linux deploy script restarts the running sidecar before pruning old releases. If a deployment finishes while maintenance is active, it leaves the sidecar and its release files in place until the next ordinary deployment. When the unit file changes, install the updated unit and run `sudo systemctl daemon-reload` before restarting the sidecar while maintenance is inactive.

## Run a migration

Use the local CLI as the Batty service user. Set `--task` to the purpose of the run, `--message` to the current step, and `--context` to the last verified checkpoint, known blockers and safe next step. Update the checkpoint when a step finishes or fails, including what can be resumed. Do not put secrets or raw logs in these fields: maintenance chat can send them to the model provider. Use `--context ''` to clear an outdated note. Only the explicit `status` command prints the checkpoint.

```sh
batty2 maintenance enter --url https://batty.example.org \
  --task 'Database migration' --message 'Preparing to stop Batty' \
  --context 'Copy and verify a separate database before replacing the original.'
sudo systemctl stop batty2.service
systemctl show -p ActiveState -p SubState -p Result batty2.service
# Confirm clean shutdown before the migration writes anything.
batty2 maintenance update --message 'Copying the database' \
  --context 'Batty stopped cleanly. The original database has not been replaced.'
# Run and validate the migration with a separate, restart-independent operator/job.
batty2 maintenance allow-start --message 'Starting Batty' --progress indeterminate \
  --context 'The migrated database passed validation and is installed.'
sudo systemctl start batty2.service
batty2 maintenance exit
```

If a systemd service runs the work, pass `--job-unit YOUR-JOB.service` to `enter` or `update` while that service is running. The CLI records its invocation ID. Chat can use that ID to distinguish the recorded job from a replacement invocation. Record the outcome with `--context` before the job exits.

`enter` requires the running main service and snapshots the actual main model and thinking level, not a configured default. It switches new public requests to the sidecar, then checks the public bootstrap path is actually gated. If the proxy is misconfigured, it clears the marker and exits before any service stop. It does not interrupt established streams or stop existing jobs; only the separate clean service stop checkpoints main runs and disconnects peers. Detached commands can outlive a service stop, so coordinate writers before touching migration inputs. If you are operating from an agent running inside Batty, hand off the stop, migration, and restart to an independent local shell or systemd job first.

The main startup guard refuses to open the database in the offline phase. `allow-start` enables startup but keeps the proxy gated. Main durable jobs may resume on startup. `exit` checks the main listener's health before clearing the marker. It does not perform migration validation or service rollback. `hold` blocks future main starts again without touching a running process; stop the main unit before resuming file maintenance. On a crash or reboot the marker remains; `batty2 maintenance status` shows the saved phase and update time. Inspect the operator job before continuing. Percentages are operator-reported; omit them or use `indeterminate` when no percentage is known.

## Owner access

The guest page reveals no operation details. An existing owner cookie works without another sign-in; otherwise the standard passkey authenticates at the same origin. Registration is only available in normal Batty.

The owner’s maintenance assistant uses Pi’s Bash tool, starting in the service user’s home. It can inspect logs and data, edit files and run the usual recovery commands while the main service is down. Commands have the service user’s existing OS permissions, including whatever sudo access that user already has. Treat the authenticated maintenance origin as having the same privileges as SSH into that account.

The current tab holds the chat in RAM. The transcript and tool results used to answer are sent to the configured model provider, not to main. Pi may keep oversized command output in a temporary file. Stopping a reply or disconnecting attempts to cancel its foreground command. It does not undo changes or guarantee stopping privileged or detached processes. Use an independent job for operations that must survive disconnects. On exit, the page returns to normal Batty.

# Artifacts

The Sites button opens the most recently viewed local site, or the newest site if none has been viewed. Use **Choose site** in the preview header to switch sites.

Files are available from their messages, including worker reports. Text files open in a read-only code view, with wrap and full download. Diffs and live browsers stay on messages.

`import_files` snapshots local files and returns `file:` artifact refs. `sites` with `action: "create"` returns a `site:` artifact ref for the live site. `read` gives the model an image to inspect; it does not attach it to a reply. To attach them to a message, place the selection on its own line. Agents put the selection before any caption. It works in user messages, agent assignments and reports, commentary, final replies, and scheduled messages.

```text
<batty-attachments>{"artifactRefs":["file:<id>","site:<id>"]}</batty-attachments>
```

In `subagent`, use `files` for worker inputs and `artifactRefs` to attach outputs to a report. The parent must select the intended refs in the user-facing reply; nothing is forwarded automatically. A selection can include `browserId` for a live browser in the current workspace; it does not start a browser or extend its lifetime. Markers in code examples are displayed as text.

Batty replaces selection markers with attachment cards. Live model history shows the selection for successfully delivered attachments in the original assistant turn. Batty reports actual deliveries separately, including when looking up an archived reply. Delivery metadata contains attachment names, not links or payloads. History does not send files again.

Only selected files cross installations.

## Restoring a pre-migration backup

If a backup predates the artifact-presentation migration, convert a separate copy before opening it with current Batty. Use an isolated checkout of `b59f97189c191430488bcb705d8ab93aa8131a50` and its `docs/artifact-presentation-migration.md` for the offline procedure. Keep the original backup unchanged.

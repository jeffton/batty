# Artifacts

The Sites button opens the most recently viewed local site, or the newest site if none has been viewed. Use **Choose site** in the preview header to switch sites.

Files are available from their messages, including worker reports. Text files open in a read-only code view, with wrap and full download. Diffs and live browsers stay on messages.

Use `import_files` or `sites` with `action: "create"` to get refs. To attach them to a message, place the selection on its own line. It works in user messages, agent assignments and reports, commentary, final replies, and scheduled messages.

```text
<batty-attachments>{"artifactRefs":["file:<id>","site:<id>"]}</batty-attachments>
```

In a worker report, the `artifactRefs` tool argument also selects attachments. The parent sees those refs, but must select them again in the reply that delivers them to the user. A selection can include `browserId` for a live browser in the current workspace; it does not start a browser or extend its lifetime. Markers in code examples are displayed as text.

Batty replaces selection markers with attachment cards. In the model context, Batty reports actual deliveries separately from reply text, including when looking up an archived reply with text. The delivery metadata contains attachment names, not selection markers, links, or payloads.

Only selected files cross installations. File refs also work as explicit inputs to a worker assignment.

## Restoring a pre-migration backup

If a backup predates the artifact-presentation migration, convert a separate copy before opening it with current Batty. Use an isolated checkout of `b59f97189c191430488bcb705d8ab93aa8131a50` and its `docs/artifact-presentation-migration.md` for the offline procedure. Keep the original backup unchanged.

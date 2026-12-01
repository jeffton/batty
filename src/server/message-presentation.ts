import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import type {
  AgentTurnFileChange,
  SentFileDescriptor,
  SiteAttachmentDescriptor,
} from "@/shared/types";
import { fileArtifactRef, siteArtifactRef } from "@/shared/artifacts";
import { readAttachmentText, type AttachmentSelection } from "@/shared/message-attachments";
export type { AttachmentSelection } from "@/shared/message-attachments";
import type { ArtifactResolver } from "./artifact-resolver";
import { decodeSiteAttachmentDescriptor } from "./site-attachments";

export interface MessagePresentation {
  sentFiles?: SentFileDescriptor[];
  sites?: SiteAttachmentDescriptor[];
  fileChanges?: AgentTurnFileChange[];
  importErrors?: string[];
  historical?: true;
}

export type PresentedAssistant = AssistantMessage & { battyPresentation?: MessagePresentation };
export type PresentedUserText = TextContent & { battyPresentation?: MessagePresentation };

type AttachmentMarkers = Pick<ReturnType<typeof readAttachmentText>, "selections" | "errors">;
export type SelectionResolver = (selection: AttachmentSelection) => Promise<MessagePresentation>;

export const ATTACHMENT_DELIVERY_INSTRUCTION = [
  "Get refs with import_files or sites action=create, or from worker reports. Attachments are per-message and are never copied to your reply automatically.",
  "When you present a file or site to the user, select its ref in that same reply, including commentary. Include only what you are delivering.",
  "A Batty delivery receipt in your reply history confirms the attachment was sent. The original selection marker is removed; do not resend an attachment just because the marker is absent.",
  'Put the selection on its own line: <batty-attachments>{"artifactRefs":["file:…","site:…"]}</batty-attachments>',
  'For an intermediate worker report: subagent({action:"report",prompt:"…",artifactRefs:["file:…"]}).',
  "Either accepts browserId for a live browser in this workspace. Only selected files cross installations.",
].join("\n");

export function extractMessageAttachments(message: AssistantMessage): AttachmentMarkers {
  const markers: AttachmentMarkers = { selections: [], errors: [] };
  message.content = message.content.flatMap<AssistantMessage["content"][number]>((part) => {
    if (part.type !== "text") return [part];
    const parsed = readAttachmentText(part.text);
    markers.selections.push(...parsed.selections);
    markers.errors.push(...parsed.errors);
    return parsed.text === part.text || parsed.text.trim() ? [{ ...part, text: parsed.text }] : [];
  });
  return markers;
}

export async function resolveMessageAttachments(
  { selections, errors }: AttachmentMarkers,
  resolve: SelectionResolver,
) {
  const presentation: MessagePresentation = {};
  const failures = [...errors];
  const refs = new Set<string>();
  const browsers = new Set<string>();
  for (const { artifactRefs, browserId } of selections) {
    try {
      const selected = (artifactRefs ?? []).filter((ref) => !refs.has(ref));
      if (!selected.length && (!browserId || browsers.has(browserId))) continue;
      const resolved = await resolve({
        ...(selected.length ? { artifactRefs: [...new Set(selected)] } : {}),
        ...(browserId && !browsers.has(browserId) ? { browserId } : {}),
      });
      if (resolved.sentFiles?.length) (presentation.sentFiles ??= []).push(...resolved.sentFiles);
      if (resolved.sites?.length) (presentation.sites ??= []).push(...resolved.sites);
      selected.forEach((ref) => refs.add(ref));
      if (browserId) browsers.add(browserId);
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  return { presentation, failures };
}

export async function selectMessageAttachments(
  parsed: ReturnType<typeof readAttachmentText>,
  resolve: SelectionResolver,
) {
  const { presentation, failures } = await resolveMessageAttachments(parsed, resolve);
  if (failures.length) throw new Error(attachmentFailureText(failures));
  return presentation;
}

export function attachmentFailureText(failures: string[]) {
  return [...new Set(failures)]
    .map((failure) => `Attachment selection failed: ${failure}`)
    .join("\n");
}

export function mergePresentation(
  existing: MessagePresentation | undefined,
  next: MessagePresentation,
) {
  const merged = { ...existing, ...next };
  if (next.sentFiles?.length && existing?.sentFiles?.length)
    merged.sentFiles = [
      ...new Map(
        [...existing.sentFiles, ...next.sentFiles].map((item) => [item.id, item]),
      ).values(),
    ];
  if (next.sites?.length && existing?.sites?.length)
    merged.sites = [
      ...new Map([...existing.sites, ...next.sites].map((item) => [item.id, item])).values(),
    ];
  return merged;
}

export async function applyMessageAttachments(
  message: PresentedAssistant,
  resolve: SelectionResolver,
) {
  const markers = extractMessageAttachments(message);
  if (!["stop", "toolUse", "length"].includes(message.stopReason)) return;
  const { presentation, failures } = await resolveMessageAttachments(markers, resolve);
  if (Object.keys(presentation).length)
    message.battyPresentation = mergePresentation(message.battyPresentation, presentation);
  if (failures.length)
    message.content.push({ type: "text", text: `\n\n${attachmentFailureText(failures)}` });
}

export async function resolvePresentation(
  resolver: ArtifactResolver,
  { artifactRefs, browserId }: AttachmentSelection,
  browser: (id: string) => Promise<Extract<SiteAttachmentDescriptor, { kind: "browser" }>>,
): Promise<MessagePresentation> {
  const { sentFiles, sites: localSites } = await resolver.resolve(artifactRefs ?? []);
  const sites: SiteAttachmentDescriptor[] = localSites;
  if (browserId) sites.push(await browser(browserId));
  return {
    ...(sentFiles.length ? { sentFiles } : {}),
    ...(sites.length ? { sites } : {}),
  };
}

export function attachmentDeliveryReceipt(presentation?: MessagePresentation) {
  const attachments = [
    ...(presentation?.sentFiles ?? []).map((file) => `file ${JSON.stringify(file.name)}`),
    ...(presentation?.sites ?? []).map((descriptor) => {
      const site = decodeSiteAttachmentDescriptor(descriptor);
      return site.kind === "browser" ? "a live browser" : `site ${JSON.stringify(site.name)}`;
    }),
  ];
  return attachments.length ? `[Batty delivery receipt: attached ${attachments.join(", ")}]` : "";
}

export function describePresentation(text: string, presentation?: MessagePresentation): string {
  const refs = [
    ...(presentation?.sentFiles ?? []).map((file) =>
      JSON.stringify({ ref: fileArtifactRef(file.id), name: file.name }),
    ),
    ...(presentation?.sites ?? [])
      .map(decodeSiteAttachmentDescriptor)
      .filter((site) => site.kind === "site")
      .map((site) => JSON.stringify({ ref: siteArtifactRef(site.id), name: site.name })),
  ];
  const errors = presentation?.importErrors ?? [];
  return [
    text,
    ...(refs.length ? ["Available attachment refs (not forwarded automatically):", ...refs] : []),
    ...(errors.length ? ["Remote file import failed:", ...errors] : []),
  ].join("\n");
}

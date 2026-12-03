import fs from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import { RpcError, type RpcReply } from "../shared/rpc";
import type { SentFileDescriptor, UiMessage } from "../shared/types";
import type { NodeMessage, NodeOutputs, NodePresentation } from "../shared/node-api";
import type { RemoteWorkers } from "./remote-workers";
import { storeSentFiles } from "./send-files";
import { describePresentation } from "./message-presentation";
import { projectRemoteSender } from "./remote-transcript-projection";

class PermanentFileImportError extends Error {}

export class RemoteTranscriptFiles {
  private readonly importedFiles = new Map<string, Promise<SentFileDescriptor>>();

  constructor(
    private readonly remotes: RemoteWorkers,
    private readonly directory: string,
  ) {}

  async importMessage(node: string, message: NodeMessage): Promise<UiMessage> {
    if (message.role === "assistant") {
      const { presentation, ...assistant } = message;
      const imported = await this.importPresentation(node, presentation);
      return {
        ...assistant,
        sentFiles: imported?.sentFiles,
        blocks: imported?.importErrors?.length
          ? [
              ...assistant.blocks,
              {
                type: "text",
                text: describePresentation("", { importErrors: imported.importErrors }).trim(),
              },
            ]
          : assistant.blocks,
      };
    }
    if (message.role !== "custom") return message;
    message = projectRemoteSender(message, node, this.remotes.connection(node).label);
    if (!message.data) return message;
    const key = message.customType.startsWith("batty-runtime-notice:")
      ? "runtimePresentation"
      : "presentation";
    const { inputFiles, ...data } = message.data;
    const presentation = await this.importPresentation(
      node,
      data[key] as NodePresentation | undefined,
    );
    const inputs = Array.isArray(inputFiles)
      ? await this.importPresentation(node, { sentFiles: inputFiles })
      : undefined;
    return {
      ...message,
      data: {
        ...data,
        [key]: presentation,
        ...(inputs?.sentFiles ? { inputFiles: inputs.sentFiles } : {}),
        ...(inputs?.importErrors ? { inputFileImportErrors: inputs.importErrors } : {}),
      },
    };
  }

  async importPresentation(
    node: string,
    presentation?: NodePresentation,
  ): Promise<NodePresentation | undefined> {
    if (!presentation) return undefined;
    const imports = await Promise.all(
      (presentation.sentFiles ?? []).map((file) => this.importSelectedFile(node, file)),
    );
    const sentFiles = imports.flatMap((result) => (result.file ? [result.file] : []));
    const importErrors = [
      ...new Set([
        ...(presentation.importErrors ?? []),
        ...imports.flatMap((result) => (result.error ? [result.error] : [])),
      ]),
    ];
    return {
      ...(sentFiles.length ? { sentFiles } : {}),
      ...(importErrors.length ? { importErrors } : {}),
    };
  }

  private async importSelectedFile(node: string, file: SentFileDescriptor) {
    const key = `${node}:${file.downloadUrl}`;
    let pending = this.importedFiles.get(key);
    if (!pending) {
      pending = this.importFile(node, file);
      this.importedFiles.set(key, pending);
    }
    try {
      return { file: await pending };
    } catch (error) {
      if (!(error instanceof PermanentFileImportError) && this.importedFiles.get(key) === pending)
        this.importedFiles.delete(key);
      return { error: `${file.name}: ${String(error)}` };
    }
  }

  private async importFile(node: string, file: SentFileDescriptor) {
    const connection = this.remotes.connection(node);
    // Reverse peers have no network address. Their manifests contain app-relative paths;
    // the URL only parses the manifest, while bytes travel over the authenticated node route.
    const base = new URL(
      connection.transport === "reverse" ? "http://batty.invalid/" : connection.url!,
    );
    if (!URL.canParse(file.downloadUrl, base))
      throw new PermanentFileImportError("Remote file URL is invalid");
    const source = new URL(file.downloadUrl, base);
    if (source.origin !== base.origin)
      throw new PermanentFileImportError("Remote file URL has a foreign origin");
    const match = /\/api\/sent-files\/([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(source.pathname);
    if (!match) throw new PermanentFileImportError("Remote file does not use a sent-file manifest");
    const toolCallId = `remote-${node}-${match.slice(1).join("-")}`;
    let response: RpcReply<NodeOutputs["node.file"], never>;
    try {
      response = await this.remotes.requestNode(
        connection,
        "node.file",
        {
          workspaceId: decodeURIComponent(match[1]!),
          sessionId: decodeURIComponent(match[2]!),
          toolCallId: decodeURIComponent(match[3]!),
          fileId: decodeURIComponent(match[4]!),
        },
        { signal: AbortSignal.timeout(30_000) },
      );
    } catch (error) {
      const message = `Remote file ${error instanceof RpcError ? error.code : String(error)}`;
      if (
        error instanceof RpcError &&
        ["NOT_FOUND", "UNAUTHORIZED", "FORBIDDEN", "BAD_INPUT"].includes(error.code)
      )
        throw new PermanentFileImportError(message);
      throw new Error(message);
    }
    if (!response.body) throw new Error("Remote file has no byte stream");
    const directory = await fs.mkdtemp(path.join(this.directory, "download-"));
    try {
      const temporary = path.join(directory, "attachment");
      await pipeline(
        Readable.fromWeb(response.body),
        createWriteStream(temporary, { mode: 0o600 }),
      );
      const [imported] = await storeSentFiles({
        rootDir: this.remotes.runtime.config.sentFilesDir,
        baseUrl: this.remotes.runtime.config.baseUrl,
        workspaceId: `remote-${node}`,
        sessionId: match[2]!,
        toolCallId,
        cwd: directory,
        paths: [temporary],
        names: [response.value.name],
        reuseExisting: true,
      });
      return imported!;
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }
}

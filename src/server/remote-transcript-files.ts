import fs from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { RpcError, type RpcReply } from "../shared/rpc";
import type { SentFileDescriptor, UiMessage } from "../shared/types";
import type { NodeMessage, NodeOutputs, NodePresentation } from "../shared/node-api";
import type { RemoteWorkers } from "./remote-workers";
import { storeSentFiles } from "./send-files";
import { MAX_WORKER_FILE_BYTES } from "./worker-files";
import { describePresentation } from "./message-presentation";
import { projectRemoteSender } from "./remote-transcript-projection";
import { exportedFileKey } from "./remote-presentation";

class PermanentFileImportError extends Error {}

export class RemoteTranscriptFiles {
  private readonly importedFiles = new Map<string, Promise<SentFileDescriptor>>();

  constructor(
    private readonly remotes: RemoteWorkers,
    private readonly directory: string,
    private readonly maxFileBytes = MAX_WORKER_FILE_BYTES,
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
    const remaining = { bytes: this.maxFileBytes };
    const imports = [];
    for (const file of presentation.sentFiles ?? [])
      imports.push(await this.importSelectedFile(node, file, remaining));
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

  private async importSelectedFile(
    node: string,
    file: SentFileDescriptor,
    remaining: { bytes: number },
  ) {
    try {
      return { file: await this.importFile(node, file, remaining) };
    } catch (error) {
      return { error: `${file.name}: ${String(error)}` };
    }
  }

  private async importFile(node: string, file: SentFileDescriptor, remaining: { bytes: number }) {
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
    const identity = exportedFileKey({ downloadUrl: source.href });
    if (!identity)
      throw new PermanentFileImportError("Remote file does not use a sent-file manifest");
    const key = JSON.stringify([node, connection.grantId, identity]);
    const existing = this.importedFiles.get(key);
    if (existing) {
      const file = await existing;
      if (file.size > remaining.bytes) throw new Error("Remote presentation exceeds size limit");
      remaining.bytes -= file.size;
      return file;
    }
    const pending = this.downloadFile(connection, identity, key, remaining);
    this.importedFiles.set(key, pending);
    try {
      return await pending;
    } catch (error) {
      if (!(error instanceof PermanentFileImportError)) this.importedFiles.delete(key);
      throw error;
    }
  }

  private async downloadFile(
    connection: ReturnType<RemoteWorkers["connection"]>,
    identity: NonNullable<ReturnType<typeof exportedFileKey>>,
    key: string,
    remaining: { bytes: number },
  ) {
    let response: RpcReply<NodeOutputs["node.file"], never>;
    try {
      response = await this.remotes.requestNode(connection, "node.file", identity, {
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      const message = `Remote file ${error instanceof RpcError ? error.code : String(error)}`;
      if (
        error instanceof RpcError &&
        ["NOT_FOUND", "UNAUTHORIZED", "BAD_INPUT"].includes(error.code)
      )
        throw new PermanentFileImportError(message);
      throw new Error(message);
    }
    if (!response.body) throw new Error("Remote file has no byte stream");
    if (typeof response.value.size === "number" && response.value.size > this.maxFileBytes) {
      await response.body.cancel().catch(() => {});
      throw new PermanentFileImportError("Remote file exceeds size limit");
    }
    if (typeof response.value.size === "number" && response.value.size > remaining.bytes) {
      await response.body.cancel().catch(() => {});
      throw new Error("Remote presentation exceeds size limit");
    }
    const directory = await fs.mkdtemp(path.join(this.directory, "download-"));
    try {
      const temporary = path.join(directory, "attachment");
      const maxFileBytes = this.maxFileBytes;
      let received = 0;
      await pipeline(
        Readable.fromWeb(response.body),
        new Transform({
          transform(chunk, _encoding, callback) {
            received += chunk.length;
            if (received > maxFileBytes) {
              callback(new PermanentFileImportError("Remote file exceeds size limit"));
              return;
            }
            if (chunk.length > remaining.bytes) {
              remaining.bytes = 0;
              callback(new Error("Remote presentation exceeds size limit"));
              return;
            }
            remaining.bytes -= chunk.length;
            callback(null, chunk);
          },
        }),
        createWriteStream(temporary, { mode: 0o600 }),
      );
      const [imported] = await storeSentFiles({
        rootDir: this.remotes.runtime.config.sentFilesDir,
        baseUrl: this.remotes.runtime.config.baseUrl,
        workspaceId: `remote-${connection.id}`,
        sessionId: identity.sessionId,
        toolCallId: createHash("sha256").update(key).digest("hex"),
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

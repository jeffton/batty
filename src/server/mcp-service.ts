import { randomUUID } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getPackageDir, type McpServerConfig } from "@earendil-works/pi-coding-agent";
import { mcpNamespace, mcpServerSummary, toLlmContent } from "@earendil-works/pi-mcp";
import { Type } from "typebox";
import type { AppConfig } from "./config";
import type { McpAuthAttempt, McpSettingsResponse, McpStatus } from "@/shared/types";
import { stateDirPath } from "./options";
import type { ToolRegistration } from "@earendil-works/pi-durable";

// Pi's public extension is tied to ExtensionAPI. These version-pinned lower-level
// modules implement the same transports, config validation, OAuth, and reconnects
// without creating a coding-agent session. Keep the boundary isolated here.
async function nativeModule(name: string): Promise<any> {
  return import(pathToFileURL(path.join(getPackageDir(), "dist", name)).href);
}

export class McpService {
  private session?: Promise<any[]>;
  private publish?: (tools: ToolRegistration[]) => void;
  private active?: any[];
  private readonly attempts = new Map<
    string,
    {
      state: any;
      controller: AbortController;
      input?: (url: string | undefined) => void;
      task?: Promise<void>;
    }
  >();
  private readonly attemptListeners = new Set<(attempt: McpAuthAttempt) => void>();

  subscribeAttempts(listener: (attempt: McpAuthAttempt) => void): () => void {
    this.attemptListeners.add(listener);
    return () => this.attemptListeners.delete(listener);
  }

  listAuthAttempts(): McpAuthAttempt[] {
    return [...this.attempts.keys()].map((id) => this.getAuthAttempt(id));
  }

  private emitAttempt(id: string): void {
    for (const listener of this.attemptListeners) listener(this.getAuthAttempt(id));
  }

  private closing = false;
  private constructor(
    private readonly config: AppConfig,
    private readonly modules: any,
  ) {}

  static async create(config: AppConfig): Promise<McpService> {
    const [runtime, settings, auth, backend, core] = await Promise.all([
      nativeModule("extensions/mcp/runtime.js"),
      nativeModule("extensions/mcp/config.js"),
      nativeModule("extensions/mcp/oauth.js"),
      nativeModule("core/auth-storage.js"),
      nativeModule("core/mcp-servers.js"),
    ]);
    return new McpService(config, { runtime, settings, auth, backend, core });
  }

  // Shared stdio processes resolve relative commands and paths from Batty's
  // global data directory, never from a caller's workspace.
  private get runtimeCwd(): string {
    return this.config.battyDir;
  }

  private file(): string {
    return path.join(stateDirPath(this.config.battyDir), "mcp.json");
  }

  private loaded(): any {
    return this.modules.settings.loadMcpConfig({
      agentDir: stateDirPath(this.config.battyDir),
      cwd: this.runtimeCwd,
      projectTrusted: false,
    });
  }

  readSettings(): McpSettingsResponse {
    const loaded = this.loaded();
    return {
      servers: loaded.servers.map((entry: any) => ({
        name: entry.name,
        config: entry.config,
      })),
      errors: loaded.errors,
    };
  }

  async setServer(name: string, server: McpServerConfig): Promise<any> {
    const validated = this.modules.core.validateMcpServerConfig(name, server);
    if (typeof validated === "string")
      throw Object.assign(new Error(validated), { statusCode: 400 });
    this.modules.settings.addMcpServerConfig(this.file(), name, validated);
    await this.invalidate();
    return this.readSettings();
  }

  async removeServer(name: string): Promise<any> {
    if (!this.modules.settings.removeMcpServerConfig(this.file(), name))
      throw Object.assign(new Error("MCP server not found"), { statusCode: 404 });
    await this.invalidate();
    return this.readSettings();
  }

  publishTo(publish: (tools: ToolRegistration[]) => void) {
    this.publish = publish;
    publish(this.registrations(this.active ?? []));
  }

  async connect() {
    await this.connections();
  }

  async prepareRecovery(
    database: import("@earendil-works/pi-durable/storage/sqlite").SqliteExecutor,
  ) {
    // A recovering child can be scheduled before its script runs discovery again.
    const pending = await database.get(`SELECT 1 FROM tasks INDEXED BY tasks_by_status
      WHERE status IN ('pending', 'running', 'waiting', 'sleeping', 'completing')
        AND kind='pi.tool' AND json_extract(record, '$.input.call.name') GLOB 'mcp__*' LIMIT 1`);
    if (pending) await this.connect();
  }

  private connections(): Promise<any[]> {
    if (this.closing) throw new Error("MCP service is closed");
    if (!this.session) {
      const pending = this.open();
      this.session = pending;
      pending.catch(() => {
        if (this.session === pending) this.session = undefined;
      });
    }
    return this.session;
  }

  private async open(): Promise<any[]> {
    const { runtime, auth, backend } = this.modules;
    const agentDir = stateDirPath(this.config.battyDir);
    const credentials = new auth.McpOAuthCredentialStore(
      new backend.FileAuthStorageBackend(path.join(agentDir, "mcp-auth.json")),
      agentDir,
    );
    const connections = this.loaded()
      .servers.filter((entry: any) => entry.config.enabled !== false)
      .map(
        (entry: any) =>
          new runtime.McpServerConnection({
            entry,
            cwd: this.runtimeCwd,
            credentials,
            createTransport: runtime.createDefaultTransport,
            onTools: () => {
              if (this.active === connections) this.publish?.(this.registrations(connections));
            },
            log: new runtime.McpServerLog(path.join(agentDir, "mcp.log")),
          }),
      );
    this.active = connections;
    await Promise.all(connections.map((connection: any) => connection.getClient().catch(() => {})));
    return connections;
  }

  discoveryNamespaces() {
    return this.readSettings()
      .servers.filter(
        ({ config }) =>
          config.enabled !== false &&
          (config.exposure !== "hidden" ||
            Object.values(config.toolExposure ?? {}).some((mode) => mode !== "hidden")),
      )
      .map(({ name, config }) => ({
        name: mcpNamespace(name),
        description: mcpServerSummary(config.description, undefined),
      }));
  }

  private registrations(connections: any[]): ToolRegistration[] {
    return connections.flatMap((connection: any) =>
      connection.tools
        .filter(
          (tool: any) =>
            this.modules.core.getMcpToolExposure(connection.entry.config, tool.name) !== "hidden",
        )
        .map((tool: any) => ({
          name: `mcp__${connection.name}__${tool.name}`.replace(/[^A-Za-z0-9_]/g, "_"),
          description: tool.description ?? tool.name,
          callers: ["tools"],
          structuredOutputSchema: Type.Object({
            content: Type.Array(Type.Any()),
            structuredContent: Type.Optional(Type.Any()),
            isError: Type.Optional(Type.Boolean()),
          }),
          namespace: {
            name: mcpNamespace(connection.name),
            description: mcpServerSummary(
              connection.entry.config.description,
              connection.instructions,
            ),
          },
          parameters: Type.Unsafe({
            ...tool.inputSchema,
            type: "object",
            properties: tool.inputSchema.properties ?? {},
          }),
          execute: async (args: any, _api: any, ctx: any) => {
            if (
              this.active !== connections ||
              !connection.tools.some((current: any) => current.name === tool.name)
            )
              throw new Error(`MCP tool no longer available: ${connection.name}.${tool.name}`);
            const result = await connection.callTool(tool.name, args, { signal: ctx.abortSignal });
            return {
              output: toLlmContent(result),
              structuredOutput: result,
              isError: result.isError === true,
              details: { server: connection.name, tool: tool.name },
            };
          },
        })),
    );
  }

  async catalog(): Promise<
    Array<{ tool: ToolRegistration; exposure: "direct" | "deferred" | "codemode" }>
  > {
    const tools = this.registrations(await this.connections());
    const exposures = new Map<string, "direct" | "deferred" | "codemode">();
    for (const connection of await this.connections())
      for (const tool of connection.tools) {
        const exposure = this.modules.core.getMcpToolExposure(connection.entry.config, tool.name);
        if (exposure !== "hidden")
          exposures.set(
            `mcp__${connection.name}__${tool.name}`.replace(/[^A-Za-z0-9_]/g, "_"),
            exposure,
          );
      }
    return tools.map((tool) => ({ tool, exposure: exposures.get(tool.name)! }));
  }

  async getStatus(): Promise<McpStatus> {
    const connections = await this.connections();
    const agentDir = stateDirPath(this.config.battyDir);
    const credentials = new this.modules.auth.McpOAuthCredentialStore(
      new this.modules.backend.FileAuthStorageBackend(path.join(agentDir, "mcp-auth.json")),
      agentDir,
    );
    const loaded = this.loaded();
    return {
      servers: loaded.servers.map((entry: any) => {
        const connection = connections.find((connection: any) => connection.name === entry.name);
        return {
          name: entry.name,
          state: connection?.state ?? "disabled",
          error: connection?.error,
          source: entry.source,
          tools: (connection?.tools ?? []).map((tool: any) => ({
            name: tool.name,
            description: tool.description,
            exposure: this.modules.core.getMcpToolExposure(entry.config, tool.name),
          })),
          usesOAuth: !!connection?.oauthUrl,
          hasOAuthCredentials: !!(
            connection?.oauthUrl && credentials.tokens(entry.name, connection.oauthUrl)
          ),
        };
      }),
      errors: loaded.errors,
    };
  }

  async reconnect(name: string): Promise<any> {
    const connection = (await this.connections()).find((value: any) => value.name === name);
    if (!connection) throw new Error(`Unknown MCP server: ${name}`);
    await connection.reconnect();
    return this.getStatus();
  }

  async logout(name: string): Promise<any> {
    const connection = (await this.connections()).find((value: any) => value.name === name);
    if (!connection) throw new Error(`Unknown MCP server: ${name}`);
    await connection.signOut();
    return this.getStatus();
  }

  startAuth(name: string): any {
    if (this.closing) throw new Error("MCP service is closed");
    if ([...this.attempts.values()].some((attempt) => attempt.state.status === "pending"))
      throw Object.assign(new Error("MCP sign-in already pending"), { statusCode: 409 });
    const attempt: {
      state: any;
      controller: AbortController;
      input?: (url: string | undefined) => void;
      task?: Promise<void>;
    } = {
      state: {
        attemptId: randomUUID(),
        serverName: name,
        status: "pending",
      },
      controller: new AbortController(),
    };
    this.attempts.set(attempt.state.attemptId, attempt);
    this.emitAttempt(attempt.state.attemptId);
    attempt.task = (async () => {
      try {
        const connection = (await this.connections()).find((value: any) => value.name === name);
        if (!connection?.oauthUrl) throw new Error(`MCP server does not use OAuth: ${name}`);
        if (attempt.state.status !== "pending") return;
        const agentDir = stateDirPath(this.config.battyDir);
        const credentials = new this.modules.auth.McpOAuthCredentialStore(
          new this.modules.backend.FileAuthStorageBackend(path.join(agentDir, "mcp-auth.json")),
          agentDir,
        );
        await this.modules.auth.signInMcpServer({
          serverUrl: connection.oauthUrl,
          store: credentials.forServer(name, connection.oauthUrl),
          settings: connection.oauthSettings(),
          challenge: connection.challenge,
          signal: attempt.controller.signal,
          prompt: {
            showAuthorizationUrl: (url: URL) => {
              attempt.state.authorizationUrl = url.href;
              this.emitAttempt(attempt.state.attemptId);
            },
            promptForRedirectUrl: (signal: AbortSignal) =>
              new Promise<string | undefined>((resolve) => {
                const finish = (value?: string) => {
                  signal.removeEventListener("abort", abort);
                  attempt.input = undefined;
                  resolve(value);
                };
                const abort = () => finish();
                attempt.input = finish;
                if (signal.aborted || attempt.state.status !== "pending") finish();
                else signal.addEventListener("abort", abort, { once: true });
              }),
          },
        });
        if (attempt.state.status === "pending") {
          await connection.reconnect();
          if (attempt.state.status === "pending") {
            attempt.state.status = "completed";
            this.emitAttempt(attempt.state.attemptId);
          }
        }
      } catch (error) {
        if (attempt.state.status === "pending") {
          attempt.state.status = "failed";
          attempt.state.error = String(error);
          this.emitAttempt(attempt.state.attemptId);
        }
      }
    })();
    return { ...attempt.state };
  }

  private attempt(id: string) {
    const attempt = this.attempts.get(id);
    if (!attempt) throw Object.assign(new Error("MCP sign-in not found"), { statusCode: 404 });
    return attempt;
  }
  getAuthAttempt(id: string): McpAuthAttempt {
    const state = this.attempt(id).state;
    return {
      attemptId: state.attemptId,
      serverName: state.serverName,
      status: state.status,
      ...(state.authorizationUrl ? { authorizationUrl: state.authorizationUrl } : {}),
      ...(state.prompt ? { prompt: state.prompt } : {}),
      ...(state.error ? { error: state.error } : {}),
    };
  }
  async completeAuth(id: string, callbackUrl: string): Promise<any> {
    const attempt = this.attempt(id);
    if (attempt.state.status !== "pending" || !attempt.input)
      throw Object.assign(new Error("MCP sign-in is not awaiting a callback"), { statusCode: 409 });
    attempt.input(callbackUrl);
    return this.getAuthAttempt(id);
  }
  async cancelAuth(id: string): Promise<any> {
    const attempt = this.attempt(id);
    if (attempt.state.status === "pending") {
      attempt.state.status = "cancelled";
      this.emitAttempt(id);
      attempt.controller.abort();
      attempt.input?.(undefined);
    }
    return this.getAuthAttempt(id);
  }

  private async invalidate(): Promise<void> {
    const active = this.active;
    this.session = undefined;
    this.active = undefined;
    if (!this.closing) this.publish?.([]);
    if (!active) return;
    await Promise.all(active.map((connection: any) => connection.close()));
    if (!this.closing) await this.connect();
  }
  async dispose(): Promise<void> {
    this.closing = true;
    for (const id of this.attempts.keys()) await this.cancelAuth(id);
    await Promise.all([...this.attempts.values()].map((attempt) => attempt.task));
    await this.invalidate();
  }
}

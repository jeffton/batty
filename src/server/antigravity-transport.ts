import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const toolPolicy = (offeredTools: readonly string[]) => `
const { readFileSync } = require("node:fs");
const offered = new Set(${JSON.stringify(offeredTools)});
const { toolCall } = JSON.parse(readFileSync(0, "utf8"));
const permit = toolCall.name === "call_mcp_tool"
  ? toolCall.args.ServerName === "batty" && offered.has(toolCall.args.ToolName)
  : toolCall.name.startsWith("mcp_batty_") && offered.has(toolCall.name.slice("mcp_batty_".length));
process.stdout.write(JSON.stringify(permit
  ? { decision: "allow" }
  : { decision: "deny", reason: "Use the equivalent Batty MCP tool in the assigned workspace." }));
`;

export async function createAntigravityWorkspace(
  offeredTools: readonly string[] = [],
  root = tmpdir(),
) {
  const cwd = await mkdtemp(join(root, "batty-antigravity-"));
  const directory = join(cwd, ".agents");
  const policyFile = join(directory, "batty-tool-policy.cjs");
  const hooks = {
    batty: {
      PreToolUse: [
        {
          matcher: "*",
          hooks: [
            {
              type: "command",
              command: "node ./batty-tool-policy.cjs",
            },
          ],
        },
      ],
    },
  };
  const close = () => rm(cwd, { force: true, recursive: true });
  try {
    await mkdir(directory);
    await writeFile(policyFile, toolPolicy(offeredTools), { mode: 0o600 });
    await writeFile(join(directory, "hooks.json"), JSON.stringify(hooks), { mode: 0o600 });
    return { cwd, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export function antigravityEnvironment() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(?:PATH|HOME|USER|USERNAME|LOGNAME|SHELL|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT|TMPDIR|TEMP|TMP|XDG_(?:CONFIG|DATA|STATE|CACHE|RUNTIME)_HOME|XDG_(?:CONFIG|DATA)_DIRS|XDG_RUNTIME_DIR|LANG|LANGUAGE|LC_[A-Z_]+|TZ|(?:HTTP|HTTPS|ALL|NO)_PROXY|SSL_CERT_(?:FILE|DIR))$/i.test(
        name,
      ),
    ),
  );
}

type Id = string | number;

type Message = {
  id?: Id;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
};

export class AntigravityTransport {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly lines: ReturnType<typeof createInterface>;
  private readonly exited: Promise<void>;
  private readonly pending = new Map<
    Id,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private failure?: Error;
  private nextId = 0;

  constructor(
    cwd: string,
    executable: string,
    private readonly onMessage: (message: Message) => void,
  ) {
    this.child = spawn(
      executable,
      ["acp", "--process-per-session", "--include-default-customizations=false"],
      {
        cwd,
        env: antigravityEnvironment(),
        detached: process.platform !== "win32",
        stdio: "pipe",
      },
    );
    this.exited = new Promise((resolve) => {
      this.child.once("exit", (code, signal) => {
        this.fail(new Error(`Antigravity ACP exited (${signal ?? code})`));
        resolve();
      });
      this.child.once("error", () => resolve());
    });
    // The CLI's diagnostics may include configuration and other private data.
    this.child.stderr.resume();
    this.child.on("error", (error) => this.fail(error));
    this.child.stdin.on("error", (error) => this.fail(error));
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.lines.on("line", (line) => this.receive(line));
    this.lines.once("close", () => this.fail(new Error("Antigravity ACP closed its output")));
  }

  private receive(line: string) {
    if (this.failure) return;
    try {
      const message = JSON.parse(line) as Message;
      if (message.method) {
        this.onMessage(message);
        return;
      }
      const id = message.id;
      if (id === undefined) return;
      const request = this.pending.get(id);
      if (!request) return;
      this.pending.delete(id);
      if (message.error) {
        request.reject(
          new Error(`Antigravity ACP (${message.error.code}): ${message.error.message}`),
        );
      } else {
        request.resolve(message.result);
      }
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  fail(error: Error) {
    this.failure ??= error;
    for (const request of this.pending.values()) request.reject(this.failure);
    this.pending.clear();
  }

  private send(message: Message) {
    if (this.failure) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  request<T>(method: string, params: object): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (result) => resolve(result as T), reject });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: object) {
    this.send({ method, params });
  }

  respond(id: Id, result: object) {
    this.send({ id, result });
  }

  unsupported(id: Id) {
    this.send({ id, error: { code: -32601, message: "Client method is unsupported" } });
  }

  async close() {
    this.lines.close();
    this.child.stdin.end();
    this.signal("SIGTERM");
    const escalation = setTimeout(() => this.signal("SIGKILL"), 500);
    try {
      await this.exited;
    } finally {
      clearTimeout(escalation);
      if (process.platform !== "win32") this.signal("SIGKILL");
      this.child.stdout.destroy();
      this.child.stderr.destroy();
    }
  }

  private signal(signal: NodeJS.Signals) {
    const pid = this.child.pid;
    if (pid === undefined) return;
    if (process.platform === "win32") {
      this.child.kill(signal);
      return;
    }
    try {
      process.kill(-pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
}

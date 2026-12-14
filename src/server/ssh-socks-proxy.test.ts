// @vitest-environment node
import { expect, test, vi } from "vite-plus/test";
import fs from "node:fs/promises";
import { watch } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { SshSocksProxy } from "./ssh-socks-proxy";

test.skipIf(process.platform !== "linux")(
  "one cancelled waiter does not cancel another worker's SSH startup",
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "batty-shared-proxy-"));
    const executable = path.join(root, "ssh.cjs");
    await fs.writeFile(
      executable,
      `#!/usr/bin/env node
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const port = Number(process.argv[process.argv.indexOf('-D') + 1].split(':')[1]);
const timer = setInterval(() => {
  if (!fs.existsSync(path.join(__dirname, 'ready'))) return;
  clearInterval(timer);
  net.createServer(socket => socket.on('data', () => socket.end(Buffer.from([5,0])))).listen(path.join(__dirname, 'socks.sock'), () => {
    process.stderr.write('Local forwarding listening on 127.0.0.1 port ' + port + '.\\n');
  });
}, 20);
`,
      { mode: 0o700 },
    );
    const socket = path.join(root, "socks.sock");
    const { createServer, createConnection } = net;
    const listen = vi.spyOn(net, "createServer").mockImplementation(() => {
      const server = createServer();
      const bind = server.listen.bind(server);
      vi.spyOn(server, "listen").mockImplementation((...args) => bind(socket, args.at(-1)));
      return server;
    });
    const connect = vi
      .spyOn(net, "createConnection")
      .mockImplementation(() => createConnection(socket));
    const proxy = new SshSocksProxy("test", executable, async () => 1);
    proxy.setPersistenceRoot(root);
    const firstController = new AbortController();
    const secondController = new AbortController();
    const receipt = path.join(root, "ssh-proxy.json");
    let cancellation: Promise<void> | undefined;
    try {
      const { promise: published, resolve: receiptWritten } = Promise.withResolvers<void>();
      watch(root, { signal: firstController.signal }, (event, filename) => {
        if (event === "rename" && filename === "ssh-proxy.json") receiptWritten();
      });
      const first = proxy.ensureStarted(firstController.signal);
      await Promise.race([published, first]);
      const second = proxy.ensureStarted(secondController.signal);
      const cancelFirst = async () => {
        firstController.abort(new Error("First worker stopped"));
        await expect(first).rejects.toThrow("First worker stopped");
        const { pid } = JSON.parse(await fs.readFile(receipt, "utf8"));
        expect(() => process.kill(pid, 0)).not.toThrow();
        await fs.writeFile(path.join(root, "ready"), "");
      };
      cancellation = cancelFirst();
      const [url] = await Promise.all([second, cancellation]);
      expect(url).toBe("socks5://127.0.0.1:1");
      expect(await proxy.ensureStarted()).toBe(url);
    } finally {
      firstController.abort();
      secondController.abort();
      try {
        await Promise.allSettled([cancellation]);
        await proxy.dispose();
      } finally {
        listen.mockRestore();
        connect.mockRestore();
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  },
);

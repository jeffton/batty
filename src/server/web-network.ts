import type { LookupAddress } from "node:dns";
import dns from "node:dns/promises";
import http from "node:http";
import { BlockList, connect, isIP, type LookupFunction, type Socket } from "node:net";
import { once } from "node:events";
import { Agent } from "undici";
import {
  awaitWithContext,
  BACKGROUND_CONTEXT,
  withAbortSignal,
} from "@earendil-works/chord/context";

const nonPublic = new BlockList();
for (const [network, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const)
  nonPublic.addSubnet(network, bits);
const globalUnicast = new BlockList();
globalUnicast.addSubnet("2000::", 3, "ipv6");
nonPublic.addSubnet("2001::", 23, "ipv6");
nonPublic.addSubnet("2001:db8::", 32, "ipv6");
nonPublic.addSubnet("2002::", 16, "ipv6");
nonPublic.addSubnet("3fff::", 20, "ipv6");

export function isPublicIpAddress(address: string): boolean {
  if (isIP(address) === 4) return !nonPublic.check(address, "ipv4");
  return (
    isIP(address) === 6 &&
    !address.includes("%") &&
    globalUnicast.check(address, "ipv6") &&
    !nonPublic.check(address, "ipv6")
  );
}

export interface WebNetworkPolicy {
  allowPrivateAddresses?: boolean;
  allowPrivateOrigins?: string[];
  lookup?: (hostname: string) => Promise<LookupAddress[]>;
}

async function destination(raw: string, signal: AbortSignal, policy: WebNetworkPolicy) {
  signal.throwIfAborted();
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error(`Unsupported URL protocol: ${url.protocol}`);
  if (url.username || url.password)
    throw new Error("URLs with embedded credentials are not allowed");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(host);
  const addresses = family
    ? [{ address: host, family }]
    : await awaitWithContext(
        policy.lookup ? policy.lookup(host) : dns.lookup(host, { all: true, verbatim: true }),
        withAbortSignal(signal, BACKGROUND_CONTEXT),
      );
  if (!addresses.length) throw new Error(`Could not resolve hostname: ${host}`);
  if (
    !policy.allowPrivateAddresses &&
    !policy.allowPrivateOrigins?.includes(url.origin) &&
    addresses.some((entry) => !isPublicIpAddress(entry.address))
  )
    throw new Error(`Blocked non-public address for ${host}`);

  const lookup: LookupFunction = (_host, options, callback) => {
    if (options.all) {
      callback(null, addresses);
    } else {
      const first = addresses[0]!;
      callback(null, first.address, first.family);
    }
  };
  return { url, host, lookup };
}

export async function fetchPublicPage(
  initialUrl: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  policy: WebNetworkPolicy,
): Promise<Response> {
  let target = initialUrl;
  for (let redirects = 0; ; redirects++) {
    const { url, lookup } = await destination(target, signal, policy);
    const dispatcher = new Agent({ connect: { lookup } });
    let response: Response;
    try {
      const options = { headers, signal, redirect: "manual" as const, dispatcher };
      response = await fetch(url.href, options);
    } finally {
      void dispatcher.close();
    }
    const location = response.headers.get("location");
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) return response;
    await response.body?.cancel();
    if (redirects >= 20) throw new Error("Too many redirects");
    target = new URL(location, url).href;
  }
}

// Enforce the destination on Chromium's actual connections, including redirects,
// popups, workers and subresources that page-level interception can miss.
export async function createWebProxy(signal: AbortSignal, policy: WebNetworkPolicy) {
  const lifetime = new AbortController();
  const active = AbortSignal.any([signal, lifetime.signal]);
  const sockets = new Set<Socket>();
  const server = http.createServer(async (req, res) => {
    const fail = () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    };
    try {
      const { url, lookup } = await destination(req.url!, active, policy);
      if (url.protocol !== "http:" || res.destroyed) return fail();
      const headers: http.OutgoingHttpHeaders = { ...req.headers, host: url.host };
      delete headers["proxy-authorization"];
      delete headers["proxy-connection"];
      const out = http.request(
        url,
        { method: req.method, headers, lookup, signal: active, agent: false },
        (incoming) => {
          res.writeHead(incoming.statusCode!, incoming.rawHeaders);
          incoming.on("error", fail).pipe(res);
        },
      );
      out.on("error", fail);
      res.on("close", () => out.destroy());
      req.pipe(out);
    } catch {
      fail();
    }
  });
  server.on("connect", async (req, client, head) => {
    try {
      const { url, host, lookup } = await destination(`https://${req.url}`, active, policy);
      if (client.destroyed) return;
      const upstream = connect({ host, port: Number(url.port || 443), lookup, signal: active });
      upstream.on("error", () => client.destroy());
      client.on("close", () => upstream.destroy());
      upstream.on("close", () => client.destroy());
      upstream.once("connect", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
    } catch {
      client.destroy();
    }
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as { port: number };
  return {
    proxy: { server: `http://127.0.0.1:${address.port}`, bypass: "<-loopback>" },
    close() {
      lifetime.abort();
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

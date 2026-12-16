import {
  SITE_CALL_CHANNEL,
  SITE_INVITE_CHANNEL,
  SITE_READY_CHANNEL,
  SITE_RESULT_CHANNEL,
} from "@/shared/site-functions";
import { rpcCall } from "./rpc";

export async function callSiteFunction(
  siteId: string,
  name: string,
  input: unknown,
): Promise<unknown> {
  return (await rpcCall("site.call", { siteId, name, input })).value;
}

export function siteBridgeToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function createSiteBridge(
  frame: HTMLIFrameElement,
  siteId: string,
  nonce: string,
  call = callSiteFunction,
) {
  let pending = 0;
  let challenge: string | null = null;
  let port: MessagePort | null = null;

  function revoke(): void {
    challenge = null;
    if (!port) return;
    port.onmessage = null;
    port.close();
    port = null;
  }

  function invite(): void {
    if (challenge && !port)
      frame.contentWindow?.postMessage({ channel: SITE_INVITE_CHANNEL, challenge }, "*");
  }

  function onMessage(event: MessageEvent): void {
    if (
      !frame.isConnected ||
      event.source !== frame.contentWindow ||
      event.origin !== "null" ||
      event.data?.channel !== SITE_READY_CHANNEL
    )
      return;

    const offered = event.ports[0];
    if (!offered) {
      invite();
      return;
    }
    if (!challenge || port || event.data.challenge !== challenge || event.data.nonce !== nonce) {
      offered.close();
      return;
    }

    port = offered;
    offered.onmessage = async (message) => {
      if (port !== offered || !frame.isConnected) return;
      const data = message.data;
      if (
        data?.channel !== SITE_CALL_CHANNEL ||
        !Number.isSafeInteger(data.id) ||
        typeof data.name !== "string"
      )
        return;

      const respond = (result: object) => {
        if (port === offered && frame.isConnected)
          offered.postMessage({ channel: SITE_RESULT_CHANNEL, id: data.id, ...result });
      };
      if (pending >= 4) {
        respond({ error: "Site functions are busy. Try again shortly." });
        return;
      }

      pending++;
      try {
        respond({ value: await call(siteId, data.name, data.input) });
      } catch (error) {
        respond({ error: error instanceof Error ? error.message : "Site function failed" });
      } finally {
        pending--;
      }
    };
  }

  window.addEventListener("message", onMessage);
  return {
    handleLoad() {
      revoke();
      challenge = siteBridgeToken();
      invite();
    },
    close() {
      revoke();
      window.removeEventListener("message", onMessage);
    },
  };
}

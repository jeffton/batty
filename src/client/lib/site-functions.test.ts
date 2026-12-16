import { afterEach, expect, test, vi } from "vite-plus/test";
import { createSiteBridge } from "./site-functions";
import {
  SITE_CALL_CHANNEL,
  SITE_INVITE_CHANNEL,
  SITE_READY_CHANNEL,
  SITE_RESULT_CHANNEL,
} from "@/shared/site-functions";

const cleanup: Array<() => void> = [];
afterEach(() => {
  cleanup
    .splice(0)
    .reverse()
    .forEach((close) => close());
});

function setup(call = vi.fn<(siteId: string, name: string, input: unknown) => Promise<unknown>>()) {
  const frame = document.createElement("iframe");
  frame.srcdoc = "";
  document.body.append(frame);
  cleanup.push(() => frame.remove());
  const source = frame.contentWindow!;
  const post = vi.spyOn(source, "postMessage").mockImplementation(() => {});
  const nonce = "expected-preview-nonce";
  const bridge = createSiteBridge(frame, "own-site", nonce, call);
  cleanup.push(bridge.close);

  function load(): string {
    bridge.handleLoad();
    const [invitation, origin] = post.mock.lastCall!;
    expect(invitation).toEqual({ channel: SITE_INVITE_CHANNEL, challenge: expect.any(String) });
    expect(origin).toBe("*");
    return invitation.challenge;
  }

  function offer(challenge: string, token = nonce, sender = source, origin = "null"): MessagePort {
    const { port1, port2 } = new MessageChannel();
    cleanup.push(
      () => port1.close(),
      () => port2.close(),
    );
    window.dispatchEvent(
      new MessageEvent("message", {
        source: sender,
        origin,
        data: { channel: SITE_READY_CHANNEL, challenge, nonce: token },
        ports: [port2],
      }),
    );
    return port1;
  }

  return { load, offer, call, source, nonce, frame };
}

function request(port: MessagePort, input: unknown): void {
  port.postMessage({
    channel: SITE_CALL_CHANNEL,
    id: 1,
    name: "generate",
    siteId: "other-site",
    input,
  });
}

function nextMessage(port: MessagePort): Promise<unknown> {
  return new Promise((resolve) => {
    port.addEventListener("message", (event) => resolve(event.data), { once: true });
    port.start();
  });
}

test("a bridge requires the expected frame, preview nonce and current load challenge", async () => {
  const { load, offer, call, nonce, source } = setup();
  call.mockResolvedValue("blue");
  const stale = load();
  const challenge = load();
  request(offer(stale), "old document");
  request(offer(challenge, "unknown nonce"), "unrecognized preview");
  request(offer(challenge, nonce, window), "wrong frame");
  request(offer(challenge, nonce, source, "https://example.com"), "unexpected origin");

  const port = offer(challenge);
  const response = nextMessage(port);
  request(port, "expected");
  expect(await response).toEqual({ channel: SITE_RESULT_CHANNEL, id: 1, value: "blue" });
  expect(call).toHaveBeenCalledExactlyOnceWith("own-site", "generate", "expected");
});

test("navigating revokes the previous document's port and drops in-flight results", async () => {
  const { load, offer, call, frame } = setup();
  const old = Promise.withResolvers<string>();
  call.mockReturnValueOnce(old.promise).mockResolvedValueOnce("new-result");
  const first = offer(load());
  const oldReplies = vi.fn();
  first.onmessage = oldReplies;
  request(first, "old");
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));

  const second = offer(load());
  const reply = nextMessage(second);
  request(first, "revoked");
  request(second, "new");
  old.resolve("old-result");
  expect(await reply).toEqual({ channel: SITE_RESULT_CHANNEL, id: 1, value: "new-result" });
  expect(oldReplies).not.toHaveBeenCalled();
  expect(call).toHaveBeenCalledTimes(2);

  frame.remove();
  request(second, "detached");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(call).toHaveBeenCalledTimes(2);
});

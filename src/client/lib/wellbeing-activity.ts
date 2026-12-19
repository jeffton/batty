import { rpcCall } from "@/client/lib/rpc";

const events = ["pointerdown", "keydown", "input", "wheel", "touchmove"] as const;

export function trackWellbeingActivity(options: {
  connected: () => boolean;
  clockOffset: () => number;
  send?: (at: number) => void;
}) {
  const send =
    options.send ??
    ((at: number) => {
      void rpcCall("wellbeing.activity", { at }).catch((error) => {
        console.warn("Could not report wellbeing activity", error);
      });
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: number | undefined;

  const flush = () => {
    timer = undefined;
    if (pending !== undefined && options.connected()) {
      send(pending);
      timer = setTimeout(flush, 60_000);
    }
    pending = undefined;
  };

  const activity = (event: Event) => {
    if (
      !event.isTrusted ||
      document.visibilityState !== "visible" ||
      !document.hasFocus() ||
      !options.connected()
    )
      return;
    if (event.target instanceof Element && event.target.closest(".break-screen, .nudge")) return;
    const at = Date.now() + options.clockOffset();
    if (timer === undefined) {
      send(at);
      timer = setTimeout(flush, 60_000);
    } else {
      pending = at;
    }
  };
  for (const event of events)
    document.addEventListener(event, activity, { capture: true, passive: true });
  return () => {
    for (const event of events) document.removeEventListener(event, activity, true);
    if (timer !== undefined) clearTimeout(timer);
  };
}

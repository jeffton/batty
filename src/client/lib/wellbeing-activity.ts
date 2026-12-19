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
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (pending !== undefined && options.connected()) send(pending);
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
      timer = setTimeout(flush, 1_000);
    } else {
      pending = at;
    }
  };
  const visibility = () => {
    if (document.visibilityState === "hidden") flush();
  };
  for (const event of events)
    document.addEventListener(event, activity, { capture: true, passive: true });
  document.addEventListener("visibilitychange", visibility);
  return () => {
    for (const event of events) document.removeEventListener(event, activity, true);
    document.removeEventListener("visibilitychange", visibility);
    flush();
  };
}

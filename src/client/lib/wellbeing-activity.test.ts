import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { trackWellbeingActivity } from "./wellbeing-activity";

let listeners: Record<string, EventListener>;
let send: ReturnType<typeof vi.fn<(at: number) => void>>;
let stop: () => void;
let connected: boolean;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  listeners = {};
  send = vi.fn<(at: number) => void>();
  connected = true;
  vi.spyOn(document, "addEventListener").mockImplementation((type, listener) => {
    listeners[type] = listener as EventListener;
  });
  vi.spyOn(document, "removeEventListener").mockImplementation(() => {});
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  stop = trackWellbeingActivity({ connected: () => connected, clockOffset: () => 500, send });
});

afterEach(() => {
  stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function event(type: string, target: EventTarget = document.body, trusted = true) {
  listeners[type]!({ isTrusted: trusted, target } as unknown as Event);
}

test("leading and trailing activity use event timestamps at the interval boundary", () => {
  event("keydown");
  expect(send.mock.calls).toEqual([[10_500]]);
  vi.advanceTimersByTime(900);
  event("wheel");
  vi.advanceTimersByTime(99);
  event("input");
  expect(send).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1);
  expect(send.mock.calls).toEqual([[10_500], [11_499]]);
  event("pointerdown");
  expect(send.mock.calls[2]).toEqual([11_500]);
  vi.advanceTimersByTime(1_000);
  expect(send).toHaveBeenCalledTimes(3);
});

test("continuous typing keeps reporting real timestamps across 25 minutes", () => {
  for (let i = 0; i < 25 * 60 * 10; i++) {
    event("input");
    vi.advanceTimersByTime(100);
  }
  event("input");
  expect(send.mock.calls[0]).toEqual([10_500]);
  expect(send.mock.calls.at(-1)).toEqual([10_500 + 25 * 60_000]);
  expect(send.mock.calls.length).toBe(25 * 60 * 2 + 1);
});

test("hidden and teardown flush the last real timestamp without replay while disconnected", () => {
  event("keydown");
  vi.advanceTimersByTime(400);
  event("input");
  vi.advanceTimersByTime(100);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  listeners.visibilitychange!(new Event("visibilitychange"));
  expect(send.mock.calls).toEqual([[10_500], [10_900]]);
  stop();
  expect(send).toHaveBeenCalledTimes(2);
});

test("logout discards a pending coalesced mark", () => {
  event("keydown");
  vi.advanceTimersByTime(400);
  event("input");
  connected = false;
  stop();
  expect(send.mock.calls).toEqual([[10_500]]);
});

test("filters untrusted, unfocused, disconnected, and break controls", () => {
  const button = document.createElement("button");
  const breakScreen = document.createElement("div");
  breakScreen.className = "break-screen";
  breakScreen.append(button);
  event("keydown", button);
  breakScreen.className = "nudge";
  event("pointerdown", button);
  event("input", document.body, false);
  vi.mocked(document.hasFocus).mockReturnValue(false);
  event("wheel");
  vi.mocked(document.hasFocus).mockReturnValue(true);
  connected = false;
  event("touchmove");
  expect(send).not.toHaveBeenCalled();
});

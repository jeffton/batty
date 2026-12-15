import { flushPromises, mount } from "@vue/test-utils";
import { expect, test, vi } from "vite-plus/test";
import RewindAction from "./RewindAction.vue";
import { closeFailedTask } from "@/client/lib/api";
import type { SessionState } from "@/shared/types";

vi.mock("@/client/lib/api", () => ({ closeFailedTask: vi.fn() }));

function session(changes: Partial<SessionState> = {}): SessionState {
  return {
    id: "1",
    sessionId: "1",
    runFailure: "Model failed",
    failedTaskId: 42,
    isStreaming: false,
    messages: [],
    pendingMessageCount: 0,
    ...changes,
  } as SessionState;
}

const hidePopover = vi.fn();
const options = {
  global: {
    stubs: { BasePopover: { template: "<div><slot /></div>", methods: { hidePopover } } },
  },
};

test("only an eligible idle main failure offers rewind", async () => {
  const wrapper = mount(RewindAction, { ...options, props: { enabled: true, session: session() } });
  expect(wrapper.get("button").text()).toBe("Rewind");
  for (const changes of [
    { failedTaskId: null },
    { runFailure: null },
    { isStreaming: true },
    { isCompacting: true },
  ]) {
    await wrapper.setProps({ session: session(changes) });
    expect(wrapper.find(".rewind-action > button").exists()).toBe(false);
  }
  await wrapper.setProps({ session: session(), enabled: false });
  expect(wrapper.find(".rewind-action > button").exists()).toBe(false);
  wrapper.unmount();
});

test("a changed failure dismisses stale confirmation", async () => {
  const wrapper = mount(RewindAction, { ...options, props: { enabled: true, session: session() } });
  hidePopover.mockClear();
  await wrapper.setProps({ session: session({ failedTaskId: 43 }) });
  expect(hidePopover).toHaveBeenCalledOnce();
  wrapper.unmount();
});

test("confirmation describes rewind and approval calls the API; errors remain visible", async () => {
  vi.mocked(closeFailedTask).mockReset();
  vi.mocked(closeFailedTask).mockRejectedValueOnce(new Error("Cannot rewind"));
  vi.mocked(closeFailedTask).mockResolvedValueOnce({ ok: true });
  const wrapper = mount(RewindAction, { ...options, props: { enabled: true, session: session() } });
  expect(wrapper.text()).toContain("Active subagents keep working and post results here.");
  expect(wrapper.text()).toContain("failed exchange since the last completed answer");
  expect(wrapper.text()).toContain("Nothing is deleted or undone");
  expect(closeFailedTask).not.toHaveBeenCalled();
  await wrapper.findAll("button")[1]!.trigger("click");
  expect(closeFailedTask).not.toHaveBeenCalled();
  await wrapper.findAll("button")[2]!.trigger("click");
  await flushPromises();
  expect(closeFailedTask).toHaveBeenCalledWith(42);
  expect(wrapper.get('[role="alert"]').text()).toBe("Cannot rewind");
  await wrapper.findAll("button")[2]!.trigger("click");
  await flushPromises();
  expect(closeFailedTask).toHaveBeenCalledTimes(2);
  expect(wrapper.find(".rewind-action > button").exists()).toBe(false);
  wrapper.unmount();
});

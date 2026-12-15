import { flushPromises, mount } from "@vue/test-utils";
import { expect, test, vi } from "vite-plus/test";
import NewTopicAction from "./NewTopicAction.vue";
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
    ...changes,
  } as SessionState;
}

test("only an eligible idle main failure offers a new topic", async () => {
  const wrapper = mount(NewTopicAction, { props: { enabled: true, session: session() } });
  expect(wrapper.text()).toContain("New topic");
  for (const changes of [
    { failedTaskId: null },
    { runFailure: null },
    { isStreaming: true },
    { isCompacting: true },
  ]) {
    await wrapper.setProps({ session: session(changes) });
    expect(wrapper.find("button").exists()).toBe(false);
  }
  await wrapper.setProps({ session: session({ id: "2", sessionId: "2" }), enabled: false });
  expect(wrapper.find("button").exists()).toBe(false);
  wrapper.unmount();
});

test("confirmation explains context, supports cancellation, calls once and shows errors", async () => {
  vi.mocked(closeFailedTask).mockReset();
  vi.mocked(closeFailedTask).mockRejectedValueOnce(new Error("Cannot close task"));
  vi.mocked(closeFailedTask).mockResolvedValueOnce({ ok: true });
  const wrapper = mount(NewTopicAction, { props: { enabled: true, session: session() } });
  await wrapper.get("button").trigger("click");
  expect(wrapper.text()).toContain("stay in history");
  expect(wrapper.text()).toContain("excluded from future context");
  expect(wrapper.text()).toContain("No previous action is undone or retried");
  expect(closeFailedTask).not.toHaveBeenCalled();
  await wrapper.findAll("button")[1]!.trigger("click");
  expect(closeFailedTask).not.toHaveBeenCalled();
  await wrapper.get("button").trigger("click");
  await wrapper.findAll("button")[0]!.trigger("click");
  await flushPromises();
  expect(closeFailedTask).toHaveBeenCalledWith(42);
  expect(wrapper.get('[role="alert"]').text()).toBe("Cannot close task");
  await wrapper.findAll("button")[0]!.trigger("click");
  await flushPromises();
  expect(closeFailedTask).toHaveBeenCalledTimes(2);
  expect(wrapper.find("button").exists()).toBe(false);
  wrapper.unmount();
});

test("a changed failure dismisses stale confirmation", async () => {
  const wrapper = mount(NewTopicAction, { props: { enabled: true, session: session() } });
  await wrapper.get("button").trigger("click");
  await wrapper.setProps({ session: session({ failedTaskId: 43 }) });
  expect(wrapper.text()).toBe("New topic");
  wrapper.unmount();
});

import { flushPromises, mount } from "@vue/test-utils";
import { expect, test, vi } from "vite-plus/test";
import RewindAction from "./RewindAction.vue";
import { rewind } from "@/client/lib/api";
import type { SessionState, UiMessage } from "@/shared/types";
vi.mock("@/client/lib/api", () => ({ rewind: vi.fn() }));
const showPopover = vi.fn();
const hidePopover = vi.fn();
const user = (id: string) =>
  ({
    id,
    role: "user",
    timestamp: 1,
    blocks: [{ type: "text", text: `Question ${id}` }],
  }) as UiMessage;
const reply = (id: string) =>
  ({
    id,
    role: "assistant",
    timestamp: 1,
    turnPhase: "final",
    stopReason: "stop",
    blocks: [{ type: "text", text: `Reply ${id}` }],
  }) as UiMessage;
function setup(changes: Partial<SessionState> = {}) {
  const messages = [user("1"), reply("2"), user("3"), reply("4"), user("5")];
  const session = {
    id: "main",
    sessionId: "1",
    messages,
    historyCursor: "5:2",
    isStreaming: false,
    pendingMessageCount: 0,
    ...changes,
  } as SessionState;
  const wrapper = mount(RewindAction, {
    props: { session, enabled: true },
    global: {
      stubs: {
        BasePopover: {
          template: "<div><slot /></div>",
          data: () => ({ element: { showPopover } }),
          methods: { hidePopover },
        },
      },
    },
  });
  return { wrapper, session, messages };
}
test("only active completed replies with later active conversation; idle and caught up required", async () => {
  const { wrapper, session, messages } = setup({ rewoundRanges: [{ after: 1, through: 2 }] });
  expect(messages.map((m) => wrapper.vm.canSelect(m))).toEqual([false, false, false, true, false]);
  for (const change of [
    { isStreaming: true },
    { pendingMessageCount: 1 },
    { isCompacting: true },
    { hasMoreRecentMessages: true },
  ]) {
    await wrapper.setProps({ session: { ...session, ...change } });
    expect(wrapper.vm.canSelect(messages[3]!)).toBe(false);
  }
  await wrapper.setProps({ session: { ...session, rewoundRanges: [{ after: 4, through: 5 }] } });
  expect(wrapper.vm.canSelect(messages[3]!)).toBe(false);
  wrapper.unmount();
});
test("generic rewind displays RPC errors and permits retry with the same anchor", async () => {
  vi.mocked(rewind).mockReset();
  vi.mocked(rewind).mockRejectedValueOnce(new Error("Cannot rewind"));
  vi.mocked(rewind).mockResolvedValueOnce({ ok: true });
  const { wrapper, messages } = setup({ runFailure: "Provider failed" });
  wrapper.vm.select(messages[1]!);
  await wrapper.vm.$nextTick();
  const confirm = wrapper.findAll("button").find((button) => button.text() === "Rewind")!;
  await confirm.trigger("click");
  await flushPromises();
  expect(wrapper.get('[role="alert"]').text()).toBe("Cannot rewind");
  expect(rewind).toHaveBeenLastCalledWith(2, 5);
  await confirm.trigger("click");
  await flushPromises();
  expect(rewind).toHaveBeenCalledTimes(2);
  expect(rewind).toHaveBeenLastCalledWith(2, 5);
  expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  wrapper.unmount();
});

test("confirmation omits the reply preview, preserves the anchor and cancels on cursor change", async () => {
  vi.mocked(rewind).mockReset();
  vi.mocked(rewind).mockResolvedValue({ ok: true });
  const { wrapper, session, messages } = setup();
  wrapper.vm.select(messages[1]!);
  await wrapper.vm.$nextTick();
  expect(wrapper.text()).not.toContain("Reply 2");
  expect(wrapper.text()).toContain(
    "This reply stays. Future requests skip the conversation after it.",
  );
  expect(wrapper.text()).toContain("History and direct notices stay");
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Rewind")!
    .trigger("click");
  await flushPromises();
  expect(rewind).toHaveBeenCalledWith(2, 5);
  wrapper.vm.select(messages[3]!);
  await wrapper.setProps({ session: { ...session, historyCursor: "6" } });
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Rewind")!
    .trigger("click");
  expect(rewind).toHaveBeenCalledTimes(1);
  wrapper.unmount();
});

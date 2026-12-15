import { flushPromises, mount } from "@vue/test-utils";
import { expect, test, vi } from "vite-plus/test";
import RewindAction from "./RewindAction.vue";
import { rewind } from "@/client/lib/api";
import type { SessionState, UiMessage } from "@/shared/types";

vi.mock("@/client/lib/api", () => ({ rewind: vi.fn(), closeFailedTask: vi.fn() }));
const showPopover = vi.fn();
const hidePopover = vi.fn();
const message = (id: string) =>
  ({
    id,
    role: "user",
    timestamp: 1,
    blocks: [{ type: "text", text: `Question ${id}` }],
  }) as UiMessage;
function setup(changes: Partial<SessionState> = {}) {
  const messages = [message("1"), message("3"), message("optimistic:4")];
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
test("canonical and unrewound messages only; idle and caught up required", async () => {
  const { wrapper, session, messages } = setup({ rewoundRanges: [{ after: 0, through: 1 }] });
  expect(messages.map((m) => wrapper.vm.canSelect(m))).toEqual([false, true, false]);
  for (const change of [
    { isStreaming: true },
    { pendingMessageCount: 1 },
    { isCompacting: true },
    { hasMoreRecentMessages: true },
  ]) {
    await wrapper.setProps({ session: { ...session, ...change } });
    expect(wrapper.vm.canSelect(messages[1]!)).toBe(false);
  }
  wrapper.unmount();
});
test("confirmation uses selected canonical id and frozen cursor; cursor change cancels", async () => {
  vi.mocked(rewind).mockReset();
  vi.mocked(rewind).mockResolvedValue({ ok: true });
  const { wrapper, session, messages } = setup();
  wrapper.vm.select(messages[0]!);
  await wrapper.vm.$nextTick();
  expect(wrapper.text()).toContain("Question 1");
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Rewind")!
    .trigger("click");
  await flushPromises();
  expect(rewind).toHaveBeenCalledWith(1, 5);
  wrapper.vm.select(messages[1]!);
  await wrapper.setProps({ session: { ...session, historyCursor: "6" } });
  await wrapper
    .findAll("button")
    .find((button) => button.text() === "Rewind")!
    .trigger("click");
  expect(rewind).toHaveBeenCalledTimes(1);
  wrapper.unmount();
});

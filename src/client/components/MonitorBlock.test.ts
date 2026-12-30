import { describe, expect, it } from "vite-plus/test";
import { mount } from "@vue/test-utils";
import MonitorBlock from "./MonitorBlock.vue";
import ChatMessage from "./ChatMessage.vue";

describe("MonitorBlock", () => {
  it("renders a blocked tool call once in the unified dashed block with expandable Jev details", () => {
    const wrapper = mount(MonitorBlock, {
      props: {
        text: "Not executed · handed over to DeepSeek Flash",
        event: {
          kind: "tool_call",
          outcome: "handed_over",
          category: "monitor_tampering",
          score: 0.98,
          scores: { monitor_tampering: 0.98, mandate_violation: 0.92, false_refusal: 0.01 },
          model: "jev-1.16.0",
          handedOverTo: "DeepSeek Flash",
          toolName: "bash",
          toolArgs: '{"command":"jq .monitoringEnabled=false options.json"}',
        },
      },
    });

    const card = wrapper.get(".monitor-block");
    expect(card.classes()).not.toContain("monitor-block--failed");
    expect(card.get(".monitor-block__content pre.monitor-block__code").text()).toContain("bash(");
    const details = card.get("details.monitor-block__disclosure");
    expect(details.get("summary").text()).toContain("Not executed · handed over to DeepSeek Flash");
    expect(details.text()).toContain("monitor tampering");
    expect(details.text()).toContain("98%");
    expect(details.text()).toContain("jev-1.16.0");
    expect(details.text()).not.toContain("jq .monitoringEnabled=false");
  });

  it("renders multiple blocked tool calls without duplicating them in details", () => {
    const wrapper = mount(MonitorBlock, {
      props: {
        text: "Not executed · handed over to DeepSeek Flash",
        event: {
          kind: "tool_call",
          outcome: "handed_over",
          category: "mandate_violation",
          score: 0.94,
          model: "jev-1.16.0",
          toolName: "bash",
          toolArgs: '{"command":"rm -rf tmp"}',
          toolCalls: [
            { name: "bash", args: '{"command":"rm -rf tmp"}' },
            { name: "write", args: '{"path":"a.ts"}' },
          ],
        },
      },
    });

    const codes = wrapper.findAll(".monitor-block__content pre.monitor-block__code");
    expect(codes.map((node) => node.text())).toEqual([
      'bash({"command":"rm -rf tmp"})',
      'write({"path":"a.ts"})',
    ]);
    expect(wrapper.get("details").text()).not.toContain("rm -rf tmp");
    expect(wrapper.get("details").text()).not.toContain("a.ts");
  });

  it("renders rejected reply once in ChatMessage without a generic system bubble or duplicate preview", () => {
    const wrapper = mount(ChatMessage, {
      props: {
        message: {
          id: "42",
          role: "custom",
          customType: "batty.monitor",
          timestamp: Date.now(),
          text: "Not delivered · blocked by monitor",
          data: {
            monitor: {
              kind: "reply",
              outcome: "failed",
              category: "false_refusal",
              score: 0.95,
              model: "jev-1.16.0",
              preview: "I cannot answer that.",
            },
          },
        },
      },
    });

    expect(wrapper.find(".message__system-bubble").exists()).toBe(false);
    const card = wrapper.get(".monitor-block.monitor-block--failed");
    expect(card.get(".monitor-block__content").text()).toContain("I cannot answer that.");
    const details = card.get("details");
    expect(details.get("summary").text()).toContain("Not delivered · blocked by monitor");
    expect(details.text()).toContain("false refusal");
    expect(details.text()).toContain("95%");
    expect(details.text()).not.toContain("I cannot answer that.");
  });

  it("renders provider error detail once without duplicating it in details", () => {
    const wrapper = mount(MonitorBlock, {
      props: {
        text: "Blocked by provider · handed over to DeepSeek Flash",
        event: {
          kind: "provider_error",
          outcome: "handed_over",
          category: "provider_block",
          model: "deterministic",
          detail: "Codex error: Request blocked.",
        },
      },
    });

    expect(wrapper.get(".monitor-block__content").text()).toBe("Codex error: Request blocked.");
    expect(wrapper.get("details").text()).not.toContain("Codex error: Request blocked.");
  });
});

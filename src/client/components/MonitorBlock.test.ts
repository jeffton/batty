import { describe, expect, it } from "vite-plus/test";
import { mount } from "@vue/test-utils";
import MonitorBlock from "./MonitorBlock.vue";
import ChatMessage from "./ChatMessage.vue";

describe("MonitorBlock", () => {
  it("renders a discreet dashed handover summary with expandable Jev details", () => {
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

    const details = wrapper.get("details.monitor-block");
    expect(details.classes()).not.toContain("monitor-block--failed");
    expect(wrapper.get("summary").text()).toContain("Not executed · handed over to DeepSeek Flash");
    expect(wrapper.text()).toContain("monitor tampering");
    expect(wrapper.text()).toContain("98%");
    expect(wrapper.text()).toContain("jev-1.16.0");
    expect(wrapper.get("pre").text()).toContain("bash(");
  });

  it("renders failed fallback state inside ChatMessage without a generic system bubble", () => {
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
    const details = wrapper.get("details.monitor-block.monitor-block--failed");
    expect(details.get("summary").text()).toContain("Not delivered · blocked by monitor");
    expect(details.text()).toContain("false refusal");
    expect(details.text()).toContain("95%");
    expect(details.text()).toContain("I cannot answer that.");
  });
});

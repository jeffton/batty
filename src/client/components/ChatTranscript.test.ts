import { expect, test, vi } from "vite-plus/test";
import { mount } from "@vue/test-utils";
import ChatTranscript from "./ChatTranscript.vue";
import { buildTranscriptDisplayEntries } from "@/client/lib/transcript-display";
import type { SessionState, UiMessage } from "@/shared/types";
import { applyServerEvent } from "@/client/lib/session-events";

vi.mock("virtua/vue", () => ({
  Virtualizer: {
    props: ["data"],
    template: '<div><slot v-for="item in data" :item="item" /></div>',
  },
}));

test("shared transcript shows a failed run and clears it on incremental state and reset", async () => {
  let session = {
    sessionId: "main",
    messages: [],
    activeTools: [],
    availableThinkingLevels: [],
    totalMessageCount: 0,
    runFailure: "Run interrupted while answering: request cut off twice",
  } as unknown as SessionState;
  const wrapper = mount(ChatTranscript, {
    props: {
      historyEntries: [],
      tailEntries: [],
      keptHistoryIndexes: [],
      isStreaming: false,
      isPinnedToBottom: true,
      runFailure: session.runFailure,
    },
  });
  try {
    expect(wrapper.get('[role="alert"]').text()).toBe(session.runFailure);
    session = applyServerEvent(session, { type: "state", state: { runFailure: null } as never })!;
    await wrapper.setProps({ runFailure: session.runFailure });
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    session = applyServerEvent(session, {
      type: "reset",
      state: { ...session, runFailure: "Model unavailable: provider/model" },
    })!;
    await wrapper.setProps({ runFailure: session.runFailure });
    expect(wrapper.get('[role="alert"]').text()).toBe("Model unavailable: provider/model");
    session = applyServerEvent(session, {
      type: "reset",
      state: { ...session, runFailure: null },
    })!;
    await wrapper.setProps({ runFailure: session.runFailure });
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  } finally {
    wrapper.unmount();
  }
});

test("shared transcript shows stream retry progress and clears it on incremental state and reset", async () => {
  let session = {
    sessionId: "main",
    messages: [],
    activeTools: [],
    availableThinkingLevels: [],
    totalMessageCount: 0,
    streamRetry: { attempt: 2, maxAttempts: 5 },
  } as unknown as SessionState;
  const wrapper = mount(ChatTranscript, {
    props: {
      historyEntries: [],
      tailEntries: [],
      keptHistoryIndexes: [],
      isStreaming: true,
      isPinnedToBottom: true,
      streamRetry: session.streamRetry,
    },
  });
  try {
    expect(wrapper.get('[role="status"]').text()).toBe("Retrying… 2/5");
    session = applyServerEvent(session, {
      type: "state",
      state: { streamRetry: { attempt: 3, maxAttempts: 5 } } as never,
    })!;
    await wrapper.setProps({ streamRetry: session.streamRetry });
    expect(wrapper.get('[role="status"]').text()).toBe("Retrying… 3/5");
    session = applyServerEvent(session, {
      type: "state",
      state: { streamRetry: null } as never,
    })!;
    await wrapper.setProps({ streamRetry: session.streamRetry });
    expect(wrapper.find('[role="status"]').exists()).toBe(false);
    session = applyServerEvent(session, {
      type: "reset",
      state: { ...session, streamRetry: { attempt: 4, maxAttempts: 5 } },
    })!;
    await wrapper.setProps({ streamRetry: session.streamRetry });
    expect(wrapper.get('[role="status"]').text()).toBe("Retrying… 4/5");
    session = applyServerEvent(session, {
      type: "reset",
      state: { ...session, streamRetry: null },
    })!;
    await wrapper.setProps({ streamRetry: session.streamRetry });
    expect(wrapper.find('[role="status"]').exists()).toBe(false);
  } finally {
    wrapper.unmount();
  }
});

const tools = new Map();
const messages: UiMessage[] = [
  { id: "u", role: "user", timestamp: 1, blocks: [{ type: "text", text: "Question" }] },
  {
    id: "a",
    role: "assistant",
    timestamp: 2,
    turnPhase: "final",
    blocks: [
      { type: "thinking", thinking: "Work" },
      { type: "text", text: "First answer" },
    ],
  },
  {
    id: "b",
    role: "assistant",
    timestamp: 3,
    turnPhase: "final",
    blocks: [{ type: "text", text: "Last answer" }],
    errorMessage: "Useful failure",
  },
];

for (const location of ["history", "tail"] as const) {
  test(`${location} has one details action on the last reply and emits the section key`, async () => {
    const entries = buildTranscriptDisplayEntries(
      messages.map((message) => ({ message, toolStatesByCallId: tools })),
    ).entries;
    const wrapper = mount(ChatTranscript, {
      props: {
        historyEntries: location === "history" ? entries : [],
        tailEntries: location === "tail" ? entries : [],
        keptHistoryIndexes: [],
        isStreaming: false,
        isPinnedToBottom: true,
      },
    });
    try {
      const toggle = wrapper.get('button[aria-label="Show details"]');
      expect(wrapper.findAll('button[aria-label="Show details"]')).toHaveLength(1);
      expect(wrapper.findAll("article").at(-1)!.text()).toContain("Last answer");
      expect(wrapper.text()).toContain("Useful failure");
      expect(wrapper.findAll(".reply-actions")).toHaveLength(2);
      await toggle.trigger("click");
      expect(wrapper.emitted("toggleDetails")).toEqual([["turn:u"]]);
    } finally {
      wrapper.unmount();
    }
  });
}

for (const location of ["history", "tail"] as const) {
  test(`${location} renders orphan details as only the shared toggle`, async () => {
    const entries = [
      { kind: "details-toggle" as const, sectionKey: "turn:orphan", expanded: false },
    ];
    const wrapper = mount(ChatTranscript, {
      props: {
        historyEntries: location === "history" ? entries : [],
        tailEntries: location === "tail" ? entries : [],
        keptHistoryIndexes: [],
        isStreaming: false,
        isPinnedToBottom: true,
      },
    });
    try {
      expect(wrapper.findAll("article")).toHaveLength(0);
      expect(wrapper.findAll("button")).toHaveLength(1);
      expect(wrapper.text()).toBe("");
      const toggle = wrapper.get('button[aria-label="Show details"]');
      expect(toggle.attributes("aria-expanded")).toBe("false");
      await toggle.trigger("click");
      expect(wrapper.emitted("toggleDetails")).toEqual([["turn:orphan"]]);
    } finally {
      wrapper.unmount();
    }
  });
}

test("artifact-only and error-only replies each render exactly one action stack", () => {
  for (const extra of [
    { errorMessage: "Failed", stopReason: "error" as const },
    {
      sites: [
        {
          kind: "site" as const,
          id: "s",
          name: "Site",
          url: "https://example.com",
          public: false as const,
        },
      ],
    },
  ]) {
    const message = {
      id: "reply",
      role: "assistant",
      timestamp: 2,
      turnPhase: "final",
      blocks: [{ type: "thinking", thinking: "Work" }],
      ...extra,
    } as UiMessage;
    const entries = buildTranscriptDisplayEntries(
      [messages[0]!, message].map((message) => ({ message, toolStatesByCallId: tools })),
    ).entries;
    const wrapper = mount(ChatTranscript, {
      props: {
        historyEntries: [],
        tailEntries: entries,
        keptHistoryIndexes: [],
        isStreaming: false,
        isPinnedToBottom: true,
      },
      global: { stubs: { SharedSitesList: true } },
    });
    try {
      expect(wrapper.findAll(".reply-actions")).toHaveLength(1);
      expect(wrapper.findAll('button[aria-label="Show details"]')).toHaveLength(1);
      expect(wrapper.findAll('button[aria-label="Copy reply as markdown"]')).toHaveLength(1);
    } finally {
      wrapper.unmount();
    }
  }
});

test("direct cron reply controls reveal only their own source session", async () => {
  const sources: UiMessage[] = [
    { ...messages[0]! },
    { ...messages[1]! },
    ...["run", "swim"].map((id) => ({
      id,
      role: "assistant" as const,
      timestamp: 4,
      turnPhase: "final" as const,
      blocks: [{ type: "text" as const, text: id === "run" ? id : " " }],
      ...(id === "swim"
        ? {
            sites: [
              {
                kind: "site" as const,
                id: "swim-site",
                name: "Forecast",
                url: "/forecast",
                public: false,
              },
            ],
          }
        : {}),
      directDelivery: {
        kind: "cron" as const,
        sessionId: `worker-${id}`,
        runId: id,
        title: id === "run" ? "Running forecast" : "Swim forecast",
      },
    })),
  ];
  const entriesFor = (openDetailsSectionKey?: string) =>
    buildTranscriptDisplayEntries(
      sources.map((message) => ({ message, toolStatesByCallId: tools })),
      { openDetailsSectionKey },
    ).entries;
  const wrapper = mount(ChatTranscript, {
    props: {
      historyEntries: [],
      tailEntries: entriesFor(),
      keptHistoryIndexes: [],
      isStreaming: false,
      isPinnedToBottom: true,
    },
    global: {
      stubs: {
        SharedSitesList: true,
        SubagentSessionPopover: {
          props: ["sessionId"],
          template: '<div class="source-session">{{ sessionId }}</div>',
        },
      },
    },
  });
  try {
    const articles = wrapper.findAll("article");
    expect(articles[0]!.text()).toBe("Question");
    expect(articles[1]!.text()).toBe("First answer");
    expect(articles[2]!.text()).toBe("run");
    expect(articles[3]!.text()).not.toContain("Swim forecast");
    expect(articles[3]!.find(".markdown-body").exists()).toBe(false);
    expect(articles[3]!.findComponent({ name: "SharedSitesList" }).exists()).toBe(true);
    await articles[2]!.get('button[aria-label="Show details"]').trigger("click");
    expect(wrapper.emitted("toggleDetails")).toEqual([["turn:run"]]);
    await wrapper.setProps({ tailEntries: entriesFor("turn:run") });
    expect(wrapper.findAll(".source-session").map((source) => source.text())).toEqual([
      "worker-run",
    ]);
    expect(wrapper.text()).not.toContain("Work");
    expect(wrapper.findAll('button[aria-label="Collapse details"]')).toHaveLength(1);
    await wrapper.setProps({ tailEntries: entriesFor("turn:swim") });
    expect(wrapper.findAll(".source-session").map((source) => source.text())).toEqual([
      "worker-swim",
    ]);
  } finally {
    wrapper.unmount();
  }
});

test("subagent report renders open-agent button wired to the reported session popover", () => {
  const report: UiMessage = {
    id: "monitor-report-1",
    role: "custom",
    timestamp: 5,
    customType: "batty-runtime-notice:subagent",
    text: "[subagent 3503846 report]\nAgent monitor switched model.",
    transferKind: "report",
    steeringSender: { kind: "agent", sessionId: "3503846" },
    data: {
      runtimeNotice: {
        text: "Subagent 3503846 report",
        markdown: "Agent monitor switched model to **DeepSeek V4.1 Flash**.",
      },
      subagent: { sessionId: "3503846" },
    },
  };
  const entries = buildTranscriptDisplayEntries([{ message: report, toolStatesByCallId: tools }], {
    alwaysShowDetails: true,
  }).entries;
  const wrapper = mount(ChatTranscript, {
    props: {
      historyEntries: [],
      tailEntries: entries,
      keptHistoryIndexes: [],
      isStreaming: false,
      isPinnedToBottom: true,
    },
    global: {
      stubs: {
        SubagentSessionPopover: {
          name: "SubagentSessionPopover",
          props: ["popoverId", "sessionId", "headerTitle"],
          template: '<div class="subagent-popover-stub" :data-id="popoverId">{{ sessionId }}</div>',
        },
      },
    },
  });
  try {
    const button = wrapper.get('button[aria-label="Open session: Agent 3503846"]');
    const popover = wrapper.getComponent({ name: "SubagentSessionPopover" });
    expect(button.text()).toContain("Agent 3503846");
    expect(button.attributes("popovertarget")).toBe(popover.props("popoverId"));
    expect(popover.props("sessionId")).toBe("3503846");
    expect(popover.props("headerTitle")).toBe("Agent 3503846");
    expect(wrapper.text()).toContain("Report from");
    expect(wrapper.text()).toContain("Agent monitor switched model to DeepSeek V4.1 Flash.");
    expect(wrapper.text()).not.toContain("Subagent 3503846 report");
  } finally {
    wrapper.unmount();
  }
});

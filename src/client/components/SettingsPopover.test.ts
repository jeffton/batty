import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import SettingsPopover from "./SettingsPopover.vue";
import { useAppStore } from "@/client/stores/app";

beforeEach(() => setActivePinia(createPinia()));

function setup() {
  const store = useAppStore();
  store.settings.appearance.assistantName = "Roy";
  store.settings.memoryModel = "openai-codex/gpt-6-luna";
  store.settings.memoryReasoning = "low";
  store.settings.memoryLanguage = "Danish";
  store.workspaces = [
    {
      id: "roy",
      label: "Roy",
      path: "/roy",
      kind: "workspace",
      isPinned: false,
      isAssistant: true,
    },
    {
      id: "project",
      label: "Project",
      path: "/project",
      kind: "workspace",
      isPinned: false,
      isAssistant: false,
    },
  ];
  const save = vi.spyOn(store, "setAssistantWorkspace").mockResolvedValue();
  const wrapper = mount(SettingsPopover, {
    attachTo: document.body,
    props: { popoverId: "settings-test" },
    global: {
      stubs: {
        FullPopover: { template: '<div><slot name="header-content" /><slot /></div>' },
        ModelConfigSelector: true,
        RouterLink: { template: "<a><slot /></a>" },
      },
    },
  });
  return { wrapper, store, save };
}

describe("Assistant settings", () => {
  it("groups workspace, assistant identity and memory without changing stored values", async () => {
    const { wrapper, save } = setup();
    const section = wrapper.get('[aria-label="Assistant settings"]');
    expect(section.get("select").element.value).toBe("roy");
    expect(section.get("input").element.value).toBe("Roy");
    expect(save).not.toHaveBeenCalled();
    await section.get("select").setValue("project");
    expect(save).toHaveBeenCalledWith("project");
    wrapper.unmount();
  });

  it("saves memory language and surfaces failures without changing existing memory", async () => {
    const { wrapper, store } = setup();
    const save = vi.spyOn(store, "setMemoryLanguage").mockImplementation(async (language) => {
      store.settings.memoryLanguage = language;
    });
    const input = wrapper.get<HTMLInputElement>('form input[type="text"]');
    await input.setValue("Swedish");
    await input.element.closest("form")!.dispatchEvent(new Event("submit"));
    await flushPromises();
    expect(save).toHaveBeenCalledWith("Swedish");
    expect(input.element.value).toBe("Swedish");
    save.mockRejectedValueOnce(new Error("Save failed"));
    await input.setValue("English");
    await input.element.closest("form")!.dispatchEvent(new Event("submit"));
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe("Save failed");
    expect(store.settings.memoryLanguage).toBe("Swedish");
    wrapper.unmount();
  });

  it("surfaces a failed workspace change", async () => {
    const { wrapper, save } = setup();
    save.mockRejectedValueOnce(new Error("Assistant is busy"));
    await wrapper.get("select").setValue("project");
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toBe("Assistant is busy");
    expect(wrapper.get("select").attributes("disabled")).toBeUndefined();
    wrapper.unmount();
  });

  it("exposes a Monitoring tab with toggle, TypeSafe key status, and fallback selector", async () => {
    const { wrapper, store } = setup();
    store.settings.monitoringEnabled = false;
    store.settings.typesafeKeyConfigured = true;
    store.settings.monitoringFallbackModel = "deepseek/deepseek-flash";
    const toggleSpy = vi.spyOn(store, "setMonitoringEnabled").mockImplementation(async (val) => {
      store.settings.monitoringEnabled = val;
    });

    const tab = wrapper.get("#settings-test-Monitoring-tab");
    await tab.trigger("click");
    await flushPromises();

    const section = wrapper.get('[aria-label="Monitoring settings"]');
    expect(section.get('[data-testid="typesafe-key-status"]').text()).toContain(
      "TYPESAFE_API_KEY set",
    );
    const sw = section.get<HTMLInputElement>('input[role="switch"]');
    expect(sw.element.checked).toBe(false);
    await sw.setValue(true);
    await flushPromises();
    expect(toggleSpy).toHaveBeenCalledWith(true);

    store.settings.typesafeKeyConfigured = false;
    await flushPromises();
    expect(section.get('[data-testid="typesafe-key-status"]').text()).toContain(
      "TYPESAFE_API_KEY missing",
    );
    expect(section.get('[data-testid="monitoring-status"]').text()).toContain(
      "Provider blocks only",
    );
    store.settings.monitoringFallbackModel = undefined;
    await flushPromises();
    expect(section.get('[data-testid="monitoring-status"]').text()).toContain(
      "Inactive — select a fallback model.",
    );
    wrapper.unmount();
  });
});

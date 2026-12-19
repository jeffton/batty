<script setup lang="ts">
import { Newspaper, Wrench, Clock3, Globe } from "@lucide/vue";
import { nextTick, ref } from "vue";
import { openCloudBrowser } from "@/client/lib/api";
import BrowserPopover from "./BrowserPopover.vue";
import type { BrowserDescriptor } from "@/shared/types";
import { useAppStore } from "@/client/stores/app";
import { logoUrl } from "@/client/lib/appearance";
import SettingsPopover from "./SettingsPopover.vue";
import ToolsPopover from "./ToolsPopover.vue";
import CronPopover from "./CronPopover.vue";
import SiteSwitcherPopover from "./SiteSwitcherPopover.vue";
import WellbeingControl from "./WellbeingControl.vue";
import WellbeingNudge from "./WellbeingNudge.vue";
import ProviderUsageIndicator from "./ProviderUsageIndicator.vue";
const store = useAppStore();
const cloudBrowser = ref<BrowserDescriptor>();
const openingBrowser = ref(false);
async function showBrowser(): Promise<void> {
  const workspaceId =
    store.activeSession?.workspaceId ??
    store.workspaces.find((workspace) => workspace.isAssistant)?.id;
  if (!workspaceId || openingBrowser.value) return;
  openingBrowser.value = true;
  try {
    cloudBrowser.value = await openCloudBrowser(workspaceId);
    await nextTick();
    document.getElementById("toolbar-browser")?.showPopover();
  } catch (error) {
    store.lastError = error instanceof Error ? error.message : String(error);
  } finally {
    openingBrowser.value = false;
  }
}
async function logout() {
  try {
    await store.logout();
  } catch (error) {
    store.lastError = error instanceof Error ? error.message : String(error);
  }
}
</script>
<template>
  <header class="header">
    <div class="header__controls">
      <button
        type="button"
        class="header__brand header__button chrome-button chrome-button--icon"
        popovertarget="settings-popover"
        aria-label="Settings"
        title="Settings"
      >
        <img
          :src="logoUrl(store.settings.appearance, '96')"
          :style="{
            '--hdr-logo': 'url(' + JSON.stringify(logoUrl(store.settings.appearance, 'hdr')) + ')',
          }"
          alt=""
        />
      </button>
      <button
        type="button"
        class="header__button chrome-button chrome-button--icon"
        popovertarget="site-switcher"
        aria-label="Sites"
        title="Sites"
      >
        <Newspaper :size="17" />
      </button>
      <button
        v-if="store.settings.cloudBrowserAvailable"
        type="button"
        class="header__button chrome-button chrome-button--icon"
        aria-label="Open browser"
        title="Open browser"
        :disabled="openingBrowser || !store.workspaces.length"
        :aria-busy="openingBrowser"
        @click="showBrowser"
      >
        <Globe :size="17" />
      </button>
      <button
        type="button"
        class="header__button chrome-button chrome-button--icon"
        popovertarget="workers-popover"
        aria-label="Cron"
        title="Cron"
      >
        <Clock3 :size="17" />
      </button>
      <button
        type="button"
        class="header__button chrome-button chrome-button--icon"
        popovertarget="tools-popover"
        aria-label="Workspaces and tools"
        title="Workspaces and tools"
      >
        <Wrench :size="17" />
      </button>
    </div>
    <BrowserPopover
      v-if="cloudBrowser"
      :key="cloudBrowser.browserId"
      popover-id="toolbar-browser"
      :browser-id="cloudBrowser.browserId"
      title="Cloud browser"
    />
    <div class="header__controls header__status">
      <WellbeingControl />
      <ProviderUsageIndicator
        :status="{
          contextTokens: store.activeSession?.contextTokens,
          contextWindow: store.activeSession?.contextWindow,
          contextPercent: store.activeSession?.contextPercent,
          connectionState: store.connectionState,
        }"
        :model="store.activeSession?.model"
        :update="store.providerUsage"
        :antigravity-enabled="store.settings.antigravityEnabled"
        :antigravity-usage="store.antigravityUsage"
      />
    </div>
    <WellbeingNudge />
    <SettingsPopover popover-id="settings-popover" @logout="logout" />
    <ToolsPopover popover-id="tools-popover" />
    <CronPopover popover-id="workers-popover" />
    <SiteSwitcherPopover popover-id="site-switcher" />
  </header>
</template>
<style scoped>
.header {
  --side-padding: 0.65rem;
  --toolbar-room: calc(
    100vw - var(--side-padding) * 2 - var(--safe-area-left) - var(--safe-area-right)
  );
  --header-gap: clamp(0px, (var(--toolbar-room) - 308px) / 6, var(--chrome-action-gap));
  --button-size: min(44px, var(--toolbar-room) / 7);

  position: sticky;
  top: 0;
  z-index: 2;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  min-width: 0;
  padding: calc(var(--safe-area-top) + 0.5rem) calc(var(--safe-area-right) + var(--side-padding))
    0.5rem calc(var(--safe-area-left) + var(--side-padding));
  background: var(--color-bg-instance);
  box-shadow: var(--color-shadow-header);
  border-bottom: 1px solid var(--color-chrome-border);
}
.header__controls {
  display: flex;
  align-items: center;
  column-gap: var(--header-gap);
}
.header__status {
  margin-inline-start: auto;
}
.header__brand img {
  width: 1.6rem;
  height: 1.6rem;
  border-radius: 0.35rem;
}
/* Keep the original SDR logo unless both HDR display and modern image
   rendering are available (Safari 26+, Chromium with HDR PNG support). */
@supports (dynamic-range-limit: no-limit) {
  @media (dynamic-range: high) {
    .header__brand img {
      content: var(--hdr-logo);
      dynamic-range-limit: no-limit;
    }
  }
}
.header__button {
  flex: 0 0 var(--button-size);
}
@media (max-width: 360px) {
  .header {
    --side-padding: 4px;
  }
}
</style>

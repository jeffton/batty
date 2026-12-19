import { onUnmounted, ref, watch } from "vue";
import { useAppStore } from "@/client/stores/app";

export function useDeadline(key: "breakUntil" | "nudgeUntil") {
  const store = useAppStore();
  const active = ref(false);
  let timer: ReturnType<typeof setTimeout>;
  function sync() {
    clearTimeout(timer);
    const remaining = (store.wellbeing?.[key] ?? 0) - Date.now() - store.serverClockOffset;
    active.value = remaining > 0;
    if (active.value) timer = setTimeout(sync, remaining);
  }
  watch(() => [store.wellbeing?.[key], store.serverClockOffset], sync, { immediate: true });
  document.addEventListener("visibilitychange", sync);
  window.addEventListener("pageshow", sync);
  onUnmounted(() => {
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", sync);
    window.removeEventListener("pageshow", sync);
  });
  return active;
}

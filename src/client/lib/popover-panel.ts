import { ref, watch, type Ref } from "vue";

export function usePopoverPanel(open: Ref<boolean>, selected: Ref<string>, panel: string) {
  const active = ref(false);
  const mounted = ref(false);
  watch([open, selected], ([isOpen, tab]) => {
    if (!isOpen) active.value = false;
    else if (tab === panel) {
      mounted.value = true;
      active.value = true;
    }
  });
  return { active, mounted };
}

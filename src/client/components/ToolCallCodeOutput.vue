<script setup lang="ts">
import { ref, watch } from "vue";
import CodeBlock from "@/client/components/CodeBlock.vue";

const props = withDefaults(
  defineProps<{
    code: string;
    language?: string;
    compact?: boolean;
    collapsed?: boolean;
    canExpand?: boolean;
    expandButtonLabel?: string;
    command?: string;
    buttonPlacement?: "before" | "after" | "overlay";
    collapsedAlignment?: "start" | "end";
    headPreview?: boolean;
  }>(),
  {
    language: undefined,
    compact: false,
    collapsed: false,
    canExpand: false,
    expandButtonLabel: "",
    command: undefined,
    buttonPlacement: "after",
    collapsedAlignment: "end",
  },
);

const emit = defineEmits<{
  toggleExpanded: [];
}>();

const outputWindow = ref<HTMLElement | null>(null);
const headExpanded = ref(false);
const headOverflows = ref(false);

watch(
  outputWindow,
  (element, _previous, onCleanup) => {
    if (!props.headPreview || !element) return;
    const update = () => {
      if (!headExpanded.value) headOverflows.value = element.scrollHeight > element.clientHeight;
    };
    const observer = new ResizeObserver(update);
    observer.observe(element);
    observer.observe(element.firstElementChild!);
    onCleanup(() => observer.disconnect());
    update();
  },
  { flush: "post" },
);
</script>

<template>
  <div
    :class="props.buttonPlacement === 'overlay' ? 'tool-call__overlay-output' : 'tool-call__shell'"
  >
    <CodeBlock
      v-if="props.command"
      :code="`${props.language === 'powershell' ? 'PS>' : '$'} ${props.command}`"
      :language="props.language"
      :compact="props.compact"
    />

    <div
      v-if="props.canExpand && props.buttonPlacement === 'overlay'"
      class="tool-call__overlay-control"
    >
      <button type="button" class="tool-call__expand-btn" @click="emit('toggleExpanded')">
        {{ props.expandButtonLabel }}
      </button>
    </div>

    <div v-if="props.canExpand && props.buttonPlacement === 'before'" class="tool-call__expand-row">
      <button type="button" class="tool-call__expand-btn" @click="emit('toggleExpanded')">
        {{ props.expandButtonLabel }}
      </button>
    </div>

    <div
      v-if="props.headPreview ? props.code.length > 0 : props.code.trim().length > 0"
      ref="outputWindow"
      :class="[
        'tool-call__output-window',
        props.collapsed ? 'tool-call__output-window--collapsed' : '',
        props.collapsed && props.collapsedAlignment === 'start'
          ? 'tool-call__output-window--collapsed-start'
          : '',
        props.headPreview && !headExpanded ? 'tool-call__output-window--head-preview' : '',
      ]"
    >
      <CodeBlock :code="props.code" :language="props.language" :compact="props.compact" />
    </div>

    <div v-if="props.headPreview && headOverflows" class="tool-call__expand-row">
      <button
        type="button"
        class="tool-call__expand-btn"
        :aria-expanded="headExpanded"
        @click="headExpanded = !headExpanded"
      >
        {{ headExpanded ? "Collapse" : "Show all" }}
      </button>
    </div>
    <div
      v-else-if="props.canExpand && props.buttonPlacement === 'after'"
      class="tool-call__expand-row"
    >
      <button type="button" class="tool-call__expand-btn" @click="emit('toggleExpanded')">
        {{ props.expandButtonLabel }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.tool-call__shell {
  display: grid;
  gap: 0.4rem;
}

.tool-call__overlay-output {
  position: relative;
  padding-top: calc(var(--button-size) + 0.4rem);
}

.tool-call__output-window {
  min-width: 0;
}

.tool-call__output-window--collapsed {
  display: flex;
  align-items: flex-end;
  /* Keep this in sync with OUTPUT_TAIL_LINE_COUNT in ToolCallBlock.vue.
     20lh reserves exactly 20 visible line boxes for the truncated output so the
     transcript height does not bob while the output window changes. */
  min-height: 20lh;
}

.tool-call__output-window--collapsed,
.tool-call__output-window--head-preview {
  max-height: 20lh;
  overflow: hidden;
}

.tool-call__output-window--collapsed-start {
  align-items: flex-start;
}

.tool-call__overlay-control,
.tool-call__expand-row {
  display: flex;
  justify-content: center;
  z-index: 1;
}

.tool-call__overlay-control {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
}

.tool-call__expand-row {
  margin: -0.05rem 0;
}

.tool-call__expand-btn {
  color: var(--color-info);
  background: var(--color-bg-inline-code);
  border: 1px solid color-mix(in srgb, var(--color-info) 30%, transparent);
  border-radius: 0.5rem;
  padding: 0.22rem 0.65rem;
  font-family: inherit;
  font-size: 0.88rem;
  cursor: pointer;
}

@media (hover: hover) {
  .tool-call__expand-btn:hover {
    background: color-mix(in srgb, var(--color-bg-inline-code) 78%, var(--color-info));
  }
}
</style>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { isSubtaskOrderDrag, useSubtaskReorder, type SubtaskReorderOptions } from '../composables/useSubtaskReorder';
import type { Task } from '../types/task';
import AppIcon from './AppIcon.vue';

const props = withDefaults(defineProps<SubtaskReorderOptions>(), { persist: true, disabled: false });
const emit = defineEmits<{ reordered: [ids: string[], parent: Task | null] }>();
const control = ref<HTMLElement | null>(null);
const order = useSubtaskReorder(() => props, (ids, parent) => emit('reordered', ids, parent));
let row: HTMLElement | null = null;
const clearTarget = (): void => { row?.classList.remove('subtask-drop-before', 'subtask-drop-after'); };
const afterTarget = (event: DragEvent): boolean => {
  const bounds = row?.getBoundingClientRect();
  return !!bounds && event.clientY > bounds.top + bounds.height / 2;
};
const dragOver = (event: DragEvent): void => {
  if (!isSubtaskOrderDrag(event)) return;
  event.stopPropagation();
  clearTarget();
  if (!order.accepts(event)) return;
  event.preventDefault();
  row?.classList.add(afterTarget(event) ? 'subtask-drop-after' : 'subtask-drop-before');
};
const drop = (event: DragEvent): void => {
  if (!isSubtaskOrderDrag(event)) return;
  event.stopPropagation();
  event.preventDefault();
  clearTarget();
  order.drop(event, afterTarget(event));
};
const finish = (): void => {
  order.finish();
  document.querySelectorAll('.subtask-drop-before, .subtask-drop-after').forEach((element) => element.classList.remove('subtask-drop-before', 'subtask-drop-after'));
};
onMounted(() => {
  row = control.value?.closest<HTMLElement>('[data-subtask-row], li') ?? null;
  row?.addEventListener('dragover', dragOver);
  row?.addEventListener('dragleave', clearTarget);
  row?.addEventListener('drop', drop);
});
onBeforeUnmount(() => {
  row?.removeEventListener('dragover', dragOver);
  row?.removeEventListener('dragleave', clearTarget);
  row?.removeEventListener('drop', drop);
  clearTarget();
});
</script>

<template>
  <span ref="control" class="subtask-order" :data-task-order-id="task.id" @click.stop>
    <span class="subtask-order__index">{{ order.index.value + 1 }}</span>
    <button type="button" class="subtask-order__grip" :draggable="order.enabled.value" :disabled="!order.enabled.value"
      title="调整子任务顺序" :aria-label="`调整 ${task.title} 的顺序`"
      @dragstart.stop="order.start" @dragend.stop="finish"
      @keydown.up.prevent.stop="order.move(-1)" @keydown.down.prevent.stop="order.move(1)" @keydown.esc.prevent.stop="finish">
      <AppIcon name="gripVertical" :size="14" />
    </button>
    <span class="subtask-order__moves">
      <button type="button" title="上移" :aria-label="`上移 ${task.title}`" :disabled="!order.enabled.value || order.index.value === 0" @click="order.move(-1)"><AppIcon name="arrowUp" :size="12" /></button>
      <button type="button" title="下移" :aria-label="`下移 ${task.title}`" :disabled="!order.enabled.value || order.index.value === order.siblings.value.length - 1" @click="order.move(1)"><AppIcon name="arrowDown" :size="12" /></button>
    </span>
    <span v-if="order.error.value" class="subtask-order__error" role="alert">{{ order.error.value }}</span>
  </span>
</template>

<style scoped>
.subtask-order { position: relative; display: inline-flex; align-items: center; flex: 0 0 56px; width: 56px; height: 30px; gap: 2px; color: var(--color-text-muted); }
.subtask-order__index { min-width: 16px; text-align: right; font-size: var(--text-xs); font-variant-numeric: tabular-nums; }
.subtask-order button { display: flex; align-items: center; justify-content: center; padding: 0; border: 0; background: transparent; color: inherit; border-radius: 3px; }
.subtask-order button:disabled { opacity: .3; cursor: default; }
.subtask-order button:focus-visible { outline: 2px solid var(--color-accent); }
.subtask-order__grip { width: 18px; height: 28px; cursor: grab; }
.subtask-order__moves { display: flex; flex-direction: column; }
.subtask-order__moves button { width: 18px; height: 14px; cursor: pointer; }
.subtask-order__error { position: absolute; left: 0; top: 100%; width: 220px; max-width: 65vw; padding: 6px; background: var(--color-bg-elevated); color: var(--color-priority-high); border: 1px solid var(--color-border-default); z-index: 5; font-size: var(--text-xs); }
:global(.subtask-drop-before) { box-shadow: inset 0 2px var(--color-accent) !important; }
:global(.subtask-drop-after) { box-shadow: inset 0 -2px var(--color-accent) !important; }
</style>
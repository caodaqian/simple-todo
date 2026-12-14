<script setup lang="ts">
import { computed, ref } from 'vue';
import { toggleSidebarFilter } from '../../services/filterUtils';
import { getTaskDateRules } from '../../services/searchService';
import { settingsService } from '../../services/settingsService';
import { stickyNoteService } from '../../services/stickyNoteService';
import { STICKY_SECTION_LABELS, TODO_VIEW_LABELS, type DailyStickySection, type TodoView } from '../../types/settings';
import type { StickyNoteSource } from '../../types/stickyNote';

const props = defineProps<{ source: StickyNoteSource; count: number }>();
const emit = defineEmits<{ change: [source: StickyNoteSource] }>();

const savedViews = ref(settingsService.getViews());
const refreshViews = (): void => { savedViews.value = settingsService.getViews(); };
const scopeKey = computed(() => {
  const { source } = props;
  if (source.sourceKind === 'saved' && savedViews.value.some(view => view.id === source.savedViewId)) {
    return `saved:${source.savedViewId}`;
  }
  const section = source.section as DailyStickySection;
  if (source.sourceKind === 'current' && STICKY_SECTION_LABELS[section] === source.title) {
    const { showCompleted, ...filter } = source.filter;
    const { showCompleted: presetShowCompleted, ...preset } = toggleSidebarFilter({}, section, getTaskDateRules());
    if (JSON.stringify(filter) === JSON.stringify(preset) && (!presetShowCompleted || showCompleted)) return section;
  }
  return 'current';
});

const selectScope = (event: Event): void => {
  const key = (event.target as HTMLSelectElement).value;
  const saved = savedViews.value.find(view => `saved:${view.id}` === key);
  if (saved) {
    emit('change', stickyNoteService.buildSourceFromSaved(saved));
  } else if (Object.hasOwn(STICKY_SECTION_LABELS, key)) {
    const section = key as DailyStickySection;
    const filter = toggleSidebarFilter({}, section, getTaskDateRules());
    emit('change', stickyNoteService.buildSourceFromCurrent({
      title: STICKY_SECTION_LABELS[section], section, view: props.source.view,
      filter: { ...filter, showCompleted: filter.showCompleted ?? settingsService.getSettings().showCompleted },
      ...(props.source.sort ? { sort: props.source.sort } : {}),
    }));
  }
};

const selectLayout = (event: Event): void => {
  const view = (event.target as HTMLSelectElement).value as TodoView;
  emit('change', { ...props.source, view, updatedAt: Date.now() });
};
</script>

<template>
  <div class="view-picker">
    <select aria-label="切换便签视图" :title="source.title" :value="scopeKey" @focus="refreshViews" @change="selectScope">
      <option v-if="scopeKey === 'current'" value="current">{{ source.title }}</option>
      <optgroup label="任务范围">
        <option v-for="(label, key) in STICKY_SECTION_LABELS" :key="key" :value="key">{{ label }}</option>
      </optgroup>
      <optgroup v-if="savedViews.length" label="保存视图">
        <option v-for="saved in savedViews" :key="saved.id" :value="`saved:${saved.id}`">{{ saved.name }}</option>
      </optgroup>
    </select>
    <div class="view-picker__meta">
      <select aria-label="便签布局" :value="source.view" @change="selectLayout">
        <option v-for="(label, key) in TODO_VIEW_LABELS" :key="key" :value="key">{{ label }}</option>
      </select>
      <span>· {{ count }} 项</span>
    </div>
  </div>
</template>

<style scoped>
.view-picker { min-width: 0; max-width: 100%; }
select {
  -webkit-app-region: no-drag;
  max-width: 100%;
  border: 0;
  border-radius: var(--radius-sm);
  padding: 0;
  background: var(--color-bg-base);
  color: inherit;
  font: inherit;
  cursor: pointer;
  text-overflow: ellipsis;
}
.view-picker > select { font-weight: 600; font-size: var(--text-lg); }
.view-picker__meta {
  display: flex;
  align-items: center;
  gap: 4px;
  color: var(--color-text-secondary);
  font-size: var(--text-xs);
  white-space: nowrap;
}
</style>

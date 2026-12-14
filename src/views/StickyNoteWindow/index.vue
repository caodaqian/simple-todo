<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import SubtaskOrderControl from '../../components/SubtaskOrderControl.vue';
import { subtaskDragActive } from '../../composables/useSubtaskReorder';
import AppIcon from '../../components/AppIcon.vue';
import PomodoroStartButton from '../../components/PomodoroStartButton.vue';
import PomodoroStatusPill from '../../components/PomodoroStatusPill.vue';
import TaskCompletionBlockedModal from '../../components/TaskCompletionBlockedModal.vue';
import { useCompletionBlockedModal } from '../../composables/useCompletionBlockedModal';
import { renderMarkdown } from '../../services/markdownService';
import { stickyNoteService } from '../../services/stickyNoteService';
import { buildStickyTaskGroups } from '../../services/stickyViewProjection';
import { getOrderedChildren } from '../../services/taskOrderService';
import { taskService } from '../../services/taskService';
import { getTaskPath, MAX_TASK_LEVEL } from '../../services/taskHierarchy';
import { STICKY_WINDOW_COMMAND, STICKY_WINDOW_STATE, type StickyNoteSource, type StickyWindowCommand, type StickyWindowState } from '../../types/stickyNote';
import StickyViewPicker from './StickyViewPicker.vue';
import type { Task, TaskPriority, TaskStatus } from '../../types/task';
import { getTaskEnd, getTaskStart } from '../../types/task';

const TASKS_CHANGED_EVENT = 'jianyue:tasks-changed';
const STICKY_INIT_EVENT = 'jianyue:sticky-window-init';
const STICKY_SOURCE_UPDATED_EVENT = 'jianyue:sticky-source-updated';
const STICKY_INIT_KEY = 'jianyue.sticky.init';

interface StickyWindowInitPayload {
  type: 'sticky-note';
  source: StickyNoteSource;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

const isStickyNoteSource = (value: unknown): value is StickyNoteSource => {
  if (!isRecord(value)) return false;
  return value.sourceKind === 'current' || value.sourceKind === 'saved'
    ? typeof value.title === 'string' && typeof value.view === 'string' && typeof value.section === 'string' && isRecord(value.filter)
    : false;
};

const isStickyInitPayload = (value: unknown): value is StickyWindowInitPayload => {
  if (!isRecord(value)) return false;
  return value.type === 'sticky-note' && isStickyNoteSource(value.source);
};

const readInitSource = (): StickyNoteSource | null => {
  try {
    const raw = window.sessionStorage.getItem(STICKY_INIT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return isStickyInitPayload(parsed) ? parsed.source : null;
  } catch {
    return null;
  }
};

const source = ref(readInitSource() ?? stickyNoteService.getSource());
const nativeState = ref<StickyWindowState>({ pinned: true, collapsed: false });
const isChildWindow = computed(() => !!window.utools?.sendToParent && window.utools.getWindowType?.() === 'browser');
const requestWindowAction = (command: StickyWindowCommand): void => {
  if (isChildWindow.value) window.utools?.sendToParent?.(STICKY_WINDOW_COMMAND, command);
};
const handleWindowState = (event: Event): void => {
  const state: unknown = (event as CustomEvent<unknown>).detail;
  if (isRecord(state) && typeof state.pinned === 'boolean' && typeof state.collapsed === 'boolean') {
    nativeState.value = { pinned: state.pinned, collapsed: state.collapsed };
  }
};
const tasks = ref<Task[]>([]);
const detailPath = ref<string[]>([]);
const subtaskDraft = ref('');
const hierarchyNotice = ref('');
const reorderingSubtasks = ref(false);
const recentCompletion = ref<{ id: string; title: string; previousStatus: TaskStatus; undoable: boolean } | null>(null);
let completionTimer: number | null = null;
const listBodyRef = ref<HTMLElement | null>(null);
const detailBackRef = ref<HTMLButtonElement | null>(null);

const groups = computed(() => buildStickyTaskGroups(tasks.value, source.value));
const visibleGroups = computed(() => {
  if (source.value.view !== 'list') return groups.value;
  const visibleIds = new Set(groups.value.flatMap((group) => group.tasks.map((item) => item.task.id)));
  return groups.value.map((group) => ({
    ...group,
    tasks: group.tasks.filter((item) => !item.task.parentTaskId || !visibleIds.has(item.task.parentTaskId)),
  })).filter((group) => group.tasks.length > 0);
});
const totalCount = computed(() => visibleGroups.value.reduce((sum, group) => sum + group.tasks.length, 0));
const activeDetailTask = computed(() => tasks.value.find((task) => task.id === detailPath.value.at(-1)) ?? null);
const detailBreadcrumb = computed(() => activeDetailTask.value ? getTaskPath(activeDetailTask.value.id, tasks.value) : []);
const activeDetailChildren = computed(() => activeDetailTask.value
  ? getOrderedChildren(activeDetailTask.value.id, tasks.value)
  : []);
const activeDetailTasks = computed(() => activeDetailChildren.value);
const detailParentTitle = computed(() => tasks.value.find((task) => task.id === activeDetailTask.value?.parentTaskId)?.title);
let pendingInit: StickyWindowInitPayload | null = null;
const descriptionHtml = computed(() => {
  const description = activeDetailTask.value?.description.trim() ?? '';
  return description ? renderMarkdown(description) : '<p class="sticky-detail__empty">暂无描述</p>';
});

const descriptionPreviewCache = new Map<string, string>();
const descriptionPreview = (description: string): string => {
  if (!description.trim()) return '';
  const cached = descriptionPreviewCache.get(description);
  if (cached !== undefined) return cached;
  const element = document.createElement('div');
  element.innerHTML = renderMarkdown(description);
  const preview = (element.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (descriptionPreviewCache.size >= 200) descriptionPreviewCache.clear();
  descriptionPreviewCache.set(description, preview);
  return preview;
};

const priorityLabels: Record<TaskPriority, string> = {
  low: '低',
  medium: '中',
  high: '高',
  urgent: '紧急',
};

const load = (): void => {
  if (subtaskDragActive.value) return;
  tasks.value = taskService.getAll();
};

const changeView = (nextSource: StickyNoteSource): void => {
  source.value = stickyNoteService.saveSource(nextSource);
  try {
    window.sessionStorage.setItem(STICKY_INIT_KEY, JSON.stringify({ type: 'sticky-note', source: nextSource }));
  } catch {
    // The active view remains usable when session storage is unavailable.
  }
};

const applyStickyInit = (payload: unknown): void => {
  if (!isStickyInitPayload(payload)) return;
  if (subtaskDragActive.value) { pendingInit = payload; return; }
  detailPath.value = [];
  reorderingSubtasks.value = false;
  source.value = payload.source;
  stickyNoteService.saveSource(payload.source);
  tasks.value = taskService.getAll();
};

const handleStickyInit = (event: Event): void => {
  applyStickyInit((event as CustomEvent<unknown>).detail);
};

const notifyParentChanged = (): void => {
  window.dispatchEvent(new CustomEvent(TASKS_CHANGED_EVENT));
  try {
    const utools = window.utools;
    if (utools?.getWindowType?.() === 'browser') {
      utools.sendToParent?.(TASKS_CHANGED_EVENT);
    }
  } catch {
    // Cross-window refresh is best effort.
  }
};

const refreshAfterWrite = (): void => {
  load();
  notifyParentChanged();
};

watch(subtaskDragActive, (active) => {
  if (active) return;
  if (pendingInit) { const payload = pendingInit; pendingInit = null; applyStickyInit(payload); }
  load();
});

const { blockedInfo, guardedChangeStatus, dismissBlockedModal } = useCompletionBlockedModal();

const handleStatusChange = (task: Task, status: TaskStatus): Task | null => {
  const updated = guardedChangeStatus(task.id, status);
  refreshAfterWrite();
  return updated;
};

const toggleDone = (task: Task): void => {
  const nextStatus = task.status === 'done' ? 'todo' : 'done';
  const updated = handleStatusChange(task, nextStatus);
  if (!updated) return;
  if (completionTimer !== null) window.clearTimeout(completionTimer);
  if (nextStatus === 'done') {
    recentCompletion.value = { id: task.id, title: task.title, previousStatus: task.status, undoable: !task.repeat };
    completionTimer = window.setTimeout(() => { recentCompletion.value = null; completionTimer = null; }, 5000);
  } else {
    recentCompletion.value = null;
    completionTimer = null;
  }
};

const undoCompletion = (): void => {
  const notice = recentCompletion.value;
  if (!notice?.undoable) return;
  const current = taskService.getById(notice.id);
  if (current) handleStatusChange(current, notice.previousStatus);
  if (completionTimer !== null) window.clearTimeout(completionTimer);
  completionTimer = null;
  recentCompletion.value = null;
};

const openDetail = (taskId: string): void => {
  if (detailPath.value.at(-1) === taskId) return;
  reorderingSubtasks.value = false;
  detailPath.value = [...detailPath.value, taskId];
  subtaskDraft.value = '';
  hierarchyNotice.value = '';
  void nextTick(() => detailBackRef.value?.focus());
};

const addDetailSubtask = (): void => {
  const title = subtaskDraft.value.trim();
  const parent = activeDetailTask.value;
  if (!title || !parent || detailBreadcrumb.value.length >= MAX_TASK_LEVEL || detailBreadcrumb.value[0]?.parentTaskId) return;
  const hadCompletedAncestor = detailBreadcrumb.value.some((task) => task.status === 'done');
  if (!taskService.addSubtask(parent.id, title)) return;
  subtaskDraft.value = '';
  refreshAfterWrite();
  hierarchyNotice.value = hadCompletedAncestor ? '已恢复上级任务为进行中' : '';
};

const openInMainEditor = (): void => {
  const task = activeDetailTask.value;
  if (!task || !isChildWindow.value) return;
  window.utools?.sendToParent?.('jianyue:open-task', task.id);
};

const closeDetail = (): void => {
  const closedId = detailPath.value.at(-1);
  reorderingSubtasks.value = false;
  detailPath.value = detailPath.value.slice(0, -1);
  void nextTick(() => {
    if (detailPath.value.length > 0) {
      detailBackRef.value?.focus();
      return;
    }
    const buttons = listBodyRef.value?.querySelectorAll<HTMLButtonElement>('.sticky-task__open');
    Array.from(buttons ?? []).find((button) => button.dataset.taskId === closedId)?.focus();
  });
};

const openFromContextMenu = (event: MouseEvent, taskId: string): void => {
  event.preventDefault();
  openDetail(taskId);
};

const handleStickyKeydown = (event: KeyboardEvent): void => {
  if (event.key !== 'Escape' || detailPath.value.length === 0 || blockedInfo.value) return;
  event.preventDefault();
  closeDetail();
};

const handleViewBlockedChildren = (): void => {
  const parent = blockedInfo.value?.parent;
  dismissBlockedModal();
  if (parent) openDetail(parent.id);
};

const closeWindow = (): void => {
  window.close();
};

const formatDue = (task: Task): string => {
    const start = getTaskStart(task);
    const deadline = getTaskEnd(task);
    if (start === undefined && deadline === undefined) return '';
    if (start !== undefined && deadline !== undefined && start !== deadline) {
      const fmt = (ts: number): string => new Date(ts).toLocaleString('zh-CN', {
        month: 'numeric',
        day: 'numeric',
        hour: task.allDay ? undefined : '2-digit',
        minute: task.allDay ? undefined : '2-digit',
        hour12: false,
      });
      return task.allDay ? `${fmt(start)} ~ ${fmt(deadline)}` : `${fmt(start)} - ${fmt(deadline)}`;
    }
    const ts = deadline ?? start;
  if (ts === undefined) return '';
  return new Date(ts).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric',
    hour: task.allDay ? undefined : '2-digit',
    minute: task.allDay ? undefined : '2-digit',
    hour12: false,
  });
};

const formatListDue = (task: Task): string => {
  const end = getTaskEnd(task);
  if (end === undefined) return '';
  const due = new Date(end);
  const now = new Date();
  if (source.value.section === 'today' && due.toDateString() === now.toDateString()) {
    return task.allDay ? '' : due.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  return formatDue(task);
};

let refreshTimer: number | null = null;

onMounted(() => {
  load();
  window.addEventListener(STICKY_INIT_EVENT, handleStickyInit);
  window.addEventListener(STICKY_SOURCE_UPDATED_EVENT, handleStickyInit);
  window.addEventListener(STICKY_WINDOW_STATE, handleWindowState);
  requestWindowAction('get-state');
  window.addEventListener('keydown', handleStickyKeydown, true);
  refreshTimer = window.setInterval(load, 2_000);
});

onUnmounted(() => {
  window.removeEventListener(STICKY_INIT_EVENT, handleStickyInit);
  window.removeEventListener(STICKY_SOURCE_UPDATED_EVENT, handleStickyInit);
  window.removeEventListener(STICKY_WINDOW_STATE, handleWindowState);
  window.removeEventListener('keydown', handleStickyKeydown, true);
  if (refreshTimer !== null) window.clearInterval(refreshTimer);
  if (completionTimer !== null) window.clearTimeout(completionTimer);
});
</script>

<template>
  <section class="sticky-window" :class="{ 'is-collapsed': nativeState.collapsed }">
    <header class="sticky-header">
      <strong v-if="nativeState.collapsed" class="sticky-folded-title">{{ activeDetailTask?.title ?? source.title }}</strong>
      <StickyViewPicker v-else-if="!activeDetailTask" :source="source" :count="totalCount" @change="changeView" />
      <button v-else ref="detailBackRef" type="button" class="sticky-detail__close" aria-label="返回"
        @click="closeDetail">
        <AppIcon name="chevronLeft" :size="17" />
        <span>{{ detailPath.length > 1 ? '返回任务' : `返回${source.title}` }}</span>
      </button>
      <div class="sticky-window-actions">
        <template v-if="isChildWindow">
          <button type="button" class="sticky-close" :aria-pressed="nativeState.pinned"
            :title="nativeState.pinned ? '取消置顶' : '置顶便签'" :aria-label="nativeState.pinned ? '取消置顶' : '置顶便签'"
            @click="requestWindowAction('toggle-pin')"><AppIcon :name="nativeState.pinned ? 'pin' : 'pinOff'" :size="16" /></button>
          <button type="button" class="sticky-close" :aria-expanded="!nativeState.collapsed"
            :title="nativeState.collapsed ? '展开便签' : '折叠便签'" :aria-label="nativeState.collapsed ? '展开便签' : '折叠便签'"
            @click="requestWindowAction('toggle-collapse')"><AppIcon :name="nativeState.collapsed ? 'chevronDown' : 'chevronUp'" :size="16" /></button>
          <button type="button" class="sticky-close" title="最小化便签" aria-label="最小化便签"
            @click="requestWindowAction('minimize')"><AppIcon name="minus" :size="16" /></button>
        </template>
        <button type="button" class="sticky-close" title="关闭便签" aria-label="关闭便签" @click="closeWindow">
          <AppIcon name="x" :size="16" />
        </button>
      </div>
    </header>

    <div v-show="!nativeState.collapsed" class="sticky-timer">
      <PomodoroStatusPill />
    </div>

    <main ref="listBodyRef" v-show="!activeDetailTask && !nativeState.collapsed" class="sticky-body">
      <div v-if="totalCount === 0" class="sticky-empty">{{ source.title }}没有任务</div>
      <section v-for="group in visibleGroups" v-else :key="group.key" class="sticky-group">
        <div v-if="source.view !== 'list' || visibleGroups.length > 1" class="sticky-group__header">
          <span>{{ group.title }}</span>
          <span class="count-badge count-badge--muted">{{ group.tasks.length }}</span>
        </div>

        <template v-for="item in group.tasks" :key="item.task.id">
          <article class="sticky-task" data-subtask-row
            :class="{ 'sticky-task--done': item.task.status === 'done' }"
            @contextmenu="openFromContextMenu($event, item.task.id)">
            <button type="button" class="sticky-task__check" :class="{ 'is-done': item.task.status === 'done' }"
              :aria-label="`${item.task.status === 'done' ? '恢复' : '完成'} ${item.task.title}`"
              :aria-pressed="item.task.status === 'done'" @click="toggleDone(item.task)">
              <AppIcon :name="item.task.status === 'done' ? 'checkCircle2' : 'circle'" :size="20" />
            </button>
            <button type="button" class="sticky-task__open" :data-task-id="item.task.id"
              :aria-label="`查看 ${item.task.title} 详情`" @click="openDetail(item.task.id)">
              <span class="sticky-task__title-row">
                <span class="sticky-task__title">{{ item.task.title }}</span>
                <span v-if="formatListDue(item.task)" class="sticky-task__due">{{ formatListDue(item.task) }}</span>
              </span>
              <span v-if="descriptionPreview(item.task.description)" class="sticky-task__preview">{{ descriptionPreview(item.task.description) }}</span>
              <span v-if="item.subtaskTotal > 0 || item.parentTitle" class="sticky-task__meta">
                <span v-if="item.parentTitle" class="sticky-parent-context">属于：{{ item.parentTitle }}</span>
                <span v-if="item.subtaskTotal > 0" class="sticky-subtasks">
                  子任务 {{ item.subtaskCompleted }}/{{ item.subtaskTotal }}
                </span>
              </span>
              <span v-if="item.depth > 2 || item.parentTitle === '原父任务已不存在'" class="sticky-hierarchy-issue">层级待整理</span>
            </button>
            <AppIcon name="chevronRight" :size="15" class="sticky-task__chevron" aria-hidden="true" />
          </article>
        </template>
      </section>
    </main>

    <main v-if="activeDetailTask" v-show="!nativeState.collapsed" class="sticky-detail" aria-label="任务详情">
      <nav class="sticky-detail__breadcrumb" aria-label="任务层级">
        <template v-for="(ancestor, index) in detailBreadcrumb" :key="ancestor.id">
          <span v-if="index > 0" aria-hidden="true">›</span>
          <button v-if="index < detailBreadcrumb.length - 1" type="button" @click="openDetail(ancestor.id)">{{ ancestor.title }}</button>
          <span v-else aria-current="page">{{ ancestor.title }}</span>
        </template>
      </nav>
      <p v-if="detailBreadcrumb.length > MAX_TASK_LEVEL || detailBreadcrumb[0]?.parentTaskId" class="sticky-hierarchy-issue">层级待整理，请在主界面选择合法位置。</p>
      <h1 class="sticky-detail__title">{{ activeDetailTask.title }}</h1>
      <div class="sticky-detail__meta">
        <span v-if="detailParentTitle" class="sticky-parent-context">属于：{{ detailParentTitle }}</span>
        <span v-if="formatDue(activeDetailTask)" class="sticky-task__due sticky-detail__due">
          <AppIcon name="calendarClock" :size="12" />{{ formatDue(activeDetailTask) }}
        </span>
        <span class="priority-dot" :class="activeDetailTask.priority" aria-hidden="true" />
        <span class="sticky-priority-label">{{ priorityLabels[activeDetailTask.priority] }}优先级</span>
        <span v-if="activeDetailTask.group" class="chip chip--group">{{ activeDetailTask.group }}</span>
        <span v-for="tag in activeDetailTask.tags" :key="tag" class="tag-chip">{{ tag }}</span>
      </div>
      <div class="sticky-detail__actions">
        <button v-if="isChildWindow" type="button" class="sticky-detail__edit-main" @click="openInMainEditor">在主界面编辑</button>
        <button type="button" class="sticky-detail__complete" :aria-pressed="activeDetailTask.status === 'done'"
          @click="toggleDone(activeDetailTask)">
          <AppIcon :name="activeDetailTask.status === 'done' ? 'checkCircle2' : 'circle'" :size="17" />
          {{ activeDetailTask.status === 'done' ? '已完成 · 点击恢复' : '完成任务' }}
        </button>
        <button v-if="activeDetailTask.status !== 'done'" type="button" class="sticky-detail__status"
          :aria-label="activeDetailTask.status === 'doing' ? '改为待办' : '开始任务'"
          @click="handleStatusChange(activeDetailTask, activeDetailTask.status === 'doing' ? 'todo' : 'doing')">
          {{ activeDetailTask.status === 'doing' ? '改为待办' : '开始任务' }}
        </button>
        <PomodoroStartButton :task="activeDetailTask" @started="load" />
      </div>
      <section class="sticky-detail__section" aria-labelledby="sticky-description-heading">
        <h2 id="sticky-description-heading">描述</h2>
        <div class="sticky-detail__desc" v-html="descriptionHtml"></div>
      </section>
      <section class="sticky-detail__section sticky-detail__subtasks" aria-labelledby="sticky-subtasks-heading">
        <div class="sticky-detail__subtasks-heading">
          <h2 id="sticky-subtasks-heading">子任务 <span>{{ activeDetailChildren.filter((child) => child.status === 'done').length }}/{{ activeDetailChildren.length }}</span></h2>
          <button v-if="activeDetailChildren.length > 1" type="button" class="sticky-detail__reorder"
            :aria-label="reorderingSubtasks ? '完成子任务排序' : '调整子任务顺序'"
            @click="reorderingSubtasks = !reorderingSubtasks">
            {{ reorderingSubtasks ? '完成排序' : '调整顺序' }}
          </button>
        </div>
        <p v-if="activeDetailChildren.length === 0" class="sticky-detail__empty">暂无子任务</p>
        <div v-else class="sticky-detail__subtask-list">
          <article v-for="child in activeDetailChildren" :key="child.id" class="sticky-detail__subtask-item"
            :class="{ 'is-done': child.status === 'done' }" data-subtask-row>
            <SubtaskOrderControl v-if="reorderingSubtasks" :task="child" :tasks="tasks" :visible="activeDetailTasks"
              :scope="`sticky-detail:${activeDetailTask.id}`" @reordered="refreshAfterWrite" />
            <button type="button" class="sticky-task__check" :class="{ 'is-done': child.status === 'done' }"
              :aria-label="`${child.status === 'done' ? '恢复' : '完成'} ${child.title}`"
              :aria-pressed="child.status === 'done'" @click="toggleDone(child)">
              <AppIcon :name="child.status === 'done' ? 'checkCircle2' : 'circle'" :size="19" />
            </button>
            <button type="button" class="sticky-detail__subtask-open" @click="openDetail(child.id)">
              <span class="sticky-detail__subtask-title">{{ child.title }}</span>
              <span v-if="descriptionPreview(child.description)" class="sticky-task__preview">{{ descriptionPreview(child.description) }}</span>
              <span v-if="formatDue(child)" class="sticky-task__due">{{ formatDue(child) }}</span>
            </button>
            <AppIcon name="chevronRight" :size="15" class="sticky-task__chevron" aria-hidden="true" />
          </article>
        </div>
        <div v-if="detailBreadcrumb.length < MAX_TASK_LEVEL && !detailBreadcrumb[0]?.parentTaskId" class="sticky-detail__add-row">
          <input v-model="subtaskDraft" class="sticky-detail__add-input" type="text" placeholder="新增子任务" aria-label="新增子任务标题" @keydown.enter="addDetailSubtask" />
          <button type="button" class="sticky-detail__add-button" :disabled="!subtaskDraft.trim()" @click="addDetailSubtask">新增</button>
        </div>
        <p v-if="hierarchyNotice" class="sticky-hierarchy-notice" role="status">{{ hierarchyNotice }}</p>
      </section>
    </main>
    <div v-if="recentCompletion && !nativeState.collapsed" class="sticky-feedback" role="status">
      <span>已完成：{{ recentCompletion.title }}</span>
      <button v-if="recentCompletion.undoable" type="button"
        :aria-label="`撤销完成 ${recentCompletion.title}`" @click="undoCompletion">撤销</button>
    </div>
    <TaskCompletionBlockedModal v-if="blockedInfo && !nativeState.collapsed" :info="blockedInfo" @cancel="dismissBlockedModal"
      @view-children="handleViewBlockedChildren" />
  </section>
</template>

<style scoped>
.sticky-detail__breadcrumb {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
  margin-bottom: var(--space-2);
  color: var(--color-text-muted);
  font-size: var(--text-sm);
}

.sticky-detail__breadcrumb button {
  border: 0;
  padding: 0;
  background: none;
  color: inherit;
  cursor: pointer;
}

.sticky-detail__breadcrumb [aria-current="page"] { color: var(--color-text-primary); }
.sticky-hierarchy-issue { color: var(--color-priority-high); font-size: var(--text-xs); }
.sticky-hierarchy-notice { margin: var(--space-2) 0 0; color: var(--color-accent); font-size: var(--text-xs); }

.sticky-detail__add-row { display: flex; gap: var(--space-2); margin-top: var(--space-2); }
.sticky-detail__add-input {
  flex: 1;
  min-width: 0;
  padding: var(--space-2);
  border: 1px solid var(--color-border-default);
  border-radius: var(--radius-sm);
  background: var(--color-bg-panel);
  color: var(--color-text-primary);
}
.sticky-detail__add-button {
  border: 0;
  border-radius: var(--radius-sm);
  padding: 0 var(--space-3);
  background: var(--color-accent);
  color: var(--color-bg-panel);
  cursor: pointer;
}
.sticky-detail__add-button:disabled { opacity: .5; cursor: default; }

.sticky-window {
  position: relative;
  height: 100vh;
  overflow: hidden;
  background: var(--color-bg-base);
  color: var(--color-text-primary);
  border: 1px solid var(--color-border-default);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
  display: flex;
  flex-direction: column;
}

.sticky-header {
  -webkit-app-region: drag;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  background: var(--color-accent-soft);
  border-bottom: 1px solid var(--color-border-subtle);
  flex-shrink: 0;
}

.sticky-window-actions {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 3px;
}

.sticky-folded-title,
.sticky-detail__close span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sticky-window-actions [aria-pressed="true"] {
  color: var(--color-accent);
  background: var(--color-accent-soft);
}

.sticky-close {
  -webkit-app-region: no-drag;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 1px solid var(--color-border-default);
  border-radius: var(--radius-sm);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--color-text-secondary);
}

.sticky-close:hover {
  color: var(--color-text-primary);
  background: var(--color-bg-hover);
}

.sticky-timer {
  padding: var(--space-1) var(--space-3) 0;
  min-height: 24px;
  flex-shrink: 0;
}

.sticky-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: var(--space-1) var(--space-3) var(--space-2);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.sticky-empty {
  color: var(--color-text-secondary);
  text-align: center;
  padding: var(--space-8) var(--space-3);
}

.sticky-group {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.sticky-group__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  color: var(--color-text-secondary);
  font-size: var(--text-xs);
  font-weight: 600;
}

.sticky-task {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  margin-left: calc(var(--sticky-task-depth, 0) * var(--space-3));
  padding: 6px var(--space-2);
  border-radius: var(--radius-md);
  border: 1px solid var(--color-border-subtle);
  background: var(--color-bg-elevated);
  min-width: 0;
}

.sticky-task:hover,
.sticky-task:focus-visible {
  background: var(--color-bg-hover);
  border-color: var(--color-border-default);
  outline: none;
}

.sticky-task__title-row,
.sticky-task__meta,
.sticky-detail__meta {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  min-width: 0;
}

.sticky-task__title-row {
  width: 100%;
}

.sticky-task__title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
}

.sticky-task__due,
.sticky-subtasks {
  flex-shrink: 0;
  color: var(--color-text-muted);
  font-size: var(--text-xs);
}

.sticky-task__meta {
  margin-top: 2px;
  overflow: hidden;
  white-space: nowrap;
}

.sticky-parent-context,
.sticky-priority-label {
  flex-shrink: 0;
  color: var(--color-text-muted);
  font-size: var(--text-xs);
}

.sticky-detail {
  -webkit-app-region: no-drag;
  position: absolute;
  top: 72px;
  right: var(--space-3);
  z-index: var(--z-popover);
  width: min(320px, calc(100vw - 24px));
  max-height: 70vh;
  overflow-y: auto;
  padding: var(--space-3);
  border-radius: var(--radius-lg);
  border: 1px solid var(--color-border-default);
  background: var(--color-bg-elevated);
  box-shadow: var(--shadow-lg);
}

.sticky-detail__close {
  -webkit-app-region: no-drag;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--color-text-muted);
}

.sticky-detail__close:hover {
  color: var(--color-text-primary);
  background: var(--color-bg-hover);
}

.sticky-detail__meta {
  flex-wrap: wrap;
  margin-bottom: var(--space-2);
}

.sticky-detail__desc {
  padding: var(--space-2) 0;
  border-top: 1px solid var(--color-border-subtle);
  border-bottom: 1px solid var(--color-border-subtle);
  color: var(--color-text-secondary);
  font-size: var(--text-sm);
}

.sticky-detail__desc :deep(p) {
  margin: 0 0 var(--space-1);
}

.sticky-detail__subtasks {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin-top: var(--space-2);
}

.sticky-detail__empty {
  color: var(--color-text-muted);
  margin: 0;
}

.sticky-detail__subtask-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.sticky-detail__subtask-item {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-1);
  border: 1px solid var(--color-border-subtle);
  border-radius: var(--radius-md);
  background: var(--color-bg-surface);
}

.sticky-detail__subtask-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-text-primary);
  font-size: var(--text-sm);
  font-weight: 500;
}

@media (max-height: 340px) {
  .sticky-header {
    padding: 6px var(--space-2);
  }

  .sticky-timer,
  .sticky-group__header,
  .sticky-task__meta {
    display: none;
  }

  .sticky-close {
    width: 24px;
    height: 24px;
  }

  .sticky-body {
    padding: 4px var(--space-2) var(--space-2);
    gap: 4px;
  }

  .sticky-group {
    gap: 4px;
  }

  .sticky-task {
    min-height: 30px;
    padding: 4px 6px;
  }

  .sticky-detail {
    top: 40px;
    max-height: calc(100vh - 48px);
  }
}

/* 便签清单：让任务标题与下一步动作成为视觉中心。 */
.sticky-header {
  min-height: 54px;
  padding: 9px 14px;
  background: var(--color-bg-base);
}

.is-collapsed .sticky-header {
  height: 100%;
  min-height: 0;
  padding: 4px 8px;
  border-bottom: 0;
}

.sticky-timer {
  min-height: 0;
}

.sticky-timer:empty {
  display: none;
}

.sticky-body {
  padding: 12px 14px 18px;
  gap: var(--space-2);
}

.sticky-group {
  gap: var(--space-2);
}

.sticky-group__header {
  padding: 5px 4px 7px;
}

.sticky-task {
  align-items: center;
  gap: 8px;
  min-height: 62px;
  margin-left: 0;
  padding: 9px 10px;
  border: 1px solid var(--color-border-subtle);
  border-radius: var(--radius-md);
  background: var(--color-bg-elevated);
}

.sticky-task:last-child {
  border-bottom: 1px solid var(--color-border-subtle);
}

.sticky-task:hover {
  background: color-mix(in srgb, var(--color-bg-elevated) 90%, var(--color-accent-soft));
  border-color: var(--color-border-default);
}

.sticky-task--done .sticky-task__title {
  color: var(--color-text-muted);
  text-decoration: line-through;
}

.sticky-task__check {
  -webkit-app-region: no-drag;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 32px;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 0;
  border-radius: var(--radius-full);
  background: transparent;
  color: var(--color-text-muted);
  cursor: pointer;
}

.sticky-task__check:hover,
.sticky-task__check:focus-visible {
  background: var(--color-accent-soft);
  color: var(--color-accent);
}

.sticky-task__check.is-done {
  color: var(--color-success);
}

.sticky-task__open,
.sticky-detail__subtask-open {
  -webkit-app-region: no-drag;
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  align-items: stretch;
  gap: 3px;
  min-width: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}

.sticky-task__open {
  min-height: 34px;
}

.sticky-task__open:focus-visible,
.sticky-detail__subtask-open:focus-visible,
.sticky-detail__close:focus-visible {
  outline: none;
  box-shadow: var(--ring-focus);
}

.sticky-task__title-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  width: 100%;
}

.sticky-task__title {
  font-size: var(--text-md);
  line-height: 1.4;
  font-weight: 500;
}

.sticky-task__preview,
.sticky-task__meta {
  display: block;
  min-width: 0;
  overflow: hidden;
  color: var(--color-text-secondary);
  font-size: var(--text-sm);
  line-height: 1.35;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sticky-task__meta {
  margin-top: 1px;
}

.sticky-task__meta > span + span {
  margin-left: 8px;
}

.sticky-subtasks,
.sticky-detail__due {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.sticky-subtasks {
  padding: 2px 6px;
  border-radius: var(--radius-full);
  background: var(--color-bg-active);
  font-size: var(--text-xs);
}

.sticky-task__due {
  flex-shrink: 0;
  color: var(--color-text-secondary);
  font-size: var(--text-xs);
}

.sticky-task__chevron {
  flex: 0 0 auto;
  margin-top: 8px;
  color: var(--color-text-muted);
}

/* 详情占用同一窗口的内容区，阅读时不遮挡清单。 */
.sticky-detail {
  position: static;
  top: auto;
  right: auto;
  z-index: auto;
  flex: 1 1 auto;
  width: auto;
  max-height: none;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 14px 24px;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}

.sticky-detail__close {
  gap: 4px;
  min-width: 0;
  flex-shrink: 1;
  width: auto;
  min-height: 34px;
  padding: 0 8px;
  border: 1px solid var(--color-border-default);
  border-radius: var(--radius-sm);
  color: var(--color-text-secondary);
  font-size: var(--text-sm);
  font-weight: 600;
  cursor: pointer;
}

.sticky-detail__title {
  margin: 0 0 8px;
  overflow-wrap: anywhere;
  font-size: var(--text-xl);
  line-height: 1.4;
  font-weight: 600;
}

.sticky-detail__meta {
  gap: 5px 8px;
  margin-bottom: 14px;
  color: var(--color-text-muted);
  font-size: var(--text-xs);
}

.sticky-detail__actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
  margin-bottom: 18px;
}

.sticky-detail__complete {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-height: 34px;
  padding: 5px 10px;
  border: 1px solid color-mix(in srgb, var(--color-accent) 32%, transparent);
  border-radius: var(--radius-sm);
  background: var(--color-accent-soft);
  color: var(--color-accent);
  cursor: pointer;
}

.sticky-detail__complete:hover {
  background: color-mix(in srgb, var(--color-accent) 22%, transparent);
}

.sticky-detail__complete[aria-pressed="true"] {
  color: var(--color-success);
  background: var(--color-success-soft);
  border-color: color-mix(in srgb, var(--color-success) 30%, transparent);
}

.sticky-detail__status,
.sticky-detail__edit-main {
  min-height: 34px;
  padding: 5px 9px;
  border: 1px solid var(--color-border-default);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-secondary);
  font-size: var(--text-sm);
  cursor: pointer;
}

.sticky-detail__status:hover,
.sticky-detail__status:focus-visible,
.sticky-detail__edit-main:hover,
.sticky-detail__edit-main:focus-visible {
  color: var(--color-accent);
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
}

.sticky-feedback {
  position: absolute;
  right: 12px;
  bottom: 12px;
  left: 12px;
  z-index: var(--z-popover);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 42px;
  padding: 8px 12px;
  border: 1px solid var(--color-border-default);
  border-radius: var(--radius-md);
  background: var(--color-bg-elevated);
  box-shadow: var(--shadow-lg);
  color: var(--color-text-primary);
  font-size: var(--text-sm);
}

.sticky-feedback span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sticky-feedback button {
  flex-shrink: 0;
  padding: 2px 4px;
  border: 0;
  background: transparent;
  color: var(--color-accent);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}

.sticky-detail__section {
  padding: var(--space-3);
  border: 1px solid var(--color-border-subtle);
  border-radius: var(--radius-md);
  background: var(--color-bg-elevated);
}

.sticky-detail__section + .sticky-detail__section {
  margin-top: var(--space-3);
}

.sticky-detail__section h2 {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  margin: 0 0 9px;
  font-size: var(--text-md);
  font-weight: 600;
}

.sticky-detail__section h2 span {
  color: var(--color-text-muted);
  font-size: var(--text-xs);
  font-weight: 500;
}

.sticky-detail__desc {
  padding: 0;
  border: 0;
  color: var(--color-text-secondary);
  font-size: var(--text-base);
  line-height: 1.65;
  overflow-wrap: anywhere;
}

.sticky-detail__desc :deep(p:last-child) {
  margin-bottom: 0;
}

.sticky-detail__desc :deep(img) {
  max-width: 100%;
  height: auto;
}

.sticky-detail__desc :deep(pre) {
  max-width: 100%;
  overflow-x: auto;
}

.sticky-detail__subtasks {
  margin-top: 0;
}

.sticky-detail__subtasks-heading {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.sticky-detail__subtasks-heading h2 {
  display: inline-flex;
  justify-content: flex-start;
  gap: 8px;
}

.sticky-detail__reorder {
  padding: 3px 0;
  border: 0;
  background: transparent;
  color: var(--color-text-muted);
  font-size: var(--text-xs);
  cursor: pointer;
}

.sticky-detail__reorder:hover,
.sticky-detail__reorder:focus-visible {
  color: var(--color-accent);
}

.sticky-detail__subtask-list {
  gap: 0;
}

.sticky-detail__subtask-item {
  gap: 5px;
  min-height: 48px;
  padding: var(--space-2) 0;
  border: 0;
  border-bottom: 1px solid var(--color-border-subtle);
  border-radius: 0;
  background: transparent;
}

.sticky-detail__subtask-open {
  gap: 2px;
}

.sticky-detail__subtask-item.is-done .sticky-detail__subtask-title {
  color: var(--color-text-muted);
  text-decoration: line-through;
}

.sticky-detail__subtask-title {
  font-size: var(--text-base);
  line-height: 1.4;
  white-space: normal;
  overflow-wrap: anywhere;
}

.sticky-detail__subtask-item :deep(.pomodoro-start) {
  flex: 0 0 auto;
  width: 30px;
  height: 30px;
}

@media (max-height: 340px) {
  .sticky-header {
    min-height: 40px;
    padding: 4px 10px;
  }

  .sticky-detail {
    padding: 10px 12px 16px;
  }
}
</style>

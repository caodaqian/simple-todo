<script setup lang="ts">
  import { computed, ref } from 'vue';
import AppIcon from '../../components/AppIcon.vue';
import PomodoroStartButton from '../../components/PomodoroStartButton.vue';
import SmartTaskInput from '../../components/SmartTaskInput.vue';
import TaskCard from '../../components/TaskCard.vue';
import TaskCompletionBlockedModal from '../../components/TaskCompletionBlockedModal.vue';
import TaskEditor from '../../components/TaskEditor.vue';
import TaskQuickActions from '../../components/TaskQuickActions.vue';
import ViewToolbar from '../../components/ViewToolbar.vue';
import { useImeGuard } from '../../composables/useImeGuard';
import { useTaskHierarchy } from '../../composables/useTaskHierarchy';
import { useTaskQuickActions } from '../../composables/useTaskQuickActions';
import { DEFAULT_TASK_SORT_CONFIG } from '../../services/filterUtils';
import { buildCompletedListRows } from '../../services/listViewProjection';
import { searchAndSortTasks } from '../../services/searchService';
import { taskService } from '../../services/taskService';
import { getDescendantIds, getSubtreeIds, getTaskPath } from '../../services/taskHierarchy';
import { taskWorkflowService } from '../../services/taskWorkflowService';
import type { SaveTaskInput, Task, TaskPriority, TaskSearchFilter, TaskSortConfig, TaskStatus } from '../../types/task';

  const props = defineProps<{
    tasks: Task[];
    filter?: TaskSearchFilter;
    sort?: TaskSortConfig;
  }>();

  const emit = defineEmits<{
    (e: 'refresh'): void;
  }>();

  const editorVisible = ref(false);
  const editorRef = ref<InstanceType<typeof TaskEditor> | null>(null);
  defineExpose({ prepareToLeave: () => editorRef.value?.prepareToLeave?.() ?? true });
  const editingTask = ref<Task | null>(null);
  const collapsedTaskIds = ref<Set<string>>((() => {
    try {
      const saved: unknown = JSON.parse(window.sessionStorage.getItem('jianyue.listCollapsedTasks') ?? '[]');
      return new Set(Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : []);
    } catch { return new Set<string>(); }
  })());

  // 批量操作状态：按 id 集合维护，避免排序/筛选联动问题
  const batchMode = ref(false);
  const selectedIds = ref<Set<string>>(new Set());
  const batchPriority = ref<TaskPriority>('medium');
  const batchGroup = ref('');
  const batchGroupImeGuard = useImeGuard();

  const priorityOptions: Array<{ label: string; value: TaskPriority }> = [
    { label: '低', value: 'low' },
    { label: '中', value: 'medium' },
    { label: '高', value: 'high' },
    { label: '紧急', value: 'urgent' },
  ];

  const effectiveSort = computed<TaskSortConfig>(() => props.sort ?? DEFAULT_TASK_SORT_CONFIG);

  const sortedVisibleTasks = computed(() =>
    searchAndSortTasks(
      props.tasks,
      { ...props.filter },
      effectiveSort.value,
    ),
  );

  const isCompletedOnly = computed(() => {
    const status = props.filter?.status;
    return status === 'done' || (Array.isArray(status) && status.length === 1 && status[0] === 'done');
  });

  const visibleTasks = computed(() =>
    taskService.getTasksInParentOrder(sortedVisibleTasks.value, props.tasks),
  );
  const filterHidesTasks = computed(() => visibleTasks.value.length < props.tasks.length);

  const hasDeepHierarchy = computed(() => visibleTasks.value.some((task) => getTaskPath(task.id, props.tasks).length >= 3));
  const displayRows = computed(() => {
    const matched = new Set(visibleTasks.value.map((task) => task.id));
    const required = new Set(matched);
    for (const task of visibleTasks.value) {
      for (const ancestor of getTaskPath(task.id, props.tasks)) required.add(ancestor.id);
    }
    const ordered = taskService.getTasksInParentOrder(props.tasks.filter((task) => required.has(task.id)), props.tasks);
    const autoExpand = filterHidesTasks.value;
    return ordered.filter((task) => autoExpand || !getTaskPath(task.id, props.tasks).slice(0, -1)
      .some((ancestor) => collapsedTaskIds.value.has(ancestor.id)))
      .map((task) => ({
        task,
        context: !matched.has(task.id),
        hasChildren: props.tasks.some((child) => child.parentTaskId === task.id),
      }));
  });

  const toggleCollapsed = (taskId: string): void => {
    const next = new Set(collapsedTaskIds.value);
    if (next.has(taskId)) next.delete(taskId);
    else next.add(taskId);
    collapsedTaskIds.value = next;
    try { window.sessionStorage.setItem('jianyue.listCollapsedTasks', JSON.stringify([...next])); } catch { /* Local UI preference is best effort. */ }
  };

  const completedRows = computed(() =>
    buildCompletedListRows(props.tasks, visibleTasks.value),
  );

  const statusLabels: Record<TaskStatus, string> = {
    todo: '待办',
    doing: '进行中',
    done: '已完成',
  };

  const { getTaskDepth, getParentTitle } = useTaskHierarchy(() => props.tasks);

  const selectedCount = computed(() => selectedIds.value.size);
  const isArchiveView = computed(() => props.filter?.archived === true);

  const groupOptions = computed(() => {
    const set = new Set<string>();
    for (const t of props.tasks) {
      if (t.group) set.add(t.group);
    }
    return [...set].sort();
  });

  const isSelected = (id: string): boolean => selectedIds.value.has(id);

  const toggleSelect = (id: string): void => {
    const next = new Set(selectedIds.value);
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
    selectedIds.value = next;
  };

  const selectAll = (): void => {
    selectedIds.value = new Set(visibleTasks.value.map((t) => t.id));
  };

  const invertSelect = (): void => {
    const next = new Set(selectedIds.value);
    for (const t of visibleTasks.value) {
      if (next.has(t.id)) {
        next.delete(t.id);
      } else {
        next.add(t.id);
      }
    }
    selectedIds.value = next;
  };

  const clearSelection = (): void => { selectedIds.value = new Set(); };

  const enterBatchMode = (): void => {
    batchMode.value = true;
    clearSelection();
  };

  const exitBatchMode = (): void => {
    batchMode.value = false;
    clearSelection();
  };

  const finalizeBatch = (): void => {
    emit('refresh');
    exitBatchMode();
  };

  const selectedArray = (): string[] => [...selectedIds.value];

  const batchSetStatus = (status: TaskStatus): void => {
    if (selectedIds.value.size === 0) return;
    taskWorkflowService.bulkUpdateStatus(selectedArray(), status);
    finalizeBatch();
  };

  const batchSetPriority = (): void => {
    if (selectedIds.value.size === 0) return;
    taskService.bulkUpdate(selectedArray(), { priority: batchPriority.value });
    finalizeBatch();
  };

  const batchSetGroup = (): void => {
    if (selectedIds.value.size === 0) return;
    taskService.bulkUpdate(selectedArray(), { group: batchGroup.value });
    finalizeBatch();
  };

  const onBatchGroupKeydown = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter' || batchGroupImeGuard.shouldIgnoreKeydown(event)) return;
    event.preventDefault();
    batchSetGroup();
  };

  const batchDelete = (): void => {
    if (selectedIds.value.size === 0) return;
    const affected = getSubtreeIds(selectedIds.value, props.tasks);
    if (!window.confirm(`确定删除选中的 ${selectedIds.value.size} 条任务吗？共将删除 ${affected.size} 项（含下级任务）。`)) return;
    taskService.bulkDelete(selectedArray());
    finalizeBatch();
  };

  const batchArchive = (): void => {
    if (selectedIds.value.size === 0) return;
    taskService.bulkArchive(selectedArray());
    finalizeBatch();
  };

  const batchUnarchive = (): void => {
    if (selectedIds.value.size === 0) return;
    taskService.bulkUnarchive(selectedArray());
    finalizeBatch();
  };

  const quickActions = useTaskQuickActions(() => emit('refresh'));
  const { blockedInfo, dismissBlockedModal } = quickActions;

  const handleViewBlockedChildren = (): void => {
    const parent = blockedInfo.value?.parent;
    dismissBlockedModal();
    if (parent) handleOpenEdit(parent);
  };

  const onToggleSelect = (task: Task): void => {
    toggleSelect(task.id);
  };

  const handleDelete = (task: Task): void => {
    const descendants = getDescendantIds(task.id, props.tasks).size;
    if (!window.confirm(`确定删除“${task.title}”吗？${descendants ? `将同时删除 ${descendants} 项下级任务。` : ''}`)) return;
    taskService.delete(task.id);
    emit('refresh');
  };

  const handleQuickCreate = (payload: SaveTaskInput): void => {
    taskService.saveTask(payload);
    emit('refresh');
  };
  const handleOpenEdit = (task: Task): void => { editingTask.value = task; editorVisible.value = true; };
  const handleSaved = (): void => { emit('refresh'); };
</script>

<template>
  <section class="list-view">
    <!-- Toolbar -->
    <ViewToolbar>
      <template #left>
        <SmartTaskInput @create="handleQuickCreate" />
      </template>
      <template #actions>
        <button type="button" class="btn btn-ghost" :class="{ active: batchMode }"
          @click="batchMode ? exitBatchMode() : enterBatchMode()">
          <AppIcon name="checkCircle2" :size="14" />
          <span>{{ batchMode ? '退出批量' : '批量' }}</span>
        </button>
      </template>
    </ViewToolbar>

    <!-- Batch action bar -->
    <div v-if="batchMode" class="batch-bar">
      <span class="batch-bar__count count-badge count-badge--accent">已选 {{ selectedCount }}</span>
      <span class="toolbar-divider" />
      <div class="batch-bar__group">
        <button type="button" class="btn btn-ghost" @click="selectAll">全选</button>
        <button type="button" class="btn btn-ghost" @click="invertSelect">反选</button>
      </div>
      <span class="toolbar-divider" />
      <div class="batch-bar__group">
        <button type="button" class="btn btn-ghost" @click="batchSetStatus('done')">完成</button>
        <button type="button" class="btn btn-ghost" @click="batchSetStatus('doing')">进行中</button>
        <button type="button" class="btn btn-ghost" @click="batchSetStatus('todo')">待办</button>
      </div>
      <span class="toolbar-divider" />
      <div class="batch-bar__group">
        <label class="sr-only" for="batch-priority-select">批量修改优先级</label>
        <select id="batch-priority-select" class="batch-select" v-model="batchPriority" @change="batchSetPriority"
          title="改优先级">
          <option v-for="o in priorityOptions" :key="o.value" :value="o.value">优先级: {{ o.label }}</option>
        </select>
        <label class="sr-only" for="batch-group-input">批量修改分组</label>
        <input id="batch-group-input" class="batch-input" list="batch-group-options" v-model="batchGroup"
          placeholder="改分组"
          @keydown="onBatchGroupKeydown"
          @compositionstart="batchGroupImeGuard.onCompositionStart"
          @compositionend="batchGroupImeGuard.onCompositionEnd" />
        <datalist id="batch-group-options">
          <option v-for="g in groupOptions" :key="g" :value="g" />
        </datalist>
        <button type="button" class="btn btn-ghost" @click="batchSetGroup">应用分组</button>
      </div>
      <span class="toolbar-divider" />
      <div class="batch-bar__group">
        <button v-if="isArchiveView" type="button" class="btn btn-ghost" @click="batchUnarchive">恢复归档</button>
        <button v-else type="button" class="btn btn-ghost" @click="batchArchive">归档</button>
        <button v-if="isArchiveView" type="button" class="btn btn-danger" @click="batchDelete">
          <AppIcon name="trash2" :size="14" /><span>删除</span>
        </button>
        <button type="button" class="btn btn-ghost" @click="exitBatchMode">取消</button>
      </div>
    </div>

    <!-- Empty state -->
    <div v-if="visibleTasks.length === 0" class="list-empty">
      <span class="empty-icon">
        <AppIcon name="inbox" :size="36" />
      </span>
      <p>暂无任务</p>
    </div>

    <!-- Task list -->
    <div v-else class="task-list">
      <template v-if="isCompletedOnly && !hasDeepHierarchy">
        <template v-for="row in completedRows" :key="row.kind === 'parent-context' ? `parent-${row.parent.id}` : row.item.task.id">
          <section v-if="row.kind === 'parent-context'" class="completed-parent-group">
            <header class="completed-parent-group__header">
              <span class="completed-parent-group__icon" aria-hidden="true">
                <AppIcon name="listTree" :size="15" />
              </span>
              <span class="completed-parent-group__status">{{ statusLabels[row.parent.status] }}</span>
              <span class="completed-parent-group__title">{{ row.parent.title }}</span>
              <span class="completed-parent-group__count">已完成 {{ row.children.length }} 项子任务</span>
            </header>
            <div class="completed-parent-group__children">
              <TaskCard v-for="item in row.children" :key="item.task.id" :task="item.task" variant="row"
                :order-tasks="tasks" :order-visible="visibleTasks" order-scope="list" @reordered="handleSaved"
                :selectable="batchMode" :selected="isSelected(item.task.id)" :depth="item.depth"
                :parent-title="item.parentTitle" :show-status-toggle="false" @click="handleOpenEdit" @open-ancestor="handleOpenEdit"
                @toggle-select="onToggleSelect">
                <template #actions="{ task: t }">
                  <PomodoroStartButton v-if="!batchMode" :task="t" />
                  <TaskQuickActions v-if="!batchMode" :task="t" :allow-delete="isArchiveView"
                    @cycle-status="quickActions.cycleStatus" @set-priority="quickActions.setPriority"
                    @toggle-archive="quickActions.toggleArchive" @delete="handleDelete" />
                </template>
              </TaskCard>
            </div>
          </section>
          <TaskCard v-else :task="row.item.task" variant="row" :selectable="batchMode"
            :order-tasks="tasks" :order-visible="visibleTasks" order-scope="list" @reordered="handleSaved"
            :selected="isSelected(row.item.task.id)" :depth="row.item.depth" :parent-title="row.item.parentTitle"
            :show-status-toggle="false" @click="handleOpenEdit" @open-ancestor="handleOpenEdit" @toggle-select="onToggleSelect">
            <template #actions="{ task: t }">
              <PomodoroStartButton v-if="!batchMode" :task="t" />
              <TaskQuickActions v-if="!batchMode" :task="t" :allow-delete="isArchiveView"
                @cycle-status="quickActions.cycleStatus" @set-priority="quickActions.setPriority"
                @toggle-archive="quickActions.toggleArchive" @delete="handleDelete" />
            </template>
          </TaskCard>
        </template>
      </template>
      <template v-else>
        <div v-for="row in displayRows" :key="row.task.id" class="list-hierarchy-row"
          :class="{ 'list-context-row': row.context }">
          <button v-if="row.hasChildren" type="button" class="list-hierarchy-toggle"
            :aria-label="`${!filterHidesTasks && collapsedTaskIds.has(row.task.id) ? '展开' : '折叠'} ${row.task.title} 的子任务`"
            :aria-expanded="filterHidesTasks || !collapsedTaskIds.has(row.task.id)"
            :disabled="filterHidesTasks"
            @click="toggleCollapsed(row.task.id)">
            <AppIcon :name="collapsedTaskIds.has(row.task.id) ? 'chevronRight' : 'chevronDown'" :size="15" />
          </button>
          <TaskCard :task="row.task" variant="row" :selectable="batchMode && !row.context"
            :order-tasks="tasks" :order-visible="visibleTasks" order-scope="list" @reordered="handleSaved"
            :selected="isSelected(row.task.id)" :depth="Math.min(2, getTaskDepth(row.task))" :parent-title="getParentTitle(row.task)"
            :show-status-toggle="false" :clickable="!row.context" @click="handleOpenEdit" @open-ancestor="handleOpenEdit" @toggle-select="onToggleSelect">
            <template #actions="{ task: t }">
              <PomodoroStartButton v-if="!batchMode && !row.context" :task="t" />
              <TaskQuickActions v-if="!batchMode && !row.context" :task="t" :allow-delete="isArchiveView"
                @cycle-status="quickActions.cycleStatus" @set-priority="quickActions.setPriority"
                @toggle-archive="quickActions.toggleArchive" @delete="handleDelete" />
            </template>
          </TaskCard>
        </div>
      </template>
    </div>

    <TaskEditor ref="editorRef" v-model="editorVisible" :task="editingTask" @saved="handleSaved" @open-task="handleOpenEdit" />
    <TaskCompletionBlockedModal v-if="blockedInfo" :info="blockedInfo" @cancel="dismissBlockedModal"
      @view-children="handleViewBlockedChildren" />
  </section>
</template>

<style scoped>
  .list-hierarchy-row { position: relative; }
  .list-hierarchy-toggle {
    position: absolute;
    z-index: 1;
    left: 2px;
    top: 50%;
    transform: translateY(-50%);
    display: grid;
    place-items: center;
    width: 22px;
    height: 22px;
    border: 0;
    background: transparent;
    color: var(--color-text-muted);
    cursor: pointer;
  }
  .list-hierarchy-toggle:focus-visible { outline: 2px solid var(--color-accent); border-radius: var(--radius-sm); }
  .list-context-row { opacity: .65; }
  .list-context-row :deep(.task-card) { cursor: default; }

  .list-view {
    padding: var(--space-4) var(--space-5);
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    min-height: 0;
  }

  /* Active state for the batch toggle (.btn-ghost.active) inside the toolbar */
  .list-view :deep(.btn-ghost).active {
    color: var(--color-accent);
    border-color: var(--color-accent);
    background: var(--color-accent-soft);
  }

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }

  /* Empty state */
  .list-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--space-2);
    padding: 60px 0;
    color: var(--color-text-muted);
  }

  .empty-icon {
    color: var(--color-text-muted);
    opacity: 0.4;
    display: inline-flex;
  }

  .list-empty p {
    margin: 0;
    font-size: var(--text-sm);
  }

  /* Task list */
  .task-list {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }

  .completed-parent-group {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    padding: var(--space-2) 0 0;
    border-top: 1px solid var(--color-border-subtle);
  }

  .completed-parent-group:first-child {
    padding-top: 0;
    border-top: 0;
  }

  .completed-parent-group__header {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    min-height: 28px;
    padding: 0 var(--space-2);
    color: var(--color-text-muted);
    font-size: var(--text-sm);
  }

  .completed-parent-group__icon {
    display: inline-flex;
    color: var(--color-accent);
    opacity: 0.7;
  }

  .completed-parent-group__status {
    padding: 2px var(--space-2);
    border-radius: var(--radius-full);
    background: var(--color-accent-soft);
    color: var(--color-accent);
    font-size: var(--text-xs);
    white-space: nowrap;
  }

  .completed-parent-group__title {
    overflow: hidden;
    color: var(--color-text-secondary);
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .completed-parent-group__count {
    margin-left: auto;
    font-size: var(--text-xs);
    white-space: nowrap;
  }

  .completed-parent-group__children {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }

  /* Batch action bar */
  .batch-bar {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    flex-shrink: 0;
    padding: var(--space-2) var(--space-5);
    border-bottom: 1px solid var(--color-border-subtle);
    background: var(--color-bg-surface);
    flex-wrap: wrap;
  }

  .batch-bar__group {
    display: flex;
    align-items: center;
    gap: var(--space-1);
  }

  .batch-bar .btn {
    padding: var(--space-1) var(--space-2);
    font-size: var(--text-sm);
  }

  .batch-select,
  .batch-input {
    height: 28px;
    font-size: var(--text-sm);
    padding: 0 var(--space-2);
    background: var(--color-bg-input);
    border: 1px solid var(--color-border-subtle);
    border-radius: var(--radius-sm);
    color: var(--color-text-primary);
  }

  .batch-select {
    min-width: 130px;
  }

  .batch-input {
    width: 110px;
  }

  @media (max-width: 720px) {
    .list-view {
      padding: var(--space-2);
      gap: var(--space-2);
    }

    .list-view :deep(.view-toolbar) {
      gap: var(--space-1);
    }

    .sort-select {
      min-width: 92px;
      height: 30px;
      padding: 0 var(--space-2);
    }

    .task-list {
      gap: var(--space-1);
    }

    .batch-bar {
      flex-wrap: wrap;
      padding: var(--space-2);
      gap: var(--space-1);
    }

    .batch-bar__group {
      flex-wrap: wrap;
      gap: 4px;
    }

    .batch-bar .toolbar-divider {
      display: none;
    }

    .batch-select {
      min-width: 112px;
    }

    .batch-input {
      width: 96px;
    }
  }
</style>

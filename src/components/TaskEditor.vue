<script setup lang="ts">
  import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
  import SubtaskOrderControl from './SubtaskOrderControl.vue';
import { useCompletionBlockedModal } from '../composables/useCompletionBlockedModal';
import { useImeGuard } from '../composables/useImeGuard';
import { getNextTaskStatus } from '../composables/useTaskQuickActions';
import { buildMarkdownLink, isSingleHttpUrl } from '../services/linkPasteService';
import { renderMarkdown } from '../services/markdownService';
import { taskService, type AddSubtaskOverrides } from '../services/taskService';
import { assertValidTaskParent, getDescendantIds, getTaskPath, MAX_TASK_LEVEL } from '../services/taskHierarchy';
import { templateService } from '../services/templateService';
import type { CreateTaskInput, RepeatRule, SaveTaskInput, Task, TaskPriority, TaskStatus, TaskTemplate, TaskTemplateDateRule } from '../types/task';
import { getTaskDeadline, getTaskStart, normalizeAllDayDateRange, normalizeDateRange } from '../types/task';
import AppIcon from './AppIcon.vue';
import PomodoroStartButton from './PomodoroStartButton.vue';
import SmartTaskInput from './SmartTaskInput.vue';
import TaskCompletionBlockedModal from './TaskCompletionBlockedModal.vue';
import TaskQuickActions from './TaskQuickActions.vue';

  type RepeatFormType = '' | RepeatRule['type'];

  interface SmartInputAttributes {
    priority: boolean;
    group: boolean;
    tags: boolean;
    schedule: boolean;
  }

  interface TaskEditorForm {
    title: string;
    status: TaskStatus;
    priority: TaskPriority;
    group: string;
    tags: string[];
    // 截止时间表单字段
    hasDue: boolean;
    allDay: boolean;
    startDate: string; // YYYY-MM-DD
    startTime: string; // HH:mm（非全天）
    hasEndDate: boolean;
    endDate: string;
    endTime: string;
    description: string;
    reminderOffset: number | null;
    repeatType: RepeatFormType;
    repeatInterval: number;
    repeatUntilDate: string;
  }

  const props = defineProps<{
    modelValue: boolean;
    task?: Task | null;
    initialDueDate?: string;
		initialTemplateId?: string;
  }>();

  const emit = defineEmits<{
    (event: 'update:modelValue', value: boolean): void;
    (event: 'saved', task: Task): void;
    (event: 'open-task', task: Task): void;
  }>();

  const statusOptions: Array<{ label: string; value: TaskStatus }> = [
    { label: '待办', value: 'todo' },
    { label: '进行中', value: 'doing' },
    { label: '已完成', value: 'done' },
  ];

  const priorityOptions: Array<{ label: string; value: TaskPriority }> = [
    { label: '低', value: 'low' },
    { label: '中', value: 'medium' },
    { label: '高', value: 'high' },
    { label: '紧急', value: 'urgent' },
  ];

  const form = ref<TaskEditorForm>(makeEmptyForm());
  const currentTask = ref<Task | null>(null);
  const parentTask = ref<Task | null>(null);
  const subtasks = ref<Task[]>([]);
  const draftNestedChildren = new Map<string, CreateTaskInput[]>();
  const errorMessage = ref('');
  const statusMessage = ref('');
  const templateSaveVisible = ref(false);
  const templateNameDraft = ref('');
  const templateDateType = ref<TaskTemplateDateRule['type']>('none');
  const templateDateOffset = ref(0);
  const templateMenuVisible = ref(false);
  const templateMenuRef = ref<HTMLElement | null>(null);
  const templateMenuTriggerRef = ref<HTMLButtonElement | null>(null);
  const templates = ref<TaskTemplate[]>([]);
  const selectedTemplateId = ref('');

  // chip 输入相关
  const tagDraft = ref('');
  const tagInputRef = ref<HTMLInputElement | null>(null);
  const showTagSuggest = ref(false);
  const activeTagIndex = ref(-1);
  const groupDraft = ref('');
  const showGroupSuggest = ref(false);
  const activeGroupIndex = ref(-1);
  const tagImeGuard = useImeGuard();
  const groupImeGuard = useImeGuard();

  // 自动保存相关
  let autoSaveTimer: ReturnType<typeof setTimeout> | null = null;
  let isFlushing = false;
  let lastFlushedSnapshot = '';

  function makeEmptyForm(): TaskEditorForm {
    return {
      title: '',
      status: 'todo',
      priority: 'medium',
      group: '',
      tags: [],
      hasDue: false,
      allDay: false,
      startDate: '',
      startTime: '09:00',
      hasEndDate: false,
      endDate: '',
      endTime: '10:00',
      description: '',
      reminderOffset: null,
      repeatType: '',
      repeatInterval: 1,
      repeatUntilDate: '',
    };
  }

  const isEditMode = computed(() => !!currentTask.value);
  const taskPath = computed(() => currentTask.value ? getTaskPath(currentTask.value.id, taskService.getAll()) : []);
  const hasHierarchyIssue = computed(() => !!currentTask.value &&
    (taskPath.value.length > MAX_TASK_LEVEL || !!taskPath.value[0]?.parentTaskId));
  const canAddSubtask = computed(() => !currentTask.value || (!hasHierarchyIssue.value && taskPath.value.length < MAX_TASK_LEVEL));
  const moveCandidates = computed(() => {
    const current = currentTask.value;
    if (!current) return [];
    const tasks = taskService.getAll();
    const descendants = getDescendantIds(current.id, tasks);
    return tasks.filter((candidate) => candidate.id !== current.id && !descendants.has(candidate.id))
      .filter((candidate) => {
        try { assertValidTaskParent(tasks, current.id, candidate.id); return true; }
        catch { return false; }
      }).map((candidate) => ({
        id: candidate.id,
        label: getTaskPath(candidate.id, tasks).map((ancestor) => ancestor.title).join(' › '),
      }));
  });

  const moveTaskToParent = (event: Event): void => {
    const current = currentTask.value;
    if (!current) return;
    const parentTaskId = (event.target as HTMLSelectElement).value || undefined;
    const tasks = taskService.getAll();
    const before = getTaskPath(current.id, tasks).map((task) => task.title).join(' › ');
    const after = parentTaskId
      ? `${getTaskPath(parentTaskId, tasks).map((task) => task.title).join(' › ')} › ${current.title}`
      : current.title;
    const descendants = getDescendantIds(current.id, tasks).size;
    if (!window.confirm(`将“${before}”移动到“${after}”？${descendants ? `将同时移动 ${descendants} 项下级任务。` : ''}`)) {
      (event.target as HTMLSelectElement).value = current.parentTaskId ?? '';
      return;
    }
    if (!prepareToLeave()) return;
    try {
      const updated = taskService.update(current.id, { parentTaskId });
      if (!updated) throw new Error('移动任务失败');
      resetForm(updated);
      emit('saved', updated);
    } catch (error) {
      errorMessage.value = error instanceof Error ? error.message : '移动任务失败';
      (event.target as HTMLSelectElement).value = current.parentTaskId ?? '';
    }
  };
  const quickActionTask = computed<Task>(() => currentTask.value ?? {
    id: 'draft',
    title: form.value.title,
    status: form.value.status,
    priority: form.value.priority,
    tags: [],
    group: '',
    description: '',
    subtasks: [],
    createdAt: 0,
    updatedAt: 0,
  });

  const editorOrderParent = computed<Task>(() => ({ ...quickActionTask.value, childOrder: subtasks.value.map((task) => task.id) }));
  const editorOrderChildren = computed(() => subtasks.value.map((task) => ({ ...task, parentTaskId: editorOrderParent.value.id })));
  const editorOrderTasks = computed(() => [editorOrderParent.value, ...editorOrderChildren.value]);
  const childProgress = (taskId: string): string => {
    const children = taskService.getChildTasks(taskId);
    return `${children.filter((child) => child.status === 'done').length}/${children.length}`;
  };
  const hasDirectChildren = (taskId: string): boolean => taskService.getChildTasks(taskId).length > 0;
  const handleChildReordered = (ids: string[], parent: Task | null): void => {
    if (parent) {
      currentTask.value = parent;
      subtasks.value = taskService.getChildTasks(parent.id);
      emit('saved', parent);
    } else {
      const byId = new Map(subtasks.value.map((task) => [task.id, task]));
      subtasks.value = ids.flatMap((id) => byId.has(id) ? [byId.get(id)!] : []);
    }
  };

  // ─── Markdown 实时预览（单区域切换 + 防抖） ────────────────
  // 编辑模式与预览模式共用同一区域：聚焦编辑、失焦后自动渲染预览。
  // 渲染使用防抖，避免每次按键都执行 marked + DOMPurify。
  const descEditing = ref(false);
  const descPreviewHtml = ref('');
  const descTextareaRef = ref<HTMLTextAreaElement | null>(null);
  let descRenderTimer: ReturnType<typeof setTimeout> | null = null;
  let descBlurTimer: ReturnType<typeof setTimeout> | null = null;
  const DESC_RENDER_DEBOUNCE_MS = 300;
  const DESC_BLUR_DELAY_MS = 220;

  interface PendingLinkPaste {
    url: string;
    start: number;
    end: number;
  }

  const linkMenuVisible = ref(false);
  const linkMenuEditing = ref(false);
  const linkTitleLoading = ref(false);
  const linkLabelDraft = ref('');
  const pendingLinkPaste = ref<PendingLinkPaste | null>(null);
  const linkMenuRef = ref<HTMLElement | null>(null);
  let linkTitleRequestId = 0;

  const closeLinkMenu = (): void => {
    linkMenuVisible.value = false;
    linkMenuEditing.value = false;
    linkTitleLoading.value = false;
    pendingLinkPaste.value = null;
    linkTitleRequestId += 1;
    document.removeEventListener('pointerdown', handleLinkMenuOutsidePointer);
    document.removeEventListener('keydown', handleLinkMenuKeydown);
  };

  const handleLinkMenuOutsidePointer = (event: PointerEvent): void => {
    const target = event.target;
    if (target instanceof Node && linkMenuRef.value?.contains(target)) return;
    closeLinkMenu();
  };

  const handleLinkMenuKeydown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    closeLinkMenu();
    void nextTick(() => descTextareaRef.value?.focus());
  };

  const replacePendingLink = (replacement: string): boolean => {
    const pending = pendingLinkPaste.value;
    const current = form.value.description;
    if (!pending || current.slice(pending.start, pending.end) !== pending.url) {
      closeLinkMenu();
      return false;
    }
    form.value.description = current.slice(0, pending.start) + replacement + current.slice(pending.end);
    closeLinkMenu();
    void nextTick(() => {
      const textarea = descTextareaRef.value;
      if (!textarea) return;
      const cursor = pending.start + replacement.length;
      textarea.focus();
      textarea.setSelectionRange(cursor, cursor);
    });
    return true;
  };

  const insertPendingLinkDirectly = (): void => {
    const url = pendingLinkPaste.value?.url;
    if (url) replacePendingLink(buildMarkdownLink(url, url));
  };

  const beginEditPendingLink = (): void => {
    linkMenuEditing.value = true;
    void nextTick(() => linkMenuRef.value?.querySelector<HTMLInputElement>('input')?.focus());
  };

  const confirmEditedPendingLink = (): void => {
    const pending = pendingLinkPaste.value;
    const label = linkLabelDraft.value.trim() || pending?.url;
    if (pending && label) replacePendingLink(buildMarkdownLink(label, pending.url));
  };

  const openLinkMenu = (url: string, start: number, end: number): void => {
    pendingLinkPaste.value = { url, start, end };
    linkMenuVisible.value = true;
    linkMenuEditing.value = false;
    linkTitleLoading.value = true;
    linkLabelDraft.value = url;
    document.addEventListener('pointerdown', handleLinkMenuOutsidePointer);
    document.addEventListener('keydown', handleLinkMenuKeydown);
    const requestId = ++linkTitleRequestId;
    void window.services.fetchPageTitle(url).then((title) => {
      if (requestId !== linkTitleRequestId || !linkMenuVisible.value) return;
      if (title) {
        if (linkLabelDraft.value === url) linkLabelDraft.value = title;
      } else if (linkLabelDraft.value === url) {
        beginEditPendingLink();
      }
    }).catch(() => {
      if (requestId === linkTitleRequestId && linkMenuVisible.value && linkLabelDraft.value === url) {
        beginEditPendingLink();
      }
    }).finally(() => {
      if (requestId === linkTitleRequestId) linkTitleLoading.value = false;
    });
  };

  const handleDescriptionPaste = (event: ClipboardEvent): void => {
    const text = event.clipboardData?.getData('text/plain') ?? '';
    const url = isSingleHttpUrl(text);
    const textarea = event.currentTarget as HTMLTextAreaElement;
    if (!url || textarea.selectionStart === null || textarea.selectionEnd === null) return;
    event.preventDefault();
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    form.value.description = form.value.description.slice(0, start) + url + form.value.description.slice(end);
    openLinkMenu(url, start, start + url.length);
    void nextTick(() => {
      textarea.focus();
      textarea.setSelectionRange(start + url.length, start + url.length);
    });
  };

  const computeDescHtml = (): string => {
    if (!form.value.description.trim()) return '';
    return renderMarkdown(form.value.description);
  };

  const flushDescRender = (): void => {
    if (descRenderTimer) {
      clearTimeout(descRenderTimer);
      descRenderTimer = null;
    }
    descPreviewHtml.value = computeDescHtml();
  };

  const scheduleDescRender = (): void => {
    if (descRenderTimer) clearTimeout(descRenderTimer);
    descRenderTimer = setTimeout(() => {
      descRenderTimer = null;
      descPreviewHtml.value = computeDescHtml();
    }, DESC_RENDER_DEBOUNCE_MS);
  };

  const enterDescEditing = async (): Promise<void> => {
    if (descBlurTimer) {
      clearTimeout(descBlurTimer);
      descBlurTimer = null;
    }
    if (descEditing.value) return;
    descEditing.value = true;
    await nextTick();
    descTextareaRef.value?.focus();
  };

  const scheduleLeaveDescEditing = (): void => {
    if (descBlurTimer) clearTimeout(descBlurTimer);
    descBlurTimer = setTimeout(() => {
      descBlurTimer = null;
      // 切回预览前立即刷新一次，确保预览为最新内容
      flushDescRender();
      descEditing.value = false;
    }, DESC_BLUR_DELAY_MS);
  };

  const handleDescriptionPreviewClick = (event: MouseEvent): void => {
    const preview = event.currentTarget;
    const target = event.target;
    const anchor = target instanceof Element ? target.closest('a') : null;
    if (!(preview instanceof HTMLElement) || !anchor || !preview.contains(anchor)) {
      void enterDescEditing();
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    const url = isSingleHttpUrl(anchor.getAttribute('href') ?? '');
    if (url) window.utools?.shellOpenExternal?.(url);
  };

  watch(
    () => form.value.description,
    () => {
      if (descEditing.value) {
        scheduleDescRender();
      } else {
        flushDescRender();
      }
    },
  );



  // ─── 截止时间显示与解析 ───────────────────────────────────
  const formatDateInput = (ts: number): string => {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const formatTimeInput = (ts: number): string => {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  const dateInputToTimestamp = (date: string, time?: string): number => {
    const parts = date.split('-').map((p) => Number.parseInt(p, 10));
    if (parts.length !== 3 || parts.some((p) => Number.isNaN(p))) {
      return Number.NaN;
    }
    if (time) {
      const t = time.split(':').map((p) => Number.parseInt(p, 10));
      return new Date(parts[0]!, parts[1]! - 1, parts[2]!, t[0] ?? 0, t[1] ?? 0).getTime();
    }
    return new Date(parts[0]!, parts[1]! - 1, parts[2]!, 0, 0, 0, 0).getTime();
  };

  const handleReminderOffsetChange = (event: Event): void => {
    const value = (event.target as HTMLSelectElement).value;
    form.value.reminderOffset = value === '' ? null : Number(value);
  };

  const openTemplateSave = (): void => {
    if (!currentTask.value || currentTask.value.parentTaskId) return;
    closeTemplateMenu();
    templateNameDraft.value = `${currentTask.value.title}模板`;
    const deadline = getTaskDeadline(currentTask.value);
    if (deadline === undefined) {
      templateDateType.value = 'none';
      templateDateOffset.value = 0;
    } else {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const target = new Date(deadline);
      target.setHours(0, 0, 0, 0);
      templateDateType.value = 'relative';
      templateDateOffset.value = Math.round((target.getTime() - today.getTime()) / 86400000);
    }
    templateSaveVisible.value = true;
  };

  const saveCurrentAsTemplate = (): void => {
    const task = currentTask.value;
    const name = templateNameDraft.value.trim();
    if (!task || task.parentTaskId || !name) return;
    const dateRule: TaskTemplateDateRule = templateDateType.value === 'relative'
      ? { type: 'relative', offsetDays: templateDateOffset.value }
      : templateDateType.value === 'fixed'
        ? { type: 'fixed', date: getTaskDeadline(task) ?? Date.now() }
        : { type: 'none' };
    const allTasks = taskService.getAll();
    const descendantIds = getDescendantIds(task.id, allTasks);
    templateService.createFromTask(name, task, allTasks.filter((child) => descendantIds.has(child.id)), dateRule);
    templateSaveVisible.value = false;
    templates.value = templateService.list();
  };

  const removeTemplateMenuListeners = (): void => {
    document.removeEventListener('pointerdown', handleTemplateMenuOutsidePointer);
    document.removeEventListener('keydown', handleTemplateMenuKeydown);
  };

  const closeTemplateMenu = (): void => {
    templateMenuVisible.value = false;
    removeTemplateMenuListeners();
  };

  const handleTemplateMenuOutsidePointer = (event: PointerEvent): void => {
    const target = event.target;
    if (!(target instanceof Node)) return;
    if (templateMenuRef.value?.contains(target) || templateMenuTriggerRef.value?.contains(target)) return;
    closeTemplateMenu();
  };

  const handleTemplateMenuKeydown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    closeTemplateMenu();
    templateMenuTriggerRef.value?.focus();
  };

  const toggleTemplateMenu = async (): Promise<void> => {
    if (templateMenuVisible.value) {
      closeTemplateMenu();
      return;
    }
    templates.value = templateService.list();
    if (!selectedTemplateId.value || !templates.value.some((template) => template.id === selectedTemplateId.value)) {
      selectedTemplateId.value = templates.value[0]?.id ?? '';
    }
    templateMenuVisible.value = true;
    document.addEventListener('pointerdown', handleTemplateMenuOutsidePointer);
    document.addEventListener('keydown', handleTemplateMenuKeydown);
    await nextTick();
    const focusTarget = templateMenuRef.value?.querySelector<HTMLElement>(
      'select:not(:disabled), button:not(:disabled)',
    ) ?? templateMenuRef.value;
    focusTarget?.focus();
  };

  const applySelectedTemplate = (): void => {
    if (!selectedTemplateId.value) return;
    try {
      const draft = templateService.buildDraft(selectedTemplateId.value);
      form.value.title = draft.task.title;
      form.value.priority = draft.task.priority;
      form.value.group = draft.task.group;
      form.value.tags = [...draft.task.tags];
      form.value.description = draft.task.description;
      form.value.reminderOffset = draft.task.reminderOffset ?? null;
      const task = currentTask.value;
      if (task) {
        for (const child of draft.children) {
          const savedChild = taskService.saveTask({
            ...child,
            status: 'todo',
            subtasks: [],
            parentTaskId: task.id,
          });
          for (const grandchild of child.children ?? []) {
            taskService.saveTask({ ...grandchild, parentTaskId: savedChild.id });
          }
        }
        subtasks.value = taskService.getChildTasks(task.id);
      } else {
        draftNestedChildren.clear();
        subtasks.value = draft.children.map((child) => {
          const local = makeLocalSubtask(child.title, {
            priority: child.priority, tags: [...child.tags], group: child.group,
          }, child.description);
          draftNestedChildren.set(local.id, child.children ?? []);
          return local;
        });
      }
      closeTemplateMenu();
      void nextTick(() => {
        document.querySelector<HTMLInputElement>('#task-editor-title-input')?.focus();
      });
    } catch {
      errorMessage.value = '模板不存在或已被删除';
    }
  };

  // 截止时间摘要展示在 hero
  const dueSummary = computed<string>(() => {
    if (!form.value.hasDue || !form.value.endDate) return '';
    const endTs = dateInputToTimestamp(form.value.endDate, form.value.allDay ? undefined : form.value.endTime);
    if (Number.isNaN(endTs)) return '';
    const endDateStr = new Date(endTs).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
    if (form.value.allDay) {
      if (form.value.hasEndDate && form.value.startDate) {
        const startTs = dateInputToTimestamp(form.value.startDate);
        if (!Number.isNaN(startTs)) {
          const startStr = new Date(startTs).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
          return `${startStr} ~ ${endDateStr} 全天`;
        }
      }
      return `${endDateStr} 全天`;
    }
    if (form.value.hasEndDate && form.value.startDate) {
      const startTs = dateInputToTimestamp(form.value.startDate, form.value.startTime);
      if (!Number.isNaN(startTs)) {
        const startStr = new Date(startTs).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
        return `${startStr} ${form.value.startTime} ~ ${endDateStr} ${form.value.endTime}`;
      }
    }
    return `${endDateStr} ${form.value.endTime}`;
  });

  const formatTaskDue = (task: Task): string => {
    const start = getTaskStart(task);
    if (start === undefined) return '无截止时间';
    const dateText = new Date(start).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
    if (task.allDay) return `${dateText} 全天`;
    return `${dateText} ${formatTimeInput(start)}`;
  };

  const makeLocalSubtask = (title: string, overrides?: AddSubtaskOverrides, description = ''): Task => {
    const now = Date.now();
    const draft: Task = {
      id: `draft-${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      title,
      status: 'todo',
      priority: overrides?.priority ?? form.value.priority,
      tags: overrides?.tags ?? [...form.value.tags],
      group: overrides?.group ?? form.value.group.trim(),
      description,
      subtasks: [],
      createdAt: now,
      updatedAt: now,
    };
    if (overrides?.dueStart !== undefined) draft.dueStart = overrides.dueStart;
    if (overrides?.dueEnd !== undefined) draft.dueEnd = overrides.dueEnd;
    if (overrides?.allDay !== undefined) draft.allDay = overrides.allDay;
    return draft;
  };

  // ─── 自动补全候选 ──────────────────────────────────────
  // ─── 合并的日期+时间输入值（单一 input） ──────────────────
  // 全天 → "YYYY-MM-DD"；非全天 → "YYYY-MM-DDTHH:mm"
  const startInputValue = computed<string>({
    get: () => {
      const f = form.value;
      if (!f.startDate) return '';
      return f.allDay ? f.startDate : `${f.startDate}T${f.startTime || '09:00'}`;
    },
    set: (v: string) => {
      const f = form.value;
      if (!v) { f.startDate = ''; return; }
      if (f.allDay) {
        f.startDate = v;
      } else {
        const [d, t] = v.split('T');
        f.startDate = d ?? '';
        f.startTime = t ?? '09:00';
      }
    },
  });
  const endInputValue = computed<string>({
    get: () => {
      const f = form.value;
      if (!f.endDate) return '';
      return f.allDay ? f.endDate : `${f.endDate}T${f.endTime || '10:00'}`;
    },
    set: (v: string) => {
      const f = form.value;
      if (!v) { f.endDate = ''; return; }
      if (f.allDay) {
        f.endDate = v;
      } else {
        const [d, t] = v.split('T');
        f.endDate = d ?? '';
        f.endTime = t ?? '10:00';
      }
    },
  });

  const normalizeDueRange = (): void => {
    const f = form.value;
    if (!f.hasDue || !f.hasEndDate || !f.startDate || !f.endDate) return;

    const start = dateInputToTimestamp(f.startDate, f.allDay ? undefined : f.startTime);
    const end = dateInputToTimestamp(f.endDate, f.allDay ? undefined : f.endTime);
    if (Number.isNaN(start) || Number.isNaN(end)) return;

    const normalized = normalizeDateRange(start, end);
    const normalizedStart = normalized.dueStart ?? normalized.dueEnd;
    const normalizedEnd = normalized.dueEnd;
    if (normalizedStart === undefined || normalizedEnd === undefined) return;

    f.startDate = formatDateInput(normalizedStart);
    f.endDate = formatDateInput(normalizedEnd);
    if (!f.allDay) {
      f.startTime = formatTimeInput(normalizedStart);
      f.endTime = formatTimeInput(normalizedEnd);
    }
  };

  const updateDueInput = (boundary: 'start' | 'end', value: string): void => {
    if (boundary === 'end' && !value) {
      clearDue();
      return;
    }
    if (boundary === 'start') startInputValue.value = value;
    else endInputValue.value = value;
    normalizeDueRange();
  };

  const openNativeDatePicker = (event: MouseEvent): void => {
    const input = event.currentTarget as HTMLInputElement & { showPicker?: () => void };
    try {
      input.showPicker?.();
    } catch {
      // 保留浏览器原生点击行为。
    }
  };

  // 切换全天时同步默认时间值
  watch(
    () => form.value.allDay,
    (now, prev) => {
      if (now === prev) return;
      if (!now) {
        // 全天 → 非全天：补默认起点时间
        if (!form.value.startTime) form.value.startTime = '09:00';
        if (form.value.hasEndDate && !form.value.endTime) form.value.endTime = '10:00';
      }
    },
  );

  // 切换区间模式时，自动填充 startDate/startTime 或清空之
  watch(
    () => form.value.hasEndDate,
    (now, prev) => {
      if (now === prev) return;
      if (now) {
        if (!form.value.startDate) {
          const endTs = form.value.endDate
            ? dateInputToTimestamp(form.value.endDate, form.value.allDay ? undefined : form.value.endTime)
            : Number.NaN;
          if (!Number.isNaN(endTs)) {
            const d = new Date(endTs);
            const yyyy = d.getFullYear();
            const mm = String(d.getMonth() + 1).padStart(2, '0');
            const dd = String(d.getDate()).padStart(2, '0');
            form.value.startDate = `${yyyy}-${mm}-${dd}`;
            form.value.startTime = form.value.startTime || '09:00';
          }
        }
      } else {
        form.value.startDate = '';
        form.value.startTime = '09:00';
      }
    },
  );

  const availableTags = computed<string[]>(() => {
    const used = taskService.getAvailableTags();
    return used.filter((t) => !form.value.tags.includes(t));
  });
  const filteredTagSuggest = computed<string[]>(() => {
    const kw = tagDraft.value.trim().toLowerCase();
    if (!kw) return availableTags.value.slice(0, 8);
    return availableTags.value.filter((t) => t.toLowerCase().includes(kw)).slice(0, 8);
  });
  const availableGroups = computed<string[]>(() => {
    const used = taskService.getAvailableGroups();
    return used.filter((g) => g !== form.value.group);
  });
  const filteredGroupSuggest = computed<string[]>(() => {
    const kw = groupDraft.value.trim().toLowerCase();
    if (!kw) return availableGroups.value.slice(0, 8);
    return availableGroups.value.filter((g) => g.toLowerCase().includes(kw)).slice(0, 8);
  });

  // ─── Tag chip 处理 ──────────────────────────────────────
  const commitTag = (): void => {
    const raw = tagDraft.value.trim();
    if (!raw) return;
    // 支持逗号分隔批量
    const pieces = raw.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
    for (const p of pieces) {
      if (!form.value.tags.includes(p)) {
        form.value.tags = [...form.value.tags, p];
      }
    }
    tagDraft.value = '';
    showTagSuggest.value = false;
    activeTagIndex.value = -1;
  };
  const removeTag = (tag: string): void => {
    form.value.tags = form.value.tags.filter((t) => t !== tag);
  };
  const onTagKeydown = (e: KeyboardEvent): void => {
    if (tagImeGuard.shouldIgnoreKeydown(e)) return;
    if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
      e.preventDefault();
      if (activeTagIndex.value >= 0 && filteredTagSuggest.value[activeTagIndex.value]) {
        const pick = filteredTagSuggest.value[activeTagIndex.value]!;
        if (!form.value.tags.includes(pick)) {
          form.value.tags = [...form.value.tags, pick];
        }
        tagDraft.value = '';
        showTagSuggest.value = false;
        activeTagIndex.value = -1;
        return;
      }
      commitTag();
    } else if (e.key === 'Backspace' && tagDraft.value === '' && form.value.tags.length > 0) {
      form.value.tags = form.value.tags.slice(0, -1);
    } else if (e.key === 'ArrowDown' && filteredTagSuggest.value.length > 0) {
      e.preventDefault();
      showTagSuggest.value = true;
      activeTagIndex.value = Math.min(activeTagIndex.value + 1, filteredTagSuggest.value.length - 1);
    } else if (e.key === 'ArrowUp' && filteredTagSuggest.value.length > 0) {
      e.preventDefault();
      activeTagIndex.value = Math.max(activeTagIndex.value - 1, -1);
    } else if (e.key === 'Escape') {
      showTagSuggest.value = false;
      activeTagIndex.value = -1;
    }
  };
  const onTagFocus = (): void => {
    if (filteredTagSuggest.value.length > 0) showTagSuggest.value = true;
  };
  const onTagBlur = (): void => {
    // 失焦延迟以便让 suggestion mousedown 先触发
    window.setTimeout(() => {
      commitTag();
      showTagSuggest.value = false;
      activeTagIndex.value = -1;
    }, 120);
  };
  const pickTagSuggest = (tag: string): void => {
    if (!form.value.tags.includes(tag)) {
      form.value.tags = [...form.value.tags, tag];
    }
    tagDraft.value = '';
    showTagSuggest.value = false;
    activeTagIndex.value = -1;
    tagInputRef.value?.focus();
  };

  // ─── Group chip 处理 ───────────────────────────────────
  const onGroupKeydown = (e: KeyboardEvent): void => {
    if (groupImeGuard.shouldIgnoreKeydown(e)) return;
    if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
      e.preventDefault();
      if (activeGroupIndex.value >= 0 && filteredGroupSuggest.value[activeGroupIndex.value]) {
        form.value.group = filteredGroupSuggest.value[activeGroupIndex.value]!;
        groupDraft.value = '';
        showGroupSuggest.value = false;
        activeGroupIndex.value = -1;
        return;
      }
      if (groupDraft.value.trim()) {
        form.value.group = groupDraft.value.trim();
        groupDraft.value = '';
      }
    } else if (e.key === 'ArrowDown' && filteredGroupSuggest.value.length > 0) {
      e.preventDefault();
      showGroupSuggest.value = true;
      activeGroupIndex.value = Math.min(activeGroupIndex.value + 1, filteredGroupSuggest.value.length - 1);
    } else if (e.key === 'ArrowUp' && filteredGroupSuggest.value.length > 0) {
      e.preventDefault();
      activeGroupIndex.value = Math.max(activeGroupIndex.value - 1, -1);
    } else if (e.key === 'Escape') {
      showGroupSuggest.value = false;
      activeGroupIndex.value = -1;
    }
  };
  const onGroupFocus = (): void => {
    if (filteredGroupSuggest.value.length > 0) showGroupSuggest.value = true;
  };
  const onGroupBlur = (): void => {
    window.setTimeout(() => {
      if (groupDraft.value.trim()) {
        form.value.group = groupDraft.value.trim();
        groupDraft.value = '';
      }
      showGroupSuggest.value = false;
      activeGroupIndex.value = -1;
    }, 120);
  };
  const removeGroup = (): void => {
    form.value.group = '';
  };
  const pickGroupSuggest = (g: string): void => {
    form.value.group = g;
    groupDraft.value = '';
    showGroupSuggest.value = false;
    activeGroupIndex.value = -1;
  };

  // ─── 表单初始化 ──────────────────────────────────────
  const resetForm = (nextTask: Task | null | undefined = props.task): void => {
    const task = nextTask ?? null;
    currentTask.value = task;
    statusMessage.value = '';
    draftNestedChildren.clear();
    templateSaveVisible.value = false;
    templateNameDraft.value = '';
    closeTemplateMenu();

    if (task) {
      parentTask.value = taskService.getParentTask(task);
      const start = getTaskStart(task);
      const deadline = getTaskDeadline(task);
      const hasDue = deadline !== undefined;
      const allDay = task.allDay === true;
      const hasEnd = start !== undefined && deadline !== undefined && start !== deadline;
      const repeat = task.repeat;
      form.value = {
        title: task.title,
        status: task.status,
        priority: task.priority,
        group: task.group,
        tags: [...task.tags],
        hasDue,
        allDay,
        startDate: start !== undefined ? formatDateInput(start) : '',
        startTime: start !== undefined && !allDay ? formatTimeInput(start) : '09:00',
        hasEndDate: hasEnd,
        endDate: deadline !== undefined ? formatDateInput(deadline) : '',
        endTime: deadline !== undefined && !allDay ? formatTimeInput(deadline) : '10:00',
        description: task.description,
        reminderOffset: task.reminderOffset !== undefined ? task.reminderOffset : null,
        repeatType: repeat ? repeat.type : '',
        repeatInterval: repeat ? repeat.interval : 1,
        repeatUntilDate: repeat?.repeatUntil ? formatDateInput(repeat.repeatUntil) : '',
      };
      normalizeDueRange();
      subtasks.value = taskService.getChildTasks(task.id);
    } else {
      parentTask.value = null;
      form.value = makeEmptyForm();
      if (props.initialDueDate) {
        form.value.hasDue = true;
        form.value.allDay = true;
        form.value.endDate = props.initialDueDate;
      }
      subtasks.value = [];
    if (props.initialTemplateId) {
      try {
        const draft = templateService.buildDraft(props.initialTemplateId);
        form.value.title = draft.task.title;
        form.value.priority = draft.task.priority;
        form.value.group = draft.task.group;
        form.value.tags = [...draft.task.tags];
        form.value.description = draft.task.description;
        form.value.reminderOffset = draft.task.reminderOffset ?? null;
        subtasks.value = draft.children.map((child) => {
          const local = makeLocalSubtask(child.title, {
            priority: child.priority, tags: [...child.tags], group: child.group,
          }, child.description);
          draftNestedChildren.set(local.id, child.children ?? []);
          return local;
        });
      } catch {
        errorMessage.value = '模板不存在或已被删除';
      }
    }
    }

    tagDraft.value = '';
    groupDraft.value = '';
    showTagSuggest.value = false;
    showGroupSuggest.value = false;
    errorMessage.value = '';
    lastFlushedSnapshot = formSnapshot();
    flushDescRender();
    descEditing.value = false;
  };

  watch(
    () => [props.modelValue, props.task, props.initialDueDate, props.initialTemplateId] as const,
    ([visible, task], previous) => {
      if (visible) {
        if (previous?.[0] && task && task.id === currentTask.value?.id) {
          if (JSON.stringify(task) !== JSON.stringify(currentTask.value)) {
            const baseline = JSON.parse(lastFlushedSnapshot) as TaskEditorForm;
            const draft = { ...form.value };
            const changes: Partial<TaskEditorForm> = {};
            for (const key of Object.keys(draft) as Array<keyof TaskEditorForm>) {
              if (JSON.stringify(draft[key]) !== JSON.stringify(baseline[key])) Object.assign(changes, { [key]: draft[key] });
            }
            const wasEditingDescription = descEditing.value;
            const pendingTag = tagDraft.value;
            const pendingGroup = groupDraft.value;
            resetForm(task);
            Object.assign(form.value, changes);
            descEditing.value = wasEditingDescription;
            tagDraft.value = pendingTag;
            groupDraft.value = pendingGroup;
          }
          currentTask.value = task;
          subtasks.value = taskService.getChildTasks(task.id);
          return;
        }
        resetForm();
      }
    },
    { immediate: true },
  );

  // ─── 表单快照（用于自动保存脏检测） ────────────────────
  function formSnapshot(): string {
    const f = form.value;
    return JSON.stringify({
      title: f.title,
      status: f.status,
      priority: f.priority,
      group: f.group,
      tags: f.tags,
      hasDue: f.hasDue,
      allDay: f.allDay,
      startDate: f.startDate,
      startTime: f.startTime,
      hasEndDate: f.hasEndDate,
      endDate: f.endDate,
      endTime: f.endTime,
      description: f.description,
      reminderOffset: f.reminderOffset,
      repeatType: f.repeatType,
      repeatInterval: f.repeatInterval,
      repeatUntilDate: f.repeatUntilDate,
    });
  }

  const closeEditor = (): void => {
    if (!prepareToLeave()) return;
    closeTemplateMenu();
    emit('update:modelValue', false);
  };

  const handleEditorKeydown = (event: KeyboardEvent): void => {
    if (
      !props.modelValue
      || event.defaultPrevented
      || (!event.ctrlKey && !event.metaKey)
      || !event.shiftKey
      || event.altKey
      || event.key.toLowerCase() !== 'w'
    ) return;
    event.preventDefault();
    closeEditor();
  };

  const handleAddSubtask = (rawTitle: string, overrides?: AddSubtaskOverrides): void => {
    const title = rawTitle.trim();
    if (!title) return;
    errorMessage.value = '';
    if (!canAddSubtask.value) return;
    const task = currentTask.value;
    if (!task) {
      subtasks.value = [...subtasks.value, makeLocalSubtask(title, overrides)];
      return;
    }
    const wasCompleted = getTaskPath(task.id, taskService.getAll()).some((ancestor) => ancestor.status === 'done');
    const created = taskService.addSubtask(task.id, title, overrides);
    if (!created) {
      errorMessage.value = '新增子任务失败，请重试';
      return;
    }
    subtasks.value = taskService.getChildTasks(task.id);
    const latest = taskService.getById(task.id);
    if (latest) {
      currentTask.value = latest;
      form.value.status = latest.status;
    }
    statusMessage.value = wasCompleted ? '已恢复上级任务为进行中' : '';
    lastFlushedSnapshot = formSnapshot(); // 子任务已落库，避免误触发
    emit('saved', task);
  };

  const handleCreateSubtaskFromInput = (
    input: CreateTaskInput,
    attributes: SmartInputAttributes,
  ): void => {
    const overrides: AddSubtaskOverrides = {};
    if (attributes.priority) overrides.priority = input.priority;
    if (attributes.group) overrides.group = input.group;
    if (attributes.tags) overrides.tags = input.tags;
    if (attributes.schedule) {
      overrides.dueStart = input.dueStart;
      overrides.dueEnd = input.dueEnd;
      overrides.allDay = input.allDay;
    }
    handleAddSubtask(input.title, overrides);
  };

  const { blockedInfo, guardedChangeStatus, dismissBlockedModal } = useCompletionBlockedModal();

  const handleMainStatusCycle = (): void => {
    if (!prepareToLeave()) return;
    const task = currentTask.value;
    if (!task) {
      form.value.status = getNextTaskStatus(form.value.status);
      return;
    }
    const updated = guardedChangeStatus(task.id, getNextTaskStatus(task.status));
    if (!updated) return;
    currentTask.value = updated;
    form.value.status = updated.status;
    lastFlushedSnapshot = formSnapshot();
    emit('saved', updated);
  };

  const handleMainPriorityChange = (priority: TaskPriority): void => {
    if (!prepareToLeave()) return;
    const task = currentTask.value;
    if (!task) {
      form.value.priority = priority;
      return;
    }
    const updated = taskService.update(task.id, { priority });
    if (!updated) {
      errorMessage.value = '更新任务优先级失败，请重试';
      return;
    }
    currentTask.value = updated;
    form.value.priority = updated.priority;
    lastFlushedSnapshot = formSnapshot();
    emit('saved', updated);
  };

  const handleMainArchive = (): void => {
    if (!prepareToLeave()) return;
    const task = currentTask.value;
    if (!task) return;
    const updated = task.archivedAt === undefined
      ? taskService.archive(task.id)
      : taskService.unarchive(task.id);
    if (!updated) {
      errorMessage.value = '更新任务归档状态失败，请重试';
      return;
    }
    currentTask.value = updated;
    emit('saved', updated);
    if (updated.archivedAt !== undefined) closeEditor();
  };

  const handleMainDelete = (): void => {
    const task = currentTask.value;
    if (!task) return;
    const descendants = getDescendantIds(task.id, taskService.getAll()).size;
    if (!window.confirm(`确定删除“${task.title}”吗？${descendants ? `将同时删除 ${descendants} 项下级任务。` : ''}`)) return;
    if (!taskService.delete(task.id)) {
      errorMessage.value = '删除任务失败，请重试';
      return;
    }
    currentTask.value = null;
    emit('saved', task);
    closeEditor();
  };

  const handleSubtaskStatusChange = (subtask: Task, status: TaskStatus): void => {
    errorMessage.value = '';
    const task = currentTask.value;
    if (!task) {
      subtasks.value = subtasks.value.map((item) =>
        item.id === subtask.id ? { ...item, status, updatedAt: Date.now() } : item,
      );
      return;
    }
    const updated = guardedChangeStatus(subtask.id, status);
    if (!updated) {
      if (!blockedInfo.value) {
        errorMessage.value = '更新子任务状态失败，请重试';
      }
      return;
    }
    subtasks.value = subtasks.value.map((item) =>
      item.id === subtask.id ? updated : item,
    );
    emit('saved', task);
  };

  const handleSubtaskCycle = (subtask: Task): void => {
    handleSubtaskStatusChange(subtask, getNextTaskStatus(subtask.status));
  };

  const handleSubtaskPriorityChange = (subtask: Task, priority: TaskPriority): void => {
    errorMessage.value = '';
    const task = currentTask.value;
    if (!task) {
      subtasks.value = subtasks.value.map((item) =>
        item.id === subtask.id ? { ...item, priority, updatedAt: Date.now() } : item,
      );
      return;
    }
    const updated = taskService.update(subtask.id, { priority });
    if (!updated) {
      errorMessage.value = '更新子任务优先级失败，请重试';
      return;
    }
    subtasks.value = subtasks.value.map((item) => item.id === subtask.id ? updated : item);
    emit('saved', task);
  };

  const handleViewBlockedChildren = (): void => {
    const parent = blockedInfo.value?.parent;
    dismissBlockedModal();
    if (parent) openTaskInEditor(parent);
  };

  const handleDeleteSubtask = (subtaskId: string): void => {
    errorMessage.value = '';
    const task = currentTask.value;
    if (!task) {
      subtasks.value = subtasks.value.filter((item) => item.id !== subtaskId);
      return;
    }
    const descendants = getDescendantIds(subtaskId, taskService.getAll()).size;
    if (!window.confirm(`确定删除该子任务吗？${descendants ? `将同时删除 ${descendants} 项下级任务。` : ''}`)) return;
    const ok = taskService.deleteSubtask(task.id, subtaskId);
    if (!ok) {
      errorMessage.value = '删除子任务失败，请重试';
      return;
    }
    subtasks.value = subtasks.value.filter((item) => item.id !== subtaskId);
    lastFlushedSnapshot = formSnapshot();
    emit('saved', task);
  };

  const openTaskInEditor = (task: Task): void => {
    if (!prepareToLeave()) return;
    const latest = taskService.getById(task.id) ?? task;
    resetForm(latest);
    emit('open-task', latest);
  };

  const openParentTask = (): void => {
    if (!parentTask.value) return;
    openTaskInEditor(parentTask.value);
  };

  const openParentForSibling = async (): Promise<void> => {
    openParentTask();
    await nextTick();
    document.querySelector<HTMLInputElement>('.task-editor .subtask-create-panel input')?.focus();
  };

  const hasUnchangedAllDaySchedule = (task: Task, formValue: TaskEditorForm): boolean => {
    if ((task.allDay === true) !== formValue.allDay || !formValue.hasDue) return false;
    const deadline = getTaskDeadline(task);
    const start = getTaskStart(task);
    if (deadline === undefined || formValue.endDate !== formatDateInput(deadline)) return false;
    if (!formValue.allDay && formValue.endTime !== formatTimeInput(deadline)) return false;
    const hasRange = start !== undefined && start !== deadline;
    return formValue.hasEndDate === hasRange
      && (!hasRange || (formValue.startDate === formatDateInput(start)
        && (formValue.allDay || formValue.startTime === formatTimeInput(start))));
  };

  // ─── 构建保存 payload ──────────────────────────────
  function buildSavePayload(): SaveTaskInput {
    const f = form.value;
    const title = f.title.trim();
    const task = currentTask.value;

    // 仅当 hasDue 设为 true 才写入截止时间；false 时不写入字段
    let dueStart: number | undefined;
    let dueEnd: number | undefined;
    let allDayFlag: boolean | undefined;
    if (f.hasDue && f.endDate) {
      allDayFlag = f.allDay;
      if (task && hasUnchangedAllDaySchedule(task, f)) {
        dueStart = task.dueStart;
        dueEnd = getTaskDeadline(task);
      } else {
        const endTs = dateInputToTimestamp(f.endDate, f.allDay ? undefined : f.endTime);
        dueEnd = Number.isNaN(endTs) ? undefined : endTs;
        if (f.hasEndDate && f.startDate) {
          const startTs = dateInputToTimestamp(f.startDate, f.allDay ? undefined : f.startTime);
          if (!Number.isNaN(startTs)) {
            dueStart = startTs;
          }
        }
        const normalized = f.allDay
          ? normalizeAllDayDateRange(dueStart, dueEnd)
          : normalizeDateRange(dueStart, dueEnd);
        dueStart = normalized.dueStart;
        dueEnd = normalized.dueEnd;
      }
    }

    let repeatRule: RepeatRule | undefined;
    if (f.repeatType) {
      repeatRule = {
        type: f.repeatType,
        interval: f.repeatInterval > 0 ? f.repeatInterval : 1,
      };
      if (f.repeatUntilDate) {
        const repeatUntil = dateInputToTimestamp(f.repeatUntilDate);
        if (!Number.isNaN(repeatUntil)) repeatRule.repeatUntil = repeatUntil;
      }
    }

    const payload: SaveTaskInput = {
      title,
      status: f.status,
      priority: f.priority,
      group: f.group.trim(),
      tags: [...f.tags],
      description: f.description,
      ...(dueStart !== undefined ? { dueStart } : {}),
      ...(dueEnd !== undefined ? { dueEnd } : {}),
      ...(allDayFlag !== undefined ? { allDay: allDayFlag } : {}),
    };
    if (f.reminderOffset !== null && f.reminderOffset >= 0) {
      payload.reminderOffset = f.reminderOffset;
    } else if (task?.reminderOffset !== undefined) {
      Object.assign(payload, { reminderOffset: undefined });
    }
    if (repeatRule) {
      payload.repeat = repeatRule;
    } else if (task?.repeat !== undefined) {
      Object.assign(payload, { repeat: undefined });
    }
    if (task) {
      payload.id = task.id;
      payload.createdAt = task.createdAt;
      payload.updatedAt = task.updatedAt;
      payload.dueDate = undefined;
      payload.dueStart = dueStart;
      payload.dueEnd = dueEnd;
      payload.allDay = allDayFlag;
      if (!f.hasDue) {
        payload.reminderOffset = undefined;
        payload.remindedAt = undefined;
        payload.snoozedUntil = undefined;
      }
    }
    return payload;
  }

  // ─── 自动保存：编辑模式 800ms 防抖 ────────────────────
  const flushSave = (): boolean => {
    if (isFlushing) return false;
    if (!currentTask.value || formSnapshot() === lastFlushedSnapshot) return true;
    const title = form.value.title.trim();
    if (!title) {
      errorMessage.value = '任务标题不能为空';
      return false;
    }
    isFlushing = true;
    try {
      const payload = buildSavePayload();
      const saved = taskService.saveTask(payload);
      currentTask.value = saved;
      lastFlushedSnapshot = formSnapshot();
      errorMessage.value = '';
      emit('saved', saved);
      return true;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : '保存失败';
      errorMessage.value = `自动保存失败: ${errMsg}`;
      return false;
    } finally {
      isFlushing = false;
    }
  };

  const prepareToLeave = (): boolean => {
    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    autoSaveTimer = null;
    if (currentTask.value) {
      if (groupDraft.value.trim()) form.value.group = groupDraft.value.trim();
      const pendingTags = tagDraft.value.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean);
      form.value.tags = [...new Set([...form.value.tags, ...pendingTags])];
      tagDraft.value = '';
      groupDraft.value = '';
    }
    return flushSave();
  };

  defineExpose({ prepareToLeave: () => !props.modelValue || prepareToLeave() });

  const scheduleAutoSave = (): void => {
    if (!isEditMode.value) return;
    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(() => {
      autoSaveTimer = null;
      const cur = formSnapshot();
      if (cur === lastFlushedSnapshot) return;
      flushSave();
    }, 800);
  };

  watch(
    () => formSnapshot(),
    () => scheduleAutoSave(),
  );

  onBeforeUnmount(() => {
    if (props.modelValue) prepareToLeave();
    window.removeEventListener('keydown', handleEditorKeydown);
    removeTemplateMenuListeners();
    closeLinkMenu();
    if (descRenderTimer) clearTimeout(descRenderTimer);
    if (descBlurTimer) clearTimeout(descBlurTimer);
    if (autoSaveTimer) {
      clearTimeout(autoSaveTimer);
      autoSaveTimer = null;
    }
  });

  onMounted(() => {
    window.addEventListener('keydown', handleEditorKeydown);
  });

  // ─── 新建模式：手动创建 ──────────────────────────────
  const handleCreate = (): void => {
    const title = form.value.title.trim();
    if (!title) {
      errorMessage.value = '任务标题不能为空';
      return;
    }
    errorMessage.value = '';
    try {
      const payload = buildSavePayload();
      // 新建不传 id
      const { id: _omit, ...rest } = payload;
      void _omit;
      const saved = taskService.saveTask(rest);
      for (const child of subtasks.value) {
        const savedChild = taskService.saveTask({
          title: child.title,
          status: child.status,
          priority: child.priority,
          tags: [...child.tags],
          group: child.group,
          description: child.description,
          parentTaskId: saved.id,
          ...(child.dueDate === undefined ? {} : { dueDate: child.dueDate }),
          ...(child.dueStart === undefined ? {} : { dueStart: child.dueStart }),
          ...(child.dueEnd === undefined ? {} : { dueEnd: child.dueEnd }),
          ...(child.allDay === undefined ? {} : { allDay: child.allDay }),
        });
        for (const grandchild of draftNestedChildren.get(child.id) ?? []) {
          taskService.saveTask({ ...grandchild, parentTaskId: savedChild.id });
        }
      }
      emit('saved', saved);
      closeEditor();
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : '创建失败';
      errorMessage.value = `创建任务失败: ${errMsg}`;
      console.error('Create failed:', err);
    }
  };

  // ─── 截止时间清空 ──────────────────────────────────
  const clearDue = (): void => {
    form.value.hasDue = false;
    form.value.startDate = '';
    form.value.startTime = '09:00';
    form.value.hasEndDate = false;
    form.value.endDate = '';
    form.value.endTime = '10:00';
    form.value.reminderOffset = null;
  };

  const addDue = (): void => {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    form.value.hasDue = true;
    form.value.allDay = true;
    form.value.hasEndDate = false;
    form.value.startDate = '';
    form.value.startTime = '09:00';
    form.value.endDate = `${yyyy}-${mm}-${dd}`;
    form.value.endTime = '10:00';
  };
</script>

<template>
  <Teleport to="body">
    <div v-if="modelValue" class="task-editor-mask" @click.self="closeEditor">
      <dialog open class="task-editor" aria-label="任务编辑器">
        <header class="task-editor-header">
          <div class="task-editor-heading">
            <div class="task-editor-heading-row">
              <h2>{{ isEditMode ? '编辑任务' : '新建任务' }}</h2>
              <span v-if="isEditMode" class="task-editor-subtitle">自动保存</span>
            </div>
          </div>
          <div class="task-editor-actions">
            <button type="button" class="btn btn-ghost btn-icon" title="关闭" aria-label="关闭" @click="closeEditor">
              <AppIcon name="x" :size="18" />
            </button>
          </div>
        </header>

        <div class="task-editor-body">
          <section class="editor-main-column">
            <section class="title-workspace">
              <nav v-if="taskPath.length > 0" class="task-path" aria-label="任务层级">
                <template v-for="(ancestor, index) in taskPath" :key="ancestor.id">
                  <span v-if="index > 0" aria-hidden="true">›</span>
                  <button v-if="index < taskPath.length - 1" type="button" @click="openTaskInEditor(ancestor)">{{ ancestor.title }}</button>
                  <span v-else aria-current="page">{{ ancestor.title }}</span>
                </template>
              </nav>
              <p v-if="hasHierarchyIssue" class="subtask-context-hint">层级待整理：请在“位置”中选择合法上级。</p>
              <div class="hero-meta-row">
                <div class="hero-meta-summary">
                  <span class="meta-pill" :class="`status-${form.status}`">
                    {{ statusOptions.find((item) => item.value === form.status)?.label }}
                  </span>
                  <span class="meta-separator"></span>
                  <span class="meta-pill" :class="`priority-${form.priority}`">
                    {{ priorityOptions.find((item) => item.value === form.priority)?.label }}优先级
                  </span>
                  <template v-if="dueSummary">
                    <span class="meta-separator"></span>
                    <span class="meta-text meta-due">{{ dueSummary }}</span>
                  </template>
                </div>

                <div class="title-workspace-actions">
                  <TaskQuickActions
                    :task="quickActionTask"
                    :show-more="isEditMode"
                    :allow-delete="isEditMode"
                    popover-z-index="var(--z-dialog)"
                    @cycle-status="handleMainStatusCycle"
                    @set-priority="(_, priority) => handleMainPriorityChange(priority)"
                    @toggle-archive="handleMainArchive"
                    @delete="handleMainDelete"
                  />
                  <div class="template-menu-anchor">
                    <button
                      ref="templateMenuTriggerRef"
                      type="button"
                      class="template-menu-trigger"
                      data-testid="template-menu-trigger"
                      aria-haspopup="dialog"
                      aria-controls="task-template-popover"
                      :aria-expanded="templateMenuVisible"
                      @click.stop="toggleTemplateMenu"
                    >模板</button>
                    <div
                      v-if="templateMenuVisible"
                      id="task-template-popover"
                      ref="templateMenuRef"
                      class="template-menu"
                      data-testid="template-menu"
                      tabindex="-1"
                      role="dialog"
                      aria-label="任务模板"
                      aria-modal="false"
                      @click.stop
                    >
                      <label class="field-block">
                        <span class="field-label">套用模板</span>
                        <select v-model="selectedTemplateId" :disabled="templates.length === 0">
                          <option value="">{{ templates.length === 0 ? '暂无模板' : '请选择模板' }}</option>
                          <option v-for="template in templates" :key="template.id" :value="template.id">
                            {{ template.name }}
                          </option>
                        </select>
                      </label>
                      <button type="button" class="btn btn-primary" :disabled="!selectedTemplateId" @click="applySelectedTemplate">
                        套用模板
                      </button>
                      <button
                        type="button"
                        class="btn btn-ghost"
                        :disabled="!isEditMode || taskPath.length > 1"
                        @click="openTemplateSave"
                      >保存当前为模板</button>
                      <p class="template-menu-hint">套用模板不会覆盖当前截止时间；保存模板不包含日期和重复规则。</p>
                    </div>
                  </div>
                </div>
              </div>

              <label class="title-field">
                <span class="field-label">标题</span>
                <input id="task-editor-title-input" v-model.trim="form.title" type="text" placeholder="请输入任务标题" class="title-input" />
              </label>
            </section>

            <section class="content-card desc-card">
              <div class="section-heading tight">
                <h3>描述</h3>
                <span class="section-hint">Markdown · 点击预览可编辑</span>
              </div>
              <div class="desc-shell">
                <label class="sr-only" for="task-description-input">任务描述</label>
                <textarea v-if="descEditing" id="task-description-input" ref="descTextareaRef"
                  v-model="form.description" rows="10" placeholder="支持 Markdown 文本输入，停止输入或失焦后自动预览" class="desc-textarea"
                  @focus="enterDescEditing" @blur="scheduleLeaveDescEditing" @paste="handleDescriptionPaste" />
                <div v-if="linkMenuVisible" ref="linkMenuRef" class="link-paste-menu" role="dialog" aria-label="插入 Markdown 链接">
                  <div class="link-paste-menu__heading">检测到链接</div>
                  <div class="link-paste-menu__url" :title="pendingLinkPaste?.url">{{ pendingLinkPaste?.url }}</div>
                  <p v-if="linkTitleLoading" class="link-paste-menu__status">正在获取网页标题…</p>
                  <template v-if="linkMenuEditing">
                    <label class="sr-only" for="link-label-input">链接文本</label>
                    <input id="link-label-input" v-model="linkLabelDraft" type="text" class="link-paste-menu__input" placeholder="链接文本" @keydown.enter.prevent="confirmEditedPendingLink" />
                    <div class="link-paste-menu__actions">
                      <button type="button" class="btn btn-primary" @click="confirmEditedPendingLink">插入</button>
                      <button type="button" class="btn btn-ghost" @click="closeLinkMenu">取消</button>
                    </div>
                  </template>
                  <div v-else class="link-paste-menu__actions">
                    <button type="button" class="btn btn-primary" @click="insertPendingLinkDirectly">直接插入</button>
                    <button type="button" class="btn btn-ghost" @click="beginEditPendingLink">编辑链接文本</button>
                    <button type="button" class="btn btn-ghost" @click="closeLinkMenu">取消</button>
                  </div>
                </div>
                <div v-if="!descEditing" class="desc-preview" :class="{ 'is-empty': !descPreviewHtml }" @click="handleDescriptionPreviewClick">
                  <div v-if="descPreviewHtml" v-html="descPreviewHtml"></div>
                  <p v-else class="desc-empty">点击此处添加描述（支持 Markdown）</p>
                </div>
              </div>
            </section>

            <section class="content-card subtask-card">
              <div class="section-heading tight">
                <h3>子任务</h3>
                <span class="section-count">{{ subtasks.length }} 项</span>
              </div>

              <div v-if="canAddSubtask" class="subtask-create-panel">
                <SmartTaskInput
                  placeholder="输入子任务标题，!优先级 ~分组 #标签"
                  submit-label="新增"
                  @create="handleCreateSubtaskFromInput"
                />
              </div>
              <p v-if="statusMessage" class="subtask-context-hint" role="status">{{ statusMessage }}</p>
              <p v-else-if="!canAddSubtask" class="subtask-context-hint">
                {{ hasHierarchyIssue ? '请先整理当前层级。' : '任务最多分三级。' }}
                <button v-if="!hasHierarchyIssue && parentTask" type="button" class="btn btn-ghost" @click="openParentForSibling">新增同级任务</button>
              </p>

              <ul v-if="subtasks.length > 0" class="subtask-list">
                <li v-for="subtask in subtasks" :key="subtask.id" class="subtask-item">
                  <SubtaskOrderControl :task="{ ...subtask, parentTaskId: editorOrderParent.id }" :tasks="editorOrderTasks"
                    :visible="editorOrderChildren" scope="editor" :persist="!!currentTask" :before-reorder="prepareToLeave"
                    @reordered="handleChildReordered" />
                  <TaskQuickActions :task="subtask" :show-more="false" popover-z-index="var(--z-dialog)"
                    @cycle-status="handleSubtaskCycle" @set-priority="(_, priority) => handleSubtaskPriorityChange(subtask, priority)" />

                  <button type="button" class="subtask-main" :disabled="!currentTask"
                    @click="openTaskInEditor(subtask)">
                    <span class="subtask-title" :class="{ done: subtask.status === 'done' }">{{ subtask.title }}</span>
                    <span class="subtask-meta-row">
                      <span class="subtask-chip muted">{{ formatTaskDue(subtask) }}</span>
                      <span v-if="hasDirectChildren(subtask.id)" class="subtask-chip muted">子任务 {{ childProgress(subtask.id) }}</span>
                      <span v-if="parentTask" class="subtask-chip muted">属于：{{ parentTask.title }}</span>
                    </span>
                  </button>

                  <div class="subtask-actions">
                    <PomodoroStartButton v-if="currentTask" :task="subtask" />
                    <button v-if="currentTask" type="button" class="btn btn-ghost subtask-open"
                      @click="openTaskInEditor(subtask)">打开</button>
                    <button type="button" class="btn btn-danger subtask-delete"
                      @click="handleDeleteSubtask(subtask.id)">删除</button>
                  </div>
                </li>
              </ul>
              <p v-else-if="canAddSubtask" class="subtask-empty">暂无子任务，先拆出一个最小行动项。</p>
            </section>
          </section>

          <aside class="editor-properties-panel" aria-label="任务属性">
            <h3 class="properties-title">任务属性</h3>

            <section class="organization-section" aria-labelledby="organization-heading">
              <h4 id="organization-heading">组织</h4>

              <label v-if="currentTask" class="field-block">
                <span class="field-label">位置</span>
                <select class="task-parent-select" :value="currentTask.parentTaskId ?? ''" @change="moveTaskToParent">
                  <option value="">一级任务</option>
                  <option v-for="candidate in moveCandidates" :key="candidate.id" :value="candidate.id">在 {{ candidate.label }} 下</option>
                </select>
              </label>

              <div class="field-block">
                <span class="field-label">分组</span>
                <label class="sr-only" for="task-group-input">任务分组</label>
                <div class="chip-input-group">
                  <span v-if="form.group" class="preview-chip group-chip">
                    {{ form.group }}
                    <button type="button" class="chip-remove" aria-label="移除分组" @click="removeGroup">×</button>
                  </span>
                  <input
                    v-else
                    id="task-group-input"
                    v-model="groupDraft"
                    type="text"
                    class="chip-input"
                    placeholder="如：工作 / 生活"
                    @keydown="onGroupKeydown"
                    @compositionstart="groupImeGuard.onCompositionStart"
                    @compositionend="groupImeGuard.onCompositionEnd"
                    @focus="onGroupFocus"
                    @blur="onGroupBlur"
                  />
                  <ul v-if="showGroupSuggest && filteredGroupSuggest.length > 0" class="chip-suggest">
                    <li
                      v-for="(g, idx) in filteredGroupSuggest"
                      :key="g"
                      :class="{ active: idx === activeGroupIndex }"
                      @mousedown.prevent="pickGroupSuggest(g)"
                    >{{ g }}</li>
                  </ul>
                </div>
              </div>

              <div class="field-block">
                <span class="field-label">标签</span>
                <label class="sr-only" for="task-tag-input">任务标签</label>
                <div class="chip-input-group">
                  <span v-for="tag in form.tags" :key="tag" class="preview-chip tag-chip">
                    #{{ tag }}
                    <button type="button" class="chip-remove" aria-label="移除标签" @click="removeTag(tag)">×</button>
                  </span>
                  <input
                    id="task-tag-input"
                    ref="tagInputRef"
                    v-model="tagDraft"
                    type="text"
                    class="chip-input"
                    placeholder="Enter 或逗号确认"
                    @keydown="onTagKeydown"
                    @compositionstart="tagImeGuard.onCompositionStart"
                    @compositionend="tagImeGuard.onCompositionEnd"
                    @focus="onTagFocus"
                    @blur="onTagBlur"
                  />
                  <ul v-if="showTagSuggest && filteredTagSuggest.length > 0" class="chip-suggest">
                    <li
                      v-for="(t, idx) in filteredTagSuggest"
                      :key="t"
                      :class="{ active: idx === activeTagIndex }"
                      @mousedown.prevent="pickTagSuggest(t)"
                    >{{ t }}</li>
                  </ul>
                </div>
              </div>
            </section>

            <section class="planning-section" aria-labelledby="planning-heading">
              <h4 id="planning-heading">计划</h4>

              <div class="planning-field due-section">
                <div class="planning-field-heading">
                  <span class="field-label">截止</span>
                <button v-if="form.hasDue" type="button" class="due-clear-btn" title="清除截止日期" @click="clearDue">
                  <AppIcon name="x" :size="13" />
                  <span>清除截止日期</span>
                </button>
                </div>

                <button v-if="!form.hasDue" type="button" class="due-add-btn" @click="addDue">
                  <AppIcon name="plus" :size="14" />
                  <span>添加截止时间</span>
                </button>

                <div v-else class="due-editor">
                <div v-if="form.hasEndDate" class="due-range">
                  <div class="due-row due-range-row">
                    <span class="due-point-label"><i></i>开始</span>
                    <div class="due-field" :class="{ 'is-all-day': form.allDay }">
                      <AppIcon name="calendarClock" :size="14" class="due-field-icon" />
                      <input
                        :key="form.allDay ? 'start-date' : 'start-dt'"
                        :type="form.allDay ? 'date' : 'datetime-local'"
                        :value="startInputValue"
                        class="due-input"
                        aria-label="开始时间"
                        @input="updateDueInput('start', ($event.target as HTMLInputElement).value)"
                        @click="openNativeDatePicker"
                      />
                    </div>
                  </div>
                  <div class="due-range-connector" aria-hidden="true"><span></span></div>
                </div>

                <div class="due-row due-range-row due-end-row">
                  <span class="due-point-label due-end-label"><i></i>截止</span>
                  <div class="due-field" :class="{ 'is-all-day': form.allDay }">
                    <AppIcon name="calendarClock" :size="14" class="due-field-icon" />
                    <input
                      :key="form.allDay ? 'end-date' : 'end-dt'"
                      :type="form.allDay ? 'date' : 'datetime-local'"
                      :value="endInputValue"
                      class="due-input"
                      aria-label="截止时间"
                      @change="updateDueInput('end', ($event.target as HTMLInputElement).value)"
                      @click="openNativeDatePicker"
                    />
                  </div>
                  <button
                    type="button"
                    class="due-day-toggle"
                    :class="{ active: form.allDay }"
                    :title="form.allDay ? '点击恢复时间' : '切换为全天任务'"
                    @click="form.allDay = !form.allDay"
                  >全天</button>
                </div>

                <label class="due-chip-toggle" :class="{ active: form.hasEndDate }">
                  <input type="checkbox" v-model="form.hasEndDate" />
                  <AppIcon name="calendarClock" :size="13" />
                  <span>{{ form.hasEndDate ? '时间段' : '设置时间段' }}</span>
                </label>
                </div>
              </div>

              <div class="planning-options-grid">
                <div class="planning-field reminder-section">
                  <label class="field-block">
                    <span class="field-label">提醒</span>
                    <select
                      :value="form.reminderOffset ?? ''"
                      class="reminder-select"
                      @change="handleReminderOffsetChange"
                    >
                      <option value="">不提醒</option>
                      <option value="0">准时</option>
                      <option value="5">提前 5 分钟</option>
                      <option value="15">提前 15 分钟</option>
                      <option value="30">提前 30 分钟</option>
                      <option value="60">提前 1 小时</option>
                      <option value="120">提前 2 小时</option>
                      <option value="1440">提前 1 天</option>
                    </select>
                    <p v-if="!form.hasDue" class="field-hint">需先设置截止时间</p>
                    <p class="field-hint reminder-behavior-hint" title="插件窗口打开时实时提醒；关闭后会在下次进入时补报。">
                      关闭后下次进入补报
                    </p>
                  </label>
                </div>

                <div class="planning-field repeat-section" :class="{ 'is-expanded': form.repeatType }">
                  <label class="field-block">
                    <span class="field-label">重复</span>
                    <select v-model="form.repeatType" class="repeat-type-select">
                      <option value="">不重复</option>
                      <option value="daily">每天</option>
                      <option value="weekly">每周</option>
                      <option value="monthly">每月</option>
                      <option value="custom">自定义间隔</option>
                    </select>
                  </label>

                  <template v-if="form.repeatType">
                    <label v-if="form.repeatType === 'custom'" class="field-block">
                      <span class="field-label">间隔天数</span>
                      <input v-model.number="form.repeatInterval" type="number" min="1" max="365"
                        class="interval-input" placeholder="1" />
                    </label>

                    <label class="field-block">
                      <span class="field-label">结束日期 <span class="field-hint-inline">（选填）</span></span>
                      <input v-model="form.repeatUntilDate" type="date" class="repeat-date-input" aria-label="重复结束日期" />
                    </label>
                    <p class="field-hint repeat-hint">完成任务后自动生成下一个实例</p>
                  </template>
                </div>
              </div>
            </section>
          </aside>
        </div>

        <footer class="task-editor-footer">
          <p v-if="errorMessage" class="task-editor-footer-error">{{ errorMessage }}</p>
          <p v-else-if="isEditMode" class="task-editor-footer-hint">改动会自动保存</p>
          <button type="button" class="btn btn-ghost" @click="closeEditor">{{ isEditMode ? '完成' : '取消' }}</button>
          <button v-if="!isEditMode" type="button" class="btn btn-primary" @click="handleCreate">创建任务</button>
        </footer>

        <div v-if="templateSaveVisible" class="template-save-mask" @click.self="templateSaveVisible = false">
          <form class="template-save-dialog" aria-label="保存任务模板" @submit.prevent="saveCurrentAsTemplate">
            <h3>保存为模板</h3>
            <p>将当前任务内容及其直接子任务保存为可复用方案；模板日期会在套用时重新计算。</p>
            <label class="field-block">
              <span class="field-label">模板名称</span>
              <input v-model.trim="templateNameDraft" type="text" maxlength="80" required autofocus />
            </label>
            <label class="field-block">
              <span class="field-label">模板日期</span>
              <select v-model="templateDateType">
                <option value="none">不设置日期</option>
                <option value="relative">套用时偏移</option>
                <option value="fixed">固定日期</option>
              </select>
            </label>
            <label v-if="templateDateType === 'relative'" class="field-block">
              <span class="field-label">套用时偏移天数</span>
              <input v-model.number="templateDateOffset" type="number" />
              <small>例如 +3 表示套用后第 3 天，0 表示套用当天</small>
            </label>
            <div class="template-save-actions">
              <button type="button" class="btn btn-ghost" @click="templateSaveVisible = false">取消</button>
              <button type="submit" class="btn btn-primary">保存模板</button>
            </div>
          </form>
        </div>
      </dialog>
    </div>
  </Teleport>
  <TaskCompletionBlockedModal v-if="blockedInfo" :info="blockedInfo" @cancel="dismissBlockedModal"
    @view-children="handleViewBlockedChildren" />
</template>

<style scoped>
  .task-path {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-1);
    margin-bottom: var(--space-2);
    color: var(--color-text-muted);
    font-size: var(--text-sm);
  }

  .task-path button {
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    cursor: pointer;
  }

  .task-path button:hover,
  .task-path button:focus-visible {
    color: var(--color-accent);
    text-decoration: underline;
  }

  .task-path [aria-current="page"] {
    color: var(--color-text-primary);
    font-weight: 600;
  }

  .task-editor-mask {
    position: fixed;
    inset: 0;
    background: var(--mask-medium);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: var(--z-dialog);
  }

  .task-editor {
	position: relative;
    width: min(1080px, calc(100vw - var(--space-6)));
    height: min(720px, calc(100vh - var(--space-6)));
    max-height: calc(100vh - var(--space-6));
    border-radius: var(--radius-lg);
    border: 1px solid var(--color-border-default);
    background: var(--color-bg-panel);
    color: var(--color-text-primary);
    display: flex;
    flex-direction: column;
    box-shadow: var(--shadow-lg);
    overflow: hidden;
  }

  .task-editor-header {
    padding: var(--space-3) var(--space-4);
    border-bottom: 1px solid var(--color-border-subtle);
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--space-3);
    background:
      linear-gradient(180deg, color-mix(in srgb, var(--color-accent) 8%, transparent), transparent 55%),
      var(--color-bg-panel);
  }

  .task-editor-heading {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .task-editor-heading-row {
    display: flex;
    align-items: baseline;
    gap: var(--space-2);
  }

  .task-editor-subtitle {
    margin: 0;
    font-size: var(--text-xs);
    color: var(--color-text-muted);
  }

  .task-editor-kicker,
  .section-kicker {
    margin: 0;
    font-size: var(--text-sm);
    color: var(--color-text-muted);
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }

  .task-editor-header h2,
  .section-heading h3 {
    margin: 0;
    font-size: var(--text-md);
    color: var(--color-text-primary);
  }

  .task-editor-actions {
    display: flex;
    align-items: center;
  }

  .task-editor-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow: auto;
    padding: var(--space-3);
    display: grid;
    grid-template-columns: minmax(0, 1fr) 300px;
    gap: var(--space-3);
    align-items: start;
    background: linear-gradient(180deg, color-mix(in srgb, var(--color-bg-base) 18%, transparent), transparent 220px);
  }

  .editor-main-column,
  .editor-properties-panel {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    min-width: 0;
    min-height: auto;
  }

  .title-workspace,
  .content-card,
  .editor-properties-panel {
    position: relative;
    background: color-mix(in srgb, var(--color-bg-elevated) 92%, transparent);
    border: 1px solid var(--color-border-subtle);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-sm);
  }

  .title-workspace {
    padding: var(--space-3);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    background:
      linear-gradient(135deg, color-mix(in srgb, var(--color-accent) 10%, transparent), transparent 55%),
      color-mix(in srgb, var(--color-bg-elevated) 96%, transparent);
  }

  .hero-meta-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    color: var(--color-text-secondary);
    font-size: var(--text-sm);
  }

  .hero-meta-summary,
  .title-workspace-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-2);
    min-width: 0;
  }

  .title-workspace-actions {
    flex-wrap: nowrap;
  }

  .meta-pill {
    display: inline-flex;
    align-items: center;
    min-height: 24px;
    padding: 0 var(--space-2);
    border-radius: var(--radius-full);
    border: 1px solid transparent;
    font-weight: 600;
    font-size: var(--text-sm);
  }

  .meta-pill.status-todo {
    background: color-mix(in srgb, var(--color-status-todo) 18%, transparent);
    color: var(--color-status-todo);
    border-color: color-mix(in srgb, var(--color-status-todo) 26%, transparent);
  }

  .meta-pill.status-doing {
    background: var(--color-warning-soft);
    color: var(--color-warning);
    border-color: color-mix(in srgb, var(--color-warning) 28%, transparent);
  }

  .meta-pill.status-done {
    background: var(--color-success-soft);
    color: var(--color-success);
    border-color: color-mix(in srgb, var(--color-success) 28%, transparent);
  }

  .meta-pill.priority-low {
    background: color-mix(in srgb, var(--color-priority-low) 18%, transparent);
    color: var(--color-priority-low);
    border-color: color-mix(in srgb, var(--color-priority-low) 30%, transparent);
  }

  .meta-pill.priority-medium {
    background: color-mix(in srgb, var(--color-priority-medium) 18%, transparent);
    color: var(--color-priority-medium);
    border-color: color-mix(in srgb, var(--color-priority-medium) 30%, transparent);
  }

  .meta-pill.priority-high {
    background: color-mix(in srgb, var(--color-priority-high) 18%, transparent);
    color: var(--color-priority-high);
    border-color: color-mix(in srgb, var(--color-priority-high) 30%, transparent);
  }

  .meta-pill.priority-urgent {
    background: color-mix(in srgb, var(--color-priority-urgent) 18%, transparent);
    color: var(--color-priority-urgent);
    border-color: color-mix(in srgb, var(--color-priority-urgent) 30%, transparent);
  }

  .parent-task-link {
    display: inline-flex;
    align-items: center;
    min-height: 24px;
    padding: 0 var(--space-2);
    border-radius: var(--radius-full);
    border: 1px solid color-mix(in srgb, var(--color-accent) 28%, transparent);
    background: var(--color-accent-soft);
    color: var(--color-accent);
    font-size: var(--text-sm);
    cursor: pointer;
  }

  .parent-task-link:hover {
    border-color: var(--color-accent);
  }

  .meta-separator {
    width: 1px;
    height: 18px;
    background: var(--color-border-default);
  }

  .meta-text {
    color: var(--color-text-muted);
  }

  .title-field,
  .field-block {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: var(--text-base);
    color: var(--color-text-primary);
    min-width: 0;
  }

  .field-label {
    font-size: var(--text-xs);
    color: var(--color-text-secondary);
    letter-spacing: 0.04em;
  }

  .title-input {
    min-height: 38px;
    padding: 6px var(--space-2);
    font-size: var(--text-lg);
    font-weight: 700;
    line-height: 1.2;
    background: color-mix(in srgb, var(--color-bg-input) 55%, transparent);
    border-color: transparent;
  }

  .title-input:hover,
  .title-input:focus {
    border-color: var(--color-border-default);
  }

  .content-card {
    padding: var(--space-3);
  }

  .editor-properties-panel {
    gap: 0;
    padding: var(--space-3);
  }

  .properties-title,
  .organization-section h4,
  .planning-section h4 {
    margin: 0;
    color: var(--color-text-primary);
  }

  .properties-title {
    padding-bottom: var(--space-3);
    font-size: var(--text-md);
  }

  .organization-section,
  .planning-section {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    padding: var(--space-3) 0;
    border-top: 1px solid var(--color-border-subtle);
  }

  .organization-section h4,
  .planning-section h4 {
    font-size: var(--text-sm);
  }

  .planning-field {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }

  .planning-field + .planning-field {
    padding-top: var(--space-3);
    border-top: 1px solid var(--color-border-subtle);
  }

  .planning-options-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--space-2);
  }

  .planning-options-grid .planning-field + .planning-field {
    padding-top: 0;
    padding-left: var(--space-2);
    border-top: 0;
    border-left: 1px solid var(--color-border-subtle);
  }

  .planning-options-grid .repeat-section.is-expanded {
    grid-column: 1 / -1;
    padding-top: var(--space-2);
    padding-left: 0;
    border-top: 1px solid var(--color-border-subtle);
    border-left: 0;
  }

  .planning-field-heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    min-height: 24px;
  }

  .section-heading {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--space-3);
    margin-bottom: var(--space-3);
  }

  .section-heading.compact {
    margin-bottom: var(--space-2);
  }

  .section-heading.tight {
    margin-bottom: var(--space-2);
    align-items: baseline;
  }

  .section-hint {
    font-size: var(--text-xs);
    color: var(--color-text-muted);
  }

  .section-count {
    font-size: var(--text-xs);
    color: var(--color-text-muted);
  }

  input,
  select,
  textarea {
    font: inherit;
    color: inherit;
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

  input,
  select,
  textarea {
    min-height: 34px;
  }

  /* 描述：单区域切换式实时预览（编辑/预览共用同一区域） */
  .desc-shell {
    display: block;
    position: relative;
  }

  .desc-textarea,
  .desc-preview {
    min-height: 260px;
    max-height: min(48vh, 520px);
    border-radius: var(--radius-md);
    background: color-mix(in srgb, var(--color-bg-input) 92%, transparent);
    border: 1px solid var(--color-border-subtle);
    padding: var(--space-2) var(--space-3);
    font-size: var(--text-sm);
    overflow: auto;
  }

  .desc-textarea {
    resize: vertical;
    font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
    line-height: 1.5;
    width: 100%;
  }

  .link-paste-menu {
    position: absolute;
    z-index: var(--z-popover);
    top: var(--space-3);
    right: var(--space-3);
    width: min(360px, calc(100% - var(--space-6)));
    padding: var(--space-3);
    border: 1px solid var(--color-border-strong, var(--color-border-subtle));
    border-radius: var(--radius-md);
    background: var(--color-bg-elevated, var(--color-bg));
    box-shadow: var(--shadow-md);
  }

  .link-paste-menu__heading { font-weight: 600; font-size: var(--text-sm); }
  .link-paste-menu__url,
  .link-paste-menu__status { margin-top: var(--space-1); color: var(--color-text-muted); font-size: var(--text-xs); }
  .link-paste-menu__url { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .link-paste-menu__input { width: 100%; margin-top: var(--space-2); }
  .link-paste-menu__actions { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-top: var(--space-3); }

  .desc-preview {
    cursor: text;
    transition: border-color 0.15s ease, background 0.15s ease;
  }

  .desc-preview:hover {
    border-color: var(--color-border-strong, var(--color-border-subtle));
    background: color-mix(in srgb, var(--color-bg-input) 80%, transparent);
  }

  .desc-preview.is-empty {
    display: flex;
    align-items: center;
    justify-content: flex-start;
  }

  .desc-preview .desc-empty {
    margin: 0;
    color: var(--color-text-muted);
    font-size: var(--text-sm);
  }

  .desc-preview :deep(h1),
  .desc-preview :deep(h2),
  .desc-preview :deep(h3) {
    margin: 0.5em 0 0.3em;
    font-size: 1.1em;
    color: var(--color-text-primary);
  }

  .desc-preview :deep(p) { margin: 0.3em 0; }
  .desc-preview :deep(ul),
  .desc-preview :deep(ol) { padding-left: 1.5em; margin: 0.3em 0; }
  .desc-preview :deep(code) { background: var(--overlay-medium); padding: 1px 4px; border-radius: 3px; font-size: 12px; }
  .desc-preview :deep(pre) { background: var(--overlay-medium); padding: 8px; border-radius: var(--radius-sm); overflow-x: auto; }
  .desc-preview :deep(a) { color: var(--color-accent); text-decoration: none; }
  .desc-preview :deep(blockquote) { border-left: 3px solid var(--color-accent); padding-left: 10px; margin: 0.5em 0; color: var(--color-text-secondary); }

  .subtask-create-panel {
    display: flex;
    gap: var(--space-2);
    margin-bottom: var(--space-3);
  }

  .subtask-create-panel input {
    flex: 1;
  }

  .subtask-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }

  .subtask-item {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-3);
    border-radius: var(--radius-md);
    border: 1px solid var(--color-border-subtle);
    background: color-mix(in srgb, var(--color-bg-input) 78%, transparent);
    transition: border-color var(--transition-fast), background var(--transition-fast);
  }

  .subtask-item:hover {
    border-color: var(--color-border-default);
    background: color-mix(in srgb, var(--color-bg-hover) 55%, var(--color-bg-input));
  }

  .subtask-actions,
  .subtask-meta-row {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-wrap: wrap;
  }

  .subtask-main {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 3px;
    min-width: 0;
    border: none;
    background: transparent;
    color: inherit;
    padding: 0;
    text-align: left;
    cursor: pointer;
  }

  .subtask-main:disabled {
    cursor: default;
  }

  .subtask-title {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--color-text-primary);
    font-weight: 600;
  }

  .subtask-title.done {
    text-decoration: line-through;
    color: var(--color-text-muted);
  }

  .subtask-chip {
    display: inline-flex;
    align-items: center;
    min-height: 20px;
    padding: 0 6px;
    border-radius: var(--radius-full);
    background: color-mix(in srgb, var(--color-bg-elevated) 74%, transparent);
    border: 1px solid var(--color-border-subtle);
    color: var(--color-text-secondary);
    font-size: var(--text-xs);
  }

  .subtask-chip.muted {
    color: var(--color-text-muted);
  }

  .subtask-context-hint {
    margin: 0 0 var(--space-2);
    padding: var(--space-2);
    border-radius: var(--radius-md);
    background: var(--color-accent-soft);
    color: var(--color-accent);
    font-size: var(--text-sm);
  }

  .subtask-open,
  .subtask-delete {
    min-height: 26px;
    padding: 0 var(--space-2);
    font-size: var(--text-xs);
  }

  .subtask-empty {
    margin: 0;
    color: var(--color-text-muted);
    font-size: var(--text-sm);
    padding: var(--space-3);
    border-radius: var(--radius-md);
    border: 1px dashed var(--color-border-default);
    background: color-mix(in srgb, var(--color-bg-input) 72%, transparent);
  }

  .error {
    margin: 0;
    color: var(--color-danger);
    font-size: var(--text-sm);
    padding: var(--space-3);
    border-radius: var(--radius-md);
    background: var(--color-danger-soft);
    border: 1px solid color-mix(in srgb, var(--color-danger) 24%, transparent);
  }

  .tag-preview-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: var(--space-2);
  }

  /* chip 输入区域 */
  .chip-input-group {
    position: relative;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    min-height: 34px;
    padding: 4px 6px;
    border-radius: var(--radius-md);
    background: color-mix(in srgb, var(--color-bg-input) 92%, transparent);
    border: 1px solid var(--color-border-subtle);
  }

  .chip-input {
    flex: 1;
    min-width: 80px;
    min-height: 26px;
    padding: 2px 6px;
    border: none;
    background: transparent;
    box-shadow: none;
  }
  .chip-input:focus,
  .chip-input:hover { border: none; background: transparent; }

  .preview-chip {
    display: inline-flex;
    align-items: center;
    min-height: 24px;
    padding: 0 8px;
    border-radius: var(--radius-full);
    font-size: var(--text-xs);
    font-weight: 500;
    border: 1px solid transparent;
  }

  .group-chip {
    background: var(--color-group-bg);
    color: var(--color-group-text);
    border-color: var(--color-group-border);
  }

  .tag-chip {
    background: var(--color-tag-bg);
    color: var(--color-tag-text);
    border-color: var(--color-tag-border);
  }

  .chip-remove {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    margin-left: 4px;
    width: 16px;
    height: 16px;
    padding: 0;
    border: none;
    background: color-mix(in srgb, currentColor 18%, transparent);
    color: inherit;
    border-radius: var(--radius-full);
    font-size: 14px;
    line-height: 1;
    cursor: pointer;
  }
  .chip-remove:hover { background: color-mix(in srgb, currentColor 32%, transparent); }

  .chip-suggest {
    position: absolute;
    top: 100%;
    left: 0;
    right: 0;
    z-index: var(--z-dropdown, 10);
    margin: 4px 0 0;
    padding: 4px 0;
    list-style: none;
    background: var(--color-bg-elevated);
    border: 1px solid var(--color-border-default);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-md, 0 4px 12px rgba(0,0,0,0.25));
    max-height: 220px;
    overflow: auto;
  }
  .chip-suggest li {
    padding: 6px 10px;
    font-size: var(--text-sm);
    cursor: pointer;
  }
  .chip-suggest li:hover,
  .chip-suggest li.active {
    background: var(--color-accent-soft);
    color: var(--color-accent);
  }

  /* 截止时间 */
  .due-section {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }

  .due-add-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    width: 100%;
    padding: 8px;
    border: 1px dashed var(--color-border-default);
    border-radius: var(--radius-md);
    background: color-mix(in srgb, var(--color-bg-input) 60%, transparent);
    color: var(--color-text-secondary);
    font-size: var(--text-sm);
    cursor: pointer;
    transition: all var(--transition-fast, 120ms ease);
  }
  .due-add-btn:hover {
    border-color: var(--color-accent);
    color: var(--color-accent);
    background: var(--color-accent-soft);
  }

  .due-editor {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }

  .due-row {
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: 0;
  }

  .due-range {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .due-range-row {
    gap: var(--space-2);
  }

  .due-point-label {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    width: 40px;
    flex: 0 0 40px;
    color: var(--color-text-secondary);
    font-size: var(--text-xs);
    font-weight: 600;
    letter-spacing: 0.02em;
  }

  .due-point-label i {
    width: 7px;
    height: 7px;
    border: 2px solid var(--color-text-muted);
    border-radius: 50%;
  }

  .due-end-label {
    color: var(--color-accent);
  }

  .due-end-label i {
    border-color: var(--color-accent);
    background: var(--color-accent);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-accent) 14%, transparent);
  }

  .due-range-connector {
    height: 8px;
    margin: -1px 0 -1px 3px;
    border-left: 1px dashed var(--color-border-default);
  }

  .due-field {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex: 1 1 auto;
    min-width: 0;
    min-height: 30px;
    padding: 0 8px;
    border-radius: var(--radius-md);
    border: 1px solid var(--color-border-subtle);
    background: color-mix(in srgb, var(--color-bg-input) 92%, transparent);
    color: var(--color-text-primary);
    transition: border-color var(--transition-fast, 120ms ease), background var(--transition-fast, 120ms ease);
  }
  .due-field:hover {
    border-color: var(--color-border-default);
    background: color-mix(in srgb, var(--color-bg-input) 70%, var(--color-bg-hover));
  }
  .due-field:focus-within {
    border-color: var(--color-accent);
    background: color-mix(in srgb, var(--color-accent-soft) 35%, var(--color-bg-input));
    box-shadow: var(--ring-focus);
  }
  .due-field.is-all-day {
    background: var(--color-accent-soft);
    border-color: color-mix(in srgb, var(--color-accent) 30%, transparent);
    color: var(--color-accent);
  }
  .due-field-icon {
    flex-shrink: 0;
    color: var(--color-text-muted);
  }
  .due-field.is-all-day .due-field-icon {
    color: var(--color-accent);
  }

  .due-input {
    border: none;
    background: transparent;
    color: inherit;
    font-size: var(--text-sm);
    line-height: 1.4;
    min-height: 0;
    padding: 4px 0;
    flex: 1 1 auto;
    min-width: 0;
    /* 让原生日期/时间选择器遵循当前主题配色（重要） */
    color-scheme: light dark;
  }
  [data-theme="mocha"] .due-input { color-scheme: dark; }
  [data-theme="latte"] .due-input,
  :root .due-input { color-scheme: light; }
  .due-input::-webkit-calendar-picker-indicator {
    filter: var(--due-picker-filter, none);
    cursor: pointer;
  }
  [data-theme="mocha"] .due-input::-webkit-calendar-picker-indicator {
    filter: invert(0.85);
  }
  .due-input:focus { outline: none; }

  .due-day-toggle {
    display: inline-flex;
    align-items: center;
    min-height: 30px;
    padding: 0 10px;
    border-radius: var(--radius-full);
    border: 1px solid var(--color-border-subtle);
    background: transparent;
    color: var(--color-text-secondary);
    font-size: var(--text-sm);
    cursor: pointer;
    flex-shrink: 0;
    transition: all var(--transition-fast, 120ms ease);
  }
  .due-day-toggle:hover {
    border-color: var(--color-border-default);
    color: var(--color-text-primary);
  }
  .due-day-toggle.active {
    background: var(--color-accent-soft);
    border-color: color-mix(in srgb, var(--color-accent) 30%, transparent);
    color: var(--color-accent);
    font-weight: 600;
  }

  .due-chip-toggle {
    align-self: flex-start;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-height: 28px;
    padding: 0 10px;
    border-radius: var(--radius-full);
    border: 1px solid var(--color-border-subtle);
    background: transparent;
    color: var(--color-text-secondary);
    font-size: var(--text-sm);
    cursor: pointer;
    user-select: none;
    transition: all var(--transition-fast, 120ms ease);
  }
  .due-chip-toggle:hover {
    border-color: var(--color-border-default);
    color: var(--color-text-primary);
  }
  .due-chip-toggle.active {
    background: var(--color-accent-soft);
    border-color: color-mix(in srgb, var(--color-accent) 30%, transparent);
    color: var(--color-accent);
    font-weight: 600;
  }
  .due-chip-toggle input[type="checkbox"] {
    position: absolute;
    opacity: 0;
    width: 0;
    height: 0;
    margin: 0;
  }

  .due-clear-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    min-height: 28px;
    padding: 2px 6px;
    border: 1px solid var(--color-border-subtle);
    background: var(--color-bg-input);
    color: var(--color-text-muted);
    border-radius: var(--radius-sm);
    font-size: var(--text-xs);
    cursor: pointer;
    transition: color var(--transition-fast, 120ms ease), background var(--transition-fast, 120ms ease);
  }
  .due-clear-btn:hover {
    color: var(--color-danger);
    background: var(--color-danger-soft);
  }

  .meta-due {
    color: var(--color-text-primary);
    font-weight: 500;
  }

  .reminder-select,
  .repeat-type-select,
  .repeat-date-input,
  .interval-input {
    width: 100%;
    padding: var(--space-1) var(--space-2);
    min-height: 34px;
    border: 1px solid var(--color-border-default);
    border-radius: var(--radius-sm);
    background: var(--color-bg-input);
    color: var(--color-text-primary);
    font-size: var(--text-sm);
  }

  .interval-input {
    max-width: 80px;
  }

  .repeat-date-input {
    color-scheme: light dark;
  }

  [data-theme="mocha"] .repeat-date-input { color-scheme: dark; }
  [data-theme="latte"] .repeat-date-input,
  :root .repeat-date-input { color-scheme: light; }

  .field-hint {
    margin: var(--space-1) 0 0;
    font-size: var(--text-xs);
    color: var(--color-text-muted);
  }

  .field-hint-inline {
    font-size: var(--text-xs);
    color: var(--color-text-muted);
    font-weight: normal;
  }

  .repeat-hint {
    margin-top: var(--space-1);
  }

  .task-editor-footer {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: var(--space-2);
    flex-wrap: wrap;
    padding: var(--space-2) var(--space-3);
    border-top: 1px solid var(--color-border-subtle);
    background: var(--color-bg-elevated);
    box-shadow: 0 -4px 8px color-mix(in srgb, var(--color-bg-base) 50%, transparent);
    flex-shrink: 0;
  }

  .task-editor-footer-error {
    margin: 0;
    margin-right: auto;
    color: var(--color-danger);
    font-size: var(--text-sm);
  }

  .task-editor-footer-hint {
    margin: 0;
    margin-right: auto;
    color: var(--color-text-muted);
    font-size: var(--text-xs);
  }

  .template-save-mask {
    position: absolute;
    inset: 0;
    z-index: 2;
    display: grid;
    place-items: center;
    padding: var(--space-4);
    background: var(--mask-medium);
  }

  .template-save-dialog {
    width: min(420px, 100%);
    display: grid;
    gap: var(--space-3);
    padding: var(--space-4);
    border: 1px solid var(--color-border-default);
    border-radius: var(--radius-md);
    background: var(--color-bg-elevated);
    box-shadow: var(--shadow-lg);
  }

  .template-save-dialog h3,
  .template-save-dialog p { margin: 0; }
  .template-save-dialog p { color: var(--color-text-muted); font-size: var(--text-sm); line-height: 1.5; }
  .template-save-dialog input { width: 100%; padding: var(--space-2); border: 1px solid var(--color-border-default); border-radius: var(--radius-sm); background: var(--color-bg-input); color: var(--color-text-primary); }
  .template-save-actions { display: flex; justify-content: flex-end; gap: var(--space-2); }

  .template-menu-anchor {
    position: relative;
  }

  .template-menu-trigger {
    min-height: 28px;
    padding: 0 var(--space-2);
    border: 1px solid var(--color-border-subtle);
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--color-text-secondary);
    font: inherit;
    font-size: var(--text-sm);
    cursor: pointer;
  }

  .template-menu-trigger:hover,
  .template-menu-trigger[aria-expanded="true"] {
    border-color: var(--color-border-default);
    background: var(--color-bg-hover);
    color: var(--color-text-primary);
  }

  .template-menu-trigger:focus-visible,
  .template-menu button:focus-visible,
  .template-menu select:focus-visible {
    outline: none;
    box-shadow: var(--ring-focus);
  }

  .template-menu {
    position: absolute;
    top: calc(100% + 6px);
    right: 0;
    z-index: var(--z-dropdown, 10);
    width: min(290px, calc(100vw - var(--space-6)));
    display: grid;
    gap: var(--space-2);
    padding: var(--space-3);
    border: 1px solid var(--color-border-default);
    border-radius: var(--radius-md);
    background: var(--color-bg-elevated);
    box-shadow: var(--shadow-md);
  }

  .template-menu select {
    width: 100%;
    padding: 0 var(--space-2);
    border: 1px solid var(--color-border-default);
    border-radius: var(--radius-sm);
    background: var(--color-bg-input);
    color: var(--color-text-primary);
  }

  .template-menu-hint {
    margin: 0;
    color: var(--color-text-muted);
    font-size: var(--text-xs);
    line-height: 1.45;
  }

  .desc-preview {
    font-size: var(--text-sm);
    line-height: 1.55;
    color: var(--color-text-primary);
    overflow: auto;
  }

  .subtask-card {
    min-height: 0;
  }

  .subtask-list {
    max-height: min(38vh, 360px);
    overflow: auto;
    padding-right: 2px;
  }

  @media (min-width: 721px) and (max-width: 859px) {
    .task-editor {
      width: calc(100vw - var(--space-4));
      height: calc(100vh - var(--space-4));
      max-height: calc(100vh - var(--space-4));
    }

    .task-editor-body {
      grid-template-columns: minmax(0, 1fr) 276px;
      gap: var(--space-2);
      padding: var(--space-2);
    }

    .editor-main-column {
      gap: var(--space-2);
    }

    .title-workspace,
    .content-card,
    .editor-properties-panel {
      padding: var(--space-2);
    }

    .hero-meta-row {
      align-items: flex-start;
    }

    .desc-textarea,
    .desc-preview {
      min-height: 240px;
      max-height: min(44vh, 460px);
    }
  }

  @media (max-width: 720px) {
    .task-editor-mask {
      align-items: stretch;
      justify-content: stretch;
      padding: 0;
      background: var(--color-bg-base);
    }

    .task-editor {
      width: 100vw;
      height: 100vh;
      max-height: 100vh;
      border: none;
      border-radius: 0;
      box-shadow: none;
    }

    .task-editor-header {
      align-items: center;
      padding: 6px var(--space-2);
      gap: var(--space-2);
      min-height: 44px;
      background: var(--color-bg-elevated);
      position: sticky;
      top: 0;
      z-index: var(--z-sticky);
    }

    .task-editor-heading {
      min-width: 0;
      gap: 0;
    }

    .task-editor-kicker {
      display: none;
    }

    .task-editor-header h2 {
      font-size: var(--text-lg);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .task-editor-subtitle {
      font-size: var(--text-xs);
    }

    .task-editor-body {
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding: 6px;
      background: var(--color-bg-base);
    }

    .title-workspace,
    .editor-properties-panel,
    .content-card {
      width: 100%;
    }

    .title-workspace {
      padding: 8px 10px;
      gap: var(--space-1);
      border-radius: var(--radius-md);
    }

    .content-card,
    .editor-properties-panel {
      padding: 8px;
      border-radius: var(--radius-md);
      box-shadow: none;
    }

    .properties-title {
      padding-bottom: var(--space-2);
    }

    .organization-section,
    .planning-section {
      gap: var(--space-2);
      padding: var(--space-2) 0;
    }

    .planning-section {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
    }

    .planning-options-grid {
      grid-template-columns: 1fr;
    }

    .planning-options-grid .planning-field + .planning-field,
    .planning-options-grid .repeat-section.is-expanded {
      grid-column: auto;
      padding-top: var(--space-2);
      padding-left: 0;
      border-top: 1px solid var(--color-border-subtle);
      border-left: 0;
    }

    .planning-section h4 {
      grid-column: 1 / -1;
    }

    .planning-field + .planning-field {
      padding-top: var(--space-2);
    }

    .hero-meta-row {
      align-items: flex-start;
      gap: var(--space-1);
      font-size: var(--text-xs);
    }

    .hero-meta-summary {
      flex: 1 1 auto;
      gap: var(--space-1);
    }

    .meta-pill {
      min-height: 22px;
      padding: 0 7px;
      font-size: var(--text-xs);
    }

    .meta-separator {
      display: none;
    }

    .title-input {
      min-height: 32px;
      padding: 4px var(--space-1);
      font-size: var(--text-lg);
    }

    .template-menu-trigger {
      min-height: 32px;
    }

    .section-heading {
      margin-bottom: 0;
      gap: var(--space-2);
      align-items: center;
    }

    .section-hint {
      display: none;
    }

    .section-heading h3 {
      font-size: var(--text-sm);
    }

    .field-label {
      font-size: 10px;
    }

    input,
    select,
    textarea,
    .reminder-select,
    .repeat-type-select,
    .repeat-date-input,
    .interval-input {
      min-height: 30px;
      font-size: var(--text-sm);
    }

    .field-block {
      gap: 3px;
    }

    .desc-textarea,
    .desc-preview {
      min-height: 180px;
      max-height: min(38vh, 320px);
      padding: var(--space-2);
    }

    .subtask-list {
      max-height: min(36vh, 300px);
    }

    .subtask-item {
      grid-template-columns: 1fr;
      align-items: stretch;
      padding: var(--space-1) var(--space-2);
      gap: var(--space-1);
      border-radius: var(--radius-sm);
    }

    .subtask-actions {
      justify-content: flex-start;
    }

    .subtask-delete {
      padding: 0 var(--space-2);
      min-height: 28px;
      font-size: var(--text-xs);
    }

    .due-editor {
      gap: var(--space-1);
    }

    .due-row {
      gap: var(--space-1);
    }

    .due-field,
    .due-day-toggle,
    .due-chip-toggle {
      min-height: 28px;
    }

    .chip-input-group {
      min-height: 30px;
      padding: 3px 5px;
    }

    .subtask-create-panel {
      grid-template-columns: 1fr;
      display: grid;
    }

    .task-editor-footer {
      position: sticky;
      bottom: 0;
      z-index: var(--z-sticky);
      flex-direction: row;
      align-items: center;
      padding: var(--space-2);
      gap: var(--space-2);
    }

    .task-editor-footer-error,
    .task-editor-footer-hint {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .task-editor-footer .btn {
      min-height: 32px;
      padding: 0 var(--space-3);
      width: auto;
      flex-shrink: 0;
    }
  }

  @media (max-width: 480px) {
    .task-editor-footer {
      flex-wrap: nowrap;
    }

    .task-editor-footer .btn {
      padding: 0 var(--space-2);
    }
  }
</style>

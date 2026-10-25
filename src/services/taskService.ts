import type {
	CreateTaskInput,
	RepeatRule,
	RepeatType,
	SaveTaskInput,
	Subtask,
	Task,
	TaskImportResult,
	TaskStatus,
	UpdateTaskInput,
} from '../types/task';
import { getTaskDeadline, isLocalDayStart, normalizeAllDayDateRange, normalizeDateRange } from '../types/task';
import {
	createDocumentStore,
	type DocumentRecord,
	type DocumentStore,
	type DocumentWriteResult,
} from './documentStore';
import { buildNextInstance, shouldSpawnNext } from './repeatService';
import { STORAGE_KEYS } from './storageKeys';
import { assertValidTaskParent, getDescendantIds, getSubtreeIds, getTaskPath } from './taskHierarchy';
import { getOrderedChildren, mergeVisibleChildOrder, orderTasksByParent } from './taskOrderService';

interface UtoolsDbStorage {
	getItem(key: string): unknown;
	setItem(key: string, value: string): unknown;
	removeItem?(key: string): unknown;
}

interface UtoolsLike {
	db?: UtoolsDb;
	dbStorage?: UtoolsDbStorage;
}

class TaskDocumentWriteError extends Error {
	constructor(readonly result: DocumentWriteResult) {
		super((result.status === 'ok' ? undefined : result.message) ?? `任务文档写入失败：${result.status}`);
	}
}

const isObjectRecord = (value: unknown): value is Record<string, unknown> => {
	return typeof value === 'object' && value !== null;
};

const isTaskStatus = (value: unknown): value is TaskStatus => {
	return value === 'todo' || value === 'doing' || value === 'done';
};

const isTimestamp = (value: unknown): value is number => {
	return typeof value === 'number' && Number.isFinite(value);
};

const isRepeatType = (value: unknown): value is RepeatType => {
	return value === 'daily' || value === 'weekly' || value === 'monthly' || value === 'custom';
};

const toRepeatRule = (value: unknown): RepeatRule | undefined => {
	if (!isObjectRecord(value)) return undefined;
	if (!isRepeatType(value.type)) return undefined;
	if (typeof value.interval !== 'number' || !Number.isFinite(value.interval) || value.interval <= 0) {
		return undefined;
	}
	const rule: RepeatRule = { type: value.type, interval: value.interval };
	if (isTimestamp(value.repeatUntil)) rule.repeatUntil = value.repeatUntil;
	if (typeof value.repeatCount === 'number' && Number.isFinite(value.repeatCount)) {
		rule.repeatCount = value.repeatCount;
	}
	if (typeof value.generatedCount === 'number' && Number.isFinite(value.generatedCount)) {
		rule.generatedCount = value.generatedCount;
	}
	return rule;
};

type TaskDraft = Omit<
	Task,
	'parentTaskId' | 'dueDate' | 'dueStart' | 'dueEnd' | 'allDay' | 'completedAt' | 'reminderOffset' | 'remindedAt' | 'snoozedUntil' | 'repeat' | 'archivedAt'
> & {
	parentTaskId: string | undefined;
	dueDate: number | undefined;
	dueStart?: number | undefined;
	dueEnd?: number | undefined;
	allDay?: boolean | undefined;
	completedAt?: number | undefined;
	reminderOffset?: number | undefined;
	remindedAt?: number | undefined;
	snoozedUntil?: number | undefined;
	repeat?: RepeatRule | undefined;
	archivedAt?: number | undefined;
};

type TaskSubtaskCompat = Task & Pick<Subtask, 'completed'>;

export type AddSubtaskOverrides = Partial<Pick<
	CreateTaskInput,
	'priority' | 'tags' | 'group' | 'dueStart' | 'dueEnd' | 'allDay'
>>;

const hasOwn = (value: object, key: PropertyKey): boolean => Object.prototype.hasOwnProperty.call(value, key);

const buildTask = (task: TaskDraft): Task => {
	const { parentTaskId, dueDate, dueStart, dueEnd, allDay, completedAt, reminderOffset, remindedAt, snoozedUntil, repeat, archivedAt, ...rest } = task;
	const result: Task = { ...rest } as Task;
	if (parentTaskId !== undefined) result.parentTaskId = parentTaskId;
	if (dueDate !== undefined) result.dueDate = dueDate;
	if (dueStart !== undefined) result.dueStart = dueStart;
	if (dueEnd !== undefined) result.dueEnd = dueEnd;
	if (allDay !== undefined) result.allDay = allDay;
	if (completedAt !== undefined) result.completedAt = completedAt;
	if (reminderOffset !== undefined) result.reminderOffset = reminderOffset;
	if (remindedAt !== undefined) result.remindedAt = remindedAt;
	if (snoozedUntil !== undefined) result.snoozedUntil = snoozedUntil;
	if (repeat !== undefined) result.repeat = repeat;
	if (archivedAt !== undefined) result.archivedAt = archivedAt;
	return result;
};

const toTask = (value: unknown): Task | null => {
	if (!isObjectRecord(value)) {
		return null;
	}

	const {
		id,
		parentTaskId,
		title,
		status,
		dueDate,
		dueStart,
		dueEnd,
		allDay,
		priority,
		tags,
		group,
		description,
		subtasks,
		createdAt,
		updatedAt,
		childOrder,
		completedAt,
		reminderOffset,
		remindedAt,
		snoozedUntil,
		repeat,
		archivedAt,
	} = value;

	if (typeof id !== 'string' || id.length === 0) return null;
	if (parentTaskId !== undefined && (typeof parentTaskId !== 'string' || parentTaskId.length === 0)) return null;
	if (typeof title !== 'string') return null;
	if (!isTaskStatus(status)) return null;
	if (dueDate !== undefined && !isTimestamp(dueDate)) return null;
	if (dueStart !== undefined && !isTimestamp(dueStart)) return null;
	if (dueEnd !== undefined && !isTimestamp(dueEnd)) return null;
	if (allDay !== undefined && typeof allDay !== 'boolean') return null;
	if (priority !== 'low' && priority !== 'medium' && priority !== 'high' && priority !== 'urgent') return null;
	if (!Array.isArray(tags)) return null;
	if (typeof group !== 'string') return null;
	if (typeof description !== 'string') return null;
	if (!Array.isArray(subtasks)) return null;
	if (!isTimestamp(createdAt) || !isTimestamp(updatedAt)) return null;
	if (completedAt !== undefined && !isTimestamp(completedAt)) return null;
	if (reminderOffset !== undefined && (typeof reminderOffset !== 'number' || !Number.isFinite(reminderOffset) || reminderOffset < 0)) {
		return null;
	}
	if (remindedAt !== undefined && !isTimestamp(remindedAt)) return null;
	if (snoozedUntil !== undefined && !isTimestamp(snoozedUntil)) return null;
	if (archivedAt !== undefined && !isTimestamp(archivedAt)) return null;
	const repeatRule = repeat !== undefined ? toRepeatRule(repeat) : undefined;

	const normalizedTags: string[] = [];
	for (const tag of tags) {
		if (typeof tag !== 'string') return null;
		normalizedTags.push(tag);
	}

	const normalizedSubtasks: Subtask[] = [];
	for (const subtask of subtasks) {
		if (!isObjectRecord(subtask)) return null;

		const {
			id: subtaskId,
			title: subtaskTitle,
			completed,
			createdAt: subtaskCreatedAt,
			updatedAt: subtaskUpdatedAt,
		} = subtask;

		if (typeof subtaskId !== 'string' || subtaskId.length === 0) return null;
		if (typeof subtaskTitle !== 'string') return null;
		if (typeof completed !== 'boolean') return null;
		if (!isTimestamp(subtaskCreatedAt) || !isTimestamp(subtaskUpdatedAt)) return null;

		normalizedSubtasks.push({
			id: subtaskId,
			title: subtaskTitle,
			completed,
			createdAt: subtaskCreatedAt,
			updatedAt: subtaskUpdatedAt,
		});
	}

	// 统一时间区间语义：优先 dueEnd；旧单点 dueStart/dueDate 规范化到 dueEnd
	const normalizedRange = normalizeDateRange(
		dueStart !== undefined ? dueStart : undefined,
		dueEnd !== undefined ? dueEnd : (dueDate !== undefined ? dueDate : undefined),
	);

	return buildTask({
		id,
		parentTaskId,
		title,
		status,
		dueDate: undefined,
		priority,
		tags: normalizedTags,
		group,
		description,
		subtasks: normalizedSubtasks,
		createdAt,
		updatedAt,
		...(Array.isArray(childOrder) ? { childOrder: [...new Set(childOrder.filter((id): id is string => typeof id === 'string'))] } : {}),
		...(completedAt !== undefined ? { completedAt } : {}),
		...(normalizedRange.dueStart !== undefined ? { dueStart: normalizedRange.dueStart } : {}),
		...(normalizedRange.dueEnd !== undefined ? { dueEnd: normalizedRange.dueEnd } : {}),
		...(allDay !== undefined ? { allDay } : {}),
		...(reminderOffset !== undefined ? { reminderOffset } : {}),
		...(remindedAt !== undefined ? { remindedAt } : {}),
		...(snoozedUntil !== undefined ? { snoozedUntil } : {}),
		...(repeatRule !== undefined ? { repeat: repeatRule } : {}),
		...(archivedAt !== undefined ? { archivedAt } : {}),
	});
};

/**
 * 安全解析 JSON 字符串，如果解析失败则返回 null 并记录错误
 */
const safeJsonParse = (raw: unknown): unknown => {
	if (typeof raw !== 'string') {
		return null;
	}

	try {
		return JSON.parse(raw);
	} catch (err) {
		const errorMsg = err instanceof Error ? err.message : 'Unknown JSON parse error';
		console.error(`JSON parse error: ${errorMsg}`, raw);
		return null;
	}
};

const parseTasks = (raw: string): Task[] => {
	try {
		const parsed = safeJsonParse(raw);
		if (!Array.isArray(parsed)) {
			return [];
		}

		const tasks: Task[] = [];
		for (const item of parsed) {
			const task = toTask(item);
			if (task) {
				tasks.push(task);
			}
		}
		return tasks;
	} catch (err) {
		const errorMsg = err instanceof Error ? err.message : 'Unknown error during task parsing';
		console.error(`Task parsing failed: ${errorMsg}`);
		return [];
	}
};

interface TaskBackup {
	createdAt: number;
	tasks: Task[];
}

const parseTaskBackup = (raw: string): TaskBackup | null => {
	const parsed = safeJsonParse(raw);
	if (!isObjectRecord(parsed) || !isTimestamp(parsed.createdAt) || !Array.isArray(parsed.tasks)) {
		return null;
	}

	const tasks: Task[] = [];
	for (const item of parsed.tasks) {
		const task = toTask(item);
		if (!task) {
			return null;
		}
		tasks.push(task);
	}

	return { createdAt: parsed.createdAt, tasks };
};

const cloneSubtasks = (subtasks: Subtask[] = []): Subtask[] => subtasks.map((subtask) => ({ ...subtask }));

const cloneTask = (task: Task): Task => ({
	...task,
	...(task.childOrder ? { childOrder: [...task.childOrder] } : {}),
	tags: [...task.tags],
	subtasks: cloneSubtasks(task.subtasks),
});

const migrateLegacyAllDayDeadlines = (tasks: Task[]): { tasks: Task[]; migrated: boolean } => {
	let migrated = false;
	const nextTasks = tasks.map((task) => {
		if (!task.allDay || task.dueEnd === undefined || !isLocalDayStart(task.dueEnd)) {
			return task;
		}
		const normalized = normalizeAllDayDateRange(task.dueStart, task.dueEnd);
		migrated = true;
		return {
			...cloneTask(task),
			...(normalized.dueStart === undefined ? {} : { dueStart: normalized.dueStart }),
			dueEnd: normalized.dueEnd!,
		};
	});
	return { tasks: nextTasks, migrated };
};

const withArchivedState = (task: Task, archivedAt: number | undefined, now: number): Task => {
	const next: Task = {
		...task,
		tags: [...task.tags],
		subtasks: cloneSubtasks(task.subtasks),
		updatedAt: now,
	};
	if (archivedAt === undefined) {
		Reflect.deleteProperty(next, 'archivedAt');
	} else {
		next.archivedAt = archivedAt;
	}
	return next;
};

const getArchiveCascadeIds = (tasks: Task[], taskIds: Iterable<string>): Set<string> => getSubtreeIds(taskIds, tasks);

const assertRepeatCompatible = (tasks: Task[], task: Task): void => {
	if (!task.repeat) return;
	const ancestorHasRepeat = task.parentTaskId
		? getTaskPath(task.parentTaskId, tasks).some((ancestor) => !!ancestor.repeat)
		: false;
	const descendants = getDescendantIds(task.id, tasks);
	const descendantHasRepeat = tasks.some((candidate) => descendants.has(candidate.id) && !!candidate.repeat);
	if (ancestorHasRepeat || descendantHasRepeat) throw new Error('同一路径上的父子任务不能同时设置重复规则');
};

const migrateLegacySubtasks = (tasks: Task[]): { tasks: Task[]; migrated: boolean } => {
	let migrated = false;
	const nextTasks: Task[] = [];

	for (const task of tasks) {
		if (task.subtasks.length === 0) {
			nextTasks.push(cloneTask(task));
			continue;
		}

		migrated = true;
		nextTasks.push({
			...task,
			tags: [...task.tags],
			subtasks: [],
		});

		for (const subtask of task.subtasks) {
			nextTasks.push(buildTask({
				id: subtask.id,
				parentTaskId: task.id,
				title: subtask.title,
				status: subtask.completed ? 'done' : 'todo',
				dueDate: undefined,
				priority: task.priority,
				tags: [...task.tags],
				group: task.group,
				description: '',
				subtasks: [],
				createdAt: subtask.createdAt,
				updatedAt: subtask.updatedAt,
			}));
		}
	}

	return { tasks: nextTasks, migrated };
};

const generateTaskId = (): string => {
	const timestamp = Date.now().toString(36);
	const random = Math.random().toString(36).slice(2, 10);
	return `${timestamp}-${random}`;
};

const toSavePayload = (input: SaveTaskInput, now: number, existing?: Task): Task => {
	const parentTaskId = hasOwn(input, 'parentTaskId')
		? input.parentTaskId
		: existing?.parentTaskId;
	const dueDate = hasOwn(input, 'dueDate')
		? input.dueDate
		: existing?.dueDate;
	const dueStart = hasOwn(input, 'dueStart')
		? input.dueStart
		: existing?.dueStart;
	const dueEnd = hasOwn(input, 'dueEnd')
		? input.dueEnd
		: hasOwn(input, 'dueDate')
			? undefined
			: existing?.dueEnd;
	const allDay = hasOwn(input, 'allDay')
		? input.allDay
		: existing?.allDay;
	const archivedAt = hasOwn(input, 'archivedAt')
		? input.archivedAt
		: existing?.archivedAt;
	const completedAt = input.status === 'done'
		? existing?.status !== 'done'
			? now
			: existing.completedAt
		: undefined;

	// remindedAt: 输入显式提供则用输入（含 undefined 重置），否则若关键字段（due*/reminderOffset）变更则重置
	const inputHasRemindedAt = hasOwn(input, 'remindedAt');
	const inputHasReminderOffset = hasOwn(input, 'reminderOffset');
	const inputHasDueDate = hasOwn(input, 'dueDate');
	const inputHasDueStart = hasOwn(input, 'dueStart');
	const inputHasDueEnd = hasOwn(input, 'dueEnd');

	const payload: TaskDraft = {
		id: input.id ?? existing?.id ?? generateTaskId(),
		parentTaskId,
		title: input.title,
		status: input.status,
		dueDate: undefined,
		priority: input.priority,
		tags: [...input.tags],
		group: input.group,
		description: input.description,
		subtasks: cloneSubtasks(input.subtasks ?? existing?.subtasks ?? []),
		createdAt: existing?.createdAt ?? input.createdAt ?? now,
		updatedAt: existing ? now : input.updatedAt ?? now,
		...((input.childOrder ?? existing?.childOrder) ? { childOrder: [...(input.childOrder ?? existing!.childOrder!)] } : {}),
	};
	let normalizedSaveRange = normalizeDateRange(
		dueStart !== undefined ? dueStart : undefined,
		dueEnd !== undefined ? dueEnd : (dueDate !== undefined ? dueDate : undefined),
	);
	const inputHasDueBoundary = hasOwn(input, 'dueDate') || hasOwn(input, 'dueStart') || hasOwn(input, 'dueEnd');
	const switchedToAllDay = hasOwn(input, 'allDay') && input.allDay === true && existing?.allDay !== true;
	if (allDay === true && (existing === undefined || inputHasDueBoundary || switchedToAllDay)) {
		normalizedSaveRange = normalizeAllDayDateRange(normalizedSaveRange.dueStart, normalizedSaveRange.dueEnd);
	}
	const nextOffset = inputHasReminderOffset ? input.reminderOffset : existing?.reminderOffset;
	const reminderOrDueChanged = existing !== undefined && (
		getTaskDeadline(existing) !== (normalizedSaveRange.dueEnd ?? normalizedSaveRange.dueStart)
		|| (existing.reminderOffset ?? 0) !== (nextOffset ?? 0)
	);
	const remindedAt = inputHasRemindedAt ? input.remindedAt : reminderOrDueChanged ? undefined : existing?.remindedAt;
	if (normalizedSaveRange.dueStart !== undefined) payload.dueStart = normalizedSaveRange.dueStart;
	if (normalizedSaveRange.dueEnd !== undefined) payload.dueEnd = normalizedSaveRange.dueEnd;
	if (allDay !== undefined) payload.allDay = allDay;
	if (completedAt !== undefined) payload.completedAt = completedAt;
	if (inputHasReminderOffset && input.reminderOffset !== undefined) {
		payload.reminderOffset = input.reminderOffset;
	} else if (inputHasReminderOffset && input.reminderOffset === undefined) {
		// 显式清除
	} else if (existing?.reminderOffset !== undefined) {
		payload.reminderOffset = existing.reminderOffset;
	}
	if (remindedAt !== undefined) payload.remindedAt = remindedAt;
	if (input.snoozedUntil !== undefined) payload.snoozedUntil = input.snoozedUntil;
	else if (existing?.snoozedUntil !== undefined) payload.snoozedUntil = existing.snoozedUntil;
	const inputHasRepeat = hasOwn(input, 'repeat');
	if (inputHasRepeat && input.repeat !== undefined) payload.repeat = input.repeat;
	else if (!inputHasRepeat && existing?.repeat !== undefined) payload.repeat = existing.repeat;
	if (archivedAt !== undefined) payload.archivedAt = archivedAt;
	return buildTask(payload);
};

class TaskService {
	private readonly storageKey = STORAGE_KEYS.TASKS;
	private readonly taskDocumentPrefix = STORAGE_KEYS.TASK_DOCUMENT_PREFIX;
	private readonly backupStorageKey = STORAGE_KEYS.TASKS_BACKUP;

	private memoryTasks: Task[] = [];
	private memoryBackup: string | null = null;
	private nativeTaskBaseline = new Map<string, DocumentRecord<Task>>();

	getAll(): Task[] {
		const documentStore = this.getDocumentStore();
		if (documentStore) {
			const legacyTasks = this.readLegacyTasks();
			if (legacyTasks.length > 0) {
				for (const task of legacyTasks) {
					if (documentStore.get(this.getTaskDocumentId(task.id)) !== null) {
						continue;
					}

					const result = documentStore.write({
						_id: this.getTaskDocumentId(task.id),
						data: cloneTask(task),
					});
					if (result.status === 'conflict') {
						documentStore.get(this.getTaskDocumentId(task.id));
						continue;
					}
					if (result.status !== 'ok') {
						throw new TaskDocumentWriteError(result);
					}
				}
				this.clearLegacyTasks();
			}

			const nativeTasks = this.readNativeTasks(documentStore);
			const migration = migrateLegacyAllDayDeadlines(nativeTasks);
			this.memoryTasks = migration.tasks;
			if (migration.migrated) {
				this.saveAll(migration.tasks);
			}
			return [...migration.tasks];
		}

		this.nativeTaskBaseline.clear();
		const raw = this.readFromStorage();

		if (raw === null) {
			const migration = migrateLegacySubtasks(this.memoryTasks);
			if (migration.migrated) {
				this.memoryTasks = migration.tasks;
			}
			return [...migration.tasks];
		}

		const allDayMigration = migrateLegacyAllDayDeadlines(parseTasks(raw));
		const migration = migrateLegacySubtasks(allDayMigration.tasks);
		this.memoryTasks = migration.tasks;
		if (allDayMigration.migrated || migration.migrated) {
			this.saveAll(migration.tasks);
		}
		return [...migration.tasks];
	}

	getById(taskId: string): Task | null {
		const task = this.getAll().find((item) => item.id === taskId);
		return task ?? null;
	}

	getChildTasks(parentTaskId: string): Task[] {
		return getOrderedChildren(parentTaskId, this.getAll());
	}

	getIncompleteChildTasks(parentTaskId: string): Task[] {
		const tasks = this.getAll();
		const descendants = getDescendantIds(parentTaskId, tasks);
		return tasks.filter((task) => descendants.has(task.id) && task.status !== 'done');
	}

	getParentTask(task: Task): Task | null {
		if (!task.parentTaskId) {
			return null;
		}
		return this.getById(task.parentTaskId);
	}

	getTasksInParentOrder(tasks: Task[] = this.getAll(), allTasks: Task[] = tasks): Task[] {
		return orderTasksByParent(tasks, allTasks);
	}

	reorderSubtasks(parentId: string, visible: string[], reordered: string[], expected: string[]): Task | null {
		const tasks = this.getAll();
		const parentIndex = tasks.findIndex((task) => task.id === parentId);
		const parent = tasks[parentIndex];
		if (!parent) return null;
		const full = getOrderedChildren(parentId, tasks).map((task) => task.id);
		if (new Set(expected).size !== expected.length
			|| JSON.stringify(full.filter((id) => expected.includes(id))) !== JSON.stringify(expected)) return null;
		const childOrder = mergeVisibleChildOrder(full, visible, reordered);
		if (!childOrder) return null;
		if (JSON.stringify(full) === JSON.stringify(childOrder)) return parent;
		const updated = { ...parent, childOrder, updatedAt: Date.now() };
		tasks[parentIndex] = updated;
		try { this.saveAll(tasks); } catch (error) {
			if (error instanceof TaskDocumentWriteError && error.result.status === 'conflict') return null;
			throw error;
		}
		return updated;
	}

	/** 聚合所有任务用过的标签，按出现频次降序、名称升序稳定排序 */
	getAvailableTags(): string[] {
		const counter = new Map<string, number>();
		for (const task of this.getAll()) {
			for (const tag of task.tags) {
				const key = tag.trim();
				if (!key) continue;
				counter.set(key, (counter.get(key) ?? 0) + 1);
			}
		}
		return [...counter.entries()]
			.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
			.map(([name]) => name);
	}

	/** 聚合所有任务用过的分组，按出现频次降序、名称升序稳定排序 */
	getAvailableGroups(): string[] {
		const counter = new Map<string, number>();
		for (const task of this.getAll()) {
			const key = task.group.trim();
			if (!key) continue;
			counter.set(key, (counter.get(key) ?? 0) + 1);
		}
		return [...counter.entries()]
			.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
			.map(([name]) => name);
	}

	create(input: CreateTaskInput): Task {
		return this.saveTask(input);
	}

	saveTask(input: SaveTaskInput): Task {
		return this.saveTaskFromTasks(input, this.getTasksForWrite());
	}

	private appendChildOrder(tasks: Task[], child: Task): void {
		if (!child.parentTaskId) return;
		const index = tasks.findIndex((task) => task.id === child.parentTaskId);
		const parent = tasks[index];
		if (!parent) return;
		const childOrder = getOrderedChildren(parent.id, tasks).filter((task) => task.id !== child.id).map((task) => task.id);
		tasks[index] = { ...parent, childOrder: [...childOrder, child.id] };
	}

	private saveTaskFromTasks(input: SaveTaskInput, tasks: Task[]): Task {
		const now = Date.now();

		if (input.id) {
			const index = tasks.findIndex((task) => task.id === input.id);
			if (index === -1) {
				throw new Error('任务不存在');
			}

			const existing = tasks[index]!;
			const next = toSavePayload(input, now, existing);
			if (next.parentTaskId !== existing.parentTaskId) {
				assertValidTaskParent(tasks, next.id, next.parentTaskId);
				this.saveBackup(tasks);
			}
			if (next.repeat && (JSON.stringify(next.repeat) !== JSON.stringify(existing.repeat)
				|| next.parentTaskId !== existing.parentTaskId)) assertRepeatCompatible(tasks, next);
			if (existing.status !== 'done' && next.status === 'done') {
				const descendants = getDescendantIds(next.id, tasks);
				if (tasks.some((task) => descendants.has(task.id) && task.status !== 'done')) {
					throw new Error('仍有未完成子任务，不能完成任务');
				}
			}
			tasks[index] = next;
			if (next.parentTaskId !== existing.parentTaskId) this.appendChildOrder(tasks, next);
			if (next.status !== 'done' && (next.status !== existing.status || next.parentTaskId !== existing.parentTaskId)) {
				this.promoteAncestors(tasks, next);
			}
			this.saveAll(tasks);
			return next;
		}

		const created = toSavePayload(input, now);
		assertValidTaskParent(tasks, created.id, created.parentTaskId);
		assertRepeatCompatible(tasks, created);
		tasks.push(created);
		this.appendChildOrder(tasks, created);
		if (created.status !== 'done') this.promoteAncestors(tasks, created);
		this.saveAll(tasks);
		return created;
	}

	update(taskId: string, updates: UpdateTaskInput): Task | null {
		const tasks = this.getTasksForWrite();
		const index = tasks.findIndex((task) => task.id === taskId);

		if (index === -1) {
			return null;
		}

		const current = tasks[index]!;
		const updatesHasStart = hasOwn(updates, 'dueStart');
		const updatesHasEnd = hasOwn(updates, 'dueEnd');
		const updatesHasDate = hasOwn(updates, 'dueDate');
		let normalizedUpdateRange: { dueStart?: number; dueEnd?: number } = {};
		if (updatesHasStart || updatesHasEnd || updatesHasDate) {
			const startSource = updatesHasStart ? updates.dueStart : current.dueStart;
			const endSource = updatesHasEnd ? updates.dueEnd : (updatesHasDate ? updates.dueDate : current.dueEnd);
			normalizedUpdateRange = normalizeDateRange(
				startSource !== undefined ? startSource : undefined,
				endSource !== undefined ? endSource : undefined,
			);
		}
		const updateInput: SaveTaskInput = {
			id: current.id,
			title: updates.title ?? current.title,
			status: updates.status ?? current.status,
			priority: updates.priority ?? current.priority,
			tags: updates.tags ? [...updates.tags] : [...current.tags],
			group: updates.group ?? current.group,
			description: updates.description ?? current.description,
			...(updates.childOrder !== undefined ? { childOrder: [...updates.childOrder] } : {}),
			subtasks: updates.subtasks ? cloneSubtasks(updates.subtasks) : cloneSubtasks(current.subtasks),
			createdAt: current.createdAt,
			updatedAt: current.updatedAt,
			...(hasOwn(updates, 'parentTaskId')
				? { parentTaskId: updates.parentTaskId }
				: current.parentTaskId === undefined
					? {}
					: { parentTaskId: current.parentTaskId }),
			...(updatesHasStart || updatesHasEnd || updatesHasDate
				? {
					dueDate: undefined,
					dueStart: normalizedUpdateRange.dueStart,
					dueEnd: normalizedUpdateRange.dueEnd,
				}
				: {}),
			...(hasOwn(updates, 'allDay')
				? { allDay: updates.allDay }
				: current.allDay === undefined
					? {}
					: { allDay: current.allDay }),
			...(hasOwn(updates, 'reminderOffset')
				? { reminderOffset: updates.reminderOffset }
				: current.reminderOffset === undefined
					? {}
					: { reminderOffset: current.reminderOffset }),
			...(hasOwn(updates, 'remindedAt')
				? { remindedAt: updates.remindedAt }
				: {}),
			...(hasOwn(updates, 'snoozedUntil')
				? { snoozedUntil: updates.snoozedUntil }
				: current.snoozedUntil === undefined
					? {}
					: { snoozedUntil: current.snoozedUntil }),
			...(hasOwn(updates, 'repeat')
				? { repeat: updates.repeat }
				: current.repeat === undefined
					? {}
					: { repeat: current.repeat }),
			...(hasOwn(updates, 'archivedAt')
				? { archivedAt: updates.archivedAt }
				: current.archivedAt === undefined
					? {}
					: { archivedAt: current.archivedAt }),
		};
		try {
			return this.saveTaskFromTasks(updateInput, tasks);
		} catch (error) {
			if (error instanceof TaskDocumentWriteError && error.result.status === 'conflict') {
				return null;
			}
			throw error;
		}
	}

	archive(taskId: string): Task | null {
		return this.setArchived(taskId, Date.now());
	}

	unarchive(taskId: string): Task | null {
		return this.setArchived(taskId, undefined);
	}

	bulkArchive(taskIds: string[]): number {
		return this.bulkSetArchived(taskIds, Date.now());
	}

	bulkUnarchive(taskIds: string[]): number {
		return this.bulkSetArchived(taskIds, undefined);
	}

	exportTasks(): string {
		return JSON.stringify(this.getAll(), null, 2);
	}

	importTasks(raw: string): TaskImportResult {
		const parsed = safeJsonParse(raw);
		if (!Array.isArray(parsed)) {
			return { importedCount: 0, duplicateCount: 0, invalidCount: 1 };
		}

		const currentTasks = this.getTasksForWrite();
		const nextTasks = [...currentTasks];
		const existingIds = new Set(currentTasks.map((task) => task.id));
		let importedCount = 0;
		let duplicateCount = 0;
		let invalidCount = 0;

		for (const item of parsed) {
			const task = toTask(item);
			if (!task) {
				invalidCount += 1;
				continue;
			}

			if (existingIds.has(task.id)) {
				duplicateCount += 1;
				continue;
			}

			nextTasks.push({
				...cloneTask(task),
			});
			existingIds.add(task.id);
			importedCount += 1;
		}

		if (importedCount > 0) {
			this.saveBackup(currentTasks);
			this.saveAll(nextTasks);
		}

		return { importedCount, duplicateCount, invalidCount };
	}

	replaceAll(tasks: Task[]): void {
		this.saveBackup(this.getTasksForWrite());
		this.saveAll(tasks.map(cloneTask));
	}

	hasBackup(): boolean {
		return this.readBackup() !== null;
	}

	restoreLatestBackup(): boolean {
		const backup = this.readBackup();
		if (!backup) {
			return false;
		}

		this.saveAll(backup.tasks.map(cloneTask));
		return true;
	}

	delete(taskId: string): boolean {
		const tasks = this.getTasksForWrite();
		const deletedIds = getSubtreeIds([taskId], tasks);
		const next = tasks.filter((task) => !deletedIds.has(task.id));

		if (next.length === tasks.length) {
			return false;
		}

		this.saveBackup(tasks);
		try {
			this.saveAll(next);
		} catch (error) {
			if (error instanceof TaskDocumentWriteError && error.result.status === 'conflict') {
				return false;
			}
			throw error;
		}
		return true;
	}

	addSubtask(taskId: string, title: string, overrides?: AddSubtaskOverrides): TaskSubtaskCompat | null {
		const task = this.getById(taskId);
		if (!task) {
			return null;
		}
		const path = getTaskPath(taskId, this.getAll());
		if (path.length >= 3 || path[0]?.parentTaskId) return null;

		const child = this.saveTask({
			title,
			status: 'todo',
			priority: overrides?.priority ?? task.priority,
			tags: overrides?.tags ?? [...task.tags],
			group: overrides?.group ?? task.group,
			dueStart: overrides?.dueStart,
			dueEnd: overrides?.dueEnd,
			allDay: overrides?.allDay,
			description: '',
			subtasks: [],
			parentTaskId: task.id,
		});

		return { ...child, completed: false };
	}

	updateSubtask(taskId: string, subtaskId: string, completed: boolean): boolean {
		const child = this.getAll().find((task) => task.id === subtaskId && task.parentTaskId === taskId);
		if (!child) {
			return false;
		}

		return this.update(child.id, { status: completed ? 'done' : 'todo' }) !== null;
	}

	deleteSubtask(taskId: string, subtaskId: string): boolean {
		const tasks = this.getTasksForWrite();
		if (!tasks.some((task) => task.id === subtaskId && task.parentTaskId === taskId)) {
			return false;
		}
		return this.delete(subtaskId);
	}

	changeStatus(taskId: string, status: TaskStatus): Task | null {
		if (status === 'done' && this.getIncompleteChildTasks(taskId).length > 0) {
			return null;
		}
		const updated = this.update(taskId, { status });
		if (updated && status === 'done' && updated.repeat) {
			this.maybeSpawnNextInstance(updated);
		}
		return updated;
	}

	private promoteAncestors(tasks: Task[], child: Task): void {
		const visited = new Set<string>([child.id]);
		let parentId = child.parentTaskId;
		while (parentId && !visited.has(parentId)) {
			visited.add(parentId);
			const index = tasks.findIndex((task) => task.id === parentId);
			if (index < 0) break;
			const parent = tasks[index]!;
			if (parent.status === 'done' || (parent.status === 'todo' && child.status === 'doing')) {
				const reopened: Task = { ...parent, status: 'doing', updatedAt: Date.now() };
				delete reopened.completedAt;
				tasks[index] = reopened;
			}
			parentId = parent.parentTaskId;
		}
	}

	/**
	 * 若任务标记 done 且 repeat 规则未达结束条件，生成下一实例并写入存储。
	 * 不返回值（调用方已持有原任务的 done 状态）。
	 */
	private maybeSpawnNextInstance(task: Task): void {
		if (!shouldSpawnNext(task)) return;
		const next = buildNextInstance(task);
		const tasks = this.getTasksForWrite();
		// 重新读取以避免与 update 写入的副本冲突
		const idx = tasks.findIndex((t) => t.id === task.id);
		if (idx !== -1 && next.repeat !== undefined) {
			tasks[idx] = { ...tasks[idx]!, repeat: next.repeat };
		}
		this.appendRepeatedSubtree(tasks, task, next);
		this.saveAll(tasks);
	}

	private appendRepeatedSubtree(tasks: Task[], source: Task, next: Task): void {
		const descendants = getDescendantIds(source.id, tasks);
		const originals = tasks.filter((task) => descendants.has(task.id));
		const idMap = new Map<string, string>([[source.id, next.id]]);
		for (const original of originals) idMap.set(original.id, generateTaskId());
		const oldDeadline = getTaskDeadline(source) ?? Date.now();
		const newDeadline = getTaskDeadline(next) ?? oldDeadline;
		const shift = newDeadline - oldDeadline;
		const mapChildOrder = (task: Task): string[] | undefined => task.childOrder
			?.map((id) => idMap.get(id)).filter((id): id is string => !!id);
		const nextOrder = mapChildOrder(source);
		if (nextOrder) next.childOrder = nextOrder;
		tasks.push(next);
		this.appendChildOrder(tasks, next);
		for (const original of originals) {
			const cloned: Task = {
				...original,
				id: idMap.get(original.id)!,
				parentTaskId: idMap.get(original.parentTaskId!)!,
				status: 'todo',
				tags: [...original.tags],
				subtasks: [],
				createdAt: Date.now(),
				updatedAt: Date.now(),
			};
			const order = mapChildOrder(original);
			if (order) cloned.childOrder = order;
			if (original.dueDate !== undefined) cloned.dueDate = original.dueDate + shift;
			if (original.dueStart !== undefined) cloned.dueStart = original.dueStart + shift;
			if (original.dueEnd !== undefined) cloned.dueEnd = original.dueEnd + shift;
			delete cloned.completedAt;
			delete cloned.remindedAt;
			delete cloned.snoozedUntil;
			delete cloned.archivedAt;
			delete cloned.repeat;
			tasks.push(cloned);
		}
	}

	bulkUpdate(
		taskIds: string[],
		updates: Pick<UpdateTaskInput, 'status' | 'priority' | 'group'>,
	): number {
		if (taskIds.length === 0) {
			return 0;
		}

		const idSet = new Set(taskIds);
		const now = Date.now();
		const tasks = this.getTasksForWrite();
		const blockedParentIds = updates.status === 'done'
			? new Set(tasks
				.filter((task) => idSet.has(task.id) && tasks.some((child) =>
					getDescendantIds(task.id, tasks).has(child.id) && child.status !== 'done' && !idSet.has(child.id)))
				.map((task) => task.id))
			: new Set<string>();
		let count = 0;

		const existingTasks = tasks.slice();
		for (const task of existingTasks) {
			const i = tasks.findIndex((candidate) => candidate.id === task.id);
			if (i === -1) {
				continue;
			}
			if (!idSet.has(task.id) || blockedParentIds.has(task.id)) {
				continue;
			}

			const updated: Task = {
				...task,
				...(updates.status !== undefined ? { status: updates.status } : {}),
				...(updates.priority !== undefined ? { priority: updates.priority } : {}),
				...(updates.group !== undefined ? { group: updates.group } : {}),
				tags: [...task.tags],
				subtasks: cloneSubtasks(task.subtasks),
				updatedAt: now,
			};
			if (updated.status !== 'done') {
				Reflect.deleteProperty(updated, 'completedAt');
			} else if (task.status !== 'done') {
				updated.completedAt = now;
			}
			tasks[i] = updated;
			if (task.status !== 'done' && updated.status === 'done' && updated.repeat && shouldSpawnNext(updated)) {
				const next = buildNextInstance(updated);
				if (next.repeat !== undefined) {
					tasks[i] = { ...updated, repeat: next.repeat };
				}
				this.appendRepeatedSubtree(tasks, updated, next);
			}
			if (task.status !== updated.status && updated.status !== 'done') this.promoteAncestors(tasks, updated);
			count += 1;
		}

		if (count > 0) {
			this.saveAll(tasks);
		}

		return count;
	}

	bulkDelete(taskIds: string[]): number {
		if (taskIds.length === 0) {
			return 0;
		}

		const tasks = this.getTasksForWrite();
		const idSet = getSubtreeIds(taskIds, tasks);
		const next = tasks.filter((task) => !idSet.has(task.id));
		const removed = tasks.length - next.length;

		if (removed > 0) {
			this.saveBackup(tasks);
			this.saveAll(next);
		}

		return removed;
	}

	private setArchived(taskId: string, archivedAt: number | undefined): Task | null {
		const tasks = this.getTasksForWrite();
		const index = tasks.findIndex((task) => task.id === taskId);
		if (index === -1) {
			return null;
		}

		const now = Date.now();
		const cascadeIds = getArchiveCascadeIds(tasks, [taskId]);
		for (let i = 0; i < tasks.length; i += 1) {
			const task = tasks[i];
			if (task && cascadeIds.has(task.id)) {
				tasks[i] = withArchivedState(task, archivedAt, now);
			}
		}
		this.saveAll(tasks);
		return tasks[index] ?? null;
	}

	private bulkSetArchived(taskIds: string[], archivedAt: number | undefined): number {
		if (taskIds.length === 0) {
			return 0;
		}

		const tasks = this.getTasksForWrite();
		const idSet = getArchiveCascadeIds(tasks, taskIds);
		const now = Date.now();
		let count = 0;

		for (let i = 0; i < tasks.length; i += 1) {
			const task = tasks[i];
			if (!task || !idSet.has(task.id)) {
				continue;
			}

			const next = withArchivedState(task, archivedAt, now);
			tasks[i] = next;
			count += 1;
		}

		if (count > 0) {
			this.saveAll(tasks);
		}

		return count;
	}

	private getDbStorage(): UtoolsDbStorage | null {
		try {
			const maybeWindow = window as Window & { utools?: UtoolsLike };
			if (!maybeWindow.utools?.dbStorage) {
				return null;
			}
			return maybeWindow.utools.dbStorage;
		} catch {
			return null;
		}
	}

	private getDocumentStore(): DocumentStore<Task> | null {
		try {
			const maybeWindow = window as Window & { utools?: UtoolsLike };
			return maybeWindow.utools?.db === undefined ? null : createDocumentStore<Task>();
		} catch {
			return null;
		}
	}

	private getTasksForWrite(): Task[] {
		if (this.getDocumentStore() && this.nativeTaskBaseline.size > 0) {
			return this.memoryTasks.map(cloneTask);
		}
		return this.getAll();
	}

	private getTaskDocumentId(taskId: string): string {
		return `${this.taskDocumentPrefix}${taskId}`;
	}

	private readNativeTasks(documentStore: DocumentStore<Task>): Task[] {
		const tasks: Task[] = [];
		const baseline = new Map<string, DocumentRecord<Task>>();
		for (const document of documentStore.list(this.taskDocumentPrefix)) {
			const task = toTask(document.data);
			if (task !== null) {
				tasks.push(task);
				baseline.set(task.id, {
					_id: document._id,
					...(document._rev === undefined ? {} : { _rev: document._rev }),
					data: cloneTask(task),
				});
			}
		}
		this.nativeTaskBaseline = baseline;
		return tasks;
	}

	private readLegacyTasks(): Task[] {
		const raw = this.readFromStorage();
		if (raw === null) {
			return [];
		}
		return migrateLegacySubtasks(parseTasks(raw)).tasks;
	}

	private clearLegacyTasks(): void {
		try {
			this.getDbStorage()?.removeItem?.(this.storageKey);
		} catch {
			// The migrated native documents remain authoritative if legacy cleanup fails.
		}
	}

	private readFromStorage(): string | null {
		return this.readStorage(this.storageKey);
	}

	private readStorage(key: string): string | null {
		const dbStorage = this.getDbStorage();
		if (!dbStorage) {
			return key === this.backupStorageKey ? this.memoryBackup : null;
		}

		try {
			const value = dbStorage.getItem(key);
			return typeof value === 'string' ? value : null;
		} catch {
			return null;
		}
	}

	private readBackup(): TaskBackup | null {
		let raw: string | null = null;
		const localStorage = this.getLocalStorage();
		if (localStorage) {
			try {
				raw = localStorage.getItem(this.backupStorageKey);
			} catch {
				// Continue with the legacy migration source below.
			}
		}
		if (raw === null) {
			const legacy = this.readStorage(this.backupStorageKey);
			if (legacy !== null && localStorage) {
				try {
					localStorage.setItem(this.backupStorageKey, legacy);
				} catch {
					// Memory fallback below remains available.
				}
			}
			raw = legacy ?? this.memoryBackup;
		}
		return raw === null ? null : parseTaskBackup(raw);
	}

	private saveBackup(tasks: Task[]): void {
		const backup = JSON.stringify({
			createdAt: Date.now(),
			tasks: tasks.map(cloneTask),
		});
		this.memoryBackup = backup;

		const localStorage = this.getLocalStorage();
		if (!localStorage) return;
		try {
			localStorage.setItem(this.backupStorageKey, backup);
		} catch {
			// Gracefully fall back to memory storage when localStorage fails.
		}
	}

	private getLocalStorage(): Storage | null {
		try {
			return window.localStorage ?? null;
		} catch {
			return null;
		}
	}

	private saveAll(tasks: Task[]): void {
		const documentStore = this.getDocumentStore();
		if (documentStore) {
			this.saveNativeTasks(documentStore, tasks);
			this.memoryTasks = tasks.map(cloneTask);
			return;
		}

		this.memoryTasks = tasks.map(cloneTask);

		const dbStorage = this.getDbStorage();
		if (!dbStorage) {
			return;
		}

		try {
			dbStorage.setItem(this.storageKey, JSON.stringify(tasks));
		} catch {
			// Gracefully fall back to memory storage when dbStorage fails.
		}
	}

	private saveNativeTasks(documentStore: DocumentStore<Task>, tasks: Task[]): void {
		const nextById = new Map(tasks.map((task) => [task.id, task]));
		const nextBaseline = new Map<string, DocumentRecord<Task>>();
		for (const task of tasks) {
			const baseline = this.nativeTaskBaseline.get(task.id);
			if (baseline !== undefined && this.tasksEqual(baseline.data, task)) {
				nextBaseline.set(task.id, {
					_id: baseline._id,
					...(baseline._rev === undefined ? {} : { _rev: baseline._rev }),
					data: cloneTask(task),
				});
				continue;
			}

			const result = documentStore.write({
				_id: this.getTaskDocumentId(task.id),
				...(baseline?._rev === undefined ? {} : { _rev: baseline._rev }),
				data: cloneTask(task),
			});
			if (result.status !== 'ok') {
				throw new TaskDocumentWriteError(result);
			}
			nextBaseline.set(task.id, {
				_id: this.getTaskDocumentId(task.id),
				...(result.rev === undefined ? {} : { _rev: result.rev }),
				data: cloneTask(task),
			});
		}

		for (const [taskId, baseline] of this.nativeTaskBaseline) {
			if (nextById.has(taskId)) {
				continue;
			}
			const result = documentStore.remove({
				_id: baseline._id,
				...(baseline._rev === undefined ? {} : { _rev: baseline._rev }),
			});
			if (result.status !== 'ok') {
				throw new TaskDocumentWriteError(result);
			}
		}

		this.nativeTaskBaseline = nextBaseline;
	}

	private tasksEqual(first: Task, second: Task): boolean {
		return JSON.stringify(first) === JSON.stringify(second);
	}

}

export const taskService = new TaskService();

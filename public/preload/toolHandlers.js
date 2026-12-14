// Pure logic for MCP tool handlers, parameterized by a dbStorage adapter.
// No `window`/`utools` access here — keeps it unit-testable.
const { parseCollection, parseStoredArray } = require('./toolStorage');

// 统一存储键定义。与 src/services/storageKeys.ts 中的 STORAGE_KEYS 保持一致；
// toolHandlers.test.ts 断言四者字符串一致以防键名漂移。
const STORAGE_KEYS = {
	TASKS: 'jianyue.tasks',
	SETTINGS: 'jianyue.settings',
	TEMPLATES: 'jianyue.templates',
	UI_STATE: 'jianyue.uiState',
	POMODORO: 'jianyue.pomodoro',
	STICKY_NOTE: 'jianyue.stickyNote',
};

const STORAGE_KEY = STORAGE_KEYS.TASKS;

function readTasksFromDb(dbStorage) {
	return parseCollection(dbStorage.getItem(STORAGE_KEY), STORAGE_KEY);
}

function writeTasksToDb(dbStorage, tasks) {
	try {
		dbStorage.setItem(STORAGE_KEY, JSON.stringify(tasks));
	} catch (e) {
		throw new Error('写入任务数据失败: ' + (e.message || String(e)));
	}
}

function generateId() {
	const timestamp = Date.now().toString(36);
	const random = Math.random().toString(36).slice(2, 10);
	return timestamp + '-' + random;
}

function findTaskById(tasks, id) {
	return tasks.find(function (t) { return t.id === id }) || null;
}

function hasOwn(value, key) {
	return !!value && Object.prototype.hasOwnProperty.call(value, key);
}

function omitOptionalNulls(params, fieldNames) {
	const normalized = params && typeof params === 'object' && !Array.isArray(params)
		? Object.assign(Object.create(null), params)
		: {};
	fieldNames.forEach(function (fieldName) {
		if (normalized[fieldName] === null) delete normalized[fieldName];
	});
	return normalized;
}

function isTaskPriority(value) {
	return value === 'low' || value === 'medium' || value === 'high' || value === 'urgent';
}

function isTaskStatus(value) {
	return value === 'todo' || value === 'doing' || value === 'done';
}

function getDirectChildren(tasks, parentTaskId) {
	return tasks.filter(function (t) { return t.parentTaskId === parentTaskId });
}

function getTaskPath(tasks, taskId, byId) {
	const lookup = byId ? id => byId.get(id) : id => findTaskById(tasks, id);
	const path = [];
	const visited = new Set();
	let current = lookup(taskId);
	while (current && !visited.has(current.id)) {
		visited.add(current.id);
		path.unshift(current);
		current = current.parentTaskId ? lookup(current.parentTaskId) : null;
	}
	return path;
}

function getDescendantIds(tasks, taskId) {
	const ids = new Set();
	let changed = true;
	while (changed) {
		changed = false;
		for (const task of tasks) {
			if (task.id === taskId || ids.has(task.id)) continue;
			if (task.parentTaskId === taskId || ids.has(task.parentTaskId)) {
				ids.add(task.id);
				changed = true;
			}
		}
	}
	return ids;
}

function getSubtreeIds(tasks, taskId) {
	return new Set([taskId, ...getDescendantIds(tasks, taskId)]);
}

function appendRepeatedSubtree(tasks, source, next, now) {
	const descendants = getDescendantIds(tasks, source.id);
	const originals = tasks.filter(function (task) { return descendants.has(task.id); });
	const idMap = Object.create(null);
	idMap[source.id] = next.id;
	for (const original of originals) idMap[original.id] = generateId();
	const shift = (getTaskDeadline(next) ?? now) - (getTaskDeadline(source) ?? now);
	const dayShift = localDayNumber(getTaskDeadline(next) ?? now) - localDayNumber(getTaskDeadline(source) ?? now);
	const mapOrder = function (task) {
		return Array.isArray(task.childOrder) ? task.childOrder.map(function (id) { return idMap[id]; }).filter(Boolean) : undefined;
	};
	const rootOrder = mapOrder(source);
	if (rootOrder) next.childOrder = rootOrder;
	tasks.push(next);
	for (const original of originals) {
		const cloned = Object.assign({}, original, {
			id: idMap[original.id], parentTaskId: idMap[original.parentTaskId], status: 'todo',
			tags: (original.tags || []).slice(), subtasks: [], createdAt: now, updatedAt: now,
		});
		const childOrder = mapOrder(original);
		if (childOrder) cloned.childOrder = childOrder;
		for (const key of ['dueDate', 'dueStart', 'dueEnd']) {
			if (original[key] === undefined) continue;
			cloned[key] = original.allDay ? shiftLocalDays(original[key], dayShift) : original[key] + shift;
		}
		delete cloned.completedAt;
		delete cloned.remindedAt;
		delete cloned.snoozedUntil;
		delete cloned.archivedAt;
		delete cloned.repeat;
		tasks.push(cloned);
	}
}

function promoteAncestors(tasks, task) {
	const reopened = [];
	const visited = new Set([task.id]);
	let parentId = task.parentTaskId;
	while (parentId && !visited.has(parentId)) {
		visited.add(parentId);
		const parent = findTaskById(tasks, parentId);
		if (!parent) break;
		if (parent.status === 'done' || (parent.status === 'todo' && task.status === 'doing')) {
			if (parent.status === 'done') reopened.push(parent.id);
			parent.status = 'doing';
			parent.updatedAt = Date.now();
			delete parent.completedAt;
		}
		parentId = parent.parentTaskId;
	}
	return reopened;
}

function assertRepeatCompatible(tasks, task) {
	const ancestors = task.parentTaskId ? getTaskPath(tasks, task.parentTaskId) : [];
	const repeatsAbove = ancestors.some(ancestor => !!ancestor.repeat);
	if (!task.repeat && !repeatsAbove) return;
	const descendants = getDescendantIds(tasks, task.id);
	const repeatsBelow = tasks.some(candidate => descendants.has(candidate.id) && !!candidate.repeat);
	if ((task.repeat && repeatsAbove) || repeatsBelow) {
		throw new Error('同一路径上的父子任务不能同时设置重复规则');
	}
}

function assertValidParentTask(tasks, parentTaskId, selfTaskId) {
	if (parentTaskId === undefined || parentTaskId === null) return undefined;
	if (typeof parentTaskId !== 'string' || !parentTaskId.trim()) {
		throw new Error('parent_task_id 必须为非空字符串或 null');
	}
	if (selfTaskId && parentTaskId === selfTaskId) {
		throw new Error('任务不能设置自己为父任务');
	}
	const parent = findTaskById(tasks, parentTaskId);
	if (!parent) throw new Error('未找到父任务: ' + parentTaskId);
	if (selfTaskId) {
		let current = parent;
		const visited = new Set();
		while (current) {
			if (current.id === selfTaskId) throw new Error('任务层级不能形成循环');
			if (!current.parentTaskId || visited.has(current.id)) break;
			visited.add(current.id);
			current = findTaskById(tasks, current.parentTaskId);
		}
	}
	const parentPath = getTaskPath(tasks, parentTaskId);
	if (parentPath[0] && parentPath[0].parentTaskId) throw new Error('父任务层级待整理，不能继续新增下级任务');
	const parentLevel = parentPath.length;
	let subtreeHeight = 1;
	if (selfTaskId) {
		for (const id of getDescendantIds(tasks, selfTaskId)) {
			const path = getTaskPath(tasks, id);
			const index = path.findIndex(function (task) { return task.id === selfTaskId; });
			if (index >= 0) subtreeHeight = Math.max(subtreeHeight, path.length - index);
		}
	}
	if (parentLevel + subtreeHeight > 3) throw new Error('最多三级任务，不能继续嵌套');
	return parentTaskId;
}

function getTaskStart(task) {
	return task.dueStart !== undefined ? task.dueStart : task.dueDate;
}

// 单点截止时间：优先 dueEnd；回退 dueStart；再回退旧 dueDate。
// All consumers that need the “截止时间” should use this instead of getTaskStart.
function getTaskDeadline(task) {
	const end = task.dueEnd ?? task.dueStart ?? task.dueDate;
	return task.allDay && end !== undefined ? new Date(end).setHours(23, 59, 59, 999) : end;
}

// 将任意两个端点归一化为合法任务时间字段：
//   - 都为空：返回 {}（不写入字段）
//   - 仅一个有值（或两者相等）：作为单点截止，只返回 dueEnd
//   - 两个不同值：按时间升序返回 {dueStart: min, dueEnd: max}
// 调用方按字段是否存在再写入对象，避免 dueStart: undefined 这类副作用。
function normalizeDateRange(start, end) {
	if (start === undefined && end === undefined) return {};
	if (start === undefined) return { dueEnd: end };
	if (end === undefined) return { dueEnd: start };
	if (start === end) return { dueEnd: start };
	return start < end ? { dueStart: start, dueEnd: end } : { dueStart: end, dueEnd: start };
}

function toTaskListOutput(t, subtasks) {
	return {
		id: t.id,
		title: t.title,
		status: t.status,
		priority: t.priority,
		due_start: formatDate(getTaskStart(t)),
		due_end: formatDate(getTaskDeadline(t)),
		all_day: t.allDay === true,
		due_date: formatDate(getTaskDeadline(t)),
		tags: t.tags || [],
		group: t.group || '',
		description: t.description || '',
		parent_task_id: t.parentTaskId,
		subtasks: subtasks || [],
		archived: t.archivedAt !== undefined,
	};
}

function toChildOutput(t) {
	return {
		id: t.id,
		title: t.title,
		status: t.status,
		priority: t.priority,
		due_start: formatDate(getTaskStart(t)),
		due_end: formatDate(getTaskDeadline(t)),
		all_day: t.allDay === true,
	};
}

function formatDate(ts) {
	if (!Number.isFinite(ts)) return undefined;
	const date = new Date(ts);
	return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function parseDate(iso) {
	if (typeof iso === 'number') return Number.isFinite(new Date(iso).getTime()) ? iso : undefined;
	if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:$|[T ])/i.test(iso)) return undefined;
	if (parseAllDayDate(iso.slice(0, 10)) === undefined) return undefined;
	const ts = new Date(iso).getTime();
	return Number.isNaN(ts) ? undefined : ts;
}

function parseAllDayDate(value) {
	if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
	const parts = value.split('-').map(Number);
	const date = new Date(value + 'T00:00:00');
	return date.getFullYear() === parts[0] && date.getMonth() === parts[1] - 1 && date.getDate() === parts[2]
		? date.getTime() : undefined;
}

function parseTaskTime(value, allDay) {
	return allDay ? parseAllDayDate(value) : parseDate(value);
}

function applyTaskSchedule(task, params) {
	const previousDeadline = getTaskDeadline(task);
	const hasStart = hasOwn(params, 'due_start');
	const hasEnd = hasOwn(params, 'due_end');
	const hasAllDay = hasOwn(params, 'all_day');
	const hasDate = hasOwn(params, 'due_date');
	const allDay = hasAllDay ? params.all_day === true : task.allDay === true;
	if (hasAllDay && typeof params.all_day !== 'boolean' && params.all_day !== null) {
		throw new Error('all_day 必须是布尔值或 null');
	}
	if (hasAllDay) {
		if (params.all_day === null) delete task.allDay;
		else task.allDay = params.all_day;
	}

	// 收集用户期望的新端点；null 视为清除对应字段
	let nextStart;
	let nextEnd;
	if (hasStart) {
		if (params.due_start === null) nextStart = undefined;
		else {
			const s = parseTaskTime(params.due_start, allDay);
			if (s === undefined) throw new Error('due_start 不是合法日期');
			nextStart = s;
		}
	} else {
		nextStart = task.dueStart;
	}
	if (hasEnd) {
		if (params.due_end === null) nextEnd = undefined;
		else {
			const e = parseTaskTime(params.due_end, allDay);
			if (e === undefined) throw new Error('due_end 不是合法日期');
			nextEnd = e;
		}
	} else if (hasDate) {
		// 旧 due_date 仍支持单点截止；解析失败不能清除已有日期。
		if (params.due_date === null) {
			nextEnd = undefined;
		} else {
			const e = parseDate(params.due_date);
			if (e === undefined) throw new Error('due_date 不是合法日期');
			nextEnd = e;
		}
	} else {
		nextEnd = task.dueEnd !== undefined ? task.dueEnd : task.dueDate;
	}

	// 清空旧字段后归一化重写，使倒序自动升序、单点只保留 dueEnd、清除时整体清空
	delete task.dueStart;
	delete task.dueEnd;
	delete task.dueDate;
	const range = normalizeDateRange(nextStart, nextEnd);
	if (allDay && range.dueEnd !== undefined) {
		range.dueEnd = new Date(range.dueEnd).setHours(23, 59, 59, 999);
		if (range.dueStart !== undefined) {
			range.dueStart = startOfToday(range.dueStart);
			if (range.dueStart === startOfToday(range.dueEnd)) delete range.dueStart;
		}
	}
	if (range.dueStart !== undefined) task.dueStart = range.dueStart;
	if (range.dueEnd !== undefined) task.dueEnd = range.dueEnd;

	if (previousDeadline !== getTaskDeadline(task)) {
		delete task.remindedAt;
		delete task.snoozedUntil;
	}
}

function createTaskHandler(dbStorage, params) {
	params = omitOptionalNulls(params, [
		'priority', 'parent_task_id', 'due_start', 'due_end', 'due_date', 'all_day',
		'tags', 'group', 'description', 'reminder_offset', 'repeat',
	]);
	const title = params && params.title;
	if (!title || typeof title !== 'string' || !title.trim()) {
		throw new Error('任务标题不能为空');
	}

	const now = Date.now();
	const repeat = normalizeRepeatRule(params.repeat);
	const tasks = readTasksFromDb(dbStorage);
	const parentTaskId = assertValidParentTask(tasks, params.parent_task_id);
	const parent = parentTaskId ? findTaskById(tasks, parentTaskId) : null;
	const task = {
		id: generateId(),
		title: title.trim(),
		status: 'todo',
		priority: isTaskPriority(params.priority) ? params.priority : (parent && parent.priority) || 'medium',
		tags: Array.isArray(params.tags) ? params.tags : (parent && Array.isArray(parent.tags) ? parent.tags.slice() : []),
		group: typeof params.group === 'string' ? params.group.trim() : (parent && parent.group) || '',
		description: typeof params.description === 'string' ? params.description : '',
		subtasks: [],
		visible: true,
		createdAt: now,
		updatedAt: now,
	};

	applyTaskSchedule(task, params);
	const reminderOffset = normalizeReminderOffset(params.reminder_offset);
	if (reminderOffset !== undefined && task.dueEnd === undefined) throw new Error('设置提醒需要先有截止日期');
	if (parentTaskId !== undefined) task.parentTaskId = parentTaskId;
	if (reminderOffset !== undefined) task.reminderOffset = reminderOffset;
	if (repeat !== undefined) task.repeat = repeat;
	validateTaskTiming(task);
	assertRepeatCompatible(tasks, task);

	tasks.push(task);
	const reopened = task.parentTaskId ? promoteAncestors(tasks, task) : [];
	writeTasksToDb(dbStorage, tasks);

	return Object.assign({ id: task.id, title: task.title, status: task.status, parent_task_id: task.parentTaskId },
		reopened.length ? { reopened_ancestor_ids: reopened } : {});
}

function listTasksHandler(dbStorage, params) {
	let tasks = readTasksFromDb(dbStorage).filter(function (task) { return task.archivedAt === undefined; });
	const p = params || {};

	if (p.status) {
		tasks = tasks.filter(function (t) { return t.status === p.status });
	}
	if (p.priority) {
		tasks = tasks.filter(function (t) { return t.priority === p.priority });
	}
	if (p.tag) {
		tasks = tasks.filter(function (t) { return Array.isArray(t.tags) && t.tags.indexOf(p.tag) !== -1 });
	}
	if (p.keyword) {
		const kw = String(p.keyword).toLowerCase();
		tasks = tasks.filter(function (t) {
			const title = String(t.title || '').toLowerCase();
			const desc = String(t.description || '').toLowerCase();
			return title.indexOf(kw) !== -1 || desc.indexOf(kw) !== -1;
		});
	}

	const limit = typeof p.limit === 'number' && p.limit > 0 ? p.limit : 20;
	const sliced = tasks.slice(0, limit);

	const result = sliced.map(toTaskListOutput);

	return { tasks: result, total: tasks.length };
}

function completeTaskHandler(dbStorage, params) {
	const taskId = params && params.task_id;
	if (!taskId) {
		throw new Error('task_id 不能为空');
	}

	const tasks = readTasksFromDb(dbStorage);
	const task = findTaskById(tasks, taskId);
	if (!task) {
		throw new Error('未找到任务: ' + taskId);
	}
	if ([...getDescendantIds(tasks, taskId)].some(function (id) {
		const descendant = findTaskById(tasks, id);
		return descendant && descendant.status !== 'done';
	})) throw new Error('仍有未完成子任务，不能完成任务');

	const now = Date.now();
	const previousStatus = task.status;
	task.status = 'done';
	task.updatedAt = now;
	if (previousStatus !== 'done') task.completedAt = now;

	// 重复任务：标记完成后自动生成下一实例（参照 src/services/repeatService 口径）
	if (task.repeat && shouldSpawnNextPure(task)) {
		const next = buildNextInstancePure(task);
		// 更新原任务 generatedCount
		task.repeat = next.repeat;
		appendRepeatedSubtree(tasks, task, next, now);
	}

	writeTasksToDb(dbStorage, tasks);

	return { id: task.id, title: task.title, status: task.status };
}

function updateTaskHandler(dbStorage, params) {
	params = omitOptionalNulls(params, ['title', 'status', 'priority', 'tags', 'group', 'description', 'due_date', 'archived', 'detach_from_parent']);
	const taskId = params && params.task_id;
	if (!taskId) {
		throw new Error('task_id 不能为空');
	}

	const tasks = readTasksFromDb(dbStorage);
	const task = findTaskById(tasks, taskId);
	if (!task) {
		throw new Error('未找到任务: ' + taskId);
	}

	const previousStatus = task.status;
	const previousParentTaskId = task.parentTaskId;
	if (params.title !== undefined) {
		if (typeof params.title !== 'string' || !params.title.trim()) throw new Error('任务标题不能为空');
		task.title = params.title.trim();
	}
	if (params.status !== undefined) {
		if (!isTaskStatus(params.status)) throw new Error('任务状态无效');
		if (params.status === 'done' && [...getDescendantIds(tasks, task.id)].some(function (id) {
			const descendant = findTaskById(tasks, id);
			return descendant && descendant.status !== 'done';
		})) throw new Error('仍有未完成子任务，不能完成任务');
		task.status = params.status;
	}
	if (params.priority !== undefined) {
		if (!isTaskPriority(params.priority)) throw new Error('任务优先级无效');
		task.priority = params.priority;
	}
	if (params.tags !== undefined) {
		if (!Array.isArray(params.tags) || params.tags.some(function (tag) { return typeof tag !== 'string' })) {
			throw new Error('tags 必须为字符串数组');
		}
		task.tags = params.tags.slice();
	}
	if (params.group !== undefined) {
		if (typeof params.group !== 'string') throw new Error('group 必须是字符串');
		task.group = params.group.trim();
	}
	if (params.description !== undefined) task.description = params.description;
	if (params.detach_from_parent !== undefined && typeof params.detach_from_parent !== 'boolean') {
		throw new Error('detach_from_parent 必须是布尔值');
	}
	if (params.detach_from_parent === true && hasOwn(params, 'parent_task_id')) {
		throw new Error('不能同时设置 parent_task_id 与 detach_from_parent');
	}
	if (params.detach_from_parent === true) {
		delete task.parentTaskId;
	} else if (hasOwn(params, 'parent_task_id')) {
		const parentTaskId = assertValidParentTask(tasks, params.parent_task_id, task.id);
		if (parentTaskId === undefined) delete task.parentTaskId;
		else task.parentTaskId = parentTaskId;
	}
	applyTaskSchedule(task, params);
	if (hasOwn(params, 'reminder_offset')) {
		const offset = normalizeReminderOffset(params.reminder_offset);
		if (offset !== undefined && getTaskDeadline(task) === undefined) {
			throw new Error('设置提醒需要先有截止日期');
		}
		if (task.reminderOffset !== offset) {
			delete task.remindedAt;
			delete task.snoozedUntil;
		}
		if (offset === undefined) {
			delete task.reminderOffset;
		} else {
			task.reminderOffset = offset;
		}
	}
	if (hasOwn(params, 'repeat')) {
		const rule = normalizeRepeatRule(params.repeat);
		if (rule === undefined) {
			delete task.repeat;
		} else {
			task.repeat = rule;
		}
	}
	validateTaskTiming(task);
	if (hasOwn(params, 'repeat') || task.parentTaskId !== previousParentTaskId) assertRepeatCompatible(tasks, task);
	if (hasOwn(params, 'archived')) {
		if (params.archived === true) task.archivedAt = Date.now();
		else if (params.archived === false || params.archived === null) delete task.archivedAt;
		else throw new Error('archived 必须是布尔值或 null');
		for (const id of getDescendantIds(tasks, task.id)) {
			const child = findTaskById(tasks, id);
			if (!child) continue;
			if (params.archived === true) child.archivedAt = task.archivedAt;
			else delete child.archivedAt;
			child.updatedAt = Date.now();
		}
	}

	const now = Date.now();
	task.updatedAt = now;
	if (previousStatus !== 'done' && task.status === 'done') task.completedAt = now;
	if (previousStatus === 'done' && task.status !== 'done') delete task.completedAt;
	if (previousStatus !== 'done' && task.status === 'done' && task.repeat && shouldSpawnNextPure(task)) {
		const next = buildNextInstancePure(task);
		task.repeat = next.repeat;
		appendRepeatedSubtree(tasks, task, next, now);
	}
	const reopened = task.status !== 'done' && (task.status !== previousStatus || task.parentTaskId !== previousParentTaskId)
		? promoteAncestors(tasks, task) : [];
	writeTasksToDb(dbStorage, tasks);

	return Object.assign({ id: task.id, title: task.title, status: task.status, parent_task_id: task.parentTaskId },
		reopened.length ? { reopened_ancestor_ids: reopened } : {});
}

function deleteTaskHandler(dbStorage, params) {
	const taskId = params && params.task_id;
	if (!taskId) {
		throw new Error('task_id 不能为空');
	}

	const tasks = readTasksFromDb(dbStorage);
	const index = tasks.findIndex(function (t) { return t.id === taskId });
	if (index === -1) {
		throw new Error('未找到任务: ' + taskId);
	}

	const deletedIds = getSubtreeIds(tasks, taskId);
	const next = tasks.filter(function (t) { return !deletedIds.has(t.id); });
	writeTasksToDb(dbStorage, next);

	return { deleted: true };
}

// ── Subtask handlers ──────────────────────────────────────────────────

function addSubtaskHandler(dbStorage, params) {
	const taskId = params && params.task_id;
	if (!taskId) throw new Error('task_id 不能为空');
	const title = params && typeof params.title === 'string' ? params.title.trim() : '';
	if (!title) throw new Error('子任务标题不能为空');

	const tasks = readTasksFromDb(dbStorage);
	const task = findTaskById(tasks, taskId);
	if (!task) throw new Error('未找到任务: ' + taskId);
	assertValidParentTask(tasks, task.id);

	const now = Date.now();
	const subtask = {
		id: generateId(),
		title: title,
		status: 'todo',
		priority: task.priority || 'medium',
		tags: Array.isArray(task.tags) ? task.tags.slice() : [],
		group: typeof task.group === 'string' ? task.group : '',
		description: '',
		subtasks: [],
		parentTaskId: task.id,
		visible: true,
		createdAt: now,
		updatedAt: now,
	};
	tasks.push(subtask);
	const reopened = promoteAncestors(tasks, subtask);
	task.updatedAt = now;
	writeTasksToDb(dbStorage, tasks);

	return Object.assign({ task_id: task.id, subtask_id: subtask.id, title: subtask.title, completed: false, status: subtask.status, priority: subtask.priority, parent_task_id: task.id },
		reopened.length ? { reopened_ancestor_ids: reopened } : {});
}

function updateSubtaskHandler(dbStorage, params) {
	const taskId = params && params.task_id;
	const subtaskId = params && params.subtask_id;
	if (!taskId) throw new Error('task_id 不能为空');
	if (!subtaskId) throw new Error('subtask_id 不能为空');

	const hasCompleted = params && Object.prototype.hasOwnProperty.call(params, 'completed');
	const hasTitle = params && Object.prototype.hasOwnProperty.call(params, 'title');
	const hasStatus = hasOwn(params, 'status');
	const hasPriority = hasOwn(params, 'priority');
	const hasDueDate = hasOwn(params, 'due_date');
	const hasTags = hasOwn(params, 'tags');
	const hasGroup = hasOwn(params, 'group');
	const hasDescription = hasOwn(params, 'description');
	if (!hasCompleted && !hasTitle && !hasStatus && !hasPriority && !hasDueDate && !hasTags && !hasGroup && !hasDescription) {
		throw new Error('至少需要提供 completed、title、status、priority、due_date、tags、group 或 description 之一');
	}
	if (hasTitle && (typeof params.title !== 'string' || !params.title.trim())) {
		throw new Error('子任务标题不能为空');
	}
	if (hasStatus && !isTaskStatus(params.status)) throw new Error('status 必须是 todo/doing/done 之一');
	if (hasPriority && !isTaskPriority(params.priority)) throw new Error('priority 必须是 low/medium/high/urgent 之一');

	const tasks = readTasksFromDb(dbStorage);
	const task = findTaskById(tasks, taskId);
	if (!task) throw new Error('未找到任务: ' + taskId);
	const subtask = tasks.find(function (t) { return t.id === subtaskId && t.parentTaskId === taskId }) || null;
	if (!subtask) throw new Error('未找到子任务: ' + subtaskId);

	const previousStatus = subtask.status;
	if ((hasCompleted && Boolean(params.completed)) || (hasStatus && params.status === 'done')) {
		if ([...getDescendantIds(tasks, subtask.id)].some(function (id) {
			const child = findTaskById(tasks, id);
			return child && child.status !== 'done';
		})) throw new Error('仍有未完成子任务，不能完成任务');
	}
	if (hasCompleted) subtask.status = Boolean(params.completed) ? 'done' : 'todo';
	if (hasStatus) subtask.status = params.status;
	if (hasTitle) subtask.title = params.title.trim();
	if (hasPriority) subtask.priority = params.priority;
	if (hasDueDate) {
		const parsed = parseDate(params.due_date);
		if (parsed !== undefined) subtask.dueDate = parsed;
		else delete subtask.dueDate;
	}
	if (hasTags) subtask.tags = Array.isArray(params.tags) ? params.tags : [];
	if (hasGroup) subtask.group = typeof params.group === 'string' ? params.group.trim() : '';
	if (hasDescription) subtask.description = typeof params.description === 'string' ? params.description : '';
	const now = Date.now();
	subtask.updatedAt = now;
	if (previousStatus !== 'done' && subtask.status === 'done') subtask.completedAt = now;
	if (previousStatus === 'done' && subtask.status !== 'done') delete subtask.completedAt;
	task.updatedAt = subtask.updatedAt;
	if (subtask.status !== 'done' && subtask.status !== previousStatus) promoteAncestors(tasks, subtask);
	writeTasksToDb(dbStorage, tasks);

	return { task_id: task.id, subtask_id: subtask.id, completed: subtask.status === 'done', status: subtask.status, priority: subtask.priority, title: subtask.title, parent_task_id: task.id };
}

function deleteSubtaskHandler(dbStorage, params) {
	const taskId = params && params.task_id;
	const subtaskId = params && params.subtask_id;
	if (!taskId) throw new Error('task_id 不能为空');
	if (!subtaskId) throw new Error('subtask_id 不能为空');

	const tasks = readTasksFromDb(dbStorage);
	const task = findTaskById(tasks, taskId);
	if (!task) throw new Error('未找到任务: ' + taskId);
	if (!tasks.some(function (candidate) { return candidate.id === subtaskId && candidate.parentTaskId === taskId; })) {
		throw new Error('未找到子任务: ' + subtaskId);
	}
	const before = tasks.length;
	const deletedIds = getSubtreeIds(tasks, subtaskId);
	const next = tasks.filter(function (t) { return !deletedIds.has(t.id); });
	if (next.length === before) throw new Error('未找到子任务: ' + subtaskId);
	task.updatedAt = Date.now();
	writeTasksToDb(dbStorage, next);

	return { deleted: true };
}

// ── Search handler (extended filter + sort + paginate) ────────────────

function asArray(value) {
	if (Array.isArray(value)) return value;
	if (value === undefined || value === null) return [];
	return [value];
}

function searchTasksHandler(dbStorage, params) {
	const p = omitOptionalNulls(params, [
		'keyword', 'status', 'priority', 'tags', 'tag_match_mode', 'group', 'parent_task_id',
		'root_only', 'archived', 'due_after', 'due_before', 'include_no_due', 'show_completed',
		'sort_by', 'sort_order', 'limit', 'offset',
	]);
	const allTasks = readTasksFromDb(dbStorage);
	let tasks = allTasks;
	if (p.archived === true) tasks = tasks.filter(function (t) { return t.archivedAt !== undefined; });
	else tasks = tasks.filter(function (t) { return t.archivedAt === undefined; });
	if (typeof p.parent_task_id === 'string') tasks = tasks.filter(function (t) { return t.parentTaskId === p.parent_task_id; });
	if (p.root_only === true) tasks = tasks.filter(function (t) { return !t.parentTaskId; });

	const statusFilter = asArray(p.status);
	if (statusFilter.length) {
		tasks = tasks.filter(function (t) { return statusFilter.indexOf(t.status) !== -1 });
	}
	const priorityFilter = asArray(p.priority);
	if (priorityFilter.length) {
		tasks = tasks.filter(function (t) { return priorityFilter.indexOf(t.priority) !== -1 });
	}
	if (p.show_completed === false) {
		tasks = tasks.filter(function (t) { return t.status !== 'done' });
	}
	if (p.group !== undefined) {
		tasks = tasks.filter(function (t) { return t.group === p.group });
	}
	const tagFilter = asArray(p.tags);
	if (tagFilter.length) {
		const mode = p.tag_match_mode === 'all' ? 'all' : 'any';
		tasks = tasks.filter(function (t) {
			const tags = t.tags || [];
			if (mode === 'all') {
				return tagFilter.every(function (tag) { return tags.indexOf(tag) !== -1 });
			}
			return tagFilter.some(function (tag) { return tags.indexOf(tag) !== -1 });
		});
	}
	if (p.keyword) {
		const kw = String(p.keyword).toLowerCase();
		tasks = tasks.filter(function (t) {
			return String(t.title || '').toLowerCase().indexOf(kw) !== -1
				|| String(t.description || '').toLowerCase().indexOf(kw) !== -1;
		});
	}
	const dueAfter = parseDate(p.due_after);
	const dueBefore = parseDate(p.due_before);
	if (p.due_after !== undefined && dueAfter === undefined) throw new Error('due_after 不是合法日期');
	if (p.due_before !== undefined && dueBefore === undefined) throw new Error('due_before 不是合法日期');
	if (dueAfter !== undefined && dueBefore !== undefined && dueAfter > dueBefore) throw new Error('due_after 不能晚于 due_before');
	const hasDateFilter = dueAfter !== undefined || dueBefore !== undefined;
	if (hasDateFilter) {
		const includeNoDue = p.include_no_due === true;
		tasks = tasks.filter(function (t) {
			const deadline = getTaskDeadline(t);
			const first = getTaskStart(t) ?? deadline;
			const start = t.allDay && first !== undefined ? startOfToday(first) : first;
			const end = deadline;
			if (start === undefined) return includeNoDue;
			if (dueAfter !== undefined && (end === undefined || end < dueAfter)) return false;
			if (dueBefore !== undefined && start > dueBefore) return false;
			return true;
		});
	}

	const sortBy = p.sort_by === 'priority' || p.sort_by === 'dueDate' || p.sort_by === 'createdAt' || p.sort_by === 'updatedAt'
		? p.sort_by : 'createdAt';
	const order = p.sort_order === 'asc' ? 'asc' : 'desc';
	const priorityRank = { urgent: 4, high: 3, medium: 2, low: 1 };
	tasks = tasks.slice().sort(function (a, b) {
		let av = a[sortBy];
		let bv = b[sortBy];
		if (sortBy === 'priority') {
			av = priorityRank[a.priority] || 0;
			bv = priorityRank[b.priority] || 0;
		} else if (sortBy === 'dueDate') {
			av = getTaskDeadline(a) === undefined ? Infinity : getTaskDeadline(a);
			bv = getTaskDeadline(b) === undefined ? Infinity : getTaskDeadline(b);
		}
		if (av === bv) return 0;
		return order === 'asc' ? (av < bv ? -1 : 1) : (av > bv ? -1 : 1);
	});

	const total = tasks.length;
	const limit = typeof p.limit === 'number' && p.limit > 0 ? p.limit : 50;
	const offset = typeof p.offset === 'number' && p.offset >= 0 ? p.offset : 0;
	const sliced = tasks.slice(offset, offset + limit);

	const childTasksByParentId = Object.create(null);
	allTasks.forEach(function (task) {
		if (task.archivedAt === undefined && p.archived === true) return;
		if (task.archivedAt !== undefined && p.archived !== true) return;
		if (!task.parentTaskId) return;
		if (!childTasksByParentId[task.parentTaskId]) childTasksByParentId[task.parentTaskId] = [];
		childTasksByParentId[task.parentTaskId].push(toChildOutput(task));
	});

	const byId = new Map(allTasks.map(task => [task.id, task]));
	const result = sliced.map(function (task) {
		const path = getTaskPath(allTasks, task.id, byId).map(function (item) { return { id: item.id, title: item.title }; });
		return Object.assign(toTaskListOutput(task, childTasksByParentId[task.id] || []), {
			level: path.length,
			path: path,
		});
	});

	return { tasks: result, total: total, limit: limit, offset: offset };
}

// ── Overview handler ──────────────────────────────────────────────────

function startOfToday(now, offsetDays = 0) {
	const d = new Date(now);
	d.setHours(0, 0, 0, 0);
	if (offsetDays) d.setDate(d.getDate() + offsetDays);
	return d.getTime();
}

function taskOverviewHandler(dbStorage, params) {
	const p = omitOptionalNulls(params, ['group']);
	let tasks = readTasksFromDb(dbStorage).filter(function (task) { return task.archivedAt === undefined; });
	if (p.group !== undefined) {
		tasks = tasks.filter(function (t) { return t.group === p.group });
	}
	const now = Date.now();
	const todayStart = startOfToday(now);
	const todayEnd = startOfToday(now, 1) - 1;

	const byStatus = { todo: 0, doing: 0, done: 0 };
	const byPriority = { low: 0, medium: 0, high: 0, urgent: 0 };
	let overdue = 0;
	let dueToday = 0;
	let noDueDate = 0;

	tasks.forEach(function (t) {
		if (byStatus[t.status] !== undefined) byStatus[t.status]++;
		if (byPriority[t.priority] !== undefined) byPriority[t.priority]++;
		const deadline = getTaskDeadline(t);
		if (deadline === undefined) {
			noDueDate++;
		} else {
			if (deadline >= todayStart && deadline <= todayEnd) dueToday++;
			if (deadline < todayStart && t.status !== 'done') overdue++;
		}
	});

	return {
		total: tasks.length,
		byStatus: byStatus,
		byPriority: byPriority,
		overdue: overdue,
		dueToday: dueToday,
		noDueDate: noDueDate,
		tags: countValues(tasks.reduce(function (all, task) { return all.concat(task.tags || []); }, [])),
		groups: countValues(tasks.map(function (task) { return task.group || ''; })),
	};
}

// ── Tags & groups enumeration ─────────────────────────────────────────

function listTagsHandler(dbStorage) {
	const tasks = readTasksFromDb(dbStorage);
	const counts = {};
	tasks.forEach(function (t) {
		(t.tags || []).forEach(function (tag) {
			if (typeof tag !== 'string' || !tag) return;
			counts[tag] = (counts[tag] || 0) + 1;
		});
	});
	const tags = Object.keys(counts).map(function (name) {
		return { name: name, count: counts[name] };
	}).sort(function (a, b) {
		return b.count - a.count || a.name.localeCompare(b.name);
	});
	return { tags: tags };
}

function listGroupsHandler(dbStorage) {
	const tasks = readTasksFromDb(dbStorage);
	const counts = {};
	tasks.forEach(function (t) {
		const g = t.group;
		if (typeof g !== 'string' || !g) return;
		counts[g] = (counts[g] || 0) + 1;
	});
	const groups = Object.keys(counts).map(function (name) {
		return { name: name, count: counts[name] };
	}).sort(function (a, b) {
		return b.count - a.count || a.name.localeCompare(b.name);
	});
	return { groups: groups };
}

// ── Export / import (dependency-injected for testability) ─────────────

function exportTasksHandler(params, deps) {
	const tasks = deps.readTasks();
	const fileName = (params && typeof params.file_name === 'string' && params.file_name.trim())
		? params.file_name.trim()
		: 'jianyue-tasks-' + Date.now() + '.json';
	const filePath = deps.path.join(deps.downloadsDir, fileName);
	deps.fs.writeFileSync(filePath, JSON.stringify(tasks, null, 2), { encoding: 'utf-8' });
	return { filePath: filePath, count: tasks.length };
}

function importTasksHandler(params, deps) {
	const filePath = params && params.file_path;
	if (!filePath || typeof filePath !== 'string') throw new Error('file_path 不能为空');

	let raw;
	try {
		raw = deps.fs.readFileSync(filePath, { encoding: 'utf-8' });
	} catch (e) {
		throw new Error('读取文件失败: ' + (e && e.message ? e.message : String(e)));
	}

	let imported;
	try {
		imported = JSON.parse(raw);
	} catch (e) {
		throw new Error('文件内容不是合法 JSON');
	}
	if (!Array.isArray(imported)) throw new Error('导入文件格式错误：期望 JSON 数组');

	const existing = deps.readTasks();
	const existingIds = {};
	existing.forEach(function (t) { existingIds[t.id] = true });
	let added = 0;
	let invalid = 0;
	const merged = existing.slice();
	for (const item of imported) {
		if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id) {
			invalid++;
			continue;
		}
		if (existingIds[item.id]) continue;
		merged.push(item);
		existingIds[item.id] = true;
		added++;
	}
	if (added > 0) deps.saveTasks(merged);
	return { added: added, total: merged.length, invalid: invalid };
}

// ── Single task detail ────────────────────────────────────────────────

function getTaskHandler(dbStorage, params) {
	const taskId = params && params.task_id;
	if (!taskId) throw new Error('task_id 不能为空');
	const tasks = readTasksFromDb(dbStorage);
	const task = findTaskById(tasks, taskId);
	if (!task) throw new Error('未找到任务: ' + taskId);
	const path = getTaskPath(tasks, taskId).map(function (item) { return { id: item.id, title: item.title }; });
	const children = getDirectChildren(tasks, task.id);
	return {
		id: task.id,
		level: path.length,
		path: path,
		child_count: children.length,
		child_completed: children.filter(function (child) { return child.status === 'done'; }).length,
		has_children: children.length > 0,
		parent_task_id: task.parentTaskId,
		title: task.title,
		status: task.status,
		priority: task.priority,
		due_start: formatDate(getTaskStart(task)),
		due_end: formatDate(getTaskDeadline(task)),
		all_day: task.allDay === true,
		due_date: formatDate(getTaskDeadline(task)),
		tags: task.tags || [],
		group: task.group || '',
		description: task.description || '',
		children: children.map(toChildOutput),
		archived: task.archivedAt !== undefined,
		reminder_offset: task.reminderOffset,
		repeat: task.repeat,
		created_at: formatDate(task.createdAt),
		updated_at: formatDate(task.updatedAt),
	};
}

// ── Settings read ─────────────────────────────────────────────────────

const SETTINGS_STORAGE_KEY = STORAGE_KEYS.SETTINGS;
const SETTINGS_DEFAULTS = {
	appearanceMode: 'system',
	accentColor: 'mauve',
	showCompleted: false,
	defaultView: 'list',
	notifyEnabled: true,
	pomodoroMinutes: 40,
};

function normalizePomodoroMinutesSetting(value) {
	if (typeof value !== 'number' || !Number.isFinite(value)) return SETTINGS_DEFAULTS.pomodoroMinutes;
	const minutes = Math.trunc(value);
	return minutes >= 1 && minutes <= 240 ? minutes : SETTINGS_DEFAULTS.pomodoroMinutes;
}

function getSettingsHandler(settingsDb) {
	let parsed;
	try {
		const raw = settingsDb.getItem(SETTINGS_STORAGE_KEY);
		parsed = typeof raw === 'string' ? JSON.parse(raw) : null;
	} catch {
		parsed = null;
	}
	if (!parsed || typeof parsed !== 'object') {
		return Object.assign({}, SETTINGS_DEFAULTS);
	}
	return {
		appearanceMode: parsed.appearanceMode === 'light' || parsed.appearanceMode === 'dark' || parsed.appearanceMode === 'system'
			? parsed.appearanceMode : SETTINGS_DEFAULTS.appearanceMode,
		accentColor: typeof parsed.accentColor === 'string' ? parsed.accentColor : SETTINGS_DEFAULTS.accentColor,
		showCompleted: typeof parsed.showCompleted === 'boolean' ? parsed.showCompleted : SETTINGS_DEFAULTS.showCompleted,
		defaultView: parsed.defaultView === 'list' || parsed.defaultView === 'kanban' || parsed.defaultView === 'eisenhower' || parsed.defaultView === 'calendar'
			? parsed.defaultView : SETTINGS_DEFAULTS.defaultView,
		notifyEnabled: typeof parsed.notifyEnabled === 'boolean' ? parsed.notifyEnabled : SETTINGS_DEFAULTS.notifyEnabled,
		pomodoroMinutes: normalizePomodoroMinutesSetting(parsed.pomodoroMinutes),
	};
}

// ── Markdown render (injected marked) ─────────────────────────────────

function renderMarkdownHandler(params, deps) {
	const markdown = params && params.markdown;
	if (typeof markdown !== 'string') throw new Error('markdown 不能为空');
	if (!deps || typeof deps.render !== 'function') throw new Error('marked 渲染器未注入');
	const html = deps.render(markdown);
	return { html: html };
}

// ── Bulk update ───────────────────────────────────────────────────────

const BULK_UPDATE_MAX = 100;

function bulkUpdateHandler(dbStorage, params) {
	const p = omitOptionalNulls(params, ['status', 'priority', 'group', 'archived']);
	if (!Array.isArray(p.task_ids) || !p.task_ids.length) throw new Error('task_ids 不能为空');
	if (p.task_ids.length > BULK_UPDATE_MAX) {
		throw new Error('单次最多更新 ' + BULK_UPDATE_MAX + ' 个任务');
	}
	if (p.task_ids.some(id => typeof id !== 'string' || !id.trim())) throw new Error('task_ids 必须为非空 ID 列表');
	const ids = [...new Set(p.task_ids)];
	const hasUpdate = p.status !== undefined || p.priority !== undefined || p.group !== undefined || p.archived !== undefined;
	if (!hasUpdate) throw new Error('至少需要提供 status、priority、group 或 archived 之一');
	if (p.status !== undefined && !isTaskStatus(p.status)) throw new Error('任务状态无效');
	if (p.priority !== undefined && !isTaskPriority(p.priority)) throw new Error('任务优先级无效');
	if (p.group !== undefined && typeof p.group !== 'string') throw new Error('group 必须是字符串');
	if (p.archived !== undefined && typeof p.archived !== 'boolean') throw new Error('archived 必须是布尔值');

	const tasks = readTasksFromDb(dbStorage);
	const byId = new Map(tasks.map(task => [task.id, task]));
	const notFound = [];
	const blocked = [];
	const reopenedAncestorIds = new Set();
	const updatedIds = [];
	const now = Date.now();
	// Complete leaves first: completing a repeating leaf can add a new unfinished sibling.
	if (p.status === 'done') ids.sort((a, b) => getTaskPath(tasks, b, byId).length - getTaskPath(tasks, a, byId).length);
	ids.forEach(function (id) {
		const task = byId.get(id);
		if (!task) {
			notFound.push(id);
			return;
		}
		if (p.status === 'done') {
			const descendants = getDescendantIds(tasks, id);
			if (tasks.some(child => descendants.has(child.id) && child.status !== 'done')) {
				blocked.push(id);
				return;
			}
		}
		const previousStatus = task.status;
		if (p.status !== undefined) task.status = p.status;
		if (p.priority !== undefined) task.priority = p.priority;
		if (p.group !== undefined) task.group = p.group.trim();
		if (p.archived === true) task.archivedAt = now;
		if (p.archived === false) delete task.archivedAt;
		task.updatedAt = now;
		if (previousStatus !== 'done' && task.status === 'done') task.completedAt = now;
		if (previousStatus === 'done' && task.status !== 'done') delete task.completedAt;
		if (previousStatus !== 'done' && task.status === 'done' && task.repeat && shouldSpawnNextPure(task)) {
			const next = buildNextInstancePure(task, now);
			task.repeat = next.repeat;
			appendRepeatedSubtree(tasks, task, next, now);
		}
		if (p.status !== undefined && p.status !== 'done' && previousStatus !== p.status) {
			for (const ancestorId of promoteAncestors(tasks, task)) reopenedAncestorIds.add(ancestorId);
		}
		updatedIds.push(id);
	});
	if (p.archived !== undefined) {
		const affected = new Set();
		for (const id of updatedIds) {
			for (const descendantId of getSubtreeIds(tasks, id)) affected.add(descendantId);
		}
		for (const task of tasks) {
			if (!affected.has(task.id)) continue;
			if (p.archived) task.archivedAt = now;
			else delete task.archivedAt;
			task.updatedAt = now;
		}
	}
	if (updatedIds.length) writeTasksToDb(dbStorage, tasks);
	return Object.assign({ updated: updatedIds.length, not_found: notFound },
		blocked.length ? { blocked: blocked } : {},
		reopenedAncestorIds.size ? { reopened_ancestor_ids: [...reopenedAncestorIds] } : {});
}

// ── Notify (injected showNotification, respects settings) ─────────────

function notifyHandler(params, deps) {
	const title = params && params.title;
	if (!title || typeof title !== 'string' || !title.trim()) throw new Error('title 不能为空');
	if (!deps || typeof deps.showNotification !== 'function') throw new Error('showNotification 未注入');
	if (!deps.settingsDb) throw new Error('settingsDb 未注入');

	const settings = getSettingsHandler(deps.settingsDb);
	if (!settings.notifyEnabled) {
		return { notified: false, reason: '通知已关闭' };
	}
	const body = params && typeof params.body === 'string' ? params.body : '';
	deps.showNotification(body ? title.trim() + '：' + body : title.trim(), 'todo');
	return { notified: true };
}

// ── Reminder / repeat / template helpers ──────────────────────────────

const TEMPLATES_STORAGE_KEY = STORAGE_KEYS.TEMPLATES;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MS_PER_WEEK = 7 * MS_PER_DAY;
const MS_PER_MINUTE = 60 * 1000;

function normalizeReminderOffset(value) {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
		throw new Error('reminder_offset 必须为非负数');
	}
	if (!Number.isFinite(new Date(-value * MS_PER_MINUTE).getTime())) throw new Error('reminder_offset 超出日期范围');
	return value;
}

function normalizeRepeatRule(value) {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== 'object') throw new Error('repeat 必须为对象');
	const type = value.type;
	if (type !== 'daily' && type !== 'weekly' && type !== 'monthly' && type !== 'custom') {
		throw new Error('repeat.type 必须是 daily/weekly/monthly/custom 之一');
	}
	const interval = value.interval;
	if (typeof interval !== 'number' || !Number.isFinite(interval) || interval <= 0) {
		throw new Error('repeat.interval 必须为正数');
	}
	const rule = { type: type, interval: interval };
	if (value.repeat_until !== undefined && value.repeat_until !== null) {
		const until = parseDate(value.repeat_until);
		if (until === undefined) throw new Error('repeat.repeat_until 不是合法日期');
		rule.repeatUntil = until;
	}
	if (value.repeat_count !== undefined && value.repeat_count !== null) {
		if (typeof value.repeat_count !== 'number' || !Number.isFinite(value.repeat_count) || value.repeat_count < 0) {
			throw new Error('repeat.repeat_count 必须为非负数');
		}
		rule.repeatCount = value.repeat_count;
	}
	if (value.generated_count !== undefined && typeof value.generated_count === 'number') {
		rule.generatedCount = value.generated_count;
	}
	return rule;
}

function shiftLocalDays(ts, days) {
	const date = new Date(ts);
	return date.setDate(date.getDate() + days);
}

function localDayNumber(ts) {
	const date = new Date(ts);
	return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / MS_PER_DAY;
}

function computeNextDueDate(task, now) {
	const rule = task.repeat;
	if (!rule) throw new Error('任务无重复规则');
	const base = getTaskDeadline(task) ?? now ?? Date.now();
	let next;
	if (rule.type === 'monthly') {
		const date = new Date(base);
		next = date.setMonth(date.getMonth() + rule.interval);
	} else if (task.allDay && Number.isInteger(rule.interval)) {
		next = shiftLocalDays(base, rule.interval * (rule.type === 'weekly' ? 7 : 1));
	} else {
		next = new Date(base + rule.interval * (rule.type === 'weekly' ? MS_PER_WEEK : MS_PER_DAY)).getTime();
	}
	if (!Number.isFinite(next) || next <= base) throw new Error('repeat.interval 无法产生有效的下一次日期');
	return next;
}

function validateTaskTiming(task) {
	if (task.repeat) computeNextDueDate(task);
	const reminder = computeReminderAtPure(task);
	if (reminder !== undefined && !Number.isFinite(new Date(reminder).getTime())) {
		throw new Error('reminder_offset 超出日期范围');
	}
}

function shouldSpawnNextPure(task, now) {
	const rule = task.repeat;
	if (!rule) return false;
	if (task.status !== 'done') return false;
	const next = computeNextDueDate(task, now);
	if (rule.repeatUntil !== undefined && next > rule.repeatUntil) return false;
	const generated = rule.generatedCount || 0;
	if (rule.repeatCount !== undefined && generated >= rule.repeatCount) return false;
	return true;
}

function buildNextInstancePure(task, now) {
	const rule = task.repeat;
	if (!rule) throw new Error('任务无重复规则');
	const ts = now || Date.now();
	const nextDue = computeNextDueDate(task, ts);
	const nextRepeat = {
		type: rule.type,
		interval: rule.interval,
		generatedCount: (rule.generatedCount || 0) + 1,
	};
	if (rule.repeatUntil !== undefined) nextRepeat.repeatUntil = rule.repeatUntil;
	if (rule.repeatCount !== undefined) nextRepeat.repeatCount = rule.repeatCount;
	const next = {
		id: generateId(),
		title: task.title,
		status: 'todo',
		priority: task.priority,
		tags: (task.tags || []).slice(),
		group: task.group || '',
		description: task.description || '',
		subtasks: (task.subtasks || []).map(function (s) {
			return {
				id: generateId(),
				title: s.title,
				completed: false,
				createdAt: ts,
				updatedAt: ts,
			};
		}),
		createdAt: ts,
		updatedAt: ts,
		repeat: nextRepeat,
	};
	if (task.parentTaskId !== undefined) next.parentTaskId = task.parentTaskId;
	if (task.allDay !== undefined) next.allDay = task.allDay;
	// 时间区间：保持相对跨度；单点：只写 dueEnd。旧 dueDate 被吸收到 dueEnd，不再写 dueDate 字段。
	const baseStart = task.dueStart;
	const baseDeadline = getTaskDeadline(task) !== undefined ? getTaskDeadline(task) : ts;
	if (baseStart !== undefined) {
		const offset = baseDeadline - baseStart;
		next.dueStart = task.allDay
			? startOfToday(nextDue, localDayNumber(baseStart) - localDayNumber(baseDeadline))
			: nextDue - offset;
		next.dueEnd = nextDue;
	} else {
		next.dueEnd = nextDue;
	}
	if (task.reminderOffset !== undefined) next.reminderOffset = task.reminderOffset;
	return next;
}

// ── Template handlers (independent storage, dep-injected) ─────────────

function readTemplatesFromDb(dbStorage) {
	return parseCollection(dbStorage.getItem(TEMPLATES_STORAGE_KEY), TEMPLATES_STORAGE_KEY);
}

function writeTemplatesToDb(dbStorage, templates) {
	try {
		dbStorage.setItem(TEMPLATES_STORAGE_KEY, JSON.stringify(templates));
	} catch (e) {
		throw new Error('写入模板数据失败: ' + (e.message || String(e)));
	}
}

function generateTemplateId() {
	return 'tpl-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

function normalizeTemplateChildTasks(value, defaults, depth) {
	if (!Array.isArray(value)) throw new Error('child_tasks 必须为数组');
	depth = depth || 2;
	return value.map(function (child) {
		if (!child || typeof child !== 'object' || Array.isArray(child) || typeof child.title !== 'string' || !child.title.trim()) {
			throw new Error('child_tasks 必须是包含非空 title 的对象数组');
		}
		if (child.priority !== undefined && !isTaskPriority(child.priority)) throw new Error('child_tasks.priority 无效');
		if (child.tags !== undefined && (!Array.isArray(child.tags) || child.tags.some(function (tag) { return typeof tag !== 'string'; }))) {
			throw new Error('child_tasks.tags 必须为字符串数组');
		}
		if (child.group !== undefined && typeof child.group !== 'string') throw new Error('child_tasks.group 必须为字符串');
		if (child.description !== undefined && typeof child.description !== 'string') throw new Error('child_tasks.description 必须为字符串');
		if (child.children !== undefined && (depth >= 3 || !Array.isArray(child.children))) throw new Error('模板最多三级任务');
		const normalized = {
			title: child.title.trim(),
			priority: child.priority === undefined ? defaults.priority : child.priority,
			tags: child.tags === undefined ? defaults.tags.slice() : child.tags.slice(),
			group: child.group === undefined ? defaults.group : child.group.trim(),
			description: child.description === undefined ? '' : child.description,
		};
		if (child.children !== undefined) normalized.children = normalizeTemplateChildTasks(child.children, normalized, depth + 1);
		return normalized;
	});
}

function storedTemplateSteps(tpl) {
	if (Array.isArray(tpl.childTasks)) return tpl.childTasks;
	if (Array.isArray(tpl.children)) return tpl.children.map(title => ({ title }));
	return (tpl.subtasks || []).map(step => ({ title: step.title }));
}

function toTemplateOutput(tpl) {
	const steps = normalizeTemplateChildTasks(storedTemplateSteps(tpl), {
		priority: tpl.priority || 'medium', tags: tpl.tags || [], group: tpl.group || '',
	});
	return {
		id: tpl.id,
		name: tpl.name,
		title: tpl.title,
		priority: tpl.priority,
		tags: tpl.tags || [],
		group: tpl.group || '',
		description: tpl.description || '',
		children: steps.map(step => step.title),
		child_tasks: steps,
		reminder_offset: tpl.reminderOffset,
		created_at: formatDate(tpl.createdAt),
		updated_at: formatDate(tpl.updatedAt),
	};
}

function createTemplateHandler(dbStorage, params) {
	params = omitOptionalNulls(params, [
		'priority', 'tags', 'group', 'description', 'children', 'child_tasks', 'reminder_offset', 'repeat',
	]);
	const name = params && typeof params.name === 'string' ? params.name.trim() : '';
	if (!name) throw new Error('模板名称不能为空');
	const title = params && typeof params.title === 'string' ? params.title.trim() : '';
	if (!title) throw new Error('模板标题不能为空');
	const priority = params && isTaskPriority(params.priority) ? params.priority : 'medium';
	const reminderOffset = normalizeReminderOffset(params.reminder_offset);
	const now = Date.now();
	const tags = Array.isArray(params.tags) ? params.tags : [];
	const group = typeof params.group === 'string' ? params.group.trim() : '';
	if (params.children !== undefined && (!Array.isArray(params.children) || params.children.some(title => typeof title !== 'string' || !title.trim()))) {
		throw new Error('children 必须为非空字符串数组');
	}
	const childTasks = params.child_tasks !== undefined
		? normalizeTemplateChildTasks(params.child_tasks, { priority: priority, tags: tags, group: group })
		: (Array.isArray(params.children) ? params.children.filter(function (title) { return typeof title === 'string' && title.trim(); }).map(function (title) {
			return { title: title.trim(), priority: priority, tags: tags.slice(), group: group, description: '' };
		}) : []);
	const tpl = {
		id: generateTemplateId(),
		name: name,
		title: title,
		priority: priority,
		tags: tags,
		group: group,
		description: typeof params.description === 'string' ? params.description : '',
		childTasks: childTasks,
		children: childTasks.map(function (child) { return child.title; }),
		createdAt: now,
		updatedAt: now,
	};
	if (reminderOffset !== undefined) tpl.reminderOffset = reminderOffset;
	const list = readTemplatesFromDb(dbStorage);
	list.push(tpl);
	writeTemplatesToDb(dbStorage, list);
	return { template_id: tpl.id, name: tpl.name };
}

function listTemplatesHandler(dbStorage) {
	const list = readTemplatesFromDb(dbStorage);
	return { templates: list.map(toTemplateOutput) };
}

function updateTemplateHandler(dbStorage, params) {
	params = omitOptionalNulls(params, ['name', 'title', 'priority', 'tags', 'group', 'description', 'children', 'child_tasks']);
	const id = params && params.template_id;
	if (!id) throw new Error('template_id 不能为空');
	const templates = readTemplatesFromDb(dbStorage);
	const template = templates.find(function (item) { return item.id === id; });
	if (!template) throw new Error('未找到模板: ' + id);
	if (hasOwn(params, 'name')) {
		if (typeof params.name !== 'string' || !params.name.trim()) throw new Error('模板名称不能为空');
		template.name = params.name.trim();
	}
	if (hasOwn(params, 'title')) {
		if (typeof params.title !== 'string' || !params.title.trim()) throw new Error('模板标题不能为空');
		template.title = params.title.trim();
	}
	if (hasOwn(params, 'priority')) {
		if (!isTaskPriority(params.priority)) throw new Error('任务优先级无效');
		template.priority = params.priority;
	}
	if (hasOwn(params, 'tags')) {
		if (!Array.isArray(params.tags) || params.tags.some(function (tag) { return typeof tag !== 'string'; })) throw new Error('tags 必须为字符串数组');
		template.tags = params.tags.slice();
	}
	if (hasOwn(params, 'group')) {
		if (typeof params.group !== 'string') throw new Error('group 必须是字符串');
		template.group = params.group.trim();
	}
	if (hasOwn(params, 'description')) template.description = typeof params.description === 'string' ? params.description : '';
	if (hasOwn(params, 'children')) {
		if (!Array.isArray(params.children) || params.children.some(function (title) { return typeof title !== 'string' || !title.trim(); })) throw new Error('children 必须是非空字符串数组');
		template.children = params.children.map(function (title) { return title.trim(); });
		template.childTasks = template.children.map(function (title) {
			return { title: title, priority: template.priority, tags: template.tags.slice(), group: template.group, description: '' };
		});
	}
	if (hasOwn(params, 'child_tasks')) {
		const childTasks = normalizeTemplateChildTasks(params.child_tasks, { priority: template.priority, tags: template.tags, group: template.group });
		template.childTasks = childTasks;
		template.children = childTasks.map(function (child) { return child.title; });
	}
	if (hasOwn(params, 'reminder_offset')) {
		const offset = normalizeReminderOffset(params.reminder_offset);
		if (offset === undefined) delete template.reminderOffset;
		else template.reminderOffset = offset;
	}
	delete template.repeat;
	template.updatedAt = Date.now();
	writeTemplatesToDb(dbStorage, templates);
	return { template_id: template.id, name: template.name };
}

function deleteTemplateHandler(dbStorage, params) {
	const id = params && params.template_id;
	if (!id) throw new Error('template_id 不能为空');
	const list = readTemplatesFromDb(dbStorage);
	const next = list.filter(function (t) { return t.id !== id });
	if (next.length === list.length) throw new Error('未找到模板: ' + id);
	writeTemplatesToDb(dbStorage, next);
	return { deleted: true };
}

function applyTemplateHandler(dbStorage, params) {
	params = omitOptionalNulls(params, ['title', 'priority', 'tags', 'group', 'description', 'child_tasks', 'due_start', 'due_end', 'due_date', 'all_day']);
	const id = params && params.template_id;
	if (!id) throw new Error('template_id 不能为空');
	const list = readTemplatesFromDb(dbStorage);
	const tpl = list.find(function (t) { return t.id === id });
	if (!tpl) throw new Error('未找到模板: ' + id);

	const title = params.title === undefined ? tpl.title : params.title.trim();
	if (!title) throw new Error('任务标题不能为空');
	const priority = params.priority === undefined ? (tpl.priority || 'medium') : params.priority;
	if (!isTaskPriority(priority)) throw new Error('任务优先级无效');
	const tags = Array.isArray(params.tags) ? params.tags : (tpl.tags || []).slice();
	const group = params.group !== undefined ? params.group.trim() : (tpl.group || '');
	const description = typeof params.description === 'string' ? params.description : (tpl.description || '');
	const now = Date.now();
	const task = {
		id: generateId(),
		title: title,
		status: 'todo',
		priority: priority,
		tags: tags,
		group: group,
		description: description,
		subtasks: [],
		createdAt: now,
		updatedAt: now,
	};
	const useTemplateDate = params.due_start === undefined && params.due_end === undefined && params.due_date === undefined;
	if (useTemplateDate && tpl.dateRule && tpl.dateRule.type !== 'none') {
		const rule = tpl.dateRule;
		if (!(rule.type === 'fixed' && Number.isFinite(rule.date)) && !(rule.type === 'relative' && Number.isInteger(rule.offsetDays))) {
			throw new Error('模板日期规则无效');
		}
		const date = new Date(rule.type === 'fixed' ? rule.date : now);
		if (rule.type === 'relative') date.setDate(date.getDate() + rule.offsetDays);
		if (!Number.isFinite(date.getTime())) throw new Error('模板日期无效');
		task.dueEnd = date.setHours(23, 59, 59, 999);
		task.allDay = true;
	}
	applyTaskSchedule(task, params);
	const reminderOffset = hasOwn(params, 'reminder_offset')
		? normalizeReminderOffset(params.reminder_offset)
		: tpl.reminderOffset;
	if (reminderOffset !== undefined) {
		if (task.dueEnd === undefined) throw new Error('设置提醒需要先有截止日期');
		task.reminderOffset = reminderOffset;
	}
	validateTaskTiming(task);

	const tasks = readTasksFromDb(dbStorage);
	tasks.push(task);
	const childTasks = normalizeTemplateChildTasks(params.child_tasks ?? storedTemplateSteps(tpl), task);
	childTasks.forEach(function (child) {
		const second = {
			id: generateId(), title: child.title, status: 'todo', priority: child.priority,
			tags: child.tags, group: child.group, description: child.description, subtasks: [], parentTaskId: task.id,
			createdAt: now, updatedAt: now,
		};
		tasks.push(second);
		for (const grandchild of child.children || []) {
			tasks.push({
				id: generateId(), title: grandchild.title, status: 'todo', priority: grandchild.priority,
				tags: grandchild.tags.slice(), group: grandchild.group, description: grandchild.description,
				subtasks: [], parentTaskId: second.id, createdAt: now, updatedAt: now,
			});
		}
	});
	writeTasksToDb(dbStorage, tasks);

	return { task_id: task.id, title: task.title };
}

// ── Reminder management handlers ──────────────────────────────────────

function setReminderHandler(dbStorage, params) {
	const taskId = params && params.task_id;
	if (!taskId) throw new Error('task_id 不能为空');
	const offset = normalizeReminderOffset(params.reminder_offset);

	const tasks = readTasksFromDb(dbStorage);
	const task = findTaskById(tasks, taskId);
	if (!task) throw new Error('未找到任务: ' + taskId);
	if (getTaskDeadline(task) === undefined) throw new Error('设置提醒需要先有截止日期');

	if (offset === undefined) {
		delete task.reminderOffset;
	} else {
		task.reminderOffset = offset;
	}
	delete task.remindedAt;
	task.updatedAt = Date.now();
	writeTasksToDb(dbStorage, tasks);
	return { task_id: task.id, reminder_offset: task.reminderOffset };
}

function snoozeReminderHandler(dbStorage, params) {
	const taskId = params && params.task_id;
	if (!taskId) throw new Error('task_id 不能为空');
	const minutes = params && params.minutes;
	if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) {
		throw new Error('minutes 必须为正数');
	}

	const tasks = readTasksFromDb(dbStorage);
	const task = findTaskById(tasks, taskId);
	if (!task) throw new Error('未找到任务: ' + taskId);

	const until = Date.now() + minutes * MS_PER_MINUTE;
	if (!Number.isFinite(new Date(until).getTime())) throw new Error('minutes 超出可存储的日期范围');
	task.snoozedUntil = until;
	// snooze 期间视为未提醒：清除 remindedAt 以便到点再触发
	delete task.remindedAt;
	task.updatedAt = Date.now();
	writeTasksToDb(dbStorage, tasks);
	return { task_id: task.id, snoozed_until: formatDate(task.snoozedUntil) };
}

function acknowledgeReminderHandler(dbStorage, params) {
	const taskId = params && params.task_id;
	if (!taskId) throw new Error('task_id 不能为空');
	const tasks = readTasksFromDb(dbStorage);
	const task = findTaskById(tasks, taskId);
	if (!task) throw new Error('未找到任务: ' + taskId);
	task.remindedAt = Date.now();
	task.updatedAt = task.remindedAt;
	writeTasksToDb(dbStorage, tasks);
	return { task_id: task.id, acknowledged: true };
}

function dismissReminderHandler(dbStorage, params) {
	const taskId = params && params.task_id;
	if (!taskId) throw new Error('task_id 不能为空');

	const tasks = readTasksFromDb(dbStorage);
	const task = findTaskById(tasks, taskId);
	if (!task) throw new Error('未找到任务: ' + taskId);

	delete task.reminderOffset;
	delete task.remindedAt;
	delete task.snoozedUntil;
	task.updatedAt = Date.now();
	writeTasksToDb(dbStorage, tasks);
	return { task_id: task.id, dismissed: true };
}

// ── List due reminders (read-only query) ──────────────────────────────

function computeReminderAtPure(task) {
	const deadline = getTaskDeadline(task);
	if (deadline === undefined || task.reminderOffset == null) return undefined;
	return deadline - task.reminderOffset * MS_PER_MINUTE;
}

function listDueRemindersHandler(dbStorage, params) {
	const p = omitOptionalNulls(params, ['include_overdue', 'limit']);
	const now = Date.now();
	const includeOverdue = p.include_overdue !== false;
	let tasks = readTasksFromDb(dbStorage);

	const result = [];
	for (const task of tasks) {
		if (task.archivedAt !== undefined) continue;
		if (task.status === 'done') continue;
		if (task.remindedAt !== undefined) continue;
		if (task.snoozedUntil !== undefined && task.snoozedUntil > now) continue;

		const reminderAt = computeReminderAtPure(task);
		const dueReminder = reminderAt !== undefined && reminderAt <= now;
		const overdue = includeOverdue && getTaskDeadline(task) !== undefined && getTaskDeadline(task) <= now;
		if (!dueReminder && !overdue) continue;

		result.push({
			id: task.id,
			title: task.title,
			status: task.status,
			priority: task.priority,
			due_start: formatDate(getTaskStart(task)),
			due_end: formatDate(getTaskDeadline(task)),
			due_date: formatDate(getTaskDeadline(task)),
			reminder_at: formatDate(reminderAt),
			snoozed_until: formatDate(task.snoozedUntil),
		});
	}

	result.sort(function (a, b) {
		const aAt = a.reminder_at ? new Date(a.reminder_at).getTime() : Infinity;
		const bAt = b.reminder_at ? new Date(b.reminder_at).getTime() : Infinity;
		return aAt - bAt;
	});

	const limit = typeof p.limit === 'number' && p.limit > 0 ? p.limit : 50;
	const sliced = result.slice(0, limit);
	return { reminders: sliced, total: result.length };
}

function countValues(values) {
	const counts = Object.create(null);
	values.forEach(function (value) {
		if (typeof value !== 'string' || !value.trim()) return;
		const key = value.trim();
		counts[key] = (counts[key] || 0) + 1;
	});
	return Object.keys(counts).map(function (name) { return { name: name, count: counts[name] }; }).sort(function (a, b) {
		return b.count - a.count || a.name.localeCompare(b.name, 'zh-Hans-CN');
	});
}

function getReviewHandler(dbStorage) {
	const tasks = readTasksFromDb(dbStorage);
	const visible = tasks.filter(function (task) { return task.archivedAt === undefined; });
	const now = Date.now();
	const today = startOfToday(now);
	const weekEnd = startOfToday(now, 7) - 1;
	const byStatus = { todo: 0, doing: 0, done: 0 };
	const byPriority = { low: 0, medium: 0, high: 0, urgent: 0 };
	let overdue = 0;
	let dueNextSevenDays = 0;
	let noDueDate = 0;
	visible.forEach(function (task) {
		if (byStatus[task.status] !== undefined) byStatus[task.status]++;
		if (byPriority[task.priority] !== undefined) byPriority[task.priority]++;
		const deadline = getTaskDeadline(task);
		if (deadline === undefined) noDueDate++;
		else if (task.status !== 'done' && deadline >= today && deadline <= weekEnd) dueNextSevenDays++;
		if (task.status !== 'done' && deadline !== undefined && deadline < today) overdue++;
	});
	const historyKey = 'jianyue.pomodoro.history';
	const history = parseStoredArray(dbStorage.getItem(historyKey), historyKey);
	const sevenDaysAgo = startOfToday(now, -6);
	const focusMinutes = history.reduce(function (sum, session) {
		return sum + (session && session.status === 'finished' && typeof session.durationMinutes === 'number' && typeof session.endsAt === 'number' && session.endsAt >= sevenDaysAgo && session.endsAt <= now ? session.durationMinutes : 0);
	}, 0);
	const active = byStatus.todo + byStatus.doing;
	const completed = byStatus.done;
	const percent = function (part, total) { return total ? Math.round(part * 100 / total) : 0; };
	const trend = [];
	for (let day = 6; day >= 0; day--) {
		const point = startOfToday(now, -day);
		const date = new Date(point);
		trend.push({
			date: String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0'),
			count: visible.filter(function (task) { return task.status === 'done' && startOfToday(task.completedAt ?? task.updatedAt) === point; }).length,
		});
	}
	return {
		total: visible.length, active: active, completed: completed, archived: tasks.length - visible.length,
		completion_rate: percent(completed, visible.length), overdue: overdue, delay_rate: percent(overdue, active),
		due_next_seven_days: dueNextSevenDays, no_due_date: noDueDate, focus_minutes: focusMinutes,
		by_status: byStatus, by_priority: byPriority,
		top_groups: countValues(visible.map(function (task) { return task.group || ''; })).slice(0, 5),
		top_tags: countValues(visible.reduce(function (all, task) { return all.concat(task.tags || []); }, [])).slice(0, 5),
		completion_trend: trend,
	};
}

function suggestOrganizationHandler(dbStorage, params) {
	const now = params && typeof params.now === 'number' ? params.now : Date.now();
	const tomorrow = new Date(now);
	tomorrow.setDate(tomorrow.getDate() + 1);
	tomorrow.setHours(0, 0, 0, 0);
	const changes = [];
	let skipped = 0;
	readTasksFromDb(dbStorage).forEach(function (task) {
		if (task.archivedAt !== undefined || task.status === 'done') { skipped++; return; }
		const text = String(task.title || '') + ' ' + String(task.description || '');
		const patch = {};
		const reasons = [];
		if (task.priority === 'medium') {
			if (/(紧急|马上|立刻|今天|线上|阻塞|critical|urgent|asap)/i.test(text)) { patch.priority = 'urgent'; reasons.push('识别优先级：urgent'); }
			else if (/(重要|本周|高优|发布|截止|评审|high)/i.test(text)) { patch.priority = 'high'; reasons.push('识别优先级：high'); }
			else if (/(有空|以后|低优|可选|low)/i.test(text)) { patch.priority = 'low'; reasons.push('识别优先级：low'); }
		}
		if (!String(task.group || '').trim()) {
			if (/(需求|评审|迭代|发布|上线|项目|会议|同步|沟通|复盘|周会|站会|bug|缺陷|报错|修复)/i.test(text)) { patch.group = '工作'; reasons.push('补充分组：工作'); }
			else if (/(学习|阅读|课程|读书|研究|调研)/i.test(text)) { patch.group = '学习'; reasons.push('补充分组：学习'); }
			else if (/(运动|健身|跑步|体检|医生|健康|买|采购|缴费|快递|家务|做饭)/i.test(text)) { patch.group = '生活'; reasons.push('补充分组：生活'); }
		}
		if ((!task.tags || task.tags.length === 0) && /(项目|评审|发布|上线)/i.test(text)) { patch.tags = ['项目']; reasons.push('补充标签：项目'); }
		if (getTaskDeadline(task) === undefined && /明天/.test(text)) {
			patch.due_end = String(tomorrow.getFullYear()) + '-' + String(tomorrow.getMonth() + 1).padStart(2, '0') + '-' + String(tomorrow.getDate()).padStart(2, '0');
			patch.all_day = true;
			reasons.push('识别截止日期');
		}
		if (Object.keys(patch).length) changes.push({ task_id: task.id, title: task.title, patch: patch, reasons: reasons });
		else skipped++;
	});
	return { changes: changes, skipped: skipped };
}

module.exports = {
	STORAGE_KEYS,
	STORAGE_KEY,
	SETTINGS_STORAGE_KEY,
	TEMPLATES_STORAGE_KEY,
	SETTINGS_DEFAULTS,
	BULK_UPDATE_MAX,
	readTasksFromDb,
	writeTasksToDb,
	generateId,
	findTaskById,
	formatDate,
	parseDate,
	createTaskHandler,
	listTasksHandler,
	completeTaskHandler,
	updateTaskHandler,
	deleteTaskHandler,
	addSubtaskHandler,
	updateSubtaskHandler,
	deleteSubtaskHandler,
	searchTasksHandler,
	taskOverviewHandler,
	listTagsHandler,
	listGroupsHandler,
	exportTasksHandler,
	importTasksHandler,
	getTaskHandler,
	getSettingsHandler,
	renderMarkdownHandler,
	bulkUpdateHandler,
	notifyHandler,
	// reminder / repeat / template
	normalizeReminderOffset,
	normalizeRepeatRule,
	shouldSpawnNextPure,
	buildNextInstancePure,
	getTaskDeadline,
	normalizeDateRange,
	createTemplateHandler,
	listTemplatesHandler,
	deleteTemplateHandler,
	applyTemplateHandler,
	updateTemplateHandler,
	setReminderHandler,
	snoozeReminderHandler,
	dismissReminderHandler,
	acknowledgeReminderHandler,
	listDueRemindersHandler,
	getReviewHandler,
	suggestOrganizationHandler,
};

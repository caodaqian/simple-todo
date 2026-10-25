import type { Task } from '../types/task';

export const MAX_TASK_LEVEL = 3;

export const getTaskPath = (taskId: string, tasks: readonly Task[]): Task[] => {
	const byId = new Map(tasks.map((task) => [task.id, task]));
	const path: Task[] = [];
	const seen = new Set<string>();
	let current = byId.get(taskId);
	while (current && !seen.has(current.id)) {
		seen.add(current.id);
		path.unshift(current);
		current = current.parentTaskId ? byId.get(current.parentTaskId) : undefined;
	}
	return path;
};

export const getDescendantIds = (taskId: string, tasks: readonly Task[]): Set<string> => {
	const children = new Map<string, string[]>();
	for (const task of tasks) {
		if (!task.parentTaskId) continue;
		children.set(task.parentTaskId, [...(children.get(task.parentTaskId) ?? []), task.id]);
	}
	const descendants = new Set<string>();
	const pending = [...(children.get(taskId) ?? [])];
	while (pending.length > 0) {
		const id = pending.pop()!;
		if (id === taskId || descendants.has(id)) continue;
		descendants.add(id);
		pending.push(...(children.get(id) ?? []));
	}
	return descendants;
};

export const getSubtreeIds = (taskIds: Iterable<string>, tasks: readonly Task[]): Set<string> => {
	const existing = new Set(tasks.map((task) => task.id));
	const result = new Set<string>();
	for (const id of taskIds) {
		if (!existing.has(id)) continue;
		result.add(id);
		for (const childId of getDescendantIds(id, tasks)) result.add(childId);
	}
	return result;
};

export const assertValidTaskParent = (
	tasks: readonly Task[], taskId: string, parentTaskId: string | undefined,
): void => {
	if (!parentTaskId) return;
	const parent = tasks.find((task) => task.id === parentTaskId);
	if (!parent) throw new Error('父任务不存在');
	if (parentTaskId === taskId || getDescendantIds(taskId, tasks).has(parentTaskId)) {
		throw new Error('任务层级不能形成循环');
	}
	const parentPath = getTaskPath(parentTaskId, tasks);
	if (parentPath[0]?.parentTaskId) throw new Error('父任务层级待整理，不能继续新增下级任务');
	const level = parentPath.length + 1;
	let subtreeHeight = 1;
	for (const descendantId of getDescendantIds(taskId, tasks)) {
		const path = getTaskPath(descendantId, tasks);
		const rootIndex = path.findIndex((task) => task.id === taskId);
		if (rootIndex >= 0) subtreeHeight = Math.max(subtreeHeight, path.length - rootIndex);
	}
	if (level + subtreeHeight - 1 > MAX_TASK_LEVEL) throw new Error('最多三级任务，不能继续嵌套');
};

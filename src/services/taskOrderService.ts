import type { Task } from '../types/task';

export const getOrderedChildren = (parentId: string, tasks: readonly Task[]): Task[] => {
	const parent = tasks.find((task) => task.id === parentId);
	const children = tasks.filter((task) => task.parentTaskId === parentId);
	const rank = new Map((parent?.childOrder ?? []).map((id, index) => [id, index]));
	return children.sort((left, right) => {
		const leftRank = rank.get(left.id);
		const rightRank = rank.get(right.id);
		if (leftRank !== undefined || rightRank !== undefined) return (leftRank ?? Infinity) - (rightRank ?? Infinity);
		return left.createdAt - right.createdAt || left.id.localeCompare(right.id);
	});
};

export const mergeVisibleChildOrder = (full: readonly string[], visible: readonly string[], reordered: readonly string[]): string[] | null => {
	const visibleSet = new Set(visible);
	if (visibleSet.size !== visible.length || new Set(reordered).size !== reordered.length
		|| visible.length !== reordered.length || reordered.some((id) => !visibleSet.has(id))
		|| visible.some((id) => !full.includes(id))) return null;
	let index = 0;
	return full.map((id) => visibleSet.has(id) ? reordered[index++]! : id);
};

export const orderTasksByParent = (visible: readonly Task[], allTasks: readonly Task[] = visible): Task[] => {
	const visibleById = new Map(visible.map((task) => [task.id, task]));
	const appended = new Set<string>();
	const result: Task[] = [];
	const append = (task: Task): void => {
		if (appended.has(task.id)) return;
		appended.add(task.id);
		result.push(task);
		for (const child of getOrderedChildren(task.id, allTasks)) {
			const item = visibleById.get(child.id);
			if (item) append(item);
		}
	};
	for (const task of visible) if (!task.parentTaskId) append(task);
	for (const task of visible) {
		if (appended.has(task.id)) continue;
		if (task.parentTaskId) {
			for (const sibling of getOrderedChildren(task.parentTaskId, allTasks)) {
				const item = visibleById.get(sibling.id);
				if (item) append(item);
			}
		} else append(task);
	}
	for (const task of visible) append(task);
	return result;
};
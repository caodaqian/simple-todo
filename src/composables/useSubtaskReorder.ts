import { computed, onBeforeUnmount, shallowRef } from 'vue';
import { getOrderedChildren } from '../services/taskOrderService';
import { taskService } from '../services/taskService';
import type { Task } from '../types/task';

export const SUBTASK_ORDER_MIME = 'application/x-jianyue-subtask-order';
interface DragState { taskId: string; parentId: string; scope: string; visible: string[]; full: string[] }
const activeDrag = shallowRef<DragState | null>(null);
export const subtaskDragActive = computed(() => activeDrag.value !== null);
export const isSubtaskOrderDrag = (event: DragEvent): boolean => event.dataTransfer?.types.includes(SUBTASK_ORDER_MIME) ?? false;

export interface SubtaskReorderOptions {
	task: Task;
	tasks: readonly Task[];
	visible: readonly Task[];
	scope: string;
	disabled?: boolean;
	persist?: boolean;
	beforeReorder?: (() => boolean) | undefined;
}

export const useSubtaskReorder = (options: () => SubtaskReorderOptions, changed: (ids: string[], parent: Task | null) => void) => {
	const error = shallowRef('');
	const siblings = computed(() => options().visible.filter((task) => task.parentTaskId === options().task.parentTaskId));
	const index = computed(() => siblings.value.findIndex((task) => task.id === options().task.id));
	const enabled = computed(() => !options().disabled && !!options().task.parentTaskId
		&& options().tasks.some((task) => task.id === options().task.parentTaskId) && siblings.value.length > 1);
	const snapshot = (): DragState => ({
		taskId: options().task.id, parentId: options().task.parentTaskId!, scope: options().scope,
		visible: siblings.value.map((task) => task.id),
		full: getOrderedChildren(options().task.parentTaskId!, options().tasks).map((task) => task.id),
	});
	const finish = (): void => { activeDrag.value = null; };
	onBeforeUnmount(() => {
		if (activeDrag.value?.taskId === options().task.id && activeDrag.value.scope === options().scope) finish();
	});
	const save = (state: DragState, ids: string[]): void => {
		error.value = '';
		if (options().beforeReorder && !options().beforeReorder!()) return;
		try {
			const parent = options().persist === false ? null : taskService.reorderSubtasks(state.parentId, state.visible, ids, state.full);
			if (options().persist !== false && !parent) { error.value = '顺序已变化，请刷新后重试'; return; }
			changed(ids, parent);
		} catch (failure) { error.value = failure instanceof Error ? failure.message : '顺序保存失败'; }
	};
	const start = (event: DragEvent): void => {
		if (!enabled.value) { event.preventDefault(); return; }
		activeDrag.value = snapshot();
		event.dataTransfer?.setData(SUBTASK_ORDER_MIME, options().task.id);
		if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
	};
	const accepts = (event: DragEvent): boolean => {
		const state = activeDrag.value;
		return isSubtaskOrderDrag(event) && enabled.value && !!state
			&& state.scope === options().scope && state.parentId === options().task.parentTaskId
			&& state.taskId !== options().task.id
			&& JSON.stringify(state.visible) === JSON.stringify(siblings.value.map((task) => task.id));
	};
	const drop = (event: DragEvent, after: boolean): void => {
		if (!accepts(event)) { finish(); return; }
		const state = activeDrag.value!;
		const ids = state.visible.filter((id) => id !== state.taskId);
		ids.splice(ids.indexOf(options().task.id) + (after ? 1 : 0), 0, state.taskId);
		finish();
		save(state, ids);
	};
	const move = (offset: number): void => {
		if (!enabled.value || index.value + offset < 0 || index.value + offset >= siblings.value.length) return;
		const state = snapshot();
		const ids = [...state.visible];
		ids.splice(index.value, 1);
		ids.splice(index.value + offset, 0, state.taskId);
		save(state, ids);
	};
	return { error, index, siblings, enabled, start, accepts, drop, move, finish };
};
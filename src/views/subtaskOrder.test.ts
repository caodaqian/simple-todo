import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, h, nextTick, ref, type App } from 'vue';
import { taskService } from '../services/taskService';
import type { Task } from '../types/task';
import { subtaskDragActive } from '../composables/useSubtaskReorder';
import ListView from './ListView/index.vue';
import KanbanView from './KanbanView/index.vue';
import EisenhowerView from './EisenhowerView/index.vue';
import CalendarView from './CalendarView/index.vue';

let app: App | undefined;
let root: HTMLElement;
const makeTask = (id: string, parentTaskId?: string): Task => ({
	id, title: id, status: 'todo', priority: 'medium', tags: [], group: '', description: '', subtasks: [],
	createdAt: id === 'a' ? 1 : 2, updatedAt: 1, dueEnd: Date.now(),
	...(parentTaskId ? { parentTaskId } : {}),
});

beforeEach(() => {
	const storage = new Map<string, string>();
	Object.defineProperty(window, 'utools', { configurable: true, value: { dbStorage: {
		getItem: (key: string) => storage.get(key) ?? null,
		setItem: (key: string, value: string) => { storage.set(key, value); },
	} } });
	taskService.replaceAll([makeTask('parent'), makeTask('b', 'parent'), makeTask('a', 'parent')]);
	root = document.createElement('div');
	document.body.append(root);
});

afterEach(() => { app?.unmount(); root.remove(); document.body.innerHTML = ''; delete window.utools; vi.restoreAllMocks(); });

describe('共享子任务顺序', () => {
	it('筛掉父任务与部分子项后连续编号，重排不移动隐藏项槽位', async () => {
		taskService.replaceAll([makeTask('parent'), ...['a', 'hidden', 'b'].map((id) => ({ ...makeTask(id, 'parent'), tags: id === 'hidden' ? [] : ['visible'] }))]);
		taskService.update('parent', { childOrder: ['a', 'hidden', 'b'] });
		const tasks = ref(taskService.getAll());
		app = createApp({ setup: () => () => h(ListView, { tasks: tasks.value, filter: { tags: ['visible'] }, onRefresh: () => { tasks.value = taskService.getAll(); } }) });
		app.mount(root);
		await nextTick();
		expect(root.querySelector('.list-context-row [data-task-id="parent"]')).not.toBeNull();
		expect(root.querySelector('[data-task-order-id="b"] .subtask-order__index')?.textContent).toBe('2');
		root.querySelector<HTMLButtonElement>('[data-task-order-id="b"] [title="上移"]')!.click();
		await nextTick();
		expect(taskService.getById('parent')?.childOrder).toEqual(['b', 'hidden', 'a']);
		expect(root.querySelector('[data-task-order-id="b"] .subtask-order__index')?.textContent).toBe('1');
	});

	it('移除拖动源时清理拖动状态', async () => {
		const tasks = ref(taskService.getAll());
		app = createApp({ setup: () => () => h(ListView, { tasks: tasks.value }) });
		app.mount(root);
		await nextTick();
		const event = new Event('dragstart', { bubbles: true, cancelable: true });
		Object.defineProperty(event, 'dataTransfer', { value: { setData: () => undefined, types: [] } });
		root.querySelector('[data-task-order-id="b"] .subtask-order__grip')!.dispatchEvent(event);
		expect(subtaskDragActive.value).toBe(true);
		tasks.value = tasks.value.filter((task) => task.id !== 'b');
		await nextTick();
		expect(subtaskDragActive.value).toBe(false);
	});

	it('看板手柄拖放调整顺序但不改变状态', async () => {
		const tasks = ref(taskService.getAll());
		app = createApp({ setup: () => () => h(KanbanView, { tasks: tasks.value, onRefresh: () => { tasks.value = taskService.getAll(); } }) });
		app.mount(root);
		await nextTick();
		const values = new Map<string, string>();
		const transfer = { types: [] as string[], setData(type: string, value: string) { values.set(type, value); this.types.push(type); }, getData: (type: string) => values.get(type) ?? '' };
		const dispatch = (element: Element, type: string): void => {
			const event = new Event(type, { bubbles: true, cancelable: true });
			Object.defineProperty(event, 'dataTransfer', { value: transfer });
			element.dispatchEvent(event);
		};
		dispatch(root.querySelector('[data-task-order-id="b"] .subtask-order__grip')!, 'dragstart');
		dispatch(root.querySelector('[data-task-id="a"]')!, 'dragover');
		dispatch(root.querySelector('[data-task-id="a"]')!, 'drop');
		await nextTick();
		expect(taskService.getChildTasks('parent').map((task) => task.id)).toEqual(['b', 'a']);
		expect(taskService.getById('b')?.status).toBe('todo');
	});

	it('视图离开前保存编辑器输入，失败时返回 false', async () => {
		app = createApp(ListView, { tasks: taskService.getAll() });
		const instance = app.mount(root) as unknown as { prepareToLeave: () => boolean };
		root.querySelector<HTMLElement>('[data-task-id="parent"]')!.click();
		await nextTick();
		const title = document.querySelector<HTMLInputElement>('#task-editor-title-input')!;
		title.value = '切视图前保存';
		title.dispatchEvent(new Event('input', { bubbles: true }));
		await nextTick();
		expect(typeof instance.prepareToLeave).toBe('function');
		vi.spyOn(taskService, 'saveTask').mockImplementation(() => { throw new Error('冲突'); });
		expect(instance.prepareToLeave()).toBe(false);
		vi.restoreAllMocks();
		expect(instance.prepareToLeave()).toBe(true);
		expect(taskService.getById('parent')?.title).toBe('切视图前保存');
	});

	it.each([['列表', ListView], ['看板', KanbanView], ['四象限', EisenhowerView], ['日历', CalendarView]] as const)('%s 显示连续序号并持久化上移', async (_, View) => {
		const tasks = ref(taskService.getAll());
		app = createApp({ setup: () => () => h(View, {
			tasks: tasks.value, filter: { showCompleted: true }, sort: [{ field: 'createdAt', order: 'desc' }],
			onRefresh: () => { tasks.value = taskService.getAll(); },
		}) });
		app.mount(root);
		await nextTick();
		const control = root.querySelector<HTMLElement>('[data-task-order-id="b"]');
		expect(control).not.toBeNull();
		expect(control?.querySelector('.subtask-order__index')?.textContent).toBe('2');
		control?.querySelector<HTMLButtonElement>('[title="上移"]')?.click();
		await nextTick();
		expect(taskService.getChildTasks('parent').map((task) => task.id)).toEqual(['b', 'a']);
		expect(root.querySelector('[data-task-order-id="b"] .subtask-order__index')?.textContent).toBe('1');
	});
});

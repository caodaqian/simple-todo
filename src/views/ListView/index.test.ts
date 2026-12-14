import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { taskService } from '../../services/taskService';
import type { Task } from '../../types/task';
import ListView from './index.vue';

const makeTask = (id: string, title: string, parentTaskId?: string): Task => ({
	id, title, status: 'todo', priority: 'medium', tags: [], group: '', description: '', subtasks: [],
	createdAt: 1, updatedAt: 1, ...(parentTaskId ? { parentTaskId } : {}),
});

const tasks = [makeTask('root', '发布网站'), makeTask('second', '准备内容', 'root'), makeTask('third', '校对文案', 'second')];

describe('ListView three-level hierarchy', () => {
	afterEach(() => window.sessionStorage.removeItem('jianyue.listCollapsedTasks'));
	it.each(['second', 'third'])(
		'completes %s from its row without completing its parent or checking parallel branches',
		async (taskId) => {
			const storage = new Map<string, string>();
			const originalUtools = window.utools;
			Reflect.set(window, 'utools', {
				dbStorage: {
					getItem: (key: string) => storage.get(key) ?? null,
					setItem: (key: string, value: string) => storage.set(key, value),
				},
			});
			taskService.replaceAll([
				{ ...makeTask('root', '一级任务'), status: 'doing' },
				{ ...makeTask('second', '二级任务', 'root'), status: 'doing' },
				{ ...makeTask('third', '三级任务', 'second'), status: taskId === 'third' ? 'doing' : 'done' },
				makeTask('parallel', '并行二级任务', 'root'),
				makeTask('parallel-third', '并行三级任务', 'parallel'),
			]);
			const host = document.createElement('div');
			const refresh = vi.fn();
			const app = createApp(ListView, { tasks: taskService.getAll(), onRefresh: refresh });
			try {
				app.mount(host);
				await nextTick();
				host.querySelector<HTMLButtonElement>(`[data-task-id="${taskId}"] .task-quick-actions__status--doing`)!.click();
				await nextTick();
				expect(taskService.getById(taskId)?.status).toBe('done');
				expect(taskService.getById('root')?.status).toBe('doing');
				expect(taskService.getById('parallel')?.status).toBe('todo');
				expect(taskService.getById('parallel-third')?.status).toBe('todo');
				expect(document.querySelector('.completion-blocked-dialog')).toBeNull();
				expect(refresh).toHaveBeenCalledOnce();
			} finally {
				app.unmount();
				Reflect.set(window, 'utools', originalUtools);
			}
		},
	);

	it('remembers collapsed rows when returning to the list view', async () => {
		const host = document.createElement('div');
		const first = createApp(ListView, { tasks });
		first.mount(host);
		await nextTick();
		host.querySelector<HTMLButtonElement>('[aria-label="折叠 发布网站 的子任务"]')!.click();
		await nextTick();
		first.unmount();
		const second = createApp(ListView, { tasks });
		second.mount(host);
		await nextTick();
		expect(host.querySelectorAll('.task-card')).toHaveLength(1);
		second.unmount();
	});
	it('can collapse a parent without losing its nested tasks', async () => {
		const host = document.createElement('div');
		const app = createApp(ListView, { tasks });
		app.mount(host);
		await nextTick();
		expect(host.querySelectorAll('.task-card')).toHaveLength(3);
		host.querySelector<HTMLButtonElement>('[aria-label="折叠 发布网站 的子任务"]')!.click();
		await nextTick();
		expect(host.querySelectorAll('.task-card')).toHaveLength(1);
		app.unmount();
	});

	it('shows both ancestors as context when only a third-level task matches', async () => {
		const host = document.createElement('div');
		const app = createApp(ListView, { tasks, filter: { keyword: '校对' } });
		app.mount(host);
		await nextTick();
		expect(host.querySelectorAll('.task-card')).toHaveLength(3);
		expect(host.querySelectorAll('.list-context-row')).toHaveLength(2);
		expect(host.querySelectorAll('.task-card')[2]?.textContent).toContain('校对文案');
		app.unmount();
	});
});

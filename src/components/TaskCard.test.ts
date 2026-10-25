import { describe, expect, it } from 'vitest';
import { createApp, nextTick } from 'vue';
import type { Task } from '../types/task';
import TaskCard from './TaskCard.vue';

const task = (id: string, parentTaskId?: string, status: Task['status'] = 'todo'): Task => ({
	id, title: id, status, priority: 'medium', tags: [], group: '', description: '', subtasks: [],
	createdAt: 1, updatedAt: 1, ...(parentTaskId ? { parentTaskId } : {}),
});

describe('TaskCard hierarchy context', () => {
	it('marks a historical fourth-level task for hierarchy repair', async () => {
		const root = task('root');
		const second = task('second', root.id);
		const third = task('third', second.id);
		const fourth = task('fourth', third.id);
		const host = document.createElement('div');
		const app = createApp(TaskCard, { task: fourth, orderTasks: [root, second, third, fourth], variant: 'row' });
		app.mount(host);
		await nextTick();
		expect(host.textContent).toContain('层级待整理');
		app.unmount();
	});
	it('opens an ancestor directly from a third-level card path', async () => {
		const root = task('发布网站');
		const second = task('准备内容', root.id);
		const third = task('校对文案', second.id);
		const opened: string[] = [];
		const host = document.createElement('div');
		const app = createApp(TaskCard, {
			task: third, orderTasks: [root, second, third], variant: 'row',
			onOpenAncestor: (ancestor: Task) => opened.push(ancestor.id),
			onClick: (current: Task) => opened.push(current.id),
		});
		app.mount(host);
		await nextTick();
		host.querySelector<HTMLButtonElement>('.task-card__parent-link')!.click();
		expect(opened).toEqual([root.id]);
		app.unmount();
	});
	it('shows direct-child progress and the full ancestry of a third-level task', async () => {
		const root = task('发布网站');
		const second = task('准备内容', root.id);
		const third = task('校对文案', second.id);
		const tasks = [root, second, third];
		const host = document.createElement('div');
		const app = createApp({
			components: { TaskCard },
			data: () => ({ tasks }),
			template: '<div><TaskCard v-for="item in tasks" :key="item.id" :task="item" :order-tasks="tasks" variant="row" /></div>',
		});
		app.mount(host);
		await nextTick();
		const cards = host.querySelectorAll('.task-card');
		expect(cards[0]?.textContent).toContain('0/1');
		expect(cards[1]?.textContent).toContain('0/1');
		expect(cards[2]?.textContent).toContain('发布网站 › 准备内容');
		app.unmount();
	});
});

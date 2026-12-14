import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../types/settings';
import type { Task } from '../types/task';
import { settingsService } from './settingsService';
import { taskService } from './taskService';
import { taskWorkflowService } from './taskWorkflowService';
import { webhookDispatchService } from './webhookDispatchService';

class MockDbStorage {
	private store = new Map<string, string>();

	getItem<T = unknown>(key: string): T {
		return (this.store.get(key) ?? null) as T;
	}

	setItem(key: string, value: string): void {
		this.store.set(key, value);
	}

	removeItem(key: string): void {
		this.store.delete(key);
	}

	clear(): void {
		this.store.clear();
	}
}

const makeTask = (overrides: Partial<Task> = {}): Task => ({
	id: 'task-1',
	title: '写实现',
	status: 'todo',
	priority: 'medium',
	tags: [],
	group: '',
	description: '',
	subtasks: [],
	createdAt: 1,
	updatedAt: 1,
	...overrides,
});

describe('taskWorkflowService', () => {
	const dbStorage = new MockDbStorage();
	const showNotification = vi.fn();

	beforeEach(() => {
		vi.restoreAllMocks();
		dbStorage.clear();
		showNotification.mockReset();
		window.utools = {
			...(window.utools ?? {}),
			dbStorage,
			showNotification,
		} as typeof window.utools;
		settingsService.saveSettings({ ...DEFAULT_SETTINGS, notifyEnabled: true });
		vi.spyOn(webhookDispatchService, 'enqueue').mockReturnValue([]);
		vi.spyOn(webhookDispatchService, 'drain').mockResolvedValue({ claimed: 0, succeeded: 0, failed: 0, skipped: 0 });
	});

	it('enqueues a completed event once for enabled subscribed targets', async () => {
		settingsService.saveSettings({
			...DEFAULT_SETTINGS,
			webhooks: {
				feishu: { enabled: true, events: ['task.completed'] },
				dingtalk: { enabled: true, events: ['task.due'] },
				dailyDigest: { enabled: false, time: '09:00', timezone: 'Asia/Shanghai' },
			},
		});
		taskService.replaceAll([makeTask({ id: 't1', title: '提交版本', status: 'doing' })]);
		const createEvent = vi.spyOn(webhookDispatchService, 'createCompletedEvent');

		taskWorkflowService.changeStatus('t1', 'done');
		await Promise.resolve();

		expect(createEvent).toHaveBeenCalledOnce();
		expect(webhookDispatchService.enqueue).toHaveBeenCalledWith(expect.objectContaining({ type: 'task.completed' }), ['feishu']);
		expect(webhookDispatchService.drain).toHaveBeenCalledOnce();
	});

	it('does not enqueue repeated completion but enqueues again after reopening', async () => {
		settingsService.saveSettings({
			...DEFAULT_SETTINGS,
			webhooks: {
				feishu: { enabled: true, events: ['task.completed'] },
				dingtalk: { enabled: false, events: [] },
				dailyDigest: { enabled: false, time: '09:00', timezone: 'Asia/Shanghai' },
			},
		});
		taskService.replaceAll([makeTask({ id: 't1', status: 'done', completedAt: 1 })]);

		taskWorkflowService.changeStatus('t1', 'done');
		taskWorkflowService.changeStatus('t1', 'todo');
		taskWorkflowService.changeStatus('t1', 'done');
		await Promise.resolve();

		expect(webhookDispatchService.enqueue).toHaveBeenCalledTimes(1);
	});

	it('notifies when task changes from active status to done', () => {
		taskService.replaceAll([makeTask({ id: 't1', title: '提交版本', status: 'doing' })]);

		const updated = taskWorkflowService.changeStatus('t1', 'done');

		expect(updated?.status).toBe('done');
		expect(showNotification).toHaveBeenCalledWith('任务已完成：提交版本', 'todo');
	});

	it('disables completion notices without disabling completed webhooks', () => {
		settingsService.saveSettings({
			...DEFAULT_SETTINGS,
			notificationPreferences: { ...DEFAULT_SETTINGS.notificationPreferences, taskCompleted: false },
			webhooks: {
				...DEFAULT_SETTINGS.webhooks,
				feishu: { enabled: true, events: ['task.completed'] },
			},
		});
		taskService.replaceAll([makeTask({ id: 't1' })]);

		expect(taskWorkflowService.changeStatus('t1', 'done')?.status).toBe('done');
		expect(showNotification).not.toHaveBeenCalled();
		expect(webhookDispatchService.enqueue).toHaveBeenCalledWith(expect.objectContaining({ type: 'task.completed' }), ['feishu']);
	});

	it('disables blocked completion notices without disabling task completion notices', () => {
		settingsService.saveSettings({
			...DEFAULT_SETTINGS,
			notificationPreferences: { ...DEFAULT_SETTINGS.notificationPreferences, taskBlocked: false },
		});
		taskService.replaceAll([
			makeTask({ id: 'parent' }),
			makeTask({ id: 'child', parentTaskId: 'parent' }),
			makeTask({ id: 'independent', title: '独立任务' }),
		]);

		taskWorkflowService.bulkUpdateStatus(['parent', 'independent'], 'done');

		expect(taskService.getById('parent')?.status).toBe('todo');
		expect(taskService.getById('independent')?.status).toBe('done');
		expect(showNotification).toHaveBeenCalledOnce();
		expect(showNotification).toHaveBeenCalledWith('任务已完成：已完成 1 项任务', 'todo');
	});

	it('does not notify when an already done task remains done', () => {
		taskService.replaceAll([makeTask({ id: 't1', title: '提交版本', status: 'done' })]);

		taskWorkflowService.changeStatus('t1', 'done');

		expect(showNotification).not.toHaveBeenCalled();
	});

	it('does not notify when task is restored to active status', () => {
		taskService.replaceAll([makeTask({ id: 't1', title: '提交版本', status: 'done' })]);

		taskWorkflowService.changeStatus('t1', 'todo');

		expect(showNotification).not.toHaveBeenCalled();
	});

	it('blocks completion of a parent with active children without a text notification', () => {
		const parent = makeTask({ id: 'parent', title: '整理计划', status: 'doing' });
		const child = makeTask({ id: 'child', parentTaskId: parent.id, status: 'todo' });
		taskService.replaceAll([parent, child]);

		expect(taskWorkflowService.changeStatus(parent.id, 'done')).toBeNull();
		expect(showNotification).not.toHaveBeenCalled();
	});

	describe('getBlockedCompletionInfo', () => {
		it('counts only descendants of the task being completed, excluding ancestors and parallel branches', () => {
			const parent = makeTask({ id: 'second', title: '当前二级任务', parentTaskId: 'root', status: 'doing' });
			taskService.replaceAll([
				makeTask({ id: 'root', status: 'doing' }),
				parent,
				makeTask({ id: 'third', parentTaskId: 'second', status: 'todo' }),
				makeTask({ id: 'parallel', parentTaskId: 'root', status: 'doing' }),
				makeTask({ id: 'parallel-third', parentTaskId: 'parallel', status: 'todo' }),
			]);
			expect(taskWorkflowService.changeStatus('second', 'done')).toBeNull();
			expect(taskWorkflowService.getBlockedCompletionInfo('second')).toEqual({ parent, doingCount: 0, todoCount: 1 });
			expect(taskWorkflowService.changeStatus('third', 'done')?.status).toBe('done');
			expect(taskWorkflowService.getBlockedCompletionInfo('second')).toBeNull();
			expect(taskWorkflowService.changeStatus('second', 'done')?.status).toBe('done');
			expect(taskService.getById('root')?.status).toBe('doing');
			expect(taskService.getById('parallel')?.status).toBe('doing');
		});

		it('returns parent and counts of doing/todo direct children', () => {
			const parent = makeTask({ id: 'parent', title: '整理计划', status: 'doing' });
			const doingChild = makeTask({ id: 'child-doing', parentTaskId: parent.id, status: 'doing' });
			const todoChildA = makeTask({ id: 'child-todo-a', parentTaskId: parent.id, status: 'todo' });
			const todoChildB = makeTask({ id: 'child-todo-b', parentTaskId: parent.id, status: 'todo' });
			const doneChild = makeTask({ id: 'child-done', parentTaskId: parent.id, status: 'done' });
			taskService.replaceAll([parent, doingChild, todoChildA, todoChildB, doneChild]);

			expect(taskWorkflowService.getBlockedCompletionInfo(parent.id)).toEqual({
				parent,
				doingCount: 1,
				todoCount: 2,
			});
		});

		it('returns null when the parent has no active children', () => {
			const parent = makeTask({ id: 'parent', status: 'doing' });
			const doneChild = makeTask({ id: 'child', parentTaskId: parent.id, status: 'done' });
			taskService.replaceAll([parent, doneChild]);

			expect(taskWorkflowService.getBlockedCompletionInfo(parent.id)).toBeNull();
		});

		it('returns null when the task does not exist', () => {
			taskService.replaceAll([]);

			expect(taskWorkflowService.getBlockedCompletionInfo('missing')).toBeNull();
		});
	});

	it('completes a selected three-level subtree in one batch', () => {
		taskService.replaceAll([
			makeTask({ id: 'root', status: 'doing' }),
			makeTask({ id: 'second', parentTaskId: 'root', status: 'doing' }),
			makeTask({ id: 'third', parentTaskId: 'second', status: 'todo' }),
		]);
		expect(taskWorkflowService.bulkUpdateStatus(['root', 'second', 'third'], 'done')).toBe(3);
		expect(taskService.getAll().every((task) => task.status === 'done')).toBe(true);
	});

	it('sends a summary notification for bulk completion', () => {
		taskService.replaceAll([
			makeTask({ id: 't1', title: '一', status: 'todo' }),
			makeTask({ id: 't2', title: '二', status: 'doing' }),
			makeTask({ id: 't3', title: '三', status: 'done' }),
		]);

		const updated = taskWorkflowService.bulkUpdateStatus(['t1', 't2', 't3'], 'done');

		expect(updated).toBe(3);
		expect(showNotification).toHaveBeenCalledWith('任务已完成：已完成 2 项任务', 'todo');
	});
});

// Exercise the registered callbacks, not just the dependency-injected handlers.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import plugin from '../plugin.json';

const tasksKey = 'jianyue.tasks';
const templatesKey = 'jianyue.templates';
const prefix = 'jianyue/task/';
const task = (id: string, fields = {}) => ({
	id, title: id, group: '', tags: [], description: '', priority: 'medium', status: 'todo',
	subtasks: [], createdAt: 1, updatedAt: 1, ...fields,
});

function memoryDocuments() {
	const docs = new Map<string, UtoolsDbDocument>();
	let revision = 0;
	return {
		docs, get: (id: string) => docs.get(id) ?? null,
		allDocs: vi.fn((prefix: string) => [...docs.values()].filter(doc => doc._id.startsWith(prefix))),
		put: vi.fn((doc: UtoolsDbDocument): UtoolsDbResult => {
			const current = docs.get(doc._id);
			if (current && current._rev !== doc._rev) return { error: true, name: 'conflict' };
			const rev = String(++revision);
			docs.set(doc._id, { ...doc, _rev: rev });
			return { ok: true, rev };
		}),
		remove: vi.fn((doc: UtoolsDbDocument): UtoolsDbResult => {
			if (docs.get(doc._id)?._rev !== doc._rev) return { error: true, name: 'conflict' };
			docs.delete(doc._id);
			return { ok: true, rev: String(++revision) };
		}),
	};
}

describe('registered MCP tool contracts', () => {
	const data = new Map<string, string>();
	const tools = new Map<string, UtoolsRegisterToolHandler>();
	const call = async (name: keyof typeof plugin.tools, params: Record<string, unknown> = {}) => tools.get(name)!(params, {});
	const seed = (...tasks: ReturnType<typeof task>[]) => data.set(tasksKey, JSON.stringify(tasks));
	let native: ReturnType<typeof memoryDocuments>;
	const useNative = () => { window.utools!.db = native as unknown as UtoolsDb; };

	beforeEach(async () => {
		data.clear();
		tools.clear();
		native = memoryDocuments();
		window.utools = {
			dbStorage: { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => data.set(key, value), removeItem: (key: string) => data.delete(key) },
			registerTool: (name: string, handler: UtoolsRegisterToolHandler) => tools.set(name, handler),
		} as unknown as typeof window.utools;
		vi.resetModules();
		await import('./services.js');
	});

	it('runs the non-template tools through the registered boundary', async () => {
		const { id } = await call('todo_create_task', { title: '明天评审', due_end: new Date(Date.now() - 60_000).toISOString(), reminder_offset: 0 }) as { id: string };
		await call('todo_update_task', { task_id: id, group: '工作' });
		expect(await call('todo_get_task', { task_id: id })).toMatchObject({ group: '工作' });
		expect(await call('todo_search_tasks', { group: '工作' })).toMatchObject({ total: 1 });
		expect(await call('todo_get_overview', { group: '其他' })).toMatchObject({ total: 0 });
		expect(await call('todo_get_review')).toMatchObject({ total: 1 });
		expect(await call('todo_suggest_organization')).toMatchObject({ changes: [expect.objectContaining({ task_id: id })] });
		expect(await call('todo_list_due_reminders')).toMatchObject({ reminders: [expect.objectContaining({ id })] });
		await call('todo_snooze_reminder', { task_id: id, minutes: 15 });
		expect(await call('todo_list_due_reminders')).toMatchObject({ total: 0 });
		await call('todo_acknowledge_reminder', { task_id: id });
		expect(await call('todo_bulk_update', { task_ids: [id], status: 'done' })).toMatchObject({ updated: 1 });
		await call('todo_delete_task', { task_id: id });
		expect(await call('todo_search_tasks')).toMatchObject({ total: 0 });
		expect(await call('todo_list_templates')).toMatchObject({ templates: [] });
	});

	it.each([
		['todo_create_task', { title: '任务', tags: [1] }, 'tags'],
		['todo_update_task', { task_id: 'a', description: {} }, 'description'],
		['todo_delete_task', { task_id: 'a', archived: true }, 'archived'],
		['todo_bulk_update', { task_ids: ['a', ' '], group: '新' }, 'task_ids'],
		['todo_create_template', { name: '模板', title: '任务', children: [' '] }, 'children'],
		['todo_search_tasks', { due_after: 'not a date' }, 'due_after'],
		['todo_snooze_reminder', { task_id: 'a', minutes: 1e20 }, 'minutes'],
	] as const)('rejects malformed %s arguments before persisting', async (name, params, field) => {
		seed(task('a'));
		const before = new Map(data);
		await expect(call(name, params)).rejects.toThrow(field);
		expect(data).toEqual(before);
	});

	it('does not replace unreadable task or template data', async () => {
		for (const [name, key, params] of [
			['todo_create_task', tasksKey, { title: '任务' }],
			['todo_create_template', templatesKey, { name: '模板', title: '任务' }],
		] as const) {
			data.set(key, 'incomplete');
			await expect(call(name, params)).rejects.toThrow();
			expect(data.get(key)).toBe('incomplete');
		}
	});

	it('combines partially migrated collections without mutating them on read', async () => {
		useNative();
		seed(task('a'), task('b', {subtasks: [{ id: 'step', title: '旧步骤', completed: false, createdAt: 1, updatedAt: 1 }]}));
		native.put({ _id: prefix + 'a', data: task('a', { title: '新版' }) });
		expect(await call('todo_search_tasks')).toMatchObject({ total: 3 });
		expect(await call('todo_get_task', {task_id: 'a'})).toMatchObject({title: '新版'});
		expect(native.docs.size).toBe(1);
		expect(data.has(tasksKey)).toBe(true);
		await call('todo_update_task', {task_id: 'step', title: '保留层级'});
		expect(native.docs.get(prefix + 'step')?.data).toMatchObject({title: '保留层级', parentTaskId: 'b'});
		expect(data.has(tasksKey)).toBe(false);
	});

	it('does not overwrite a newer revision or remove concurrent inserts', async () => {
		useNative();
		native.put({ _id: prefix + 'a', data: task('a') });
		native.allDocs.mockImplementationOnce(() => {
			const snapshot = [...native.docs.values()];
			native.put({ ...snapshot[0]!, data: task('a', { title: '同步编辑' }) });
			native.put({ _id: prefix + 'b', data: task('b') });
			return snapshot;
		});
		await expect(call('todo_update_task', {task_id: 'a', group: '工作'})).rejects.toThrow();
		expect(native.docs.get(prefix + 'a')?.data).toMatchObject({title: '同步编辑', group: ''});
		expect(native.docs.has(prefix + 'b')).toBe(true);
	});

	it('keeps unmigrated checklist items when the parent already has a native document', async () => {
		useNative();
		seed(task('a', {subtasks: [{id: 'step', title: '迁移中', completed: true}]}));
		native.put({ _id: prefix + 'a', data: task('a', { title: '已迁移' }) });
		expect(await call('todo_get_task', {task_id: 'a'})).toMatchObject({children: [{ id: 'step', status: 'done' }]});
		expect(data.has(tasksKey)).toBe(true);
	});

	it('does not clobber a concurrent edit when rollback itself conflicts', async () => {
		useNative();
		for (const id of ['a','b']) native.put({ _id: prefix + id, data: task(id) });
		const put = native.put.getMockImplementation()!;
		native.put.mockImplementationOnce(put).mockImplementationOnce(() => {
			put({...native.docs.get(prefix + 'a')!, data: task('a', {title: '其他窗口已保存'})});
			return {error: true, name: 'conflict'};
		});
		await expect(call('todo_bulk_update', {task_ids: ['a','b'], priority: 'high'})).rejects.toThrow('未能回滚');
		expect(native.docs.get(prefix + 'a')?.data).toMatchObject({title: '其他窗口已保存'});
	});

	it('rolls back the first changed document when a later batch write fails', async () => {
		useNative();
		for (const id of ['a','b']) native.put({ _id: prefix + id, data: task(id) });
		const put = native.put.getMockImplementation()!;
		native.put.mockImplementationOnce(put).mockImplementationOnce(() => ({error: true, name: 'conflict'}));
		await expect(call('todo_bulk_update', {task_ids: ['a','b'], priority: 'high'})).rejects.toThrow();
		expect([...native.docs.values()].map(doc => doc.data)).toEqual([task('a'), task('b')]);
	});

	it('deduplicates IDs and excludes blocked branches from an accompanying archive operation', async () => {
		seed(task('a'), task('b', {parentTaskId: 'a'}), task('c'));
		const result = await call('todo_bulk_update', { task_ids: ['a', 'c', 'c'], status: 'done', archived: true });
		expect(result).toMatchObject({ updated: 1, blocked: ['a'] });
		expect(await call('todo_search_tasks', { archived: true })).toMatchObject({tasks: [expect.objectContaining({ id: 'c' })]});
	});

	it('keeps overdue-only tasks distinct from tasks with a configured reminder', async () => {
		seed(task('a', {dueEnd: 1}), task('b', {dueEnd: 1, reminderOffset: 0}));
		expect(await call('todo_list_due_reminders', {include_overdue: false})).toMatchObject({reminders: [expect.objectContaining({id: 'b'})]});
		expect(await call('todo_list_due_reminders')).toMatchObject({total: 2});
	});

	it('never reports a storage failure as zero focus minutes', async () => {
		data.set('jianyue.pomodoro.history', 'incomplete');
		await expect(call('todo_get_review')).rejects.toThrow();
	});

	it('does not broaden an explicit empty-group query to all groups', async () => {
		seed(task('none'), task('work', {group: '工作'}));
		expect(await call('todo_get_overview', {group: ''})).toMatchObject({total: 1});
		expect(await call('todo_search_tasks', {group: ''})).toMatchObject({tasks: [expect.objectContaining({id: 'none'})]});
	});

	it('does not re-arm acknowledged reminders on identical updates or carry an old snooze to a new deadline', async () => {
		const due_end = '2026-04-10T14:00:00Z';
		seed(task('a', { dueEnd: Date.parse(due_end), reminderOffset: 30, remindedAt: 1, snoozedUntil: 2 }));
		await call('todo_update_task', {task_id: 'a', due_end, reminder_offset: 30});
		expect(JSON.parse(data.get(tasksKey)!)[0]).toMatchObject({remindedAt: 1, snoozedUntil: 2});
		await call('todo_update_task', {task_id: 'a', due_end: '2026-04-11T14:00:00Z'});
		const [updated] = JSON.parse(data.get(tasksKey)!);
		expect(updated).not.toHaveProperty('remindedAt');
		expect(updated).not.toHaveProperty('snoozedUntil');
	});

	it('rejects a repeat interval or reminder that cannot produce a valid timestamp', async () => {
		await expect(call('todo_create_task', {title: '循环', repeat: {type: 'daily', interval: 1e20}})).rejects.toThrow('repeat');
		await expect(call('todo_create_task', {title: '提醒', due_end: '2026-12-09', reminder_offset: 1e20})).rejects.toThrow('reminder_offset');
		expect(data.has(tasksKey)).toBe(false);
	});

	it('inherits the saved UI template date rule unless the caller supplies dates', async () => {
		const date = new Date(2026, 5, 12).getTime();
		data.set(templatesKey, JSON.stringify([{ id: 'tpl', title: '任务', dateRule: { type: 'fixed', date }, reminderOffset: 15 }]));
		const applied = await call('todo_apply_template', {template_id: 'tpl'}) as {task_id: string};
		expect(await call('todo_get_task', {task_id: applied.task_id})).toMatchObject({
			all_day: true, reminder_offset: 15, due_end: new Date(2026, 5, 12, 23, 59, 59, 999).toISOString(),
		});
		const override = await call('todo_apply_template', {template_id: 'tpl', due_end: '2026-06-14T15:00:00Z'}) as {task_id: string};
		expect(await call('todo_get_task', {task_id: override.task_id})).toMatchObject({all_day: false, due_end: '2026-06-14T15:00:00.000Z'});
	});

	it('lists legacy template steps and resolves omitted defaults on nested saved steps', async () => {
		data.set(templatesKey, JSON.stringify([
			{id: 'old', title: '旧模板', subtasks: [{title: '核对'}]},
			{id: 'nested', title: '新模板', priority: 'high', childTasks: [{title: '检查', tags: ['QA'], children: [{title: '确认'}]}]},
		]));
		expect(await call('todo_list_templates')).toMatchObject({templates: [
			{child_tasks: [{title: '核对'}]}, {children: ['检查']},
		]});
		await call('todo_apply_template', {template_id: 'nested'});
		const [, child, grandchild] = JSON.parse(data.get(tasksKey)!);
		expect(grandchild).toMatchObject({title: '确认', priority: 'high', tags: ['QA'], parentTaskId: child.id});
	});

	it('uses local calendar days for review trends across clock changes', async ({onTestFinished}) => {
		vi.useFakeTimers();
		onTestFinished(() => vi.useRealTimers());
		vi.setSystemTime(new Date(2026, 2, 10, 12));
		seed(task('a', {status: 'done', completedAt: new Date(2026, 2, 7, 12).getTime()}));
		expect(await call('todo_get_review')).toMatchObject({completion_trend: expect.arrayContaining([{date: '03-07', count: 1}])});
	});

	it('keeps recurring all-day ranges on their calendar days across a clock change', async () => {
		const {id} = await call('todo_create_task', {
			title: '轮班', due_start: '2026-03-06', due_end: '2026-03-07', all_day: true,
			repeat: {type: 'daily', interval: 1},
		}) as {id: string};
		await call('todo_update_task', {task_id: id, status: 'done'});
		expect(JSON.parse(data.get(tasksKey)!)[1]).toMatchObject({
			dueStart: new Date(2026, 2, 7).getTime(), dueEnd: new Date(2026, 2, 8, 23, 59, 59, 999).getTime(),
		});
	});

	it('accepts legacy numeric task dates, but rejects malformed legacy date strings', async () => {
		const { id } = await call('todo_create_task', {title: '旧客户端', due_date: 100}) as {id: string};
		expect(await call('todo_get_task', {task_id: id})).toMatchObject({ due_end: new Date(100).toISOString() });
		await expect(call('todo_create_task', { title: '无效日期', due_date: '2026-02-31' })).rejects.toThrow('due_date');
	});

	it('rejects moving a subtree with a repeating descendant beneath a repeating parent', async () => {
		const repeat = { type: 'daily', interval: 1 };
		seed(task('a', {repeat}), task('b'), task('c', {parentTaskId: 'b', repeat}));
		const before = data.get(tasksKey);
		await expect(call('todo_update_task', {task_id: 'b', parent_task_id: 'a'})).rejects.toThrow('重复');
		expect(data.get(tasksKey)).toBe(before);
	});
});

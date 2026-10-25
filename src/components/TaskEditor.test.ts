import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { taskService } from '../services/taskService';
import { templateService } from '../services/templateService';
import type { Task, TaskTemplate } from '../types/task';
import TaskEditor from './TaskEditor.vue';

const mounts: Array<() => void> = [];

describe('TaskEditor three-level navigation', () => {
	it('shows the child input without a third-level hint for a root task', async () => {
		const root = taskService.create({ title: '一级任务', status: 'todo', priority: 'medium', tags: [], group: '', description: '' });
		taskService.addSubtask(root.id, '二级任务');
		const editor = await mountEditor(taskService.getById(root.id)!);
		expect(editor.querySelector('.subtask-create-panel')).not.toBeNull();
		expect(editor.querySelector('.subtask-context-hint')).toBeNull();
	});
	it('marks an orphaned task for repair and prevents adding deeper children', async () => {
		const orphan: Task = {
			id: 'orphan', title: '遗留任务', status: 'todo', priority: 'medium', tags: [], group: '',
			description: '', subtasks: [], createdAt: 1, updatedAt: 1, parentTaskId: 'missing',
		};
		taskService.replaceAll([orphan]);
		const editor = await mountEditor(orphan);
		expect(editor.textContent).toContain('层级待整理');
		expect(editor.querySelector('.subtask-create-panel')).toBeNull();
	});
	it('moves a subtree to another valid parent and omits targets that would exceed three levels', async () => {
		const rootA = taskService.create({ title: '项目 A', status: 'todo', priority: 'medium', tags: [], group: '', description: '' });
		const rootB = taskService.create({ title: '项目 B', status: 'todo', priority: 'medium', tags: [], group: '', description: '' });
		const secondA = taskService.addSubtask(rootA.id, '阶段')!;
		taskService.addSubtask(secondA.id, '执行项');
		const secondB = taskService.addSubtask(rootB.id, '其他阶段')!;
		const confirmMove = vi.spyOn(window, 'confirm').mockReturnValue(true);
		const editor = await mountEditor(taskService.getById(secondA.id)!);
		const select = editor.querySelector<HTMLSelectElement>('.task-parent-select')!;
		expect(Array.from(select.options).map((option) => option.value)).not.toContain(secondB.id);
		select.value = rootB.id;
		select.dispatchEvent(new Event('change', { bubbles: true }));
		await nextTick();
		expect(confirmMove).toHaveBeenCalledWith(expect.stringContaining('1 项下级任务'));
		expect(taskService.getById(secondA.id)?.parentTaskId).toBe(rootB.id);
		expect(editor.querySelector('.task-path')?.textContent).toContain('项目 B');
	});
	it('applies a nested template to an existing task without losing its grandchild', async () => {
		const root = taskService.create({ title: '原任务', status: 'todo', priority: 'medium', tags: [], group: '', description: '' });
		templateService.create({
			name: '发布流程', title: '发布网站', priority: 'medium',
			childTasks: [{ title: '准备内容', priority: 'medium', tags: [], group: '', description: '',
				children: [{ title: '校对文案', priority: 'medium', tags: [], group: '', description: '' }] }],
		});
		const editor = await mountEditor(root);
		editor.querySelector<HTMLButtonElement>('[data-testid="template-menu-trigger"]')!.click();
		await nextTick();
		const apply = Array.from(editor.querySelectorAll<HTMLButtonElement>('[data-testid="template-menu"] button'))
			.find((button) => button.textContent?.trim() === '套用模板')!;
		apply.click();
		await nextTick();
		const second = taskService.getChildTasks(root.id)[0]!;
		expect(taskService.getChildTasks(second.id).map((task) => task.title)).toEqual(['校对文案']);
	});
	it('creates all three levels when applying a template to a new task draft', async () => {
		templateService.create({
			name: '发布流程', title: '发布网站', priority: 'medium',
			childTasks: [{ title: '准备内容', priority: 'medium', tags: [], group: '', description: '',
				children: [{ title: '校对文案', priority: 'medium', tags: [], group: '', description: '' }] }],
		});
		const editor = await mountEditor();
		editor.querySelector<HTMLButtonElement>('[data-testid="template-menu-trigger"]')!.click();
		await nextTick();
		Array.from(editor.querySelectorAll<HTMLButtonElement>('[data-testid="template-menu"] button'))
			.find((button) => button.textContent?.trim() === '套用模板')!.click();
		await nextTick();
		Array.from(editor.querySelectorAll<HTMLButtonElement>('button'))
			.find((button) => button.textContent?.trim() === '创建任务')!.click();
		await nextTick();
		const root = taskService.getAll().find((task) => task.title === '发布网站')!;
		const second = taskService.getChildTasks(root.id)[0]!;
		expect(taskService.getChildTasks(second.id).map((task) => task.title)).toEqual(['校对文案']);
	});
	it('lets a second-level task create a third-level task and shows its full path', async () => {
		const root = taskService.create({ title: '发布网站', status: 'todo', priority: 'medium', tags: [], group: '', description: '' });
		const second = taskService.addSubtask(root.id, '准备内容')!;
		const editor = await mountEditor(taskService.getById(second.id)!);
		expect(editor.querySelector('.task-path')?.textContent).toContain('发布网站');
		expect(editor.querySelector('.subtask-create-panel')).not.toBeNull();
		const input = editor.querySelector<HTMLInputElement>('.subtask-create-panel input')!;
		input.value = '校对文案';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		editor.querySelector<HTMLButtonElement>('.subtask-create-panel .smart-input-submit')!.click();
		await nextTick();
		expect(taskService.getChildTasks(second.id).map((task) => task.title)).toEqual(['校对文案']);
	});
	it('explains that adding work reopened a completed parent', async () => {
		const root = taskService.create({ title: '已完成任务', status: 'done', priority: 'medium', tags: [], group: '', description: '' });
		const editor = await mountEditor(root);
		const input = editor.querySelector<HTMLInputElement>('.subtask-create-panel input')!;
		input.value = '追加检查';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		await nextTick();
		editor.querySelector<HTMLButtonElement>('.subtask-create-panel .smart-input-submit')!.click();
		await nextTick();
		expect(editor.querySelector('[role="status"]')?.textContent).toContain('已恢复上级任务');
		expect(taskService.getById(root.id)?.status).toBe('doing');
	});

	it('does not offer a child-create action at level three', async () => {
		const root = taskService.create({ title: '发布网站', status: 'todo', priority: 'medium', tags: [], group: '', description: '' });
		const second = taskService.addSubtask(root.id, '准备内容')!;
		const third = taskService.addSubtask(second.id, '校对文案')!;
		const editor = await mountEditor(taskService.getById(third.id)!);
		expect(editor.querySelector('.task-path')?.textContent).toContain('发布网站');
		expect(editor.querySelector('.subtask-create-panel')).toBeNull();
		expect(editor.textContent).toContain('新增同级任务');
	});
});


const mountEditor = async (task?: Task, onUpdateModelValue?: (value: boolean) => void): Promise<HTMLElement> => {
	const root = document.createElement('div');
	document.body.append(root);
	const app = createApp(TaskEditor, { modelValue: true, task, 'onUpdate:modelValue': onUpdateModelValue });
	app.mount(root);
	mounts.push(() => {
		app.unmount();
		root.remove();
	});
	await nextTick();
	const editor = document.body.querySelector<HTMLElement>('.task-editor');
	if (!editor) throw new Error('Task editor did not mount');
	return editor;
};

beforeEach(() => {
	Object.defineProperty(window, 'utools', {
		configurable: true,
		value: {
			dbStorage: {
				getItem: vi.fn(() => null),
				setItem: vi.fn(),
				removeItem: vi.fn(),
			},
			shellOpenExternal: vi.fn(),
		},
	});
	window.services = {
		...window.services,
		fetchPageTitle: vi.fn(async () => 'Example Site'),
	} as unknown as typeof window.services;
});

afterEach(() => {
	while (mounts.length > 0) mounts.pop()?.();
	document.body.innerHTML = '';
	vi.restoreAllMocks();
});

describe('TaskEditor compact layout', () => {
	it('keeps large content in the main column and aggregates properties in one panel', async () => {
		const editor = await mountEditor();

		const body = editor.querySelector('.task-editor-body');
		expect(body?.querySelector(':scope > .editor-main-column')).not.toBeNull();
		expect(body?.querySelector(':scope > .editor-properties-panel')).not.toBeNull();
		expect(editor.querySelectorAll('.editor-properties-panel')).toHaveLength(1);
		expect(editor.querySelector('.editor-main-column .desc-card')).not.toBeNull();
		expect(editor.querySelector('.editor-main-column .subtask-card')).not.toBeNull();
		expect(editor.querySelector('.editor-properties-panel .organization-section')).not.toBeNull();
		expect(editor.querySelector('.editor-properties-panel .planning-section')).not.toBeNull();
	});

	it('opens the complete template menu from the title workspace', async () => {
		const editor = await mountEditor();
		const trigger = editor.querySelector<HTMLButtonElement>('[data-testid="template-menu-trigger"]');
		expect(trigger).not.toBeNull();
		expect(editor.querySelector('[data-testid="template-menu"]')).toBeNull();

		trigger?.click();
		await nextTick();

		const menu = editor.querySelector('[data-testid="template-menu"]');
		expect(menu).not.toBeNull();
		expect(menu?.textContent).toContain('套用模板');
		expect(menu?.textContent).toContain('保存当前为模板');
		expect(trigger?.getAttribute('aria-expanded')).toBe('true');
		expect(menu?.contains(document.activeElement)).toBe(true);
	});

	it('closes the template popover with Escape and restores trigger focus', async () => {
		const editor = await mountEditor();
		const trigger = editor.querySelector<HTMLButtonElement>('[data-testid="template-menu-trigger"]');
		trigger?.click();
		await nextTick();

		document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
		await nextTick();

		expect(editor.querySelector('[data-testid="template-menu"]')).toBeNull();
		expect(document.activeElement).toBe(trigger);
	});

	it('closes the task editor with Ctrl+Shift+W', async () => {
		const updates: boolean[] = [];
		await mountEditor(undefined, (value) => updates.push(value));
		const event = new KeyboardEvent('keydown', {
			key: 'W',
			ctrlKey: true,
			shiftKey: true,
			bubbles: true,
			cancelable: true,
		});

		document.dispatchEvent(event);
		await nextTick();

		expect(updates).toEqual([false]);
		expect(event.defaultPrevented).toBe(true);
	});

	it('closes the task editor with Cmd+Shift+W', async () => {
		const updates: boolean[] = [];
		await mountEditor(undefined, (value) => updates.push(value));
		const event = new KeyboardEvent('keydown', {
			key: 'W',
			metaKey: true,
			shiftKey: true,
			bubbles: true,
			cancelable: true,
		});

		document.dispatchEvent(event);
		await nextTick();

		expect(updates).toEqual([false]);
		expect(event.defaultPrevented).toBe(true);
	});

	it('persists template children when applying a template to an existing task', async () => {
		const task: Task = {
			id: 'task-1', title: 'Existing', status: 'todo', priority: 'medium', tags: [], group: '',
			description: '', subtasks: [], createdAt: 1, updatedAt: 1,
		};
		const template: TaskTemplate = {
			id: 'tpl-1', name: 'Launch', title: 'Launch project', priority: 'high', tags: ['work'],
			group: 'Project', description: 'Plan', subtasks: [], children: ['Ship'],
			childTasks: [{ title: 'Ship', priority: 'high', tags: ['work'], group: 'Project', description: 'Release it' }],
			createdAt: 1, updatedAt: 1,
		};
		vi.spyOn(templateService, 'list').mockReturnValue([template]);
		vi.spyOn(templateService, 'buildDraft').mockReturnValue({
			task: { title: template.title, status: 'todo', priority: 'high', tags: ['work'], group: 'Project', description: 'Plan', subtasks: [] },
			children: [{ title: 'Ship', status: 'todo', priority: 'high', tags: ['work'], group: 'Project', description: 'Release it', subtasks: [] }],
		});
		vi.spyOn(taskService, 'getById').mockReturnValue(task);
		vi.spyOn(taskService, 'getChildTasks').mockReturnValue([]);
		const saveSpy = vi.spyOn(taskService, 'saveTask').mockImplementation((input) => ({
			id: input.id ?? 'child-1', title: input.title, status: input.status, priority: input.priority,
			tags: [...input.tags], group: input.group, description: input.description, subtasks: [],
			createdAt: input.createdAt ?? 1, updatedAt: input.updatedAt ?? 1,
			...(input.parentTaskId === undefined ? {} : { parentTaskId: input.parentTaskId }),
		}));
		const editor = await mountEditor(task);

		editor.querySelector<HTMLButtonElement>('[data-testid="template-menu-trigger"]')?.click();
		await nextTick();
		const applyButton = Array.from(editor.querySelectorAll<HTMLButtonElement>('[data-testid="template-menu"] button'))
			.find((button) => button.textContent?.trim() === '套用模板');
		applyButton?.click();
		await nextTick();

		expect(saveSpy).toHaveBeenCalledWith(expect.objectContaining({
			parentTaskId: 'task-1',
			title: 'Ship',
			description: 'Release it',
		}));
		expect(document.activeElement).toBe(editor.querySelector('#task-editor-title-input'));
	});

	it('keeps deadline, reminder and repeat controls together in the planning section', async () => {
		const editor = await mountEditor();
		const planning = editor.querySelector('.planning-section');

		expect(planning?.textContent).toContain('截止');
		expect(planning?.textContent).toContain('提醒');
		expect(planning?.textContent).toContain('重复');
		expect(planning?.querySelector('.due-add-btn')).not.toBeNull();
		expect(planning?.querySelector('.planning-options-grid')).not.toBeNull();
		expect(planning?.querySelector('.reminder-select')).not.toBeNull();
		expect(planning?.querySelector('.repeat-type-select')).not.toBeNull();
	});

	it('uses a single compact header row without a redundant detail kicker', async () => {
		const editor = await mountEditor();

		expect(editor.querySelector('.task-editor-kicker')).toBeNull();
		expect(editor.querySelector('.task-editor-heading-row')).not.toBeNull();
	});

	it('closes the template popover when the editor closes', async () => {
		const editor = await mountEditor();
		editor.querySelector<HTMLButtonElement>('[data-testid="template-menu-trigger"]')?.click();
		await nextTick();

		editor.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')?.click();
		await nextTick();

		expect(editor.querySelector('[data-testid="template-menu"]')).toBeNull();
	});

	it('offers a smart menu for a pasted URL and inserts the fetched page title', async () => {
		const editor = await mountEditor();
		editor.querySelector<HTMLElement>('.desc-preview')?.click();
		await nextTick();
		const textarea = editor.querySelector<HTMLTextAreaElement>('#task-description-input');
		expect(textarea).not.toBeNull();
		textarea!.focus();
		textarea!.setSelectionRange(0, 0);
		const clipboard = { getData: () => 'https://example.com/docs' } as unknown as DataTransfer;
		const pasteEvent = new Event('paste', { bubbles: true, cancelable: true });
		Object.defineProperty(pasteEvent, 'clipboardData', { value: clipboard });
		textarea!.dispatchEvent(pasteEvent);
		await nextTick();
		await Promise.resolve();

		expect(editor.querySelector('.link-paste-menu')).not.toBeNull();
		editor.querySelector<HTMLButtonElement>('.link-paste-menu .btn-ghost')?.click();
		await nextTick();
		editor.querySelector<HTMLInputElement>('#link-label-input')!.value = '文档';
		editor.querySelector<HTMLInputElement>('#link-label-input')?.dispatchEvent(new Event('input', { bubbles: true }));
		editor.querySelector<HTMLButtonElement>('.link-paste-menu .btn-primary')?.click();
		await nextTick();

		expect(textarea!.value).toBe('[文档](https://example.com/docs)');
	});

	it('does not intercept pasted ordinary text', async () => {
		const editor = await mountEditor();
		editor.querySelector<HTMLElement>('.desc-preview')?.click();
		await nextTick();
		const textarea = editor.querySelector<HTMLTextAreaElement>('#task-description-input')!;
		const clipboard = { getData: () => '普通文本 https://example.com' } as unknown as DataTransfer;
		const event = new Event('paste', { bubbles: true, cancelable: true });
		Object.defineProperty(event, 'clipboardData', { value: clipboard });
		textarea.dispatchEvent(event);

		expect(event.defaultPrevented).toBe(false);
		expect(editor.querySelector('.link-paste-menu')).toBeNull();
	});

	it('opens the title input automatically when fetching a pasted URL title fails', async () => {
		vi.mocked(window.services.fetchPageTitle).mockRejectedValueOnce(new Error('network error'));
		const editor = await mountEditor();
		editor.querySelector<HTMLElement>('.desc-preview')?.click();
		await nextTick();
		const textarea = editor.querySelector<HTMLTextAreaElement>('#task-description-input')!;
		textarea.focus();
		textarea.setSelectionRange(0, 0);
		const pasteEvent = new Event('paste', { bubbles: true, cancelable: true });
		Object.defineProperty(pasteEvent, 'clipboardData', {
			value: { getData: () => 'https://example.com/docs' },
		});
		textarea.dispatchEvent(pasteEvent);
		await nextTick();
		await Promise.resolve();
		await nextTick();

		const input = editor.querySelector<HTMLInputElement>('#link-label-input');
		expect(input).not.toBeNull();
		expect(input?.value).toBe('https://example.com/docs');
		expect(document.activeElement).toBe(input);

		if (!input) throw new Error('Link title input did not render');
		input.value = '手动标题';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		editor.querySelector<HTMLButtonElement>('.link-paste-menu .btn-primary')?.click();
		await nextTick();

		expect(textarea.value).toBe('[手动标题](https://example.com/docs)');
	});

	it('opens an https preview link in the system browser without entering edit mode', async () => {
		const shellOpenExternal = vi.mocked(window.utools!.shellOpenExternal!);
		const editor = await mountEditor({
			id: 'task-1', title: '任务', status: 'todo', priority: 'medium', tags: [], group: '',
			description: '[文档](https://example.com/docs)', subtasks: [], createdAt: 1, updatedAt: 1,
		});
		const link = editor.querySelector<HTMLAnchorElement>('.desc-preview a');
		expect(link).not.toBeNull();

		link?.click();
		await nextTick();

		expect(shellOpenExternal).toHaveBeenCalledWith('https://example.com/docs');
		expect(editor.querySelector('#task-description-input')).toBeNull();
	});

	it('does not open non-web preview links or enter edit mode', async () => {
		const shellOpenExternal = vi.mocked(window.utools!.shellOpenExternal!);
		const editor = await mountEditor({
			id: 'task-1', title: '任务', status: 'todo', priority: 'medium', tags: [], group: '',
			description: '[邮件](mailto:test@example.com)', subtasks: [], createdAt: 1, updatedAt: 1,
		});
		const link = editor.querySelector<HTMLAnchorElement>('.desc-preview a');
		expect(link).not.toBeNull();

		link?.click();
		await nextTick();

		expect(shellOpenExternal).not.toHaveBeenCalled();
		expect(editor.querySelector('#task-description-input')).toBeNull();
	});
});

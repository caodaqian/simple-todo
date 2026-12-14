import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, defineComponent, h, nextTick, ref } from 'vue';
import luteSource from 'vditor/dist/js/lute/lute.min.js?raw';
import localeSource from 'vditor/dist/js/i18n/zh_CN.js?raw';
import iconsSource from 'vditor/dist/js/icons/ant.js?raw';
import highlightSource from 'vditor/dist/js/highlight.js/highlight.min.js?raw';
import { taskService } from '../services/taskService';
import { templateService } from '../services/templateService';
import type { Task, TaskTemplate } from '../types/task';
import TaskEditor from './TaskEditor.vue';

const mounts: Array<() => void> = [];
const innerTextDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'innerText');

const getDescriptionInput = async (root: ParentNode): Promise<HTMLElement> => {
	await vi.waitFor(() => expect(root.querySelector('.vditor-ir [contenteditable="true"]')).not.toBeNull());
	return root.querySelector<HTMLElement>('.vditor-ir [contenteditable="true"]')!;
};

const writeDescription = (input: HTMLElement, text: string): void => {
	const paragraph = document.createElement('p');
	paragraph.dataset.block = '0';
	paragraph.textContent = text;
	input.replaceChildren(paragraph);
	input.dispatchEvent(new Event('input', { bubbles: true }));
};

const selectDescription = (input: HTMLElement, offset?: number): void => {
	input.focus();
	const range = document.createRange();
	if (offset !== undefined && input.querySelector('p')?.firstChild) {
		range.setStart(input.querySelector('p')!.firstChild!, offset);
	} else {
		range.selectNodeContents(input);
	}
	range.collapse(offset === undefined);
	window.getSelection()!.removeAllRanges();
	window.getSelection()!.addRange(range);
};

const pasteText = (input: HTMLElement, text: string): Event => {
	const event = new Event('paste', { bubbles: true, cancelable: true });
	Object.defineProperty(event, 'clipboardData', { value: {
		files: [], items: [], types: ['text/plain'], getData: (type: string) => type === 'text/plain' ? text : '',
	} });
	input.dispatchEvent(event);
	return event;
};

beforeAll(() => {
	window.eval(luteSource);
	window.eval(localeSource);
	window.eval(highlightSource);
	vi.stubGlobal('Lute', (window as unknown as { Lute: unknown }).Lute);
});

describe('TaskEditor three-level navigation', () => {
	it('completes a second-level task from its own details while a parallel branch remains incomplete', async () => {
		const root = taskService.create({ title: '一级任务', status: 'doing', priority: 'medium', tags: [], group: '', description: '' });
		const second = taskService.addSubtask(root.id, '当前二级任务')!;
		const parallel = taskService.addSubtask(root.id, '并行二级任务')!;
		taskService.addSubtask(parallel.id, '并行三级任务');
		taskService.changeStatus(second.id, 'doing');
		const editor = await mountEditor(taskService.getById(second.id)!);
		editor.querySelector<HTMLButtonElement>('.title-workspace-actions .task-quick-actions__status--doing')!.click();
		await nextTick();
		expect(taskService.getById(second.id)?.status).toBe('done');
		expect(taskService.getById(parallel.id)?.status).toBe('todo');
		expect(document.querySelector('.completion-blocked-dialog')).toBeNull();
	});

	it('completes a second-level task from its parent details while a sibling remains incomplete', async () => {
		const root = taskService.create({ title: '一级任务', status: 'doing', priority: 'medium', tags: [], group: '', description: '' });
		const second = taskService.addSubtask(root.id, '当前二级任务')!;
		const parallel = taskService.addSubtask(root.id, '并行二级任务')!;
		taskService.changeStatus(second.id, 'doing');
		const editor = await mountEditor(taskService.getById(root.id)!);
		editor.querySelector<HTMLButtonElement>('.subtask-item .task-quick-actions__status--doing')!.click();
		await nextTick();
		expect(taskService.getById(second.id)?.status).toBe('done');
		expect(taskService.getById(parallel.id)?.status).toBe('todo');
		expect(taskService.getById(root.id)?.status).toBe('doing');
		expect(document.querySelector('.completion-blocked-dialog')).toBeNull();
	});

	it('shows only the selected second-level task and its children when completion is blocked', async () => {
		const root = taskService.create({ title: '一级任务', status: 'doing', priority: 'medium', tags: [], group: '', description: '' });
		const second = taskService.addSubtask(root.id, '当前二级任务')!;
		taskService.addSubtask(second.id, '当前三级任务');
		taskService.addSubtask(root.id, '并行二级任务');
		taskService.changeStatus(second.id, 'doing');
		const editor = await mountEditor(taskService.getById(root.id)!);
		editor.querySelector<HTMLButtonElement>('.subtask-item .task-quick-actions__status--doing')!.click();
		await nextTick();
		expect(taskService.getById(second.id)?.status).toBe('doing');
		const dialog = document.querySelector('.completion-blocked-dialog')!;
		expect(dialog.textContent).toContain('当前二级任务');
		expect(dialog.textContent).toContain('待办 1 项');
		expect(dialog.textContent).not.toContain('并行二级任务');
	});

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
	await vi.waitFor(() => expect(editor.querySelector('.vditor-ir [contenteditable="true"]')).not.toBeNull());
	return editor;
};

beforeEach(() => {
	Object.defineProperty(HTMLElement.prototype, 'innerText', {
		configurable: true,
		get() { return this.textContent ?? ''; },
		set(value: string) { this.textContent = value; },
	});
	const append = document.head.append.bind(document.head);
	vi.spyOn(document.head, 'append').mockImplementation((...nodes: Array<Node | string>) => {
		append(...nodes);
		for (const node of nodes) {
			if (!(node instanceof HTMLScriptElement) || !node.src.includes('/icons/ant.js')) continue;
			queueMicrotask(() => { window.eval(iconsSource); node.dispatchEvent(new Event('load')); });
		}
	});
	Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn((command: string, _ui: boolean, value: string) => {
		if (command !== 'insertHTML' && command !== 'insertText') return false;
		const selection = window.getSelection();
		if (!selection?.rangeCount) return false;
		const range = selection.getRangeAt(0);
		range.deleteContents();
		const fragment = command === 'insertHTML' ? range.createContextualFragment(value) : document.createTextNode(value);
		const last = fragment.lastChild ?? fragment;
		range.insertNode(fragment);
		range.setStartAfter(last);
		range.collapse(true);
		selection.removeAllRanges();
		selection.addRange(range);
		return true;
	}) });
	for (const id of ['vditorLuteScript', 'vditorI18nScriptzh_CN', 'vditorIconScript', 'vditorHljsScript']) {
		if (document.getElementById(id)) continue;
		const script = document.createElement('script');
		script.id = id;
		document.head.append(script);
	}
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
	vi.useRealTimers();
	while (mounts.length > 0) mounts.pop()?.();
	document.body.innerHTML = '';
	vi.restoreAllMocks();
	if (innerTextDescriptor) Object.defineProperty(HTMLElement.prototype, 'innerText', innerTextDescriptor);
	else Reflect.deleteProperty(HTMLElement.prototype, 'innerText');
});

describe('TaskEditor 自动保存', () => {
	it('描述编辑器跟随项目的 mocha 与 latte 主题切换', async () => {
		const previousTheme = document.documentElement.dataset.theme;
		try {
			document.documentElement.dataset.theme = 'mocha';
			const editor = await mountEditor();
			await vi.waitFor(() => expect(editor.querySelector('.markdown-editor__surface')?.classList.contains('vditor--dark')).toBe(true));
			document.documentElement.dataset.theme = 'latte';
			await vi.waitFor(() => expect(editor.querySelector('.markdown-editor__surface')?.classList.contains('vditor--dark')).toBe(false));
			document.documentElement.dataset.theme = 'mocha';
			await vi.waitFor(() => expect(editor.querySelector('.markdown-editor__surface')?.classList.contains('vditor--dark')).toBe(true));
		} finally {
			if (previousTheme === undefined) delete document.documentElement.dataset.theme;
			else document.documentElement.dataset.theme = previousTheme;
		}
	});

	it('编辑 JSON 代码块实时着色且保存导出不混入高亮标记', async () => {
		vi.stubGlobal('Highlight', class extends Set<AbstractRange> {
			constructor(...ranges: AbstractRange[]) { super(ranges); }
		});
		vi.stubGlobal('CSS', { highlights: new Map<string, Set<Range>>() });
		try {
			const markdown = '```json\n{"name":"任务","count":2,"done":false}\n```';
			const task = taskService.create({ title: '代码高亮', status: 'todo', priority: 'medium', tags: [], group: '', description: markdown });
			const editor = await mountEditor(task);
			await vi.waitFor(() => expect(CSS.highlights.get('jianyue-code-property')?.size).toBeGreaterThan(0));
			const code = editor.querySelector<HTMLElement>('.vditor-ir__marker--pre > code')!;
			expect(code.querySelector('span')).toBeNull();
			code.textContent = '{"name":"修改","count":42,"done":true}\n';
			code.focus();
			const range = document.createRange();
			range.setStart(code.firstChild!, 10);
			range.collapse(true);
			window.getSelection()!.removeAllRanges();
			window.getSelection()!.addRange(range);
			code.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '改' }));
			await vi.waitFor(() => expect([...(CSS.highlights.get('jianyue-code-number') ?? [])].map((range) => range.toString())).toContain('42'));
			editor.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click();
			expect(taskService.getById(task.id)?.description).toBe('```json\n{"name":"修改","count":42,"done":true}\n```\n');
			expect(taskService.exportTasks()).not.toMatch(/hljs-|jianyue-code-|contenteditable/);
			while (mounts.length) mounts.pop()?.();
			expect(CSS.highlights.has('jianyue-code-number')).toBe(false);
		} finally {
			while (mounts.length) mounts.pop()?.();
			vi.unstubAllGlobals();
		}
	});

	it.each([
		['  {|}', '  {\n    |\n  }', false],
		['  [|]', '  [\n    |\n  ]', false],
		['  "a": 1,|', '  "a": 1,\n  |', false],
		['  {|}', '  {\n|}', true],
	])('代码回车 %s 保持正确光标并立即保存 Markdown', async (marked, expected, shift) => {
		const task = taskService.create({ title: '回车验收', status: 'todo', priority: 'medium', tags: [], group: '', description: '```json\n' + marked.replace('|', '') + '\n```' });
		const editor = await mountEditor(task);
		const input = await getDescriptionInput(editor);
		const code = input.querySelector('code')!;
		input.focus();
		const range = document.createRange();
		range.setStart(code.firstChild!, marked.indexOf('|'));
		range.collapse(true);
		window.getSelection()!.removeAllRanges();
		window.getSelection()!.addRange(range);
		input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: shift, bubbles: true, cancelable: true }));
		const updatedCode = input.querySelector('code')!;
		expect(updatedCode.textContent?.replace(/\u00a0/g, ' ')).toBe(expected.replace('|', '') + '\n');
		const caret = document.createRange();
		caret.selectNodeContents(updatedCode);
		caret.setEnd(window.getSelection()!.anchorNode!, window.getSelection()!.anchorOffset);
		expect(caret.toString().length).toBe(expected.indexOf('|'));
		editor.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click();
		expect(taskService.getById(task.id)?.description).toBe('```json\n' + expected.replace('|', '') + '\n```\n');
	});

	it('代码正文多文本节点和同行选区回车只替换选中内容', async () => {
		const task = taskService.create({ title: '选区验收', status: 'todo', priority: 'medium', tags: [], group: '', description: '```json\n  abcdef\n```' });
		const editor = await mountEditor(task);
		const input = await getDescriptionInput(editor);
		const code = input.querySelector('code')!;
		code.replaceChildren(document.createTextNode('  ab'), document.createTextNode('cdef\n'));
		const range = document.createRange();
		range.setStart(code.firstChild!, 3);
		range.setEnd(code.lastChild!, 2);
		window.getSelection()!.removeAllRanges();
		window.getSelection()!.addRange(range);
		input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
		expect(input.querySelector('code')?.textContent?.replace(/\u00a0/g, ' ')).toBe('  a\n  ef\n');
		editor.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click();
		expect(taskService.getById(task.id)?.description).toBe('```json\n  a\n  ef\n```\n');
	});

	it('代码回车中的 HTML 符号保持纯文本，不解析为元素', async () => {
		const task = taskService.create({ title: '文本安全', status: 'todo', priority: 'medium', tags: [], group: '', description: '```js\n  if (a < b && c > d) {}\n```' });
		const editor = await mountEditor(task);
		const input = await getDescriptionInput(editor);
		const code = input.querySelector('code')!;
		const range = document.createRange();
		range.setStart(code.firstChild!, code.textContent!.indexOf('}') );
		range.collapse(true);
		window.getSelection()!.removeAllRanges();
		window.getSelection()!.addRange(range);
		input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
		expect(input.querySelector('code')?.textContent).toContain('if (a < b && c > d)');
		expect(input.querySelector('code')?.children).toHaveLength(0);
	});

	it('描述只有一个即时渲染输入区，不提供源码或模式切换', async () => {
		const editor = await mountEditor();
		expect(editor.querySelectorAll('.vditor-ir [contenteditable="true"]')).toHaveLength(1);
		expect(editor.querySelector('.markdown-editor__modes')).toBeNull();
		expect(editor.querySelector('#task-description-input')).toBeNull();
		for (const textarea of editor.querySelectorAll('.markdown-editor textarea')) {
			expect(getComputedStyle(textarea).display).toBe('none');
		}
		expect(editor.querySelector('.vditor-toolbar svg.lucide')).not.toBeNull();
	});

	it('排版后的内容保存、导出、导入均为标准 Markdown 而非编辑器 DOM', async () => {
		const task = taskService.create({ title: '格式流转', status: 'todo', priority: 'medium', tags: [], group: '', description: '' });
		const editor = await mountEditor(task);
		const input = editor.querySelector<HTMLElement>('.vditor-ir [contenteditable="true"]')!;
		const lute = (window as unknown as { Lute: { New(): { Md2VditorIRDOM(markdown: string): string } } }).Lute.New();
		input.innerHTML = lute.Md2VditorIRDOM('## 执行计划\n\n**重点**与[文档](https://example.com/docs)\n\n- 第一步\n\n```js\nconst n = 1;\n```');
		editor.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click();
		const description = taskService.getById(task.id)!.description;
		expect(description).toContain('## 执行计划');
		expect(description).toContain('**重点**');
		expect(description).toContain('[文档](https://example.com/docs)');
		expect(description).toMatch(/[-*] 第一步/);
		expect(description).toContain('```js\nconst n = 1;');
		expect(description).not.toMatch(/data-block|contenteditable|vditor|<h2|<strong/);
		const exported = taskService.exportTasks();
		expect((JSON.parse(exported) as Task[]).find((item) => item.id === task.id)?.description).toBe(description);
		taskService.delete(task.id);
		expect(taskService.importTasks(exported).importedCount).toBeGreaterThan(0);
		expect(taskService.getById(task.id)?.description).toBe(description);
	});

	it('打开任务后可直接编辑排版后的描述', async () => {
		const task = taskService.create({ title: '即时编辑', status: 'todo', priority: 'medium', tags: [], group: '', description: '## 执行计划\n\n开始准备' });
		const editor = await mountEditor(task);
		await vi.waitFor(() => {
			expect(editor.querySelector('.desc-card [contenteditable="true"]')).not.toBeNull();
		});
		expect(editor.querySelector('.desc-card h2')?.textContent).toContain('执行计划');
	});

	it('只查看不改写旧 Markdown，修改标题仍保留原描述字节', async () => {
		vi.useFakeTimers();
		const raw = '标题\n====\n\n* 一项\n* 另一项\n\n原文末尾没有换行';
		const task = taskService.create({ title: '保留原文', status: 'todo', priority: 'medium', tags: [], group: '', description: raw });
		const save = vi.spyOn(taskService, 'saveTask');
		const editor = await mountEditor(task);
		expect(editor.querySelector('.vditor-ir h1')?.textContent).toContain('标题');
		await vi.advanceTimersByTimeAsync(1000);
		expect(save).not.toHaveBeenCalled();
		const title = editor.querySelector<HTMLInputElement>('#task-editor-title-input')!;
		title.value = '仅修改标题';
		title.dispatchEvent(new Event('input', { bubbles: true }));
		await nextTick();
		editor.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click();
		expect(taskService.getById(task.id)?.description).toBe(raw);
	});

	it('关闭前同步获取即时渲染中尚未回调的最后输入', async () => {
		const task = taskService.create({ title: '即时保存', status: 'todo', priority: 'medium', tags: [], group: '', description: '旧内容' });
		const editor = await mountEditor(task);
		editor.querySelector('.vditor-ir p')!.textContent = '最后一笔输入';
		editor.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click();
		expect(taskService.getById(task.id)?.description).toContain('最后一笔输入');
	});

	it('组合输入期间不关闭，组词完成后可立即保存', async () => {
		const task = taskService.create({ title: '中文输入', status: 'todo', priority: 'medium', tags: [], group: '', description: '原文' });
		const updates: boolean[] = [];
		const editor = await mountEditor(task, (value) => updates.push(value));
		const input = await getDescriptionInput(editor);
		selectDescription(input, 0);
		input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
		input.querySelector('p')!.textContent = '中文组词';
		selectDescription(input, 4);
		input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
		editor.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click();
		expect(updates).toEqual([]);
		expect(taskService.getById(task.id)?.description).toBe('原文');
		input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
		editor.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click();
		expect(updates).toEqual([false]);
		expect(taskService.getById(task.id)?.description).toBe('中文组词\n');
	});

	it('即时渲染粘贴 URL 后可使用获取的标题并保存 Markdown 链接', async () => {
		const task = taskService.create({ title: '链接输入', status: 'todo', priority: 'medium', tags: [], group: '', description: '资料' });
		const editor = await mountEditor(task);
		const input = editor.querySelector<HTMLElement>('.vditor-ir [contenteditable="true"]')!;
		input.focus();
		const range = document.createRange();
		range.selectNodeContents(input.querySelector('p')!);
		range.collapse(false);
		window.getSelection()!.removeAllRanges();
		window.getSelection()!.addRange(range);
		const paste = new Event('paste', { bubbles: true, cancelable: true });
		Object.defineProperty(paste, 'clipboardData', { value: { files: [], items: [], types: ['text/plain'], getData: (type: string) => type === 'text/plain' ? 'https://example.com/docs' : '' } });
		input.dispatchEvent(paste);
		await nextTick();
		await Promise.resolve();
		expect(editor.querySelector('.link-paste-menu')).not.toBeNull();
		editor.querySelector<HTMLButtonElement>('.link-paste-menu .btn-ghost')!.click();
		await nextTick();
		expect(editor.querySelector<HTMLInputElement>('#link-label-input')?.value).toBe('Example Site');
		editor.querySelector<HTMLButtonElement>('.link-paste-menu .btn-primary')!.click();
		await nextTick();
		editor.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click();
		expect(taskService.getById(task.id)?.description).toContain('[Example Site](https://example.com/docs)');
	});

	it('保存失败时不继续改变任务状态', async () => {
		const task = taskService.create({ title: '操作屏障', status: 'todo', priority: 'medium', tags: [], group: '', description: '' });
		const editor = await mountEditor(task);
		const title = editor.querySelector<HTMLInputElement>('#task-editor-title-input')!;
		title.value = '尚未保存';
		title.dispatchEvent(new Event('input', { bubbles: true }));
		await nextTick();
		vi.spyOn(taskService, 'saveTask').mockImplementation(() => { throw new Error('写入失败'); });
		editor.querySelector<HTMLButtonElement>('button[aria-label^="当前状态"]')!.click();
		expect(taskService.getById(task.id)?.status).toBe('todo');
	});

	it('删除有未保存输入的任务后关闭而不尝试重新保存已删任务', async () => {
		const task = taskService.create({ title: '删除屏障', status: 'todo', priority: 'medium', tags: [], group: '', description: '' });
		const updates: boolean[] = [];
		const editor = await mountEditor(task, (value) => updates.push(value));
		const title = editor.querySelector<HTMLInputElement>('#task-editor-title-input')!;
		title.value = '即将删除';
		title.dispatchEvent(new Event('input', { bubbles: true }));
		await nextTick();
		vi.spyOn(window, 'confirm').mockReturnValue(true);
		editor.querySelector<HTMLButtonElement>('[aria-label="更多任务操作"]')!.click();
		await nextTick();
		Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find((button) => button.textContent?.includes('删除'))!.click();
		expect(taskService.getById(task.id)).toBeNull();
		expect(updates).toEqual([false]);
	});

	it('新建草稿可本地重排，创建后保留排列而取消不自动创建', async () => {
		vi.spyOn(templateService, 'buildDraft').mockReturnValue({
			task: { title: '草稿顺序验收', status: 'todo', priority: 'medium', tags: [], group: '', description: '' },
			children: ['第一步', '第二步'].map((title) => ({ title, status: 'todo', priority: 'medium', tags: [], group: '', description: '' })),
		});
		const root = document.createElement('div');
		document.body.append(root);
		const app = createApp(TaskEditor, { modelValue: true, initialTemplateId: 'draft-template' });
		app.mount(root);
		mounts.push(() => { app.unmount(); root.remove(); });
		await nextTick();
		const editor = document.querySelector('.task-editor')!;
		const controls = editor.querySelectorAll('[data-task-order-id]');
		expect(controls).toHaveLength(2);
		controls[1]!.querySelector<HTMLButtonElement>('[title="上移"]')!.click();
		await nextTick();
		expect(taskService.getAll().some((task) => task.title === '草稿顺序验收')).toBe(false);
		Array.from(editor.querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent?.trim() === '创建任务')!.click();
		await nextTick();
		const created = taskService.getAll().find((task) => task.title === '草稿顺序验收')!;
		expect(taskService.getChildTasks(created.id).map((task) => task.title)).toEqual(['第二步', '第一步']);
	});

	it('同任务外部更新状态时合并本地未保存描述而不覆盖新状态', async () => {
		vi.useFakeTimers();
		const current = ref(taskService.create({ title: '并发更新', status: 'todo', priority: 'medium', tags: [], group: '', description: '原描述' }));
		const root = document.createElement('div');
		document.body.append(root);
		const app = createApp({ setup: () => () => h(TaskEditor, { modelValue: true, task: current.value, onSaved: (task) => { current.value = task; } }) });
		app.mount(root);
		mounts.push(() => { app.unmount(); root.remove(); });
		await nextTick();
		const input = await getDescriptionInput(document.body);
		writeDescription(input, '本地描述');
		await nextTick();
		await vi.advanceTimersByTimeAsync(10);
		current.value = taskService.update(current.value.id, { status: 'doing' })!;
		await nextTick();
		document.querySelector<HTMLButtonElement>('.task-editor [aria-label="关闭"]')!.click();
		expect(taskService.getById(current.value.id)?.description).toBe('本地描述\n');
		expect(taskService.getById(current.value.id)?.status).toBe('doing');
	});

	it('详情中调整子任务顺序时先保存父任务草稿', async () => {
		const task = taskService.create({ title: '父任务', status: 'todo', priority: 'medium', tags: [], group: '', description: '' });
		const first = taskService.addSubtask(task.id, '第一项')!;
		const second = taskService.addSubtask(task.id, '第二项')!;
		const editor = await mountEditor(taskService.getById(task.id)!);
		const title = editor.querySelector<HTMLInputElement>('#task-editor-title-input')!;
		title.value = '调整前保存';
		title.dispatchEvent(new Event('input', { bubbles: true }));
		await nextTick();
		const control = editor.querySelector(`[data-task-order-id="${second.id}"]`);
		expect(control).not.toBeNull();
		control?.querySelector<HTMLButtonElement>('[title="上移"]')?.click();
		await nextTick();
		expect(taskService.getById(task.id)?.title).toBe('调整前保存');
		expect(taskService.getChildTasks(task.id).map((child) => child.id)).toEqual([second.id, first.id]);
	});

	it('立即关闭时保存尚未到防抖时间的输入', async () => {
		vi.useFakeTimers();
		const task = taskService.create({ title: '关闭前', status: 'todo', priority: 'medium', tags: [], group: '', description: '' });
		const updates: boolean[] = [];
		const editor = await mountEditor(task, (value) => updates.push(value));
		const title = editor.querySelector<HTMLInputElement>('#task-editor-title-input')!;
		title.value = '关闭后也要保留';
		title.dispatchEvent(new Event('input', { bubbles: true }));
		await nextTick();
		editor.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click();
		expect(taskService.getById(task.id)?.title).toBe('关闭后也要保留');
		expect(updates).toEqual([false]);
	});

	it('关闭时保存失败保留编辑器和输入', async () => {
		const task = taskService.create({ title: '原标题', status: 'todo', priority: 'medium', tags: [], group: '', description: '' });
		const updates: boolean[] = [];
		const editor = await mountEditor(task, (value) => updates.push(value));
		const title = editor.querySelector<HTMLInputElement>('#task-editor-title-input')!;
		title.value = '未保存输入';
		title.dispatchEvent(new Event('input', { bubbles: true }));
		await nextTick();
		vi.spyOn(taskService, 'saveTask').mockImplementation(() => { throw new Error('写入冲突'); });
		editor.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click();
		await nextTick();
		expect(updates).toEqual([]);
		expect(title.value).toBe('未保存输入');
		expect(editor.textContent).toContain('写入冲突');
	});

	it('移除日程后实际清除截止时间并保留未改日程的时间精度', async () => {
		vi.useFakeTimers();
		const dueEnd = new Date(2026, 9, 21, 12, 30, 42, 123).getTime();
		const task = taskService.create({ title: '有日程', status: 'todo', priority: 'medium', tags: [], group: '', description: '', dueEnd });
		const editor = await mountEditor(task);
		const title = editor.querySelector<HTMLInputElement>('#task-editor-title-input')!;
		title.value = '只改标题';
		title.dispatchEvent(new Event('input', { bubbles: true }));
		await nextTick();
		await vi.advanceTimersByTimeAsync(800);
		expect(taskService.getById(task.id)?.dueEnd).toBe(dueEnd);
		editor.querySelector<HTMLButtonElement>('.due-clear-btn')!.click();
		await nextTick();
		await vi.advanceTimersByTimeAsync(800);
		expect(taskService.getById(task.id)?.dueEnd).toBeUndefined();
	});

	it('清空截止日期输入后点完成，会清除原来的截止日期和提醒', async () => {
		const dueEnd = new Date(2026, 9, 21, 12, 30).getTime();
		const task = taskService.create({ title: '待清除日期', status: 'todo', priority: 'medium', tags: [], group: '', description: '', dueEnd, reminderOffset: 15 });
		const editor = await mountEditor(task);
		const dueInput = editor.querySelector<HTMLInputElement>('[aria-label="截止时间"]')!;
		dueInput.value = '';
		dueInput.dispatchEvent(new Event('input', { bubbles: true }));
		await nextTick();
		expect(editor.querySelector('[aria-label="截止时间"]')).not.toBeNull();
		dueInput.dispatchEvent(new Event('change', { bubbles: true }));
		await nextTick();
		expect(editor.textContent).toContain('添加截止时间');
		editor.querySelector<HTMLButtonElement>('.task-editor-footer button')!.click();
		await nextTick();
		const saved = taskService.getById(task.id)!;
		expect(saved.dueStart).toBeUndefined();
		expect(saved.dueEnd).toBeUndefined();
		expect(saved.reminderOffset).toBeUndefined();
	});

	it('任务详情提供清晰可见的清除截止日期入口', async () => {
		const dueStart = new Date(2026, 9, 21, 9).getTime();
		const dueEnd = new Date(2026, 9, 22, 18).getTime();
		const task = taskService.create({ title: '跨天任务', status: 'todo', priority: 'medium', tags: [], group: '', description: '', dueStart, dueEnd, reminderOffset: 15 });
		const editor = await mountEditor(task);
		const clear = editor.querySelector<HTMLButtonElement>('.due-clear-btn')!;
		expect(clear.textContent).toContain('清除截止日期');
		clear.click();
		await nextTick();
		editor.querySelector<HTMLButtonElement>('.task-editor-footer button')!.click();
		const saved = taskService.getById(task.id)!;
		expect(saved.dueStart).toBeUndefined();
		expect(saved.dueEnd).toBeUndefined();
		expect(saved.reminderOffset).toBeUndefined();
	});

	it('保存后父视图刷新同一任务时保留描述输入框与焦点', async () => {
		const task: Task = {
			id: 'task-focus', title: '连续输入', status: 'todo', priority: 'medium', tags: [], group: '',
			description: '原内容', subtasks: [], createdAt: 1, updatedAt: 1,
		};
		let savedTask = task;
		vi.spyOn(taskService, 'saveTask').mockImplementation((input) => {
			savedTask = { ...savedTask, title: input.title, description: input.description, updatedAt: 2 };
			return savedTask;
		});

		const Parent = defineComponent({
			setup() {
				const currentTask = ref(task);
				return () => h(TaskEditor, {
					modelValue: true,
					task: currentTask.value,
					onSaved: (updated: Task) => { currentTask.value = { ...updated }; },
				});
			},
		});
		const root = document.createElement('div');
		document.body.append(root);
		const app = createApp(Parent);
		app.mount(root);
		mounts.push(() => {
			app.unmount();
			root.remove();
		});
		await nextTick();

		vi.useFakeTimers();
		const input = await getDescriptionInput(document.body);
		writeDescription(input, '继续输入的内容');
		selectDescription(input, 2);
		await nextTick();
		await vi.advanceTimersByTimeAsync(800);
		await nextTick();

		expect(savedTask.description).toBe('继续输入的内容\n');
		expect(document.body.querySelector('.vditor-ir [contenteditable="true"]')).toBe(input);
		expect(document.activeElement).toBe(input);
		expect(window.getSelection()?.anchorOffset).toBe(2);
		expect(window.getSelection()?.focusOffset).toBe(2);

		writeDescription(input, '继续输入第二段');
		await nextTick();
		await vi.advanceTimersByTimeAsync(800);
		expect(savedTask.description).toBe('继续输入第二段\n');
		expect(document.activeElement).toBe(input);
	});

	it('切换任务或重新打开编辑器时显示对应描述', async () => {
		const task = ref<Task>({
			id: 'first', title: '第一项', status: 'todo', priority: 'medium', tags: [], group: '',
			description: '第一项描述', subtasks: [], createdAt: 1, updatedAt: 1,
		});
		const visible = ref(true);
		const root = document.createElement('div');
		document.body.append(root);
		const app = createApp({ setup: () => () => h(TaskEditor, { modelValue: visible.value, task: task.value }) });
		app.mount(root);
		mounts.push(() => { app.unmount(); root.remove(); });
		await nextTick();
		await getDescriptionInput(document.body);
		expect(document.body.querySelector('.vditor-ir')?.textContent).toContain('第一项描述');

		task.value = { ...task.value, id: 'second', title: '第二项', description: '第二项描述' };
		await nextTick();
		expect(document.body.querySelector('#task-description-input')).toBeNull();
		await vi.waitFor(() => expect(document.body.querySelector('.vditor-ir')?.textContent).toContain('第二项描述'));

		await getDescriptionInput(document.body);
		visible.value = false;
		await nextTick();
		visible.value = true;
		await nextTick();
		expect(document.body.querySelector('#task-description-input')).toBeNull();
		await vi.waitFor(() => expect(document.body.querySelector('.vditor-ir')?.textContent).toContain('第二项描述'));
	});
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
		const input = await getDescriptionInput(editor);
		selectDescription(input);
		pasteText(input, 'https://example.com/docs');
		await nextTick();
		await Promise.resolve();

		expect(editor.querySelector('.link-paste-menu')).not.toBeNull();
		editor.querySelector<HTMLButtonElement>('.link-paste-menu .btn-ghost')?.click();
		await nextTick();
		editor.querySelector<HTMLInputElement>('#link-label-input')!.value = '文档';
		editor.querySelector<HTMLInputElement>('#link-label-input')?.dispatchEvent(new Event('input', { bubbles: true }));
		editor.querySelector<HTMLButtonElement>('.link-paste-menu .btn-primary')?.click();
		await nextTick();

		expect(input.querySelector('[data-type="a"]')?.textContent).toContain('文档');
	});

	it('普通文本粘贴由即时编辑器处理而不弹出链接菜单', async () => {
		const editor = await mountEditor();
		const input = await getDescriptionInput(editor);
		selectDescription(input);
		pasteText(input, '普通文本 https://example.com');

		await vi.waitFor(() => expect(input.textContent).toContain('普通文本'));
		expect(editor.querySelector('.link-paste-menu')).toBeNull();
	});

	it('在链接文本输入框粘贴 URL 不会改动描述', async () => {
		const editor = await mountEditor();
		const input = await getDescriptionInput(editor);
		selectDescription(input);
		pasteText(input, 'https://example.com/docs');
		await nextTick();
		const before = input.innerHTML;
		editor.querySelector<HTMLButtonElement>('.link-paste-menu .btn-ghost')!.click();
		await nextTick();
		const labelPaste = new Event('paste', { bubbles: true, cancelable: true });
		Object.defineProperty(labelPaste, 'clipboardData', { value: { getData: () => 'https://example.com/title' } });
		editor.querySelector<HTMLInputElement>('#link-label-input')!.dispatchEvent(labelPaste);
		expect(labelPaste.defaultPrevented).toBe(false);
		expect(input.innerHTML).toBe(before);
	});

	it('继续输入后丢弃过时的链接标题结果', async () => {
		let resolveTitle: (title: string) => void = () => {};
		vi.mocked(window.services.fetchPageTitle).mockImplementationOnce(() => new Promise((resolve) => { resolveTitle = resolve; }));
		const editor = await mountEditor();
		const input = await getDescriptionInput(editor);
		selectDescription(input);
		pasteText(input, 'https://example.com/docs');
		await nextTick();
		writeDescription(input, 'https://example.com/docs 继续输入');
		await nextTick();
		resolveTitle('过时标题');
		await Promise.resolve();
		await nextTick();
		expect(editor.querySelector('.link-paste-menu')).toBeNull();
		expect(input.textContent).toBe('https://example.com/docs 继续输入');
	});

	it('opens the title input automatically when fetching a pasted URL title fails', async () => {
		vi.mocked(window.services.fetchPageTitle).mockRejectedValueOnce(new Error('network error'));
		const editor = await mountEditor();
		const descriptionInput = await getDescriptionInput(editor);
		selectDescription(descriptionInput);
		pasteText(descriptionInput, 'https://example.com/docs');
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

		expect(descriptionInput.querySelector('[data-type="a"]')?.textContent).toContain('手动标题');
	});

	it('Ctrl 点击即时渲染的网页链接使用系统浏览器打开', async () => {
		const shellOpenExternal = vi.mocked(window.utools!.shellOpenExternal!);
		const editor = await mountEditor({
			id: 'task-1', title: '任务', status: 'todo', priority: 'medium', tags: [], group: '',
			description: '[文档](https://example.com/docs)', subtasks: [], createdAt: 1, updatedAt: 1,
		});
		const link = editor.querySelector<HTMLElement>('.vditor-ir [data-type="a"]');
		expect(link).not.toBeNull();

		link?.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true, cancelable: true }));
		await nextTick();

		expect(shellOpenExternal).toHaveBeenCalledWith('https://example.com/docs');
		expect(editor.querySelector('#task-description-input')).toBeNull();
	});

	it('即时渲染中的非网页链接不会交给外部浏览器', async () => {
		const shellOpenExternal = vi.mocked(window.utools!.shellOpenExternal!);
		const editor = await mountEditor({
			id: 'task-1', title: '任务', status: 'todo', priority: 'medium', tags: [], group: '',
			description: '[邮件](mailto:test@example.com)', subtasks: [], createdAt: 1, updatedAt: 1,
		});
		const link = editor.querySelector<HTMLElement>('.vditor-ir [data-type="a"]');
		expect(link).not.toBeNull();

		link?.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true, cancelable: true }));
		await nextTick();

		expect(shellOpenExternal).not.toHaveBeenCalled();
		expect(editor.querySelector('#task-description-input')).toBeNull();
	});
});

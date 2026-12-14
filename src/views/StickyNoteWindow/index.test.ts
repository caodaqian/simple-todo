import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, defineComponent, h, nextTick, type App, type Component } from 'vue';
import { useTheme } from '../../composables/useTheme';
import { useWindowPreferences } from '../../composables/useWindowPreferences';
import { taskService } from '../../services/taskService';
import { settingsService } from '../../services/settingsService';
import { stickyNoteService } from '../../services/stickyNoteService';
import { STORAGE_KEYS } from '../../services/storageKeys';
import { DEFAULT_SETTINGS, type AppSettings } from '../../types/settings';
import type { Task } from '../../types/task';
import StickyNoteWindow from './index.vue';

const task = (overrides: Partial<Task> = {}): Task => ({
	id: 'task-1',
	title: '任务详情',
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

describe('StickyNoteWindow', () => {
	let app: App<Element> | null = null;
	let root: HTMLDivElement | null = null;

	const mount = async (component: Component = StickyNoteWindow): Promise<void> => {
		root = document.createElement('div');
		document.body.append(root);
		app = createApp(component);
		app.mount(root);
		await nextTick();
	};

	it('switches ranges, saved views and grouping without reverting to the launch source on refresh', async ({ onTestFinished }) => {
		const originalSource = stickyNoteService.getSource();
		onTestFinished(() => { stickyNoteService.saveSource(originalSource); });
		vi.useFakeTimers();
		const saved = { id: 'work', name: '工作看板', view: 'kanban' as const, section: 'group:工作', filter: { group: '工作' }, starred: false };
		vi.spyOn(settingsService, 'getViews').mockReturnValue([saved]);
		window.sessionStorage.setItem('jianyue.sticky.init', JSON.stringify({
			type: 'sticky-note', source: { sourceKind: 'current', title: '今天', view: 'list', section: 'today', filter: { dateRule: { preset: 'today' } }, updatedAt: 1 },
		}));
		taskService.replaceAll([task({ id: 'finished', title: '完成的事', status: 'done' }), task({ id: 'work', title: '工作任务', group: '工作' })]);
		await mount();
		const select = async (label: string, value: string) => {
			const picker = root!.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
			expect(picker).not.toBeNull();
			picker!.value = value;
			picker!.dispatchEvent(new Event('change'));
			await nextTick();
		};
		await select('切换便签视图', 'done');
		await vi.advanceTimersByTimeAsync(2100);
		expect(root!.querySelector('.sticky-body')?.textContent).toContain('完成的事');
		expect(root!.querySelector('.sticky-body')?.textContent).not.toContain('工作任务');
		await select('切换便签视图', 'saved:work');
		expect(root!.querySelector('.sticky-group__header')?.textContent).toContain('待办');
		await select('便签布局', 'eisenhower');
		expect(root!.querySelector('.sticky-group__header')?.textContent).toContain('紧急不重要');
		expect(root!.querySelector('.sticky-body')?.textContent).toContain('工作任务');
	});

	it.each(['custom', 'browser'])('requests native window actions from a %s window', async (windowType) => {
		const sendToParent = vi.fn();
		Object.defineProperty(window, 'utools', { configurable: true, value: { getWindowType: () => windowType, sendToParent } });
		await mount();
		expect(sendToParent).toHaveBeenCalledWith('jianyue:sticky-window-command', 'get-state');
		for (const [title, command] of [['取消置顶', 'toggle-pin'], ['折叠便签', 'toggle-collapse'], ['最小化便签', 'minimize']]) {
			const button = root!.querySelector<HTMLButtonElement>(`button[title="${title}"]`);
			expect(button).not.toBeNull();
			button!.click();
			expect(sendToParent).toHaveBeenCalledWith('jianyue:sticky-window-command', command);
		}
		window.dispatchEvent(new CustomEvent('jianyue:sticky-window-state', { detail: { pinned: false, collapsed: false } }));
		await nextTick();
		expect(root!.querySelector('[title="置顶便签"]')?.getAttribute('aria-pressed')).toBe('false');
		expect(root!.querySelector('[aria-label="折叠便签"]')?.getAttribute('aria-expanded')).toBe('true');
	});

	it('shows one task when folded and returns to the open detail when expanded', async () => {
		window.sessionStorage.setItem('jianyue.sticky.init', JSON.stringify({
			type: 'sticky-note', source: { sourceKind: 'current', title: '收集箱', view: 'list', section: 'inbox', filter: {}, updatedAt: 1 },
		}));
		vi.spyOn(taskService, 'getAll').mockReturnValue([
			task({ id: 'later', title: '准备材料', priority: 'low' }),
			task({ id: 'first', title: '核对交付', priority: 'high' }),
		]);
		await mount();
		const setCollapsed = async (collapsed: boolean) => {
			window.dispatchEvent(new CustomEvent('jianyue:sticky-window-state', { detail: { pinned: false, collapsed } }));
			await nextTick();
		};
		await setCollapsed(true);
		expect(root!.querySelector('.sticky-folded-title')?.textContent).toBe('核对交付');
		expect(root!.querySelector<HTMLElement>('.sticky-body')?.style.display).toBe('none');
		await setCollapsed(false);
		root!.querySelector<HTMLButtonElement>('[data-task-id="later"]')!.click();
		await nextTick();
		await setCollapsed(true);
		expect(root!.querySelector('.sticky-folded-title')?.textContent).toBe('准备材料');
		expect(root!.querySelector<HTMLElement>('.sticky-detail')?.style.display).toBe('none');
		await setCollapsed(false);
		expect(root!.querySelector('.sticky-detail__title')?.textContent).toBe('准备材料');
		expect(root!.querySelector<HTMLElement>('.sticky-detail')?.style.display).not.toBe('none');
	});

	it('updates the open note when the main window changes appearance settings', async ({ onTestFinished }) => {
		vi.useFakeTimers();
		let saved: AppSettings = { ...DEFAULT_SETTINGS, appearanceMode: 'light', accentColor: 'teal', fontScale: 'compact' };
		Object.defineProperty(window, 'utools', { configurable: true, value: {
			dbStorage: { getItem: (key: string) => key === STORAGE_KEYS.SETTINGS ? JSON.stringify(saved) : null },
		} });
		const settings = settingsService.getSettingsRef();
		const original = settings.value;
		settings.value = settingsService.getSettings();
		const html = document.documentElement;
		onTestFinished(() => {
			settings.value = original;
			html.removeAttribute('data-theme');
			html.removeAttribute('data-accent');
			html.removeAttribute('data-font-scale');
			html.style.removeProperty('color-scheme');
		});
		await mount(defineComponent({
			setup() {
				useTheme();
				useWindowPreferences();
				return () => h(StickyNoteWindow);
			},
		}));
		expect(html.dataset).toMatchObject({ theme: 'latte', accent: 'teal', fontScale: 'compact' });

		saved = { ...saved, appearanceMode: 'dark', accentColor: 'blue', fontScale: 'large' };
		await vi.advanceTimersByTimeAsync(2_000);
		expect(html.dataset).toMatchObject({ theme: 'mocha', accent: 'blue', fontScale: 'large' });
	});

	it('清单突出任务、描述摘要和子任务进度，子任务在父任务详情中显示', async () => {
		taskService.replaceAll([
			task({ id: 'parent', title: '交付方案', description: '**重点**：核对验收范围。', childOrder: ['child'] }),
			task({ id: 'child', title: '核对资料', parentTaskId: 'parent' }),
		]);
		await mount();
		const rows = root!.querySelectorAll('.sticky-task');
		expect(rows).toHaveLength(1);
		expect(rows[0]?.textContent).toContain('交付方案');
		expect(rows[0]?.textContent).toContain('重点：核对验收范围。');
		expect(rows[0]?.textContent).toContain('0/1');
		expect(rows[0]?.textContent).not.toContain('核对资料');
	});

	it('看板便签仍按子任务自己的状态展示分组', async () => {
		window.sessionStorage.setItem('jianyue.sticky.init', JSON.stringify({
			type: 'sticky-note',
			source: { sourceKind: 'current', title: '看板', view: 'kanban', section: 'inbox', filter: {}, updatedAt: 1 },
		}));
		taskService.replaceAll([
			task({ id: 'parent', title: '主任务', status: 'todo', childOrder: ['child'] }),
			task({ id: 'child', title: '进行中的子任务', status: 'doing', parentTaskId: 'parent' }),
		]);
		await mount();
		expect(root!.querySelectorAll('.sticky-task')).toHaveLength(2);
		expect(root!.textContent).toContain('进行中');
	});

	it('从分组便签直接打开三级任务时返回原分组列表', async () => {
		window.sessionStorage.setItem('jianyue.sticky.init', JSON.stringify({
			type: 'sticky-note', source: { sourceKind: 'current', title: '看板', view: 'kanban', section: 'inbox', filter: {}, updatedAt: 1 },
		}));
		taskService.replaceAll([
			task({ id: 'root', title: '发布网站', status: 'todo' }),
			task({ id: 'second', title: '准备内容', parentTaskId: 'root', status: 'todo' }),
			task({ id: 'third', title: '校对文案', parentTaskId: 'second', status: 'doing' }),
		]);
		await mount();
		root!.querySelector<HTMLButtonElement>('.sticky-task__open[data-task-id="third"]')!.click();
		await nextTick();
		expect(root!.querySelector('.sticky-detail__breadcrumb')?.textContent).toContain('发布网站');
		root!.querySelector<HTMLButtonElement>('.sticky-detail__close')!.click();
		await nextTick();
		expect(root!.querySelector('.sticky-detail')).toBeNull();
		expect(root!.querySelector('.sticky-body')?.textContent).toContain('校对文案');
	});

	it('从便签详情请求在主界面编辑当前任务', async () => {
		const sendToParent = vi.fn();
		Object.defineProperty(window, 'utools', { configurable: true, value: {
			dbStorage: { getItem: () => null, setItem: () => undefined },
			getWindowType: () => 'browser', sendToParent,
		} });
		taskService.replaceAll([task({ id: 'edit-me', title: '检查发布内容' })]);
		await mount();
		root!.querySelector<HTMLButtonElement>('.sticky-task__open')!.click();
		await nextTick();
		root!.querySelector<HTMLButtonElement>('.sticky-detail__edit-main')!.click();
		expect(sendToParent).toHaveBeenCalledWith('jianyue:open-task', 'edit-me');
	});

	it('点任务进入完整详情，返回后保留清单滚动位置', async () => {
		taskService.replaceAll([
			task({ id: 'parent', title: '交付方案', description: '**重点**：核对验收范围。', childOrder: ['child'] }),
			task({ id: 'child', title: '核对资料', parentTaskId: 'parent' }),
		]);
		await mount();
		const list = root!.querySelector<HTMLElement>('.sticky-body')!;
		list.scrollTop = 75;
		root!.querySelector<HTMLButtonElement>('.sticky-task__open')!.click();
		await nextTick();
		expect(list.style.display).toBe('none');
		expect(root!.querySelector('.sticky-detail strong')?.textContent).toBe('重点');
		expect(root!.querySelector('.sticky-detail')?.textContent).toContain('核对资料');
		root!.querySelector<HTMLButtonElement>('.sticky-detail__close')!.click();
		await nextTick();
		expect(list.style.display).not.toBe('none');
		expect(list.scrollTop).toBe(75);
	});

	it('在详情里完成子任务并同步主清单进度', async () => {
		taskService.replaceAll([
			task({ id: 'parent', title: '交付方案', childOrder: ['child'] }),
			task({ id: 'child', title: '核对资料', parentTaskId: 'parent' }),
		]);
		await mount();
		root!.querySelector<HTMLButtonElement>('.sticky-task__open')!.click();
		await nextTick();
		root!.querySelector<HTMLButtonElement>('[aria-label="完成 核对资料"]')!.click();
		await nextTick();
		expect(taskService.getById('child')?.status).toBe('done');
		root!.querySelector<HTMLButtonElement>('.sticky-detail__close')!.click();
		await nextTick();
		expect(root!.querySelector('.sticky-task')?.textContent).toContain('1/1');
	});

	it('从父任务进入子任务描述，再返回父任务', async () => {
		taskService.replaceAll([
			task({ id: 'parent', title: '交付方案', childOrder: ['child'] }),
			task({ id: 'child', title: '核对资料', description: '检查合同附件', parentTaskId: 'parent' }),
		]);
		await mount();
		root!.querySelector<HTMLButtonElement>('.sticky-task__open')!.click();
		await nextTick();
		root!.querySelector<HTMLButtonElement>('.sticky-detail__subtask-open')!.click();
		await nextTick();
		expect(root!.querySelector('.sticky-detail__desc')?.textContent).toContain('检查合同附件');
		root!.querySelector<HTMLButtonElement>('.sticky-detail__close')!.click();
		await nextTick();
		expect(root!.querySelector('.sticky-detail__title')?.textContent).toContain('交付方案');
	});

	it('沿三级路径进入任务，并在二级详情快速新增三级任务', async () => {
		taskService.replaceAll([
			task({ id: 'root', title: '发布网站' }),
			task({ id: 'second', title: '准备内容', parentTaskId: 'root' }),
			task({ id: 'third', title: '校对文案', parentTaskId: 'second' }),
		]);
		await mount();
		root!.querySelector<HTMLButtonElement>('.sticky-task__open')!.click();
		await nextTick();
		root!.querySelector<HTMLButtonElement>('.sticky-detail__subtask-open')!.click();
		await nextTick();
		expect(root!.querySelector('.sticky-detail__breadcrumb')?.textContent).toContain('发布网站');
		expect(root!.querySelector('.sticky-detail__subtask-list')?.textContent).toContain('校对文案');
		const input = root!.querySelector<HTMLInputElement>('.sticky-detail__add-input')!;
		input.value = '检查链接';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		await nextTick();
		root!.querySelector<HTMLButtonElement>('.sticky-detail__add-button')!.click();
		await nextTick();
		expect(taskService.getChildTasks('second').map((child) => child.title)).toContain('检查链接');
		root!.querySelectorAll<HTMLButtonElement>('.sticky-detail__subtask-open')[0]!.click();
		await nextTick();
		expect(root!.querySelector('.sticky-detail__add-input')).toBeNull();
	});

	it('shows when quick creation reopens a completed task', async () => {
		window.sessionStorage.setItem('jianyue.sticky.init', JSON.stringify({
			type: 'sticky-note', source: { sourceKind: 'current', title: '全部', view: 'list', section: 'inbox', filter: { showCompleted: true }, updatedAt: 1 },
		}));
		taskService.replaceAll([task({ id: 'root', title: '已完成任务', status: 'done' })]);
		await mount();
		root!.querySelector<HTMLButtonElement>('.sticky-task__open')!.click();
		await nextTick();
		const input = root!.querySelector<HTMLInputElement>('.sticky-detail__add-input')!;
		input.value = '追加检查';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		await nextTick();
		root!.querySelector<HTMLButtonElement>('.sticky-detail__add-button')!.click();
		await nextTick();
		expect(root!.querySelector('[role="status"]')?.textContent).toContain('已恢复上级任务');
	});

	it('子任务排序控件仅在明确进入调整顺序模式时显示', async () => {
		taskService.replaceAll([
			task({ id: 'parent', childOrder: ['child', 'another'] }),
			task({ id: 'child', parentTaskId: 'parent' }),
			task({ id: 'another', parentTaskId: 'parent' }),
		]);
		await mount();
		root!.querySelector<HTMLButtonElement>('.sticky-task__open')!.click();
		await nextTick();
		expect(root!.querySelector('[data-task-order-id="child"]')).toBeNull();
		root!.querySelector<HTMLButtonElement>('[aria-label="调整子任务顺序"]')!.click();
		await nextTick();
		expect(root!.querySelector('[data-task-order-id="child"]')).not.toBeNull();
		root!.querySelector<HTMLButtonElement>('[aria-label="完成子任务排序"]')!.click();
		await nextTick();
		expect(root!.querySelector('[data-task-order-id="child"]')).toBeNull();
	});

	it('详情保留开始任务和改回待办的状态操作', async () => {
		taskService.replaceAll([task({ id: 'focus-task', title: '准备汇报' })]);
		await mount();
		root!.querySelector<HTMLButtonElement>('.sticky-task__open')!.click();
		await nextTick();
		root!.querySelector<HTMLButtonElement>('[aria-label="开始任务"]')!.click();
		await nextTick();
		expect(taskService.getById('focus-task')?.status).toBe('doing');
		root!.querySelector<HTMLButtonElement>('[aria-label="改为待办"]')!.click();
		await nextTick();
		expect(taskService.getById('focus-task')?.status).toBe('todo');
	});

	it('清单完成任务后提供撤销入口', async () => {
		taskService.replaceAll([task({ id: 'quick-task', title: '核对资料' })]);
		await mount();
		root!.querySelector<HTMLButtonElement>('.sticky-task__check')!.click();
		await nextTick();
		expect(taskService.getById('quick-task')?.status).toBe('done');
		expect(root!.querySelector('.sticky-task')).toBeNull();
		root!.querySelector<HTMLButtonElement>('[aria-label="撤销完成 核对资料"]')!.click();
		await nextTick();
		expect(taskService.getById('quick-task')?.status).toBe('todo');
		expect(root!.querySelector('.sticky-task')).not.toBeNull();
	});

	it('撤销完成会恢复任务原来的进行中状态', async () => {
		taskService.replaceAll([task({ id: 'doing-task', title: '编写实现', status: 'doing' })]);
		await mount();
		root!.querySelector<HTMLButtonElement>('.sticky-task__check')!.click();
		await nextTick();
		root!.querySelector<HTMLButtonElement>('[aria-label="撤销完成 编写实现"]')!.click();
		await nextTick();
		expect(taskService.getById('doing-task')?.status).toBe('doing');
	});

	it('便签详情可调整共享子任务顺序', async () => {
		Object.defineProperty(window, 'utools', { configurable: true, value: { dbStorage: { getItem: () => null, setItem: () => undefined } } });
		taskService.replaceAll([task({ id: 'parent', childOrder: ['a', 'b'] }), task({ id: 'a', parentTaskId: 'parent' }), task({ id: 'b', parentTaskId: 'parent' })]);
		root = document.createElement('div');
		document.body.append(root);
		app = createApp(StickyNoteWindow);
		app.mount(root);
		await nextTick();
		root.querySelector<HTMLButtonElement>('.sticky-task__open')!.click();
		await nextTick();
		root.querySelector<HTMLButtonElement>('[aria-label="调整子任务顺序"]')!.click();
		await nextTick();
		const control = root.querySelector('[data-task-order-id="b"]');
		expect(control).not.toBeNull();
		control?.querySelector<HTMLButtonElement>('[title="上移"]')?.click();
		await nextTick();
		expect(taskService.getChildTasks('parent').map((child) => child.id)).toEqual(['b', 'a']);
	});

	afterEach(() => {
		window.sessionStorage.removeItem('jianyue.sticky.init');
		app?.unmount();
		vi.useRealTimers();
		root?.remove();
		app = null;
		root = null;
		Reflect.deleteProperty(window, 'utools');
		vi.restoreAllMocks();
	});

	it('按 Escape 关闭详情，即使焦点元素阻止事件冒泡', async () => {
		vi.spyOn(taskService, 'getAll').mockReturnValue([task()]);
		root = document.createElement('div');
		document.body.append(root);
		app = createApp(StickyNoteWindow);
		app.mount(root);
		await nextTick();

		const taskArticle = root.querySelector<HTMLElement>('.sticky-task');
		expect(taskArticle).not.toBeNull();
		taskArticle?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
		await nextTick();
		expect(root.querySelector('.sticky-detail')).not.toBeNull();

		const closeButton = root.querySelector<HTMLButtonElement>('.sticky-detail__close');
		expect(closeButton).not.toBeNull();
		closeButton?.focus();
		closeButton?.addEventListener('keydown', (event) => event.stopPropagation(), { once: true });
		closeButton?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
		await nextTick();

		expect(root.querySelector('.sticky-detail')).toBeNull();
		expect(root.querySelector('.sticky-window')).not.toBeNull();
	});
});

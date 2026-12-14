import { beforeEach, describe, expect, it, vi } from 'vitest';
import { reactive } from 'vue';
import type { StickyNoteSource } from '../types/stickyNote';

const source: StickyNoteSource = {
	sourceKind: 'current',
	title: '今天',
	view: 'list',
	section: 'today',
	filter: {},
	updatedAt: 1,
};

describe('stickyWindowService', () => {
	beforeEach(() => {
		vi.resetModules();
		vi.restoreAllMocks();
	});

	it('opens the real uTools sticky bootstrap html with a dedicated preload', async () => {
		const send = vi.fn();
		const createBrowserWindow = vi.fn((url: string, _options: Record<string, unknown>, callback?: () => void) => {
			if (!url.endsWith('.html')) {
				throw new Error('加载的不是 html 文件');
			}
			callback?.();
			return { show: vi.fn(), setAlwaysOnTop: vi.fn(), isDestroyed: () => false, webContents: { send } };
		});
		const hideMainWindow = vi.fn();
		window.utools = {
			...(window.utools ?? {}),
			createBrowserWindow,
			hideMainWindow,
			getCursorScreenPoint: () => ({ x: 100, y: 100 }),
			getDisplayNearestPoint: () => ({ bounds: { x: 0, y: 0, width: 1440, height: 900 } }),
		} as unknown as typeof window.utools;

		const { openStickyNoteWindow } = await import('./stickyWindowService');

		const result = openStickyNoteWindow(source);

		expect(result).toEqual({ ok: true });
		expect(createBrowserWindow.mock.calls[0]?.[0]).toBe('sticky.html');
		expect(createBrowserWindow.mock.calls[0]?.[1]).toMatchObject({
			show: true,
			frame: false,
			alwaysOnTop: true,
			skipTaskbar: false,
			webPreferences: {
				preload: './preload/stickyWindowPreload.js',
				zoomFactor: 1,
			},
		});
		expect(send).toHaveBeenCalledWith('window', expect.objectContaining({
			type: 'sticky-note',
			source: expect.objectContaining({ title: '今天' }),
			appUrl: expect.stringContaining('?window=sticky-note'),
			senderId: expect.stringMatching(/^sticky-/),
		}));
		expect(hideMainWindow).toHaveBeenCalledWith(true);
	});

	it('folds the native frame, restores user dimensions, and reopens minimized windows without repinning them', async () => {
		let size: [number, number] = [510, 640];
		let minimum: [number, number] = [320, 360];
		let pinned = true;
		let minimized = false;
		const win = {
			show: vi.fn(), isDestroyed: () => false, webContents: { send: vi.fn() },
			getSize: () => size, getMinimumSize: () => minimum,
			setMinimumSize: (w: number, h: number) => { minimum = [w, h]; },
			setSize: (w: number, h: number) => { size = [Math.max(w, minimum[0]), Math.max(h, minimum[1])]; },
			setResizable: vi.fn(),
			isAlwaysOnTop: () => pinned, setAlwaysOnTop: (value: boolean) => { pinned = value; },
			isMinimized: () => minimized, minimize: () => { minimized = true; }, restore: () => { minimized = false; },
		};
		window.utools = { createBrowserWindow: (_url: string, _options: unknown, ready: () => void) => {
			ready();
			return win;
		} } as unknown as typeof window.utools;
		const { openStickyNoteWindow, handleStickyWindowCommand } = await import('./stickyWindowService');
		openStickyNoteWindow(source);
		const command = (detail: string) => handleStickyWindowCommand(new CustomEvent('jianyue:sticky-window-command', { detail }));
		command('toggle-pin');
		expect(pinned).toBe(false);
		expect(size).toEqual([510, 640]);
		command('toggle-collapse');
		expect(size).toEqual([280, 42]);
		expect(win.webContents.send).toHaveBeenCalledWith('jianyue:sticky-window-state', { pinned: false, collapsed: true });
		command('toggle-collapse');
		expect(size).toEqual([510, 640]);
		expect(minimum).toEqual([320, 360]);
		command('toggle-collapse');
		command('minimize');
		expect(minimized).toBe(true);
		openStickyNoteWindow(source);
		expect(minimized).toBe(false);
		expect(size[1]).toBeGreaterThan(50);
		expect(pinned).toBe(false);
		command('get-state');
		expect(win.webContents.send).toHaveBeenLastCalledWith('jianyue:sticky-window-state', { pinned: false, collapsed: false });
	});

	it('restores the previous minimum if a native collapse fails partway', async () => {
		const setMinimumSize = vi.fn();
		const setSize = vi.fn().mockImplementationOnce(() => { throw new Error('resize failed'); });
		const send = vi.fn();
		const win = {
			isDestroyed: () => false, isAlwaysOnTop: () => true, getSize: () => [480, 550],
			getMinimumSize: () => [320, 360], setMinimumSize, setSize, setResizable: vi.fn(), webContents: { send },
		};
		window.utools = { createBrowserWindow: () => win } as unknown as typeof window.utools;
		const { openStickyNoteWindow, handleStickyWindowCommand } = await import('./stickyWindowService');
		openStickyNoteWindow(source);
		const toggle = new CustomEvent('jianyue:sticky-window-command', { detail: 'toggle-collapse' });
		handleStickyWindowCommand(toggle);
		expect(setMinimumSize).toHaveBeenLastCalledWith(320, 360);
		expect(send).toHaveBeenLastCalledWith('jianyue:sticky-window-state', { pinned: true, collapsed: false });
		handleStickyWindowCommand(toggle);
		expect(send).toHaveBeenLastCalledWith('jianyue:sticky-window-state', { pinned: true, collapsed: true });
	});

	it('sends the initial source after the custom window finishes loading', async () => {
		let onLoaded: (() => void) | undefined;
		let ready = false;
		const delivered: unknown[] = [];
		const send = vi.fn((_channel: string, payload: unknown) => {
			if (ready) delivered.push(payload);
		});
		const createBrowserWindow = vi.fn((_url: string, _options: Record<string, unknown>, callback?: () => void) => {
			onLoaded = callback;
			return { show: vi.fn(), isDestroyed: () => false, webContents: { send } };
		});
		window.utools = { ...(window.utools ?? {}), createBrowserWindow } as unknown as typeof window.utools;
		const { openStickyNoteWindow } = await import('./stickyWindowService');

		expect(openStickyNoteWindow(source)).toEqual({ ok: true });
		expect(delivered).toHaveLength(0);
		ready = true;
		onLoaded?.();
		expect(delivered).toEqual([expect.objectContaining({ source: expect.objectContaining({ title: '今天' }) })]);
	});

	it('uses the latest source if the sticky button is pressed again while the window loads', async () => {
		let onLoaded: (() => void) | undefined;
		const send = vi.fn();
		const createBrowserWindow = vi.fn((_url: string, _options: Record<string, unknown>, callback?: () => void) => {
			onLoaded = callback;
			return { show: vi.fn(), isDestroyed: () => false, webContents: { send } };
		});
		window.utools = { ...(window.utools ?? {}), createBrowserWindow } as unknown as typeof window.utools;
		const { openStickyNoteWindow } = await import('./stickyWindowService');

		openStickyNoteWindow(source);
		openStickyNoteWindow({ ...source, title: '最近7天', section: 'week' });
		expect(createBrowserWindow).toHaveBeenCalledTimes(1);
		expect(send).not.toHaveBeenCalled();
		onLoaded?.();
		expect(send).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledWith('window', expect.objectContaining({ source: expect.objectContaining({ title: '最近7天' }) }));
	});

	it('sends a structured-cloneable payload when the source contains reactive filters', async () => {
		const send = vi.fn((_: string, payload: unknown) => {
			structuredClone(payload);
		});
		const createBrowserWindow = vi.fn((_url: string, _options: Record<string, unknown>, callback?: () => void) => {
			const windowLike = { show: vi.fn(), setAlwaysOnTop: vi.fn(), isDestroyed: () => false, webContents: { send } };
			callback?.();
			return windowLike;
		});
		window.utools = {
			...(window.utools ?? {}),
			createBrowserWindow,
		} as unknown as typeof window.utools;

		const { openStickyNoteWindow } = await import('./stickyWindowService');
		const reactiveSource = reactive({
			...source,
			filter: {
				tags: ['work'],
				dateRange: { start: 1, end: 2 },
			},
		});

		openStickyNoteWindow(reactiveSource);

		expect(send).toHaveBeenCalledWith('window', expect.objectContaining({
			type: 'sticky-note',
			source: expect.objectContaining({
				filter: { tags: ['work'], dateRange: { start: 1, end: 2 } },
			}),
		}));
	});

	it('creates the sticky window visible instead of relying on a hidden load callback', async () => {
		const createBrowserWindow = vi.fn((_url: string, _options: Record<string, unknown>) => ({
			show: vi.fn(),
			setAlwaysOnTop: vi.fn(),
			isDestroyed: () => false,
		}));
		window.utools = {
			...(window.utools ?? {}),
			createBrowserWindow,
			getCursorScreenPoint: () => ({ x: 100, y: 100 }),
			getDisplayNearestPoint: () => ({ bounds: { x: 0, y: 0, width: 1440, height: 900 } }),
		} as unknown as typeof window.utools;

		const { openStickyNoteWindow } = await import('./stickyWindowService');

		openStickyNoteWindow(source);

		expect(createBrowserWindow.mock.calls[0]?.[1]).toMatchObject({ show: true });
	});

	it('applies friendly sticky size and position settings when creating the window', async () => {
		const createBrowserWindow = vi.fn((_url: string, _options: Record<string, unknown>) => ({
			show: vi.fn(),
			setAlwaysOnTop: vi.fn(),
			isDestroyed: () => false,
		}));
		window.utools = {
			...(window.utools ?? {}),
			createBrowserWindow,
			getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 1440, height: 900 } }),
		} as unknown as typeof window.utools;
		const { DEFAULT_SETTINGS } = await import('../types/settings');
		const { settingsService } = await import('./settingsService');
		settingsService.saveSettings({
			...DEFAULT_SETTINGS,
			stickyWindowWidthPreset: 'wide',
			stickyWindowHeightPreset: 'tall',
			stickyWindowPositionPreset: 'center',
		});

		const { openStickyNoteWindow } = await import('./stickyWindowService');

		openStickyNoteWindow(source);

		expect(createBrowserWindow.mock.calls[0]?.[1]).toMatchObject({
			x: 440,
			y: 90,
			width: 560,
			height: 720,
			minWidth: 360,
			minHeight: 420,
		});
	});

	it('updates a reused sticky window size and position when settings changed', async () => {
		const setSize = vi.fn();
		const setPosition = vi.fn();
		const send = vi.fn();
		const createBrowserWindow = vi.fn((_url: string, _options: Record<string, unknown>) => ({
			show: vi.fn(),
			setAlwaysOnTop: vi.fn(),
			isDestroyed: () => false,
			setSize,
			setPosition,
			webContents: { send },
		}));
		window.utools = {
			...(window.utools ?? {}),
			createBrowserWindow,
			getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 1440, height: 900 } }),
		} as unknown as typeof window.utools;
		const { DEFAULT_SETTINGS } = await import('../types/settings');
		const { settingsService } = await import('./settingsService');
		settingsService.saveSettings(DEFAULT_SETTINGS);
		const { openStickyNoteWindow } = await import('./stickyWindowService');

		openStickyNoteWindow(source);
		settingsService.saveSettings({
			...DEFAULT_SETTINGS,
			stickyWindowWidthPreset: 'extra-wide',
			stickyWindowHeightPreset: 'tall',
			stickyWindowPositionPreset: 'bottom-right',
		});
		openStickyNoteWindow(source);

		expect(createBrowserWindow).toHaveBeenCalledTimes(1);
		expect(setSize).toHaveBeenCalledWith(680, 720);
		expect(setPosition).toHaveBeenCalledWith(728, 132);
	});

	it('does not open an external browser fallback outside uTools', async () => {
		(window as unknown as { utools: typeof window.utools | undefined }).utools = undefined;
		const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

		const { openStickyNoteWindow } = await import('./stickyWindowService');

		expect(openStickyNoteWindow(source)).toEqual({ ok: false, reason: 'utools-unavailable' });
		expect(openSpy).not.toHaveBeenCalled();
	});
});

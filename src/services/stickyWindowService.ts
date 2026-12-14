import { STICKY_WINDOW_STATE, type StickyNoteSource, type StickyWindowState } from '../types/stickyNote';
import { settingsService } from './settingsService';
import { stickyNoteService } from './stickyNoteService';
import { windowPreferenceService, type StickyWindowBounds } from './windowPreferenceService';

type StickyWindow = BrowserWindow.WindowInstance;

interface StickyWindowInitPayload {
	type: 'sticky-note';
	senderId: string;
	source: StickyNoteSource;
	appUrl: string;
	createdAt: number;
}

export type StickyWindowOpenResult = { ok: true } | { ok: false; reason: 'utools-unavailable' | 'create-failed' };

const COLLAPSED_SIZE = { width: 280, height: 42 };

let stickyWindow: StickyWindow | null = null;
let stickyWindowReady = false;
let pendingInitPayload: StickyWindowInitPayload | null = null;
let expandedBounds: { size: [number, number]; minimum: [number, number] } | null = null;
let pinned = true;

const getStickyUrl = (): string => {
	return 'sticky.html';
};

const getStickyAppUrl = (): string => {
	if (location.protocol === 'http:' || location.protocol === 'https:') {
		const url = new URL(location.href);
		url.search = '?window=sticky-note';
		url.hash = '';
		return url.toString();
	}
	return 'index.html?window=sticky-note';
};

const createSenderId = (): string => `sticky-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const createInitPayload = (source: StickyNoteSource): StickyWindowInitPayload => ({
	type: 'sticky-note',
	senderId: createSenderId(),
	source,
	appUrl: getStickyAppUrl(),
	createdAt: Date.now(),
});

const showStickyWindow = (win: StickyWindow | null): void => {
	try {
		win?.show?.();
	} catch {
		// Showing the window is best effort; creation failure is handled by caller.
	}
};

const canReuseWindow = (win: StickyWindow | null): win is StickyWindow => {
	if (!win) return false;
	try {
		return win.isDestroyed ? !win.isDestroyed() : true;
	} catch {
		return false;
	}
};

const sendWindowState = (win: StickyWindow): void => {
	const state: StickyWindowState = { pinned, collapsed: expandedBounds !== null };
	win.webContents.send(STICKY_WINDOW_STATE, state);
};

const restoreExpandedSize = (win: StickyWindow): void => {
	if (!expandedBounds) return;
	win.setResizable(true);
	win.setMinimumSize(...expandedBounds.minimum);
	win.setSize(...expandedBounds.size);
	expandedBounds = null;
};

const toggleCollapsed = (win: StickyWindow): void => {
	if (expandedBounds) {
		restoreExpandedSize(win);
		return;
	}
	const size = win.getSize();
	const minimum = win.getMinimumSize();
	// Shrink the native hit area, not just the page inside the window.
	const width = Math.min(size[0], COLLAPSED_SIZE.width);
	const height = COLLAPSED_SIZE.height;
	expandedBounds = { size, minimum };
	try {
		win.setMinimumSize(width, height);
		win.setSize(width, height);
		win.setResizable(false);
	} catch (error) {
		restoreExpandedSize(win);
		console.warn('便签折叠失败，已恢复窗口尺寸', error);
	}
};

export const handleStickyWindowCommand = (event: Event): void => {
	const win = stickyWindow;
	if (!canReuseWindow(win)) return;
	switch ((event as CustomEvent<unknown>).detail) {
		case 'minimize':
			win.minimize();
			return;
		case 'toggle-pin':
			win.setAlwaysOnTop(!win.isAlwaysOnTop());
			break;
		case 'toggle-collapse':
			toggleCollapsed(win);
			break;
		case 'get-state':
			break;
		default:
			return;
	}
	pinned = win.isAlwaysOnTop();
	sendWindowState(win);
};

const prepareReusedWindow = (win: StickyWindow, bounds: StickyWindowBounds): void => {
	try {
		if (win.isMinimized?.()) win.restore();
		if (expandedBounds) {
			restoreExpandedSize(win);
			sendWindowState(win);
		}
		win.setMinimumSize?.(bounds.minWidth, bounds.minHeight);
		win.setSize?.(bounds.width, bounds.height);
		win.setPosition?.(bounds.x, bounds.y);
	} catch (error) {
		// A geometry error does not invalidate an otherwise reusable window.
		console.warn('便签窗口尺寸或位置未更新', error);
	}
};

export const openStickyNoteWindow = (source: StickyNoteSource): StickyWindowOpenResult => {
	const nextSource = stickyNoteService.saveSource({ ...source, updatedAt: Date.now() });
	const utools = window.utools;
	const payload = createInitPayload(nextSource);
	const bounds = windowPreferenceService.resolveStickyWindowBounds(settingsService.getSettings(), utools);

	if (canReuseWindow(stickyWindow)) {
		prepareReusedWindow(stickyWindow, bounds);
		try {
			if (!stickyWindowReady) {
				pendingInitPayload = payload;
				return { ok: true };
			}
			stickyWindow.webContents?.send?.('jianyue:sticky-source-updated', payload);
			showStickyWindow(stickyWindow);
			utools?.hideMainWindow?.(true);
			return { ok: true };
		} catch {
			stickyWindow = null;
			stickyWindowReady = false;
		}
	}

	if (!utools?.createBrowserWindow) {
		console.warn('请在 uTools 插件环境中打开便签窗口');
		return { ok: false, reason: 'utools-unavailable' };
	}

	expandedBounds = null;
	stickyWindowReady = false;
	pendingInitPayload = payload;
	let win: StickyWindow | null = null;
	let loaded = false;
	let initSent = false;
	const sendInit = (): void => {
		if (initSent) return;
		if (!win?.webContents?.send) return;
		win.webContents.send('window', pendingInitPayload ?? payload);
		initSent = true;
		pendingInitPayload = null;
	};
	const handleLoaded = (): void => {
		loaded = true;
		if (!win) return;
		sendInit();
		if (!initSent) return;
		stickyWindowReady = initSent;
		showStickyWindow(win);
		utools.hideMainWindow?.(true);
	};

	try {
		win = utools.createBrowserWindow(getStickyUrl(), {
			show: true,
			title: '简悦清单便签',
			x: bounds.x,
			y: bounds.y,
			width: bounds.width,
			height: bounds.height,
			minWidth: bounds.minWidth,
			minHeight: bounds.minHeight,
			frame: false,
			closable: true,
			minimizable: true,
			resizable: true,
			alwaysOnTop: pinned,
			acceptFirstMouse: true,
			skipTaskbar: false,
			autoHideMenuBar: true,
			backgroundColor: '#00000000',
			transparent: true,
			webPreferences: {
				preload: './preload/stickyWindowPreload.js',
				zoomFactor: 1,
			},
		}, handleLoaded);
	} catch (error) {
		console.error(error);
		pendingInitPayload = null;
		return { ok: false, reason: 'create-failed' };
	}

	stickyWindow = win;
	if (loaded) handleLoaded();
	return { ok: true };
};

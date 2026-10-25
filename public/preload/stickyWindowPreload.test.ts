import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

describe('stickyWindowPreload', () => {
	it('waits for the loaded-page IPC before navigating to the sticky app', () => {
		const handlers = new Map<string, (_event: unknown, payload: unknown) => void>();
		const replace = vi.fn();
		const setItem = vi.fn();
		const script = readFileSync('public/preload/stickyWindowPreload.js', 'utf8');
		runInNewContext(script, {
			require: (name: string) => name === 'electron'
				? { ipcRenderer: { on: (channel: string, handler: (_event: unknown, payload: unknown) => void) => handlers.set(channel, handler) } }
				: undefined,
			window: {
				location: { protocol: 'file:', href: 'file:///plugin/sticky.html', replace },
				sessionStorage: { setItem },
				dispatchEvent: vi.fn(),
			},
			document: { getElementById: () => ({ textContent: '' }) },
			CustomEvent: class { constructor(_name: string, _options: unknown) {} },
			URL,
		});

		expect(replace).not.toHaveBeenCalled();
		handlers.get('window')?.(null, { type: 'sticky-note', appUrl: 'index.html?window=sticky-note', source: { title: '今天' } });
		expect(replace).toHaveBeenCalledWith('index.html?window=sticky-note');
		expect(setItem).toHaveBeenCalledTimes(1);
	});
});

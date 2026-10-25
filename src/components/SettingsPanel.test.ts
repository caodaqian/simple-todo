import { afterEach, describe, expect, it } from 'vitest';
import { createApp, h, nextTick } from 'vue';
import { settingsService } from '../services/settingsService';
import { DEFAULT_SETTINGS } from '../types/settings';
import SettingsPanel from './SettingsPanel.vue';

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	document.body.innerHTML = '';
	delete window.utools;
});

describe('SettingsPanel 通知偏好', () => {
	it('分别展示五类通知开关，修改后持久化且不影响其他事件', async () => {
		const storage = new Map<string, string>();
		Object.defineProperty(window, 'utools', {
			configurable: true,
			value: {
				dbStorage: {
					getItem: (key: string) => storage.get(key) ?? null,
					setItem: (key: string, value: string) => { storage.set(key, value); },
				},
			},
		});
		settingsService.saveSettings(DEFAULT_SETTINGS);
		const root = document.createElement('div');
		document.body.append(root);
		const app = createApp({
			setup: () => () => h(SettingsPanel, {
				modelValue: true,
				settings: settingsService.getSettingsRef().value,
			}),
		});
		app.mount(root);
		unmount = () => app.unmount();
		await nextTick();

		const controls = Array.from(document.body.querySelectorAll<HTMLInputElement>('[data-notification-category]'));
		expect(controls.map((input) => input.closest('label')?.textContent?.trim())).toEqual([
			'任务完成', '父任务完成受阻', '任务到期提醒', '漏提醒补报', '番茄钟结束',
		]);
		const dueControl = controls.find((input) => input.dataset.notificationCategory === 'taskDue')!;
		dueControl.click();
		await nextTick();

		expect(dueControl.checked).toBe(false);
		expect(settingsService.getSettings().notificationPreferences).toEqual({
			taskCompleted: true,
			taskBlocked: true,
			taskDue: false,
			missedReminder: true,
			pomodoroCompleted: true,
		});
	});
});

describe('SettingsPanel 每日便签', () => {
	it('shows the defaults and saves the selected time and task view through uTools', async () => {
		const storage = new Map<string, string>();
		const schedules: Array<{ code: string; trigger: { cron: string } }> = [];
		window.utools = {
			dbStorage: {
				getItem: (key: string) => storage.get(key) ?? null,
				setItem: (key: string, value: string) => { storage.set(key, value); },
				removeItem: (key: string) => { storage.delete(key); },
			},
			requestSchedule: async (schedule: { code: string; trigger: { cron: string } }) => { schedules.push(schedule); },
			getSchedules: () => schedules,
			removeSchedule: (code: string) => {
				const index = schedules.findIndex((schedule) => schedule.code === code);
				if (index >= 0) schedules.splice(index, 1);
			},
		} as unknown as typeof window.utools;
		settingsService.saveSettings(DEFAULT_SETTINGS);
		const root = document.createElement('div');
		document.body.append(root);
		const app = createApp({
			setup: () => () => h(SettingsPanel, {
				modelValue: true,
				settings: settingsService.getSettingsRef().value,
			}),
		});
		app.mount(root);
		unmount = () => app.unmount();
		await nextTick();

		const enabled = document.querySelector<HTMLInputElement>('[data-daily-sticky-enabled]')!;
		const time = document.querySelector<HTMLInputElement>('[data-daily-sticky-time]')!;
		const section = document.querySelector<HTMLSelectElement>('[data-daily-sticky-section]')!;
		expect(enabled.checked).toBe(false);
		expect(time.value).toBe('10:30');
		expect(section.value).toBe('today');

		enabled.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(settingsService.getSettings().dailySticky.enabled).toBe(true);
		time.value = '11:45';
		time.dispatchEvent(new Event('change', { bubbles: true }));
		await new Promise((resolve) => setTimeout(resolve, 0));
		section.value = 'week';
		section.dispatchEvent(new Event('change', { bubbles: true }));
		await nextTick();
		expect(settingsService.getSettings().dailySticky).toEqual({ enabled: true, time: '11:45', section: 'week' });
		expect(schedules[0]?.trigger.cron).toBe('45 11 * * *');
		expect(JSON.parse(storage.get('jianyue.settings') ?? '{}').dailySticky.section).toBe('week');
	});
});

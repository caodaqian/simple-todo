import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../types/settings';
import { settingsService } from './settingsService';
import { buildStickyTaskGroups } from './stickyViewProjection';
import type { Task } from '../types/task';
import type { StickyNoteSource } from '../types/stickyNote';
import {
	configureDailySticky,
	DAILY_STICKY_SCHEDULE_CODE,
	openScheduledSticky,
	registerDailyStickySchedule,
} from './dailyStickyScheduleService';

const makeTask = (id: string, dueEnd: number): Task => ({
	id, title: id, description: '', status: 'todo', priority: 'medium', tags: [], group: '',
	createdAt: dueEnd, updatedAt: dueEnd, dueEnd, subtasks: [],
});

describe('dailyStickyScheduleService', () => {
	const schedules: Array<{ code: string; trigger: { cron: string } }> = [];
	const requestSchedule = vi.fn(async (schedule: { code: string; trigger: { cron: string } }) => {
		schedules.push(schedule);
	});
	const removeSchedule = vi.fn((code: string) => {
		const index = schedules.findIndex((schedule) => schedule.code === code);
		if (index >= 0) schedules.splice(index, 1);
	});

	beforeEach(() => {
		vi.clearAllMocks();
		schedules.length = 0;
		window.utools = {
			requestSchedule,
			getSchedules: () => schedules,
			removeSchedule,
		} as unknown as typeof window.utools;
		settingsService.saveSettings(DEFAULT_SETTINGS);
	});

	it('requests one daily cron schedule and persists enabled only after uTools creates it', async () => {
		const result = await configureDailySticky({ enabled: true });
		expect(result).toEqual({ ok: true });
		expect(schedules).toEqual([{ code: DAILY_STICKY_SCHEDULE_CODE, label: '每天打开简悦清单便签', trigger: { cron: '30 10 * * *' } }]);
		expect(settingsService.getSettings().dailySticky.enabled).toBe(true);
	});

	it('keeps the switch off when the user declines the uTools schedule request', async () => {
		requestSchedule.mockImplementationOnce(async () => undefined);
		const result = await configureDailySticky({ enabled: true });
		expect(result).toEqual({ ok: false, reason: 'rejected' });
		expect(settingsService.getSettings().dailySticky.enabled).toBe(false);
	});

	it('replaces the schedule when the time changes and removes it when disabled', async () => {
		await configureDailySticky({ enabled: true });
		await configureDailySticky({ time: '07:15' });
		expect(removeSchedule).toHaveBeenCalledWith(DAILY_STICKY_SCHEDULE_CODE);
		expect(schedules).toHaveLength(1);
		expect(schedules[0]?.trigger.cron).toBe('15 7 * * *');
		await configureDailySticky({ enabled: false });
		expect(schedules).toHaveLength(0);
		expect(settingsService.getSettings().dailySticky.enabled).toBe(false);
	});

	it('uses the default time instead of submitting an invalid cron rule', async () => {
		await configureDailySticky({ time: '', enabled: true });
		expect(schedules[0]?.trigger.cron).toBe('30 10 * * *');
		expect(settingsService.getSettings().dailySticky.time).toBe('10:30');
	});

	it('opens a sticky note filtered to the selected section when the schedule fires', () => {
		settingsService.updateSettings({ dailySticky: { enabled: true, time: '10:30', section: 'today' } });
		const open = vi.fn((_source: StickyNoteSource) => ({ ok: true as const }));
		const fired = openScheduledSticky(DAILY_STICKY_SCHEDULE_CODE, open);
		expect(fired).toBe(true);
		const source = open.mock.calls[0]?.[0];
		expect(source).toBeDefined();
		const today = new Date();
		today.setHours(12, 0, 0, 0);
		const tomorrow = new Date(today);
		tomorrow.setDate(tomorrow.getDate() + 1);
		expect(buildStickyTaskGroups([makeTask('today', today.getTime()), makeTask('tomorrow', tomorrow.getTime())], source!)[0]?.tasks.map((item) => item.task.id)).toEqual(['today']);
	});

	it('ignores other codes and a disabled preference', () => {
		const open = vi.fn((_source: StickyNoteSource) => ({ ok: true as const }));
		expect(openScheduledSticky('other', open)).toBe(false);
		expect(openScheduledSticky(DAILY_STICKY_SCHEDULE_CODE, open)).toBe(false);
		expect(open).not.toHaveBeenCalled();
	});

	it('registers one callback that handles the matching uTools trigger', () => {
		const onScheduleTrigger = vi.fn();
		window.utools = { ...(window.utools ?? {}), onScheduleTrigger } as typeof window.utools;
		registerDailyStickySchedule();
		expect(onScheduleTrigger).toHaveBeenCalledTimes(1);
		const callback = onScheduleTrigger.mock.calls[0]?.[0] as (action: { code: string }) => void;
		expect(() => callback({ code: 'other' })).not.toThrow();
	});
});

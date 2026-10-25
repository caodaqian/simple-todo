import { DEFAULT_SETTINGS, type DailyStickySettings, type DailyStickySection } from '../types/settings';
import type { StickyNoteSource } from '../types/stickyNote';
import { toggleSidebarFilter } from './filterUtils';
import { getTaskDateRules } from './searchService';
import { settingsService } from './settingsService';
import { stickyNoteService } from './stickyNoteService';
import { openStickyNoteWindow, type StickyWindowOpenResult } from './stickyWindowService';

export const DAILY_STICKY_SCHEDULE_CODE = 'jianyue.daily-sticky';

type ConfigureResult = { ok: true } | { ok: false; reason: 'unavailable' | 'rejected' | 'failed' };

interface ScheduleApi {
	requestSchedule(schedule: { code: string; label: string; trigger: { cron: string } }): Promise<void>;
	getSchedules(): Array<{ code: string }>;
	removeSchedule(code: string): void;
	onScheduleTrigger?: (callback: (action: { code: string }) => void) => void;
}

const sectionLabels: Record<DailyStickySection, string> = {
	today: '今天',
	week: '最近7天',
	overdue: '已过期',
	inbox: '收集箱',
	done: '已完成',
	archived: '已归档',
};

const getScheduleApi = (): ScheduleApi | null => {
	const utools = window.utools;
	return utools && typeof utools.requestSchedule === 'function'
		&& typeof utools.getSchedules === 'function'
		&& typeof utools.removeSchedule === 'function'
		? utools as unknown as ScheduleApi
		: null;
};

const hasSchedule = (api: ScheduleApi): boolean =>
	api.getSchedules().some((schedule) => schedule.code === DAILY_STICKY_SCHEDULE_CODE);

export const configureDailySticky = async (patch: Partial<DailyStickySettings>): Promise<ConfigureResult> => {
	const previous = settingsService.getSettings().dailySticky;
	const next = { ...previous, ...patch };
	if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(next.time)) {
		next.time = DEFAULT_SETTINGS.dailySticky.time;
	}
	if (patch.enabled === undefined && (patch.time === undefined || !previous.enabled)) {
		settingsService.updateSettings({ dailySticky: next });
		return { ok: true };
	}

	const api = getScheduleApi();
	if (!api) {
		settingsService.updateSettings({ dailySticky: { ...next, enabled: false } });
		return { ok: false, reason: 'unavailable' };
	}

	try {
		const exists = hasSchedule(api);
		if (!next.enabled) {
			if (exists) api.removeSchedule(DAILY_STICKY_SCHEDULE_CODE);
			settingsService.updateSettings({ dailySticky: { ...next, enabled: false } });
			return { ok: true };
		}

		if (exists && previous.time === next.time) {
			settingsService.updateSettings({ dailySticky: next });
			return { ok: true };
		}

		if (exists) api.removeSchedule(DAILY_STICKY_SCHEDULE_CODE);
		const [hours, minutes] = next.time.split(':').map(Number);
		await api.requestSchedule({
			code: DAILY_STICKY_SCHEDULE_CODE,
			label: '每天打开简悦清单便签',
			trigger: { cron: `${minutes} ${hours} * * *` },
		});
		const enabled = hasSchedule(api);
		settingsService.updateSettings({ dailySticky: { ...next, enabled } });
		return enabled ? { ok: true } : { ok: false, reason: 'rejected' };
	} catch {
		settingsService.updateSettings({ dailySticky: { ...next, enabled: false } });
		return { ok: false, reason: 'failed' };
	}
};

export const openScheduledSticky = (
	code: string,
	open: (source: StickyNoteSource) => StickyWindowOpenResult = openStickyNoteWindow,
): boolean => {
	const { dailySticky, defaultView } = settingsService.getSettings();
	if (code !== DAILY_STICKY_SCHEDULE_CODE || !dailySticky.enabled) return false;
	const source = stickyNoteService.buildSourceFromCurrent({
		title: sectionLabels[dailySticky.section],
		view: defaultView,
		section: dailySticky.section,
		filter: toggleSidebarFilter({}, dailySticky.section, getTaskDateRules()),
	});
	return open(source).ok;
};

export const registerDailyStickySchedule = (): void => {
	window.utools?.onScheduleTrigger?.(({ code }) => {
		if (code !== DAILY_STICKY_SCHEDULE_CODE) return;
		if (!openScheduledSticky(code) && settingsService.getSettings().dailySticky.enabled) {
			throw new Error('无法打开简悦清单便签');
		}
	});
};

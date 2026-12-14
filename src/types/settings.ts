export type AppearanceMode = 'light' | 'dark' | 'system';

export const TODO_VIEW_LABELS = { list: '列表', kanban: '看板', eisenhower: '四象限', calendar: '日历' } as const;
export type TodoView = keyof typeof TODO_VIEW_LABELS;

export const STICKY_SECTION_LABELS = {
	today: '今天', week: '最近7天', overdue: '已过期', inbox: '收集箱', done: '已完成', archived: '已归档',
} as const;
export type DailyStickySection = keyof typeof STICKY_SECTION_LABELS;

export interface DailyStickySettings {
	enabled: boolean;
	time: string;
	section: DailyStickySection;
}

export type FontScale = 'compact' | 'standard' | 'comfortable' | 'large';

export type MainWindowHeightPreset = 'compact' | 'standard' | 'spacious' | 'immersive';

export type StickyWindowSizePreset = 'compact' | 'standard' | 'wide' | 'tall';

export type StickyWindowWidthPreset = 'narrow' | 'standard' | 'wide' | 'extra-wide';

export type StickyWindowHeightPreset = 'compact' | 'standard' | 'tall' | 'extra-tall';

export type StickyWindowPositionPreset = 'auto' | 'top-left' | 'top-right' | 'center' | 'bottom-right';

export type AccentColor =
	| 'rosewater' | 'flamingo' | 'pink' | 'mauve'
	| 'red' | 'maroon' | 'peach' | 'yellow'
	| 'green' | 'teal' | 'sky' | 'sapphire'
	| 'blue' | 'lavender';

export const ACCENT_COLORS: readonly AccentColor[] = [
	'rosewater', 'flamingo', 'pink', 'mauve',
	'red', 'maroon', 'peach', 'yellow',
	'green', 'teal', 'sky', 'sapphire',
	'blue', 'lavender',
] as const;

import type { TaskSearchFilter, TaskSortConfig } from './task';
import type { WebhookSettings } from './webhook';

export interface SavedFilterView {
	id: string;
	name: string;
	starred: boolean;
	view: TodoView;
	section: string;
	filter: TaskSearchFilter;
	sort?: TaskSortConfig;
	/**
	 * @deprecated 旧结构字段，仅用于迁移时读取。新代码请使用 `filter.tags`。
	 */
	tagFilter?: string[];
	/**
	 * @deprecated 旧结构字段，仅用于迁移时读取。新代码请使用 `filter.showCompleted`。
	 */
	showCompleted?: boolean;
}

export type NotificationCategory = 'taskCompleted' | 'taskBlocked' | 'taskDue' | 'missedReminder' | 'pomodoroCompleted';

export type NotificationPreferences = Record<NotificationCategory, boolean>;

export interface AppSettings {
	appearanceMode: AppearanceMode;
	accentColor: AccentColor;
	fontScale: FontScale;
	mainWindowHeightPreset: MainWindowHeightPreset;
	stickyWindowSizePreset: StickyWindowSizePreset;
	stickyWindowWidthPreset: StickyWindowWidthPreset;
	stickyWindowHeightPreset: StickyWindowHeightPreset;
	stickyWindowPositionPreset: StickyWindowPositionPreset;
	showCompleted: boolean;
	defaultView: TodoView;
	dailySticky: DailyStickySettings;
	/** @deprecated Retained for migration from the legacy global notification switch. */
	notifyEnabled: boolean;
	notificationPreferences: NotificationPreferences;
	pomodoroMinutes: number;
	savedViews: SavedFilterView[];
	webhooks?: WebhookSettings;
}

export type NormalizedAppSettings = Omit<AppSettings, 'webhooks'> & {
	webhooks: WebhookSettings;
};

export const DEFAULT_WEBHOOK_SETTINGS: WebhookSettings = {
	feishu: {
		enabled: false,
		events: ['task.due', 'task.completed', 'digest.daily'],
	},
	dingtalk: {
		enabled: false,
		events: ['task.due', 'task.completed', 'digest.daily'],
	},
	dailyDigest: {
		enabled: false,
		time: '09:00',
		timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
	},
};

export const DEFAULT_SETTINGS: NormalizedAppSettings = {
	appearanceMode: 'system',
	accentColor: 'mauve',
	fontScale: 'standard',
	mainWindowHeightPreset: 'standard',
	stickyWindowSizePreset: 'standard',
	stickyWindowWidthPreset: 'standard',
	stickyWindowHeightPreset: 'standard',
	stickyWindowPositionPreset: 'auto',
	showCompleted: false,
	defaultView: 'list',
	dailySticky: { enabled: false, time: '10:30', section: 'today' },
	notifyEnabled: true,
	notificationPreferences: {
		taskCompleted: true,
		taskBlocked: true,
		taskDue: true,
		missedReminder: true,
		pomodoroCompleted: true,
	},
	pomodoroMinutes: 40,
	savedViews: [],
	webhooks: DEFAULT_WEBHOOK_SETTINGS,
};

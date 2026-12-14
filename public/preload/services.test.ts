import { createRequire } from 'node:module';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import plugin from '../plugin.json';

const require = createRequire(import.meta.url);
const webhookClient = require('./webhookClient.js') as { sendWebhook: typeof vi.fn; formatWebhookEvent: typeof vi.fn };

describe('MCP tool registration', () => {
	beforeEach(() => {
		vi.resetModules();
		vi.restoreAllMocks();
		window.utools = {
			...(window.utools ?? {}),
			dbStorage: { getItem: vi.fn(), setItem: vi.fn() },
			dbCryptoStorage: { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() },
			getPath: vi.fn(() => '/tmp'),
			showNotification: vi.fn(),
			registerTool: vi.fn(),
		} as typeof window.utools;
	});

	it('exposes only the narrow webhook credential API to the renderer', async () => {
		await import('./services.js');

		expect(Object.keys(window.services.webhooks).sort()).toEqual(['clearCredentials', 'getStatuses', 'saveCredentials', 'sendEvent', 'testCredentials']);
		expect(window.services.webhooks).not.toHaveProperty('read');
		expect(window.services.webhooks).not.toHaveProperty('sendWebhook');
		expect(window.services.webhooks).not.toHaveProperty('send');
	});

	it('returns invalid_credentials when sending an event to an unconfigured target', async () => {
		const sendWebhookMock = vi.spyOn(webhookClient, 'sendWebhook');
		await import('./services.js');

		const result = await window.services.webhooks.sendEvent('feishu', {
			id: 'due-1', type: 'task.due', occurredAt: 1, payload: { task: { id: '1', title: '任务' }, reminderAt: 1 },
		});

		expect(result).toEqual({ ok: false, errorCode: 'invalid_credentials' });
		expect(sendWebhookMock).not.toHaveBeenCalled();
	});

	it('formats and sends only a structured stored-credential event', async () => {
		const credentials = { url: 'https://open.feishu.cn/open-apis/bot/v2/hook/token' };
		const event = {
			id: 'completed-1',
			type: 'task.completed' as const,
			occurredAt: 3,
			payload: { task: { id: '1', title: '完成任务', description: '', priority: 'low', tags: [], group: '', completedAt: 3 } },
		};
		window.utools!.dbCryptoStorage!.getItem = vi.fn(() => credentials);
		const formatMock = vi.spyOn(webhookClient, 'formatWebhookEvent').mockReturnValue({ title: '任务完成', text: '关键词\n任务：完成任务' });
		const sendMock = vi.spyOn(webhookClient, 'sendWebhook').mockResolvedValue({ ok: true, status: 200 });
		await import('./services.js');

		const result = await window.services.webhooks.sendEvent('feishu', event, '关键词');

		expect(result).toEqual({ ok: true, status: 200 });
		expect(formatMock).toHaveBeenCalledWith(event, '关键词');
		expect(sendMock).toHaveBeenCalledWith('feishu', credentials, { title: '任务完成', text: '关键词\n任务：完成任务' });
		expect(window.services.webhooks).not.toHaveProperty('sendWebhook');
		expect(window.services.webhooks).not.toHaveProperty('send');
	});

	it('rejects unsupported event targets before reading credentials or sending', async () => {
		const readMock = vi.mocked(window.utools!.dbCryptoStorage!.getItem);
		const sendMock = vi.spyOn(webhookClient, 'sendWebhook');
		await import('./services.js');

		await expect((window.services.webhooks.sendEvent as Function)('slack', {})).rejects.toThrow('不支持的 Webhook 平台');
		expect(readMock).not.toHaveBeenCalled();
		expect(sendMock).not.toHaveBeenCalled();
	});

	it('does not send when structured event formatting fails', async () => {
		window.utools!.dbCryptoStorage!.getItem = vi.fn(() => ({ url: 'https://oapi.dingtalk.com/robot/send?access_token=token' }));
		const formatMock = vi.spyOn(webhookClient, 'formatWebhookEvent').mockImplementation(() => {
			throw new Error('Webhook event is invalid.');
		});
		const sendMock = vi.spyOn(webhookClient, 'sendWebhook');
		await import('./services.js');

		await expect(window.services.webhooks.sendEvent('dingtalk', {} as never)).rejects.toThrow('Webhook event is invalid.');
		expect(formatMock).toHaveBeenCalledOnce();
		expect(sendMock).not.toHaveBeenCalled();
	});

	it('returns invalid_credentials when testing an unconfigured webhook', async () => {
		const sendWebhookMock = vi.spyOn(webhookClient, 'sendWebhook');
		await import('./services.js');

		const result = await window.services.webhooks.testCredentials('feishu');

		expect(result).toEqual({ ok: false, errorCode: 'invalid_credentials' });
		expect(sendWebhookMock).not.toHaveBeenCalled();
	});

	it('tests stored credentials with the fixed notification message', async () => {
		const credentials = {
			url: 'https://open.feishu.cn/open-apis/bot/v2/hook/sensitive-token',
			secret: 'sensitive-secret',
		};
		window.utools!.dbCryptoStorage!.getItem = vi.fn(() => credentials);
		await import('./services.js');
		const sendWebhookMock = vi.spyOn(webhookClient, 'sendWebhook').mockResolvedValue({ ok: true, status: 200 });

		const result = await window.services.webhooks.testCredentials('feishu');

		expect(result).toEqual({ ok: true, status: 200 });
		expect(sendWebhookMock).toHaveBeenCalledWith('feishu', credentials, {
			title: '简悦清单',
			text: '简悦清单机器人通知测试',
		});
	});

	it('routes webhook credential status and writes only through dbCryptoStorage', async () => {
		const encryptedValues = new Map<string, unknown>();
		window.utools!.dbCryptoStorage = {
			getItem: vi.fn((key: string) => encryptedValues.get(key) ?? null),
			setItem: vi.fn((key: string, value: unknown) => encryptedValues.set(key, value)),
			removeItem: vi.fn((key: string) => encryptedValues.delete(key)),
		};
		await import('./services.js');
		vi.mocked(window.utools!.dbStorage!.getItem).mockClear();
		vi.mocked(window.utools!.dbStorage!.setItem).mockClear();

		const saved = await window.services.webhooks.saveCredentials('feishu', {
			url: 'https://open.feishu.cn/open-apis/bot/v2/hook/sensitive-token-4321',
			secret: 'sensitive-secret',
		});
		const statuses = await window.services.webhooks.getStatuses();

		expect(saved).toEqual({ platform: 'feishu', configured: true, endpointLabel: 'feishu · …4321' });
		expect(statuses).toEqual([
			{ platform: 'feishu', configured: true, endpointLabel: 'feishu · …4321' },
			{ platform: 'dingtalk', configured: false },
		]);
		expect(window.utools!.dbCryptoStorage!.setItem).toHaveBeenCalledTimes(1);
		expect(window.utools!.dbCryptoStorage!.getItem).toHaveBeenCalled();
		expect(window.utools!.dbStorage!.getItem).not.toHaveBeenCalled();
		expect(window.utools!.dbStorage!.setItem).not.toHaveBeenCalled();
	});

	it('registers exactly the tools declared in plugin.json', async () => {
		await import('./services.js');

		const registered = vi.mocked(window.utools.registerTool).mock.calls.map(([name]) => name).sort();
		expect(registered).toEqual(Object.keys(plugin.tools).sort());
		expect(registered).toHaveLength(17);
	});

	it('passes MCP arguments through to template writes and applies dates and reminders to the new task', async () => {
		const data = new Map<string, string>();
		window.utools!.dbStorage = {
			getItem: (key) => data.get(key), setItem: (key, value) => data.set(key, value),
			removeItem: (key) => data.delete(key),
		};
		await import('./services.js');
		const handlers = new Map(vi.mocked(window.utools!.registerTool).mock.calls);
		const apply = (params: Record<string, unknown>) => handlers.get('todo_apply_template')!(params, {});
		const id = 'tpl-regression';
		data.set('jianyue.templates', JSON.stringify([{
			id, name: 'Test Template', title: '默认标题', priority: 'high', reminderOffset: 30, children: ['核对'],
		}]));

		await expect(apply({})).rejects.toThrow('template_id 不能为空');
		await expect(apply({ template_id: 'missing' })).rejects.toThrow('未找到模板');
		const result = await apply({
			template_id: id, title: '现场回归', group: '示例', tags: ['MCP', '数据'],
			all_day: true, due_start: '2026-12-09', due_end: '2026-12-11', reminder_offset: 60,
		});
		const [parent, child] = JSON.parse(data.get('jianyue.tasks')!);
		expect(result).toEqual({ task_id: parent.id, title: '现场回归' });
		expect(parent).toMatchObject({
			priority: 'high', group: '示例', tags: ['MCP', '数据'], allDay: true, reminderOffset: 60,
			dueStart: new Date(2026, 11, 9).getTime(), dueEnd: new Date(2026, 11, 11, 23, 59, 59, 999).getTime(),
		});
		expect(child).toMatchObject({ parentTaskId: parent.id, title: '核对' });
		await apply({ template_id: id, due_end: '2026-12-12', all_day: true });
		expect(JSON.parse(data.get('jianyue.tasks')!)[2]).toMatchObject({ title: '默认标题', reminderOffset: 30 });

		const created = await handlers.get('todo_create_template')!({ name: '草稿', title: '任务' }, {}) as { template_id: string };
		await handlers.get('todo_update_template')!({ template_id: created.template_id, name: '定稿' }, {});
		expect(JSON.parse(data.get('jianyue.templates')!)[1].name).toBe('定稿');
		await handlers.get('todo_delete_template')!({ template_id: created.template_id }, {});
		expect(JSON.parse(data.get('jianyue.templates')!)).toHaveLength(1);
	});

	it('writes each MCP task to an isolated native document', async () => {
		const documents = new Map<string, UtoolsDbDocument>();
		let revision = 0;
		window.utools.dbStorage = {
			getItem: vi.fn(() => null),
			setItem: vi.fn(),
			removeItem: vi.fn(),
		};
		window.utools.db = {
			get: (id) => documents.get(id) ?? null,
			put: (document) => {
				const current = documents.get(document._id);
				if (current && current._rev !== document._rev) return { ok: false, error: true, name: 'conflict' };
				const rev = `rev-${++revision}`;
				documents.set(document._id, { ...document, _rev: rev });
				return { ok: true, rev };
			},
			remove: (document) => {
				const current = documents.get(document._id);
				if (!current || current._rev !== document._rev) return { ok: false, error: true, name: 'conflict' };
				documents.delete(document._id);
				return { ok: true, rev: `rev-${++revision}` };
			},
			bulkDocs: (items) => items.map((item) => window.utools.db!.put(item)),
			allDocs: (prefix) => [...documents.values()].filter((document) => prefix === undefined || document._id.startsWith(prefix)),
		};

		await import('./services.js');

		const registered = vi.mocked(window.utools.registerTool).mock.calls;
		const createTask = registered.find(([name]) => name === 'todo_create_task')![1] as (params: { title: string }) => Promise<{ id: string }>;
		const updateTask = registered.find(([name]) => name === 'todo_update_task')![1] as (params: { task_id: string; title: string }) => Promise<{ title: string }>;

		const created = await createTask({ title: '先创建' });
		const updated = await updateTask({ task_id: created.id, title: '立即更新' });

		expect(updated.title).toBe('立即更新');
		expect(documents.get(`jianyue/task/${created.id}`)?.data).toMatchObject({ id: created.id, title: '立即更新' });
		expect(window.utools.dbStorage.setItem).not.toHaveBeenCalledWith('jianyue.tasks', expect.anything());
	});
});

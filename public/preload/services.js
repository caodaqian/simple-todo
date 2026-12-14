const fs = require('node:fs')
const path = require('node:path')
let ipcRenderer = null
try {
  ipcRenderer = require('electron').ipcRenderer
} catch {
  ipcRenderer = null
}
const {
  STORAGE_KEY,
  readTasksFromDb: readTasksFromDbPure,
  writeTasksToDb: writeTasksToDbPure,
  createTaskHandler,
  updateTaskHandler,
  deleteTaskHandler,
  searchTasksHandler,
  taskOverviewHandler,
  getTaskHandler,
  bulkUpdateHandler,
  createTemplateHandler,
  listTemplatesHandler,
  updateTemplateHandler,
  deleteTemplateHandler,
  applyTemplateHandler,
  snoozeReminderHandler,
  acknowledgeReminderHandler,
  listDueRemindersHandler,
  getReviewHandler,
  suggestOrganizationHandler,
} = require('./toolHandlers')
const { fetchPageTitle } = require('./linkTitle')
const { createWebhookCredentialStore } = require('./webhookCredentials')
const webhookClient = require('./webhookClient')
const { createToolStorage } = require('./toolStorage')
const { validateToolArguments } = require('./toolArguments')

const webhookCredentialStore = createWebhookCredentialStore(window.utools && window.utools.dbCryptoStorage)

// ── 原生 db 文档适配 ──────────────────────────────────────────────────
// 任务与模板一实体一文档，避免 dbStorage 单个数组文档的大小和同步冲突问题。
function db() {
  const { dbStorage, db: store } = window.utools
  return createToolStorage(dbStorage, store)
}

// Notify renderer that task store changed so it can refresh.
function notifyTasksChanged() {
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent('jianyue:tasks-changed'))
    }
  } catch {
    /* ignore — notification is best-effort */
  }
}

function notifyTemplatesChanged() {
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent('jianyue:templates-changed'))
    }
  } catch {
    /* ignore — notification is best-effort */
  }
}

if (ipcRenderer) {
  ipcRenderer.on('jianyue:sticky-window-command', function (_event, command) {
    window.dispatchEvent(new CustomEvent('jianyue:sticky-window-command', { detail: command }))
  })
  ipcRenderer.on('jianyue:tasks-changed', function () {
    notifyTasksChanged()
  })
  ipcRenderer.on('jianyue:open-task', function (_event, taskId) {
    if (typeof taskId !== 'string' || !taskId) return
    window.dispatchEvent(new CustomEvent('jianyue:open-task', { detail: taskId }))
  })
}

// ── window.services (file/node capabilities) ─────────────────────────
window.services = {

  webhooks: {
    async getStatuses() {
      return ['feishu', 'dingtalk'].map(function (platform) {
        return webhookCredentialStore.getStatus(platform)
      })
    },
    async saveCredentials(platform, input) {
      return webhookCredentialStore.save(platform, input)
    },
    async clearCredentials(platform) {
      webhookCredentialStore.clear(platform)
    },
    async testCredentials(platform) {
      const credentials = webhookCredentialStore.read(platform)
      if (!credentials) return { ok: false, errorCode: 'invalid_credentials' }
      return webhookClient.sendWebhook(platform, credentials, {
        title: '简悦清单',
        text: '简悦清单机器人通知测试',
      })
    },
    async sendEvent(platform, event, keyword) {
      const credentials = webhookCredentialStore.read(platform)
      if (!credentials) return { ok: false, errorCode: 'invalid_credentials' }
      const message = webhookClient.formatWebhookEvent(event, keyword)
      return webhookClient.sendWebhook(platform, credentials, message)
    },
  },

  // 获取安全外部网页的 <title>，失败时返回空字符串
  fetchPageTitle,

  // 读文件
  readFile(file) {
    return fs.readFileSync(file, { encoding: 'utf-8' })
  },
  // 文本写入到下载目录
  writeTextFile(text) {
    const filePath = path.join(window.utools.getPath('downloads'), Date.now().toString() + '.txt')
    fs.writeFileSync(filePath, text, { encoding: 'utf-8' })
    return filePath
  },
  // 图片写入到下载目录
  writeImageFile(base64Url) {
    const matchs = /^data:image\/([a-z]{1,20});base64,/i.exec(base64Url)
    if (!matchs) return
    const filePath = path.join(window.utools.getPath('downloads'), Date.now().toString() + '.' + matchs[1])
    fs.writeFileSync(filePath, base64Url.substring(matchs[0].length), { encoding: 'base64' })
    return filePath
  },
  // 导出所有任务为 JSON 文件
  exportTasks() {
    const tasks = readTasksFromDbPure(db())
    const filePath = path.join(window.utools.getPath('downloads'), 'jianyue-tasks-' + Date.now() + '.json')
    fs.writeFileSync(filePath, JSON.stringify(tasks, null, 2), { encoding: 'utf-8' })
    return { filePath, count: tasks.length }
  },
  // 从 JSON 文件导入任务
  importTasks(filePath) {
    const raw = fs.readFileSync(filePath, { encoding: 'utf-8' })
    const imported = JSON.parse(raw)
    if (!Array.isArray(imported)) {
      throw new Error('导入文件格式错误：期望 JSON 数组')
    }
    const storage = db()
    const existing = readTasksFromDbPure(storage)
    const existingIds = new Set(existing.map(function (t) { return t.id }))
    let added = 0
    for (const item of imported) {
      if (item && item.id && !existingIds.has(item.id)) {
        existing.push(item)
        existingIds.add(item.id)
        added++
      }
    }
    writeTasksToDbPure(storage, existing)
    notifyTasksChanged()
    return { added, total: existing.length }
  },
  __STORAGE_KEY__: STORAGE_KEY,
}

// ── MCP Tool Registration ─────────────────────────────────────────────
// Must be at top level, NOT inside onPluginEnter (AI Agent calls don't trigger onPluginEnter).
function register(name, handler, notifyChanged) {
  window.utools.registerTool(name, async function (params) {
    const input = validateToolArguments(name, params)
    const result = await handler(db(), input)
    if (notifyChanged) notifyChanged()
    return result
  })
}

register('todo_create_task', createTaskHandler, notifyTasksChanged)
register('todo_update_task', updateTaskHandler, notifyTasksChanged)
register('todo_delete_task', deleteTaskHandler, notifyTasksChanged)
register('todo_search_tasks', searchTasksHandler)
register('todo_get_task', getTaskHandler)
register('todo_get_overview', taskOverviewHandler)
register('todo_bulk_update', bulkUpdateHandler, notifyTasksChanged)
register('todo_get_review', getReviewHandler)
register('todo_suggest_organization', suggestOrganizationHandler)
register('todo_create_template', createTemplateHandler, notifyTemplatesChanged)
register('todo_list_templates', listTemplatesHandler)
register('todo_update_template', updateTemplateHandler, notifyTemplatesChanged)
register('todo_delete_template', deleteTemplateHandler, notifyTemplatesChanged)
register('todo_apply_template', applyTemplateHandler, notifyTasksChanged)
register('todo_snooze_reminder', snoozeReminderHandler, notifyTasksChanged)
register('todo_acknowledge_reminder', acknowledgeReminderHandler, notifyTasksChanged)
register('todo_list_due_reminders', listDueRemindersHandler)

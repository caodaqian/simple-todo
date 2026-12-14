// One adapter per invocation: writes must use the revisions observed by that handler.
const collections = new Map([
  ['jianyue.tasks', 'jianyue/task/'],
  ['jianyue.templates', 'jianyue/template/'],
])

function parseStoredArray(raw, key) {
  if (raw == null) return []
  let rows
  try { rows = typeof raw === 'string' ? JSON.parse(raw) : null } catch { /* invalid collection below */ }
  if (!Array.isArray(rows)) throw new Error(key + ' 数据格式错误，已停止操作')
  return rows
}

function parseCollection(raw, key) {
  const rows = parseStoredArray(raw, key)
  const ids = new Set()
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || !row.id.trim() || ids.has(row.id)) {
      throw new Error(key + ' 存在缺失或重复的 ID，已停止操作')
    }
    ids.add(row.id)
  }
  return rows
}

// Older task collections contained checklist items inside the parent rather than as documents.
function flattenLegacySubtasks(entities) {
  for (const parent of entities.values()) {
    if (!Array.isArray(parent.subtasks) || !parent.subtasks.length) continue
    for (const item of parent.subtasks) {
      if (!item || typeof item.id !== 'string' || !item.id.trim() || typeof item.title !== 'string') {
        throw new Error('旧子任务数据格式错误，已停止操作')
      }
      const existing = entities.get(item.id)
      if (existing && existing.parentTaskId !== parent.id) throw new Error('旧子任务 ID 冲突，已停止操作')
      if (existing) continue
      entities.set(item.id, {
        id: item.id, parentTaskId: parent.id, title: item.title, status: item.completed ? 'done' : 'todo',
        priority: parent.priority, group: parent.group, tags: parent.tags || [], description: '', subtasks: [],
        createdAt: item.createdAt ?? parent.createdAt, updatedAt: item.updatedAt ?? parent.updatedAt,
      })
    }
    entities.set(parent.id, { ...parent, subtasks: [] })
  }
}

function readSnapshot(storage, store, key, prefix) {
  const legacy = storage.getItem(key)
  const entities = new Map(parseCollection(legacy, key).map(row => [row.id, row]))
  if (key === 'jianyue.tasks') flattenLegacySubtasks(entities)
  const documents = new Map()
  if (store) {
    const rows = store.allDocs(prefix)
    if (!Array.isArray(rows)) throw new Error('无法读取文档列表：' + key)
    for (const doc of rows) {
      if (!doc || typeof doc._id !== 'string') throw new Error('文档标识无效：' + key)
      if (!doc._id.startsWith(prefix)) continue
      const id = doc._id.slice(prefix.length)
      if (!id || !doc._rev || doc.data?.id !== id) throw new Error('文档数据或版本无效：' + doc._id)
      documents.set(id, doc)
      entities.set(id, doc.data)
    }
    if (key === 'jianyue.tasks') flattenLegacySubtasks(entities)
  }
  return { legacy, documents, value: JSON.stringify([...entities.values()]) }
}

function checkWrite(result) {
  if (!result || !result.ok || result.error) {
    throw new Error('文档写入失败：' + (result?.message || result?.name || 'unknown'))
  }
  return result.rev
}

function writeDocuments(store, prefix, previous, next, finish) {
  const remaining = new Map(previous)
  const changes = []
  for (const entity of next) {
    const before = remaining.get(entity.id)
    remaining.delete(entity.id)
    if (!before || JSON.stringify(before.data) !== JSON.stringify(entity)) {
      changes.push({ id: prefix + entity.id, before, after: entity })
    }
  }
  for (const before of remaining.values()) changes.push({ id: before._id, before })

  const applied = []
  try {
    for (const change of changes) {
      const { id, before, after } = change
      const ref = before ? { _id: id, _rev: before._rev } : { _id: id }
      const rev = checkWrite(after ? store.put({ ...before, ...ref, data: after }) : store.remove(ref))
      applied.push({ id, before, rev })
    }
    finish()
  } catch (error) {
    // uTools has per-document revisions, not multi-document transactions. Never undo a newer edit.
    const unresolved = []
    for (const { id, before, rev } of applied.reverse()) {
      try {
        if (!rev) throw new Error('missing write revision')
        const ref = { _id: id, _rev: rev }
        checkWrite(before ? store.put({ ...before, ...ref }) : store.remove(ref))
      } catch { unresolved.push(id) }
    }
    if (unresolved.length) throw new Error(error.message + '；以下文档未能回滚，请重新读取：' + unresolved.join('、'))
    throw error
  }
}

function createToolStorage(storage, store) {
  const snapshots = new Map()
  return {
    getItem(key) {
      const prefix = collections.get(key)
      if (!prefix) return storage.getItem(key)
      if (!snapshots.has(key)) snapshots.set(key, readSnapshot(storage, store, key, prefix))
      return snapshots.get(key).value
    },
    setItem(key, value) {
      const prior = snapshots.get(key)
      if (!prior) throw new Error('写入前未成功读取：' + key)
      const unchangedLegacy = () => {
        if (storage.getItem(key) !== prior.legacy) throw new Error('数据已变更，请重新读取：' + key)
      }
      unchangedLegacy()
      if (!store) {
        storage.setItem(key, value)
      } else {
        writeDocuments(store, collections.get(key), prior.documents, parseCollection(value, key), () => {
          if (prior.legacy == null) return
          unchangedLegacy()
          if (storage.removeItem(key) === false) throw new Error('无法清理已迁移的数据：' + key)
        })
      }
      snapshots.delete(key)
    },
  }
}

module.exports = { createToolStorage, parseCollection, parseStoredArray }

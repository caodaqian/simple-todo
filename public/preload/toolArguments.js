// Validate the JSON types actually used in plugin.json before giving a tool access to storage.
const { tools } = require('../plugin.json')

function validateValue(value, schema, path) {
  if (schema.type === 'array') {
    if (!Array.isArray(value)) throw new Error(path + ' 必须为数组')
    value.forEach((item, i) => validateValue(item, schema.items, path + '[' + i + ']'))
  } else if (schema.type === 'object') {
    validateObject(value, schema, path + '.')
  } else if (typeof value !== schema.type || (schema.type === 'number' && !Number.isFinite(value))) {
    throw new Error(path + ' 类型错误，期望 ' + schema.type)
  }
  if (schema.enum && !schema.enum.includes(value)) throw new Error(path + ' 不是允许的取值')
}

function validateObject(value, schema, prefix, topLevel = false) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error((prefix || '工具参数') + ' 必须为对象')
  }
  const properties = schema.properties || {}
  for (const key of schema.required || []) {
    if (!Object.hasOwn(value, key) || value[key] == null) throw new Error(prefix + key + ' 不能为空')
  }
  for (const [key, item] of Object.entries(value)) {
    if (!Object.hasOwn(properties, key)) throw new Error('未知参数：' + prefix + key)
    // Older clients send null for absent optional fields. Each handler owns its clear/omit semantics.
    if (topLevel && item === null) continue
    validateValue(item, properties[key], prefix + key)
  }
}

function validateToolArguments(name, params = {}) {
  const schema = tools[name].inputSchema
  // Old clients used due_date before date ranges existed. Keep the accepted alias
  // without advertising it as a second deadline field to new callers.
  let effective = schema
  if (['todo_create_task', 'todo_update_task', 'todo_apply_template'].includes(name) && params && typeof params === 'object' && !Array.isArray(params)) {
    effective = { ...schema, properties: { ...schema.properties, due_date: { type: 'string' } } }
    params = { ...params }
    for (const key of ['due_date', 'due_start', 'due_end']) {
      if (typeof params[key] !== 'number') continue
      const date = new Date(params[key])
      if (!Number.isFinite(date.getTime())) throw new Error(key + ' 不是合法日期')
      params[key] = date.toISOString()
    }
  }
  // The search handler historically accepted one filter value as shorthand for an array.
  if (name === 'todo_search_tasks' && params && typeof params === 'object' && !Array.isArray(params)) {
    params = { ...params }
    for (const key of ['status', 'priority', 'tags']) {
      if (typeof params[key] === 'string') params[key] = [params[key]]
    }
  }
  validateObject(params, effective, '', true)
  return params
}

module.exports = { validateToolArguments }

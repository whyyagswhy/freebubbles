import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { ProtocolError } from '@modelcontextprotocol/server'
import { Problem, retryBusy } from './data.js'
import { changeOrTimeout } from './provider.js'
import { failure, parseInput, prepare, tidy, tools } from './tools.js'

const extension = 'io.modelcontextprotocol/tasks'
const keepMs = 24 * 3600000
const holdMs = 20000
const pollIntervalMs = 1000
const byId = { params: z.looseObject({ taskId: z.string() }) }

export const tasksCapability = { extensions: { [extension]: {} } }

export const takesTasks = ({ mcpReq: { envelope } }) =>
  Boolean(envelope?.['io.modelcontextprotocol/clientCapabilities']?.extensions?.[extension])

export const answer = result => ({ isError: Boolean(result.error), content: [{ type: 'text', text: JSON.stringify(result) }] })

const iso = ms => new Date(ms).toISOString()

const view = ({ id, state, note, created, changed, ends, result }) => ({
  taskId: id, status: state, ...(note && { statusMessage: note }), createdAt: iso(created), lastUpdatedAt: iso(changed),
  ttlMs: ends + keepMs - created, pollIntervalMs, ...(result && { result: answer(JSON.parse(result)) })
})

function find(db, id, owner) {
  const row = db.prepare('SELECT * FROM tasks WHERE id=? AND owner=? AND ends>?').get(id, owner, Date.now() - keepMs)
  if (!row) throw new ProtocolError(-32602, 'Unknown task. It ended more than a day ago, or it belongs to another connection.')
  return row
}

// Only an open task can change. Whoever ends it first decides the result, and everyone reads the same one.
const change = (db, id, fields) => retryBusy(db, () => db.prepare(`UPDATE tasks
  SET ${Object.keys(fields).map(name => `${name}=:${name}`)} WHERE id=:id AND state='working'`).run({ id, ...fields }))

async function start(context, { name, later }, args, owner) {
  const { provider: { db }, provider } = context
  const { input, seconds, note } = later.start(context, args)
  const { result } = later.look(context, input, seconds <= 0)
  if (result) return answer(tidy(provider, result))
  const now = Date.now()
  const row = { id: randomUUID(), owner, tool: name, input: JSON.stringify(input), state: 'working', note, created: now, changed: now, ends: now + seconds * 1000 }
  await retryBusy(db, () => {
    db.prepare('DELETE FROM tasks WHERE ends<=?').run(now - keepMs)
    db.prepare(`INSERT INTO tasks (${Object.keys(row)}) VALUES (${Object.keys(row).map(field => ':' + field)})`).run(row)
  })
  return { resultType: 'task', ...view(row) }
}

// Holds the question open until the task ends, so that the client hears of it at once.
async function follow(session, id, owner, options) {
  const until = performance.now() + holdMs
  let input
  for (;;) {
    options.signal.throwIfAborted()
    const { provider } = session
    const news = provider.engine?.failure ? undefined : provider.engine?.nextChange()
    const row = find(provider.db, id, owner)
    if (row.state !== 'working') return row
    const { later, ...tool } = tools.find(item => item.name === row.tool)
    const seen = later.look(prepare(provider, tool, options), input ?? JSON.parse(row.input), Date.now() >= row.ends)
    if (seen.result) {
      await change(provider.db, id, { state: 'completed', note: null, changed: Date.now(), result: JSON.stringify(tidy(provider, seen.result)) })
      continue
    }
    input = seen.input
    const left = until - performance.now()
    if (left <= 0) {
      if (JSON.stringify(input) !== row.input) await change(provider.db, id, { input: JSON.stringify(input) })
      return row
    }
    await changeOrTimeout(news, Math.max(0, Math.min(left, row.ends - Date.now(), later.every ?? (news ? 5000 : 1000))), options.signal)
  }
}

export function serveTasks(server, session, { owner, guard, shown, ...options }) {
  server.use('tools/call', async (request, context, next) => {
    const tool = tools.find(({ name, later }) => later && name === request.params?.name)
    const input = request.params?.arguments ?? {}
    if (!tool) return next(request, context)
    if (!takesTasks(context)) {
      // Claude Code can list the tools as a client that takes tasks and then make calls that cannot become one.
      const shorter = shown.tasks && tool.later.shorten?.(input)
      return next(shorter ? { ...request, params: { ...request.params, arguments: shorter } } : request, context)
    }
    try {
      guard()
      return await start(prepare(session.current(), tool, options), tool, parseInput(tool, input, options.local, true), owner)
    } catch (error) {
      return answer({ error: failure(error) })
    }
  })
  const serve = (method, reply) => server.setRequestHandler(method, byId, async ({ taskId }, context) => {
    if (!takesTasks(context)) throw new ProtocolError(-32021, 'Missing required client capability', { requiredCapabilities: tasksCapability })
    try {
      guard()
      const result = await reply(taskId, context.mcpReq)
      guard()
      return result
    } catch (error) {
      throw error instanceof Problem ? new ProtocolError(-32603, error.message) : error
    }
  })
  serve('tasks/get', async (id, { signal }) => view(await follow(session, id, owner, { ...options, signal })))
  serve('tasks/update', id => {
    find(session.provider.db, id, owner)
    return {}
  })
  serve('tasks/cancel', async id => {
    const { db } = session.provider
    find(db, id, owner)
    await change(db, id, { state: 'cancelled', note: 'You stopped waiting. Nothing else changed.', changed: Date.now() })
    return {}
  })
}

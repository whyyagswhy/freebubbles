import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { z } from 'zod'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { append, openDatabase } from '../src/data.js'
import { OpenBubbles, Simulator } from '../src/provider.js'
import { invoke, tools } from '../src/tools.js'
import { cli, isolate, liveFixture, service } from './support.js'

const friend = 'mailto:friend@example.invalid'
const other = 'tel:+15550100001'
const extension = 'io.modelcontextprotocol/tasks'
const modern = { pin: '2026-07-28' }
const anything = z.looseObject({})

function owner(command, value, answer) {
  const child = spawnSync('python3', ['test/terminal.py', command, value, answer, '--mode', 'live'], { encoding: 'utf8', timeout: 10000 })
  assert.equal(child.status, 0, child.stdout + child.stderr)
}

const frame = (id, sender = friend) => ({ event: 'message', id, sender, members: [sender], service: 'imessage',
  parts: [{ type: 'text', idx: 0, text: id }], time: new Date().toISOString() })

function box(t) {
  process.env.FAKE_REQUESTS = join(liveFixture(t), 'requests.ndjson')
  assert.equal(cli('setup', '--no-contacts', '--no-history').connected, true)
}

async function receiver(t) {
  const live = new OpenBubbles()
  t.after(() => { live.engine.close(); live.db.close() })
  await live.connect()
  await live.engine.share(live.handles)
  return { live, receive: (...args) => live.engine.child.stdio[3].push(Buffer.from(JSON.stringify(frame(...args)) + '\n')) }
}

const pushes = () => readFileSync(process.env.FAKE_REQUESTS, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.method === 'push')
const stdio = () => new StdioClientTransport({ command: 'bin/freebubbles', args: ['mcp'], env: { ...process.env }, stderr: 'inherit' })

async function agent(t, { transport = stdio(), mode = modern, tasks = true } = {}) {
  const client = new Client({ name: 'agent', version: '1' }, { versionNegotiation: { mode }, capabilities: tasks ? { extensions: { [extension]: {} } } : {} })
  if (tasks) client.acceptResultType('tools/call', 'task')
  t.after(() => client.close())
  await client.connect(transport)
  const ask = (method, params) => client.request({ method, params }, anything)
  const call = async (name, args = {}) => {
    const reply = await ask('tools/call', { name, arguments: args })
    return reply.resultType === 'task' ? reply : JSON.parse(reply.content[0].text)
  }
  const get = taskId => ask('tasks/get', { taskId })
  const finish = async taskId => {
    for (;;) {
      const task = await get(taskId)
      if (task.status !== 'working') return { ...task, answer: task.result && JSON.parse(task.result.content[0].text) }
    }
  }
  return { client, transport, ask, call, get, finish }
}

const ids = ({ answer }) => answer.messages.map(message => message.id)

test('a client without tasks sees what it saw before', { timeout: 30000 }, async t => {
  box(t)
  const old = await agent(t, { mode: 'legacy', tasks: false })
  const plain = await agent(t, { tasks: false })
  const able = await agent(t)
  assert.equal(old.client.getServerCapabilities().extensions, undefined)
  assert.deepEqual(able.client.getServerCapabilities().extensions, { [extension]: {} })
  const offered = async ({ client }) => (await client.listTools()).tools
  assert.deepEqual(await offered(plain), await offered(old))
  const longest = tools => tools.find(tool => tool.name === 'wait_for_messages').inputSchema.properties.timeout.maximum
  const extended = await offered(able)
  assert.ok(Buffer.byteLength(JSON.stringify({ tools: extended })) < 12000)
  assert.deepEqual([longest(await offered(old)), longest(extended)], [45, 86400])
  for (const { call } of [old, plain]) assert.deepEqual((await call('wait_for_messages', { timeout: 1 })).messages, [])
  assert.equal((await old.call('wait_for_messages', { timeout: 46 })).error.code, 'invalid_input')
  assert.equal((await plain.call('wait_for_messages', { timeout: 86401 })).error.code, 'invalid_input')
  const { taskId } = await able.call('wait_for_messages')
  await assert.rejects(plain.get(taskId), { code: -32021 })
  await assert.rejects(old.client.request({ method: 'tasks/get', params: { taskId } }, anything))
})

test('HTTP keeps the old limits without tasks and separates local tokens', async t => {
  const home = isolate(t)
  const { resource } = await service(t)
  let resultType
  const open = async (access, options) => {
    const token = await readFile(join(home, 'demo', `${access}.token`), 'utf8')
    const transport = new StreamableHTTPClientTransport(new URL(resource), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
      fetch: async (url, init) => {
        const response = await fetch(url, init)
        if (init.body && JSON.parse(init.body).method === 'tasks/get') resultType = (await response.clone().json()).result?.resultType
        return response
      }
    })
    return agent(t, { transport, ...options })
  }
  const old = await open('read', { tasks: false, mode: 'legacy' })
  const plain = await open('read', { tasks: false })
  assert.deepEqual((await old.client.listTools()).tools, (await plain.client.listTools()).tools)
  for (const { call } of [old, plain]) assert.deepEqual((await call('wait_for_messages', { timeout: 0 })).messages, [])
  assert.equal((await old.call('wait_for_messages', { timeout: 46 })).error.code, 'invalid_input')
  assert.equal((await plain.call('wait_for_messages', { timeout: 86401 })).error.code, 'invalid_input')
  const writer = await open('write')
  const reader = await open('read')
  const { taskId } = await writer.call('wait_for_messages')
  await assert.rejects(reader.get(taskId), { code: -32602 })
  await assert.rejects(reader.ask('tasks/cancel', { taskId }), { code: -32602 })
  await writer.ask('tasks/cancel', { taskId })
  assert.equal((await writer.get(taskId)).status, 'cancelled')
  assert.equal(resultType, 'complete')
})

for (const via of ['stdio', 'HTTP']) {
  test(`each ${via} call uses its own capabilities and the same default`, { timeout: 30000 }, async t => {
    const home = isolate(t)
    let transport
    if (via === 'stdio') {
      transport = new StdioClientTransport({ command: process.execPath, args: ['bin/freebubbles', '--mode', 'demo', 'mcp'], env: { ...process.env } })
    } else {
      const { resource } = await service(t)
      const token = await readFile(join(home, 'demo', 'read.token'), 'utf8')
      transport = new StreamableHTTPClientTransport(new URL(resource), { requestInit: { headers: { Authorization: `Bearer ${token}` } } })
    }
    const { ask } = await agent(t, { transport })
    const request = (capable, method, params = {}) => ask(method, {
      ...params, _meta: { 'io.modelcontextprotocol/clientCapabilities': capable ? { extensions: { [extension]: {} } } : {} }
    })
    const list = async capable => (await request(capable, 'tools/list')).tools
      .find(t => t.name === 'wait_for_messages').inputSchema.properties.timeout
    const wait = (capable, args = {}) => request(capable, 'tools/call', { name: 'wait_for_messages', arguments: args })
    const without = await list(false)
    const defaulted = await wait(true)
    assert.deepEqual([without.default, without.maximum, defaulted.resultType, defaulted.ttlMs], [30, 45, 'task', 86430000])
    await request(true, 'tasks/cancel', { taskId: defaulted.taskId })
    const withTasks = await list(true)
    assert.deepEqual([withTasks.default, withTasks.maximum], [30, 86400])
    const long = await wait(true, { timeout: 86400 })
    assert.deepEqual([long.resultType, long.ttlMs], ['task', 172800000])
    await request(true, 'tasks/cancel', { taskId: long.taskId })
    const reply = await wait(false, { timeout: 86400, after: 0 })
    assert.equal(reply.resultType, undefined)
    assert.deepEqual(JSON.parse(reply.content[0].text).messages.map(m => m.id), ['m1', 'm2'])
    for (const timeout of [86401, 46.5, '46']) {
      assert.equal(JSON.parse((await wait(false, { timeout })).content[0].text).error.code, 'invalid_input')
    }
  })
}

function demoMessage(db, id) {
  assert.equal(append(db, { chats: [], messages: [{ chat: 'picnic', id, sender: 'jo',
    time: new Date().toISOString(), text: id, content: {} }] }).inserted, 1)
}

test('a capped modern wait gives exact retry arguments without dropping the next arrival', async t => {
  isolate(t)
  const demo = new Simulator()
  t.after(() => demo.db.close())
  const wait = args => invoke(demo, tools.find(t => t.name === 'wait_for_messages'), args, { modern: true, maxWait: 1 })
  const empty = await wait({ chat: 'picnic', timeout: 86400 })
  assert.deepEqual([empty.messages, empty.remaining_seconds, empty.retry], [[], 86399, { chat: 'picnic', after: 2, timeout: 1 }])
  demoMessage(demo.db, 'arrived between calls')
  const next = await wait(empty.retry)
  assert.deepEqual(next.messages.map(m => m.id), ['arrived between calls'])
  assert.equal(next.retry, undefined)
  assert.deepEqual((await wait({ after: next.cursor, timeout: 0 })).messages, [])
})

test('a poll after the deadline preserves late arrivals without authorizing an action', { timeout: 20000 }, async t => {
  const home = isolate(t)
  const demo = new Simulator()
  t.after(() => demo.db.close())
  const { resource } = await service(t, { shared: demo })
  const token = await readFile(join(home, 'demo', 'read.token'), 'utf8')
  const { call, get } = await agent(t, { transport: new StreamableHTTPClientTransport(new URL(resource),
    { requestInit: { headers: { Authorization: `Bearer ${token}` } } }) })
  const task = await call('wait_for_messages', { chat: 'picnic', timeout: 1 })
  demo.db.prepare('UPDATE tasks SET ends=? WHERE id=?').run(Date.now() - 1, task.taskId)
  demoMessage(demo.db, 'late catch-up')
  const complete = await get(task.taskId)
  const answer = JSON.parse(complete.result.content[0].text)
  assert.deepEqual([answer.deadline_passed, ids({ answer })], [true, ['late catch-up']])
  assert.match(answer.next, /not permission/)
  assert.deepEqual((await get(task.taskId)).result, complete.result)
  assert.deepEqual((await call('wait_for_messages', { after: answer.cursor, timeout: 0 })).messages, [])
  assert.equal(demo.db.prepare('SELECT count(*) AS n FROM proposals').get().n, 0)
})

test('a wait becomes a task that ends once, as soon as the message arrives', { timeout: 30000 }, async t => {
  box(t)
  const { receive } = await receiver(t)
  const { call, ask, get, finish } = await agent(t)
  assert.equal((await call('get_status')).connected, true)
  const started = performance.now()
  const task = await call('wait_for_messages', { chat: friend })
  assert.ok(performance.now() - started < 2000)
  assert.deepEqual([task.status, task.pollIntervalMs], ['working', 1000])
  assert.match(task.taskId, /^[0-9a-f-]{36}$/)
  const done = finish(task.taskId)
  receive('elsewhere', other)
  await new Promise(resolve => setTimeout(resolve, 300))
  const arrived = performance.now()
  receive('answer')
  const first = await done
  assert.ok(performance.now() - arrived < 900, 'told by the change, not by the next look')
  assert.deepEqual([first.status, ids(first)], ['completed', ['answer']])
  receive('later')
  await call('read_chat', { chat: friend })
  assert.deepEqual((await get(task.taskId)).result, first.result, 'an ended task never changes')
  await ask('tasks/cancel', { taskId: task.taskId })
  assert.equal((await get(task.taskId)).status, 'completed')
  const next = await call('wait_for_messages', { chat: friend, after: first.answer.cursor })
  assert.deepEqual(next.messages.map(message => message.id), ['later'], 'a message that is there needs no task')
})

test('a wait outlives the client, the server and the engine, and loses and repeats nothing', { timeout: 60000 }, async t => {
  box(t)
  const { live, receive } = await receiver(t)
  const first = await agent(t)
  const { taskId } = await first.call('wait_for_messages')
  const open = first.get(taskId).catch(() => {})
  process.kill(first.transport.pid, 'SIGKILL')
  await open
  receive('while nobody looks')
  await live.engine.call('status')
  live.engine.close()
  const again = await receiver(t)
  const second = await agent(t)
  const done = await second.finish(taskId)
  assert.deepEqual(ids(done), ['while nobody looks'])
  const next = await second.call('wait_for_messages', { after: done.answer.cursor })
  const waiting = second.finish(next.taskId)
  again.live.engine.close()
  const last = await receiver(t)
  last.receive('after a new engine')
  assert.deepEqual(ids(await waiting), ['after a new engine'])
})

test('a wait that ran out, was stopped or is too old says so', { timeout: 30000 }, async t => {
  box(t)
  const { live, receive } = await receiver(t)
  const { ask, call, get, finish } = await agent(t)
  const short = await call('wait_for_messages', { timeout: 1 })
  const { answer } = await finish(short.taskId)
  assert.deepEqual(answer, { messages: [], cursor: 1 })
  const stopped = await call('wait_for_messages')
  await ask('tasks/cancel', { taskId: stopped.taskId })
  assert.equal((await get(stopped.taskId)).status, 'cancelled')
  const lost = await call('wait_for_messages', { after: answer.cursor })
  receive('while away')
  await live.engine.call('status')
  live.db.prepare('UPDATE tasks SET ends=? WHERE id=?').run(Date.now() - 86400001, lost.taskId)
  await assert.rejects(get(lost.taskId), { code: -32602 })
  const recovered = await call('wait_for_messages', { after: answer.cursor, timeout: 0 })
  assert.deepEqual(recovered.messages.map(message => message.id), ['while away'])
  assert.deepEqual((await call('wait_for_messages', { after: recovered.cursor, timeout: 0 })).messages, [])
  await assert.rejects(get('made-up'), { code: -32602 })
})

test('waiting for the owner is a task that only his own answer ends', { timeout: 40000 }, async t => {
  box(t)
  const { ask, call, get, finish } = await agent(t)
  const send = async text => {
    const { state, request_id } = await call('send_message', { to: friend, text })
    assert.equal(state, 'needs_approval')
    return { request_id, ...await call('get_request', { request_id }) }
  }
  const yes = await send('May I?')
  assert.match(yes.statusMessage, /freebubbles approve/)
  await ask('tasks/update', { taskId: yes.taskId, inputResponses: { approve: { action: 'accept', content: { approve: true } } } })
  assert.equal(pushes().length, 0)
  const sent = finish(yes.taskId)
  owner('approve', yes.request_id, 'y')
  assert.deepEqual([(await sent).answer.state, pushes().length], ['sent', 1])
  assert.equal((await get(yes.taskId)).status, 'completed')
  assert.equal(pushes().length, 1)

  const no = await send('And this?')
  owner('approve', no.request_id, 'n')
  assert.equal((await finish(no.taskId)).answer.state, 'denied')

  const late = await send('Too late?')
  const db = openDatabase('openbubbles')
  t.after(() => db.close())
  db.prepare('UPDATE proposals SET expires=0 WHERE id=?').run(late.request_id)
  assert.equal((await finish(late.taskId)).answer.state, 'expired')
  assert.equal(pushes().length, 1)

  const left = await send('Still there?')
  await ask('tasks/cancel', { taskId: left.taskId })
  owner('approve', left.request_id, 'y')
  assert.equal((await call('get_request', { request_id: left.request_id })).state, 'sent', 'stopping the wait does not stop the send')
  assert.equal(pushes().length, 2)
})

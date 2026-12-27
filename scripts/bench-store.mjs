#!/usr/bin/env node
// Synthetic full-size store and read benchmark. No real data, account or engine.
//   node scripts/bench-store.mjs generate DIR [--messages 320000]
//   node scripts/bench-store.mjs bench DIR [--runs 7] [--cold]     --cold needs passwordless sudo on Linux
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const { values, positionals: [command, dir] } = parseArgs({
  allowPositionals: true,
  options: { messages: { type: 'string', default: '320000' }, runs: { type: 'string', default: '7' }, cold: { type: 'boolean' } }
})
if (!['generate', 'bench'].includes(command) || !dir) {
  console.error('Usage: bench-store.mjs generate|bench DIR [--messages N] [--runs N] [--cold]')
  process.exit(2)
}
const home = resolve(dir)
process.umask(0o077)
process.env.HOME = home
process.env.FREEBUBBLES_HOME = home
const store = join(home, 'openbubbles/store.sqlite')
const cli = fileURLToPath(new URL('../bin/freebubbles', import.meta.url))
const { openDatabase } = await import('../src/data.js')
const { openProvider } = await import('../src/provider.js')

function random(seed) {
  return () => {
    seed = seed + 0x6D2B79F5 | 0
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed)
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
    return ((t ^ t >>> 14) >>> 0) / 4294967296
  }
}

function generate(total) {
  if (existsSync(store)) throw Error('Choose a directory without a store.')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const next = random(42)
  const int = n => Math.floor(next() * n)
  const zipf = (n, s) => {
    const sums = []
    let sum = 0
    for (let i = 1; i <= n; i++) sums.push(sum += 1 / i ** s)
    return () => {
      const x = next() * sum
      let low = 0
      let high = n - 1
      while (low < high) {
        const middle = low + high >> 1
        if (sums[middle] < x) low = middle + 1
        else high = middle
      }
      return low
    }
  }
  const syllables = 'ba be bi bo da de di do fa fi ga go ha he hi ka ki ko la le li lo ma me mi mo na ne ni no pa pe pi po ra re ri ro sa se si so ta te ti to va vi wa we ya yo za zu'.split(' ')
  const word = i => {
    let value = ''
    for (let n = i + 1; n; n = Math.floor(n / syllables.length)) value += syllables[n % syllables.length]
    return value
  }
  const common = 'the and you to a I it is on in ok for that be at we me so what just this not with are have can do up see got'.split(' ')
  const vocabulary = [...common, ...Array.from({ length: 24000 }, (_, i) => word(i + 60)), 'café', 'naïve', '你好', '世界', '🍐', '👍🏽']
  const pick = zipf(vocabulary.length, 1.05)
  const sentence = () => {
    const words = Array.from({ length: 1 + Math.floor(-Math.log(1 - next()) * 9) }, () => vocabulary[pick()])
    if (next() < 0.01) words.push(vocabulary[vocabulary.length - 1 - int(6)])
    const text = words.join(' ')
    return next() < 0.5 ? text[0].toUpperCase() + text.slice(1) : text
  }
  const uuid = () => [8, 4, 4, 4, 12].map(n => Array.from({ length: n }, () => '0123456789ABCDEF'[int(16)]).join('')).join('-')
  const people = Array.from({ length: 3300 }, (_, i) => i % 6 ? `tel:+1555${String(1000000 + i)}` : `mailto:person${i}@example.invalid`)
  const chats = Array.from({ length: 3400 }, (_, i) => {
    if (i % 9) return { id: people[i % 3300], members: [people[i % 3300]], title: people[i % 3300] }
    const members = [...new Set(Array.from({ length: 2 + int(9) }, () => people[int(3300)]))].sort()
    return { id: `group:${uuid().toLowerCase()}`, members, title: next() < 0.5 ? `Group ${word(i + 60)}` : members.join(', ') }
  })
  const db = openDatabase('openbubbles')
  db.exec('PRAGMA synchronous=OFF; BEGIN')
  const putChat = db.prepare('INSERT OR IGNORE INTO chats VALUES (?,?,?)')
  for (const chat of chats) putChat.run(chat.id, chat.title, JSON.stringify(chat.members))
  const putContact = db.prepare('INSERT INTO contacts VALUES (?,?)')
  people.forEach((handle, i) => putContact.run(handle, i % 4 ? `${word(i + 60)} ${word(i * 7 + 80)}`.replace(/\b./g, c => c.toUpperCase()) : handle))
  const order = zipf(chats.length, 1.1)
  const put = db.prepare(`INSERT INTO messages (id,chat,sender,time,text,reply_to,files,reaction,service,content,read)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
  const putFile = db.prepare('INSERT INTO attachments (message,part,name,mime,uti,size,source) VALUES (?,?,?,?,?,?,?)')
  const recent = new Map()
  const start = Date.parse('2016-01-01T00:00:00Z')
  const span = Date.parse('2026-12-01T00:00:00Z') - start
  const live = Math.min(2000, Math.floor(total / 10))
  for (let i = 0; i < total; i++) {
    const received = i >= total - live || i < 40
    const chat = chats[order()]
    const id = uuid()
    const sender = next() < 0.4 ? 'me' : chat.members[int(chat.members.length)]
    const at = i < 40 ? start + span - 86400000 + i * 60000 : start + Math.floor(span * Math.sqrt(i / total))
    const time = new Date(at).toISOString()
    const target = recent.get(chat.id)
    const reaction = target && next() < 0.08 ? 'like' : null
    const attached = !reaction && next() < 0.09
    const text = reaction || (attached && next() < 0.6) ? null : sentence()
    const files = attached ? [{ name: `IMG_${i}.HEIC`, mime: 'image/heic', size: 1000 + int(4000000), part: 0 }] : []
    const content = reaction ? { part: 0 } : received ? { parts: [{ type: 'text', idx: 0, text: text ?? '' }] } : null
    put.run(id, chat.id, sender, time, text, reaction || next() < 0.02 ? target ?? null : null, JSON.stringify(files), reaction,
      next() < 0.8 ? 'imessage' : 'sms', content && JSON.stringify(content), received && sender !== 'me' && next() < 0.5 ? time : null)
    if (attached) putFile.run(id, 0, files[0].name, files[0].mime, 'public.heic', files[0].size, JSON.stringify({ cloud: uuid(), guid: uuid() }))
    if (!reaction) recent.set(chat.id, id)
  }
  db.exec('COMMIT; PRAGMA wal_checkpoint(TRUNCATE)')
  db.close()
  writeFileSync(join(home, 'openbubbles/session.json'), JSON.stringify({ state: join(home, 'state') }), { mode: 0o600 })
  console.log(JSON.stringify({ store, messages: total, megabytes: Math.round(statSync(store).size / 1e6) }))
}

const round = value => Math.round(value * 10) / 10
const summary = times => {
  const sorted = times.toSorted((a, b) => a - b)
  return { median: round(sorted[sorted.length >> 1]), min: round(sorted[0]), max: round(sorted.at(-1)) }
}
const dropCaches = () => {
  const result = spawnSync('sudo', ['-n', 'sh', '-c', 'sync; echo 3 > /proc/sys/vm/drop_caches'])
  if (result.status !== 0) throw Error('--cold needs passwordless sudo.')
}

function runCli(args) {
  const start = performance.now()
  const child = spawnSync('sh', ['-c', '"$@"; code=$?; cat /proc/$$/io >&2 2>/dev/null; exit $code', 'sh', process.execPath, cli, '--json', ...args],
    { encoding: 'utf8', maxBuffer: 1 << 28 })
  const ms = performance.now() - start
  if (child.status !== 0) throw Error(`${args[0]} failed: ${child.stdout}`)
  return { ms, readMB: Number(child.stderr.match(/^read_bytes: (\d+)/m)?.[1] ?? 0) / 1e6, bytes: child.stdout.length }
}

async function bench(runs) {
  const provider = openProvider('live')
  const busiest = provider.db.prepare('SELECT chat FROM messages GROUP BY chat ORDER BY count(*) DESC LIMIT 1').get().chat
  const queries = { common: 'the', word: 'Zuba', rare: 'zuzu wewe', none: 'qqxxqq', short: 'zu', cjk: '你好', emoji: '🍐', accent: 'CAFÉ', one: 'q' }
  const cases = {
    'chats': () => provider.listChats({ limit: 20, offset: 0 }).chats,
    'chats page 100': () => provider.listChats({ limit: 20, offset: 2000 }).chats,
    'chats unread': () => provider.listChats({ limit: 20, offset: 0, unread: true }).chats,
    'chats query': () => provider.listChats({ limit: 20, offset: 0, query: 'Zuba' }).chats,
    'read': () => provider.messages({ chat: busiest, limit: 20 }).messages,
    ...Object.fromEntries(Object.entries(queries).map(([name, query]) =>
      [`search ${name}`, () => provider.messages({ query, limit: 20 }).messages])),
    'search in chat': () => provider.messages({ query: 'zuzu wewe', chat: busiest, limit: 20 }).messages,
    'search from me since 2025': () => provider.messages({ query: 'Zuba', from: ['me'], since: '2025-01-01T00:00:00Z', limit: 20 }).messages,
    'search file name': () => provider.messages({ query: 'IMG_3199', limit: 20 }).messages,
    'photos in chat': () => provider.messages({ has: 'photo', chat: busiest, limit: 20 }).messages,
    'files, none': () => provider.messages({ has: 'file', limit: 20 }).messages,
    'status': () => [provider.status.call({ __proto__: provider, engine: {} })]
  }
  const inProcess = {}
  for (const [name, call] of Object.entries(cases)) {
    let rows = call().length
    const times = []
    for (let i = 0; i < runs; i++) {
      const start = performance.now()
      rows = call().length
      times.push(performance.now() - start)
    }
    inProcess[name] = { ...summary(times), rows }
  }
  provider.db.close()
  const commands = {
    '--version': ['--version'], 'chats': ['chats'], 'search word': ['search', 'Zuba'], 'search none': ['search', 'qqxxqq'],
    'read': ['read', busiest]
  }
  const once = args => {
    const { ms, readMB } = runCli(args)
    return { ms, readMB }
  }
  const fromCli = {}
  for (const [name, args] of Object.entries(commands)) {
    const cold = []
    if (values.cold) for (let i = 0; i < Math.min(runs, 5); i++) { dropCaches(); cold.push(once(args)) }
    once(args)
    const warm = Array.from({ length: runs }, () => once(args).ms)
    fromCli[name] = { warm: summary(warm), ...(cold.length && { cold: summary(cold.map(c => c.ms)), coldReadMB: round(cold[0].readMB) }) }
  }
  console.log(JSON.stringify({ node: process.version, storeMB: Math.round(statSync(store).size / 1e6), runs, inProcessMs: inProcess, cliMs: fromCli }, null, 2))
}

if (command === 'generate') generate(Number(values.messages))
else await bench(Number(values.runs))

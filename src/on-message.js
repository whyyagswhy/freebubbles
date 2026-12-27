import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { check, retryBusy, transaction } from './data.js'
import { changeOrTimeout } from './provider.js'
import { self } from './setup.js'
import { bounded, fill } from './tools.js'

const attempts = 3
const runLimit = 60 * 60 * 1000
const missedPage = 20
const missedSize = 24000 // Shells cut the middle out of longer output, and --done would clear messages that nobody saw.
// A message has a row here from the start of its first run until a run succeeds. Once the cursor has passed it, no run will come.
const missed = 'FROM on_message_tries JOIN messages USING (seq) WHERE seq<=coalesce((SELECT cursor FROM on_message),seq)'
const giveUp = `UPDATE on_message SET cursor=max(cursor, coalesce((SELECT max(seq) FROM on_message_tries WHERE tries>=${attempts}),0))`

const stored = db => db.prepare('SELECT * FROM on_message').get()

function executable(name) {
  const candidates = name.includes('/') ? [resolve(name)] : process.env.PATH.split(delimiter).map(dir => resolve(dir, name))
  const found = candidates.find(path => {
    try {
      accessSync(path, constants.X_OK)
      return statSync(path).isFile()
    } catch {
      return false
    }
  })
  check(found, 'unknown_command', 'No executable file with that name. Check the path and its execute permission.')
  return found
}

export function countMissed(db) {
  const { count } = db.prepare(`SELECT count(*) count ${missed}`).get()
  return count ? { missed: count, missed_next: `The on-message command did not finish for these messages. Read them with ${self()} on-message --missed.` } : {}
}

export function showOnMessage(db) {
  const hook = stored(db)
  if (!hook) return { command: null, next: 'Set one with freebubbles on-message -- COMMAND ARGS.', ...countMissed(db) }
  return { command: JSON.parse(hook.command), cwd: hook.cwd, last_run: hook.last_run, last_error: hook.last_error, ...countMissed(db) }
}

export function showMissed(provider, view) {
  const rows = provider.db.prepare(`SELECT seq, tries, error ${missed} ORDER BY seq LIMIT ${missedPage}`).all()
  if (!rows.length) return { messages: [], next: 'No message was missed.' }
  const { found } = fill(provider.numbered(rows.map(row => row.seq)), message => {
    const { tries, error } = rows.find(row => row.seq === message.seq)
    return bounded({ ...view([message])[0], tries, error })
  }, { room: missedSize })
  const cursor = found.at(-1).seq
  const left = countMissed(provider.db).missed - found.length
  return { messages: found.map(item => item.view), cursor, ...(left && { left }),
    next: `A command that failed may have answered already, so read each chat before you act. Then run ${self()} on-message --done ${cursor}${left ? ` and ${self()} on-message --missed for the rest` : ''}.` }
}

export function forgetMissed(db, cursor) {
  check(Number.isSafeInteger(cursor) && cursor >= 0, 'usage', 'Use --done with the cursor from freebubbles on-message --missed.')
  db.prepare(`DELETE FROM on_message_tries WHERE seq IN (SELECT seq ${missed}) AND seq<=?`).run(cursor)
  return showOnMessage(db)
}

function keepWaiting(db, hook, waiting) {
  if (!hook) return
  const keep = db.prepare("INSERT OR IGNORE INTO on_message_tries VALUES (?,0,'not_started',?)")
  for (const { seq } of waiting(hook.cursor)) keep.run(seq, new Date().toISOString())
}

export function setOnMessage(db, [name, ...args], waiting = () => []) {
  const command = JSON.stringify([executable(name), ...args])
  const cwd = process.cwd()
  const path = process.env.PATH
  transaction(db, () => {
    const hook = stored(db)
    if (hook?.command === command && hook.cwd === cwd && hook.path === path) return
    keepWaiting(db, hook, waiting)
    db.prepare(`INSERT OR REPLACE INTO on_message (id, command, cwd, path, cursor)
      SELECT 1, ?, ?, ?, coalesce(max(seq),0) FROM messages`).run(command, cwd, path)
  })
  return showOnMessage(db)
}

export function clearOnMessage(db, waiting = () => []) {
  transaction(db, () => {
    keepWaiting(db, stored(db), waiting)
    db.exec('DELETE FROM on_message')
  })
  return showOnMessage(db)
}

async function run({ command, cwd, path }, input, stop) {
  const [file, ...args] = JSON.parse(command)
  let child
  let limit
  const release = () => {
    child.unref()
    child.stdin?.destroy()
  }
  try {
    child = spawn(file, args, {
      cwd: existsSync(cwd) ? cwd : homedir(), env: { ...process.env, PATH: path }, stdio: ['pipe', 'ignore', 'ignore']
    })
    const finished = once(child, 'close')
    limit = setTimeout(() => child.kill(), runLimit).unref()
    stop.addEventListener('abort', release)
    child.stdin?.on('error', () => {}).end(JSON.stringify(input) + '\n')
    const [code, signal] = await finished
    return code === 0 ? null : signal ?? `exit ${code}`
  } catch (error) {
    return error.code ?? 'failed'
  } finally {
    clearTimeout(limit)
    stop.removeEventListener('abort', release)
  }
}

function closing({ closed }) {
  const stop = new AbortController()
  closed.promise.then(() => stop.abort())
  return stop.signal
}

export async function runOnMessage(provider, { retryDelay = 5000, view = messages => messages, stop = closing(provider.engine) } = {}) {
  const { db } = provider
  const pause = () => sleep(retryDelay, undefined, { signal: stop })

  async function save(change) {
    for (;;) {
      try {
        return await retryBusy(db, () => transaction(db, change))
      } catch {
        await pause()
      }
    }
  }

  function update(hook, changes) {
    const fields = Object.keys(changes).map(name => `${name}=?`).join(', ')
    db.prepare(`UPDATE on_message SET ${fields} WHERE command=? AND cursor=?`).run(...Object.values(changes), hook.command, hook.cursor)
  }

  function begin(hook, seqs) {
    const current = stored(db)
    if (current?.command !== hook.command || current.cursor !== hook.cursor) return false
    const add = db.prepare(`INSERT INTO on_message_tries VALUES (?,1,'unfinished',?)
      ON CONFLICT(seq) DO UPDATE SET tries=tries+1, error=excluded.error, time=excluded.time`)
    for (const seq of seqs) add.run(seq, new Date().toISOString())
    return true
  }

  // True if some of these messages get another try.
  function end(hook, seqs, cursor, last_error) {
    const change = db.prepare(last_error ? 'UPDATE on_message_tries SET error=? WHERE seq=?' : 'DELETE FROM on_message_tries WHERE seq=?')
    for (const seq of seqs) change.run(...(last_error ? [last_error] : []), seq)
    update(hook, { last_run: new Date().toISOString(), last_error, ...(!last_error && { cursor }) })
    if (last_error) db.exec(giveUp)
    return stored(db)?.cursor < seqs.at(-1)
  }

  async function next() {
    const change = provider.engine.nextChange()
    const hook = stored(db)
    if (!hook) return changeOrTimeout(change, change ? 2 ** 31 - 1 : 1000, stop)
    const { messages, cursor } = await provider.waitForMessages({ after: hook.cursor, timeout: 60000, signal: stop })
    if (!messages.length) return cursor > hook.cursor && save(() => update(hook, { cursor }))
    const seqs = messages.map(message => message.seq)
    const input = { messages: view(messages), cursor, ...countMissed(db) }
    if (!await save(() => begin(hook, seqs))) return
    const last_error = await run(hook, input, stop)
    if (await save(() => end(hook, seqs, cursor, last_error))) await pause()
  }

  await save(() => db.exec(giveUp))
  while (!stop.aborted) await next().catch(() => pause())
}

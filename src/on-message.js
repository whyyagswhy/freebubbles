import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { check, retryBusy } from './data.js'
import { changeOrTimeout } from './provider.js'

const attempts = 3
const runLimit = 60 * 60 * 1000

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

export function showOnMessage(db) {
  const hook = stored(db)
  if (!hook) return { command: null, next: 'Set one with freebubbles on-message -- COMMAND ARGS.' }
  return { command: JSON.parse(hook.command), cwd: hook.cwd, last_run: hook.last_run, last_error: hook.last_error }
}

export function setOnMessage(db, [name, ...args]) {
  db.prepare(`INSERT OR REPLACE INTO on_message (id, command, cwd, path, cursor)
    SELECT 1, ?, ?, ?, coalesce(max(seq),0) FROM messages`)
    .run(JSON.stringify([executable(name), ...args]), process.cwd(), process.env.PATH)
  return showOnMessage(db)
}

export function clearOnMessage(db) {
  db.exec('DELETE FROM on_message')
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
  let failing
  let failures = 0

  async function save(hook, changes) {
    const fields = Object.keys(changes).map(name => `${name}=?`).join(', ')
    for (;;) {
      try {
        return await retryBusy(db, () => db.prepare(`UPDATE on_message SET ${fields} WHERE command=? AND cursor=?`)
          .run(...Object.values(changes), hook.command, hook.cursor))
      } catch {
        await pause()
      }
    }
  }

  async function next() {
    const change = provider.engine.nextChange()
    const hook = stored(db)
    if (!hook) return changeOrTimeout(change, change ? 2 ** 31 - 1 : 1000, stop)
    const { messages, cursor } = await provider.waitForMessages({ after: hook.cursor, timeout: 60000, signal: stop })
    if (!messages.length) return cursor > hook.cursor && save(hook, { cursor })
    const current = stored(db)
    if (current?.command !== hook.command || current.cursor !== hook.cursor) return
    const last_error = await run(hook, { messages: view(messages), cursor }, stop)
    const batch = `${hook.cursor} ${hook.command}`
    failures = !last_error ? 0 : failing === batch ? failures + 1 : 1
    failing = batch
    const done = !last_error || failures === attempts
    await save(hook, { cursor: done ? cursor : hook.cursor, last_run: new Date().toISOString(), last_error })
    if (!done) await pause()
  }

  while (!stop.aborted) await next().catch(() => pause())
}

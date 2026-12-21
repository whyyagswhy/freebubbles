import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { parseArgs } from 'node:util'

const base = join(homedir(), '.local', 'share', 'freebubbles')
const installed = join(base, 'review.mjs')
const source = fileURLToPath(import.meta.url)
const profile = mode => join(base, `review-${mode}.json`)
const command = mode => mode === 'live' ? 'freebubbles review --mode live --origin "$origin"' :
  `node ~/.local/share/freebubbles/review.mjs --mode ${mode}`
const restart = 'Start a new connection in the client. Use its new review page, not an old link.'

class ReviewError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

function requireState(condition, code, message) {
  if (!condition) throw new ReviewError(code, message)
}

function privatePath(path, directory = false) {
  const info = lstatSync(path)
  requireState((directory ? info.isDirectory() : info.isFile()) &&
    info.uid === process.getuid() && !(info.mode & 0o077), 'unsafe_path',
  'Review files and their data directory must be private to the service account. Ask the owner before changing permissions.')
}

function readProfile(mode, origin) {
  if (mode === 'live') {
    const url = URL.parse(origin ?? '')
    requireState(url?.protocol === 'https:' && url.origin === origin, 'invalid_origin',
      'Use the exact HTTPS --origin from your live server command.')
    const store = resolve(process.env.FREEBUBBLES_HOME || base, 'openbubbles', 'store.sqlite')
    return { mode, origin, store, until: null }
  }
  const path = profile(mode)
  if (!existsSync(path)) return null
  privatePath(base, true)
  privatePath(path)
  const settings = JSON.parse(readFileSync(path, 'utf8'))
  requireState(settings.mode === mode && typeof settings.store === 'string' &&
    typeof settings.origin === 'string' && (settings.until === null || Number.isSafeInteger(settings.until)),
  'invalid_setup', 'The saved review settings are invalid. Check the service account and run setup again.')
  return settings
}

function setup(mode, origin, until) {
  const url = URL.parse(origin ?? '')
  requireState(url && url.origin === origin && (url.protocol === 'https:' ||
    (url.hostname === '127.0.0.1' && url.protocol === 'http:')), 'invalid_origin',
    'Use setup --origin with the exact service HTTPS origin, without /mcp or a trailing slash.')
  const end = until === undefined ? null : Date.parse(until)
  requireState(end === null || (/(Z|[+-]\d\d:\d\d)$/.test(until) && end > Date.now()),
    'invalid_deadline', 'Use a future --until timestamp including a time zone. Never extend an expired test.')
  const store = resolve(process.env.FREEBUBBLES_HOME || base, mode, 'store.sqlite')
  const settings = { mode, origin, store, until: end }
  mkdirSync(base, { recursive: true, mode: 0o700 })
  privatePath(base, true)
  const current = readProfile(mode)
  const same = JSON.stringify(current) === JSON.stringify(settings)
  requireState(!current || same || (current.until !== null && current.until <= Date.now()),
    'setup_conflict', 'A different review setup is still active for this mode. Check the origin, storage and deadline. Do not replace an active setup.')
  const module = readFileSync(source)
  if (existsSync(installed)) {
    privatePath(installed)
    requireState(readFileSync(installed).equals(module), 'review_conflict',
      'A different reviewer is installed. Check its version and owner before replacing it.')
  } else {
    writeFileSync(installed, module, { mode: 0o600, flag: 'wx' })
  }
  if (!same) {
    const path = profile(mode)
    const temp = `${path}.${process.pid}`
    writeFileSync(temp, JSON.stringify(settings), { mode: 0o600, flag: 'wx' })
    renameSync(temp, path)
  }
  return { state: 'configured', service: 'freebubbles', resource: `${origin}/mcp`,
    review_until: end === null ? null : new Date(end).toISOString(), owner_command: command(mode),
    next: 'Check review --status. Use the owner command in a private terminal only after the browser requests review.' }
}

function checkWindow(settings) {
  requireState(settings.until === null || Date.now() < settings.until, 'window_closed',
    'This review window has ended. The old command cannot reopen it. Ask the agent for a new approved setup.')
}

function openStore(settings, readOnly) {
  checkWindow(settings)
  const dir = resolve(settings.store, '..')
  requireState(existsSync(settings.store), 'service_absent',
    'The configured store is absent. Check the service host, account and data directory. A removed demo needs a fresh approved window.')
  privatePath(dir, true)
  privatePath(settings.store)
  const db = new DatabaseSync(settings.store, { readOnly, timeout: 3000 })
  db.exec('PRAGMA trusted_schema=OFF')
  return db
}

export function accessSummary(details) {
  const { mode, origin, scopes, callback, client, renewable_days } = details
  const write = scopes.includes('messages:write')
  return {
    service: 'freebubbles', origin, resource: `${origin}/mcp`, client, callback, mode,
    data: mode === 'live' ? 'Live iMessage, including stored history, new messages and imported contacts.' :
      mode === 'demo' ? 'Synthetic demo store only. No live iMessage.' : 'Entire offline archive, including imported personal data. No live iMessage.',
    permissions: (!write ? 'Read all chats, messages and contacts. No writes.' :
      mode === 'live' ? 'Read all chats, messages and contacts. Propose real texts. Each send needs separate terminal approval.' :
        'Read all chats, messages and contacts. Propose simulated changes for separate owner approval.') +
      (mode === 'offline' ? '' : ' Look up request status by ID, not draft contents.'),
    scopes, renewable_days
  }
}

export function reviewPage(details, id, expires) {
  const escape = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const summary = accessSummary(details)
  const fields = Object.entries(summary).map(([key, value]) =>
    `<dt>${key.replaceAll('_', ' ')}</dt><dd>${escape(Array.isArray(value) ? value.join(', ') : value)}</dd>`).join('')
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
    <title>Review freebubbles access</title><main><h1>Review ${details.mode} access</h1>
    <p>Only continue if you started this connection. Check the origin and permissions in your own terminal.</p>
    <dl>${fields}</dl><p>On the service host, as the service owner, run:</p>
    ${details.mode === 'live' ? '<p>Use the same data directory. Set origin to the HTTPS origin you used for serve.</p>' : ''}
    <pre>${command(details.mode)}</pre>
    <p>Type this request ID only in that terminal, never in chat: <strong>${escape(id)}</strong></p>
    <p>Finish before <time>${new Date(expires).toISOString()}</time> or the service cutoff, whichever comes first.
    A temporary demo cannot outlast its service. If it expired, start a new connection in the client.</p>
    <form method="post"><button>Continue after terminal approval</button></form></main></html>`
}

export function registerReview(db, request, id, expires, now = Date.now()) {
  requireState(Number.isFinite(expires) && expires > now, 'expired', restart)
  db.prepare('DELETE FROM consents WHERE expires<=?').run(now - 300000)
  db.prepare('INSERT OR IGNORE INTO consents(id,details,expires) VALUES (?,?,?)')
    .run(id, JSON.stringify(request), Math.min(expires, now + 300000))
  const existing = db.prepare('SELECT details,expires FROM consents WHERE id=?').get(id)
  requireState(existing.details === JSON.stringify(request) && existing.expires > now, 'expired', restart)
  return reviewPage(request, id, existing.expires)
}

function pending(db, settings) {
  const rows = db.prepare('SELECT * FROM consents ORDER BY expires DESC').all()
  if (!rows.length) return { state: 'no_request', next: 'No request is waiting. Open the client connection and leave its review page open. Check the host and mode if it is already open.' }
  const matching = rows.filter(row => {
    const d = JSON.parse(row.details)
    return d.mode === settings.mode && d.origin === settings.origin
  })
  if (!matching.length) return { state: 'wrong_service', next: 'No request matches this mode and origin. Check the browser URL and the agent’s setup.' }
  const active = matching.filter(row => row.expires > Date.now())
  if (!active.length) return { state: 'expired', next: `The request expired. ${restart}` }
  const open = active.filter(row => !row.allowed)
  if (!open.length) return { state: 'approved', next: 'Terminal approval already recorded. Choose Continue in the same browser before expiry.' }
  return { state: 'pending', open, next: 'Review in your own interactive terminal. Never share a request ID in chat.' }
}

async function review(mode, statusOnly, origin) {
  const settings = readProfile(mode, origin)
  if (!settings) {
    const other = mode === 'demo' ? 'offline' : 'demo'
    requireState(!existsSync(profile(other)), 'wrong_mode',
      `No ${mode} setup exists. If the browser says ${other}, use ${command(other)}. Otherwise ask the agent to check setup.`)
    throw new ReviewError('not_configured', 'No review setup here. Use the service host and account, then ask the agent to run setup.')
  }
  const db = openStore(settings, true)
  let result
  try {
    result = pending(db, settings)
  } finally {
    db.close()
  }
  const { open, ...state } = result
  if (statusOnly) return { ...state, origin: settings.origin, pending: open?.length ?? 0 }
  if (!open) {
    if (state.state === 'approved') return state
    throw new ReviewError(state.state, state.next)
  }
  requireState(process.stdin.isTTY && process.stdout.isTTY, 'owner_required', 'Use a private interactive terminal on the service host. With SSH use -t.')
  const hidden = new Writable({ write(chunk, encoding, done) { done() } })
  const rl = createInterface({ input: process.stdin, output: hidden, terminal: true })
  async function ask(prompt) {
    process.stdout.write(prompt)
    const answer = await rl.question('')
    process.stdout.write('\n')
    return answer
  }
  try {
    let row = open[0]
    if (open.length > 1) {
      const selected = await ask('Multiple requests. Enter the hidden ID from your browser to select one, or press Enter to cancel: ')
      row = open.find(item => item.id === selected)
      requireState(row, 'not_matched', `No matching request. Verify the mode and origin. ${restart}`)
    }
    const summary = accessSummary(JSON.parse(row.details))
    const expiry = Math.min(row.expires, settings.until ?? Infinity)
    console.log(JSON.stringify({ ...summary, review_before: new Date(expiry).toISOString() }, null, 2)
      .replace(/[\u007f-\uffff]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`))
    const answer = await ask('If every detail matches, type the browser request ID (input hidden) to approve, or press Enter to cancel: ')
    requireState(answer, 'cancelled', 'Nothing changed.')
    requireState(answer === row.id, 'not_matched', `ID did not match. Check the browser, mode and origin. ${restart}`)
    requireState(JSON.stringify(readProfile(mode, origin)) === JSON.stringify(settings), 'setup_changed', 'Setup changed during review. Restart review.')
    const writer = openStore(settings, false)
    try {
      const updated = writer.prepare(`UPDATE consents SET allowed=1
        WHERE id=? AND details=? AND expires=? AND ? > unixepoch('subsec') * 1000 AND allowed=0`)
        .run(row.id, row.details, row.expires, expiry)
      requireState(updated.changes, 'expired_or_changed', `The request expired, changed or was already reviewed. ${restart}`)
    } finally {
      writer.close()
    }
    return { state: 'approved', next: 'Choose Continue in the same browser before expiry. The client is not connected yet.' }
  } finally {
    rl.close()
  }
}

export async function runReview(action, args) {
  let mode
  let json = args.includes('--json')
  try {
    const { values } = parseArgs({ args, options: {
      mode: { type: 'string' }, json: { type: 'boolean' },
      origin: { type: 'string' },
      ...(action === 'setup' ? { until: { type: 'string' } } : { status: { type: 'boolean' } })
    } })
    mode = values.mode
    requireState(['demo', 'offline'].includes(mode) || (mode === 'live' && action === 'review'),
      'mode_required', 'Set --mode to match the browser. For live access use review --mode live --origin HTTPS_ORIGIN.')
    requireState(action === 'setup' || mode === 'live' || values.origin === undefined,
      'invalid_origin', 'Only live review takes --origin. For demo or offline use the saved setup.')
    const result = action === 'setup' ? setup(mode, values.origin, values.until) : await review(mode, values.status || json, values.origin)
    console.log(JSON.stringify({ mode, ...result }, null, json ? 0 : 2))
  } catch (error) {
    const problem = error instanceof ReviewError ? { code: error.code, message: error.message } :
      { code: 'review_failed', message: 'Check arguments, the private setup folder, service account and database. No access was granted by this command.' }
    console.log(JSON.stringify({ mode, error: problem }, null, json ? 0 : 2))
    process.exitCode = 1
  }
}

if (import.meta.main) await runReview('review', process.argv.slice(2))

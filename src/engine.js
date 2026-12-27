import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate as yieldTurn, setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { check, dataPath, directory, Problem } from './data.js'
import { Link } from './link.js'
import { ConfirmedLog } from './unread.js'

const errors = {
  offline: 'This machine has no connection to Apple, so new messages do not arrive. freebubbles keeps trying and reconnects by itself.',
  signed_out: 'Apple does not accept the saved sign-in. The owner runs freebubbles setup in a private terminal.',
  restore_failed: 'The saved sign-in did not load. freebubbles tries again by itself. If this lasts more than a day, the owner runs freebubbles setup in a private terminal.',
  storage: 'New messages cannot be saved. Check free disk space, then run freebubbles doctor. freebubbles tries again by itself.',
  not_signed_in: 'Run freebubbles setup on Linux to sign in. If you already signed in, check the selected state directory.',
  engine_busy: 'Another process is opening this session. Try again after it finishes.',
  engine_error: 'The messaging engine failed. Check the local installation and session.',
  engine_missing: 'Run freebubbles setup on Linux to install or repair the engine.',
  not_running: 'Nothing receives messages on this machine right now, so new ones do not arrive. Run freebubbles status for the next step.',
  engine_closed: 'The engine disconnected. Check history before retrying any send.',
  history_locked: 'Connected, but iCloud Keychain does not trust this box yet, so it cannot read Messages in iCloud. Run freebubbles history unlock in a private terminal, then freebubbles history import.',
  history_empty: 'Connected, but iCloud reports no Messages storage. Check Messages in iCloud before retrying freebubbles history import.',
  history_failed: 'Connected, but the iCloud history download failed. Run freebubbles history import again to resume.',
  keychain_unavailable: 'This Apple Account has no iCloud Keychain to join. Turn on iCloud Keychain (Passwords) on your iPhone, then run freebubbles history unlock again.',
  no_trusted_devices: 'iCloud lists no trusted device to join with. Set a passcode on an iPhone, iPad or Mac signed in to this Apple Account, then run freebubbles history unlock again.',
  unknown_device: 'Choose a device number from the list.',
  devices_changed: 'The list of trusted devices changed. Run freebubbles history unlock again. Nothing was sent.',
  wrong_passcode: 'That passcode did not unlock the chosen device. Run freebubbles history unlock again. Apple limits wrong attempts, so check the passcode first.',
  keychain_proximity: 'Your trusted device did not approve this box. Run freebubbles history unlock and enter the passcode of one of your devices instead.',
  keychain_token_missing: 'iCloud did not return the token needed to join iCloud Keychain. Check that iCloud Keychain and Messages in iCloud are on, wait a few minutes, then run freebubbles history unlock again.',
  download_failed: 'The attachment could not be downloaded. It may have expired. Try again later. For a history import, run freebubbles history import --attachments again.',
  keychain_failed: 'Joining iCloud Keychain failed. Check your network, then run freebubbles history unlock again.',
  send_failed: 'OpenBubbles reported a failed send.',
  no_sms_phone: 'No iPhone on this Apple Account can send SMS for this machine. Nothing was sent. freebubbles status has the steps for the owner.',
  phone_lookup_failed: 'Could not ask Apple which iPhone sends SMS. Nothing was sent. Check the network and try again.',
  upload_failed: 'The file could not be uploaded. Nothing was sent. Check the network and try again.',
  too_large: 'The attachment is larger than the allowed size.',
  unconfirmed: 'Send not confirmed. Check history before retrying.',
  invalid_request: 'The engine rejected the request.',
  invalid_response: 'The engine returned an invalid response.'
}

export const safeReason = reason =>
  typeof reason === 'string' && /^[a-z][a-z_]{0,40}(:[A-Za-z][\w.]{0,60})?$/.test(reason) ? reason : undefined

const elsewhere = 'Look for it on an iPhone, iPad or Mac that has this chat.'
const undelivered = 'iCloud did not deliver the file. Try again later.'
const downloadErrors = {
  no_asset: `iCloud lists this file but gave no copy to download. Trying again will probably not help. ${elsewhere}`,
  no_record: 'This file is no longer in Messages in iCloud. Trying again will not help.',
  no_key: 'This machine has no key for this file. Trying again will not help.',
  file_format: `freebubbles cannot open this file from iCloud yet. Trying again will not help. ${elsewhere}`,
  wrong_checksum: 'The file that came from iCloud is damaged or incomplete, so it was not saved. Try again later.',
  too_many_requests: 'iCloud limits downloads at the moment. Try again later.',
  http: undelivered, cloudkit_error: undelivered, file_refused: undelivered,
  other: 'The engine could not download this file and gave no known reason. Try once more. If it fails again, report the reason code.'
}

export function problem(code, reason) {
  const key = Object.hasOwn(errors, code) ? code : 'engine_error'
  const known = safeReason(reason)
  const kind = known?.split(':')[0]
  const text = known && key === 'download_failed' ? downloadErrors[Object.hasOwn(downloadErrors, kind) ? kind : 'other'] : errors[key]
  const error = new Problem(key, text)
  if (known) error.reason = known
  return error
}

const unlockStep = 'Messages already on this machine can be read and searched. Some from while it was offline can be missing. To add older ones from iCloud, the owner runs freebubbles history unlock in a private terminal, then freebubbles history import. An agent cannot type the device passcode.'

export function keychainFields({ available, joined, reason, via } = {}) {
  if (joined) return { keychain: 'joined', history: 'unlocked' }
  return {
    keychain: available ? 'needs_unlock' : 'unavailable', keychain_reason: safeReason(reason),
    keychain_via: ['circle', 'previous_device'].includes(via) ? via : undefined, history: 'locked',
    history_next: available ? unlockStep : `Turn on iCloud Keychain (Passwords) on your iPhone. ${unlockStep}`
  }
}

const forwarding = 'open Settings > Apps > Messages > Text Message Forwarding (iOS 17 or older: Settings > Messages) and turn on this machine. Its name usually starts with Mac-.'
const smsSteps = {
  off: `Optional. For SMS and MMS through the iPhone, the owner takes the iPhone and does this: ${forwarding}`,
  no_phone: `Optional. For SMS and MMS, the iPhone must share its number with this Apple Account. The owner signs the iPhone in to the same account, turns on iMessage and selects the number in Settings > Apps > Messages > Send & Receive. Then ${forwarding}`
}
export const smsFields = state => ({ sms: state, sms_next: smsSteps[state] })

// The native part of the engine prints to descriptor 1, also what may be keys. So our frames have a descriptor of their own.
const channel = 3
const yielding = '{"event":"yielding"}'

const config = () => join(dataPath('openbubbles'), 'session.json')
const installation = () => process.env.FREEBUBBLES_ENGINE || join(homedir(), '.freebubbles', 'engine')
const currentJar = path => existsSync(path) && readFileSync(path).equals(readFileSync(new URL('../engine/daemon.jar', import.meta.url)))
export const configured = () => existsSync(config())

function runtimeReady(dest) {
  const lib = join(dest, 'OpenBubbles/lib')
  try {
    accessSync(join(lib, 'runtime/bin/java'), constants.X_OK)
    return statSync(join(lib, 'app/backend-jvm.jar')).isFile()
  } catch {
    return false
  }
}

// An update that was killed while it switched engines leaves the old one here. engine/build.sh puts it back.
const setAside = dest => existsSync(join(dest, 'OpenBubbles/previous/lib'))

export const engineReady = () => runtimeReady(installation()) && currentJar(join(installation(), 'daemon.jar'))

export function sessionPath() {
  return configured() ? JSON.parse(readFileSync(config(), 'utf8')).state : join(homedir(), '.freebubbles', 'state')
}

function validateState(path, { allowEmpty = false } = {}) {
  check(existsSync(path), 'not_signed_in', errors.not_signed_in)
  const state = realpathSync(path)
  const info = statSync(state)
  check(info.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o077),
    'unsafe_directory', 'Choose a private state directory owned by you (mode 0700).')
  const account = lstatSync(join(state, 'account.plist'), { throwIfNoEntry: false })
  check(allowEmpty || account, 'not_signed_in', errors.not_signed_in)
  if (account) check(account.isFile() && account.uid === process.getuid() && !(account.mode & 0o077),
    'unsafe_session', 'The account file must be a private regular file owned by you (mode 0600).')
  return state
}

// An update that stopped halfway leaves the adapter of another version. Each version brings its own.
export async function repairAdapter() {
  const dest = installation()
  if (!engineReady() && (runtimeReady(dest) || setAside(dest))) await install(sessionPath(), { quiet: true })
}

export async function install(path, { allowEmpty = false, quiet = false } = {}) {
  const state = validateState(path, { allowEmpty })
  check(!configured() || sessionPath() === state, 'session_changed',
    'For another account, choose both a separate FREEBUBBLES_HOME and a different setup --state directory.')
  const dest = installation()
  const refresh = !runtimeReady(dest) && !setAside(dest)
  if (!engineReady()) {
    check(process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch), 'unsupported_platform',
      'The bundled engine requires Linux x64 or ARM64.')
    const script = fileURLToPath(new URL('../engine/build.sh', import.meta.url))
    const child = spawn('bash', [script, ...(refresh ? ['--refresh'] : []), dest], { stdio: ['ignore', quiet ? 'ignore' : 2, quiet ? 'pipe' : 2] })
    let log = ''
    child.stderr?.on('data', data => { log = (log + data).slice(-2000) })
    const [code] = await once(child, 'close')
    if (code !== 0 && log) console.error(log.trim())
    check(code === 0, 'build_failed', 'Engine installation failed. Check network access, available space, and the permissions on the engine directory. Then run freebubbles setup again.')
  }
  return state
}

export function saveSession(state) {
  if (configured() && sessionPath() === state) return
  directory('openbubbles')
  const tmp = `${config()}.${process.pid}`
  writeFileSync(tmp, JSON.stringify({ state }), { flag: 'wx', mode: 0o600, flush: true })
  renameSync(tmp, config())
}

function receiverSocket() {
  const store = realpathSync(directory('openbubbles'))
  const name = `fb-${createHash('sha256').update(store).digest('base64url').slice(0, 24)}.sock`
  const runtime = `/run/user/${process.getuid()}`
  const path = join(runtime, name)
  if (Buffer.byteLength(path) < 104) {
    const info = lstatSync(runtime, { throwIfNoEntry: false })
    if (info?.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o077)) return path
  }
  const dir = `/tmp/freebubbles-${process.getuid()}`
  try {
    mkdirSync(dir, { mode: 0o700 })
  } catch (err) {
    if (err.code !== 'EEXIST') throw err
  }
  const info = lstatSync(dir)
  check(info.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o077),
    'unsafe_directory', 'The receiver needs a private runtime directory owned by you.')
  return join(dir, name)
}

// JSON may contain U+2028 and U+2029 as they are. Node's readline would end a line there.
// `queue.arriving` ends when all lines of one chunk are read.
export async function* linesOf(input, queue = {}) {
  let rest = ''
  for await (const chunk of input.setEncoding('utf8')) {
    if (!chunk.includes('\n')) { rest += chunk; continue }
    const lines = (rest + chunk).split('\n')
    rest = lines.pop()
    queue.arriving = Promise.withResolvers()
    try {
      yield* lines
    } finally {
      queue.arriving.resolve()
    }
  }
}

function openBacklog() {
  const db = new DatabaseSync('')
  try {
    db.exec(`PRAGMA page_size=4096; PRAGMA max_page_count=16384; PRAGMA cache_size=-1024;
      CREATE TABLE backlog (seq INTEGER PRIMARY KEY, line TEXT)`)
    const put = db.prepare('INSERT INTO backlog VALUES (?, ?)')
    const take = db.prepare('DELETE FROM backlog WHERE seq=? RETURNING line')
    return { db, put, take }
  } catch (error) {
    db.close()
    throw error
  }
}

const batchSize = 32
const reconnectMs = 60000 // The engine waits up to 30 seconds between two attempts to reach Apple.

class MessageQueue {
  overflow = false
  memory = []
  accepted = 0
  completed = 0
  checkpoints = new Map()

  get busy() { return this.completed < this.accepted }

  get received() {
    if (!this.busy) return Promise.resolve()
    if (!this.checkpoints.has(this.accepted)) this.checkpoints.set(this.accepted, Promise.withResolvers())
    return this.checkpoints.get(this.accepted).promise
  }

  push(frame, line) {
    if (this.overflow) return
    if (!this.spill && this.accepted - this.completed < 128) {
      this.memory.push(frame)
    } else {
      this.spill ??= openBacklog()
      this.spill.put.run(this.accepted + 1, line)
    }
    this.accepted++
    if (this.accepted - this.completed < batchSize) return
    this.arriving?.resolve()
    this.arriving = Promise.withResolvers()
  }

  // The next events, but none after the one that a send waits for.
  take() {
    const [last = this.accepted] = this.checkpoints.keys()
    return Array.from({ length: Math.min(last - this.completed, batchSize) }, (_, i) => {
      try {
        return this.memory.shift() ?? JSON.parse(this.spill.take.get(this.completed + 1 + i).line)
      } catch {}
    })
  }

  // Events that arrived together are stored together, or one by one if that fails.
  async drain(receive, engine) {
    if (this.rest) await this.rest
    await this.arriving?.promise
    let full = false
    while (this.busy && !engine.failure) {
      const events = this.take()
      full = events.length === batchSize
      const pause = full || this.checkpoints.size > 0
      let stored = false
      if (events.length > 1) try { stored = await engine.receiveBatch?.(events) } catch {}
      for (const event of events) {
        try {
          if (!stored) await receive(event)
        } catch {
          if (!engine.failure) engine.skipEvent()
        }
        const seq = ++this.completed
        this.checkpoints.get(seq)?.resolve()
        this.checkpoints.delete(seq)
      }
      if (this.busy && pause) await yieldTurn()
    }
    this.rest = full ? yieldTurn() : undefined
    this.spill?.db.close()
    this.spill = undefined
    this.memory.length = 0
    this.completed = this.accepted
    if (this.overflow) engine.close()
    for (const checkpoint of this.checkpoints.values()) checkpoint.resolve()
    this.checkpoints.clear()
  }
}

export class Engine {
  #closing = new AbortController()
  closed = Promise.withResolvers()
  pending = new Map()
  idle = Promise.withResolvers()
  sendDue = 0
  queued = 0
  peers = new Set()
  messages = new MessageQueue()
  skipped = 0
  serial = 0

  get received() { return this.messages.received }

  get closeSignal() { return this.#closing.signal }

  // While an outage is known, only an open connection ends it. A new one counts when a reconnect should have worked by now.
  get problem() {
    if (this.blocked) return 'storage'
    const missing = this.link?.missing
    return this.reported ?? (missing && (this.outageStart || Date.now() - missing >= reconnectMs) ? 'offline' : undefined)
  }

  get problemSince() { return this.outageStart ?? (this.link?.missing && new Date(this.link.missing).toISOString()) }

  // An outage that another process saw first keeps the start that this one recorded.
  look() {
    this.link?.look()
    this.outageStart = this.problem && (this.outageStart ?? this.recordedStart?.() ?? this.problemSince ?? new Date().toISOString())
  }

  async start(state, receive, { allowEmpty = false, owner = false, standby = () => false, receiveBatch } = {}) {
    if (this.child && this.child.exitCode === null) return
    this.receiveBatch = receiveBatch
    const path = validateState(state, { allowEmpty })
    this.socket = receiverSocket()
    if (owner) {
      await this.takeOver()
      return this.launch(path, receive)
    }
    const deadline = performance.now() + 20000
    while (!await this.join(receive)) {
      if (!standby()) return this.launch(path, receive)
      if (performance.now() > deadline) throw problem('engine_busy')
      await sleep(100)
    }
  }

  async join(receive) {
    const peer = await this.open()
    if (peer) this.attach(peer, peer, receive)
    return Boolean(peer)
  }

  // What the process that runs the engine says about it, or null if that one is too busy to answer. Starts none.
  static async ask() {
    const engine = new Engine()
    engine.socket = receiverSocket()
    try {
      if (!await engine.join(() => {})) return
      return await Promise.race([engine.call('status'), sleep(500, null, { ref: false })])
    } catch {} finally {
      engine.close()
      engine.output?.destroy()
    }
  }

  async takeOver() {
    for (let peer; peer = await this.open();) {
      const closed = once(peer, 'close').then(() => true, () => true)
      const expired = Promise.withResolvers()
      const watchdog = setTimeout(() => expired.resolve(false), 10000).unref()
      let probe
      const read = async () => {
        for await (const line of linesOf(peer)) {
          if (line === yielding && !probe) {
            watchdog.refresh()
            probe = setInterval(() => peer.write('{"id":0,"method":"handles"}\n'), 2500).unref()
          } else if (probe && JSON.parse(line)?.id === 0) {
            watchdog.refresh()
          }
        }
      }
      read().catch(() => {})
      peer.write('{"method":"yield"}\n')
      try {
        const left = await Promise.race([closed, expired.promise, this.closed.promise.then(() => false)])
        if (this.failure) throw this.failure
        if (!left) return
      } finally {
        clearTimeout(watchdog)
        clearInterval(probe)
        peer.destroy()
      }
    }
  }

  async open() {
    const previous = join(dataPath('openbubbles'), 'engine.sock')
    for (const endpoint of [this.socket, previous]) {
      if (Buffer.byteLength(endpoint) >= 104 || !existsSync(endpoint)) continue
      const peer = createConnection(endpoint)
      try {
        await once(peer, 'connect')
        return peer
      } catch (err) {
        if (!['ENOENT', 'ECONNREFUSED'].includes(err.code)) throw err
      }
    }
  }

  launch(path, receive) {
    const dest = installation()
    const app = join(dest, 'OpenBubbles/lib/app')
    const java = join(dest, 'OpenBubbles/lib/runtime/bin/java')
    check(runtimeReady(dest) && currentJar(join(dest, 'daemon.jar')), 'engine_missing', errors.engine_missing)
    const locks = join(homedir(), '.freebubbles', 'locks')
    mkdirSync(locks, { recursive: true, mode: 0o700 })
    const lock = join(locks, createHash('sha256').update(path).digest('hex'))
    const child = spawn(java, [
      '-Xms8m', '-XX:+UseSerialGC', '-XX:TieredStopAtLevel=1', '-XX:CICompilerCount=1',
      '-XX:PerfDataSamplingInterval=5000', '-XX:+UnlockDiagnosticVMOptions', '-XX:AsyncDeflationInterval=5000',
      '-Xlog:cds=off', '-Dstdout.encoding=UTF-8',
      `-Djna.library.path=${app}/resources`, '-cp', `${join(dest, 'daemon.jar')}:${app}/*`, 'DaemonKt', path, lock, String(channel)
    ], { stdio: ['pipe', 'ignore', 'ignore', 'pipe'], env: { MALLOC_ARENA_MAX: '2', ...process.env } })
    this.child = child
    this.link = new Link(child.pid)
    this.confirmed = new ConfirmedLog(path)
    this.closed.promise.then(() => this.confirmed.close())
    child.on('error', () => this.close(problem('engine_missing')))
    const input = child.stdio[channel]
    // A process that the engine started can keep the channel open after the engine is gone.
    child.on('exit', async () => {
      await sleep(1000, undefined, { ref: false })
      await Promise.race([this.received, sleep(5000, undefined, { ref: false })])
      this.close()
      input.destroy()
    })
    this.attach(input, child.stdin, receive)
  }

  async attach(input, output, receive) {
    this.output = output
    output.on('error', () => this.close())
    input.on('error', () => this.close())
    try {
      for await (const line of linesOf(input, this.messages)) {
        if (this.failure) return
        let frame
        try {
          frame = JSON.parse(line)
        } catch {
          return await this.finish(problem('invalid_response'))
        }
        if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return await this.finish(problem('invalid_response'))
        if (frame.event === 'change') { this.wake(); continue }
        if (frame.event === 'send_confirm') {
          const push = [...this.pending.values()].find(({ uuid }) => uuid && uuid === frame.uuid)
          if (push) push.ack = frame.ack
          if (push || !frame.ack) continue
        }
        if (typeof frame.event === 'string') {
          const busy = this.messages.busy
          try {
            this.messages.push(frame, line)
          } catch {
            this.messages.overflow = true
          }
          if (!busy) this.messages.drain(receive, this)
          continue
        }
        if (frame.error && frame.id === undefined) return await this.finish(problem(frame.error))
        const pending = this.pending.get(frame.id)
        if (!pending) continue
        pending.uuid = undefined
        if (frame.error) pending.refusal = problem(frame.error, frame.reason)
        const settle = () => frame.error ? pending.reject(pending.refusal) : pending.resolve(frame.result)
        if (pending.method !== 'push') settle()
        // A confirmation can arrive together with the failure of its send. Then it is stored first, and it counts.
        else if (frame.error) this.messages.arriving.promise.then(() => this.received).then(settle)
        else this.received.then(settle)
      }
    } catch {
      return this.close()
    }
    this.finish()
  }

  // Nothing more is read. What was read is still stored, unless the store is busy.
  async finish(error) {
    this.messages.arriving?.resolve()
    let before
    do {
      before = this.messages.completed
      await yieldTurn()
    } while (this.messages.busy && this.messages.completed !== before)
    this.close(error)
  }

  skipEvent() {
    this.skipped++
    process.emitWarning('Could not save a message. Check freebubbles doctor and available disk space.')
  }

  nextChange() {
    if (!this.child && !this.notifications) return
    return (this.waiting ??= Promise.withResolvers()).promise
  }

  wake() {
    this.waiting?.resolve()
    this.waiting = undefined
  }

  notifyChange() {
    const change = '{"event":"change"}\n'
    if (!this.child && this.notifications) this.output.write(change)
    for (const peer of this.peers) if (!peer.writableNeedDrain) peer.write(change)
    this.wake()
  }

  ack(token) {
    if (!this.failure) this.output.write(JSON.stringify({ method: 'ack', event: token }) + '\n')
  }

  // A send takes several calls. Imports, downloads and contact refreshes leave the engine free for a moment, so that they do not get in between.
  // A status check asks for the same phone numbers, but no send follows. It says so, or repeated checks would hold an import back.
  expectSend() {
    this.sendDue = performance.now() + 2000
  }

  async call(method, params = {}, onDispatch, signal) {
    const history = method.startsWith('history-')
    const givesWay = ['download', 'contacts-sync'].includes(method)
    const sends = ['push', 'upload'].includes(method) || (method === 'sms-status' && !params.only_status)
    const deadline = performance.now() + (givesWay ? 60000 : 20000)
    while (!this.failure && (this.pending.size || (history && this.queued) || ((history || givesWay) && performance.now() < this.sendDue))) {
      if (sends) this.expectSend()
      if (method === 'push' || (!history && performance.now() > deadline)) throw problem('engine_busy')
      if (!history) this.queued++
      await Promise.race([sleep(this.pending.size ? 1000 : 50, undefined, { ref: history }), ...(this.pending.size ? [this.idle.promise] : [])])
      if (!history) this.queued--
    }
    if (method === 'push' && (this.failure || this.leaving)) throw problem('engine_busy')
    if (this.failure) throw this.failure
    signal?.throwIfAborted()
    if (method === 'push') this.sendDue = 0
    const id = ++this.serial
    const pending = Promise.withResolvers()
    pending.method = method
    pending.uuid = params.uuid
    this.pending.set(id, pending)
    const slow = ['contacts-sync', 'history-chats', 'history-messages', 'history-attachments', 'enroll', 'enroll-code',
      'keychain-status', 'sms-status', 'clique-bottles', 'clique-join', 'download', 'upload'].includes(method)
    const timeout = setTimeout(() => {
      const error = problem(method === 'push' ? 'unconfirmed' : 'engine_closed')
      if (this.messages.busy) pending.reject(pending.refusal ?? error)
      else this.close(error)
    }, method === 'history-download' ? 1800000 : slow ? 300000 : params.service === 'sms' ? 120000 : 60000)
    try {
      onDispatch?.()
      this.output.write(JSON.stringify({ id, method, ...params }) + '\n')
      const result = await pending.promise
      if (method === 'status') {
        this.notifications = result?.notifications
        if (this.notifications) this.skipped = result.skipped_events ?? 0
        this.reported = result?.problem ?? undefined
        if (!this.child) this.outageStart = result?.problem_since
      }
      if (pending.ack) this.ack(pending.ack)
      if (sends && method !== 'push') this.expectSend()
      return result
    } finally {
      this.pending.delete(id)
      clearTimeout(timeout)
      this.idle.resolve()
      this.idle = Promise.withResolvers()
    }
  }

  async enroll(code, email, password) {
    return this.call('enroll', { code, email, password })
  }

  async enrollCode(code) {
    return this.call('enroll-code', { code })
  }

  async share(handles) {
    if (!this.child || (this.server && existsSync(this.socket))) return
    this.server?.close()
    rmSync(this.socket, { force: true })
    this.server = createServer(peer => {
      this.peers.add(peer)
      peer.on('close', () => this.peers.delete(peer))
      peer.on('error', () => peer.destroy())
      const answer = async line => {
        let id
        try {
          const request = JSON.parse(line)
          const { id: requestId, method, ...params } = request
          if (method === 'ack') return
          if (method === 'yield') {
            this.peers.delete(peer)
            peer.write(yielding + '\n')
            await this.yield().finally(() => peer.destroy())
            return
          }
          if (request.event === 'change') return this.notifyChange()
          id = requestId
          if (this.failure) throw this.failure
          if (method === 'status') this.look()
          const result = method === 'status' || method === 'handles'
            ? { connected: true, handles, ...(method === 'status' && { notifications: true, skipped_events: this.skipped, ...(this.problem && { problem: this.problem, problem_since: this.problemSince }) }) }
            : await this.call(method, params)
          if (method === 'upload') await this.received
          peer.write(JSON.stringify({ id, result }) + '\n')
        } catch (err) {
          peer.write(JSON.stringify({ id, error: err.code ?? 'engine_error', reason: err.reason }) + '\n')
        }
      }
      const read = async () => { for await (const line of linesOf(peer)) answer(line) }
      read().catch(() => peer.destroy())
    })
    this.server.listen(this.socket)
    await once(this.server, 'listening')
  }

  async yield() {
    this.leaving = true
    while (this.pending.size) await this.idle.promise
    this.close()
    await this.exited()
  }

  async exited() {
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) await once(this.child, 'exit')
    if (this.child) await this.closed.promise
  }

  close(error = problem('engine_closed')) {
    if (this.failure) return
    this.failure = error
    this.closed.resolve(error)
    this.#closing.abort(error)
    this.wake()
    for (const pending of this.pending.values()) pending.reject(pending.refusal ?? error)
    this.output?.end()
    this.server?.close()
    for (const peer of this.peers) peer.destroy()
    if (this.child && this.pending.size) this.child.kill()
    if (this.child) setTimeout(() => this.child.kill('SIGKILL'), 10000).unref()
  }
}

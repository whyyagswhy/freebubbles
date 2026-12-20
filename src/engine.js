import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { check, dataPath, directory, Problem } from './data.js'

const errors = {
  not_signed_in: 'Run freebubbles setup on Linux to sign in. If you already signed in, check the selected state directory.',
  engine_busy: 'Another process is opening this session. Try again after it finishes.',
  engine_error: 'The messaging engine failed. Check the local installation and session.',
  engine_missing: 'Run freebubbles setup on Linux to install or repair the engine.',
  engine_closed: 'The engine disconnected. Check history before retrying any send.',
  history_locked: 'Connected, but this session cannot read encrypted history. Check Messages in iCloud and iCloud Keychain access, then retry freebubbles setup --history.',
  history_empty: 'Connected, but iCloud reports no Messages storage. Check Messages in iCloud before retrying setup --history.',
  history_failed: 'Connected, but the iCloud history download failed. Retry setup --history.',
  send_failed: 'OpenBubbles reported a failed send.',
  unconfirmed: 'Send not confirmed. Check history before retrying.',
  invalid_response: 'The engine returned an invalid response.'
}

function problem(code) {
  const key = Object.hasOwn(errors, code) ? code : 'engine_error'
  return new Problem(key, errors[key])
}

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

export async function install(path, { allowEmpty = false } = {}) {
  const state = validateState(path, { allowEmpty })
  check(!configured() || sessionPath() === state, 'session_changed',
    'For another account, choose both a separate FREEBUBBLES_HOME and a different setup --state directory.')
  const dest = installation()
  const jar = join(dest, 'daemon.jar')
  const refresh = !runtimeReady(dest)
  if (refresh || !currentJar(jar)) {
    check(process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch), 'unsupported_platform',
      'The bundled engine requires Linux x64 or ARM64.')
    const script = fileURLToPath(new URL('../engine/build.sh', import.meta.url))
    const child = spawn('bash', [script, ...(refresh ? ['--refresh'] : []), dest], { stdio: ['ignore', 2, 2] })
    const [code] = await once(child, 'close')
    check(code === 0, 'build_failed', 'Engine installation failed. Check network access, available space, and the permissions on the engine directory. Then run freebubbles setup again.')
  }
  return state
}

export function saveSession(state) {
  directory('openbubbles')
  const tmp = `${config()}.${process.pid}`
  writeFileSync(tmp, JSON.stringify({ state }), { flag: 'wx', mode: 0o600 })
  renameSync(tmp, config())
}

function receiverSocket() {
  const store = realpathSync(directory('openbubbles'))
  const name = `fb-${createHash('sha256').update(store).digest('base64url').slice(0, 24)}.sock`
  const runtime = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`
  const path = join(runtime, name)
  if (isAbsolute(runtime) && Buffer.byteLength(path) < 104) {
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

export class Engine {
  closed = Promise.withResolvers()
  pending = new Map()
  peers = new Set()
  received = Promise.resolve()
  skipped = 0
  serial = 0

  async start(state, receive, { allowEmpty = false } = {}) {
    if (this.child && this.child.exitCode === null) return
    const path = validateState(state, { allowEmpty })
    this.socket = receiverSocket()
    const previous = join(dataPath('openbubbles'), 'engine.sock')
    for (const endpoint of [this.socket, previous]) {
      if (Buffer.byteLength(endpoint) >= 104 || !existsSync(endpoint)) continue
      const peer = createConnection(endpoint)
      try {
        await once(peer, 'connect')
        this.attach(peer, peer, receive)
        return
      } catch (err) {
        if (!['ENOENT', 'ECONNREFUSED'].includes(err.code)) throw err
      }
    }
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
      '-Xlog:cds=off',
      `-Djna.library.path=${app}/resources`, '-cp', `${join(dest, 'daemon.jar')}:${app}/*`, 'DaemonKt', path, lock
    ], { stdio: ['pipe', 'pipe', 'ignore'], env: { MALLOC_ARENA_MAX: '2', ...process.env } })
    this.child = child
    child.on('error', () => this.close(problem('engine_missing')))
    this.attach(child.stdout, child.stdin, receive)
  }

  async attach(input, output, receive) {
    this.output = output
    output.on('error', () => this.close())
    input.on('error', () => this.close())
    const lines = createInterface({ input })
    this.queued = 0
    try {
      for await (const line of lines) {
        let frame
        try {
          frame = JSON.parse(line)
        } catch {
          return this.close(problem('invalid_response'))
        }
        if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return this.close(problem('invalid_response'))
        if (frame.event === 'message') {
          this.queued++
          this.received = this.received.then(() => receive(frame))
            .catch(() => this.skipEvent()).finally(() => this.queued--)
          if (this.queued >= 128) await this.received
          continue
        }
        if (frame.event === 'change') { this.wake(); continue }
        if (frame.event === 'send_confirm') continue
        if (frame.error && frame.id === undefined) return this.close(problem(frame.error))
        const pending = this.pending.get(frame.id)
        if (!pending) continue
        if (frame.error) pending.reject(problem(frame.error))
        else if (pending.method === 'send') this.received.then(() => pending.resolve(frame.result))
        else pending.resolve(frame.result)
      }
    } catch {
      return this.close()
    }
    this.close()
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
    for (const peer of this.peers) peer.write(change)
    this.wake()
  }

  async call(method, params = {}) {
    if (this.failure) throw this.failure
    if (this.pending.size) throw problem('engine_busy')
    const id = ++this.serial
    const pending = Promise.withResolvers()
    pending.method = method
    this.pending.set(id, pending)
    const slow = ['contacts-sync', 'history-chats', 'history-messages', 'enroll', 'enroll-code'].includes(method)
    const timeout = setTimeout(() => {
      const error = problem(method === 'send' ? 'unconfirmed' : 'engine_closed')
      if (this.queued) pending.reject(error)
      else this.close(error)
    }, slow ? 300000 : 60000)
    try {
      this.output.write(JSON.stringify({ id, method, ...params }) + '\n')
      const result = await pending.promise
      if (method === 'status') {
        this.notifications = result?.notifications
        if (this.notifications) this.skipped = result.skipped_events ?? 0
      }
      return result
    } finally {
      this.pending.delete(id)
      clearTimeout(timeout)
    }
  }

  async enroll(code, email, password) {
    return this.call('enroll', { code, email, password })
  }

  async enrollCode(code) {
    return this.call('enroll-code', { code })
  }

  async share(handles) {
    if (!this.child || this.server) return
    rmSync(this.socket, { force: true })
    this.server = createServer(peer => {
      this.peers.add(peer)
      peer.on('close', () => this.peers.delete(peer))
      peer.on('error', () => peer.destroy())
      const lines = createInterface({ input: peer })
      lines.on('error', () => peer.destroy())
      lines.on('line', async line => {
        let id
        try {
          const request = JSON.parse(line)
          if (request.event === 'change') return this.notifyChange()
          id = request.id
          const { method, address, text, token } = request
          if (this.failure) throw this.failure
          const result = method === 'status' || method === 'handles'
            ? { connected: true, handles, ...(method === 'status' && { notifications: true, skipped_events: this.skipped }) }
            : await this.call(method, { address, text, token })
          peer.write(JSON.stringify({ id, result }) + '\n')
        } catch (err) {
          peer.write(JSON.stringify({ id, error: err.code ?? 'engine_error' }) + '\n')
        }
      })
    })
    this.server.listen(this.socket)
    await once(this.server, 'listening')
  }

  close(error = problem('engine_closed')) {
    if (this.failure) return
    this.failure = error
    this.closed.resolve(error)
    this.wake()
    for (const pending of this.pending.values()) pending.reject(error)
    this.output?.end()
    this.server?.close()
    for (const peer of this.peers) peer.destroy()
    if (this.child && this.pending.size) this.child.kill()
  }
}

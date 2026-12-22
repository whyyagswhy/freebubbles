import { parseArgs } from 'node:util'
import { createInterface } from 'node:readline/promises'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { help } from './help.js'
import { formatOutput, printable } from './output.js'
import { askHidden, askLine } from './prompt.js'

process.umask(0o077)
const strings = ['mode', 'port', 'origin', 'callback', 'output', 'state', 'chat', 'from', 'since', 'until', 'before', 'after',
  'limit', 'offset', 'timeout', 'reply-to', 'title', 'part', 'out', 'request-id', 'access']
const numbers = ['before', 'after', 'limit', 'offset', 'timeout', 'part']
const flags = ['json', 'follow', 'allow-write', 'modern', 'chatgpt', 'json-only', 'api-key', 'status',
  'history', 'no-history', 'contacts', 'no-contacts', 'auto', 'no-auto', 'scheduled', 'attachments',
  'unread', 'sms', 'remove', 'stop', 'off', 'print']
const options = {
  ...Object.fromEntries(strings.map(k => [k, { type: 'string' }])),
  ...Object.fromEntries(flags.map(k => [k, { type: 'boolean' }])),
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  file: { type: 'string', multiple: true }
}
const args = process.argv.slice(2)
const json = args.slice(0, args.includes('--') ? args.indexOf('--') : undefined).includes('--json')
let mode = 'offline'
let currentCommand
let engine

function print(value) {
  const result = { mode, ...value }
  const line = json ? JSON.stringify(result) : process.stdout.isTTY && formatOutput(currentCommand, result)
  return process.stdout.write((line || printable(JSON.stringify(result, null, 2))) + '\n')
}

function parseNumberOption(raw) {
  return typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN
}

function versionInfo() {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
  const file = new URL('../.freebubbles-commit', import.meta.url)
  const commit = existsSync(file) ? readFileSync(file, 'utf8').trim() : ''
  return /^[a-f0-9]{40}$/.test(commit) ? { version, commit } : { version }
}

async function unlockHistory(engine, state) {
  const { check } = await import('./data.js')
  const { problem } = await import('./engine.js')
  check(process.stdin.isTTY && process.stdout.isTTY && !json, 'owner_required',
    'Run freebubbles history unlock yourself in a private interactive terminal, without --json. It asks for a device passcode.')
  const status = await engine.call('keychain-status')
  if (!status?.available) throw problem('keychain_unavailable')
  const next = 'Run freebubbles history import to download Messages in iCloud.'
  if (status.joined) return { unlocked: true, next }
  const { devices } = await engine.call('clique-bottles')
  if (!devices?.length) throw problem('no_trusted_devices')
  const label = value => printable(String(value ?? '').replace(/\s+/g, ' ').trim())
  console.log('Trusted devices on this Apple Account:')
  devices.forEach((device, i) => console.log(`  ${i + 1}. ${label(device.name)} (${label(device.model)})`))
  const choice = devices.length === 1 ? 1 : Number(await askLine(`Device number [1-${devices.length}]: `))
  const device = devices[choice - 1]
  if (!device) throw problem('unknown_device')
  const passcode = await askHidden(`Passcode for ${label(device.name)} (hidden): `)
  check(passcode, 'cancelled', 'Nothing changed.')
  check(!device.digits || (passcode.length === device.digits && /^\d+$/.test(passcode)), 'invalid_passcode',
    `Enter the ${device.digits}-digit passcode of ${label(device.name)}. Nothing was sent.`)
  await engine.call('clique-join', { index: device.index, device: device.name, passcode })
  return { unlocked: true, passcode_file: join(state, 'keychain-passcode'), next }
}

async function requireOwner() {
  const { check } = await import('./data.js')
  check(process.stdin.isTTY && process.stdout.isTTY, 'owner_required', 'Only the owner can do this, in an interactive terminal.')
}

async function confirm({ action, ...details }) {
  const { check } = await import('./data.js')
  await requireOwner()
  const { input, ...shown } = action ?? {}
  console.log(printable(JSON.stringify({ mode, ...details, ...(action && { action: shown }) }, null, 2)))
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await rl.question('Type the exact request ID to confirm, or press Enter to cancel: ')
    check(answer === details.id, 'cancelled', 'Nothing changed.')
  } finally {
    rl.close()
  }
}

async function main() {
  const { values: v, positionals: [name, ...rest], tokens } = parseArgs({ args, options, allowPositionals: true, tokens: true })
  const command = name === 'watch' && v.follow ? 'wait' : name
  currentCommand = command
  if (v.version || command === 'version') {
    const info = versionInfo()
    return console.log(json ? JSON.stringify(info) : ['freebubbles', info.version, info.commit].filter(Boolean).join(' '))
  }
  if (v.help || !command || command === 'help') return console.log(await help(command === 'help' ? rest[0] : command))
  if (command === 'review' || (command === 'setup' && (v.origin || v.mode === 'demo' || v.mode === 'offline'))) {
    const { runReview } = await import('./review.mjs')
    const commandIndex = tokens.find(t => t.kind === 'positional').index
    return runReview(command, args.toSpliced(commandIndex, 1))
  }
  if (command === 'authorize') {
    print({ error: { code: 'review_required', message: 'Use the current review page and the installed reviewer. Do not put a request ID on the command line.' } })
    process.exitCode = 1
    return
  }
  const { check, importArchive, importContacts, importImsg, importMessagesDB } = await import('./data.js')
  check(process.platform !== 'win32', 'unsupported_platform', 'Use freebubbles inside Ubuntu on WSL2, not native Windows.')
  const { openProvider } = await import('./provider.js')
  const { configured, sessionPath } = await import('./engine.js')
  const { tools, invoke, longestWait, parseInput } = await import('./tools.js')
  const { accessChoices, readAccess, saveAccess } = await import('./access.js')
  mode = command === 'demo' ? 'demo' : v.mode ?? (command === 'setup' || configured() ? 'live' : mode)
  const fields = Object.keys(v).filter(key => !['mode', 'json'].includes(key))
  function expect(count, allowed = []) {
    check(rest.length === count && fields.every(k => allowed.includes(k)),
      'usage', 'Wrong arguments. Run freebubbles --help.')
  }
  if (command === 'mcp') {
    expect(0)
    const { runStdio } = await import('./mcp.js')
    return runStdio(v.mode)
  }
  if (command === 'tunnel') {
    expect(0, ['port'])
    const { tunnel } = await import('./tunnel.js')
    return print(tunnel(v.port))
  }
  if (command === 'service' || command === 'update') {
    const { manageService, update } = await import('./maintenance.js')
    check(!v.mode || v.mode === 'live', 'usage', 'Run this command without a mode.')
    if (command === 'service') {
      expect(1)
      check(['install', 'uninstall', 'status'].includes(rest[0]), 'usage', 'Use service install, uninstall or status.')
      return print(manageService(rest[0]))
    }
    expect(0, ['auto', 'no-auto', 'scheduled'])
    check(fields.length <= 1, 'usage', 'Choose --auto or --no-auto.')
    return print(update(v))
  }
  if (command === 'connect') {
    expect(rest.length, ['print'])
    const { connect } = await import('./connect.js')
    return print(connect(rest, v))
  }
  if (command === 'setup') {
    expect(0, ['state', 'access', 'history', 'no-history', 'contacts', 'no-contacts'])
    check(mode === 'live' && !(v.history && v['no-history']) && !(v.contacts && v['no-contacts']),
      'usage', 'Choose one setting for each import.')
    const { setup } = await import('./setup.js')
    return print(await setup(v, { json, track: provider => { engine = provider.engine; return provider } }))
  }
  const provider = openProvider(mode)
  const db = provider.db
  engine = provider.engine
  async function connect() {
    if (!engine) return
    await provider.connect()
    if (command === 'wait' || command === 'serve') await engine.share(provider.handles)
    if ((v.follow || command === 'serve') && engine.child) {
      const { runOnMessage } = await import('./on-message.js')
      const { People } = await import('./people.js')
      const { messageView } = await import('./view.js')
      const view = messages => {
        const people = new People(db)
        return messages.map(message => messageView(message, people))
      }
      runOnMessage(provider, { view }).catch(() => {})
    }
  }
  if (command === 'on-message') {
    expect(rest.length, rest.length ? [] : ['off'])
    check(engine, 'unsupported_action', 'Run freebubbles setup first. The service runs this command for live messages.')
    const { clearOnMessage, setOnMessage, showOnMessage } = await import('./on-message.js')
    if (v.off) return print(clearOnMessage(db))
    if (!rest.length) return print(showOnMessage(db))
    await requireOwner()
    return print(setOnMessage(db, rest))
  }
  if (command === 'history') {
    currentCommand = `history ${rest[0] ?? ''}`.trim()
    expect(1, rest[0] === 'import' ? ['attachments', 'since'] : [])
    check(['unlock', 'import', 'skip'].includes(rest[0]), 'usage', 'Use history unlock, history import or history skip.')
    if (rest[0] === 'skip') return print((await import('./setup.js')).skipHistory(true))
    check(engine, 'unsupported_action', 'Run freebubbles setup first. History unlock and import need a live session.')
    const since = v.since === undefined ? undefined : new Date(v.since)
    check(since === undefined || !Number.isNaN(since.getTime()), 'usage', 'Use --since with a date such as 2024-01-31.')
    await connect()
    ;(await import('./setup.js')).skipHistory(false)
    if (rest[0] === 'unlock') return print(await unlockHistory(engine, sessionPath()))
    const imported = await provider.syncHistory({ since: since?.toISOString(), attachments: Boolean(v.attachments) })
    return print({ ...provider.status(), ...imported })
  }
  const tool = tools.find(t => t.command === command)
  if (command === 'demo') {
    expect(0)
    check(!v.mode || v.mode === 'demo', 'usage', 'Run freebubbles demo without a mode.')
    const result = provider.messages({ chat: 'picnic', after: 0, limit: 2 })
    if (json) return print(result)
    console.log('picnic  /  simulated chat')
    for (const { sender, text } of result.messages) console.log(`  ${sender.padEnd(3)}  ${text}`)
    console.log('\nTry: freebubbles --mode demo search pears')
    return
  }
  if (command === 'access') {
    expect(rest.length ? 1 : 0)
    check(provider.writable, 'unsupported_action', 'Run freebubbles setup first.')
    const [level] = rest
    if (level) {
      check(Object.hasOwn(accessChoices, level), 'usage', 'Choose read, ask or send.')
      await requireOwner()
      console.log(accessChoices[level])
      if (level === 'send') check(await askLine('Type send to confirm, or press Enter to cancel: ') === 'send', 'cancelled', 'Nothing changed.')
      saveAccess(provider.storage, level)
    }
    const access = readAccess(provider.storage)
    return print({ access, means: accessChoices[access] })
  }
  if (tool) {
    const names = tool.args ?? []
    const known = [...Object.keys(tool.schema.shape), ...(command === 'wait' ? ['follow'] : [])]
    const inputName = key => key === 'file' ? 'files' : key.replace('-', '_')
    if (rest.length > names.length || !fields.every(key => known.includes(inputName(key)) && !names.includes(inputName(key)))) {
      const { usage } = await import('./help.js')
      check(false, 'usage', `Use ${(await usage(tool)).line}. Quote text that has spaces.`)
    }
    const input = Object.fromEntries(rest.map((value, i) => [names[i], value]))
    for (const key of fields) {
      if (key !== 'follow') input[inputName(key)] = numbers.includes(key) ? parseNumberOption(v[key]) : v[key]
    }
    if (input.files) input.files = input.files.map(path => resolve(path))
    if (input.out && !isAbsolute(input.out)) input.out = `${process.cwd()}/${input.out}`
    const settings = () => ({ local: true, access: () => readAccess(provider.storage) })
    parseInput(tool, input, true)
    if (engine && (tool.engine || (tool.receives && input.timeout !== 0))) await connect()
    if (!v.follow) {
      const result = await invoke(provider, tool, input, settings())
      if (result.state !== 'needs_approval' || json || !process.stdin.isTTY || !process.stdout.isTTY) return print(result)
      const item = provider.proposal(result.request_id)
      await confirm(item)
      await provider.decide(item, true)
      return print(await invoke(provider, tools.find(t => t.command === 'request'), { request_id: item.id }, settings()))
    }
    process.stdout.on('error', error => {
      if (error.code !== 'EPIPE') throw error
      engine?.close()
      process.exit(0)
    })
    if (!json && process.stdout.isTTY) console.error('Waiting for messages. Press Ctrl+C to stop.')
    const stop = new AbortController()
    const closed = engine?.closed.promise.then(error => {
      stop.abort()
      throw error
    })
    for (input.after ??= provider.latest(); ;) {
      const page = invoke(provider, tool, { ...input, timeout: longestWait }, { ...settings(), signal: stop.signal })
      const result = await Promise.race([page, closed].filter(Boolean))
      input.after = result.cursor
      if (result.messages.length && !print(result)) await once(process.stdout, 'drain')
    }
  }
  if (command === 'doctor') {
    expect(0, ['origin', 'port'])
    const { wsl2 } = await import('./maintenance.js')
    const { remoteStatus } = await import('./tunnel.js')
    const database = db.prepare('PRAGMA quick_check(1)').get().quick_check
    check(database === 'ok', 'database_check_failed', 'The local store failed SQLite quick_check. Preserve it and check your backups.')
    const remote = await remoteStatus(v.origin, v.port)
    await connect()
    return print({ ...versionInfo(), ...provider.status(), ...await provider.keychain?.(), ...await provider.sms?.(), node: process.version, platform: process.platform,
      arch: process.arch, wsl2, headless: !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY, database, remote,
      next: mode === 'demo' ? 'Synthetic only. Try chats.' : mode === 'live' ? 'Try chats or wait.' : 'Use import, import-db or chats.' })
  }
  const imports = new Map([
    ['import', importArchive], ['import-db', importMessagesDB],
    ['import-imsg', importImsg], ['import-contacts', importContacts]
  ])
  if (imports.has(command)) {
    expect(1)
    check(mode === 'offline', 'offline_required', 'Imports require offline mode.')
    return print(imports.get(command)(db, rest[0]))
  }
  if (['approve', 'deny', 'stage'].includes(command)) {
    expect(1)
    check(provider.writable, 'demo_required', 'Use demo or live mode for this command.')
    if (command === 'stage') {
      return print(provider.stage(rest[0]))
    }
    const item = provider.proposal(rest[0])
    check(item.state === 'pending', 'not_pending', 'Request expired or already reviewed.')
    await confirm({ ...item, decision: command })
    if (command === 'approve') await connect()
    await provider.decide(item, command === 'approve')
    return print(await invoke(provider, tools.find(t => t.command === 'request'), { request_id: item.id }, { local: true }))
  }
  if (command === 'grants' || command === 'revoke') {
    expect(command === 'grants' ? 0 : 1)
    const { listGrants, revokeGrant } = await import('./grants.js')
    const grants = listGrants(db)
    if (command === 'grants') return print({ grants })
    const grant = grants.find(g => g.id === rest[0])
    check(grant, 'unknown_grant', 'List active grants first.')
    await confirm({ ...grant, decision: 'revoke' })
    return print(revokeGrant(db, grant.id))
  }
  check(['serve', 'client-config', 'probe'].includes(command), 'usage', 'Run freebubbles --help.')
  expect(0, ['port', 'allow-write', ...(command === 'probe' ? ['modern'] :
    ['origin', 'callback', 'chatgpt', 'api-key', command === 'serve' ? 'json-only' : 'output'])])
  const { runNetwork } = await import('./server.js')
  await runNetwork(command, provider, v, print, connect)
}

main().catch(async error => {
  const problem = String(error.code).startsWith('ERR_PARSE_ARGS') ? { code: 'usage', message: 'Unknown or incomplete option. Run freebubbles help COMMAND. Put -- before text that starts with a dash.' } :
    error.code === 'ERR_MODULE_NOT_FOUND' ? { code: 'missing_dependencies', message: 'Install the trusted lockfile with npm ci --ignore-scripts --no-audit --no-fund.' } :
    (await import('./tools.js')).failure(error)
  if (currentCommand === 'mcp') console.error(problem.message)
  else print({ error: problem, ...(currentCommand === 'status' && mode === 'live' && (await import('./setup.js')).onboarding({ connected: false })) })
  process.exitCode = 1
}).finally(() => engine?.close())

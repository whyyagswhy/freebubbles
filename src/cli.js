import { parseArgs } from 'node:util'
import { once } from 'node:events'
import { existsSync, fstatSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { help } from './help.js'
import { formatOutput, inDemo, printable } from './output.js'
import { modern, oldOptions, replaced } from './legacy.js'
import { askLine, askYes } from './prompt.js'

process.umask(0o077)
const strings = [...oldOptions, 'mode', 'port', 'via', 'host', 'output', 'state', 'chat', 'from', 'has', 'since', 'until', 'before', 'around', 'after',
  'limit', 'offset', 'timeout', 'reply-to', 'reply-part', 'title', 'part', 'out', 'request-id', 'access', 'expires', 'done']
const numbers = ['before', 'after', 'limit', 'offset', 'timeout', 'part', 'reply-part']
const flags = ['json', 'follow', 'allow-write', 'modern', 'foreground',
  'history', 'no-history', 'contacts', 'no-contacts', 'auto', 'no-auto', 'scheduled', 'attachments',
  'unread', 'sms', 'remove', 'stop', 'off', 'missed', 'print']
const options = {
  ...Object.fromEntries(strings.map(k => [k, { type: 'string' }])),
  ...Object.fromEntries(flags.map(k => [k, { type: 'boolean' }])),
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  file: { type: 'string', multiple: true },
  remote: { type: 'string' }
}
const args = process.argv.slice(2)
const json = args.slice(0, args.includes('--') ? args.indexOf('--') : undefined).includes('--json')
let mode = 'offline'
let currentCommand
let provider

function print(value) {
  const result = { mode, ...value }
  const line = json ? JSON.stringify(result) : (process.stdout.isTTY || currentCommand === 'setup') && formatOutput(currentCommand, result)
  const text = line || printable(JSON.stringify(result, null, 2))
  return process.stdout.write((mode === 'demo' && currentCommand === 'remote' ? inDemo(text) : text) + '\n')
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

async function requireOwner() {
  const { check } = await import('./data.js')
  check(process.stdin.isTTY && process.stdout.isTTY && !json, 'owner_required', 'Only the owner can do this, in an interactive terminal.')
}

async function question(provider, { action }) {
  const { bare, People } = await import('./people.js')
  const { describeBubble } = await import('./parts.js')
  const { chat, kind, text, files, service, reaction, emoji, remove, stop, destination } = action
  const people = new People(provider.db, provider.handles)
  const target = kind !== 'read' && (action.reply_to ?? action.target)
  const message = target && provider.message({ chat, target })
  const quoted = message && describeBubble(message, provider.partOf(action), people.name(message.sender))
  const name = people.title(destination)
  const shared = name => [...people.names.values()].filter(other => other === name).length > 1
  const person = member => shared(people.name(member)) ? `${people.name(member)} ${bare(member)}` : people.name(member)
  const members = destination.members.map(member => destination.members.length > 1 ? person(member) : bare(member)).join(', ')
  const who = name === members ? name : `${name} (${members})`
  const label = reaction === 'emoji' ? emoji : reaction
  const what = [...(text ? [JSON.stringify(text)] : []), ...(files ?? []).map(file => JSON.stringify(file.name))].join(' and ')
  const quietly = kind === 'read' && provider.readsPrivately(action)
  const sender = !quietly && provider.unusualSender?.(action)
  const from = sender ? `, from ${bare(sender)}` : ''
  const ask = {
    tapback: remove ? `Remove ${label} from ${quoted} in the chat with ${who}` : `React with ${label} to ${quoted} in the chat with ${who}`,
    read: `Mark the chat with ${who} as read ${quietly ? 'on your own devices only' : 'and send a read receipt that they can see'}`,
    typing: stop ? `Stop showing ${who} that a reply is being typed` : `Show ${who} that a reply is being typed`
  }[kind] ?? `Send ${what} to ${who}${service === 'sms' ? ' by SMS' : ''}${quoted ? `, as a reply to ${quoted}` : ''}`
  return printable(`${ask}${from}?`).replace(/[\r\n\t]+/g, ' ')
}

async function main() {
  const { values: v, positionals } = parseArgs({ args, options, allowPositionals: true })
  const [command, ...rest] = modern(positionals, v)
  currentCommand = command
  if (v.version || command === 'version') {
    const info = versionInfo()
    return console.log(json ? JSON.stringify(info) : ['freebubbles', info.version, info.commit].filter(Boolean).join(' '))
  }
  if (v.help || !command || command === 'help') return console.log(await help(command === 'help' ? rest[0] : command))
  const { check, importArchive, importContacts, importImsg, importMessagesDB } = await import('./data.js')
  check(!Object.hasOwn(replaced, command), 'replaced', `This is now freebubbles ${replaced[command]}.`)
  check(process.platform !== 'win32', 'unsupported_platform', 'Use freebubbles inside Ubuntu on WSL2, not native Windows.')
  const { openProvider } = await import('./provider.js')
  const { configured, sessionPath } = await import('./engine.js')
  const { tools, invoke, longestWait, parseInput } = await import('./tools.js')
  const { sendNow } = await import('./send.js')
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
    return print(await setup(v, { json, track: opened => { provider = opened; return opened } }))
  }
  const tool = tools.find(t => t.command === command)
  async function toolInput() {
    const names = tool.args ?? []
    const extra = { wait: ['follow'], send: ['remote'] }[command] ?? []
    const known = [...Object.keys(tool.schema.shape), ...extra]
    const inputName = key => key === 'file' ? 'files' : key.replace('-', '_')
    if (rest.length > names.length || !fields.every(key => known.includes(inputName(key)) && !names.includes(inputName(key)))) {
      const { usage } = await import('./help.js')
      check(false, 'usage', `Use ${(await usage(tool)).line}. Quote text that has spaces.`)
    }
    const input = Object.fromEntries(rest.map((value, i) => [names[i], value]))
    for (const key of fields) {
      if (!extra.includes(key)) input[inputName(key)] = numbers.includes(key) ? parseNumberOption(v[key]) : v[key]
    }
    if (input.files) input.files = input.files.map(path => resolve(path))
    if (input.out && !isAbsolute(input.out)) input.out = `${process.cwd()}/${input.out}`
    parseInput(tool, input, true)
    return input
  }
  if (command === 'send' && v.remote !== undefined) {
    check(!v.mode, 'usage', 'Use --remote without --mode.')
    mode = 'live'
    const input = await toolInput()
    const { sendRemote } = await import('./send-remote.js')
    return print(await sendRemote(v.remote, process.env.FREEBUBBLES_KEY?.trim(), input))
  }
  provider = openProvider(mode)
  const db = provider.db
  const { engine } = provider
  const answer = (item, yes) => yes ? sendNow({ provider }, item) : provider.decide(item, false)
  async function connect() {
    if (!engine) return
    await provider.connect()
    if (['wait', 'serve', 'remote'].includes(command)) await engine.share(provider.handles)
    if (command === 'serve' && engine.child) receive()
  }
  async function viewer() {
    const { People } = await import('./people.js')
    const { messageView } = await import('./view.js')
    return messages => provider.snapshot(() => {
      const people = new People(db, [], { few: true })
      return messages.map(message => messageView(message, people))
    })
  }
  async function receive(stop) {
    const { runOnMessage } = await import('./on-message.js')
    const running = runOnMessage(provider, { view: await viewer(), stop }).catch(() => {})
    const { followHistory } = await import('./setup.js')
    provider.repairContacts().catch(() => {}).then(() => followHistory(provider)).catch(() => {})
    return running
  }
  if (command === 'contacts' && (v.auto || v['no-auto'])) {
    expect(0, ['auto', 'no-auto'])
    check(fields.length === 1, 'usage', 'Choose --auto or --no-auto.')
    check(engine, 'unsupported_action', 'Run freebubbles setup first. Names refresh only with a live connection.')
    const { startContactRefresh, stopContactRefresh } = await import('./setup.js')
    if (v['no-auto']) return print(await stopContactRefresh(provider))
    await requireOwner()
    return print(await startContactRefresh(provider, connect))
  }
  if (command === 'on-message') {
    expect(rest.length, rest.length ? [] : ['off', 'missed', 'done'])
    check(fields.length <= 1, 'usage', 'Choose one of --off, --missed or --done.')
    check(engine, 'unsupported_action', 'Run freebubbles setup first. The service runs this command for live messages.')
    const { clearOnMessage, forgetMissed, setOnMessage, showMissed, showOnMessage } = await import('./on-message.js')
    const waiting = after => provider.arrivals({ after, limit: -1 }).messages
    if (v.off) return print(clearOnMessage(db, waiting))
    if (v.missed) return print(showMissed(provider, await viewer()))
    if (v.done !== undefined) return print(forgetMissed(db, parseNumberOption(v.done)))
    if (!rest.length) return print(showOnMessage(db))
    await requireOwner()
    return print(setOnMessage(db, rest, waiting))
  }
  if (command === 'history') {
    expect(1, rest[0] === 'import' ? ['attachments', 'since'] : [])
    check(['unlock', 'import'].includes(rest[0]), 'usage', 'Use freebubbles history import, or freebubbles read CHAT for one chat.')
    check(engine, 'unsupported_action', 'Run freebubbles setup first. Old messages come from a live session.')
    const since = v.since === undefined ? undefined : new Date(v.since)
    check(since === undefined || !Number.isNaN(since.getTime()), 'usage', 'Use --since with a date such as 2024-01-31.')
    const { historyChoice, saveHistory, unlockHistory } = await import('./setup.js')
    if (rest[0] === 'unlock') {
      await requireOwner()
      await connect()
      await unlockHistory(engine)
      saveHistory('wanted')
      return print({ unlocked: true, passcode_file: join(sessionPath(), 'keychain-passcode'), next: 'Run freebubbles history import to download Messages in iCloud.' })
    }
    const { finish } = historyChoice()
    await connect()
    const imported = await provider.syncHistory({ since: since?.toISOString(), attachments: Boolean(v.attachments) })
    finish('imported')
    return print({ ...provider.status(), ...imported })
  }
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
    const input = await toolInput()
    const settings = () => ({ local: true, access: () => readAccess(provider.storage) })
    if (engine && !v.follow && (tool.engine || (tool.receives && input.timeout !== 0))) await connect()
    if (!v.follow) {
      const result = await invoke(provider, tool, input, settings())
      if (command === 'status' && provider.writable) result.remote = await (await import('./remote.js')).remoteHealth(provider)
      if (result.state !== 'needs_approval' || json || !process.stdin.isTTY || !process.stdout.isTTY) return print(result)
      const item = provider.proposal(result.request_id)
      const yes = await askYes(`Only the owner may answer. ${await question(provider, item)}`)
      check(yes !== undefined, 'cancelled', 'Nothing was sent. It still waits for your answer.')
      await answer(item, yes)
      return print(await invoke(provider, tools.find(t => t.command === 'request'), { request_id: item.id }, settings()))
    }
    let quiet = false
    if (v.mode === 'live' && json && !rest.length && fields.length === 1 && process.env.FREEBUBBLES_QUIET_RECEIVER === '1') {
      delete process.env.FREEBUBBLES_QUIET_RECEIVER
      const stdout = fstatSync(1)
      quiet = stdout.isCharacterDevice() && stdout.rdev === statSync('/dev/null').rdev
    }
    if (!quiet) {
      process.stdout.on('error', error => {
        if (error.code !== 'EPIPE') throw error
        provider.engine?.close()
        process.exit(0)
      })
      if (!json && process.stdout.isTTY) console.error('Waiting for messages. Press Ctrl+C to stop.')
      input.after ??= provider.latest()
    }
    if (engine) {
      const { followRemote } = await import('./remote.js')
      followRemote(provider)
      const stopping = new AbortController()
      let running
      for (const name of ['SIGINT', 'SIGTERM']) process.on(name, async () => {
        stopping.abort()
        await Promise.race([running, sleep(60000)])
        await provider.end()
        process.exit(0)
      })
      const online = provider.stayOnline({ owner: true, onOwner: () => { running = receive(stopping.signal) }, onProblem: error => console.error(error.message) })
      if (quiet) return online
    }
    for (;;) {
      const result = await invoke(provider, tool, { ...input, timeout: longestWait }, settings())
      input.after = result.cursor
      if (result.messages.length && !print(result)) await once(process.stdout, 'drain')
    }
  }
  if (command === 'doctor') {
    expect(0)
    const { wsl2 } = await import('./maintenance.js')
    const database = db.prepare('PRAGMA quick_check(1)').get().quick_check
    check(database === 'ok', 'database_check_failed', 'The local store failed SQLite quick_check. Preserve it and check your backups.')
    await connect()
    return print({ ...versionInfo(), ...provider.status(), ...await provider.keychain?.(), ...await provider.sms?.(), node: process.version, platform: process.platform,
      arch: process.arch, wsl2, headless: !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY, database,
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
  if (['approve', 'deny'].includes(command)) {
    expect(command === 'approve' && !rest.length ? 0 : 1)
    check(provider.writable, 'demo_required', 'Use demo or live mode for this command.')
    const items = rest.length ? [provider.proposal(rest[0])] : provider.waiting()
    check(items.every(item => item.state === 'pending'), 'not_pending', 'Request expired or already reviewed.')
    await requireOwner()
    if (!items.length) return console.log('Nothing is waiting for you.')
    let connecting
    let left = 0
    for (const item of items) {
      const yes = command === 'deny' ? false : await askYes(await question(provider, item))
      if (yes === undefined) {
        left++
        continue
      }
      if (yes) await (connecting ??= connect())
      await answer(item, yes)
      print(await invoke(provider, tools.find(t => t.command === 'request'), { request_id: item.id }, { local: true }))
    }
    return check(!left, 'cancelled', 'Nothing was sent. It still waits for your answer.')
  }
  if (command === 'remote') {
    const { remote } = await import('./remote.js')
    return remote(rest, fields, provider, { ...v, json }, { print, connect })
  }
  check(['serve', 'client-config', 'probe'].includes(command), 'usage', `Unknown command: ${command}. Run freebubbles help.`)
  expect(0, ['port', 'allow-write', ...({ probe: ['modern'], 'client-config': ['output'] }[command] ?? [])])
  const { runNetwork } = await import('./server.js')
  await runNetwork(command, provider, v, print, connect)
}

main().catch(async error => {
  const problem = String(error.code).startsWith('ERR_PARSE_ARGS') ? { code: 'usage', message: 'Unknown or incomplete option. Run freebubbles help COMMAND. Put -- before text that starts with a dash.' } :
    error.code === 'ERR_MODULE_NOT_FOUND' ? { code: 'missing_dependencies', message: 'Install the trusted lockfile with npm ci --ignore-scripts --no-audit --no-fund.' } :
    (await import('./tools.js')).failure(error)
  if (currentCommand === 'mcp') console.error(problem.message)
  else {
    const status = currentCommand === 'status'
    const { catchUp, nextStep } = (status || problem.code === 'not_signed_in') && mode === 'live' ? await import('./setup.js') : {}
    const known = ['status', 'wait'].includes(currentCommand) && provider?.outage?.()
    print({ error: problem, ...(known?.code === problem.code && { problem_since: known.since }), ...(status && provider && catchUp?.(provider)), ...nextStep?.({ error }) })
  }
  process.exitCode = 1
}).finally(() => provider?.engine?.close())

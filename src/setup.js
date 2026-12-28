import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { homedir, hostname } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { accessChoices, accessChosen, readAccess, saveAccess } from './access.js'
import { connect, installedClients } from './connect.js'
import { accountName, check, dataPath, directory, Problem, processLock } from './data.js'
import { configured, engineReady, install, problem, saveSession, sessionPath } from './engine.js'
import { hasSetsid, keepRunning, manageService, restartService, stopService } from './maintenance.js'
import { printable } from './output.js'
import { askHidden, askLine } from './prompt.js'
import { importRunning, OpenBubbles, receiverRunning, waitForInterval } from './provider.js'

const macCommand = 'curl -fsSL https://raw.githubusercontent.com/whyyagswhy/freebubbles/main/install.sh | bash -s -- mac-code'
const live = 'openbubbles'
const codePath = state => join(state, 'activation-code')
const signedIn = state => existsSync(join(state, 'account.plist'))

export function self() {
  const found = (process.env.PATH ?? '').split(delimiter).some(dir => dir && existsSync(join(dir, 'freebubbles')))
  const link = join(homedir(), '.local/bin/freebubbles')
  return found || !existsSync(link) ? 'freebubbles' : link
}

function receiver() {
  try {
    const found = manageService('status')
    return found.other_store ? { unavailable: true, other_store: true } : found
  } catch {
    return { unavailable: true }
  }
}

const historyPath = () => join(dataPath(live), 'history')

function oldMessages() {
  try { return readFileSync(historyPath(), 'utf8').trim() } catch { return undefined }
}

const historySaved = () => statSync(historyPath(), { bigint: true, throwIfNoEntry: false })?.mtimeNs

// An import takes this when it starts. The owner can choose again in another process before it ends, and then finish keeps that choice.
export function historyChoice() {
  const before = historySaved()
  const choice = oldMessages()
  const chosenSince = () => historySaved() !== before && ['wanted', 'skipped'].includes(oldMessages())
  return { choice, finish: result => { saveHistory(result, chosenSince) } }
}

export function saveHistory(choice, keep) {
  const lock = processLock('history.lock', 5000)
  check(lock, 'history_busy', 'Another freebubbles command is saving this choice. Try again.')
  try {
    if (!keep?.()) writeFileSync(historyPath(), choice + '\n', { mode: 0o600 })
    return historyChoice()
  } finally {
    lock.close()
  }
}

// Imports old messages, and then what Apple did not deliver live, such as messages sent while this machine was off.
export async function followHistory(provider) {
  const wait = ms => sleep(ms, undefined, { ref: false })
  for (let pause = 60000, retry = pause; !provider.ended;) {
    try {
      await provider.online()
    } catch {
      await wait(pause = 60000)
      continue
    }
    const { engine } = provider
    const { choice, finish } = historyChoice()
    let synced = false, waited = 0
    try {
      if (['wanted', 'imported'].includes(choice)) {
        await provider.syncHistory({ changes: choice === 'imported', patience: choice === 'wanted' ? 420000 : 0 })
        synced = true
        if (choice === 'wanted') finish('imported')
      }
    } catch (error) {
      if (choice === 'wanted' && error.code === 'history_empty') finish('empty')
      waited = error.waited ?? 0
    }
    try { await provider.refreshContacts() } catch {}
    // The time spent on asking again for a page counts, so it never puts the next attempt off.
    for (; waited >= retry; retry = Math.min(retry * 2, 3600000)) waited -= retry
    if (synced) await waitForInterval(pause, engine.closeSignal)
    else await wait(retry - waited)
    pause = !synced || engine.failure ? 60000 : Math.min(pause * 2, 3600000)
    retry = synced ? 60000 : Math.min(retry * 2, 3600000)
  }
}

// The loop above catches up at least once an hour. An import that takes longer still holds its lock.
const staleMs = 3 * 3600000

// `imported` only says that old messages came once. This says whether what Apple did not deliver live since then came too.
export function catchUp(provider, { always = true } = {}) {
  const choice = provider.mode === 'live' && oldMessages()
  if (!['wanted', 'imported'].includes(choice)) return {}
  const { last, failing_since } = provider.db.prepare('SELECT last, failing_since FROM catch_up').get() ?? {}
  if (choice === 'wanted' && !failing_since) return {}
  const catch_up = failing_since ? 'failed' : importRunning() ? 'running' : !last ? 'waiting' : Date.now() - Date.parse(last) > staleMs ? 'stale' : 'done'
  const missing = ['failed', 'stale'].includes(catch_up)
  if (!always && !missing) return {}
  return { catch_up, last_catch_up: last, catch_up_failing_since: failing_since,
    ...(missing && { catch_up_next: `Messages that did not arrive live, such as those from while this machine was offline, can be missing.${failing_since ? ' The background service tries again by itself.' : ''}` }) }
}

// Whether a catch-up can still bring what was sent during an outage. If they fail, or old messages are locked or skipped, nobody can tell.
export const catchesUp = provider => ['waiting', 'running', 'done'].includes(catchUp(provider).catch_up)

const place = () => `On ${hostname()}, as the user ${accountName() ?? `with ID ${process.getuid()}, which has no account name there`}, run:`

function signInMessage(run, state) {
  const code = existsSync(codePath(state))
  const mac = `On a Mac, open Terminal and run:
   ${macCommand}
   It copies a private code for step 2. Use a real Mac, not a virtual machine. You need it only this once. Apple will see this Linux machine as that Mac.
   To move the code, connect from the Mac to this machine with ssh and paste it there, or use a password manager.`
  const linux = `${place()}
   ${run} setup
   If it asks what your agent may do, type send (read, and send without asking you), ask (read, and send after you approve each text in a terminal) or read (only read).
   Enter ${code ? 'your' : 'the code from the Mac, then your'} Apple ID, password and the six-digit code Apple shows on your other device.
   It may ask for the passcode of one of your Apple devices, to open old messages. Press Enter to go without them.`
  return `To connect iMessage, ${code ? 'one step is' : 'two steps are'} left. Use your own terminal, and never put a code, password or passcode in a chat.

${(code ? [linux] : [mac, linux]).map((step, i) => `${i + 1}. ${step}`).join('\n')}

If setup stops, run it again. It continues from there. This Linux machine has to stay on.`
}

export const offlineStep = 'If this lasts longer than a few minutes, check the network of this machine. A new setup is not needed.'

// What to do if nothing receives messages after this command.
function startReceiving({ unavailable, active, other_store }, run, owner) {
  if (unavailable ? receiverRunning() : active) return
  const why = other_store ? 'The background service of this user receives for another store' : 'This machine has no systemd user service'
  if (unavailable && !hasSetsid()) {
    const start = `${run} wait --follow --json >/dev/null`
    const step = `${why}, so no messages arrive in the background. Run this in a separate terminal and keep that terminal open. Messages stop when the command exits.`
    return owner ? `${step} Once it starts, tell your agent that setup is done.\n\n  ${start}` : `${step}\n  ${start}`
  }
  const start = `setsid ${run} wait --follow --json >/dev/null 2>&1 &`
  if (!owner) return unavailable ? `${why}, so no messages arrive in the background. Run this now, and again after each restart of the machine: ${start}` :
    `Run ${run} setup --json. It starts the background service.`
  return `No new messages arrive yet. ${unavailable ? `${why}.
Run this now, and again after each restart of the machine:

  ${start}
` : `The background service is not running. Run ${run} setup again to start it.`}
Then tell your agent that setup is done.`
}

export function nextStep({ connected, keychain, history, provider, error, owner } = {}) {
  const run = self()
  const state = sessionPath()
  const service = connected && receiver()
  const start = service && startReceiving(service, run, owner)
  const send = message => ({ tell_owner: message, next: owner ? start || 'One step is left, below. Then tell your agent that setup is done.' : `${connected ? 'This machine is signed in to iMessage. ' : ''}Send the owner the tell_owner message, word for word, and wait for the answer. Then run ${run} status.` })
  if (!connected && !signedIn(state)) return send(signInMessage(run, state))
  if (!connected && ['not_signed_in', 'signed_out'].includes(error?.code)) {
    const { tell_owner, next } = send(signInMessage(run, state))
    return { tell_owner, next: `Check that this machine is online, then run ${run} status again. If it still says so, Apple ended the sign-in. ${next}` }
  }
  if (error?.code === 'offline') return { next: offlineStep }
  if (!connected && !configured()) return { next: `Run ${run} setup --json. It continues where setup stopped.` }
  if (!connected) return { next: `Wait a minute, then run ${run} status again. If it still fails, run ${run} setup --json.` }

  const choice = oldMessages()
  const old = history === 'unlocked' ? provider && importRunning() ? { history: 'importing' } : {
    wanted: { history: 'waiting', history_next: start ? 'Old messages import once this machine receives messages.' : 'The background service imports old messages by itself.' },
    imported: { history: 'imported' },
    skipped: { history: 'skipped' },
    empty: { history: 'empty', history_next: `iCloud has no messages. Turn on Messages in iCloud on the iPhone, then run ${run} history import.` }
  }[choice] ?? { history_next: `To add older messages from iCloud, run ${run} history import.` } :
    history === 'locked' && choice === 'skipped' ? { history: 'skipped', history_next: `Messages from while this machine was offline can be missing. To add them and old messages, the owner runs ${run} history unlock.` } : {}

  if (start && !owner) return { ...old, next: start }
  if (keychain === 'needs_unlock' && choice === 'wanted') {
    return { ...old, history_next: undefined, ...send(`Old messages are still locked, and messages from while this machine is offline can be missing. ${place()}\n   ${run} setup\nIt asks for the passcode that unlocks one of your Apple devices. Press Enter there if you do not want old messages.`) }
  }
  if (service.linger === false) {
    return { ...old, ...send(`Messages stop when you log out of ${hostname()}. To keep them coming, someone who may use sudo runs there:\n   sudo loginctl enable-linger ${accountName()}`) }
  }
  return { ...old, next: owner ? start || 'Tell your agent that setup is done.' : `Ready. Try ${run} chats.` }
}

const sms = 'Apple wants to verify by SMS, which this sign-in cannot start. Check your trusted numbers at account.apple.com.'
const retries = {
  invalid_code: { forget: 'activation', say: `That activation code did not work. Run ${macCommand} on the Mac again and paste the whole code.` },
  auth_error: { forget: 'login', say: 'Apple did not accept that Apple ID and password. Try them again.' },
  bad_code: { say: 'That six-digit code did not work. Asking Apple for a new one.' },
  not_enrolling: { say: 'The sign-in session ended. Starting it again.' },
  register_error: { pause: true, say: 'Apple accepted the sign-in, but registering with iMessage failed.' },
  session_error: { pause: true, say: 'Apple accepted the sign-in, but the messaging session did not start.' },
  icloud_error: { pause: true, say: 'Could not reach iCloud.' },
  engine_error: { pause: true, say: 'Could not reach Apple.' }
}
const stops = {
  needs_sms: sms,
  needs_2fa: sms,
  needs_extra: 'Apple wants one more step on this account. Finish it at account.apple.com.',
  needs_support: 'Apple needs attention on this account at account.apple.com.'
}

async function signIn(client, answers) {
  console.log('Signing in to Apple. This can take two minutes. It also joins iCloud Keychain, which holds the key to your old messages.')
  let result = await client.enroll(answers.activation, answers.email, answers.password)
  while (result?.state === 'needs_code' || result?.state === 'needs_sms_code') {
    const source = result.state === 'needs_sms_code' ? 'SMS' : 'your Apple devices'
    const code = await askHidden(`6-digit code from ${source} (hidden): `)
    console.log('Checking the code and registering with iMessage. This can take two minutes.')
    result = await client.enrollCode(code)
  }
  if (result?.state !== 'done') throw Object.assign(new Error('Sign-in did not finish.'), { enrollment: result?.state })
  return result
}

async function release(provider) {
  const { child } = provider.engine
  const exited = child && child.exitCode === null && child.signalCode === null && once(child, 'exit')
  provider.engine.close()
  await exited
  provider.db.close()
}

function savedCode(state) {
  try { return readFileSync(codePath(state), 'utf8').trim() } catch { return '' }
}

async function askCode() {
  console.log(`\nOn your Mac, open Terminal and run this. It copies a long code.\n\n  ${macCommand}\n\nThe code stays hidden here. Paste it and press Enter.`)
  return (await askHidden('Paste the activation code from your Mac: ')).trim()
}

async function enroll(state, ready, track) {
  if (!oldMessages()) saveHistory('wanted')
  const answers = { activation: savedCode(state) }
  if (answers.activation) console.log('Using the activation code you pasted earlier.')
  for (let attempt = 1; ; attempt++) {
    while (!answers.activation.startsWith('T0FC')) {
      if (answers.activation) console.log('That is not the whole code. It starts with T0FC.')
      answers.activation = await askCode()
      check(answers.activation, 'cancelled', 'Nothing changed. Run freebubbles setup again when you have the code.')
      if (answers.activation.startsWith('T0FC')) console.log('Code received.')
    }
    writeFileSync(codePath(state), answers.activation + '\n', { mode: 0o600 })
    if (!answers.password) {
      answers.email = await askLine('Apple ID email: ')
      answers.password = await askHidden('Apple ID password (hidden): ')
    }
    await ready()
    const provider = track(new OpenBubbles())
    try {
      let result
      await provider.connect(state, async client => { result = await signIn(client, answers) })
      saveSession(state)
      return provider
    } catch (error) {
      await release(provider)
      if (!('enrollment' in error)) throw error
      const retry = retries[error.enrollment]
      if (retry?.forget === 'activation') rmSync(codePath(state), { force: true })
      check(retry && attempt < 3, 'enroll_failed',
        `${retry?.say ?? stops[error.enrollment] ?? 'Sign-in did not finish.'} Then run freebubbles setup again. It continues from here.`)
      console.log(retry.say)
      if (retry.forget === 'activation') answers.activation = ''
      if (retry.forget === 'login') answers.password = ''
      if (retry.pause) await askLine('Wait a minute, then press Enter to try again: ')
    }
  }
}

async function chooseAccess() {
  console.log(`
What access should your agent have on this machine?
  send  Read and send without asking
  ask   Read and ask before each write. Approve in your terminal with freebubbles approve.
  read  Read only
This choice also covers reactions, typing, and marking chats as read. In a one-to-one iMessage chat, that sends a read receipt that the other person can see.`)
  for (;;) {
    const answer = (await askLine('Type send, ask or read. Enter means ask: ')).toLowerCase() || 'ask'
    if (Object.hasOwn(accessChoices, answer)) return saveAccess(live, answer)
    console.log('That is not an access choice.')
  }
}

export async function unlockHistory(engine) {
  const status = await engine.call('keychain-status')
  if (!status?.available) throw problem('keychain_unavailable')
  if (status.joined) return
  const { devices } = await engine.call('clique-bottles')
  if (!devices?.length) throw problem('no_trusted_devices')
  const label = value => printable(String(value ?? '').replace(/\s+/g, ' ').trim())
  console.log('Trusted devices on this Apple Account:')
  devices.forEach((device, i) => console.log(`  ${i + 1}. ${label(device.name)} (${label(device.model)})`))
  const choice = devices.length === 1 ? 1 : Number(await askLine('Device number, Enter means 1: ') || 1)
  const device = devices[choice - 1]
  if (!device) throw problem('unknown_device')
  const passcode = await askHidden(`Passcode for ${label(device.name)} (hidden): `)
  check(passcode, 'cancelled', 'Nothing changed.')
  check(!device.digits || (passcode.length === device.digits && /^\d+$/.test(passcode)), 'invalid_passcode',
    `Enter the ${device.digits}-digit passcode of ${label(device.name)}. Nothing was sent.`)
  await engine.call('clique-join', { index: device.index, device: device.name, passcode })
}

const again = ['wrong_passcode', 'invalid_passcode', 'unknown_device']

async function openHistory({ engine }) {
  console.log('\nOld messages in iCloud are locked. The passcode that unlocks one of your Apple devices opens them. Press Enter at the passcode to go without.')
  for (let attempt = 1; ; attempt++) {
    try {
      await unlockHistory(engine)
      return saveHistory('wanted')
    } catch (error) {
      if (error.interrupted) throw error
      if (error.code === 'cancelled') return saveHistory('skipped')
      if (engine.failure || !(error instanceof Problem)) throw error
      console.log(error.message)
      if (attempt === 2 || !again.includes(error.code)) return
    }
  }
}

function addToAgents() {
  const added = []
  const problems = []
  for (const id of installedClients()) {
    try {
      connect([id])
      added.push(id)
    } catch (error) {
      if (!(error instanceof Problem)) throw error
      problems.push(error.message)
    }
  }
  return [added.length ? `Added to ${added.join(', ')}. The tools appear in the next session. The shell commands work now.` :
    `The shell commands work now. Any MCP client can run "${self()} mcp".`, ...problems].join(' ')
}

function startService(interactive) {
  const { unavailable, active, other_store } = receiver()
  if (other_store) return 'The background service of this user already receives for another store, so it was left alone.'
  if (unavailable) return
  try {
    manageService('install')
    if (active) restartService()
    keepRunning(interactive)
  } catch (error) {
    if (!(error instanceof Problem)) throw error
    return `The background service did not start. ${error.message}`
  }
}

// Reads the names from iCloud at once, so the owner sees that it works. The loop above does the later ones.
export async function startContactRefresh(provider, connect) {
  await provider.setContactRefresh(true)
  let first
  try {
    await connect()
    const imported = await provider.syncContacts({ daily: true })
    first = imported ? `${entries(imported)} imported now.` : 'iCloud returned no names now, so the names on this machine stay.'
  } catch (error) {
    if (error.code === 'refresh_stopped') return refreshStopped
    first = `The first refresh failed, so the names on this machine stay. ${error instanceof Problem ? error.message : 'iCloud sent an answer that freebubbles cannot read.'} The next try is in a few hours.`
  }
  return { ...provider.contactRefreshFields(), message: `freebubbles now reads the names, phone numbers and emails in your iCloud Contacts about once a day. ${first}`,
    next: `${receiverRunning() ? '' : 'Nothing receives messages on this machine right now, so nothing refreshes the names either. freebubbles status says how to start it. '}To stop the refresh: freebubbles contacts --no-auto` }
}

export async function stopContactRefresh(provider) {
  await provider.setContactRefresh(false)
  return refreshStopped
}

const refreshStopped = { contact_refresh: 'off', message: 'freebubbles no longer reads your iCloud Contacts by itself. The names on this machine stay.' }

const entries = count => `${count} contact ${count === 1 ? 'entry' : 'entries'}`

export async function setup(v, { json, track }) {
  const path = v.state ?? sessionPath()
  const interactive = Boolean(process.stdin.isTTY) && !json
  const enrolled = signedIn(path)
  check(!v.access || interactive, 'owner_required', 'Only the owner chooses the send access. Ask the owner to run this command in a private terminal.')
  check(!v.access || Object.hasOwn(accessChoices, v.access), 'usage', 'Use --access send, ask or read.')
  if (process.platform === 'darwin' && !enrolled) {
    return { next: `freebubbles connects on Linux. On this Mac, run ${macCommand}, then run freebubbles setup on Linux.` }
  }
  if (v.access) saveAccess(live, v.access)
  let saved = (v.history || v['no-history']) && saveHistory(v.history ? 'wanted' : 'skipped')
  if (v['no-contacts'] && configured()) {
    const store = new OpenBubbles()
    await store.setContactRefresh(false)
    store.db.close()
  }
  mkdirSync(path, { recursive: true, mode: 0o700 })
  if (!engineReady()) console.error('Downloading the messaging engine (about 230 MB). This happens once.')
  const download = install(path, { allowEmpty: !enrolled })
  download.catch(() => {})
  if (!enrolled && !interactive) {
    await download
    return { connected: false, tools: addToAgents(), ...nextStep() }
  }
  if (interactive && !accessChosen(live)) await chooseAccess()
  const ready = async () => {
    if (!engineReady()) console.error('Waiting for the engine download to finish.')
    return download
  }
  let provider
  if (enrolled) {
    const state = await ready()
    provider = track(new OpenBubbles())
    try {
      await provider.connect(state)
      saveSession(state)
      if (provider.engine.problem === 'signed_out') throw problem('signed_out')
    } catch (error) {
      if (!interactive || !['not_signed_in', 'restore_failed', 'signed_out'].includes(error.code)) throw error
      await release(provider)
      provider = undefined
      console.log('The saved sign-in did not connect. If this machine is offline, press Ctrl+C and fix that first. Otherwise sign in again.')
    }
  }
  let paused = false
  if (!provider) {
    const { installed, active } = receiver()
    paused = active
    try {
      provider = await enroll(path, () => {
        if (installed) stopService()
        return ready()
      }, track)
    } catch (error) {
      if (active) restartService()
      throw error
    }
  }
  let keychain = await provider.keychain()
  if (interactive && keychain.keychain === 'needs_unlock' && !['skipped', 'imported'].includes(oldMessages())) {
    try {
      saved = await openHistory(provider) ?? saved
    } catch (error) {
      if (!error.interrupted) throw error
      await release(provider)
      if (paused) restartService()
      throw error
    }
    keychain = await provider.keychain()
  }
  let imported_contacts = 0
  let contactStatus = 'skipped'
  const known = provider.db.prepare('SELECT 1 FROM contacts WHERE name <> handle LIMIT 1').get()
  if (v.contacts || (interactive && !v['no-contacts'] && !known)) {
    try {
      imported_contacts = await provider.syncContacts({ clear: Boolean(v.contacts) })
      contactStatus = imported_contacts ? 'imported' : 'empty'
    } catch (error) {
      if (v.contacts || provider.engine.failure) throw error
      contactStatus = 'failed'
    }
  }
  const contactMessages = {
    skipped: 'not attempted.',
    empty: 'iCloud returned no contact names.',
    failed: 'could not import contact names.',
    imported: `${entries(imported_contacts)} imported. ${provider.contactRefresh().auto ? 'They refresh about once a day.' : 'To refresh them every day, run freebubbles contacts --auto in a terminal.'}`
  }
  const contactsMissing = contactStatus !== 'imported' && (!known || contactStatus === 'empty')
  const contact_import = { status: contactStatus, message: contactMessages[contactStatus] + (contactsMissing
    ? ' Use an exact chat ID from freebubbles chats to read or reply with your current access. Use freebubbles contacts NAME to check the local list. Check iCloud Contacts for the same Apple Account before refreshing; a refresh replaces local contacts.'
    : '') }
  let imported = {}
  if (v.history && !(interactive && keychain.history === 'locked')) {
    imported = await provider.syncHistory()
    saved.finish('imported')
  }
  const status = { ...provider.status(), ...await provider.sms() }
  await release(provider)
  const trouble = startService(interactive)
  const left = nextStep({ connected: true, ...keychain, owner: interactive })
  return { ...status, ...keychain, imported_contacts, contact_import, ...imported, access: readAccess(live), tools: addToAgents(),
    ...(trouble && { problem: trouble }), ...left }
}

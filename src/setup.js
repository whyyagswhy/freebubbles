import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { homedir, userInfo } from 'node:os'
import { delimiter, join } from 'node:path'
import { accessChoices, accessChosen, readAccess, saveAccess } from './access.js'
import { check, dataPath, directory, Problem } from './data.js'
import { configured, engineReady, install, keychainFields, safeReason, saveSession, sessionPath } from './engine.js'
import { keepRunning, manageService } from './maintenance.js'
import { askHidden, askLine } from './prompt.js'
import { OpenBubbles } from './provider.js'

const macCommand = 'curl -fsSL https://raw.githubusercontent.com/whyyagswhy/freebubbles/main/install.sh | bash -s -- mac-code'
const npxCommand = 'npx -y freebubbles mac-code'
const live = 'openbubbles'
const needs = [
  'A real Mac for one command. It can stay off afterwards.',
  'This Linux box, left on so messages keep arriving.',
  'The Apple ID email and password.',
  'A trusted Apple device nearby for the six-digit code.'
]
const codePath = state => join(state, 'activation-code')
const user = () => `as user ${userInfo().username}`
const signedIn = state => existsSync(join(state, 'account.plist'))

function self() {
  const found = (process.env.PATH ?? '').split(delimiter).some(dir => dir && existsSync(join(dir, 'freebubbles')))
  const link = join(homedir(), '.local/bin/freebubbles')
  return found || !existsSync(link) ? 'freebubbles' : link
}

function receiver() {
  try { return manageService('status') } catch { return { unavailable: true } }
}

const skipPath = () => join(dataPath(live), 'history-skipped')

export function skipHistory(skip) {
  if (skip) writeFileSync(join(directory(live), 'history-skipped'), '', { mode: 0o600 })
  else rmSync(skipPath(), { force: true })
  return { history: skip ? 'skipped' : 'wanted' }
}

function hasOldMessages(db) {
  const since = statSync(join(dataPath(live), 'session.json')).mtimeMs - 86400000
  return Boolean(db.prepare('SELECT 1 FROM messages WHERE time < ? LIMIT 1').get(new Date(since).toISOString()))
}

export function onboarding({ connected, history, db }) {
  const command = self()
  const owner_todo = []
  const state = sessionPath()
  if (!connected) {
    if (!signedIn(state) && !existsSync(codePath(state))) {
      owner_todo.push({ run: macCommand, or: npxCommand, where: 'Terminal on a Mac, once', why: 'Prints the activation code that setup asks for. Leaves nothing on the Mac.' })
    }
    const chosen = accessChosen(live)
    owner_todo.push({
      run: `${command} setup --access ${chosen ? readAccess(live) : 'CHOICE'}`, where: `private terminal on this Linux box, ${user()}`,
      why: 'Signs in to Apple. Asks for the Apple ID, password and a six-digit code from a trusted Apple device.'
    })
    const ask_owner = chosen ? undefined : {
      question: 'Can I send texts without asking you each time?',
      answers: { 'Send freely': 'send', 'Ask each time': 'ask', 'Read only': 'read' },
      then: 'Ask first, never choose for the owner. Then put the answer in place of CHOICE (--access read|ask|send).'
    }
    return { needs, ask_owner, owner_todo, next: engineReady() ?
      `${ask_owner ? 'Ask the owner the ask_owner question. Then ask' : 'Ask'} the owner to do owner_todo in order. Then run ${command} status.` : `${command} setup --json` }
  }
  const service = receiver()
  const skipped = existsSync(skipPath())
  if (history === 'locked' && !skipped) {
    owner_todo.push({ run: `${command} history unlock`, where: `private terminal on this Linux box, ${user()}`, why: 'Unlocks old messages. Asks for the passcode of one Apple device. If the owner does not want old messages, run ' + `${command} history skip.` })
  }
  if (service.active && service.linger === false) {
    owner_todo.push({ run: `sudo loginctl enable-linger ${userInfo().username}`, where: 'terminal on this Linux box', why: 'Keeps messages arriving after a logout or restart.' })
  }
  const next = !service.unavailable && !service.active ? `${command} service install` :
    history === 'unlocked' && !skipped && db && !hasOldMessages(db) ? `${command} history import` :
      owner_todo.length ? `Ask the owner to run: ${owner_todo[0].run}` : `${command} chats`
  return { owner_todo, next, ...(skipped && { history: 'skipped', history_next: undefined }) }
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
  console.log('After sign-in, freebubbles joins this box to iCloud Keychain, so it can read Messages in iCloud.')
  console.log('Signing in to Apple. This can take two minutes.')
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

function explainKeychain(result, state) {
  const reason = safeReason(result.keychain_reason)
  const lines = {
    joined: `This box joined iCloud Keychain. Its new device passcode is in ${join(state, 'keychain-passcode')} (owner-only). Keep it private, like any device passcode.`,
    needs_unlock: `This box could not join iCloud Keychain by itself${reason ? ` (reason: ${reason})` : ''}. To read Messages in iCloud, the owner runs freebubbles history unlock in a private terminal (an agent cannot type the device passcode), then freebubbles history import.`,
    unavailable: 'This Apple Account has no iCloud Keychain, so Messages in iCloud stays locked. Sending and receiving still work.'
  }
  if (lines[result.keychain]) console.log(lines[result.keychain])
  return result.keychain && keychainFields({ available: result.keychain !== 'unavailable', joined: result.keychain === 'joined',
    reason, via: result.keychain_via })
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

async function enroll(state, ready, track) {
  const answers = { activation: savedCode(state) }
  if (answers.activation) console.log('Using the activation code you pasted earlier.')
  else console.log(`On your Mac, run this in Terminal and copy the code it prints:\n\n  ${macCommand}\n\nWith Node.js on the Mac, this works too: ${npxCommand}\n`)
  for (let attempt = 1; ; attempt++) {
    if (!answers.activation) {
      answers.activation = await askLine('Paste the activation code from your Mac: ')
      check(answers.activation, 'usage', `Run ${macCommand} on the Mac, then run freebubbles setup again.`)
      writeFileSync(codePath(state), answers.activation + '\n', { mode: 0o600 })
    }
    if (!answers.password) {
      answers.email = await askLine('Apple ID email: ')
      answers.password = await askHidden('Apple ID password (hidden): ')
    }
    await ready()
    const provider = track(new OpenBubbles())
    try {
      let result
      await provider.connect(state, async client => { result = await signIn(client, answers) })
      rmSync(codePath(state), { force: true })
      saveSession(state)
      return { provider, keychain: explainKeychain(result, state) }
    } catch (error) {
      await release(provider)
      const retry = retries[error.enrollment]
      if (retry?.forget === 'activation') rmSync(codePath(state), { force: true })
      if (!('enrollment' in error)) throw error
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
  if (accessChosen(live)) return console.log(`Send access: ${readAccess(live)}.`)
  console.log('\nCan agents on this box send texts without asking you each time?')
  for (const [choice, text] of Object.entries(accessChoices)) console.log(`  ${choice.padEnd(5)} ${text}`)
  const answer = (await askLine('Type send, ask or read. Enter means ask: ')).toLowerCase()
  saveAccess(live, Object.hasOwn(accessChoices, answer) ? answer : 'ask')
  console.log(`Send access: ${readAccess(live)}.`)
}

async function offerService() {
  const service = receiver()
  if (service.unavailable || service.active) return
  const answer = await askLine('Keep receiving messages in the background, also after a restart? [Y/n]: ')
  if (!/^(y|yes)?$/i.test(answer)) return console.log('Skipped the background service.')
  try {
    manageService('install')
    keepRunning()
    console.log('Receiving messages in the background.')
  } catch (error) {
    if (!(error instanceof Problem)) throw error
    console.log(`The background service did not start. ${error.message}`)
  }
}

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
  if (v.history || v['no-history']) skipHistory(Boolean(v['no-history']))
  if (interactive) console.log(`Setting up iMessage ${user()} on this Linux box. Agents must run ${user()} too.\n`)
  if (!enrolled && interactive) console.log(`You need:\n${needs.map(need => `  - ${need}`).join('\n')}\n`)
  mkdirSync(path, { recursive: true, mode: 0o700 })
  if (!engineReady()) console.error('Downloading the messaging engine (about 230 MB). This happens once.')
  const download = install(path, { allowEmpty: !enrolled, quiet: interactive })
  download.catch(() => {})
  if (!enrolled && !interactive) {
    await download
    return { connected: false, ...onboarding({ connected: false }) }
  }
  const ready = async () => {
    if (!engineReady()) console.error('Waiting for the engine download to finish.')
    return download
  }
  let session
  if (enrolled) {
    const state = await ready()
    const provider = track(new OpenBubbles())
    try {
      await provider.connect(state)
      saveSession(state)
      session = { provider }
    } catch (error) {
      if (!interactive || error.code !== 'not_signed_in') throw error
      await release(provider)
      console.log('The saved sign-in did not connect. If this box is offline, press Ctrl+C and fix that first. Otherwise sign in again.')
    }
  }
  session ??= await enroll(path, ready, track)
  const { provider, keychain } = session
  if (interactive) await chooseAccess()
  let imported_contacts = 0
  const known = provider.db.prepare('SELECT 1 FROM contacts WHERE name <> handle LIMIT 1').get()
  if (v.contacts || (interactive && !v['no-contacts'] && !known)) {
    if (interactive) console.log('Importing names from iCloud Contacts.')
    try {
      imported_contacts = await provider.syncContacts()
    } catch (error) {
      if (v.contacts || provider.engine.failure) throw error
      console.log('Contacts did not import. Run freebubbles setup again to retry.')
    }
  }
  const locked = v.history && keychain !== undefined && keychain.keychain !== 'joined'
  const imported = v.history && !locked ? await provider.syncHistory() : {}
  const result = { ...provider.status(), ...await provider.keychain(), ...keychain, ...await provider.sms(), imported_contacts, ...imported,
    access: readAccess(live), change_access: `${self()} access send|ask|read`, linux_user: userInfo().username }
  if (interactive) {
    await release(provider)
    await offerService()
  }
  return { ...result, ...onboarding({ connected: true, history: result.history }) }
}

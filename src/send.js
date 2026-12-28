import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { check, Problem, retryBusy, transaction } from './data.js'
import { People } from './people.js'
import { requestView, unconfirmedTapback } from './view.js'

const busyFor = 20000

export function checkAccess(access) {
  check(access !== 'read', 'access_denied',
    'You may read, not send. Only the owner can change this, with freebubbles access ask or freebubbles access send.')
}

function recipient(context, to, title, sms) {
  const { people, provider } = context
  if (typeof to === 'string') return oneOrList(context, to, title, sms)
  const members = [...new Set(to.map(value => people.member(value)))].toSorted()
  check(members.length === to.length, 'invalid_recipient', 'Two of these are the same person. Name each person once, by phone or email if names overlap.')
  if (members.length === 1) return recipient(context, members[0], title, sms)
  const [latest] = title ? [] : people.groups(members)
  sms ??= Boolean(latest) && provider.serviceOf(latest.id) === 'sms'
  const group = people.group(members, { title, sms })
  return { sms, ...(group ? { chat: group.id, named: members } : { members, title }) }
}

function oneOrList(context, to, title, sms) {
  const list = to.split(',').map(part => part.trim()).filter(Boolean)
  const several = list.length > 1 && attempt(() => recipient(context, list, title, sms))
  const one = attempt(() => {
    const { chat, handle } = context.people.find(to, true)
    check(!title, 'invalid_input', 'title names a new group. Give to a list of people, or leave title out.')
    return chat ? { chat: chat.id } : { address: handle }
  })
  if (!several || (several.error && one.found)) return settle(one)
  if (one.error?.code === 'not_found' || several.found?.chat && several.found.chat === one.found?.chat) return settle(several)
  throw new Problem('ambiguous', 'That is both a name and a list of people. Give the chat ID, or to as a list.')
}

function attempt(run) {
  try {
    return { found: run() }
  } catch (error) {
    return { error }
  }
}

function settle({ found, error }) {
  if (error) throw error
  return found
}

const drafts = {
  async send({ provider, people, loaded }, { to, text, reply_to, reply_part, sms, title }) {
    check(text || loaded, 'invalid_input', 'Give text, files or both.')
    check(reply_part === undefined || reply_to, 'invalid_input', 'Use reply_part only with reply_to.')
    const { sms: grouped, named, ...target } = recipient({ provider, people }, to, title, sms)
    check(!reply_to || provider.locate(reply_to).chat === target.chat, 'wrong_chat',
      'reply_to is a message in another chat. Send to the chat it came from.')
    sms ??= grouped ?? (Boolean(target.chat) && provider.serviceOf(target.chat) === 'sms')
    const part = reply_to && !sms ? String(provider.choosePart(target.chat, reply_to, reply_part)) : undefined
    const files = loaded?.map(({ digest, name }) => ({ digest, name }))
    const sender = sms ? await provider.smsSender?.(target.chat) : undefined
    return [target.chat ? 'send' : target.members ? 'groupsend' : 'direct',
      { ...target, text, files, reply_to, reply_part: part, ...(sms && { service: 'sms', sender }) }, named]
  },
  react({ provider }, { message, part, reaction, remove }) {
    const named = /^[a-z]+$/.test(reaction)
    const { chat, target } = provider.locate(message)
    return ['tapback', { chat, target, part: provider.choosePart(chat, target, part, true), reaction: named ? reaction : 'emoji',
      emoji: named ? undefined : reaction, remove }]
  },
  'mark-read': (context, args) => ['read', oneChat(context, args)],
  typing: (context, args) => ['typing', { ...oneChat(context, args), stop: args.stop }]
}

const oneChat = ({ people }, { chat }) => ({ chat: people.findChat(chat, true).id })

// What a name in the input means now. A tapback names a message, which stays in its chat.
const destinations = {
  send: (context, { to, title, sms }) => recipient(context, to, title, sms),
  'mark-read': oneChat,
  typing: oneChat
}

// The iPhone answers for an SMS after the engine is free again, usually within seconds.
export async function sendNow(context, item, expected = 'pending') {
  const sent = await deliver(context, item, expected)
  return sent.result?.sms === 'pending' ? context.provider.smsAnswer(sent.id) : sent
}

async function deliver({ provider, level = () => 'send', checkRecipient }, item, expected) {
  const deadline = performance.now() + busyFor
  const checkSend = () => {
    check(level() === 'send', 'send_access_changed', 'The owner changed send access.')
    checkRecipient?.(item)
  }
  for (;;) {
    if (level() !== 'send') break
    try {
      await provider.online?.()
      if (level() !== 'send') break
      return await provider.decide(item, true, { checkSend, expected })
    } catch (error) {
      if (error.code === 'not_pending') return provider.proposal(item.id)
      if (error.code === 'send_access_changed') break
      if (error.code !== 'engine_busy' || performance.now() > deadline) throw error
      await sleep(200)
    }
  }
  if (expected === 'preparing') {
    try {
      return await retryBusy(provider.db, () => provider.claim(item, 'pending', null, expected))
    } catch (error) {
      if (error.code !== 'not_pending') throw error
    }
  }
  return provider.proposal(item.id)
}

function sameRecipient({ action, result }, { chat, address, members, title = null }) {
  const target = chat ?? address
  return target ? [action.chat, action.address, result?.chat].includes(target)
    : JSON.stringify([members, title]) === JSON.stringify([action.members, action.title ?? null])
}

class RetryRecipientChanged extends Problem {}

function checkRetryRecipient(provider, item, resolve, args) {
  const people = new People(provider.db, provider.handles)
  const { found, error } = attempt(() => resolve({ provider, people }, args))
  if (error && !['ambiguous', 'not_found', 'no_chat', 'invalid_recipient', 'invalid_input'].includes(error.code)) throw error
  if (!found || !sameRecipient(item, found)) throw new RetryRecipientChanged('destination_changed',
    'Nothing new was sent. This input no longer resolves to the same recipient. Check the original request by its ID. Do not resend while the outcome is uncertain. For a new send, verify the intended chat or address.',
    { request_id: item.id })
}

export const draftSend = drafts.send

export const checkNamed = (named, { members }) => check(!named || members.toSorted().join() === named.join(), 'destination_changed',
  'Nothing was sent. Someone just joined or left the group with these people. Check who is in it before you send again.')

export const fingerprint = (command, args, loaded) =>
  createHash('sha256').update(JSON.stringify([command, args, loaded?.map(file => file.digest)])).digest('hex')

export async function requestOutcome({ provider, people, signal }, item) {
  const outcome = await provider.sendOutcome?.(item, signal) ?? item
  const view = requestView(outcome, people, provider)
  return outcome.id === item.id ? view : { ...view, alias_request_id: item.id }
}

// A file from a card is already loaded, and its recipient was resolved when the card was made: `draft` returns both.
// It comes without bytes if the card keeps them.
export async function act(context, command, { request_id, ...args }) {
  const { provider } = context
  const { loaded = args.files?.map(path => provider.load(path)), draft = drafts[command] } = context
  const input = fingerprint(command, args, loaded)
  const resolve = !request_id && destinations[command]
  const checkRecipient = resolve ? item => checkRetryRecipient(provider, item, resolve, args) : undefined
  const earlier = () => {
    if (!request_id && command === 'react' && provider.tapbackRetry) return
    const last = request_id ? provider.known(request_id) : provider.recent(input)
    if (!last || !(request_id || command === 'send' || last.state === 'pending')) return
    checkRecipient?.(last)
    return last
  }
  let id = request_id
  try {
    let repeat = earlier()
    let item = repeat
    if (!item) {
      const [kind, params, named] = await draft({ ...context, loaded }, args)
      item = transaction(provider.db, () => {
        repeat = earlier()
        if (kind === 'tapback' && !repeat) {
          repeat = provider.tapbackRetry?.(params, { implicit: !request_id })
          if (repeat && request_id) {
            return provider.queue(request_id, { ...repeat.action, input, held_by: repeat.id }, 'failed')
          }
        }
        if (repeat) return repeat
        const request = request_id ?? randomUUID()
        for (const file of loaded ?? []) if (file.bytes) provider.keepForRequest(request, file)
        const state = provider.mode === 'live' && command === 'send' && context.level() === 'send' ? 'preparing' : 'pending'
        const created = provider.propose(kind, { ...params, input, request_id: request }, state)
        checkNamed(named, created.action.destination)
        return created
      })
    }
    id = item.id
    const reused = item === repeat && item.id !== request_id
    check((command === 'react' && reused) || item.action.input === input,
      'request_conflict', 'This request_id belongs to a different request. Use a new one.')
    const repeated = reused && item.state !== 'pending'
    if (item.state === 'pending' || (!repeat && item.state === 'preparing')) {
      try {
        item = await sendNow(reused && checkRecipient ? { ...context, checkRecipient } : context, item, item.state)
      } catch (error) {
        if (!(error instanceof RetryRecipientChanged)) await retryBusy(provider.db, () => provider.giveUp(id))
        throw error
      }
    }
    const view = await requestOutcome(context, item)
    if (repeated && command === 'react') return { ...view, repeated, next: view.next ?? 'This tapback was already sent. Nothing new was sent.' }
    return { ...view, ...(repeated && { repeated,
      next: view.next ?? 'You sent this same message in the last 5 minutes, so it was not sent again. To repeat it, pass a new request_id.' }) }
  } catch (error) {
    const known = id && provider.known(id)
    if (known) {
      error.details = { request_id: id, ...error.details }
      if (command === 'react' && ['sending', 'unknown'].includes(known.state)) error.message = unconfirmedTapback
    }
    throw error
  }
}

import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { check, Problem, transaction } from './data.js'
import { requestView } from './view.js'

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
  return { sms, ...(group ? { chat: group.id } : { members, title }) }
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
  async send({ provider, people, loaded }, { to, text, reply_to, sms, title }) {
    check(text || loaded, 'invalid_input', 'Give text, files or both.')
    const { sms: grouped, ...target } = recipient({ provider, people }, to, title, sms)
    check(!reply_to || provider.locate(reply_to).chat === target.chat, 'wrong_chat',
      'reply_to is a message in another chat. Send to the chat it came from.')
    const files = loaded?.map(file => {
      const { digest, name } = provider.keep(file)
      return { digest, name }
    })
    sms ??= grouped ?? (Boolean(target.chat) && provider.serviceOf(target.chat) === 'sms')
    const sender = sms ? await provider.smsSender?.(target.chat) : undefined
    return [target.chat ? 'send' : target.members ? 'groupsend' : 'direct',
      { ...target, text, files, reply_to, ...(sms && { service: 'sms', sender }) }]
  },
  react({ provider }, { message, reaction, remove }) {
    const named = /^[a-z]+$/.test(reaction)
    return ['tapback', { ...provider.locate(message), reaction: named ? reaction : 'emoji',
      emoji: named ? undefined : reaction, remove }]
  },
  'mark-read': ({ people }, { chat }) => ['read', { chat: people.findChat(chat, true).id }],
  typing: ({ people }, { chat, stop }) => ['typing', { chat: people.findChat(chat, true).id, stop }]
}

// The iPhone answers for an SMS after the engine is free again, usually within seconds.
export async function sendNow(context, item) {
  const sent = await deliver(context, item)
  return sent.result?.sms === 'pending' ? context.provider.smsAnswer(sent.id) : sent
}

async function deliver({ provider, level = () => 'send' }, item) {
  const deadline = performance.now() + busyFor
  for (;;) {
    if (level() !== 'send') return provider.proposal(item.id)
    try {
      await provider.online?.()
      if (level() !== 'send') return provider.proposal(item.id)
      return await provider.decide(item, true)
    } catch (error) {
      if (error.code === 'not_pending') return provider.proposal(item.id)
      if (error.code !== 'engine_busy' || performance.now() > deadline) throw error
      await sleep(200)
    }
  }
}

const contentOf = ({ text, files, reply_to, service }) =>
  createHash('sha256').update(JSON.stringify([text, files?.map(file => file.digest), reply_to, service])).digest('hex')

const repeatedNext = ({ state, next }) => state === 'unconfirmed'
  ? `Nothing new was sent. ${next}`
  : 'Nothing new was sent. This is your earlier message' +
    (next ? `. ${next}` : ', which already went out. Only if a second copy is wanted, call again with a new request_id.')

export async function act(context, command, { request_id, ...args }) {
  const { provider, people } = context
  const loaded = args.files?.map(path => provider.load(path))
  const input = createHash('sha256').update(JSON.stringify([command, args, loaded?.map(file => file.digest)])).digest('hex')
  const earlier = () => {
    const last = request_id ? provider.known(request_id) : provider.recent(input)
    return last && (request_id || command === 'send' || last.state === 'pending') ? last : undefined
  }
  let id = request_id
  try {
    let repeat = earlier()
    let item = repeat
    if (!item) {
      const [kind, params] = await drafts[command]({ ...context, loaded }, args)
      const same = command === 'send' ? contentOf(params) : undefined
      item = transaction(provider.db, () => {
        repeat = earlier() ?? (same && context.mcp && !request_id ? provider.stillNewest(params, same) : undefined)
        return repeat ?? provider.propose(kind, { ...params, input, same, request_id: request_id ?? randomUUID(), ...(command === 'send' && { cursor: provider.latest() }) })
      })
    }
    id = item.id
    check(!request_id || item.action.input === input, 'request_conflict', 'This request_id belongs to a different request. Use a new one.')
    const repeated = !request_id && item === repeat && item.state !== 'pending'
    if (item.state === 'pending') {
      try {
        item = await sendNow(context, item)
      } catch (error) {
        provider.giveUp(id)
        throw error
      }
    }
    const view = requestView(item, people, provider.mode, context.mcp)
    return { ...view, ...(repeated && { repeated, next: context.mcp ? repeatedNext(view) :
      view.next ?? 'You sent this same message in the last 5 minutes, so it was not sent again. To repeat it, pass a new request_id.' }) }
  } catch (error) {
    if (id && provider.known(id)) error.details = { ...error.details, request_id: id }
    throw error
  }
}

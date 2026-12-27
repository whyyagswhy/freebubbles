import { z } from 'zod'
import { check, id, lastReceived, Problem } from './data.js'
import { configured } from './engine.js'
import { partSize } from './attachments.js'
import { describeOriginal, openOriginal, readOriginal } from './originals.js'
import { act, checkAccess } from './send.js'
import { People } from './people.js'
import { countMissed } from './on-message.js'
import { catchesUp, catchUp, nextStep, offlineStep } from './setup.js'
import { shrink } from './photo.js'
import { cardStatus, followCard, openCard, sendStaged, takePart } from './transfers.js'
import { chatView, contactView, isoSeconds, messageDetail, messageView, replyView, requestView, unreadView } from './view.js'

const reactions = ['love', 'like', 'dislike', 'laugh', 'emphasize', 'question']
const emoji = /^(?:\p{RGI_Emoji}|\p{Extended_Pictographic}|[0-9#*]\uFE0F?\u20E3)$/v
const chat = id.describe('Name, phone, email or chat ID')
const message = id.describe('Message id from any result')
const limit = z.int().min(1).max(100).default(20).describe('How many to return, up to 100')
const cursor = z.int().nonnegative()
const before = cursor.optional().describe('older from the last result, for the page before it')
const when = z.string().max(40)
const since = when.optional().describe('Only from this time on: an ISO date or time, or an age like 2h')
const text = z.string().min(1).max(4096).refine(value => value.trim().length > 0).describe('Message text')
const request_id = z.string().regex(/^[a-zA-Z0-9_-]{8,80}$/)
const retry = request_id.optional().describe('Your own ID for this, 8 to 80 letters, digits, - or _. The same ID never repeats it')
const files = z.array(z.string().min(1).max(1024)).min(1).max(10).describe('Paths of files on this machine, up to 10')
const draft = z.string().regex(/^[\w-]{32}$/)
const digest = z.string().regex(/^[0-9a-f]{64}$/)
const fileName = z.string().min(1).max(255).transform(name => name.replaceAll('\\', '/').split('/').at(-1).replace(/\p{Cc}/gu, '')).refine(name => /[^.\s]/.test(name))
export const longestWait = 45

export const ages = { m: 60000, h: 3600000, d: 86400000, w: 604800000 }

function instant(value, end) {
  if (value === undefined) return
  const age = /^(\d{1,5})([mhdw])$/.exec(value.trim())
  const day = /^\d{4}-\d\d-\d\d$/.test(value.trim())
  const date = age ? new Date(Date.now() - age[1] * ages[age[2]]) : new Date(day ? `${value.trim()}T00:00:00` : value)
  check((age || /^\d{4}-\d\d-\d\d/.test(value.trim())) && !Number.isNaN(date.getTime()), 'invalid_input', 'Use a date like 2026-01-31, an ISO time, or an age like 2h or 7d.')
  if (day && end) date.setDate(date.getDate() + 1)
  return date.toISOString()
}

const setupFirst = 'iMessage is not connected here. The owner runs freebubbles setup in a private terminal.'

const pageSize = 44000
const outageRoom = 8000
const mostOutages = 30
const shortestOutage = 60000
const repliesShown = 20
const repliesRoom = 12000
const size = value => JSON.stringify(value).length + 1
const references = ['id', 'chat', 'to', 'reply_to']
const longestReference = 512

// A name or a file name can have any length. What would fill half a page alone is shortened, and says so.
// A part of an ID would be a wrong ID, so one that is longer than any tool takes is left out.
export function bounded(view, most = pageSize / 2) {
  if (size(view) <= most) return view
  const shorten = (key, value) => !references.includes(key) ? value.slice(0, 100) : value.length <= longestReference ? value : undefined
  return { ...JSON.parse(JSON.stringify(view, (key, value) => typeof value === 'string' ? shorten(key, value)
    : Array.isArray(value) ? value.slice(0, 5) : value)), truncated: true }
}

// Takes rows, newest first, until the page is full. The first one is always taken.
export function fill(rows, view, { room = pageSize, limit } = {}) {
  const found = []
  let used = 0
  for (const row of rows) {
    const item = { seq: row.seq, view: view(row) }
    item.size = size(item.view)
    if (found.length && used + item.size > room) return { found, used, older: found.at(-1).seq }
    used += item.size
    found.push(item)
  }
  return { found, used, older: found.length === limit ? found.at(-1).seq : undefined }
}

// Takes the message in the middle, then its neighbors on both sides in turn, the next one first, until the page is full.
function fillAround({ messages, at, older, newer }, view, room) {
  const found = [view(messages[at])]
  room -= size(found[0])
  let first = at
  let last = at
  const take = step => {
    const next = step > 0 ? last + 1 : first - 1
    const item = messages[next] && view(messages[next])
    if (!item || size(item) > room) return false
    room -= size(item)
    if (step > 0) {
      last = next
      found.push(item)
    } else {
      first = next
      found.unshift(item)
    }
    return true
  }
  for (let sides = [1, -1]; sides.length;) sides = sides.filter(take)
  return { messages: found, older: older || first > 0 ? messages[first].seq : undefined,
    newer: newer || last < messages.length - 1 ? found.at(-1).id : undefined }
}

function brief(row, people, most) {
  const { from, time, text = '', ...details } = bounded(unreadView(row, people), most)
  return [time, from, text, details]
}

// Each chat shows its newest message. The other messages of small chats come first, and the largest chats share the rest.
function unreadPage(provider, people, { limit = 100, ...input }, room) {
  const { chats } = provider.listChats({ ...input, limit, unread: true })
  const shown = []
  const most = room / 2
  for (const row of chats) {
    const view = bounded(chatView(row, people), most)
    const { found, used, older } = fill(provider.unreadMessages(row), message => brief(message, people, most), { room })
    const least = size(view) + 60 + found[0].size
    if (shown.length && room < least) break
    room -= least
    shown.push({ row, view, found, used, older })
  }
  for (const [i, chat] of shown.toSorted((a, b) => a.used - b.used).entries()) {
    const newest = chat.found[0].size
    const { found, used, older = chat.older } = fill(chat.found, item => item.view, { room: newest + room / (shown.length - i) })
    room -= used - newest
    Object.assign(chat, { found, older })
  }
  return { chats: shown.map(({ row, view, found, older }) => ({ ...view, messages: found.map(item => item.view).toReversed(),
    ...(older !== undefined && { left_out: row.unread - found.length, older }) })),
  ...((shown.length < chats.length || shown.length === limit) && { older: shown.at(-1).row.last.seq }),
  cursor: provider.latest() }
}

const recoveries = {
  done: 'done: only a catch-up from iCloud brought these messages, so they are not in the unread ones, and may already have been read on your phone. Give the owner one summary for each since. A higher last_added means that more came back.',
  waiting: 'waiting: no catch-up has finished since, so messages from that time can still come back.',
  unknown: 'unknown: nobody can tell whether messages from that time are missing. See history and catch_up in get_status.'
}

// What came back after each outage that ended, by chat. One that nothing came back from is left out, and so is one that lasted
// under a minute, such as a slow restart, until something did.
function outagePage(provider, people, { query, limit = 20 }) {
  const ended = provider.endedOutages?.() ?? []
  const coming = ended.some(({ recovery }) => !recovery) && catchesUp(provider)
  const matching = ended.length && query ? new Set(provider.matchingChats(query)) : undefined
  const outages = []
  let room = outageRoom
  let more = 0
  for (const outage of ended) {
    const recovery = outage.recovery ?? (coming ? 'waiting' : 'unknown')
    const chats = recovery === 'done' ? provider.recovered(outage, matching) : []
    if (recovery === 'done' ? !chats.length : Date.parse(outage.until) - Date.parse(outage.since) < shortestOutage) continue
    if (outages.length === mostOutages) {
      more++
      continue
    }
    const { found } = room <= 0 ? { found: [] } : fill(chats.slice(0, limit), ({ messages, row }) => {
      const { chat, name, history_only, last } = chatView(row(), people)
      return bounded({ chat, name, history_only, messages, last }, 1000)
    }, { room })
    const view = { ...outage, recovery, ...(chats.length && { messages: chats.reduce((sum, { messages }) => sum + messages, 0),
      chats: found.map(item => item.view), more_chats: chats.length - found.length || undefined, last_added: Math.max(...chats.map(chat => chat.last_added)) }) }
    room -= size(view)
    outages.push(view)
  }
  return outages.length ? { outages, older_outages: more || undefined,
    outages_next: Object.keys(recoveries).filter(name => outages.some(({ recovery }) => recovery === name)).map(name => recoveries[name]).join(' ') } : {}
}

export const tools = [
  {
    command: 'status', name: 'get_status', engine: true, schema: {},
    title: 'Check iMessage status',
    description: `Check the connection, access (read, ask or send), sms (on, off, no_phone or unknown) and what is left to set up. last_received is when the newest live message from someone else was sent, missing if none came yet. Use it when another tool fails or the owner asks about the setup. The other tools work without it.`,
    async call({ provider, access, offline, local }) {
      const left = state => local ? { ...countMissed(provider.db), ...nextStep(state) } : { next: state.connected ? undefined : state.error?.code === 'offline' ? offlineStep : setupFirst }
      const seen = () => provider.mode === 'live' && { last_received: isoSeconds(lastReceived(provider.db)), ...provider.contactRefreshFields() }
      if (offline) return { connected: false, access, ...provider.counts(), ...seen(), problem: offline.message, problem_since: provider.outage?.()?.since, ...catchUp(provider), ...left({ error: offline }) }
      const { connected = false, handles, problem, problem_since, skipped_events } = await provider.checked?.() ?? provider.status()
      const fault = provider.engine?.problem
      const keychain = await provider.keychain?.()
      return { connected, access: provider.writable ? access : 'read', ...provider.counts(), ...seen(), handles, problem, problem_since, skipped_events, ...keychain, ...catchUp(provider), ...await provider.sms?.(),
        ...((provider.mode === 'live' || (provider.mode === 'offline' && !configured())) && fault !== 'storage' && left(['signed_out', 'offline'].includes(fault) ? { error: { code: fault } } : { connected, ...keychain, provider })) }
    }
  },
  {
    command: 'chats', args: ['query'], name: 'list_chats', upfront: true, few: true,
    title: 'List chats',
    description: `List chats, newest first, with members, last message and unread count. With unread, catch up on unread messages and outages. Its first cursor is the after value for wait_for_messages. To see whom the owner has not answered, leave unread out: last has from and my_reaction.`,
    schema: { query: id.optional().describe('Chat name, or the name, phone or email of someone in it'),
      unread: z.boolean().optional().describe('Only chats with unread messages, with these as [time, from, text, details]. quote in details is what it replies to. left_out counts missing older ones: pass older of that chat as before to read_chat'), before,
      limit: limit.unwrap().optional().describe('Up to 100. Default: 20, with unread as many as fit'),
      offset: cursor.default(0).describe('next_offset from the last result. With unread, use before') },
    async call({ provider, people, local }, { unread, ...input }) {
      if (unread) return { ...provider.snapshot(() => {
        const outages = input.before === undefined ? outagePage(provider, people, input) : {}
        return { ...unreadPage(provider, people, input, pageSize - size(outages)), ...outages }
      }), ...await provider.health(local), ...catchUp(provider, { always: false }) }
      return provider.snapshot(() => {
        const { limit = 20, offset } = input
        const { chats } = provider.listChats({ ...input, limit })
        const { found } = fill(chats, row => bounded(chatView(row, people)))
        return { chats: found.map(item => item.view),
          ...((found.length < chats.length || chats.length === limit) && { next_offset: offset + found.length }) }
      })
    }
  },
  {
    command: 'read', args: ['chat'], name: 'read_chat', upfront: true, few: true,
    title: 'Read a chat',
    description: `Read the newest messages of one chat, or the ones near a message, in the order they were sent. It does not mark anything read. To find words or files in any chat, use search_messages.`,
    schema: { chat, since, before,
      around: id.optional().describe('Message ID, to see what came before and after it in this chat. To go on, pass newer'), limit: z.int().min(1).max(500).default(20).describe('How many to return, up to 500') },
    call({ provider, people }, { chat, since, before, around, limit }) {
      check(!around || (since === undefined && before === undefined), 'invalid_input', 'Use around without since and before.')
      return provider.snapshot(() => {
        const row = people.findChat(chat)
        const latest = provider.latest()
        const head = bounded({ chat: row.id, name: people.title(row) })
        const view = m => bounded(messageView(m, people, { chat: false }))
        if (around) return { ...head, ...fillAround(provider.around({ chat: row.id, target: around, limit }), view, pageSize - size(head)), cursor: latest }
        const { messages } = provider.messages({ chat: row.id, since: instant(since), before, limit })
        const { found, older } = fill(messages, view, { limit, room: pageSize - size(head) })
        return { ...head, messages: found.map(item => item.view).toReversed(), older, cursor: latest }
      })
    }
  },
  {
    command: 'search', args: ['query'], name: 'search_messages', upfront: true,
    title: 'Search messages',
    description: `Find messages by an exact word or phrase, or photos and files by name, sender or date, newest first. To see what came next, pass its id to read_chat as around.`,
    schema: { query: z.string().trim().min(1).max(512).optional().describe('Exact text in a message or file name, in any letter case. One distinctive word finds more than several'),
      has: z.enum(['photo', 'file']).optional().describe('Only messages with a photo, or with another file. Needs no query'), chat: chat.optional(),
      from: id.optional().describe('Only from this sender: name, phone, email, or me for the owner'), since,
      until: when.optional().describe('Only before this time. A date includes that whole day'),
      before, limit },
    call({ provider, people }, { query, has, chat, from, since, until, before, limit }) {
      check(query || has, 'invalid_input', 'query must be non-empty text, unless has is photo or file.')
      const row = chat && people.findChat(chat)
      const { messages } = provider.messages({ query, has, chat: row?.id,
        from: from && people.handles(from), since: instant(since), until: instant(until, true), before, limit })
      const head = row ? bounded({ name: people.title(row) }) : {}
      const { found, older } = fill(messages, m => bounded(messageView(m, people, { length: 300, around: query })), { limit, room: pageSize - size(head) })
      return { ...head, messages: found.map(item => item.view), older }
    }
  },
  {
    command: 'contacts', args: ['query'], name: 'find_contact', few: true,
    title: 'Find a contact',
    description: `Look up people by name, phone or email, with all their phones and emails and their chat. Use it to tell apart people who share a name. For groups, use list_chats.`,
    schema: { query: id.describe('Name, phone or email, or part of one'), limit },
    call({ provider, people }, { query, limit }) {
      return provider.snapshot(() => {
        const { contacts } = provider.listContacts({ query, limit, offset: 0 })
        return { contacts: contacts.map(row => contactView(row, people)) }
      })
    }
  },
  {
    command: 'message', args: ['message'], name: 'get_message',
    title: 'Get one message',
    description: `Get one message in full, with its reactions, edits and linked replies. Use it when a result says truncated, or to see who replied to or read what the owner sent. A missing delivered or read means unknown, not unread.`,
    schema: { message, before: cursor.optional().describe('older_replies from the last result') },
    call: ({ provider, people }, { message, before }) => provider.snapshot(() => {
      const row = provider.message(provider.locate(message))
      const { found, older } = fill(provider.replies(row, before, repliesShown), reply => bounded(replyView(reply, row, people), repliesRoom), { room: repliesRoom, limit: repliesShown })
      return messageDetail(row, people, { parent: provider.parentOf(row), replies: found.map(item => item.view).toReversed(), older_replies: older })
    })
  },
  {
    command: 'wait', name: 'wait_for_messages', receives: true, few: true,
    title: 'Wait for new messages',
    description: `Wait for a new message and return as soon as it arrives, or empty when the time is up. For messages already there, use read_chat. Messages sent with these tools are left out.`,
    schema: { chat: chat.optional(), after: cursor.optional().describe('cursor from the last result, so nothing is missed. Default: from now'),
      timeout: z.int().min(0).max(longestWait).default(30).describe(`Seconds to wait, up to ${longestWait}. To wait longer, call again with after`) },
    async call({ provider, people, local, signal, maxWait }, { chat, after, timeout }) {
      const row = chat && people.findChat(chat)
      const { messages, cursor } = await provider.waitForMessages({
        chat: row?.id, after, limit: 50, timeout: Math.min(timeout, maxWait) * 1000, signal })
      const found = provider.snapshot(() => {
        const now = new People(provider.db, [], { few: true })
        return { name: row && now.title(now.chat(row.id) ?? row), messages: messages.map(m => messageView(m, now)), cursor }
      })
      return { ...found, ...!messages.length && await provider.health(local, offlineStep) }
    }
  },
  {
    command: 'send', args: ['to', 'text'], name: 'send_message', upfront: true, write: true, engine: true,
    title: 'Send a message',
    hints: { destructiveHint: true },
    description: `Send text or files from the owner to one person or a group. It cannot be undone. state is sent, needs_approval (the owner must approve it first), unconfirmed (it may have gone out) or failed.`,
    schema: { to: z.union([id, z.array(id).min(1).max(32)]).describe('One chat ID, phone, email, or name of a person or group. A name that fits several sends nothing and returns them. A list of people means the group chat with exactly those people: the latest one, or else a new one'), text: text.optional(),
      reply_to: id.optional().describe('ID of the message this answers, in the same chat'), reply_part: cursor.optional().describe('Which part of that message, as in react'), files: files.optional(),
      sms: z.boolean().optional().describe('Send as SMS or MMS through the iPhone of the owner, for someone without iMessage. Default: how the last message of the chat came. No reply_to'),
      title: id.optional().describe('Group name, to pick one of several with the same people or name a new one'), request_id: retry },
    remote: { description: 'Send text from the owner to one person or a group. It cannot be undone. state is sent, needs_approval (the owner must approve it first), unconfirmed (it may have gone out) or failed.', without: { files: true } },
    call: (context, input) => act(context, 'send', input)
  },
  {
    name: 'attach_file', write: true, engine: true, card: 'model', page: 'send-file',
    title: 'Send a photo or file',
    hints: { destructiveHint: false },
    description: `Show the owner a card to choose and send one photo or file. The owner presses Send there: this call sends nothing. Never ask for a link, a path or file contents. Fields work as in send_message.`,
    schema: { to: z.union([id, z.array(id).min(1).max(32)]), text: text.optional().describe('Only if the owner wants words'),
      reply_to: id.optional(), reply_part: cursor.optional(), sms: z.boolean().optional(), title: id.optional() },
    call: openCard
  },
  {
    name: 'file_card_status', card: 'app', page: 'send-file', reviewed: true,
    title: 'File card: show its state',
    description: 'For the file card only.',
    schema: { draft },
    call: cardStatus
  },
  {
    name: 'file_card_upload', card: 'app', page: 'send-file', write: true,
    title: 'File card: upload the chosen file',
    hints: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: 'For the file card only. Takes the next part of the file that the owner chose.',
    schema: { draft, digest, name: fileName, size: z.int().min(1), offset: cursor,
      data: z.base64().max(Math.ceil(partSize / 3) * 4).optional(), discard: z.boolean().optional() },
    call: takePart
  },
  {
    name: 'file_card_send', card: 'app', page: 'send-file', write: true, engine: true,
    title: 'File card: send the uploaded file',
    hints: { destructiveHint: true, idempotentHint: true },
    description: 'For the file card only. Sends the uploaded file once, after the owner presses Send.',
    schema: { draft, digest, people: digest, text: z.string().max(4096).optional(), again: z.boolean().optional(), retry: request_id.optional() },
    call: sendStaged
  },
  {
    command: 'react', args: ['message', 'reaction'], name: 'react', write: true, engine: true,
    title: 'React to a message',
    hints: { destructiveHint: true },
    description: `Add or remove a tapback or emoji reaction on one message or photo. Everyone in the chat sees it, and it replaces an earlier one from the owner. Not for SMS.`,
    schema: { message, part: cursor.optional().describe('Which photo, file or text. Without it, a message with several only returns candidates'), reaction: z.string().refine(value => reactions.includes(value) || emoji.test(value))
      .describe(`${reactions.join(', ')}, or one emoji`), remove: z.boolean().optional().describe('Take it off instead'), request_id: retry },
    call: (context, input) => act(context, 'react', input)
  },
  {
    command: 'mark-read', args: ['chat'], name: 'mark_read', write: true, engine: true,
    title: 'Mark a chat read',
    hints: { destructiveHint: true, idempotentHint: true },
    description: `Mark a chat read. In a one-to-one iMessage chat this sends a read receipt, which the other person can see and you cannot take back. In a group or SMS chat only the devices of the owner see it. To just read, use read_chat.`,
    schema: { chat },
    call: (context, input) => act(context, 'mark-read', input)
  },
  {
    command: 'typing', args: ['chat'], name: 'set_typing', write: true, engine: true,
    title: 'Show or hide typing',
    hints: { destructiveHint: false, idempotentHint: true },
    description: `Show in an iMessage chat that a reply is being typed, or stop. Use it before a reply that takes a while. Not for SMS.`,
    schema: { chat, stop: z.boolean().optional().describe('Stop showing it') },
    call: (context, input) => act(context, 'typing', input)
  },
  {
    name: 'view_photo', reviewed: true, engine: true,
    title: 'Look at a photo',
    description: `See a photo from a message, made smaller. For videos and other files you only get name and size, unless save_attachment is offered.`,
    schema: { message, part: cursor.optional().describe('part of the file. Default: the first') },
    call: ({ provider, signal }, { message, part }) =>
      provider.withAttachment({ ...provider.locate(message), part }, { size: 50 * 1024 ** 2, photo: true },
        async (path, { name }) => ({ name, image: await shrink(path) }), signal)
  },
  {
    name: 'show_file', reviewed: true, card: 'model', page: 'show-file',
    title: 'Show a photo or file',
    description: `Show the owner a photo or file from a message in a card that can save the original. You get only its name and size.`,
    schema: { message, part: cursor.optional() },
    call: openOriginal
  },
  {
    name: 'file_card_show', card: 'app', page: 'show-file', reviewed: true,
    title: 'File card: show a file from a message',
    description: 'For the file card only.',
    schema: { draft },
    call: describeOriginal
  },
  {
    name: 'file_card_read', card: 'app', page: 'show-file', reviewed: true, engine: true,
    title: 'File card: get the original',
    description: 'For the file card only. Returns the next part of the original after the owner chooses to save it, or a small preview of a photo.',
    schema: { draft, preview: z.boolean().optional(), offset: cursor.default(0), length: z.int().min(1).max(partSize).default(partSize), digest: digest.optional(), version: digest.optional() },
    call: readOriginal
  },
  {
    command: 'download', args: ['message'], name: 'save_attachment', saves: true, engine: true,
    title: 'Save an attachment',
    hints: { destructiveHint: false, openWorldHint: false },
    description: `Save a photo or file from a message to this machine and return its path. To just look at a photo, use view_photo. A HEIC photo also comes as a JPEG (jpeg), and a Live Photo with its video (video). It never replaces a file.`,
    schema: { message, part: cursor.optional().describe('part of the file. Default: the first'),
      out: z.string().min(1).max(1024).optional().describe('New file path, or an existing folder. Default: the downloads folder') },
    call: ({ provider, signal }, { message, ...input }) => provider.saveAttachment({ ...provider.locate(message), ...input, signal })
  },
  {
    command: 'request', args: ['request_id'], name: 'get_request', reviewed: true,
    title: 'Check a request',
    description: `Check a send or action by request_id after needs_approval or an uncertain result, or to see whether it was delivered and read. A missing delivered or read means unknown: do not send again.`,
    schema: { request_id: request_id.describe('request_id from the result of the action') },
    async call({ provider, people, local, signal }, input) {
      const { id, waiting } = followCard(provider, input.request_id)
      if (waiting) return waiting
      const item = provider.proposal(id)
      const { to, ...status } = requestView(await provider.sendOutcome?.(item, signal) ?? item, people, provider)
      return local ? { ...status, to } : status
    }
  }
].map(tool => ({ ...tool, reviewed: tool.reviewed || tool.write, schema: z.strictObject(tool.schema) }))

export const schemaFor = (tool, local) => !local && tool.remote ? tool.schema.omit(tool.remote.without) : tool.schema

export function parseInput(tool, input, local) {
  const schema = schemaFor(tool, local)
  const { data, error } = schema.safeParse(input)
  if (!error) return data
  check(error.issues[0].code !== 'unrecognized_keys', 'invalid_input',
    `Unknown field. ${tool.name} takes ${Object.keys(schema.shape).join(', ') || 'no fields'}.`)
  throw error
}

export async function invoke(provider, tool, input, { local = false, access = 'read', offline, maxWait = longestWait, signal, connection } = {}) {
  const args = parseInput(tool, input, local)
  if (tool.write || tool.saves || tool.reviewed) {
    check(provider.writable, 'read_only', setupFirst)
  }
  const level = typeof access === 'function' ? access : () => access
  if (tool.write) checkAccess(level())
  const people = new People(provider.db, provider.handles, { few: tool.few, refreshable: local && provider.mode === 'live' })
  const context = { provider, local, access: level(), level, offline, maxWait, signal, people, connection }
  const result = await tool.call(context, args)
  return Object.fromEntries(Object.entries({ ...(provider.mode !== 'live' && { mode: provider.mode }), ...result })
    .filter(([, value]) => value !== undefined && value !== null))
}

const hints = {
  limit: 'limit must be a whole number from 1 to 100, or to 500 in read.',
  offset: 'offset must be a whole number 0 or greater.',
  before: 'before must be the older value from the last page.',
  after: 'after must be a whole number 0 or greater. Use the cursor from the last call.',
  timeout: `timeout must be 0 to ${longestWait} seconds. To wait longer, call again with after set to the last cursor.`,
  chat: 'chat must be a chat ID, phone, email or name.',
  to: 'to must be a chat ID, phone, email or name, or a list of people for a group.',
  from: 'from must be a phone, email, name or me.',
  message: 'message must be a message ID from read_chat or search_messages.',
  reply_to: 'reply_to must be a message ID from read_chat or search_messages.',
  around: 'around must be a message ID from read_chat or search_messages.',
  has: 'has must be photo or file.',
  query: 'query must be non-empty text (1 to 512 characters).',
  text: 'text must be non-empty message text (1 to 4096 characters).',
  request_id: 'request_id must be 8 to 80 letters, numbers, hyphens, or underscores.',
  title: 'title must be non-empty text (up to 512 characters).',
  part: 'part must be a whole number 0 or greater from the message files list.',
  reply_part: 'reply_part must be the number of a part of that message, 0 or greater.',
  out: 'out must be a file path of up to 1024 characters.',
  files: 'files must list 1 to 10 files.',
  reaction: `reaction must be ${reactions.join(', ')}, or one emoji.`
}

function describeIssue(issue) {
  const field = issue.path[0]
  if (Object.hasOwn(hints, field)) return hints[field]
  return 'Check the input format and required fields. See freebubbles --help.'
}

export function failure(error) {
  if (error instanceof Problem) {
    return { code: error.code, message: error.message, ...(error.reason && { reason: error.reason }), ...error.details }
  }
  if (error instanceof z.ZodError) {
    return { code: 'invalid_input', message: describeIssue(error.issues[0]) }
  }
  if (error.code === 'EADDRINUSE') return { code: 'port_in_use', message: 'Choose a free loopback port.' }
  return { code: 'operation_failed', message: 'Check file permissions, input format and available space.' }
}

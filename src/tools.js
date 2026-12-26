import { z } from 'zod'
import { check, id, Problem } from './data.js'
import { configured } from './engine.js'
import { act, checkAccess } from './send.js'
import { People } from './people.js'
import { nextStep } from './setup.js'
import { shrink } from './photo.js'
import { chatView, contactView, messageDetail, messageView, requestView } from './view.js'

const reactions = ['love', 'like', 'dislike', 'laugh', 'emphasize', 'question']
const emoji = /^(?:\p{RGI_Emoji}|\p{Extended_Pictographic}|[0-9#*]\uFE0F?\u20E3)$/v
const chat = id.describe('Chat ID, or the phone, email or name of the person or group')
const message = id.describe('Message ID from read_chat, search_messages or wait_for_messages')
const limit = z.int().min(1).max(100).default(20).describe('How many to return, up to 100')
const cursor = z.int().nonnegative()
const before = cursor.optional().describe('The older value from the last result, to get the page before it')
const when = z.string().max(40)
const since = when.optional().describe('Only from this time on: an ISO date or time, or an age like 2h or 7d')
const text = z.string().min(1).max(4096).refine(value => value.trim().length > 0).describe('Message text')
const request_id = z.string().regex(/^[a-zA-Z0-9_-]{8,80}$/)
const retry = request_id.optional().describe('Your own ID for this action, 8 to 80 letters, digits, - or _. Calling again with the same ID never repeats it')
const files = z.array(z.string().min(1).max(1024)).min(1).max(10).describe('Paths of files on this machine, up to 10')
export const longestWait = 45
const longestTask = 86400
const defaultWait = 30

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
const size = value => JSON.stringify(value).length + 1
const references = ['id', 'chat', 'to', 'reply_to']

// A name or a file name can have any length. What would fill half a page alone is shortened, and says so.
function bounded(view) {
  if (size(view) <= pageSize / 2) return view
  return { ...JSON.parse(JSON.stringify(view, (key, value) => typeof value === 'string' && !references.includes(key) ? value.slice(0, 100)
    : Array.isArray(value) ? value.slice(0, 5) : value)), truncated: true }
}

// Takes rows, newest first, until the page is full. The first one is always taken.
function fill(rows, view, { room = pageSize, limit } = {}) {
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

function brief(row, people) {
  const { from, time, text = '', reply_to, service, ...details } = bounded(messageView(row, people, { chat: false }))
  return [time, from, text, ...(Object.keys(details).length > 1 ? [details] : [])]
}

// Each chat shows its newest message. The other messages of small chats come first, and the largest chats share the rest.
function unreadPage(provider, people, { limit = 100, ...input }) {
  const { chats } = provider.listChats({ ...input, limit, unread: true })
  const shown = []
  let room = pageSize
  for (const row of chats) {
    const view = bounded(chatView(row, people))
    const { found, used, older } = fill(provider.unreadMessages(row), message => brief(message, people))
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
  ...((shown.length < chats.length || shown.length === limit) && { older: shown.at(-1).row.last.seq }) }
}

export const tools = [
  {
    command: 'status', name: 'get_status', engine: true, schema: {},
    title: 'Check iMessage status',
    description: `Check the connection, whether you may send (access is read, ask or send), whether SMS works (sms is on, off, no_phone or unknown), and what the owner still has to set up, such as older history. Use it when another tool fails or the owner asks about the setup. The other tools work without it.`,
    async call({ provider, access, offline, local }) {
      const left = state => local ? nextStep(state) : { next: state.connected ? undefined : setupFirst }
      if (offline) return { connected: false, access, ...provider.counts(), problem: offline.message, ...left({ error: offline }) }
      const { connected = false, handles, problem, skipped_events } = await provider.checked?.() ?? provider.status()
      const fault = provider.engine?.problem
      const keychain = await provider.keychain?.()
      return { connected, access: provider.writable ? access : 'read', ...provider.counts(), handles, problem, skipped_events, ...keychain, ...await provider.sms?.(),
        ...((provider.mode === 'live' || (provider.mode === 'offline' && !configured())) && fault !== 'storage' && left(fault === 'signed_out' ? { error: { code: fault } } : { connected, ...keychain, provider })) }
    }
  },
  {
    command: 'chats', args: ['query'], name: 'list_chats',
    title: 'List chats',
    description: `List one-to-one and group chats, newest first, with the people in them, the last message and the unread count. Use it for recent conversations or to find a group. With unread it returns the unread messages of all chats: one call to catch up, without read_chat. To look up one person's phone or email, use find_contact.`,
    schema: { query: id.optional().describe('Chat name, or the name, phone or email of someone in it'),
      unread: z.boolean().optional().describe('Only chats with unread messages, with these as [time, from, text]. left_out counts missing older ones: pass older of that chat as before to read_chat'), before,
      limit: limit.unwrap().optional().describe('Up to 100. Default: 20, with unread as many as fit'),
      offset: cursor.default(0).describe('The next_offset value from the last result, to get more') },
    call({ provider, people }, { unread, ...input }) {
      if (unread) return provider.snapshot(() => unreadPage(provider, people, input))
      const { limit = 20, offset } = input
      const { chats } = provider.listChats({ ...input, limit })
      return { chats: chats.map(row => chatView(row, people)),
        ...(chats.length === limit && { next_offset: offset + limit }) }
    }
  },
  {
    command: 'read', args: ['chat'], name: 'read_chat',
    title: 'Read a chat',
    description: `Read the newest messages of one chat, in the order they were sent. Use it to catch up, before you reply, or to check that a message went out. It does not mark anything read. To find words in any chat, use search_messages.`,
    schema: { chat, since, before, limit: z.int().min(1).max(500).default(20).describe('How many to return, up to 500') },
    call({ provider, people }, { chat, since, before, limit }) {
      const row = people.findChat(chat)
      const latest = provider.latest()
      const { messages } = provider.messages({ chat: row.id, since: instant(since), before, limit })
      const head = bounded({ chat: row.id, name: people.title(row) })
      const { found, older } = fill(messages, m => bounded(messageView(m, people, { chat: false })), { limit, room: pageSize - size(head) })
      return { ...head, messages: found.map(item => item.view).toReversed(), older, cursor: latest }
    }
  },
  {
    command: 'search', args: ['query'], name: 'search_messages',
    title: 'Search messages',
    description: `Find messages that contain an exact word or phrase, in all chats or one, newest first. Use it when you know what was said but not where or when. To follow a conversation, use read_chat.`,
    schema: { query: z.string().trim().min(1).max(512).describe('Exact text to find, in any letter case. One distinctive word finds more than several'), chat: chat.optional(),
      from: id.optional().describe('Only from this sender: name, phone, email, or me for the owner'), since,
      until: when.optional().describe('Only before this time. A date includes that whole day'),
      before, limit },
    call({ provider, people }, { query, chat, from, since, until, before, limit }) {
      const { messages } = provider.messages({ query, chat: chat && people.findChat(chat).id,
        from: from && people.handles(from), since: instant(since), until: instant(until, true), before, limit })
      const { found, older } = fill(messages, m => bounded(messageView(m, people, { length: 300, around: query })), { limit })
      return { messages: found.map(item => item.view), older }
    }
  },
  {
    command: 'contacts', args: ['query'], name: 'find_contact',
    title: 'Find a contact',
    description: `Look up people by name, phone or email. Returns every phone and email of each match, and the chat with them if there is one. Use it to tell apart people who share a name. For groups, use list_chats.`,
    schema: { query: id.describe('Name, phone or email, or part of one'), limit },
    call({ provider, people }, { query, limit }) {
      const { contacts } = provider.listContacts({ query, limit, offset: 0 })
      return { contacts: contacts.map(row => contactView(row, people)) }
    }
  },
  {
    command: 'message', args: ['message'], name: 'get_message',
    title: 'Get one message',
    description: `Get one message in full, with its reactions, edits, and when it was delivered and read. Use it when a result says truncated, or to see whether someone has read what you sent.`,
    schema: { message },
    call: ({ provider, people }, input) => messageDetail(provider.message(provider.locate(input.message)), people)
  },
  {
    command: 'wait', name: 'wait_for_messages', receives: true,
    title: 'Wait for new messages',
    description: `Wait for a message that has not arrived yet, and return as soon as it does, or empty when the time is up. Use it to wait for an answer or watch for new messages. For messages that are already there, use read_chat. Messages sent with these tools are left out.`,
    schema: { chat: chat.optional(), after: cursor.optional().describe('The cursor value from the last result, so nothing is missed. Default: from now'),
      timeout: z.int().min(0).max(longestWait).default(defaultWait).describe(`Seconds to wait, up to ${longestWait}. To wait longer, call again with after`) },
    async call({ provider, people, signal, maxWait }, { chat, after, timeout }) {
      const seconds = Math.min(timeout, maxWait, longestWait)
      const { messages, cursor } = await provider.waitForMessages({
        chat: chat && people.findChat(chat).id, after, limit: 50, timeout: seconds * 1000, signal })
      const now = new People(provider.db)
      const remaining = timeout - seconds
      return { messages: messages.map(m => messageView(m, now)), cursor,
        ...(!messages.length && timeout > longestWait && { remaining_seconds: remaining,
          retry: { ...(chat && { chat }), after: cursor, timeout: Math.min(remaining, seconds) },
          next: 'This call cannot use Tasks. To keep waiting, call wait_for_messages with retry as the arguments.' }) }
    },
    later: {
      schema: { timeout: z.int().min(0).max(longestTask).default(defaultWait).describe('Seconds. Set longer for Tasks. Retry with after') },
      start: ({ provider, people }, { chat, after, timeout }) =>
        ({ input: { chat: chat && people.findChat(chat).id, after: after ?? provider.latest() }, seconds: timeout, note: 'Waiting for a message' }),
      look({ provider, people }, { chat, after }, over) {
        const { messages, cursor } = provider.arrivals({ chat, after, limit: 50 })
        if (!messages.length && !over) return { input: { chat, after: cursor } }
        return { result: { messages: messages.map(m => messageView(m, people)), cursor } }
      }
    }
  },
  {
    command: 'send', args: ['to', 'text'], name: 'send_message', write: true, engine: true,
    title: 'Send a message',
    hints: { destructiveHint: true },
    description: `Send text or files from the owner to one person or a group. It cannot be undone. state is sent, needs_approval (the owner must approve it first), unconfirmed (it may have gone out) or failed.`,
    schema: { to: z.union([id, z.array(id).min(1).max(32)]).describe('One chat ID, phone, email, or name of a person or group. A name that fits several people or chats sends nothing and returns them. A list of people means the group chat with exactly those people: the latest one if it exists, otherwise a new one'), text: text.optional(),
      reply_to: id.optional().describe('ID of the message this answers, in the same chat'), files: files.optional(),
      sms: z.boolean().optional().describe('Send as SMS or MMS through the iPhone of the owner instead of iMessage, for someone without iMessage. Default: how the last message of the chat came. No reply_to'),
      title: id.optional().describe('Group name, to pick one of several groups with the same people or name a new one'), request_id: retry },
    remote: { description: 'Send text from the owner to one person or a group. It cannot be undone. state is sent, needs_approval (the owner must approve it first), unconfirmed (it may have gone out) or failed.', without: { files: true } },
    call: (context, input) => act(context, 'send', input)
  },
  {
    command: 'react', args: ['message', 'reaction'], name: 'react', write: true, engine: true,
    title: 'React to a message',
    hints: { destructiveHint: true },
    description: `Add or remove a tapback or emoji reaction on one message. Everyone in the chat sees it, and it replaces an earlier reaction from the owner. Works in one-to-one and group iMessage chats, not SMS.`,
    schema: { message, reaction: z.string().refine(value => reactions.includes(value) || emoji.test(value))
      .describe(`${reactions.join(', ')}, or one emoji`), remove: z.boolean().optional().describe('Take the reaction off instead'), request_id: retry },
    call: (context, input) => act(context, 'react', input)
  },
  {
    command: 'mark-read', args: ['chat'], name: 'mark_read', write: true, engine: true,
    title: 'Mark a chat read',
    hints: { destructiveHint: true, idempotentHint: true },
    description: `Mark a chat read on all devices of the owner. In a one-to-one iMessage chat it also sends a read receipt, which the other person can see and you cannot take back. Groups and SMS have no read receipts. To just read messages, use read_chat.`,
    schema: { chat },
    call: (context, input) => act(context, 'mark-read', input)
  },
  {
    command: 'typing', args: ['chat'], name: 'set_typing', write: true, engine: true,
    title: 'Show or hide typing',
    hints: { destructiveHint: false, idempotentHint: true },
    description: `Show the people in an iMessage chat that a reply is being typed, or stop showing it. Use it before a reply that takes a while. SMS does not have it.`,
    schema: { chat, stop: z.boolean().optional().describe('Stop showing it') },
    call: (context, input) => act(context, 'typing', input)
  },
  {
    name: 'view_photo', reviewed: true, engine: true,
    title: 'Look at a photo',
    description: `See a photo from a message as an image, made smaller. Use it when the files of a message list a photo and what it shows matters. For videos and other files only the name and size are available, unless save_attachment is offered.`,
    schema: { message, part: cursor.optional().describe('The part value from the files of the message. Default: the first') },
    call: ({ provider }, { message, part }) =>
      provider.withAttachment({ ...provider.locate(message), part }, { size: 50 * 1024 ** 2, photo: true },
        async (path, { name }) => ({ name, image: await shrink(path) }))
  },
  {
    command: 'download', args: ['message'], name: 'save_attachment', saves: true, engine: true,
    title: 'Save an attachment',
    hints: { destructiveHint: false, openWorldHint: false },
    description: `Save a photo or file from a message to this machine and return its path. Use it to keep or open a file. To just look at a photo, use view_photo. An iPhone HEIC photo also comes as a JPEG (jpeg), and a Live Photo with its video (video), next to it. It never replaces an existing file.`,
    schema: { message, part: cursor.optional().describe('The part value from the files of the message. Default: the first'),
      out: z.string().min(1).max(1024).optional().describe('Path for the new file, or an existing folder. Default: the downloads folder') },
    call: ({ provider }, { message, ...input }) => provider.saveAttachment({ ...provider.locate(message), ...input })
  },
  {
    command: 'request', args: ['request_id'], name: 'get_request', reviewed: true,
    title: 'Check a request',
    description: `Check by request_id whether the owner approved a send or another action, and whether it went out. Use it after a result says needs_approval.`,
    schema: { request_id: request_id.describe('The request_id from the result of the action') },
    call({ provider, people, local }, input) {
      const { to, ...status } = requestView(provider.proposal(input.request_id), people, provider.mode)
      return local ? { ...status, to } : status
    }
  }
].map(tool => ({ ...tool, reviewed: tool.reviewed || tool.write, schema: z.strictObject(tool.schema) }))

export function schemaFor(tool, local, tasks) {
  if (tasks && tool.later?.schema) return tool.schema.extend(tool.later.schema)
  return !local && tool.remote ? tool.schema.omit(tool.remote.without) : tool.schema
}

export function parseInput(tool, input, local, longWait) {
  const schema = schemaFor(tool, local, longWait)
  const { data, error } = schema.safeParse(input)
  if (!error) return data
  check(!(longWait && tool.receives && error.issues[0].path[0] === 'timeout'), 'invalid_input',
    `timeout must be a whole number from 0 to ${longestTask} seconds. Without Tasks, wait at most ${longestWait} seconds per call.`)
  check(error.issues[0].code !== 'unrecognized_keys', 'invalid_input',
    `Unknown field. ${tool.name} takes ${Object.keys(schema.shape).join(', ') || 'no fields'}.`)
  throw error
}

export function prepare(provider, tool, { local = false, access = 'read', offline, maxWait = longestWait, signal } = {}) {
  if (tool.write || tool.saves || tool.reviewed) {
    check(provider.writable, 'read_only', setupFirst)
  }
  const level = typeof access === 'function' ? access : () => access
  if (tool.write) checkAccess(level())
  return { provider, local, access: level(), level, offline, maxWait, signal, people: new People(provider.db, provider.handles) }
}

export const tidy = (provider, result) => Object.fromEntries(Object.entries({ ...(provider.mode !== 'live' && { mode: provider.mode }), ...result })
  .filter(([, value]) => value !== undefined && value !== null))

export async function invoke(provider, tool, input, options = {}) {
  const args = parseInput(tool, input, options.local, options.modern)
  return tidy(provider, await tool.call(prepare(provider, tool, options), args))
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
  query: 'query must be non-empty text (1 to 512 characters).',
  text: 'text must be non-empty message text (1 to 4096 characters).',
  request_id: 'request_id must be 8 to 80 letters, numbers, hyphens, or underscores.',
  title: 'title must be non-empty text (up to 512 characters).',
  part: 'part must be a whole number 0 or greater from the message files list.',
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

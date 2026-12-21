import { z } from 'zod'
import { check, id, Problem } from './data.js'
import { act, checkAccess } from './send.js'
import { People } from './people.js'
import { chatView, contactView, messageDetail, messageView, requestView } from './view.js'

const reactions = ['love', 'like', 'dislike', 'laugh', 'emphasize', 'question']
const emoji = /^(?:\p{RGI_Emoji}|\p{Extended_Pictographic}|[0-9#*]\uFE0F?\u20E3)$/v
const chat = id.describe('Chat ID, phone, email or name')
const message = id.describe('Message ID')
const limit = z.int().min(1).max(100).default(20)
const cursor = z.int().nonnegative()
const when = z.string().max(40).describe('ISO date or time, or an age like 2h or 7d')
const text = z.string().min(1).max(4096).refine(value => value.trim().length > 0)
const request_id = z.string().regex(/^[a-zA-Z0-9_-]{8,80}$/)
const paths = z.array(z.string().min(1).max(1024)).min(1).max(10).describe('File paths on this machine')
const staged = z.array(z.strictObject({ digest: z.string().regex(/^[0-9a-f]{64}$/), name: id.regex(/^[^/\\]+$/) }))
  .min(1).max(10).describe('Files the owner staged with freebubbles stage')

const ages = { m: 60000, h: 3600000, d: 86400000, w: 604800000 }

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

const page = (rows, size) => rows.length === size ? rows.at(-1).seq : undefined

export const tools = [
  {
    command: 'status', name: 'get_status', engine: true, schema: {},
    description: 'Is iMessage connected, is history unlocked, can you send, and what to do next.',
    async call({ provider, access, offline }) {
      if (offline) return { connected: false, access, ...provider.counts(), next: offline.message }
      const { connected = false, handles, skipped_events } = provider.status()
      return { connected, access: provider.writable ? access : 'read', ...provider.counts(), handles, skipped_events,
        ...await provider.keychain?.(), next: provider.mode === 'offline' ? setupFirst : undefined }
    }
  },
  {
    command: 'chats', args: ['query'], name: 'list_chats',
    description: 'Recent chats with people, last message and unread count.',
    schema: { query: id.optional().describe('Name, phone or email'), unread: z.boolean().optional(), limit, offset: cursor.default(0) },
    call({ provider, people }, { offset, ...input }) {
      const { chats } = provider.listChats({ ...input, offset })
      return { chats: chats.map(row => chatView(row, people)),
        ...(chats.length === input.limit && { next_offset: offset + input.limit }) }
    }
  },
  {
    command: 'read', args: ['chat'], name: 'read_chat',
    description: 'Newest messages in a chat, oldest first. For older ones pass older back as before.',
    schema: { chat, since: when.optional(), before: cursor.optional(), limit },
    call({ provider, people }, { chat, since, before, limit }) {
      const row = people.findChat(chat)
      const latest = provider.latest()
      const { messages } = provider.messages({ chat: row.id, since: instant(since), before, limit })
      return { chat: row.id, name: people.title(row),
        messages: messages.toReversed().map(m => messageView(m, people, { chat: false })),
        older: page(messages, limit), cursor: latest }
    }
  },
  {
    command: 'search', args: ['query'], name: 'search_messages',
    description: 'Find messages by text, newest first.',
    schema: { query: z.string().trim().min(1).max(512), chat: chat.optional(),
      from: id.optional().describe('Phone, email, name or me'), since: when.optional(), until: when.optional(),
      before: cursor.optional(), limit },
    call({ provider, people }, { query, chat, from, since, until, before, limit }) {
      const { messages } = provider.messages({ query, chat: chat && people.findChat(chat).id,
        from: from && people.handles(from), since: instant(since), until: instant(until, true), before, limit })
      return { messages: messages.map(m => messageView(m, people, { length: 300, around: query })), older: page(messages, limit) }
    }
  },
  {
    command: 'contacts', args: ['query'], name: 'find_contact',
    description: 'Find a person by name, phone or email.',
    schema: { query: id, limit },
    call({ provider, people }, { query, limit }) {
      const { contacts } = provider.listContacts({ query, limit, offset: 0 })
      return { contacts: contacts.map(row => contactView(row, people)) }
    }
  },
  {
    command: 'message', args: ['message'], name: 'get_message',
    description: 'One message in full, with reactions, edits and receipts.',
    schema: { message },
    call: ({ provider, people }, input) => messageDetail(provider.message(provider.locate(input.message)), people)
  },
  {
    command: 'wait', name: 'wait_for_messages', receives: true,
    description: 'Wait for new messages. Returns when one arrives, or empty at the timeout. Pass cursor back as after.',
    schema: { chat: chat.optional(), after: cursor.optional().describe('Default: from now'),
      timeout: z.int().min(0).max(600).default(30).describe('Seconds') },
    async call({ provider, people, signal, maxWait }, { chat, after, timeout }) {
      const { messages, cursor } = await provider.waitForMessages({
        chat: chat && people.findChat(chat).id, after, limit: 50, timeout: Math.min(timeout, maxWait) * 1000, signal })
      const now = new People(provider.db)
      return { messages: messages.map(m => messageView(m, now)), cursor }
    }
  },
  {
    command: 'send', args: ['to', 'text'], name: 'send_message', write: true, engine: true,
    description: 'Send text or files to a person or group. A list of people means a group chat. To retry, reuse the request_id from the result.',
    schema: { to: z.union([id, z.array(id).min(1).max(32)]).describe('Chat ID, phone, email or name'), text: text.optional(),
      reply_to: message.optional(), files: paths.optional(), sms: z.boolean().optional(),
      title: id.optional().describe('Name for a new group'), request_id: request_id.optional() },
    remote: { files: staged.optional() },
    call: (context, input) => act(context, 'send', input)
  },
  {
    command: 'react', args: ['message', 'reaction'], name: 'react', write: true, engine: true,
    description: 'React to a message.',
    schema: { message, reaction: z.string().refine(value => reactions.includes(value) || emoji.test(value))
      .describe(`${reactions.join(', ')} or an emoji`), remove: z.boolean().optional(), request_id: request_id.optional() },
    call: (context, input) => act(context, 'react', input)
  },
  {
    command: 'mark-read', args: ['chat'], name: 'mark_read', write: true, engine: true,
    description: 'Mark a chat read. The sender sees a read receipt.',
    schema: { chat },
    call: (context, input) => act(context, 'mark-read', input)
  },
  {
    command: 'typing', args: ['chat'], name: 'set_typing', write: true, engine: true,
    description: 'Show that you are typing, or stop.',
    schema: { chat, stop: z.boolean().optional() },
    call: (context, input) => act(context, 'typing', input)
  },
  {
    command: 'download', args: ['message'], name: 'save_attachment', saves: true, engine: true,
    description: 'Save a file from a message. Returns its path.',
    schema: { message, part: cursor.optional().describe('From files. Default: the first'), out: z.string().min(1).max(1024).optional()
      .describe('New file path. Default: the downloads folder') },
    call: ({ provider, local }, { message, ...input }) => provider.saveAttachment({ ...provider.locate(message), ...input }, local)
  },
  {
    command: 'request', args: ['request_id'], name: 'get_request', reviewed: true,
    description: 'Did the owner approve a send, and did it go out.',
    schema: { request_id },
    call({ provider, people, local }, input) {
      const { to, ...status } = requestView(provider.proposal(input.request_id), people, provider.mode)
      return local ? { ...status, to } : status
    }
  }
].map(tool => ({ ...tool, reviewed: tool.reviewed || tool.write, schema: z.strictObject(tool.schema),
  remote: tool.remote && z.strictObject({ ...tool.schema, ...tool.remote }) }))

export const schemaFor = (tool, local) => !local && tool.remote || tool.schema

export function parseInput(tool, input, local) {
  const schema = schemaFor(tool, local)
  const { data, error } = schema.safeParse(input)
  if (!error) return data
  check(error.issues[0].code !== 'unrecognized_keys', 'invalid_input',
    `Unknown field. ${tool.name} takes ${Object.keys(schema.shape).join(', ') || 'no fields'}.`)
  throw error
}

export async function invoke(provider, tool, input, { local = false, access = 'read', offline, maxWait = 600, signal } = {}) {
  const args = parseInput(tool, input, local)
  if (tool.write || tool.saves || tool.reviewed) {
    check(provider.writable, 'read_only', setupFirst)
  }
  const level = typeof access === 'function' ? access : () => access
  if (tool.write) checkAccess(level())
  const context = { provider, local, access: level(), level, offline, maxWait, signal, people: new People(provider.db, provider.handles) }
  const result = await tool.call(context, args)
  return Object.fromEntries(Object.entries({ ...(provider.mode !== 'live' && { mode: provider.mode }), ...result })
    .filter(([, value]) => value !== undefined && value !== null))
}

const hints = {
  limit: 'limit must be a whole number from 1 to 100.',
  offset: 'offset must be a whole number 0 or greater.',
  before: 'before must be the older value from the last page.',
  after: 'after must be a whole number 0 or greater. Use the cursor from the last call.',
  timeout: 'timeout must be 0 to 600 seconds.',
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

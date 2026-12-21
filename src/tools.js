import { z } from 'zod'
import { id, Problem } from './data.js'

const limit = z.int().min(1).max(100).default(20).describe('Maximum rows, 1 to 100.')
const offset = z.int().nonnegative().default(0)
const chat = id.describe('Exact ID from list_chats, not a contact name.')
const target = id.describe('Exact message ID from this chat.')
const address = z.string().max(256).regex(/^(?:(?:tel:)?\+[1-9]\d{6,14}|(?:mailto:)?[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})$/)
const query = z.string().trim().min(1).max(512).describe('Literal substring. ASCII case insensitive.')
const text = z.string().min(1).max(4096).refine(value => value.trim().length > 0)
const request_id = z.string().regex(/^[a-zA-Z0-9_-]{8,80}$/)
  .describe('Choose a unique ID. Reuse it only to retry the same action.')

function read(command, name, description, shape, call) {
  return { command, name, description, schema: z.strictObject(shape), call, write: false }
}

function proposal(command, name, description, shape, mode) {
  return {
    ...read(command, name, description + ' Queues a five-minute request. Only the owner can approve it in a terminal.',
      { ...shape, request_id }, (provider, args) => provider.propose(command, args)),
    write: true, reviewed: true, mode
  }
}

export const tools = [
  read('status', 'get_status', 'Check the data mode, latest cursor and whether Messages in iCloud history is locked.',
    {}, async p => ({ ...p.status(), ...await p.keychain?.() })),
  read('chats', 'list_chats', 'List chats and group members.',
    { limit, offset }, (p, args) => p.listChats(args)),
  read('contacts', 'list_contacts', 'Find contacts by name or handle. Omit query to list all pages.',
    { query: query.default(''), limit, offset }, (p, args) => p.listContacts(args)),
  read('history', 'get_history', 'Read one chat by message time, newest first. Pass cursor as before for older rows.',
    { chat, before: z.int().positive().optional(), limit }, (p, args) => p.messages(args)),
  read('message', 'get_message', 'Read one message with its parts, receipts, reactions and events.',
    { chat, target }, (p, args) => p.message(args)),
  read('search', 'search_messages', 'Search plain text, optionally in one chat. Page backwards with before.',
    { query, chat: chat.optional(), before: z.int().positive().optional(), limit }, (p, args) => p.messages(args)),
  read('watch', 'list_changes', 'Poll for insertions after a sequence number. Keep the previous cursor on an empty page.',
    { after: z.int().nonnegative(), chat: chat.optional(), limit }, (p, args) => p.messages(args)),
  { ...read('events', 'list_events', 'Poll stored live events such as edits, unsends, renames and member changes after an event cursor. Keep the previous cursor on an empty page.',
    { after: z.int().nonnegative().default(0), chat: chat.optional(), limit }, (p, args) => p.events(args)), mode: 'live' },
  { ...read('request', 'get_request', 'Check a known request ID for review state and expiry. No draft contents.',
    { request_id }, (p, args) => p.proposal(args.request_id)), reviewed: true },
  { ...read('chat', 'get_chat', 'Inspect one live chat and its current participants.',
    { chat }, (p, args) => p.chat(args.chat)), mode: 'live' },
  proposal('direct', 'propose_direct', 'Propose an iMessage to one exact address.', { address, text }, 'live'),
  proposal('send', 'propose_message', 'Propose a new message in an existing chat.', { chat, text }),
  proposal('reply', 'propose_reply', 'Propose a reply to one message.', { chat, target, text }, 'demo'),
  proposal('group', 'propose_group', 'Propose a group with at least two distinct participant handles.',
    { title: id, members: z.array(id).min(2).max(32).refine(values => new Set(values).size === values.length) }, 'demo'),
  proposal('file', 'propose_file', 'Propose a staged file by SHA-256 digest and display name. No filesystem access.',
    { chat, digest: z.string().regex(/^[0-9a-f]{64}$/), name: id.regex(/^[^/\\]+$/) }, 'demo'),
  proposal('tapback', 'propose_tapback', 'Propose a reaction to one message.',
    { chat, target, reaction: z.enum(['love', 'like', 'dislike', 'laugh', 'emphasize', 'question']) }, 'demo')
]

export async function invoke(provider, tool, input) {
  if (provider.engine?.failure) throw provider.engine.failure
  if (tool.reviewed && !provider.writable) {
    throw new Problem('read_only', 'Offline archives cannot send or simulate.')
  }
  if (tool.mode && tool.mode !== provider.mode) throw new Problem('unsupported_action', `Use ${tool.mode} mode for this command.`)
  return { mode: provider.mode, ...await tool.call(provider, tool.schema.parse(input)) }
}

const hints = {
  limit: 'limit must be a whole number from 1 to 100.',
  offset: 'offset must be a whole number 0 or greater.',
  before: 'before must be a positive whole number.',
  after: 'after must be a whole number 0 or greater.',
  chat: 'chat must be a non-empty chat ID (up to 512 characters).',
  target: 'target must be a non-empty message ID (up to 512 characters).',
  query: 'query must be non-empty text (1 to 512 characters).',
  text: 'text must be non-empty message text (1 to 4096 characters).',
  address: 'address must be an email or international phone number starting with +.',
  request_id: 'request_id must be 8 to 80 letters, numbers, hyphens, or underscores.',
  title: 'title must be non-empty text (up to 512 characters).',
  members: 'members must list 2 to 32 distinct non-empty handles.',
  digest: 'digest must be a 64-character lowercase hexadecimal SHA-256 hash.',
  name: 'name must be a non-empty file name without / or \\.',
  reaction: 'reaction must be one of love, like, dislike, laugh, emphasize, or question.'
}

function describeIssue(issue) {
  const field = issue.path[0]
  if (Object.hasOwn(hints, field)) return hints[field]
  if (issue.code === 'unrecognized_keys') return 'Unexpected option or field. Check the command with --help.'
  return 'Check the input format and required fields. See freebubbles --help.'
}

export function failure(error) {
  if (error instanceof Problem) return { code: error.code, message: error.message, ...(error.reason && { reason: error.reason }) }
  if (error instanceof z.ZodError) {
    return { code: 'invalid_input', message: describeIssue(error.issues[0]) }
  }
  if (error.code === 'EADDRINUSE') return { code: 'port_in_use', message: 'Choose a free loopback port.' }
  return { code: 'operation_failed', message: 'Check file permissions, input format and available space.' }
}

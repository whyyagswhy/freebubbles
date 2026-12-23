import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { check, directory } from './data.js'

export const accessChoices = {
  read: 'Agents on this machine can read but not send.',
  ask: 'You approve each send with freebubbles approve, in a terminal.',
  send: 'Agents on this machine send at once, without asking you.'
}

const path = storage => join(directory(storage), 'access')

export const accessChosen = storage => existsSync(path(storage))

export function readAccess(storage) {
  try {
    const level = readFileSync(path(storage), 'utf8').trim()
    return Object.hasOwn(accessChoices, level) ? level : 'read'
  } catch (error) {
    if (error.code === 'ENOENT') return 'ask'
    throw error
  }
}

export function saveAccess(storage, level) {
  check(Object.hasOwn(accessChoices, level), 'usage', 'Choose read, ask or send.')
  const temp = `${path(storage)}.${process.pid}`
  writeFileSync(temp, level + '\n', { flag: 'wx', mode: 0o600 })
  renameSync(temp, path(storage))
  return level
}

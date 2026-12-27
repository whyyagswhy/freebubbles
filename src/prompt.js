import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'

async function stopped(error) {
  if (error.code !== 'ABORT_ERR') throw error
  const { Problem } = await import('./data.js')
  throw Object.assign(new Problem('cancelled', 'Stopped.'), { interrupted: true })
}

export async function askLine(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await rl.question(question)).trim()
  } catch (error) {
    return await stopped(error)
  } finally {
    rl.close()
  }
}

export async function askYes(question) {
  const answer = (await askLine(`${question} [y/N] `)).toLowerCase()
  return { y: true, yes: true, n: false, no: false }[answer]
}

export async function askHidden(question) {
  const { stdin, stdout } = process
  const nowhere = new Writable({ write: (chunk, encoding, done) => done() })
  // This turns the echo of the terminal off, so it has to come before the question.
  const rl = createInterface({ input: stdin, output: nowhere, terminal: true, historySize: 0 })
  try {
    const answer = rl.question('')
    stdout.write(question)
    const value = await answer
    // A paste can go on after its first line. The rest must not show up either.
    await sleep(100)
    return value.replaceAll('\t', '')
  } catch (error) {
    return await stopped(error)
  } finally {
    rl.close()
    stdout.write('\n')
  }
}

import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { storeRoot } from './store.js'

const held = new Set()

export function lockPath(repo, env = process.env) {
  const key = createHash('sha256').update(realpathSync.native(repo)).digest('hex').slice(0, 16)
  return join(storeRoot(env), 'locks', `${key}.json`)
}

function readHolder(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

// shortcut: only the spec-gate process is checked; on Windows a test runner can outlive a killed
// spec-gate and overlap the next run (on macOS and Linux it ends with it, see runPosix); record
// the runner here if this recurs.
function alive(pid) {
  if (!Number.isInteger(pid) || pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

// The lock is linked from a finished temp file, so no process ever reads a half-written one.
function acquire(path, holder) {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify(holder))
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        linkSync(temp, path)
        return
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
      const current = readHolder(path)
      if (current && alive(current.pid)) {
        throw new Error(
          `${holder.command}: spec-gate ${current.command} (pid ${current.pid}, started ${current.started}) is running tests in this working tree; run ${holder.command} again when it ends. If that process is gone, delete ${path}`,
        )
      }
      // Rereading first keeps a lock that another process took over a moment ago.
      if (JSON.stringify(readHolder(path)) === JSON.stringify(current)) rmSync(path, { force: true })
    }
    throw new Error(`${holder.command}: could not take the test lock ${path}; try again`)
  } finally {
    rmSync(temp, { force: true })
  }
}

// Every test run in a working tree writes the same report file, and two suites at once load the
// machine until tests time out, so one spec-gate command at a time runs tests in a tree.
export function withRepoLock(repo, command, env, work) {
  const path = lockPath(repo, env)
  if (held.has(path)) return work()
  const holder = { pid: process.pid, command, repo, started: new Date().toISOString() }
  acquire(path, holder)
  held.add(path)
  try {
    return work()
  } finally {
    held.delete(path)
    if (JSON.stringify(readHolder(path)) === JSON.stringify(holder)) rmSync(path, { force: true })
  }
}

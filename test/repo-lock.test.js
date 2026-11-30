import { it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { lockPath, withRepoLock } from '../cli/lib/repo-lock.js'
import { tempDir } from './helpers.js'

const store = () => ({ SPEC_GATE_HOME: tempDir('sg-lock-home-') })

function holdLock(repo, env, pid, command = 'verify') {
  const path = lockPath(repo, env)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ pid, command, repo, started: '2026-11-30T10:00:00.000Z' }))
  return path
}

function liveChild() {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
  return child
}

const deadPid = () => spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).stdout.trim()

it('withRepoLock runs the work and removes its lock, also when the work throws', () => {
  const repo = tempDir('sg-lock-repo-')
  const env = store()
  assert.equal(withRepoLock(repo, 'verify', env, () => existsSync(lockPath(repo, env))), true)
  assert.equal(existsSync(lockPath(repo, env)), false)
  assert.throws(() => withRepoLock(repo, 'verify', env, () => { throw new Error('boom') }), /boom/)
  assert.equal(existsSync(lockPath(repo, env)), false)
})

it('withRepoLock stops when a live process holds the working tree, and leaves its lock', () => {
  const repo = tempDir('sg-lock-repo-')
  const env = store()
  const child = liveChild()
  try {
    const path = holdLock(repo, env, child.pid)
    let ran = false
    assert.throws(() => withRepoLock(repo, 'tests adopt', env, () => { ran = true }), new RegExp(`tests adopt: spec-gate verify \\(pid ${child.pid}, started 2026-11-30T10:00:00.000Z\\) is running tests in this working tree`))
    assert.equal(ran, false)
    assert.equal(existsSync(path), true)
  } finally {
    child.kill()
  }
})

it('withRepoLock takes over a lock whose process has ended', () => {
  const repo = tempDir('sg-lock-repo-')
  const env = store()
  holdLock(repo, env, Number(deadPid()))
  assert.equal(withRepoLock(repo, 'verify', env, () => 'ran'), 'ran')
  assert.equal(existsSync(lockPath(repo, env)), false)
})

it('withRepoLock does not block another working tree, and a nested call in the same process', () => {
  const env = store()
  const first = tempDir('sg-lock-repo-')
  const second = tempDir('sg-lock-repo-')
  const result = withRepoLock(first, 'verify', env, () => [withRepoLock(second, 'verify', env, () => 'other tree'), withRepoLock(first, 'verify', env, () => 'nested')])
  assert.deepEqual(result, ['other tree', 'nested'])
})

import { it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { IN_OWN_GROUP, gitBash, runShell, spawnTool } from '../cli/lib/exec.js'
import { tempDir } from './helpers.js'

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // macOS answers EPERM for a process group that holds only processes not yet reaped.
    if (error.code === 'ESRCH' || (pid < 0 && error.code === 'EPERM')) return false
    throw error
  }
}

// Git Bash's $! is its own pid; the pid Windows knows is in /proc/<pid>/winpid.
const BG_PID = process.platform === 'win32' ? 'cat /proc/$!/winpid > bg.pid' : 'echo $! > bg.pid'

function goneWithin(pid, ms) {
  const deadline = Date.now() + ms
  while (isAlive(pid) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
  return !isAlive(pid)
}

it('runShell kills what a command left running in the background', () => {
  const dir = tempDir()
  const run = runShell(`sleep 30 >/dev/null 2>&1 & ${BG_PID}`, dir, 5)
  assert.equal(run.code, 0)
  assert.equal(goneWithin(Number(readFileSync(join(dir, 'bg.pid'), 'utf8')), 1000), true)
})

it('runShell kills the whole command when it times out', () => {
  const dir = tempDir()
  const run = runShell(`sleep 30 >/dev/null 2>&1 & ${BG_PID}; sleep 30`, dir, 1)
  assert.equal(run.timedOut, true)
  assert.ok(run.ms < 1800, `took ${run.ms} ms`)
  assert.equal(goneWithin(Number(readFileSync(join(dir, 'bg.pid'), 'utf8')), 1000), true)
})

const POSIX = process.platform !== 'win32'
const EXEC = fileURLToPath(new URL('../cli/lib/exec.js', import.meta.url))

async function until(check, ms) {
  const deadline = Date.now() + ms
  while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
  return check()
}

// A spec-gate running a command, as a process of its own so that it can be signalled. `ownGroup`
// makes it the leader of a process group, as a shell does for a command started at a terminal.
async function specGateRunning(command, ownGroup) {
  const dir = tempDir()
  writeFileSync(join(dir, 'run.mjs'), `import { runShell } from ${JSON.stringify(EXEC)}\nrunShell(${JSON.stringify(command)}, ${JSON.stringify(dir)}, 60)\n`)
  const specGate = spawn(process.execPath, [join(dir, 'run.mjs')], { stdio: 'ignore', detached: ownGroup })
  const pidFile = join(dir, 'leader.pid')
  assert.equal(await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '', 5000), true, 'the command did not start')
  return { specGate, group: -Number(readFileSync(pidFile, 'utf8')) }
}

async function endsWith(group, end) {
  try {
    end()
    assert.equal(await until(() => !isAlive(group), 3000), true, 'the command is still running')
  } finally {
    if (isAlive(group)) process.kill(group, 'SIGKILL')
  }
}

// A signal sent to spec-gate's pid reaches spec-gate alone. SIGKILL cannot be handled, so the
// command has to notice on its own that spec-gate is gone.
for (const signal of ['SIGTERM', 'SIGINT', 'SIGKILL']) {
  it(`runShell's command does not outlive a spec-gate ended by ${signal}`, { skip: !POSIX }, async () => {
    const { specGate, group } = await specGateRunning('echo $$ > leader.pid; sleep 30', false)
    await endsWith(group, () => specGate.kill(signal))
  })
}

// A terminal sends Ctrl-C, Ctrl-\\ and a hangup to every process of the foreground group at once.
for (const signal of ['SIGINT', 'SIGQUIT', 'SIGHUP']) {
  it(`runShell's command does not outlive a ${signal} sent to spec-gate's whole process group`, { skip: !POSIX }, async () => {
    const { specGate, group } = await specGateRunning('echo $$ > leader.pid; sleep 30', true)
    await endsWith(group, () => process.kill(-specGate.pid, signal))
  })
}

it('runShell returns when its command ends, though a background process still holds the output', () => {
  const dir = tempDir()
  const run = runShell(`sleep 30 & ${BG_PID}; echo started`, dir, 10)
  assert.equal(run.timedOut, false)
  assert.match(run.output, /started/)
  assert.equal(goneWithin(Number(readFileSync(join(dir, 'bg.pid'), 'utf8')), 1000), true)
})

it('runShell reports the exit code of its command, and none for one a signal ended', { skip: !POSIX }, () => {
  assert.equal(runShell('exit 7', tempDir(), 5).code, 7)
  assert.equal(runShell('kill -9 $$', tempDir(), 5).code, -1)
})

it('runShell reports no exit code for a command it had to end', { skip: !POSIX }, () => {
  assert.equal(runShell('sleep 30', tempDir(), 1).code, -1)
  assert.equal(runShell('head -c 70000000 /dev/zero', tempDir(), 30).code, -1)
})

// The leader exits at once while its child is still starting 200 processes, so the kill of the
// group lands in the middle of a fork.
it('runShell kills a process the command was starting as it ended', { skip: !POSIX }, () => {
  const forking = "echo $$ > leader.pid; exec perl -e 'fork and exit; for (1..200) { fork or do { sleep 30; exit } } sleep 30' >/dev/null 2>&1"
  for (let round = 0; round < 5; round++) {
    const dir = tempDir()
    runShell(forking, dir, 10)
    const group = -Number(readFileSync(join(dir, 'leader.pid'), 'utf8'))
    try {
      assert.equal(goneWithin(group, 1000), true, `round ${round}: a process of the command is still running`)
    } finally {
      if (isAlive(group)) process.kill(group, 'SIGKILL')
    }
  }
})

it('the wrapper starts no command for a spec-gate that is not its parent', { skip: !POSIX }, () => {
  const result = spawnSync('perl', ['-e', IN_OWN_GROUP, '0', '/bin/sh', '-c', 'echo started; sleep 30'], { timeout: 3000, encoding: 'utf8' })
  assert.equal(result.error, undefined)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /^spec-gate: perl was started by another program/)
})

it('a perl on PATH that runs perl as a child is refused, not taken for a failing test', { skip: !POSIX }, () => {
  const bin = tempDir('sg-bin-')
  writeFileSync(join(bin, 'perl'), '#!/bin/sh\n/usr/bin/perl "$@"\n')
  chmodSync(join(bin, 'perl'), 0o755)
  const path = process.env.PATH
  process.env.PATH = `${bin}${delimiter}${path}`
  try {
    assert.throws(() => runShell('exit 3', tempDir(), 5), /the perl on PATH must be perl itself/)
  } finally {
    process.env.PATH = path
  }
})

// Perl is made to signal itself as soon as its fork returns, the moment a signal must not be lost.
it('the wrapper ends its command when a signal lands right after its fork', { skip: !POSIX }, () => {
  const dir = tempDir()
  writeFileSync(join(dir, 'SignalAtFork.pm'), "BEGIN { *CORE::GLOBAL::fork = sub { my $pid = CORE::fork(); if ($pid) { open(my $out, '>', 'forked.pid'); print $out $pid; close $out; kill 'INT', $$ } $pid } } 1;\n")
  spawnSync('perl', ['-e', IN_OWN_GROUP, String(process.pid), '/bin/sh', '-c', 'sleep 30'], { cwd: dir, env: { ...process.env, PERL5LIB: dir, PERL5OPT: '-MSignalAtFork' }, stdio: 'ignore', timeout: 5000 })
  const command = Number(readFileSync(join(dir, 'forked.pid'), 'utf8'))
  try {
    assert.equal(goneWithin(command, 1000), true, 'the command is still running')
  } finally {
    if (isAlive(command)) process.kill(command, 'SIGKILL')
  }
})

it('runShell runs in a directory with spaces and Vietnamese letters', () => {
  const dir = join(tempDir(), 'Nguyễn Văn A')
  mkdirSync(dir)
  const run = runShell("printf 'Tiếng Việt' && pwd", dir, 10)
  assert.equal(run.code, 0)
  assert.match(run.output, /^Tiếng Việt/)
  assert.match(run.output, /Nguyễn Văn A/)
})

it('gitBash honours CLAUDE_CODE_GIT_BASH_PATH', () => {
  assert.equal(gitBash({ CLAUDE_CODE_GIT_BASH_PATH: process.execPath }), process.execPath)
})

it('gitBash names the env var when bash is missing', () => {
  const env = { CLAUDE_CODE_GIT_BASH_PATH: join(tempDir(), 'bash.exe'), PATH: '' }
  assert.throws(() => gitBash(env), /CLAUDE_CODE_GIT_BASH_PATH/)
})

it('spawnTool runs an extensionless shell script found on PATH', () => {
  const bin = tempDir('sg-bin-')
  writeFileSync(join(bin, 'fake-tool'), `#!/bin/sh\nprintf '%s|' "$@"\n`)
  chmodSync(join(bin, 'fake-tool'), 0o755)
  const result = spawnTool('fake-tool', ['a b', "it's", 'x"y'], { env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` }, encoding: 'utf8' })
  assert.equal(result.stdout, `a b|it's|x"y|`)
})

it('runShell passes quotes inside the command intact', () => {
  const run = runShell(`printf '%s|' "x\\"y" 'it'"'"'s' a\\ b`, tempDir(), 10)
  assert.equal(run.output, `x"y|it's|a b|`)
})

it('runShell kills a native process whose parent already exited', () => {
  const dir = tempDir()
  const orphan = "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { stdio: 'ignore', detached: false }); c.unref(); require('fs').writeFileSync('bg.pid', String(c.pid))"
  const run = runShell(`node -e "${orphan}"`, dir, 10)
  assert.equal(run.code, 0, run.output)
  assert.equal(goneWithin(Number(readFileSync(join(dir, 'bg.pid'), 'utf8')), 1000), true)
})

it('the test command does not see how it was passed in', () => {
  assert.equal(runShell('printf %s "${SPEC_GATE_COMMAND-unset}"', tempDir(), 10).output, 'unset')
})

const PYTHON = process.platform === 'win32' ? 'python' : 'python3'

it('runShell reads Vietnamese a Python test prints as UTF-8', () => {
  const run = runShell(`${PYTHON} -c "print('Ti\\u1ebfng Vi\\u1ec7t')"`, tempDir(), 30)
  assert.equal(run.code, 0, run.output)
  assert.equal(run.output.trim(), 'Tiếng Việt')
})

it('runShell reads Vietnamese a .NET console program prints as UTF-8', { skip: process.platform !== 'win32' && 'Windows PowerShell is .NET Framework, Windows only' }, () => {
  const run = runShell(`powershell -NoProfile -Command '[Console]::WriteLine("Ti" + [char]0x1EBF + "ng Vi" + [char]0x1EC7 + "t")'`, tempDir(), 30)
  assert.equal(run.code, 0, run.output)
  assert.equal(run.output.trim(), 'Tiếng Việt')
})

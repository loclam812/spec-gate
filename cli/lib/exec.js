import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { spawnInJob } from './windows-job.js'

export function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
  }).trim()
}

export function tryGit(cwd, args) {
  try {
    return git(cwd, args)
  } catch {
    return null
  }
}

// A measured repository's tests must not inherit the caller's Node test-runner context:
// with NODE_TEST_CONTEXT set, a nested `node --test` reports to a parent and exits 0 on failure.
function childEnv() {
  const { NODE_TEST_CONTEXT, ...env } = process.env
  return env
}

// Git for Windows keeps git under <root>/mingw64/libexec/git-core and bash under <root>/bin.
function bashBesideGit(env) {
  try {
    const execPath = execFileSync('git', ['--exec-path'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return join(execPath, '..', '..', '..', 'bin', 'bash.exe')
  } catch {
    return null
  }
}

export function gitBash(env = process.env) {
  const found = [env.CLAUDE_CODE_GIT_BASH_PATH, bashBesideGit(env)].find((path) => path && existsSync(path))
  if (!found) throw new Error('Git Bash not found: install Git for Windows or set CLAUDE_CODE_GIT_BASH_PATH')
  return found
}

const SPAWN_OPTIONS = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }

// The command runs as the leader of its own process group (spawnSync cannot detach), and perl
// kills the whole group once the command ends: a server or a sleep a test leaves behind must not
// hold a port or a lock into the next file's run. Perl stays behind in spec-gate's group and
// kills the command's group too when it is signalled (a timeout, Ctrl-C) or when spec-gate is
// gone: node dies inside spawnSync without a chance to clean up. Node's pid is passed in, since
// node may be gone before perl could ask for it. The handlers are set before the fork, where a
// signal would otherwise end perl and leave the new child, and only note the signal: perl holds
// a signal back while its handler runs. The kill repeats until the group is empty, since a
// process being forked as it lands is missed. When the command did not exit by itself perl ends
// by SIGKILL, which reads as no exit code and leaves no crash report. A perl that a script on
// PATH started as its child would end every command at once, so it starts none and says why.
const STARTED_BY_ANOTHER = 'spec-gate: perl was started by another program'
export const IN_OWN_GROUP = `
use POSIX ':sys_wait_h';
my $parent = shift @ARGV;
if (getppid() != $parent) { print STDERR "${STARTED_BY_ANOTHER}\\n"; exit 1 }
my $signalled;
$SIG{$_} = sub { $signalled = 1 } for qw(TERM INT HUP QUIT);
$SIG{CHLD} = sub {};
my $pid = fork();
defined $pid or die "fork: $!";
if (!$pid) { setpgrp(0, 0); exec @ARGV; exit 127 }
setpgrp($pid, $pid);
my $done;
until ($done = waitpid($pid, WNOHANG)) {
  last if $signalled || getppid() != $parent;
  select(undef, undef, undef, 0.1);
}
my $exited = $done > 0 && !($? & 127);
my $code = $? >> 8;
$SIG{CHLD} = 'DEFAULT';
for (1..20) {
  kill('KILL', -$pid) or last;
  select(undef, undef, undef, 0.01);
  waitpid($pid, WNOHANG);
}
exit($code) if $exited;
kill 'KILL', $$;
`

function runPosix(command, cwd, timeoutS) {
  const result = spawnSync('perl', ['-e', IN_OWN_GROUP, String(process.pid), '/bin/sh', '-c', command], { cwd, env: childEnv(), timeout: timeoutS * 1000, ...SPAWN_OPTIONS })
  if (result.error?.code === 'ENOENT') throw new Error('perl is required on PATH to run test commands')
  if (result.status === 1 && result.stderr === `${STARTED_BY_ANOTHER}\n`) throw new Error('the perl on PATH must be perl itself or a script that starts it with exec, not one that runs it as a child')
  return result
}

// Git Bash parses its Windows command line with its own quoting rules, so the command travels in
// the environment, where nothing re-parses it, and is unset before it runs.
const EVAL_FROM_ENV = '-c "__sg=$SPEC_GATE_COMMAND; unset SPEC_GATE_COMMAND; eval \\"$__sg\\""'

// Python writes a pipe in the ANSI code page unless told otherwise; the output is read as UTF-8.
function runWindows(command, cwd, timeoutS) {
  const env = { ...childEnv(), PYTHONIOENCODING: 'utf-8', SPEC_GATE_COMMAND: command }
  return spawnInJob(gitBash(), EVAL_FROM_ENV, { cwd, env, timeout: timeoutS * 1000, ...SPAWN_OPTIONS })
}

export function runShell(command, cwd, timeoutS) {
  const started = Date.now()
  const result = process.platform === 'win32' ? runWindows(command, cwd, timeoutS) : runPosix(command, cwd, timeoutS)
  return {
    code: result.status ?? -1,
    timedOut: result.error?.code === 'ETIMEDOUT',
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    ms: Date.now() - started,
  }
}

const EXEC_FROM_ENV =
  'tool=$SPEC_GATE_TOOL; args=(); i=0; while v=SPEC_GATE_ARG_$i; [ -n "${!v+x}" ]; do args+=("${!v}"); unset "$v"; i=$((i+1)); done; unset SPEC_GATE_TOOL; exec "$tool" "${args[@]}"'

// On Windows a program is started through Git Bash, which finds npm's extensionless shims and shell
// scripts that spawnSync cannot run. The name and arguments travel in the environment (Git Bash
// re-parses its command line with its own quoting rules), and no argument is rewritten as a path.
export function spawnTool(name, args, options) {
  if (process.platform !== 'win32') return spawnSync(name, args, options)
  const passed = Object.fromEntries(args.map((arg, i) => [`SPEC_GATE_ARG_${i}`, arg]))
  const env = { ...(options.env ?? process.env), ...passed, SPEC_GATE_TOOL: name, SPEC_GATE_COMMAND: EXEC_FROM_ENV, MSYS_NO_PATHCONV: '1', MSYS2_ARG_CONV_EXCL: '*' }
  return spawnInJob(gitBash(options.env), EVAL_FROM_ENV, { ...options, env })
}

export function isGreen(run) {
  return run.code === 0 && !run.timedOut
}

export function shellQuote(value) {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

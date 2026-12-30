import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { discoverProfile, screenNames } from './lib/profile.js'
import { riskSignals } from './lib/risk.js'
import { writeJson } from './lib/files.js'
import { createRun, latestRunId, loadState, runsDir } from './lib/run-store.js'
import { withRepoLock } from './lib/repo-lock.js'
import { verifyRun } from './lib/verify.js'
import { adoptTests, nextInstruction, submitStep } from './lib/tests-steps.js'
import { runBlindQc } from './lib/qc-runner.js'
import { amendTest, dropCase } from './lib/drop-case.js'
import { projectDir, repoSlug } from './lib/store.js'
import { bugSkill, findKnowledge, staleness, testSkill, knowledgeErrors, knowledgePaths } from './lib/knowledge.js'
import { renderPrompt } from './lib/candidate.js'

const OPTIONS = {
  repo: { type: 'string', default: '.' },
  run: { type: 'string' },
  request: { type: 'string' },
  'request-file': { type: 'string' },
  answers: { type: 'string' },
  approve: { type: 'boolean', default: false },
  reject: { type: 'string' },
  case: { type: 'string' },
  reason: { type: 'string' },
  'user-disputed': { type: 'boolean' },
  file: { type: 'string', multiple: true },
  'old-skill': { type: 'string' },
}

const USAGE = 'usage: spec-gate tests <start|next|submit|qc|status|drop|amend|adopt> [--repo <path>] [--run <id>] [--request "<text>" | --request-file <path>] [--answers <file>] [--approve | --reject "<why>"] [--case <id> --reason "<why>" [--user-disputed]] [--file <test> ...]'

const print = (out, value) => out.write(`${JSON.stringify(value, null, 2)}\n`)

function openRun(values, env, picking) {
  const repo = resolve(values.repo)
  const slug = repoSlug(repo)
  const dir = join(runsDir(slug, env), values.run ?? latestRunId(slug, env, repo, picking))
  return { dir, repo, env, state: loadState(dir) }
}

function newRun(command, values, rest, env) {
  const repo = resolve(values.repo)
  const request = values['request-file'] ? readFileSync(values['request-file'], 'utf8') : (values.request ?? rest.join(' '))
  if (!request.trim()) throw new Error(`${command}: give the request with --request "<text>" or --request-file <path>`)
  const signals = riskSignals(request, { screens: screenNames(repo) })
  return { repo, signals, created: createRun(repoSlug(repo), env, { request, repo, signals }) }
}

function start(values, rest, env, out) {
  const { created, signals } = newRun('start', values, rest, env)
  print(out, { run: created.id, risk: signals })
  return 0
}

function blindQc(values, env, out) {
  const run = openRun(values, env)
  const instruction = nextInstruction(run)
  if (instruction.kind !== 'agent' || instruction.step !== 'qc') throw new Error(`qc: run ${run.state.id} is at step ${run.state.step}, not waiting for the QC`)
  const { failure } = runBlindQc(run, instruction, { env })
  if (failure) {
    print(out, { step: run.state.step, errors: [failure] })
    return 1
  }
  const { state, errors } = submitStep(openRun(values, env))
  print(out, { step: state.step, errors })
  return errors.length > 0 ? 1 : 0
}

function adopt(values, rest, env, out) {
  const files = values.file ?? []
  if (files.length === 0) throw new Error('adopt: give each test file with --file <path>')
  const { created, step, errors } = withRepoLock(resolve(values.repo), 'tests adopt', env, () => {
    const { created, repo } = newRun('adopt', values, rest, env)
    return { created, ...adoptTests({ dir: created.dir, repo, env, state: created.state }, files) }
  })
  print(out, errors.length > 0 ? { run: created.id, step, errors } : { run: created.id, step, report: join(created.dir, 'report.md') })
  return errors.length > 0 ? 1 : 0
}

export function runTests(argv, { env = process.env, out = process.stdout } = {}) {
  const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true })
  const [command, ...rest] = positionals
  if (command === 'start') return start(values, rest, env, out)
  if (command === 'adopt') return adopt(values, rest, env, out)
  if (command === 'next') {
    print(out, nextInstruction(openRun(values, env)))
    return 0
  }
  if (command === 'submit') {
    const run = openRun(values, env)
    const submit = () => submitStep(run, { answers: values.answers, approve: values.approve, reject: values.reject })
    const { state, errors } = run.state.step === 'write-tests' ? withRepoLock(run.repo, 'tests submit', env, submit) : submit()
    print(out, { step: state.step, errors })
    return errors.length > 0 ? 1 : 0
  }
  if (command === 'amend') {
    const [file] = values.file ?? []
    print(out, amendTest(openRun(values, env), { file, reason: values.reason }))
    return 0
  }
  if (command === 'drop') {
    print(out, dropCase(openRun(values, env), { id: values.case, reason: values.reason, userDisputed: Boolean(values['user-disputed']) }))
    return 0
  }
  if (command === 'qc') return blindQc(values, env, out)
  if (command === 'status') {
    print(out, openRun(values, env).state)
    return 0
  }
  throw new Error(USAGE)
}

const STALE_PICK_HOURS = 24

// Without --run, verify checks the latest run of the tree, which can belong to a change finished days ago.
function stalePick(run) {
  const [, date, time, ms] = run.state.id.match(/^(\d{8})-(\d{6})-(\d{3})-/) ?? []
  if (!date) return null
  const started = Date.parse(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}T${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4)}.${ms}Z`)
  const hours = (Date.now() - started) / 3_600_000
  if (!(hours >= STALE_PICK_HOURS)) return null
  const days = Math.floor(hours / 24)
  const request = readFileSync(join(run.dir, 'request.md'), 'utf8').split('\n').find((line) => line.trim())?.trim().slice(0, 120) ?? ''
  return `verify picked run ${run.state.id}, the latest of this working tree, which started ${days} day${days === 1 ? '' : 's'} ago for "${request}". If that is not the change being checked, pass --run <id>.`
}

// Looking past a stuck run can land on the run of an earlier change, so the pick is named.
function skippedStuck(run, env) {
  const newest = latestRunId(repoSlug(run.repo), env, run.repo)
  return newest === run.state.id ? null : `verify looked past run ${newest}, which is stuck, and checked run ${run.state.id}, the last finished one of this working tree. If that is not the change being checked, pass --run <id>.`
}

export function runVerify(argv, { env = process.env, out = process.stdout } = {}) {
  const { values } = parseArgs({ args: argv, options: OPTIONS })
  const run = openRun(values, env, { pastStuck: true })
  if (run.state.step !== 'done') throw new Error(`verify: run ${run.state.id} is at step ${run.state.step}; finish spec-gate tests first`)
  const warning = values.run ? null : [skippedStuck(run, env), stalePick(run)].filter(Boolean).join(' ') || null
  const { ok } = withRepoLock(run.repo, 'verify', env, () => verifyRun(run, { warning }))
  print(out, { ok, report: join(run.dir, 'verify.md'), ...(warning ? { warning } : {}) })
  return ok ? 0 : 1
}

const LEARN_PROMPT = fileURLToPath(new URL('../prompts/learn-project.md', import.meta.url))
const KNOWLEDGE_USAGE = 'usage: spec-gate knowledge <path|check|draft> [--repo <path>] [--file <path>] [--old-skill <dir>]'

const skillFiles = (path) =>
  path.endsWith('SKILL.md') ? [path] : readdirSync(path, { recursive: true }).filter((entry) => entry.endsWith('SKILL.md')).map((entry) => join(path, entry))

const draftPath = (slug, env) => join(projectDir(slug, env), 'knowledge.draft.md')

function draftKnowledge(values, repo, slug, env) {
  const dir = projectDir(slug, env)
  mkdirSync(dir, { recursive: true })
  const output = draftPath(slug, env)
  const found = values['old-skill'] ? skillFiles(resolve(values['old-skill'])) : []
  rmSync(output, { force: true })
  const current = findKnowledge(repo, slug, env)?.path ?? null
  const prompt = renderPrompt(readFileSync(LEARN_PROMPT, 'utf8'), { repo, output, old_skills: found.length > 0 ? found.join(', ') : 'None.', current: current ?? 'None.' })
  const promptFile = join(dir, 'learn-project.prompt.md')
  writeFileSync(promptFile, prompt)
  return { prompt_file: promptFile, output, model: 'sonnet', current }
}

export function runKnowledge(argv, { env = process.env, out = process.stdout } = {}) {
  const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true })
  const repo = resolve(values.repo)
  const slug = repoSlug(repo)
  const [command] = positionals
  if (command === 'path') {
    const paths = knowledgePaths(repo, slug, env)
    const found = findKnowledge(repo, slug, env)
    print(out, { found: found !== null, path: found?.path ?? null, repo_path: paths.repo, store_path: paths.store, bug_skill: bugSkill(found?.text), test_skill: testSkill(found?.text), stale: staleness(found, repo, draftPath(slug, env)) })
    return 0
  }
  if (command === 'check') {
    const [file] = values.file ?? []
    if (!file) throw new Error('check: give the file with --file <path>')
    const errors = knowledgeErrors(readFileSync(resolve(file), 'utf8'))
    print(out, { errors })
    return errors.length > 0 ? 1 : 0
  }
  if (command === 'draft') {
    print(out, draftKnowledge(values, repo, slug, env))
    return 0
  }
  throw new Error(KNOWLEDGE_USAGE)
}

export function runProfile(argv, { env = process.env, out = process.stdout } = {}) {
  const { values } = parseArgs({ args: argv, options: { repo: { type: 'string', default: '.' } } })
  const repo = resolve(values.repo)
  const profile = discoverProfile(repo)
  writeJson(join(projectDir(repoSlug(repo), env), 'profile.json'), profile)
  print(out, profile)
  return 0
}

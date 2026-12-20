import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { spawnTool } from './exec.js'
import { writeJson } from './files.js'
import { answersText, specText } from './sample.js'
import { resetTree } from './workspace.js'

const BUILT_IN = fileURLToPath(new URL('../../candidates', import.meta.url))
const DEFAULTS = {
  prompt: 'prompt.md',
  model: 'opus',
  allowed_tools: ['Read', 'Grep', 'Glob', 'Edit', 'Write'],
  skill_dir: null,
  timeout_s: 1800,
  applies_to: null,
  needs_spec: true,
  driver: null,
}

export const PROMPT_FILE = 'SPEC_GATE_PROMPT.md'

export function loadCandidate(name, root) {
  const dir = [join(root, 'candidates', name), join(BUILT_IN, name)].find((candidateDir) =>
    existsSync(join(candidateDir, 'candidate.yaml')),
  )
  if (!dir) throw new Error(`candidate "${name}" not found in ${join(root, 'candidates')} or the built-in set`)
  const config = { ...DEFAULTS, ...(parse(readFileSync(join(dir, 'candidate.yaml'), 'utf8')) ?? {}) }
  return {
    ...config,
    name,
    dir,
    skill_dir: config.skill_dir ? resolve(dir, config.skill_dir) : null,
    promptTemplate: readFileSync(join(dir, config.prompt), 'utf8'),
  }
}

const candidateNames = (dir) =>
  existsSync(dir) ? readdirSync(dir).filter((name) => existsSync(join(dir, name, 'candidate.yaml'))) : []

// The built-in baseline always runs next to the store's own candidates; a store candidate with
// the same name replaces it.
export function listCandidates(root) {
  return [...new Set([...candidateNames(join(root, 'candidates')), ...candidateNames(BUILT_IN)])].sort()
}

export function appliesTo(candidate, slug) {
  return !Array.isArray(candidate.applies_to) || candidate.applies_to.includes(slug)
}

export function renderPrompt(template, vars) {
  return Object.entries(vars).reduce((text, [key, value]) => text.replaceAll(`{{${key}}}`, () => value), template)
}

export function headlessArgs(candidate) {
  return [
    '-p',
    `Read ${PROMPT_FILE} in the current directory and follow it exactly.`,
    '--output-format', 'stream-json',
    '--verbose',
    '--no-session-persistence',
    '--setting-sources', 'project',
    '--strict-mcp-config',
    '--permission-mode', 'acceptEdits',
    '--model', candidate.model,
    '--allowedTools', candidate.allowed_tools.join(','),
  ]
}

const PATH_KEYS = ['file_path', 'notebook_path', 'path']

function toolUses(node) {
  if (Array.isArray(node)) return node.flatMap(toolUses)
  if (node === null || typeof node !== 'object') return []
  const own = node.type === 'tool_use' ? [node] : []
  return [...own, ...Object.values(node).flatMap(toolUses)]
}

function parseLines(text) {
  return text.split('\n').flatMap((line) => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })
}

// Every claude call ends with a result event carrying its cost and duration; a driven run's
// transcript holds one per agent.
export function resultTotals(transcript) {
  const results = parseLines(transcript).filter((event) => event?.type === 'result')
  const sum = (key) => results.reduce((total, event) => total + (typeof event[key] === 'number' ? event[key] : 0), 0)
  return { usd: sum('total_cost_usd'), ms: sum('duration_ms') }
}

// A model alias such as opus resolves to a different model over time, so a run records the
// model and Claude Code version its session reported at start.
export function sessionInfo(transcript) {
  const init = parseLines(transcript).find((event) => event?.type === 'system' && event.subtype === 'init')
  return { model_id: init?.model ?? 'unknown', claude_code: init?.claude_code_version ?? 'unknown' }
}

const READ_TOOLS = ['Read', 'Grep', 'Edit']

export function readPaths(transcript, root) {
  return toolUses(parseLines(transcript))
    .filter((use) => READ_TOOLS.includes(use.name))
    .flatMap((use) => {
      const paths = PATH_KEYS.map((key) => use.input?.[key]).filter((value) => typeof value === 'string')
      return use.name === 'Grep' && paths.length === 0 ? ['.'] : paths
    })
    .map((value) => resolve(root, value))
}

function toolPaths(transcript, root) {
  return toolUses(parseLines(transcript))
    .flatMap((use) => (use.name === 'Glob' ? [...PATH_KEYS, 'pattern'] : PATH_KEYS).map((key) => use.input?.[key]))
    .filter((value) => typeof value === 'string')
    .map((value) => resolve(root, value))
}

function realOrSelf(path) {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

const within = (dirs) => (path) => dirs.some((dir) => path === dir || path.startsWith(`${dir}${sep}`))

export function pathsOutside(transcript, root) {
  const inside = within([resolve(root), realOrSelf(root)])
  return toolPaths(transcript, root).filter((path) => !inside(path))
}

// Only the places that can hold the answer count as a leak: the fixed tree, the store with other
// runs' tests and verdicts, and the source checkout. Scratch files a candidate writes to /tmp,
// or a library it reads from a module cache, are not.
export function watchedPaths(transcript, root, watched) {
  const touches = within(watched.flatMap((dir) => [resolve(dir), realOrSelf(dir)]))
  return toolPaths(transcript, root).filter(touches)
}

// Hidden trees are made unreadable for the run so the candidate cannot open the fixed code. A tree
// found already locked was left so by a run that died before its finally block; it is restored to
// an open mode rather than to the lock.
const OPEN = 0o755

export function withHidden(paths, run) {
  const modes = paths.filter(existsSync).map((path) => {
    const mode = statSync(path).mode & 0o777
    return [path, (mode & 0o700) === 0 ? OPEN : mode]
  })
  for (const [path] of modes) chmodSync(path, 0o000)
  try {
    return run()
  } finally {
    for (const [path, mode] of modes) chmodSync(path, mode)
  }
}

export function runCandidate(candidate, sample, preDir, outDir, { env = process.env, hide = [], watch = null } = {}) {
  resetTree(preDir)
  const skill = candidate.skill_dir ? basename(candidate.skill_dir) : ''
  if (candidate.skill_dir) {
    cpSync(candidate.skill_dir, join(preDir, '.claude', 'skills', skill), { recursive: true })
  }
  const prompt = renderPrompt(candidate.promptTemplate, {
    spec: candidate.needs_spec ? specText(sample) : '',
    answers: candidate.needs_spec ? answersText(sample) : '',
    feature: sample.feature ?? '',
    test_globs: sample.test_globs.join(', '),
    skill,
  })
  writeFileSync(join(preDir, PROMPT_FILE), prompt)
  const result = withHidden(hide, () =>
    spawnTool('claude', headlessArgs(candidate), {
      cwd: preDir,
      env: { ...env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: candidate.timeout_s * 1000,
      maxBuffer: 64 * 1024 * 1024,
    }),
  )
  mkdirSync(outDir, { recursive: true })
  writeFileSync(join(outDir, 'prompt.md'), prompt)
  writeFileSync(join(outDir, 'transcript.jsonl'), result.stdout ?? '')
  const transcript = result.stdout ?? ''
  const leaks = watch ? watchedPaths(transcript, preDir, watch) : pathsOutside(transcript, preDir)
  writeJson(join(outDir, 'leaks.json'), { outside: leaks })
  // claude traps SIGTERM and exits 143, so the status alone hides a timeout.
  if (result.error?.code === 'ETIMEDOUT') throw new Error(`claude timed out after ${candidate.timeout_s} s`)
  if (result.status !== 0) {
    const reason = result.status ?? result.error?.code
    throw new Error(`claude exited ${reason}: ${(result.stderr ?? '').slice(-2000)}`)
  }
}

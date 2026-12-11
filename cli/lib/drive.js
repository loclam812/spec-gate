import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, matchesGlob, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stringify } from 'yaml'
import { runTests } from '../tests.js'
import { spawnTool } from './exec.js'
import { LOCALE_DIR } from './qc-packet.js'
import { readPaths, renderPrompt, resultTotals, sessionInfo, watchedPaths, withHidden } from './candidate.js'
import { readJson, writeJson } from './files.js'
import { answersText, specFiles } from './sample.js'
import { resetTree } from './workspace.js'

const ANSWERER = fileURLToPath(new URL('../../prompts/answerer.md', import.meta.url))
const MAX_STEPS = 40
const END_KINDS = ['done', 'stuck', 'split']
// A driven run spawns several agents; it gets this many agent timeouts in total.
const RUN_TIMEOUT_FACTOR = 2
const ARTIFACTS = ['cases.yaml', 'decisions.md', 'events.jsonl', 'ready.md', 'report.md', 'state.json']
const SOURCE_EXTENSION = /\.(js|jsx|ts|tsx|go|py|java|kt|rb|cs|vue|svelte)$/

// The spec files become the request. Their source lines (see "Writing a sample") are provenance,
// not requirement, so they are left out of the sentences the BA must map.
function requestText(sample) {
  return specFiles(sample)
    .map((name) => readFileSync(join(sample.dir, 'spec', name), 'utf8').replace(/^Source:.*\n+/, '').trim())
    .join('\n\n')
}

function spawnAgent({ prompt, model, tools, timeoutS, cwd, home }, env, hide) {
  const result = withHidden(hide, () =>
    spawnTool(
      'claude',
      [
        '-p', prompt,
        '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
        '--setting-sources', 'project', '--strict-mcp-config', '--permission-mode', 'acceptEdits',
        '--add-dir', home, '--model', model, '--allowedTools', tools.join(','),
      ],
      { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: timeoutS * 1000, maxBuffer: 64 * 1024 * 1024 },
    ),
  )
  const transcript = result.stdout ?? ''
  const agent = { model, ...sessionInfo(transcript), transcript, usd: resultTotals(transcript).usd }
  if (result.error?.code === 'ETIMEDOUT') return { ...agent, failure: `claude timed out after ${timeoutS} s` }
  if (result.status !== 0) {
    return { ...agent, failure: `claude exited ${result.status ?? result.error?.code}: ${(result.stderr ?? '').trim().slice(-500)}` }
  }
  return agent
}

// The answerer sees only the questions and the answers file: its prompt is inline, it runs
// outside the tree, and it can write its answers but read nothing, so the buggy code cannot
// stand in for the product owner.
function answer(instruction, sample, home, env, hide, timeoutS) {
  rmSync(instruction.answers_file, { force: true })
  const prompt = renderPrompt(readFileSync(ANSWERER, 'utf8'), {
    questions: stringify(instruction.questions),
    answers: answersText(sample),
    output: instruction.answers_file,
  })
  return { step: 'answer', ...spawnAgent({ prompt, model: 'sonnet', tools: ['Write'], timeoutS, cwd: home, home }, env, hide) }
}

function cliFor(preDir, env) {
  return (...argv) => {
    const chunks = []
    runTests([...argv, '--repo', preDir], { env, out: { write: (text) => chunks.push(text) } })
    return JSON.parse(chunks.join(''))
  }
}

function timeLeft(timeoutS) {
  const deadline = Date.now() + timeoutS * RUN_TIMEOUT_FACTOR * 1000
  return () => {
    const left = Math.floor((deadline - Date.now()) / 1000)
    if (left <= 0) throw new Error(`driver: out of time after ${timeoutS * RUN_TIMEOUT_FACTOR} s`)
    return Math.min(timeoutS, left)
  }
}

// A candidate may carry its own knowledge file per sample, so two candidates can differ only in it.
function knowledgeFor(candidate, sample) {
  const own = candidate.dir ? join(candidate.dir, 'knowledge', `${sample.id}.md`) : null
  return own && existsSync(own) ? own : join(sample.dir, 'knowledge.md')
}

function placeKnowledge(candidate, sample, preDir) {
  const knowledge = knowledgeFor(candidate, sample)
  if (!existsSync(knowledge)) return null
  const target = join(preDir, '.claude', 'testing.md')
  const previous = existsSync(target) ? readFileSync(target, 'utf8') : null
  mkdirSync(join(preDir, '.claude'), { recursive: true })
  cpSync(knowledge, target)
  return { previous }
}

function restoreKnowledge(placed, preDir) {
  if (!placed) return
  const target = join(preDir, '.claude', 'testing.md')
  if (placed.previous === null) rmSync(target, { force: true })
  else writeFileSync(target, placed.previous)
}

function runDirOf(home, run) {
  const projects = join(home, 'projects')
  const slug = readdirSync(projects).find((name) => existsSync(join(projects, name, 'runs', run)))
  return join(projects, slug, 'runs', run)
}

const isDirectory = (path) => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true

function qcReads(agents, preDir, runDir) {
  const profilePath = runDir ? join(runDir, 'profile.json') : null
  const globs = profilePath && existsSync(profilePath) ? readJson(profilePath).stacks.flatMap((stack) => stack.test_globs) : []
  const isTest = (path) => globs.some((glob) => matchesGlob(path, glob))
  const transcript = agents.filter((agent) => agent.step === 'qc').map((agent) => agent.transcript).join('\n')
  const counts = (path) =>
    isDirectory(join(preDir, path))
      ? !LOCALE_DIR.test(`${path}/`) && !isTest(`${path}/`)
      : SOURCE_EXTENSION.test(path) && !LOCALE_DIR.test(path) && !isTest(path)
  const reads = readPaths(transcript, preDir)
    .map((path) => [relative(preDir, path), relative(realpathSync(preDir), path)].find((rel) => !rel.startsWith('..')))
    .filter((path) => path !== undefined && counts(path))
    .map((path) => path || '.')
  return [...new Set(reads)].sort()
}

function copyArtifacts(runDir, dest) {
  mkdirSync(dest, { recursive: true })
  for (const name of ARTIFACTS.filter((file) => existsSync(join(runDir, file)))) cpSync(join(runDir, name), join(dest, name))
}

// The first run is the whole request; after a split, each later run is one part of it.
function saveArtifacts({ home, runs, outDir, agents, watch, preDir, stuck }) {
  mkdirSync(join(outDir, 'spec-to-tests'), { recursive: true })
  const [runDir, ...partDirs] = runs.map((run) => runDirOf(home, run))
  if (runDir) copyArtifacts(runDir, join(outDir, 'spec-to-tests'))
  partDirs.forEach((dir, index) => copyArtifacts(dir, join(outDir, 'spec-to-tests', `part-${index + 1}`)))
  const transcript = agents.map((agent) => agent.transcript).join('\n')
  writeFileSync(join(outDir, 'transcript.jsonl'), transcript)
  writeJson(join(outDir, 'leaks.json'), { outside: watchedPaths(transcript, preDir, watch) })
  writeJson(join(outDir, 'cost.json'), {
    usd: agents.reduce((sum, agent) => sum + agent.usd, 0),
    agents: agents.map(({ step, model, model_id, claude_code, usd }) => ({ step, model, model_id, claude_code, usd })),
  })
  if (stuck) writeJson(join(outDir, 'stuck.json'), { reason: stuck })
  try {
    writeJson(join(outDir, 'qc-reads.json'), { reads: qcReads(agents, preDir, runDir) })
  } catch (error) {
    writeJson(join(outDir, 'qc-reads.json'), { reads: null, error: error.message })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

function endReason(last) {
  if (last.kind === 'stuck') return last.reason
  if (last.kind === 'split') return 'driver: a part of a split request split again'
  return last.kind === 'done' ? null : `driver: no end after ${MAX_STEPS} steps`
}

// Runs the tests flow headless inside the pre-fix tree until the tests are written. Its
// run store lives in a temporary home outside the watched paths, so agents reading their own
// prompt files are not leaks. A claude that fails ends the run with an error, as a prompted
// candidate's does, so batch retries it instead of scoring it empty. A split request is driven
// part by part in the same tree, as the skill tells a user to; each part gets its own deadline.
export function driveSpecToTests(candidate, sample, preDir, outDir, { env = process.env, hide = [], watch = [] } = {}) {
  resetTree(preDir)
  rmSync(outDir, { recursive: true, force: true })
  const home = mkdtempSync(join(tmpdir(), 'sg-drive-'))
  const runEnv = { ...env, SPEC_GATE_HOME: home, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }
  const requestFile = join(home, 'request.md')
  writeFileSync(requestFile, requestText(sample))
  const placed = placeKnowledge(candidate, sample, preDir)
  const cli = cliFor(preDir, runEnv)
  const agents = []
  const record = (agent) => {
    agents.push(agent)
    if (agent.failure) throw new Error(agent.failure)
  }
  const runs = []
  let stuck = null
  const driveOne = (file) => {
    const remainingS = timeLeft(candidate.timeout_s)
    const run = cli('start', '--request-file', file).run
    runs.push(run)
    const act = (instruction) => {
      if (instruction.kind === 'cli') return cli('submit', '--run', run)
      if (instruction.kind === 'approve') return cli('submit', '--run', run, '--approve')
      if (instruction.kind === 'ask') {
        record(answer(instruction, sample, home, runEnv, hide, remainingS()))
        return cli('submit', '--run', run, '--answers', instruction.answers_file)
      }
      if (instruction.kind === 'agent') {
        const prompt = `Read ${instruction.prompt_file} and do exactly what it says.`
        const spec = { prompt, model: instruction.model, tools: candidate.allowed_tools, timeoutS: remainingS(), cwd: preDir, home }
        record({ step: instruction.step, ...spawnAgent(spec, runEnv, hide) })
        return cli('submit', '--run', run)
      }
      throw new Error(`driver: unexpected instruction ${instruction.kind}`)
    }
    return Array.from({ length: MAX_STEPS }).reduce((previous) => {
      if (END_KINDS.includes(previous?.kind)) return previous
      const instruction = cli('next', '--run', run)
      if (!END_KINDS.includes(instruction.kind)) act(instruction)
      return instruction
    }, null)
  }
  try {
    const last = driveOne(requestFile)
    // shortcut: parts share the tree and restart case ids at C1, so a later part may rewrite an
    // earlier part's test file; give each part its own test directory if that loses catches.
    if (last.kind === 'split') {
      const reasons = last.requests.flatMap((request, index) => {
        const partFile = join(home, `request-part-${index + 1}.md`)
        writeFileSync(partFile, request)
        const reason = endReason(driveOne(partFile))
        return reason ? [`part ${index + 1}: ${reason}`] : []
      })
      stuck = reasons.length > 0 ? reasons.join('; ') : null
    } else {
      stuck = endReason(last)
    }
  } finally {
    try {
      saveArtifacts({ home, runs, outDir, agents, watch, preDir, stuck })
    } finally {
      restoreKnowledge(placed, preDir)
    }
  }
}

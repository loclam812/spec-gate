import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse, stringify } from 'yaml'
import { addsTokens, agentCost, costSince, findTranscripts } from './agent-cost.js'
import { renderPrompt } from './candidate.js'
import { casesDocErrors, decisionsOnRecord, highRiskAssumed, isSplit, MAX_QUESTIONS, readySummary, UX_SOURCE_UNASKED } from './cases.js'
import { withoutCase } from './drop-case.js'
import { git, tryGit } from './exec.js'
import { posixPath, readJson, writeJson } from './files.js'
import { findKnowledge, testSkill } from './knowledge.js'
import { discoverProfile, stackFor } from './profile.js'
import { buildQcPacket } from './qc-packet.js'
import { uiMentions } from './risk.js'
import { logEvent, readEvents } from './run-log.js'
import { saveState } from './run-store.js'
import { changedSince, didNotLoad, failureKind, hashFiles, runSuite, runTestFile, suiteTargets, wrongReasons } from './run-tests.js'
import { projectDir, repoSlug } from './store.js'
import { mentionsId, mockedImports, splitRequest } from './text.js'

const PROMPTS = fileURLToPath(new URL('../../prompts', import.meta.url))
const NO_KNOWLEDGE = 'No knowledge file was found; follow the conventions of the tests next to the code.'

export const FLOW = ['discover', 'qc', 'ready', 'write-tests', 'done']
const MAX_ATTEMPTS = 3
const MAX_QC_ROUNDS = 3
const AGENTS = {
  qc: { model: 'opus', output: 'cases.yaml', template: 'qc-blind.md' },
  'write-tests': { model: 'sonnet', output: 'tests.yaml', template: 'write-tests.md' },
}

const list = (value) => (Array.isArray(value) ? value : [])
const readText = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : '')
const at = (run, name) => join(run.dir, name)
const profileOf = (run) => readJson(at(run, 'profile.json'))
const advance = (run) => ({ step: FLOW[FLOW.indexOf(run.state.step) + 1] })
const stuck = (reason, patch = {}) => ({ step: 'stuck', patch: { ...patch, stuck_reason: reason } })

function readYaml(path) {
  if (!existsSync(path)) return undefined
  try {
    return parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

function readOutput(run, name) {
  const path = at(run, name)
  if (!existsSync(path)) return { errors: [`${run.state.step}: ${path} was not written`] }
  try {
    return { value: parse(readFileSync(path, 'utf8')) }
  } catch (error) {
    return { errors: [`${name} is not valid YAML: ${error.message.split('\n')[0]}`] }
  }
}

function qcContext(run) {
  return {
    sentenceIds: splitRequest(readText(at(run, 'request.md'))).map((sentence) => sentence.id),
    uiRequest: run.state.signals.ui,
    uiWords: uiMentions(readText(at(run, 'request.md'))),
    uxSourceAgreed: /\(about: ux-source\)/.test(readText(at(run, 'decisions.md'))),
    unknownAnswers: /^\s*Answer: unknown\b/im.test(readText(at(run, 'decisions.md'))),
    previous: readYaml(at(run, 'cases.yaml.prev')),
    round: run.state.qc_rounds ?? 0,
    answeredIds: [...readText(at(run, 'decisions.md')).matchAll(/^- (Q\w+) /gm)].map((match) => match[1]),
    decisionsRecorded: decisionsOnRecord(readText(at(run, 'decisions.md')), readText(projectDecisions(run))),
  }
}

// An agent that edited adopted tests after the fix tends to adopt them again instead.
const ADOPT_AFTER_FIX =
  'adopt: adopt tests before the fix. If the fix is already in and these tests were adopted earlier, run verify on that run; re-guard a test edit the user approved with: spec-gate tests amend --run <id> --file <test> --reason "<why>"'

function runAll(run, files) {
  const profile = profileOf(run)
  return files.map((file) => runTestFile(profile, run.repo, file))
}

function caseIdsUntested(run, results, caseIds) {
  const tested = (id, result) =>
    didNotLoad(result)
      ? mentionsId(readText(join(run.repo, result.file)), id)
      : result.tests.some((test) => mentionsId(test.name, id))
  return caseIds.filter((id) => !results.some((result) => tested(id, result)))
}

function suiteFailures(run, files) {
  const targets = suiteTargets(profileOf(run), run.repo, files)
  return Object.fromEntries(targets.map((target) => {
    const { failing, passing } = runSuite(run.repo, target)
    return [target.key, failing === null ? null : { failing, passing }]
  }))
}

function copyToGuard(run, files) {
  for (const file of files) {
    mkdirSync(dirname(at(run, join('guard', file))), { recursive: true })
    cpSync(join(run.repo, file), at(run, join('guard', file)))
  }
}

// Only the new tests are guarded; without a snapshot of the others, weakening an old test to get
// the change through would pass verify unseen. Taken at Ready, before the writer touches anything.
// git filters by the stacks' globs, so a large repository is not matched path by path here.
function snapshotExistingTests(run) {
  const profile = profileOf(run)
  const globs = [...new Set(profile.stacks.flatMap((stack) => stack.test_globs))].map((glob) => `:(glob)${glob}`)
  if (globs.length === 0) return
  const listed = tryGit(run.repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...globs])
  // Without a listing, no snapshot: verify then says it could not check, instead of "None."
  if (listed === null) return
  const existing = [...new Set(listed.split('\0'))].filter((file) => file && stackFor(profile, file) !== null && existsSync(join(run.repo, file)))
  writeJson(at(run, 'existing-tests.json'), hashFiles(run.repo, existing))
}

function guardFiles(run, files, helpers = [], { adopted = false } = {}) {
  copyToGuard(run, [...files, ...helpers])
  writeJson(at(run, 'guard.json'), hashFiles(run.repo, files))
  if (helpers.length > 0) writeJson(at(run, 'guard-helpers.json'), hashFiles(run.repo, helpers))
  // adopt has no Ready step, so its snapshot is taken here: edits made before adopt are its baseline.
  // A write-tests run without the Ready snapshot is left unchecked: one taken now would hide the writer's edits.
  if (adopted) snapshotExistingTests(run)
  if (!existsSync(at(run, 'existing-tests.json'))) return
  // An old test the writer rewrote and listed as its own stays recorded, so verify still shows the edit.
  const guarded = [...files, ...helpers]
  const existing = readJson(at(run, 'existing-tests.json'))
  const edited = new Set(changedSince(run.repo, Object.fromEntries(guarded.filter((file) => file in existing).map((file) => [file, existing[file]]))))
  writeJson(at(run, 'existing-tests.json'), Object.fromEntries(Object.entries(existing).filter(([file]) => !guarded.includes(file) || edited.has(file))))
}

function caseStatus(run, result, id) {
  if (!result) return 'not run'
  const test = result.tests.find((entry) => mentionsId(entry.name, id))
  if (!test) return result.status === 'red' && mentionsId(readText(join(run.repo, result.file)), id) ? 'red (missing)' : 'not run'
  if (test.status === 'pass') return 'green (already holds)'
  const failure = Object.entries(result.failures ?? {}).find(([name]) => name === test.name || name.endsWith(` > ${test.name}`))?.[1]
  const kind = failure ? failureKind(failure) : 'other'
  return kind === 'missing' ? 'red (missing)' : kind === 'assertion' ? 'red (assertion)' : kind === 'other' ? 'red (error)' : 'not run'
}

function testsReport(run, results) {
  const cases = list(readYaml(at(run, 'cases.yaml'))?.cases)
  const written = readYaml(at(run, 'tests.yaml'))
  const disputed = list(written?.disputed)
  const assumes = list(written?.assumes).filter((line) => typeof line === 'string')
  const dropped = list(written?.dropped)
  const resultOf = (c) => results.find((entry) => entry.tests.some((test) => mentionsId(test.name, c.id)) || mentionsId(readText(join(run.repo, entry.file)), c.id))
  const lines = cases.map((c) => {
    const result = resultOf(c)
    const name = result?.tests.find((test) => mentionsId(test.name, c.id))?.name ?? result?.file ?? 'no test'
    return `- ${c.id} ${c.then} — ${name}: ${caseStatus(run, result, c.id)}`
  })
  const profile = profileOf(run)
  const belowLayer = cases.flatMap((c) => {
    const file = resultOf(c)?.file
    const runner = file && c.layer === 'e2e' ? stackFor(profile, file)?.name : undefined
    return runner && runner !== 'playwright' ? [`- ${c.id} (e2e): ${file} runs on ${runner}, not in a browser`] : []
  })
  const assumed = cases.filter((c) => c.basis === 'assumed').map((c) => `- ${c.id}: ${c.then}`)
  const mocks = strings(written?.files).flatMap((file) => mockedImports(readText(join(run.repo, file))).map((specifier) => `- ${file} mocks ${specifier}, which it also imports`))
  return [
    '# Tests written',
    '',
    '## Cases',
    '',
    ...lines,
    '',
    '## Disputed',
    '',
    ...(disputed.length > 0 ? disputed.map((d) => `- ${d?.case}: ${d?.reason}`) : ['None.']),
    '',
    '## Assumed cases',
    '',
    ...(assumed.length > 0 ? assumed : ['None.']),
    '',
    '## Interfaces the tests assume',
    '',
    ...(assumes.length > 0 ? assumes.map((line) => `- ${line}`) : ['None.']),
    '',
    '## Dropped',
    '',
    ...(dropped.length > 0 ? dropped.map((entry) => `- ${entry?.case}: ${entry?.reason}`) : ['None.']),
    '',
    '## Below their layer',
    '',
    ...(belowLayer.length > 0 ? belowLayer : ['None.']),
    '',
    '## Mocks of imported code',
    '',
    ...(mocks.length > 0 ? mocks : ['None.']),
    '',
  ].join('\n')
}

const strings = (value) => list(value).filter((entry) => typeof entry === 'string')
const normalized = (run, file) => posixPath(relative(run.repo, resolve(run.repo, file)))
const isOutside = (run, file) => isAbsolute(file) || relative(run.repo, resolve(run.repo, file)).startsWith('..')
const isTracked = (run, file) => git(run.repo, ['--literal-pathspecs', 'ls-files', '--', file]) !== ''
const untrackedNow = (repo) => (tryGit(repo, ['ls-files', '-z', '--others', '--exclude-standard']) ?? '').split('\0').filter(Boolean)
const trackedChanged = (repo) => (tryGit(repo, ['diff', '--name-only', '-z', 'HEAD']) ?? '').split('\0').filter(Boolean)
const isRegularFile = (run, file) => statSync(join(run.repo, file)).isFile()

const headNow = (repo) => tryGit(repo, ['rev-parse', '--verify', '-q', 'HEAD'])?.trim() ?? null
// assume-unchanged (a lower-case tag) and skip-worktree (S) hide a file's edits from git diff.
const hiddenNow = (repo) =>
  (tryGit(repo, ['ls-files', '-v', '-z']) ?? '').split('\0').filter((entry) => /^([a-z]|S) /.test(entry)).map((entry) => entry.slice(2))
const excludePath = (repo) => tryGit(repo, ['rev-parse', '--git-path', 'info/exclude'])?.trim() ?? null
const hashOrNull = (path) => (path && existsSync(path) ? hashFiles(dirname(path), [basename(path)])[basename(path)] : null)
const isRegularPath = (repo, file) => existsSync(join(repo, file)) && statSync(join(repo, file)).isFile()

// What the user had at Ready (changed tracked files, untracked files, HEAD) is the baseline.
// A dirty submodule is listed as changed but is a directory, which cannot be hashed.
function snapshotSource(run) {
  const paths = [...new Set([...trackedChanged(run.repo), ...untrackedNow(run.repo)])]
  const files = { ...Object.fromEntries(paths.map((file) => [file, null])), ...hashFiles(run.repo, paths.filter((file) => isRegularPath(run.repo, file))) }
  const exclude = excludePath(run.repo)
  writeJson(at(run, 'source-before.json'), {
    head: headNow(run.repo),
    hidden: hiddenNow(run.repo),
    exclude: hashOrNull(exclude && resolve(run.repo, exclude)),
    files: Object.fromEntries(Object.entries(files).filter(([file]) => !existsSync(join(run.repo, file)) || isRegularPath(run.repo, file))),
  })
}

// Files a test run of this step created (reports, logs) belong to the runner, not to the writer.
function recordRunnerArtifacts(run, before) {
  const made = untrackedNow(run.repo).filter((file) => !before.has(file))
  if (made.length === 0) return
  const known = existsSync(at(run, 'runner-artifacts.json')) ? readJson(at(run, 'runner-artifacts.json')) : []
  writeJson(at(run, 'runner-artifacts.json'), [...new Set([...known, ...made])])
}

// The red proof holds only on untouched code: a stub or an edit made with the tests could fake it.
// Old tests are left to the existing-tests check, which lists their edits for review.
function sourceErrors(run, files, helpers, step) {
  if (!existsSync(at(run, 'source-before.json'))) return []
  const before = readJson(at(run, 'source-before.json'))
  const errors = []
  if (headNow(run.repo) !== before.head) errors.push(`${step}: HEAD moved since Ready (a commit, reset or checkout); ${step} makes no commits, so put HEAD back`)
  const exclude = excludePath(run.repo)
  if (hashOrNull(exclude && resolve(run.repo, exclude)) !== before.exclude) errors.push(`${step}: ${exclude} changed after Ready; ${step} hides no file from git`)
  errors.push(...hiddenNow(run.repo).filter((file) => !before.hidden.includes(file)).map((file) => `${step}: ${file} is hidden from git (assume-unchanged or skip-worktree) since Ready; undo that`))
  const skip = new Set([...files, ...helpers, ...(existsSync(at(run, 'runner-artifacts.json')) ? readJson(at(run, 'runner-artifacts.json')) : [])])
  const profile = profileOf(run)
  const untracked = new Set(untrackedNow(run.repo))
  const paths = new Set([...trackedChanged(run.repo), ...untracked, ...Object.keys(before.files)])
  for (const file of paths) {
    const exists = existsSync(join(run.repo, file))
    if (skip.has(file) || (exists && !isRegularPath(run.repo, file))) continue
    const isTest = stackFor(profile, file) !== null
    if (file in before.files) {
      const was = before.files[file]
      const edited = was === null ? exists : !exists || changedSince(run.repo, { [file]: was }).length > 0
      if (edited && !isTest) errors.push(`${step}: ${file} changed after Ready; ${step} changes no existing non-test file`)
    } else if (exists && untracked.has(file)) {
      errors.push(`${step}: ${file} is new and not listed; list it under helpers if the tests import it, or delete it`)
    } else if (!isTest) {
      errors.push(`${step}: ${file} changed after Ready; ${step} changes no existing non-test file`)
    }
  }
  return errors
}

function helperErrors(run, helpers, profile, step) {
  const outside = helpers.filter((file) => isOutside(run, file))
  if (outside.length > 0) return outside.map((file) => `${step}: ${file} is outside the repository`)
  const absent = helpers.filter((file) => !existsSync(join(run.repo, file)))
  if (absent.length > 0) return absent.map((file) => `${step}: ${file} does not exist`)
  const irregular = helpers.filter((file) => !isRegularFile(run, file))
  if (irregular.length > 0) return irregular.map((file) => `${step}: ${file} is not a regular file; list each helper file by its own path`)
  const runnable = helpers.filter((file) => stackFor(profile, file) !== null)
  if (runnable.length > 0) return runnable.map((file) => `${step}: ${file} is run by a test stack; list it under files`)
  const tracked = helpers.filter((file) => isTracked(run, file)).map((file) => `${step}: ${file} is already tracked by git; ${step} changes no existing non-test file`)
  const before = existsSync(at(run, 'untracked-before.json')) ? readJson(at(run, 'untracked-before.json')) : []
  const preexisting = helpers.filter((file) => list(before).includes(file)).map((file) => `${step}: ${file} already existed before the tests were written; ${step} changes no existing non-test file`)
  return [...tracked, ...preexisting]
}

function checkFiles(run, output, step = 'write-tests') {
  const files = strings(output.value?.files)
  if (files.length === 0) return { errors: [`${step}: tests.yaml lists no files`] }
  const outside = files.filter((file) => isOutside(run, file))
  if (outside.length > 0) return { errors: outside.map((file) => `${step}: ${file} is outside the repository`) }
  const absent = files.filter((file) => !existsSync(join(run.repo, file)))
  if (absent.length > 0) return { errors: absent.map((file) => `${step}: ${file} does not exist`) }
  const profile = profileOf(run)
  const globs = [...new Set(profile.stacks.flatMap((stack) => stack.test_globs))].join(', ')
  const hint = step === 'write-tests' ? '. A helper the tests import goes under helpers:' : ''
  const unrunnable = files.filter((file) => stackFor(profile, file) === null)
  if (unrunnable.length > 0) return { errors: unrunnable.map((file) => `${step}: no test stack runs ${file}; use a name these globs match: ${globs}${hint}`) }
  const raw = output.value?.helpers
  if (raw !== undefined && raw !== null && !(Array.isArray(raw) && raw.every((entry) => typeof entry === 'string'))) return { errors: [`${step}: helpers must be a list of file paths`] }
  const helpers = strings(raw).map((file) => normalized(run, file))
  const errors = helperErrors(run, helpers, profile, step)
  if (errors.length > 0) return { errors }
  return { files, helpers }
}

function droppedCaseErrors(dropped, caseIds) {
  return [
    ...dropped.filter((entry) => !caseIds.includes(entry.case)).map((entry) => `write-tests: dropped ${entry.case} is not a case`),
    ...dropped.filter((entry) => typeof entry.reason !== 'string' || entry.reason.trim() === '').map((entry) => `write-tests: dropped ${entry.case} needs a reason`),
    ...(dropped.length * 3 > caseIds.length ? [`write-tests: ${dropped.length} of ${caseIds.length} cases dropped; drop at most a third`] : []),
  ]
}

// A case the writer cannot test here leaves cases.yaml like a user drop, so verify's trace agrees.
function recordDropped(run, dropped) {
  if (dropped.length === 0) return
  const doc = dropped.reduce((current, entry) => withoutCase(current, entry.case, entry.reason.trim()), readYaml(at(run, 'cases.yaml')))
  writeFileSync(at(run, 'cases.yaml'), stringify(doc))
  appendFileSync(at(run, 'decisions.md'), dropped.map((entry) => `- Dropped ${entry.case} at write-tests: ${entry.reason.trim()}\n`).join(''))
}

function writeTests(run) {
  const output = readOutput(run, 'tests.yaml')
  if (output.errors) return output
  const checked = checkFiles(run, output)
  if (checked.errors) return checked
  const { files, helpers } = checked
  const touched = sourceErrors(run, files, helpers, 'write-tests')
  if (touched.length > 0) return { errors: touched }
  const untrackedBeforeRun = new Set(untrackedNow(run.repo))
  const results = runAll(run, files)
  recordRunnerArtifacts(run, untrackedBeforeRun)
  const empty = results.filter((result) => result.status === 'no-tests')
  if (empty.length > 0) {
    return {
      errors: empty.map(
        (result) =>
          `write-tests: the ${stackFor(profileOf(run), result.file).name} runner found no tests in ${result.file}; its config leaves the file out, so move the file where that runner looks`,
      ),
    }
  }
  const allIds = list(readYaml(at(run, 'cases.yaml'))?.cases).map((c) => c.id)
  const dropped = list(output.value?.dropped).filter((entry) => entry && typeof entry === 'object')
  const droppedErrors = droppedCaseErrors(dropped, allIds)
  if (droppedErrors.length > 0) return { errors: droppedErrors }
  const caseIds = allIds.filter((id) => !dropped.some((entry) => entry.case === id))
  const wrong = results.flatMap((result) => wrongReasons(result, caseIds, { source: readText(join(run.repo, result.file)) }))
  if (wrong.length > 0) return { errors: wrong.map((line) => `write-tests: ${line}`) }
  const missing = caseIdsUntested(run, results, caseIds)
  if (missing.length > 0) return { errors: missing.map((id) => `write-tests: no test names ${id}`) }
  recordDropped(run, dropped)
  guardFiles(run, files, helpers)
  writeJson(at(run, 'results.json'), results)
  writeJson(at(run, 'suite-baseline.json'), suiteFailures(run, files))
  writeFileSync(at(run, 'report.md'), testsReport(run, results))
  return advance(run)
}

function askUxSource(run, doc) {
  const question = {
    id: 'QUX',
    text: 'There is no Figma link, screenshot or agreed screen for this UI. What should it match: the existing screens as they are now, a design you can share, or nothing agreed yet?',
    about: 'ux-source',
  }
  writeFileSync(at(run, 'cases.yaml'), stringify({ ...doc, questions: [...list(doc.questions).filter((q) => q?.id !== 'QUX'), question] }))
  if (run.state.qc_rounds >= MAX_QC_ROUNDS) return stopAsking(run)
  return { step: 'ask' }
}

// A QC that keeps assuming a high-risk case would end the run stuck; on its last attempt the CLI
// asks the user about those cases itself.
function askAboutAssumed(run, doc, cases) {
  const kept = list(doc.questions)
  const open = cases.filter((c) => !kept.some((q) => mentionsId(String(q?.text ?? ''), c.id)))
  const fits = open.slice(0, Math.max(0, MAX_QUESTIONS - kept.length))
  const asked = fits.map((c) => ({
    id: `Q${c.id}`,
    text: `${String(c.when).replace(/^when\s+/i, '')}: is it right that ${c.then}? If not, what should happen instead?`,
    about: 'rule',
  }))
  const left = open.filter((c) => !fits.includes(c)).map((c) => c.id)
  if (left.length > 0) appendFileSync(at(run, 'decisions.md'), `- Not asked (at most ${MAX_QUESTIONS} questions a round): ${left.join(', ')} stay assumed\n`)
  writeFileSync(at(run, 'cases.yaml'), stringify({ ...doc, questions: [...kept, ...asked] }))
  return { step: 'ask' }
}

// Endless questions would never end the run: after the last round the open points stay assumed,
// and Ready shows them to the user.
function stopAsking(run) {
  const doc = readYaml(at(run, 'cases.yaml'))
  const open = list(doc?.questions).map((q) => `${q.id} ${q.text}`).join('; ')
  writeFileSync(at(run, 'cases.yaml'), stringify({ ...doc, questions: [] }))
  appendFileSync(at(run, 'decisions.md'), `- Not asked after ${MAX_QC_ROUNDS} QC rounds: ${open}; the cases it concerns stay assumed\n`)
  return advance(run)
}

const projectDecisions = (run) => join(projectDir(repoSlug(run.repo), run.env), 'decisions.md')

// What the user settled holds for the next request in this repository too; an unknown settles nothing.
function recordProjectDecisions(run, answered) {
  const settled = answered.filter(({ answer }) => !/^unknown\b/i.test(answer.trim()))
  if (settled.length === 0) return
  const day = new Date().toISOString().slice(0, 10)
  const lines = settled.map(({ question, answer }) => `- ${question.text} (about: ${question.about ?? 'rule'}, ${day})\n  Answer: ${answer}`)
  mkdirSync(dirname(projectDecisions(run)), { recursive: true })
  appendFileSync(projectDecisions(run), `${lines.join('\n')}\n`)
}

function recordAnswers(run, answers) {
  if (!answers || !existsSync(answers)) return { errors: ['ask: pass --answers <file> with one { id, answer } per question'] }
  const parsed = (() => {
    try {
      return { value: parse(readFileSync(answers, 'utf8')) }
    } catch (error) {
      return { errors: [`ask: the answers file is not valid YAML: ${error.message.split('\n')[0]}`] }
    }
  })()
  if (parsed.errors) return parsed
  const questions = list(readYaml(at(run, 'cases.yaml'))?.questions)
  const answerOf = (question) => list(parsed.value).find((entry) => entry?.id === question.id)?.answer
  const missing = questions.filter((question) => !answerOf(question))
  if (missing.length > 0) return { errors: missing.map((question) => `ask: ${question.id} has no answer`) }
  const recorded = questions.map((question) => `- ${question.id} ${question.text} (about: ${question.about ?? 'rule'})\n  Answer: ${answerOf(question)}`)
  appendFileSync(at(run, 'decisions.md'), `${recorded.join('\n')}\n`)
  recordProjectDecisions(run, questions.map((question) => ({ question, answer: String(answerOf(question)) })))
  return { step: 'qc', patch: { qc_rounds: run.state.qc_rounds + 1 } }
}

const HANDLERS = {
  discover(run) {
    const profile = discoverProfile(run.repo)
    writeJson(at(run, 'profile.json'), profile)
    if (profile.stacks.length === 0) return stuck('no test stack found in this repository (looked for Go, vitest, jest, node --test and Playwright)')
    const knowledge = findKnowledge(run.repo, repoSlug(run.repo), run.env)
    if (knowledge) writeFileSync(at(run, 'knowledge.md'), knowledge.text)
    writeFileSync(at(run, 'qc-packet.md'), buildQcPacket({ repo: run.repo, request: readText(at(run, 'request.md')), knowledgeText: knowledge?.text, profile }))
    return advance(run)
  },
  qc(run) {
    const output = readOutput(run, 'cases.yaml')
    if (output.errors) return output
    const errors = casesDocErrors(output.value, qcContext(run))
    if (errors.length > 0 && errors.every((error) => UX_SOURCE_UNASKED.includes(error))) return askUxSource(run, output.value)
    const assumedIds = [...new Set(list(output.value?.cases).map((c) => c?.id).filter((id) => errors.includes(highRiskAssumed(id))))]
    const onlyAssumed = errors.every((error) => assumedIds.some((id) => error === highRiskAssumed(id)))
    const lastAttempt = (run.state.attempts ?? 0) + 1 >= MAX_ATTEMPTS
    if (errors.length > 0 && lastAttempt && onlyAssumed) {
      return askAboutAssumed(run, output.value, assumedIds.map((id) => list(output.value.cases).find((c) => c?.id === id)))
    }
    if (errors.length > 0) return { errors }
    if (isSplit(output.value)) return { step: 'split', patch: { split: list(output.value.split) } }
    if (list(output.value.questions).length === 0) return advance(run)
    if (run.state.qc_rounds >= MAX_QC_ROUNDS) return stopAsking(run)
    return { step: 'ask' }
  },
  ask: (run, { answers }) => recordAnswers(run, answers),
  ready(run, { approve, reject }) {
    if (reject) {
      appendFileSync(at(run, 'decisions.md'), `- Rejected at Ready: ${reject}\n`)
      return { step: 'qc', patch: { qc_rounds: run.state.qc_rounds + 1 } }
    }
    if (approve) {
      writeJson(at(run, 'untracked-before.json'), untrackedNow(run.repo))
      snapshotExistingTests(run)
      snapshotSource(run)
    }
    return approve ? advance(run) : { errors: ['ready: pass --approve, or --reject "<what is wrong>"'] }
  },
  'write-tests': writeTests,
}

function writerSkill(knowledge) {
  const skill = testSkill(knowledge)
  return skill
    ? `Write the tests with the repository's own skill \`${skill}\` (invoke it with the Skill tool and give it the cases above). It knows this repository's fixtures and conventions; every rule below still holds, and you check its output against them.`
    : 'No repository test-writing skill is named; write the tests yourself.'
}

function promptVars(run, step) {
  const { signals } = run.state
  const request = readText(at(run, 'request.md')).trim()
  const sentences = splitRequest(request).map((sentence) => `- { id: ${sentence.id}, text: ${JSON.stringify(sentence.text)}, cases: [] }`)
  return {
    packet: at(run, 'qc-packet.md'),
    risk: `level ${signals.level}; access: ${list(signals.access).join(', ') || 'none'}; features: ${list(signals.feature).join(', ') || 'none'}; screens: ${list(signals.screens).join(', ') || 'none'}`,
    sentences: sentences.join('\n    '),
    decisions: readText(at(run, 'decisions.md')).trim() || 'None yet.',
    project_decisions: readText(projectDecisions(run)).trim() || 'None.',
    cases: readText(at(run, 'cases.yaml')).trim().replace(/\n/g, '\n    ') || 'None.',
    previous: readText(at(run, 'cases.yaml.prev')).trim() || 'None.',
    knowledge: readText(at(run, 'knowledge.md')).trim() || NO_KNOWLEDGE,
    test_skill: writerSkill(readText(at(run, 'knowledge.md'))),
    profile: readText(at(run, 'profile.json')).trim() || '{}',
    errors: run.state.errors.length > 0 ? run.state.errors.map((error) => `- ${error}`).join('\n') : 'None.',
    output: at(run, AGENTS[step].output),
    repo: run.repo,
  }
}

function agentInstruction(run, step) {
  const promptFile = at(run, join('prompts', `${step}.md`))
  mkdirSync(dirname(promptFile), { recursive: true })
  writeFileSync(promptFile, renderPrompt(readFileSync(join(PROMPTS, AGENTS[step].template), 'utf8'), promptVars(run, step)))
  // Revising cases after answers or a rejection is lighter work than the first pass.
  const model = step === 'qc' && run.state.qc_rounds > 0 ? 'sonnet' : AGENTS[step].model
  return { kind: 'agent', step, model, prompt_file: promptFile, output: at(run, AGENTS[step].output) }
}

export function nextInstruction(run) {
  const { step } = run.state
  if (step === 'done') return { kind: 'done', report: at(run, 'report.md') }
  if (step === 'stuck') return { kind: 'stuck', reason: run.state.stuck_reason }
  if (step === 'split') return { kind: 'split', requests: run.state.split }
  if (step === 'ask') return { kind: 'ask', questions: list(readYaml(at(run, 'cases.yaml'))?.questions), answers_file: at(run, 'answers.yaml') }
  if (step === 'ready') {
    writeFileSync(at(run, 'ready.md'), readySummary(readYaml(at(run, 'cases.yaml')), { casesPath: at(run, 'cases.yaml') }))
    return { kind: 'approve', summary_file: at(run, 'ready.md') }
  }
  if (AGENTS[step]) return agentInstruction(run, step)
  return { kind: 'cli', step }
}

// An agent's output from an earlier round must never pass for this round's: entering a step
// sets the old output aside as <name>.prev, which the qc prompt quotes as the previous cases.
function setAside(run, step) {
  const path = at(run, AGENTS[step].output)
  if (existsSync(path)) renameSync(path, `${path}.prev`)
}

// The writer runs as an Agent in the user's session, so its cost is read from its transcript; each
// attempt's agent is found by the prompt file it read since the step was last entered or retried.
function logWriterCost(run) {
  try {
    const events = readEvents(run.dir)
    const since = Date.parse(events.findLast((event) => event.step === 'write-tests')?.at) || 0
    const logged = events.filter((event) => event.kind === 'write-tests')
    for (const file of findTranscripts(run.env ?? process.env, at(run, join('prompts', 'write-tests.md')), { since })) {
      const cost = agentCost(file)
      const added = costSince(cost, logged.filter((event) => event.transcript === cost.transcript))
      if (addsTokens(added)) logEvent(run.dir, { kind: 'write-tests', ...added })
    }
  } catch {
    // Cost is a measurement, never a reason to fail the run.
  }
}

export function submitStep(run, options = {}) {
  const handler = HANDLERS[run.state.step]
  if (!handler) throw new Error(`nothing to submit at step ${run.state.step}`)
  if (run.state.step === 'write-tests') logWriterCost(run)
  const outcome = handler(run, options)
  const errors = outcome.errors ?? []
  const attempts = errors.length > 0 ? (run.state.attempts ?? 0) + 1 : 0
  const exhausted = errors.length > 0 && attempts >= MAX_ATTEMPTS
  const step = exhausted ? 'stuck' : errors.length > 0 ? run.state.step : (outcome.step ?? run.state.step)
  const state = {
    ...run.state,
    ...(outcome.patch ?? {}),
    ...(exhausted ? { stuck_reason: `${run.state.step}: output failed its checks ${MAX_ATTEMPTS} times — ${errors.join('; ')}` } : {}),
    errors,
    attempts,
    step,
  }
  if (step !== run.state.step && AGENTS[step]) setAside(run, step)
  saveState(run.dir, state)
  return { state, errors }
}

function redLabel(result) {
  const first = Object.values(result.failures ?? {})[0]
  return first ? `red (${failureKind(first)})` : result.status
}

// Tests another skill wrote (a bug reproduction) get the same guard as spec-to-tests' own: each
// must fail now, for the right reason, and verify then checks them and the suites after the fix.
export function adoptTests(run, files) {
  const fail = (errors) => {
    saveState(run.dir, { ...run.state, step: 'stuck', stuck_reason: errors.join('; '), errors })
    return { step: 'stuck', errors }
  }
  const profile = discoverProfile(run.repo)
  writeJson(at(run, 'profile.json'), profile)
  if (profile.stacks.length === 0) return fail(['adopt: no test stack found in this repository'])
  const checked = checkFiles(run, { value: { files } }, 'adopt')
  if (checked.errors) return fail(checked.errors)
  const results = runAll(run, checked.files)
  const empty = results.filter((result) => result.status === 'no-tests').map((result) => `adopt: the runner found no tests in ${result.file}`)
  const green = results.filter((result) => result.status === 'green').map((result) => `adopt: ${result.file} passes on the current code, so it does not reproduce the problem`)
  const wrong = results.flatMap((result) => wrongReasons(result, [], { source: readText(join(run.repo, result.file)) })).map((line) => `adopt: ${line}`)
  const errors = [...empty, ...green, ...(green.length > 0 ? [ADOPT_AFTER_FIX] : []), ...wrong]
  if (errors.length > 0) return fail(errors)
  guardFiles(run, checked.files, [], { adopted: true })
  writeJson(at(run, 'results.json'), results)
  writeJson(at(run, 'suite-baseline.json'), suiteFailures(run, checked.files))
  writeFileSync(at(run, 'report.md'), ['# Tests adopted', '', '## Tests', '', ...results.map((result) => `- ${result.file}: ${redLabel(result)}`), ''].join('\n'))
  saveState(run.dir, { ...run.state, step: 'done', adopted: true, errors: [] })
  return { step: 'done', errors: [] }
}

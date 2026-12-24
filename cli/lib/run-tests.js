import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, matchesGlob, relative } from 'node:path'
import { isGreen, runShell } from './exec.js'
import { posixPath } from './files.js'
import { mentionsId } from './text.js'
import { stackFor } from './profile.js'
import { renderCommand } from './replay.js'
import { goPackageFailures, hasCases, parseReport, reportFailures, reportFiles } from './reports.js'

const PLAYWRIGHT_CONFIGS = ['ts', 'js', 'mts', 'mjs', 'cts', 'cjs'].map((ext) => `playwright.config.${ext}`)
const ROOT_MARKERS = { go: ['go.mod'], vitest: ['package.json'], jest: ['package.json'], 'node-test': ['package.json'], playwright: PLAYWRIGHT_CONFIGS, dotnet: ['*.csproj'] }

// What jest, Playwright and vitest print when their config leaves the file out. A JUnit report with
// no test case is not enough on its own: a runner that could not start (a webServer that did not
// come up) writes the same empty report.
const NO_TESTS = /No tests found|No test files found/

function ancestors(dir) {
  const parts = dir === '.' ? [] : dir.split('/')
  return [...parts.map((_, index) => parts.slice(0, parts.length - index).join('/')), '.']
}

function hasMarker(dir, marker) {
  if (!marker.includes('*')) return existsSync(join(dir, marker))
  return existsSync(dir) && readdirSync(dir).some((name) => matchesGlob(name, marker))
}

// A monorepo keeps its runner and its config in a package or module below the root; running
// there is what makes the runner find its config and not fetch a different version.
export function runnerRoot(repo, file, stack) {
  const markers = ROOT_MARKERS[stack.name] ?? []
  return ancestors(dirname(file)).find((dir) => markers.some((marker) => hasMarker(join(repo, dir), marker))) ?? '.'
}

function runReported(stack, cwd, command, timeoutS) {
  const reportPath = stack.report_file ? join(cwd, stack.report_file) : null
  if (reportPath) rmSync(reportPath, { force: true })
  const run = runShell(command, cwd, timeoutS)
  const xml = reportPath && existsSync(reportPath) ? readFileSync(reportPath, 'utf8') : ''
  if (reportPath) rmSync(reportPath, { force: true })
  const tests = stack.report
    ? [...parseReport(stack.report, { output: run.output, xml })].map(([name, status]) => ({ name, status }))
    : []
  return { run, xml, tests }
}

const GENERIC_FAILURE = 'test failed'

// node --test writes only "test failed" to its JUnit file when a file cannot load; the cause is
// printed by a plain run of the same file.
function withLoadCause(stack, cwd, file, failures) {
  const entries = Object.entries(failures)
  if (stack.name !== 'node-test' || entries.length === 0 || !entries.every(([, failure]) => failure.message === GENERIC_FAILURE)) return failures
  const cause = outputFailure(runShell(`node --test "${file}"`, cwd, 120).output).message
  return Object.fromEntries(entries.map(([name, failure]) => [name, { ...failure, body: cause }]))
}

// dotnet's FullyQualifiedName~ filter matches substrings, so MoreCalcTests runs with CalcTests;
// only the class named like the file (or a class nested in it) belongs to the file.
function byStemClass(stack, file) {
  if (stack.report !== 'trx' || !stack.test_command.includes('{stem}')) return () => true
  const stem = basename(file, extname(file))
  return (name) => name.split(' > ')[0].split('+')[0] === stem
}

export function runTestFile(profile, repo, file, timeoutS = 900) {
  const stack = stackFor(profile, file)
  if (stack === null) {
    return { file, status: 'unrunnable', timedOut: false, tests: [], output: 'no test stack in the profile matches this file', failures: {} }
  }
  const cwd = join(repo, runnerRoot(repo, file, stack))
  const { run, xml, tests: reported } = runReported(stack, cwd, renderCommand(stack.test_command, posixPath(relative(cwd, join(repo, file)))), timeoutS)
  const ownTest = byStemClass(stack, file)
  const tests = reported.filter(({ name }) => ownTest(name))
  const xmlReport = stack.report === 'junit' || stack.report === 'trx'
  const noCase = !xmlReport || (xml !== '' && !hasCases(stack.report, xml))
  const empty = noCase && ((xmlReport && isGreen(run)) || NO_TESTS.test(run.output))
  const status = empty ? 'no-tests' : isGreen(run) ? 'green' : 'red'
  const failures = Object.fromEntries(Object.entries(withLoadCause(stack, cwd, posixPath(relative(cwd, join(repo, file))), reportFailures(stack.report, xml))).filter(([name]) => ownTest(name)))
  return { file, status, timedOut: run.timedOut, tests, failures, output: run.output.slice(-4000), perTest: Boolean(stack.report) }
}

// The whole suite of each runner the test files use, so QA sees tests the change broke elsewhere.
// A runner without a per-test report cannot tell old failures from new ones and is left out.
export function suiteTargets(profile, repo, files) {
  const targets = files.flatMap((file) => {
    const stack = stackFor(profile, file)
    return stack?.suite_command && stack.report ? [{ key: `${stack.name} in ${runnerRoot(repo, file, stack)}`, stack, root: runnerRoot(repo, file, stack) }] : []
  })
  return [...new Map(targets.map((target) => [target.key, target])).values()]
}

const BAIL_FLAGS = { playwright: '--max-failures', vitest: '--bail' }

// The flag goes last, so it reaches the runner even when the command first builds something.
export function withBail(stack, command, maxFailures) {
  const flag = BAIL_FLAGS[stack.name]
  return flag && maxFailures ? `${command} ${flag}=${maxFailures}` : command
}

export function runSuite(repo, { stack, root }, timeoutS = 1800, { maxFailures = null } = {}) {
  const command = withBail(stack, stack.suite_command, maxFailures)
  const { run, xml, tests: ran } = runReported(stack, join(repo, root), command, timeoutS)
  // A Go package that fails in a way its tests do not report stands in the suite as one failing entry.
  // A file run reads the same output through didNotLoad, where it is the expected red.
  const died = stack.report === 'go-json' ? goPackageFailures(run.output) : {}
  const packages = Object.keys(died)
  const tests = [...ran, ...packages.map((name) => ({ name, status: 'fail' }))]
  const named = (status) => (run.timedOut || tests.length === 0 ? null : tests.filter((test) => test.status === status).map((test) => test.name))
  const failing = named('fail')
  const stopped = maxFailures !== null && command !== stack.suite_command && failing !== null && failing.length >= maxFailures
  return { failing, passing: named('pass'), reported: tests.map((test) => test.name), files: failingFiles(repo, root, stack, xml, failing ?? []), failures: { ...reportFailures(stack.report, xml), ...died }, packages, stopped, output: run.output.slice(-4000) }
}

function failingFiles(repo, root, stack, xml, failing) {
  const files = reportFiles(stack.report, xml)
  return Object.fromEntries(
    failing.flatMap((name) => {
      const file = files.get(name)
      const path = file ? (isAbsolute(file) ? file : join(repo, root, file)) : null
      // A reporter may give the real path of a repository reached through a symlink (/var on macOS).
      return path && existsSync(path) ? [[name, posixPath(relative(realpathSync.native(repo), realpathSync.native(path)))]] : []
    }),
  )
}

// Line endings are not hashed: a checkout under core.autocrlf rewrites them without editing the test.
// latin1 maps every byte to one character, so any other byte change still changes the hash.
const sha256 = (path) => createHash('sha256').update(readFileSync(path, 'latin1').replaceAll('\r\n', '\n'), 'latin1').digest('hex')

export function hashFiles(repo, files) {
  return Object.fromEntries(files.map((file) => [file, sha256(join(repo, file))]))
}

export function changedSince(repo, hashes) {
  return Object.entries(hashes)
    .filter(([file, hash]) => !existsSync(join(repo, file)) || sha256(join(repo, file)) !== hash)
    .map(([file]) => file)
}

export function caseIdsMissing(repo, files, caseIds) {
  const texts = files.map((file) => readFileSync(join(repo, file), 'utf8'))
  return caseIds.filter((id) => !texts.some((text) => mentionsId(text, id)))
}

const firstLine = (text) => text.split('\n').map((line) => line.trim()).find(Boolean) ?? ''
const PLAYWRIGHT_LOCATION = /^\S+:\d+:\d+ /
const MISSING_SYMBOL = /Cannot find module|has no exported member|Cannot find name '|Failed to resolve import|Failed to load url|is not a function|is not defined|is not a constructor|does not provide an export named|undefined: \w+|cannot find package|no required module provides package|has no field or method|error CS(0103|0117|0234|0246|1061|1501|1729|7036)\b/
// vitest's wording is anchored: an assertion can quote it inside its expected value.
const TIMEOUT = /Test timeout of \d+ms exceeded|\btimed out after\b|Exceeded timeout of \d+ ?ms|^Test timed out in \d+ ?ms/i
const SYNTAX = /\bSyntaxError\b|Unexpected token|error CS1(0[0-5]\d|51[349]|525)\b/
const MISSING_EXPORT = /does not provide an export named/
const NETWORK = /ECONNREFUSED|ERR_CONNECTION_REFUSED|ENOTFOUND|getaddrinfo/

const HOOK_FAILURE = /failed running .* hook|^Test suite failed to run/

function isHookFailure({ type, message }) {
  return type === 'hookFailed' || HOOK_FAILURE.test(message)
}

// A failed hook hides its error: node puts it on a "cause:" line, jest under its "Test suite
// failed to run" heading.
function hookCause({ body }) {
  const lines = body.split('\n').map((line) => line.trim()).filter(Boolean)
  const cause = lines.find((line) => line.startsWith('cause:'))
  return cause ? cause.slice('cause:'.length).trim() : (lines.find((line) => !HOOK_FAILURE.test(line) && !/^\[?Error \[/.test(line)) ?? '')
}

export function headline(failure) {
  if (isHookFailure(failure)) return hookCause(failure).replace(/^Error: /, '') || firstLine(failure.message)
  const { message, body } = failure
  const line = PLAYWRIGHT_LOCATION.test(message) || message === GENERIC_FAILURE ? firstLine(body) || firstLine(message) : firstLine(message)
  return line.replace(/^Error: /, '')
}

// A missing file under node_modules, or a missing npm package, is a broken install, never the code
// under test.
const BROKEN_INSTALL = /node_modules[\\/]|Cannot find package '[^./]|error NU\d{4}\b/

export function failureKind(failure) {
  const text = headline(failure)
  if (BROKEN_INSTALL.test(text)) return 'setup'
  if (isHookFailure(failure)) return MISSING_SYMBOL.test(text) ? 'missing' : 'setup'
  if (/timeout/i.test(failure.type) || TIMEOUT.test(text)) return 'timeout'
  if (/AssertionError|ERR_ASSERTION/.test(failure.type) || /AssertionError|ERR_ASSERTION/.test(text) || /^expected/i.test(text)) return 'assertion'
  // V8 words an export that is not there as a SyntaxError; it is still code not written yet.
  if (SYNTAX.test(text) && !MISSING_EXPORT.test(text)) return 'syntax'
  if (NETWORK.test(text)) return 'network'
  return MISSING_SYMBOL.test(text) ? 'missing' : 'other'
}

// dotnet prints its restore banner first; any CS, NU or MSB error line says more than that.
const BUILD_ERROR = /: error [A-Z]{2,}\d{4}:/

function outputFailure(output) {
  const lines = output.split('\n').map((line) => line.trim()).filter(Boolean)
  const known = [MISSING_SYMBOL, TIMEOUT, SYNTAX, NETWORK, BROKEN_INSTALL]
  const line = lines.find((text) => known.some((pattern) => pattern.test(text))) ?? lines.find((text) => BUILD_ERROR.test(text)) ?? lines[0] ?? ''
  return { type: '', message: line, body: '' }
}

const REFUSED_KINDS = ['timeout', 'syntax', 'network', 'setup']

// Red for the right reason is red on the behaviour. A missing symbol of the code under test is the
// expected red before implementation; a timeout, a syntax error, a network error or a failed hook
// means the environment is broken, and any other failure, an assertion included, is accepted.
// node --test names a file that did not load by its path, with \ on Windows.
export const didNotLoad = (result) =>
  result.status === 'red' && !result.timedOut && result.tests.every((test) => posixPath(result.file).endsWith(posixPath(test.name.split(' > ').pop())))

// Without a per-test report (jest) an empty test list says nothing about loading, so the output is
// the only evidence: a suite that failed to run is read like a failed hook, anything else by the
// failure blocks after the first ● heading. Headings and the pass/fail list carry test titles, not causes.
function outputReasons(result, caseIds, source, notBuilt) {
  if (result.status !== 'red') return []
  const output = result.output ?? ''
  const suite = output.search(/Test suite failed to run/)
  const failed = output.includes('●') ? output.slice(output.indexOf('●')) : output
  const causes = failed.split('\n').filter((line) => !/^\s*●/.test(line)).join('\n')
  const first = suite >= 0 ? { type: '', message: 'Test suite failed to run', body: output.slice(suite) } : outputFailure(causes)
  const kind = failureKind(first)
  if (kind === 'missing') return notBuilt || caseIds.some((id) => mentionsId(source, id)) ? [] : [`${result.file}: no test ran (the file did not load: ${headline(first)})`]
  return REFUSED_KINDS.includes(kind) ? [`${result.file}: fails on ${headline(first)} (${kind}), not on the behaviour`] : []
}

// A file that names a case and cannot load for a missing symbol is that case's red. An adopted
// file names no case, so its caller says the code may not be built yet (notBuilt).
export function wrongReasons(result, caseIds, { source = '', notBuilt = false } = {}) {
  if (result.timedOut) return [`${result.file}: no test ran (timed out)`]
  if (result.perTest === false) return outputReasons(result, caseIds, source, notBuilt)
  const failures = Object.entries(result.failures ?? {})
  if (didNotLoad(result)) {
    const first = failures[0]?.[1] ?? (result.output ? outputFailure(result.output) : undefined)
    const accepted = first && failureKind(first) === 'missing' && (notBuilt || caseIds.some((id) => mentionsId(source, id)))
    const reason = first ? headline(first) : 'no failure reported'
    return accepted ? [] : [`${result.file}: no test ran (the file did not load: ${reason})`]
  }
  // vitest reports a failed hook as a failure of the file itself while the file's tests are skipped.
  const fileLevel = ([name]) => posixPath(name.split(' > ').pop()) === posixPath(result.file) && result.tests.some((test) => test.status === 'skip')
  const hooks = failures.filter(fileLevel).filter(([, failure]) => failureKind(failure) !== 'missing')
  if (hooks.length > 0) return hooks.map(([, failure]) => `${result.file}: a hook failed before the tests ran: ${headline(failure)} (setup)`)
  return failures
    .filter(([, failure]) => REFUSED_KINDS.includes(failureKind(failure)))
    .map(([name, failure]) => `${name.split(' > ').pop()}: fails on ${headline(failure)} (${failureKind(failure)}), not on the behaviour`)
}

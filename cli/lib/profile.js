import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join, matchesGlob, normalize } from 'node:path'
import { tryGit } from './exec.js'

const JS_TEST_GLOBS = ['**/*.test.ts', '**/*.test.tsx', '**/*.test.js', '**/*.test.jsx', '**/*.spec.ts', '**/*.spec.tsx', '**/*.spec.js', '**/*.spec.jsx']
const REPORT_FILE = '.spec-gate-report.xml'
const TRX_FILE = '.spec-gate-report.trx'
const DOTNET_SUITE = `dotnet test --logger "trx;LogFileName=${TRX_FILE}" --results-directory .`
const DOTNET_TEST_FRAMEWORK = /<PackageReference\b[^>]*\bInclude="(xunit(\.v3)?|NUnit|MSTest(\.TestFramework)?|Microsoft\.NET\.Test\.Sdk)"|\bSdk="MSTest\.Sdk\b/i

const PLAYWRIGHT_SUITE = `PLAYWRIGHT_JUNIT_OUTPUT_FILE=${REPORT_FILE} npx --no-install playwright test --reporter=junit`
const PLAYWRIGHT_COMMAND = PLAYWRIGHT_SUITE.replace('playwright test', 'playwright test {file}')
const SCREEN_DIRS = /(^|\/)(screens|pages|views)\/[^/]+\.(tsx|jsx|vue|svelte)$/
const NOT_SCREENS = /^(\d+|index|page|layout|route|_.*|\[.*\])$|\.(test|spec|stories)$/

const STACKS = [
  { name: 'go', test_globs: ['**/*_test.go'], test_command: 'go test -json {dir}', suite_command: 'go test -json ./...', report: 'go-json', report_file: null },
  {
    name: 'vitest',
    test_globs: JS_TEST_GLOBS,
    test_command: `npx --no-install vitest run {file} --reporter=junit --outputFile=${REPORT_FILE}`,
    suite_command: `npx --no-install vitest run --reporter=junit --outputFile=${REPORT_FILE}`,
    report: 'junit',
    report_file: REPORT_FILE,
  },
  { name: 'jest', test_globs: JS_TEST_GLOBS, test_command: 'npx --no-install jest {file}', suite_command: null, report: null, report_file: null },
  {
    name: 'node-test',
    test_globs: ['**/*.test.js', '**/*.test.mjs'],
    test_command: `node --test --test-reporter=junit --test-reporter-destination=${REPORT_FILE} {file}`,
    suite_command: `node --test --test-reporter=junit --test-reporter-destination=${REPORT_FILE}`,
    report: 'junit',
    report_file: REPORT_FILE,
  },
  // .NET builds a whole project, so a file is run as its class: test files are named after the class they hold.
  {
    name: 'dotnet',
    test_globs: ['**/*Tests.cs', '**/*Test.cs'],
    test_command: `${DOTNET_SUITE} --filter FullyQualifiedName~{stem}`,
    suite_command: DOTNET_SUITE,
    report: 'trx',
    report_file: TRX_FILE,
  },
]

const LOCKFILES = [
  ['pnpm-lock.yaml', 'pnpm install --frozen-lockfile --prefer-offline'],
  ['yarn.lock', 'yarn install --immutable'],
  ['package-lock.json', 'npm ci'],
]

const SKILL_ROLES = { test_writing: /write-tests|spec-to-tests|test-gen|tdd/, review: /review/, bug_fix: /bug/ }

function readPackage(repo, path) {
  try {
    return JSON.parse(readFileSync(join(repo, path), 'utf8'))
  } catch {
    return {}
  }
}

function trackedPackages(repo) {
  const listed = tryGit(repo, ['ls-files', '--', 'package.json', '*/package.json']) ?? ''
  return listed
    .split('\n')
    // A committed dependency's own devDependencies are not this repository's test runners.
    .filter((path) => path && !path.split('/').includes('node_modules'))
    .map((path) => readPackage(repo, path))
}

function hasDotnetTests(repo) {
  const projects = (tryGit(repo, ['ls-files', '--', '*.csproj', 'Directory.Build.props', '*/Directory.Build.props']) ?? '').split('\n').filter(Boolean)
  return projects.some((path) => DOTNET_TEST_FRAMEWORK.test(readFileSync(join(repo, path), 'utf8')))
}

function dependencyNames(packages) {
  return new Set(packages.flatMap((pkg) => Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })))
}

function playwrightConfigs(repo) {
  const listed = tryGit(repo, ['ls-files', '--', 'playwright.config.*', '*/playwright.config.*']) ?? ''
  return listed.split('\n').filter(Boolean)
}

// Without an explicit testDir Playwright claims every spec file under its config, the unit
// runner's included, so only a config that names its directory gets a stack. It comes first
// because the JS unit runners' globs also match its files.
function playwrightStack(repo, deps) {
  if (!deps.has('@playwright/test')) return null
  const dirs = playwrightConfigs(repo).flatMap((config) => {
    const testDirs = [...readFileSync(join(repo, config), 'utf8').matchAll(/\btestDir\s*:\s*['"`]([^'"`]+)['"`]/g)].map((match) => match[1])
    return testDirs.map((testDir) => normalize(join(dirname(config), testDir))).filter((dir) => dir !== '.' && !dir.startsWith('..'))
  })
  if (dirs.length === 0) return null
  const before = playwrightPrestep(readPackage(repo, join(dirname(playwrightConfigs(repo)[0]), 'package.json')).scripts ?? {})
  return {
    name: 'playwright',
    test_globs: dirs.flatMap((dir) => JS_TEST_GLOBS.map((glob) => `${dir}/${glob}`)),
    test_command: before ? `${before} && ${PLAYWRIGHT_COMMAND}` : PLAYWRIGHT_COMMAND,
    suite_command: before ? `${before} && ${PLAYWRIGHT_SUITE}` : PLAYWRIGHT_SUITE,
    report: 'junit',
    report_file: REPORT_FILE,
  }
}

// The repository's own e2e script often builds the app before `playwright test`; without that
// step the browser tests run against whatever build is on disk.
function playwrightPrestep(scripts) {
  const found = Object.entries(scripts).find(([, script]) => /\bplaywright test\b/.test(script))
  if (!found) return null
  const [name, script] = found
  const inline = script.slice(0, script.search(/\bplaywright test\b/)).replace(/(&&|;)?\s*(npx\s+)?$/, '').trim()
  const steps = [...(scripts[`pre${name}`] ? [`npm run pre${name}`] : []), ...(inline ? [inline] : [])]
  return steps.length > 0 ? steps.join(' && ') : null
}

function detectStacks(repo, packages, deps) {
  const present = {
    go: existsSync(join(repo, 'go.work')) || (tryGit(repo, ['ls-files', '--', 'go.mod', '*/go.mod']) ?? '').trim() !== '',
    vitest: deps.has('vitest'),
    jest: deps.has('jest'),
    'node-test': packages.some((pkg) => /node --test/.test(pkg.scripts?.test ?? '')),
    dotnet: hasDotnetTests(repo),
  }
  const playwright = playwrightStack(repo, deps)
  return [...(playwright ? [playwright] : []), ...STACKS.filter((stack) => present[stack.name])]
}

function detectSetup(repo) {
  const found = LOCKFILES.find(([file]) => existsSync(join(repo, file)))
  if (found) return found[1]
  return (tryGit(repo, ['ls-files', '--', '*.sln', '*.slnx', '*.csproj']) ?? '').trim() !== '' ? 'dotnet restore' : null
}

function detectUiLayer(repo, deps) {
  if (deps.has('@playwright/test') || deps.has('playwright')) return 'playwright'
  return playwrightConfigs(repo).length > 0 ? 'playwright' : null
}

function detectSkills(repo) {
  const dir = join(repo, '.claude', 'skills')
  const names = existsSync(dir)
    ? readdirSync(dir).filter((name) => existsSync(join(dir, name, 'SKILL.md'))).sort()
    : []
  return Object.fromEntries(
    Object.entries(SKILL_ROLES).map(([role, pattern]) => [role, names.filter((name) => pattern.test(name))]),
  )
}

export function discoverProfile(repo) {
  const packages = trackedPackages(repo)
  const deps = dependencyNames(packages)
  return {
    stacks: detectStacks(repo, packages, deps),
    setup: detectSetup(repo),
    ui_layer: detectUiLayer(repo, deps),
    skills: detectSkills(repo),
  }
}

export function stackFor(profile, relPath) {
  return profile.stacks.find((stack) => stack.test_globs.some((pattern) => matchesGlob(relPath, pattern))) ?? null
}

const words = (name) => name.replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll(/[-_]/g, ' ')

export function screenNames(repo) {
  const files = (tryGit(repo, ['ls-files']) ?? '').split('\n').filter((path) => SCREEN_DIRS.test(path))
  const names = files.map((path) => basename(path).replace(/\.[^.]+$/, '')).filter((name) => !NOT_SCREENS.test(name))
  return [...new Set(names.map(words))].sort((a, b) => a.localeCompare(b))
}

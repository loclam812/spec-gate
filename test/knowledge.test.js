import { it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, renameSync, rmSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { git } from '../cli/lib/exec.js'
import { findKnowledge, knowledgeErrors, knowledgePaths, section, staleness } from '../cli/lib/knowledge.js'
import { KNOWLEDGE_FULL as FULL, makeFixtureRepo, tempDir, writeFile } from './helpers.js'

it('the repository file wins over the store file', () => {
  const repo = tempDir()
  const env = { SPEC_GATE_HOME: tempDir() }
  const paths = knowledgePaths(repo, 'shop', env)
  writeFile(env.SPEC_GATE_HOME, 'projects/shop/knowledge.md', FULL.replace('npm test', 'store'))
  assert.equal(findKnowledge(repo, 'shop', env).path, paths.store)
  writeFile(repo, '.claude/testing.md', FULL)
  assert.equal(findKnowledge(repo, 'shop', env).path, paths.repo)
  assert.equal(findKnowledge(tempDir(), 'none', env), null)
})

it('knowledgeErrors names every missing section and a file over 200 lines', () => {
  assert.deepEqual(knowledgeErrors(FULL), [])
  assert.deepEqual(knowledgeErrors('# x\n## Run\nnpm test\n'), [
    'knowledge: missing section "## Where tests go"', 'knowledge: missing section "## Helpers and fixtures"',
    'knowledge: missing section "## Mocking rules"', 'knowledge: missing section "## Known traps"',
    'knowledge: missing section "## Domain terms"',
  ])
  assert.deepEqual(knowledgeErrors(`${FULL}${'x\n'.repeat(200)}`), ['knowledge: keep it under 200 lines (it has 213)'])
  const exactly200 = ['# Testing', '## Run', ...Array(188).fill('x'), '## Where tests go', 'a', '## Helpers and fixtures', 'b', '## Mocking rules', 'c', '## Known traps', 'd', '## Domain terms', 'e'].join('\n') + '\n'
  assert.deepEqual(knowledgeErrors(exactly200), [])
  const exactly201 = exactly200 + 'z\n'
  assert.deepEqual(knowledgeErrors(exactly201), ['knowledge: keep it under 200 lines (it has 201)'])
})

it('section returns one section body', () => {
  assert.equal(section(FULL, 'Domain terms'), '- basket: Cart')
  assert.equal(section('# x\n', 'Domain terms'), '')
})

const DAY = 24 * 60 * 60 * 1000
const SOURCED = FULL.replace('## Run\n', '## Run\nSource: package.json, src/ (the unit tests), `docs/old.md`, ./docs/older.md, MEMORY.md notes\n')
const withRun = (line) => FULL.replace('## Run\n', `## Run\n${line}\n`)

function knowledgeWrittenAt(text, when) {
  const dir = tempDir()
  writeFile(dir, 'knowledge.md', text)
  const path = join(dir, 'knowledge.md')
  utimesSync(path, when, when)
  return { path, text }
}

function repoWithOldDocs() {
  const { repo } = makeFixtureRepo()
  writeFile(repo, '.git/info/exclude', 'docs/\n.claude/\n')
  for (const name of ['docs/old.md', 'docs/older.md', 'docs/oldest.md']) {
    writeFile(repo, name, 'x\n')
    utimesSync(join(repo, name), new Date('2019-01-01'), new Date('2019-01-01'))
  }
  return repo
}

function commitAt(repo, message, when) {
  git(repo, ['add', '-A', '-f'])
  execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@localhost', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', message],
    { cwd: repo, env: { ...process.env, GIT_COMMITTER_DATE: when.toISOString() } })
}

function repoCommittedIn2019(files) {
  const repo = tempDir()
  git(repo, ['init', '-q', '-b', 'main'])
  for (const [path, text] of Object.entries(files)) writeFile(repo, path, text)
  commitAt(repo, 'start', new Date('2019-01-01'))
  return repo
}

it('a knowledge file is stale once half of the Source files it cites changed after it was written', () => {
  const repo = repoWithOldDocs()
  const yesterday = new Date(Date.now() - DAY)
  assert.deepEqual(staleness(knowledgeWrittenAt(SOURCED, yesterday), repo), {
    since: yesterday.toISOString().slice(0, 10), sources_changed: ['package.json', 'src/'], sources_total: 4, unnamed_bug_skill: null,
  })
  assert.equal(staleness(knowledgeWrittenAt(SOURCED.replace('./docs/older.md', 'docs/older.md, docs/oldest.md'), yesterday), repo), null)
  assert.equal(staleness(knowledgeWrittenAt(SOURCED, new Date(Date.now() + DAY)), repo), null)
  assert.equal(staleness(knowledgeWrittenAt(FULL, yesterday), repo), null)
  assert.equal(staleness(null, repo), null)
})

it('a tracked Source file is judged by its commits, not by a modification time a checkout rewrites', () => {
  const repo = repoCommittedIn2019({ 'package.json': '{}\n', 'vitest.config.js': 'x\n' })
  const found = knowledgeWrittenAt(withRun('Source: package.json, vitest.config.js, /package.json, .., ../outside.md'), new Date(Date.now() - DAY))
  assert.equal(staleness(found, repo), null)
  writeFile(repo, 'vitest.config.js', 'y\n')
  commitAt(repo, 'change the config', new Date())
  assert.deepEqual(staleness(found, repo).sources_changed, ['vitest.config.js'])
})

it('a Source file deleted or renamed after the knowledge file was written counts as changed', () => {
  const repo = repoCommittedIn2019({ 'jest.config.js': 'x\n', 'jest.setup.js': 'import "./polyfills.js"\n', 'README.md': 'x\n' })
  const found = knowledgeWrittenAt(withRun('Source: jest.config.js, jest.setup.js, README.md, never-existed.md'), new Date(Date.now() - DAY))
  rmSync(join(repo, 'jest.config.js'))
  renameSync(join(repo, 'jest.setup.js'), join(repo, 'vitest.setup.js'))
  commitAt(repo, 'move to vitest', new Date())
  const stale = staleness(found, repo)
  assert.deepEqual([stale.sources_changed, stale.sources_total], [['jest.config.js', 'jest.setup.js'], 3])
})

it('an untracked Source file counts as changed by its modification time', () => {
  const repo = repoWithOldDocs()
  writeFile(repo, 'docs/old.md', 'rewritten\n')
  assert.deepEqual(staleness(knowledgeWrittenAt(withRun('Source: docs/old.md, docs/older.md'), new Date(Date.now() - DAY)), repo).sources_changed, ['docs/old.md'])
})

it('a committed knowledge file dates from its last commit, and from its own edit once it has one', () => {
  const repo = repoCommittedIn2019({ 'package.json': '{}\n', 'src/total.js': 'x\n', '.claude/testing.md': withRun('Source: package.json, src/total.js') })
  const path = join(repo, '.claude', 'testing.md')
  const found = () => ({ path, text: readFileSync(path, 'utf8') })
  assert.equal(staleness(found(), repo), null)
  writeFile(repo, 'src/total.js', 'y\n')
  commitAt(repo, 'later', new Date('2020-01-01'))
  assert.deepEqual(staleness(found(), repo).sources_changed, ['src/total.js'])
  writeFile(repo, '.claude/testing.md', `${readFileSync(path, 'utf8')}- a trap added by hand\n`)
  assert.equal(staleness(found(), repo), null)
})

it('a hand edit does not make the file look fresh: the draft beside it dates it when the draft is older', () => {
  const repo = repoCommittedIn2019({ 'package.json': '{}\n', 'vitest.config.js': 'x\n' })
  writeFile(repo, 'vitest.config.js', 'y\n')
  commitAt(repo, 'change the config', new Date('2020-01-01'))
  const draftAt = (when) => knowledgeWrittenAt('the draft', when).path
  const edited = knowledgeWrittenAt(withRun('Source: package.json, vitest.config.js'), new Date())
  assert.equal(staleness(edited, repo), null)
  assert.equal(staleness(edited, repo, join(tempDir(), 'no-draft.md')), null)
  assert.deepEqual(staleness(edited, repo, draftAt(new Date('2019-06-01'))).sources_changed, ['vitest.config.js'])
  const declined = knowledgeWrittenAt(edited.text, new Date('2019-06-01'))
  assert.equal(staleness(declined, repo, draftAt(new Date())).since, '2019-06-01')
})

it('a knowledge file that names no bug skill is stale until it rules on the one the repository has', () => {
  const repo = repoWithOldDocs()
  const tomorrow = new Date(Date.now() + DAY)
  const stale = (text) => staleness(knowledgeWrittenAt(text, tomorrow), repo)
  writeFile(repo, '.claude/skills/debug-local/SKILL.md', 'x\n')
  assert.equal(stale(FULL), null)
  writeFile(repo, '.claude/skills/bug-from-evidence/SKILL.md', 'x\n')
  assert.equal(stale(FULL).unnamed_bug_skill, 'bug-from-evidence')
  assert.equal(stale(withRun('- `bug-from-evidence` handles bug reports but writes no failing test.')).unnamed_bug_skill, 'bug-from-evidence')
  assert.equal(stale(withRun('Not a bug-reproduction skill: bug-from-evidence')), null)
  assert.equal(stale(withRun('Bug-reproduction skill: fix-issue')), null)
})

it('a skills path that is not a directory does not break the check', () => {
  const repo = repoWithOldDocs()
  writeFile(repo, '.claude/skills', '../.agents/skills\n')
  assert.equal(staleness(knowledgeWrittenAt(FULL, new Date()), repo), null)
})

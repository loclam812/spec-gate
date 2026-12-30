import { it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { git } from '../cli/lib/exec.js'
import { runKnowledge } from '../cli/tests.js'
import { KNOWLEDGE_FULL, makeFixtureRepo, tempDir, writeFile } from './helpers.js'

function setup() {
  const { repo } = makeFixtureRepo()
  const env = { ...process.env, SPEC_GATE_HOME: tempDir('sg-home-') }
  const run = (...argv) => {
    const chunks = []
    const code = runKnowledge([...argv, '--repo', repo], { env, out: { write: (text) => chunks.push(text) } })
    return { code, json: JSON.parse(chunks.join('')) }
  }
  return { repo, env, run }
}

it('knowledge path says where the file is or where to create it', () => {
  const { repo, run } = setup()
  const missing = run('path').json
  assert.equal(missing.found, false)
  assert.match(missing.repo_path, /\.claude[/\\]testing\.md$/)
  writeFile(repo, '.claude/testing.md', KNOWLEDGE_FULL)
  assert.equal(run('path').json.found, true)
})

it('a store file written before the repository had a remote is still found, and a file under the new slug wins', () => {
  const { repo, env, run } = setup()
  const before = run('path').json.store_path
  mkdirSync(dirname(before), { recursive: true })
  writeFileSync(before, KNOWLEDGE_FULL)
  git(repo, ['remote', 'add', 'origin', 'https://github.com/acme/shop.git'])
  const after = run('path').json
  assert.equal(after.path, before)
  assert.equal(after.store_path, join(env.SPEC_GATE_HOME, 'projects', 'github.com-acme-shop', 'knowledge.md'))
  assert.equal(run('draft').json.current, before)
  writeFileSync(after.store_path, KNOWLEDGE_FULL)
  assert.equal(run('path').json.path, after.store_path)
})

it('knowledge check lists missing sections and fails', () => {
  const { repo, run } = setup()
  writeFile(repo, 'draft.md', '# x\n## Run\nnpm test\n')
  const result = run('check', '--file', join(repo, 'draft.md'))
  assert.equal(result.code, 1)
  assert.equal(result.json.errors.length, 5)
})

it('knowledge draft renders the learn-project prompt with the old skill when given', () => {
  const { repo, env, run } = setup()
  writeFile(repo, 'old-skill/SKILL.md', '---\nname: write-tests\n---\nUse renderWithCart().\n')
  const draft = run('draft', '--old-skill', join(repo, 'old-skill')).json
  assert.equal(draft.model, 'sonnet')
  assert.match(readFileSync(draft.prompt_file, 'utf8'), /old-skill[/\\]SKILL\.md/)
  assert.match(draft.output, /knowledge\.draft\.md$/)
  assert.ok(draft.prompt_file.startsWith(env.SPEC_GATE_HOME) && draft.output.startsWith(env.SPEC_GATE_HOME))
})

it('knowledge draft accepts a SKILL.md file as the old skill', () => {
  const { repo, run } = setup()
  writeFile(repo, 'old-skill/SKILL.md', 'Use renderWithCart().\n')
  const draft = run('draft', '--old-skill', join(repo, 'old-skill', 'SKILL.md')).json
  assert.match(readFileSync(draft.prompt_file, 'utf8'), /old-skill[/\\]SKILL\.md/)
})

it('knowledge path names the repository\'s bug-reproduction skill when the file declares one', () => {
  const { repo, run } = setup()
  writeFile(repo, '.claude/testing.md', KNOWLEDGE_FULL)
  assert.equal(run('path').json.bug_skill, null)
  writeFile(repo, '.claude/testing.md', KNOWLEDGE_FULL.replace('## Run\n', '## Run\nBug-reproduction skill: bug-from-evidence\n'))
  assert.equal(run('path').json.bug_skill, 'bug-from-evidence')
})

it('the learn-project prompt asks for the bug-reproduction skill line', () => {
  const { run } = setup()
  assert.match(readFileSync(run('draft').json.prompt_file, 'utf8'), /Bug-reproduction skill: <skill name>/)
})

it('the learn-project prompt asks for full Source paths, which the stale check resolves from the repository root', () => {
  const { run } = setup()
  assert.match(readFileSync(run('draft').json.prompt_file, 'utf8'), /each as its full path from the repository root/)
})

it('knowledge path names the repository\'s test-writing skill when the file declares one', () => {
  const { repo, run } = setup()
  writeFile(repo, '.claude/testing.md', KNOWLEDGE_FULL.replace('## Run\n', '## Run\nTest-writing skill: write-shop-tests\n'))
  assert.equal(run('path').json.test_skill, 'write-shop-tests')
  assert.match(readFileSync(run('draft').json.prompt_file, 'utf8'), /Test-writing skill: <skill name>/)
})

it('knowledge path says when the file looks stale', () => {
  const { repo, run } = setup()
  assert.equal(run('path').json.stale, null)
  writeFile(repo, '.claude/testing.md', KNOWLEDGE_FULL)
  assert.equal(run('path').json.stale, null)
  writeFile(repo, '.claude/skills/bug-from-evidence/SKILL.md', 'x\n')
  assert.equal(run('path').json.stale.unnamed_bug_skill, 'bug-from-evidence')
})

it('knowledge path dates a hand-edited file from the draft in the store', () => {
  const { repo, run } = setup()
  const { output } = run('draft').json
  writeFile(repo, '.claude/testing.md', KNOWLEDGE_FULL.replace('## Run\n', '## Run\nSource: package.json\n'))
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000)
  utimesSync(join(repo, '.claude', 'testing.md'), tomorrow, tomorrow)
  assert.equal(run('path').json.stale, null)
  writeFileSync(output, KNOWLEDGE_FULL)
  utimesSync(output, new Date('2019-01-01'), new Date('2019-01-01'))
  assert.deepEqual(run('path').json.stale.sources_changed, ['package.json'])
})

it('knowledge draft on a repository that has a knowledge file asks for an update of it', () => {
  const { repo, run } = setup()
  const first = run('draft').json
  assert.equal(first.current, null)
  assert.match(readFileSync(first.prompt_file, 'utf8'), /Current knowledge file: None\./)
  writeFile(repo, '.claude/testing.md', KNOWLEDGE_FULL)
  const update = run('draft').json
  assert.equal(update.current, join(repo, '.claude', 'testing.md'))
  assert.ok(readFileSync(update.prompt_file, 'utf8').includes(`Current knowledge file: ${update.current}`))
})

it('knowledge draft removes the draft of an earlier run, so a failed agent cannot pass the check with it', () => {
  const { run } = setup()
  const { output } = run('draft').json
  writeFileSync(output, KNOWLEDGE_FULL)
  run('draft')
  assert.equal(existsSync(output), false)
})

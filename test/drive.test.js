import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { driveSpecToTests } from '../cli/lib/drive.js'
import { loadSample } from '../cli/lib/sample.js'
import { prepareWorkspace } from '../cli/lib/workspace.js'
import { VERSION } from '../cli/lib/version.js'
import { BUGGY_TOTAL, KNOWLEDGE_FULL, commitAll, makeFixtureRepo, tempDir, withPath, writeFile, writeSample, evalIt as it } from './helpers.js'

const FIXTURES = fileURLToPath(new URL('./fixtures/drive', import.meta.url))

// The stub plays every agent: it reads the prompt path from its -p argument and writes that
// step's output next to the run, as the real agents would.
function stubEnv({ first = 'cases.yaml', then = 'cases.yaml', sleep = 0, failOn = '', answerOnce = false, splitOnce = false }) {
  const bin = tempDir('sg-bin-')
  const log = join(bin, 'calls.log')
  writeFile(bin, 'claude', `#!/bin/sh
printf 'cwd=%s args=%s\\n' "$PWD" "$(printf '%s' "$*" | tr '\\n' ' ')" >> "${log}"
echo '{"type":"system","subtype":"init","model":"claude-opus-5-5","claude_code_version":"2.1.314"}'
[ "${sleep}" != "0" ] && sleep ${sleep}
case "$2" in
  "You stand in"*)
    out=$(printf '%s\\n' "$2" | sed -n 's/^Write \\(.*\\) as YAML.*/\\1/p')
    if [ "${answerOnce}" = "false" ] || [ ! -f "${bin}/answered" ]; then
      printf -- '- { id: Q1, answer: "unknown — assumed: totals keep full precision" }\\n' > "$out"; touch "${bin}/answered"
    fi
    echo '{"type":"result","total_cost_usd":0.25}'; exit 0 ;;
esac
path=$(echo "$2" | sed -e 's/^Read //' -e 's/ and do exactly.*$//')
run=$(dirname "$(dirname "$path")")
case "$path" in
  *${failOn}) [ -n "${failOn}" ] && { echo 'usage limit reached' >&2; exit 1; } ;;
esac
case "$path" in
  */prompts/qc.md)
    [ -n "$POST" ] && { ls "$POST" >/dev/null 2>&1 && echo 'fixed tree readable' >> "${log}" || echo 'fixed tree hidden' >> "${log}"; }
    if [ "${splitOnce}" = "true" ] && [ ! -f "${bin}/split" ]; then cp "$FIXTURES/cases-split.yaml" "$run/cases.yaml"; touch "${bin}/split"
    elif [ -f "$run/decisions.md" ]; then cp "$FIXTURES/${then}" "$run/cases.yaml"; else cp "$FIXTURES/${first}" "$run/cases.yaml"; fi ;;
  */prompts/write-tests.md) cat .claude/testing.md >> "${log}" 2>/dev/null; mkdir -p test && cp "$FIXTURES/c1.test.js" test/c1.test.js && printf 'files: [test/c1.test.js]\\n' > "$run/tests.yaml" ;;
esac
echo '{"type":"result","total_cost_usd":0.25}'
`)
  chmodSync(join(bin, 'claude'), 0o755)
  return { env: { ...withPath(process.env, bin), FIXTURES }, log }
}

function setup({ knowledge = null, tracked = null } = {}) {
  const { repo } = makeFixtureRepo()
  writeFile(repo, 'package.json', JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }))
  writeFile(repo, 'src/total.js', BUGGY_TOTAL)
  if (tracked) writeFile(repo, '.claude/testing.md', tracked)
  const preFix = commitAll(repo, 'test script, total not yet multiplying by quantity')
  const sample = loadSample(
    writeSample(tempDir(), { id: 'demo-1', pre_fix: preFix, post_fix: preFix, test_command: 'node --test {file}', test_globs: ['**/*.test.js'] }),
  )
  if (knowledge) writeFile(sample.dir, 'knowledge.md', knowledge)
  const sides = prepareWorkspace(sample, repo, tempDir())
  return { sample, sides, candidate: { name: 'spec-to-tests', allowed_tools: ['Read', 'Write'], timeout_s: 60 } }
}

it('drives the tests flow to the written tests', () => {
  const { sample, sides, candidate } = setup()
  const outDir = tempDir()
  driveSpecToTests(candidate, sample, sides.pre, outDir, { env: stubEnv({}).env, hide: [sides.post], watch: [sides.post] })
  assert.ok(existsSync(join(sides.pre, 'test/c1.test.js')))
  assert.match(readFileSync(join(outDir, 'spec-to-tests/report.md'), 'utf8'), /Tests written/)
  const cost = JSON.parse(readFileSync(join(outDir, 'cost.json'), 'utf8'))
  assert.equal(cost.usd, 0.5)
  assert.deepEqual(cost.agents[0], { step: 'qc', model: 'opus', model_id: 'claude-opus-5-5', claude_code: '2.1.314', usd: 0.25 })
  assert.deepEqual(JSON.parse(readFileSync(join(outDir, 'leaks.json'), 'utf8')), { outside: [] })
  assert.equal(existsSync(join(outDir, 'stuck.json')), false)
})

it('a question the answers file does not settle is answered unknown and recorded as assumed', () => {
  const { sample, sides, candidate } = setup()
  const outDir = tempDir()
  driveSpecToTests(candidate, sample, sides.pre, outDir, { env: stubEnv({ first: 'cases-question.yaml' }).env, hide: [sides.post], watch: [sides.post] })
  assert.match(readFileSync(join(outDir, 'spec-to-tests/decisions.md'), 'utf8'), /Answer: unknown — assumed: totals keep full precision/)
  assert.ok(existsSync(join(sides.pre, 'test/c1.test.js')))
})

it('a loop that gets stuck is recorded, not thrown', () => {
  const { sample, sides, candidate } = setup()
  const outDir = tempDir()
  driveSpecToTests(candidate, sample, sides.pre, outDir, { env: stubEnv({ first: 'cases-broken.yaml' }).env, hide: [sides.post], watch: [sides.post] })
  assert.match(JSON.parse(readFileSync(join(outDir, 'stuck.json'), 'utf8')).reason, /^qc: output failed its checks 3 times .*the request has nothing to test/)
})

it('a request the QC splits is driven one smaller request at a time, as the skill tells a user to', () => {
  const { sample, sides, candidate } = setup()
  const outDir = tempDir()
  driveSpecToTests(candidate, sample, sides.pre, outDir, { env: stubEnv({ splitOnce: true }).env, hide: [sides.post], watch: [sides.post] })
  assert.ok(existsSync(join(sides.pre, 'test/c1.test.js')))
  assert.match(readFileSync(join(outDir, 'spec-to-tests/cases.yaml'), 'utf8'), /^split:/)
  assert.match(readFileSync(join(outDir, 'spec-to-tests/part-1/report.md'), 'utf8'), /Tests written/)
  assert.match(readFileSync(join(outDir, 'spec-to-tests/part-2/report.md'), 'utf8'), /Tests written/)
  const versions = (dir) => readFileSync(join(outDir, dir, 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line).version)
  for (const dir of ['spec-to-tests', 'spec-to-tests/part-2']) assert.deepEqual([...new Set(versions(dir))], [VERSION])
  assert.equal(JSON.parse(readFileSync(join(outDir, 'cost.json'), 'utf8')).usd, 1.25)
  assert.equal(existsSync(join(outDir, 'stuck.json')), false)
})

it('a split part that gets stuck is recorded, and the other parts still run', () => {
  const { sample, sides, candidate } = setup()
  const outDir = tempDir()
  driveSpecToTests(candidate, sample, sides.pre, outDir, { env: stubEnv({ splitOnce: true, first: 'cases-broken.yaml' }).env, hide: [sides.post], watch: [sides.post] })
  assert.match(JSON.parse(readFileSync(join(outDir, 'stuck.json'), 'utf8')).reason, /^part 1: qc: output failed its checks 3 times/)
  assert.ok(existsSync(join(outDir, 'spec-to-tests/part-2/state.json')))
})

it('a claude that exits non-zero fails the run like a prompted candidate, and keeps what it has', () => {
  const { sample, sides, candidate } = setup()
  const outDir = tempDir()
  const { env } = stubEnv({ failOn: 'write-tests.md' })
  assert.throws(() => driveSpecToTests(candidate, sample, sides.pre, outDir, { env, hide: [sides.post], watch: [sides.post] }), /claude exited 1: usage limit reached/)
  assert.equal(JSON.parse(readFileSync(join(outDir, 'cost.json'), 'utf8')).usd, 0.25)
  assert.ok(existsSync(join(outDir, 'transcript.jsonl')))
})

it('the answerer gets its prompt inline, outside the tree, with no Read tool', () => {
  const { sample, sides, candidate } = setup()
  const { env, log } = stubEnv({ first: 'cases-question.yaml' })
  driveSpecToTests(candidate, sample, sides.pre, tempDir(), { env, hide: [sides.post], watch: [sides.post] })
  const calls = readFileSync(log, 'utf8').trim().split('\n')
  const answerer = calls.find((line) => line.includes('You stand in'))
  assert.doesNotMatch(answerer, /cwd=[^ ]*\/pre /)
  assert.match(answerer, /--allowedTools Write( |$)/)
  assert.ok(calls.every((line) => line.includes('--add-dir')))
})

it('an answers file from an earlier round is never reused', () => {
  const { sample, sides, candidate } = setup()
  const outDir = tempDir()
  const { env } = stubEnv({ first: 'cases-question.yaml', then: 'cases-question-2.yaml', answerOnce: true })
  driveSpecToTests(candidate, sample, sides.pre, outDir, { env, hide: [sides.post], watch: [sides.post] })
  assert.match(JSON.parse(readFileSync(join(outDir, 'stuck.json'), 'utf8')).reason, /^ask: /)
})

it('a driven run has a deadline across all its agents', () => {
  const { sample, sides } = setup()
  const outDir = tempDir()
  // A question round makes three agents of 0.9 s, which no machine fits in the 2 s budget; two can fit.
  const { env } = stubEnv({ sleep: 0.9, first: 'cases-question.yaml' })
  const started = Date.now()
  const candidate = { name: 'spec-to-tests', allowed_tools: ['Read', 'Write'], timeout_s: 1 }
  assert.throws(() => driveSpecToTests(candidate, sample, sides.pre, outDir, { env, hide: [sides.post], watch: [sides.post] }), /out of time|timed out/)
  assert.ok(Date.now() - started < 2600, `took ${Date.now() - started} ms`)
})

it('the driven QC is the blind one the skill runs: outside the tree, reading its run folder only', () => {
  const { sample, sides, candidate } = setup()
  const outDir = tempDir()
  const { env, log } = stubEnv({})
  driveSpecToTests(candidate, sample, sides.pre, outDir, { env: { ...env, POST: sides.post }, hide: [sides.post], watch: [sides.post] })
  const calls = readFileSync(log, 'utf8').split('\n')
  const qc = calls.find((call) => call.includes('/prompts/qc.md'))
  const writer = calls.find((call) => call.includes('/prompts/write-tests.md'))
  const tree = realpathSync(sides.pre)
  assert.doesNotMatch(qc, new RegExp(`^cwd=${tree}`))
  const [, allowed] = qc.match(/--add-dir (\S+) --allowedTools Read\(\/\1\/\*\*\),Edit\(\/\1\/cases\.yaml\) --disallowedTools Bash,Grep,Glob/) ?? []
  assert.match(allowed ?? '', /\/projects\/[^/]+\/runs\/[^/]+$/)
  assert.equal(allowed.startsWith(tree), false)
  assert.match(qc, new RegExp(`Read ${allowed}/prompts/qc\\.md `), 'the prompt names the folder by the path the QC may read')
  assert.deepEqual(calls.filter((call) => call.startsWith('fixed tree')), ['fixed tree hidden'])
  assert.match(writer, new RegExp(`^cwd=${tree} `))
  assert.equal(existsSync(join(outDir, 'qc-reads.json')), false)
  const agents = JSON.parse(readFileSync(join(outDir, 'cost.json'), 'utf8')).agents
  assert.equal(readFileSync(join(outDir, 'transcript.jsonl'), 'utf8').split('"subtype":"init"').length - 1, agents.length)
})

it('a blind QC that fails ends the driven run with its error, and its cost is kept', () => {
  const { sample, sides, candidate } = setup()
  const outDir = tempDir()
  const { env } = stubEnv({ failOn: 'qc.md' })
  assert.throws(() => driveSpecToTests(candidate, sample, sides.pre, outDir, { env, hide: [sides.post], watch: [sides.post] }), /claude exited 1: usage limit reached/)
  assert.deepEqual(JSON.parse(readFileSync(join(outDir, 'cost.json'), 'utf8')).agents.map((agent) => agent.step), ['qc'])
})

it('a blind QC gets the time the driven run has left, not its own default', () => {
  const { sample, sides } = setup()
  const { env } = stubEnv({ sleep: 5 })
  const candidate = { name: 'spec-to-tests', allowed_tools: ['Read', 'Write'], timeout_s: 2 }
  assert.throws(() => driveSpecToTests(candidate, sample, sides.pre, tempDir(), { env, hide: [sides.post], watch: [sides.post] }), /the QC timed out after [12] s/)
})

it('a knowledge file the pre-fix tree tracks is restored after the run', () => {
  const { sample, sides, candidate } = setup({ knowledge: KNOWLEDGE_FULL, tracked: '# repo own notes\n' })
  const { env } = stubEnv({})
  driveSpecToTests(candidate, sample, sides.pre, tempDir(), { env, hide: [sides.post], watch: [sides.post] })
  assert.equal(readFileSync(join(sides.pre, '.claude/testing.md'), 'utf8'), '# repo own notes\n')
  assert.equal(spawnSync('git', ['status', '--porcelain', '--', '.claude'], { cwd: sides.pre, encoding: 'utf8' }).stdout, '')
})

it("a candidate's knowledge file for the sample replaces the sample's own", () => {
  const { sample, sides, candidate } = setup({ knowledge: KNOWLEDGE_FULL })
  const dir = tempDir()
  writeFile(dir, 'knowledge/demo-1.md', '# Testing knowledge: shop\n\n## Domain terms\n\n- floating date: a calendar date with no time zone\n')
  const { env, log } = stubEnv({})
  driveSpecToTests({ ...candidate, dir }, sample, sides.pre, tempDir(), { env, hide: [sides.post], watch: [sides.post] })
  assert.match(readFileSync(log, 'utf8'), /floating date: a calendar date with no time zone/)
  assert.doesNotMatch(readFileSync(log, 'utf8'), /## Where tests go/)
})

it('a sample knowledge file reaches the writer as the repository knowledge file', () => {
  const { sample, sides, candidate } = setup({ knowledge: KNOWLEDGE_FULL })
  const { env, log } = stubEnv({})
  driveSpecToTests(candidate, sample, sides.pre, tempDir(), { env, hide: [sides.post], watch: [sides.post] })
  assert.match(readFileSync(log, 'utf8'), /write-tests/)
  assert.match(readFileSync(log, 'utf8'), /## Domain terms/)
  assert.equal(existsSync(join(sides.pre, '.claude/testing.md')), false)
})

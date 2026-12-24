import { it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { lockPath } from '../cli/lib/repo-lock.js'
import { FIXED_TOTAL, writeFile } from './helpers.js'
import { stringify } from 'yaml'
import { C1_TEST, CASES, LEGACY_RED, OLD_TEST, REQUEST, setup, toDone } from './tests-helpers.js'

const report = (result) => readFileSync(result.json.report, 'utf8')

it('verify passes when the new tests are green and no old test broke', () => {
  const { repo, cli, verify } = setup()
  toDone(cli, repo)
  writeFile(repo, 'src/total.js', FIXED_TOTAL)
  const result = verify()
  assert.equal(result.code, 0)
  assert.match(report(result), /S1: The total multiplies price by quantity\. \| C1 \| green/)
})

it('verify fails on a test that passed before the change and fails after it', () => {
  const { repo, cli, verify } = setup({ extraTests: { 'test/old.test.js': OLD_TEST, 'test/legacy.test.js': LEGACY_RED } })
  toDone(cli, repo)
  writeFile(repo, 'src/total.js', 'export function total() {\n  return 6\n}\n')
  const result = verify()
  assert.equal(result.code, 1)
  assert.match(report(result), /## Regressions\n\n- test > one item at quantity one costs its price \(assertion: Expected values to be strictly equal:\)\n/)
  assert.doesNotMatch(report(result).split('## Regressions')[1].split('## Gaps')[0], /legacy check/)
})

const oldTest = (name, items, expected) =>
  `import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { total } from '../src/total.js'\n\ntest('${name}', () => {\n  assert.equal(total(${items}), ${expected})\n})\n`
const BREAKS_ONE_ITEM = 'export function total(items) {\n  return items.length ? 6 : 0\n}\n'

it('verify fails on a broken old test whose file also holds a test named with a greater-than sign', () => {
  const arrow = OLD_TEST.replace("test('one item", "test('maps a -> b', () => {})\n\ntest('one item")
  const { repo, cli, verify } = setup({ extraTests: { 'test/old.test.js': arrow } })
  toDone(cli, repo)
  writeFile(repo, 'src/total.js', BREAKS_ONE_ITEM)
  const result = verify()
  assert.equal(result.code, 1)
  assert.match(report(result), /## Regressions\n\n- test > one item at quantity one costs its price \(assertion: /)
})

it('verify fails on a broken old test that shares its name with a passing test in another file', () => {
  const { repo, cli, verify } = setup({
    extraTests: {
      'test/a-old.test.js': oldTest('totals the cart', '[{ price: 2, qty: 1 }]', 2),
      'test/b-old.test.js': oldTest('totals the cart', '[]', 0),
    },
  })
  toDone(cli, repo)
  writeFile(repo, 'src/total.js', BREAKS_ONE_ITEM)
  const result = verify()
  assert.equal(result.code, 1)
  assert.match(report(result), /## Regressions\n\n- test > totals the cart \(assertion: /)
})

it('a failed verify keeps each regression and its error in the run log, which the next verify does not overwrite', () => {
  const { repo, cli, verify } = setup({ extraTests: { 'test/old.test.js': OLD_TEST } })
  toDone(cli, repo)
  writeFile(repo, 'src/total.js', 'export function total() {\n  return 6\n}\n')
  const failed = verify()
  writeFile(repo, 'src/total.js', FIXED_TOTAL)
  assert.equal(verify().code, 0)
  const events = readFileSync(join(dirname(failed.json.report), 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  const [first, second] = events.filter((event) => event.kind === 'verify')
  assert.equal(first.regressions, 1)
  assert.deepEqual(first.failures, [{ test: 'test > one item at quantity one costs its price', kind: 'assertion', error: 'Expected values to be strictly equal:' }])
  assert.equal(second.failures, undefined)
})

it('verify stops while another spec-gate process runs tests in the same working tree', () => {
  const { repo, env, cli, verify } = setup()
  toDone(cli, repo)
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
  try {
    const path = lockPath(repo, env)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify({ pid: child.pid, command: 'verify', repo, started: '2026-11-30T10:00:00.000Z' }))
    assert.throws(() => verify(), /verify: spec-gate verify \(pid \d+, started .*\) is running tests in this working tree/)
  } finally {
    child.kill()
  }
})

it('verify warns when the run it picked by itself started more than a day ago, and not when --run names it', () => {
  const { repo, cli, verify } = setup()
  toDone(cli, repo)
  const runDir = dirname(cli('next').json.report)
  const stamp = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString().replace(/[-:]/g, '').replace('T', '-').replace('.', '-').replace('Z', '')
  const id = `${stamp}-${basename(runDir).slice(-4)}`
  const statePath = join(runDir, 'state.json')
  writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, 'utf8')), id }))
  renameSync(runDir, join(dirname(runDir), id))
  writeFile(repo, 'src/total.js', FIXED_TOTAL)
  const picked = verify()
  const warning = `verify picked run ${id}, the latest of this working tree, which started 3 days ago for "${REQUEST}". If that is not the change being checked, pass --run <id>.`
  assert.equal(picked.json.warning, warning)
  assert.match(report(picked), new RegExp(`\\*\\*Result:\\*\\* pass\\n\\n\\*\\*Warning:\\*\\* ${warning.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n`))
  const named = verify('--run', id)
  assert.equal(named.json.warning, undefined)
  assert.doesNotMatch(report(named), /Warning/)
})

it('verify reports an edited guarded test file and leaves it as it is', () => {
  const { repo, cli, verify } = setup()
  toDone(cli, repo)
  writeFile(repo, 'test/total.test.js', C1_TEST.replace('6)', '2)'))
  writeFile(repo, 'src/total.js', FIXED_TOTAL)
  const result = verify()
  assert.equal(result.code, 1)
  assert.match(report(result), /test\/total\.test\.js changed after the tests were written/)
  assert.match(readFileSync(join(repo, 'test/total.test.js'), 'utf8'), /2\)/)
})

it('verify fails while a new test is still red, including one accepted as red (missing)', () => {
  const { repo, cli, verify } = setup()
  toDone(cli, repo, { testFile: 'test/refund.test.js', source: C1_TEST.replace('../src/total.js', '../src/refund.js') })
  const result = verify()
  assert.equal(result.code, 1)
  assert.match(report(result), /## Red tests\n\n- test\/refund\.test\.js/)
  assert.match(report(result), /\| S1: The total multiplies price by quantity\. \| C1 \| red \|/)
})

it('verify notes a suite it could not compare instead of passing it silently', () => {
  const { repo, cli, verify } = setup()
  toDone(cli, repo)
  const profilePath = join(dirname(cli('next').json.report), 'profile.json')
  const profile = JSON.parse(readFileSync(profilePath, 'utf8'))
  writeFileSync(profilePath, JSON.stringify({ ...profile, stacks: profile.stacks.map((stack) => ({ ...stack, suite_command: null })) }))
  writeFile(repo, 'src/total.js', FIXED_TOTAL)
  const result = verify()
  assert.equal(result.code, 0)
  assert.match(report(result), /## Notes\n\n- suite not checked: node-test has no per-test suite report\n/)
})

it('verify fails when a suite with recorded results reports nothing after the change', () => {
  const { repo, cli, verify } = setup({ extraTests: { 'test/old.test.js': OLD_TEST } })
  toDone(cli, repo)
  const profilePath = join(dirname(cli('next').json.report), 'profile.json')
  const profile = JSON.parse(readFileSync(profilePath, 'utf8'))
  writeFileSync(profilePath, JSON.stringify({ ...profile, stacks: profile.stacks.map((stack) => ({ ...stack, suite_command: 'node -e "process.exit(1)"' })) }))
  writeFile(repo, 'src/total.js', FIXED_TOTAL)
  const result = verify()
  assert.equal(result.code, 1)
  assert.match(report(result), /## Regressions\n\n- node-test in \.: the suite timed out or reported no test, so it could not be compared with its recorded results\n/)
})

it('verify fails on a Go package that stopped compiling, even when every recorded test still ran', () => {
  const { repo, cli, verify } = setup()
  toDone(cli, repo)
  const runDir = dirname(cli('next').json.report)
  const profile = JSON.parse(readFileSync(join(runDir, 'profile.json'), 'utf8'))
  const go = { report: 'go-json', report_file: null, test_command: 'cat guarded.jsonl', suite_command: 'cat suite.jsonl' }
  writeFileSync(join(runDir, 'profile.json'), JSON.stringify({ ...profile, stacks: profile.stacks.map((stack) => ({ ...stack, ...go })) }))
  writeFileSync(join(runDir, 'suite-baseline.json'), JSON.stringify({ 'node-test in .': { failing: [], passing: ['TestParse'] } }))
  writeFile(repo, 'guarded.jsonl', '{"Action":"pass","Package":"example.com/shop/a","Test":"C1: total multiplies price by quantity"}\n')
  writeFile(repo, 'suite.jsonl', readFileSync(new URL('fixtures/go/source-build-failed.jsonl', import.meta.url), 'utf8'))
  const result = verify()
  assert.equal(result.code, 1)
  assert.match(report(result), /## Regressions\n\n- example\.com\/shop\/b \[package failed\] \(missing: b\/b\.go:3:43: undefined: missing\)\n- example\.com\/shop\/c \[package failed\]/)
  assert.doesNotMatch(report(result), /not compared/)
})

it('verify notes a suite whose tests could not be compared because none passed when it was recorded', () => {
  const { repo, cli, verify } = setup()
  toDone(cli, repo)
  writeFile(repo, 'src/total.js', FIXED_TOTAL)
  const result = verify()
  assert.equal(result.code, 0)
  assert.match(report(result), /## Notes\n\n- tests not compared: no test of node-test in \. passed when the suite was recorded\n/)
})

const RATE_TEST = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { rate } from '../src/tax.js'\n\ntest('the rate is two', () => {\n  assert.equal(rate, 2)\n})\n"

it('verify fails when an old test file stops loading, since its tests passed when recorded and no longer run', () => {
  const { repo, cli, verify } = setup({ extraTests: { 'src/tax.js': 'export const rate = 2\n', 'test/old.test.js': RATE_TEST } })
  toDone(cli, repo)
  writeFile(repo, 'src/total.js', FIXED_TOTAL)
  writeFile(repo, 'src/tax.js', 'export const percent = 2\n')
  const result = verify()
  assert.equal(result.code, 1)
  // node --test names a file that did not load by its path, with \ on Windows.
  assert.match(report(result), /## Regressions\n\n- test > test[\\/]old\.test\.js \(/)
  assert.match(report(result), /- not run: 1 test that passed when the suite was recorded did not run now: test > the rate is two\n/)
})

it('a recorded test that no longer runs is noted, not failed, when nothing new fails', () => {
  const { repo, cli, verify } = setup({ extraTests: { 'src/tax.js': 'export const rate = 2\n', 'test/old.test.js': RATE_TEST } })
  toDone(cli, repo)
  writeFile(repo, 'src/total.js', FIXED_TOTAL)
  rmSync(join(repo, 'test/old.test.js'))
  const result = verify()
  assert.equal(result.code, 0)
  assert.match(report(result), /- not run: 1 test that passed when the suite was recorded did not run now: test > the rate is two\n/)
})

it('verify without --run skips a later stuck run and checks the last finished one', () => {
  const { repo, cli, verify } = setup()
  toDone(cli, repo)
  const finished = basename(dirname(cli('next').json.report))
  writeFile(repo, 'src/total.js', FIXED_TOTAL)
  assert.equal(cli('adopt', '--file', 'test/total.test.js', '--request', REQUEST).json.step, 'stuck')
  const result = verify()
  assert.equal(result.code, 0)
  assert.equal(basename(dirname(result.json.report)), finished)
  assert.match(result.json.warning, new RegExp(`^verify looked past run \\S+, which is stuck, and checked run ${finished}, the last finished one of this working tree\\. If that is not the change being checked, pass --run <id>\\.$`))
  assert.equal(verify('--run', finished).json.warning, undefined)
})

it('verify still refuses while the latest run of the tree is under way', () => {
  const { repo, cli, verify } = setup()
  toDone(cli, repo)
  cli('start', '--request', REQUEST)
  assert.throws(() => verify(), /verify: run \S+ is at step discover; finish spec-gate tests first/)
})

it('a stray entry in the runs folder does not break picking the latest run', () => {
  const { repo, cli, verify } = setup()
  toDone(cli, repo)
  const runs = dirname(dirname(cli('next').json.report))
  writeFileSync(join(runs, '.DS_Store'), '')
  mkdirSync(join(runs, 'zz-half-written'))
  writeFile(repo, 'src/total.js', FIXED_TOTAL)
  assert.equal(verify().code, 0)
})

it('an approved change to a guarded test is amended with a reason, and verify then accepts it', () => {
  const { repo, cli, verify } = setup()
  toDone(cli, repo)
  assert.throws(() => cli('amend', '--file', 'test/total.test.js', '--reason', 'x'), /amend: test\/total\.test\.js has not changed since it was guarded/)
  writeFile(repo, 'test/total.test.js', C1_TEST.replace("'C1: total multiplies price by quantity'", "'C1: total multiplies the unit price by the quantity'"))
  assert.throws(() => cli('amend', '--file', 'test/total.test.js'), /amend: give the reason with --reason/)
  assert.throws(() => cli('amend', '--file', 'test/other.test.js', '--reason', 'x'), /amend: test\/other\.test\.js is not a guarded test or helper of this run/)
  assert.deepEqual(cli('amend', '--file', 'test/total.test.js', '--reason', 'the user approved a clearer name').json, { amended: 'test/total.test.js' })
  writeFile(repo, 'src/total.js', FIXED_TOTAL)
  const result = verify()
  assert.equal(result.code, 0)
  assert.match(report(result), /- Amended test\/total\.test\.js after the tests were written: the user approved a clearer name/)
})

it('a test that fails once and passes on a rerun is reported as flaky, not as a regression', () => {
  const FLAKY = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { existsSync, writeFileSync } from 'node:fs'\n\ntest('passes after its first run', () => {\n  const mark = new URL('./.ran', import.meta.url)\n  const first = !existsSync(mark)\n  writeFileSync(mark, 'x')\n  assert.equal(first, false)\n})\n"
  const { repo, cli, verify } = setup({ extraTests: { 'test/flaky.test.js': "import { test } from 'node:test'\n\ntest('passes after its first run', () => {})\n" } })
  toDone(cli, repo)
  writeFile(repo, 'test/flaky.test.js', FLAKY)
  writeFile(repo, 'src/total.js', FIXED_TOTAL)
  const result = verify()
  assert.equal(result.code, 0)
  assert.match(report(result), /## Regressions\n\nNone\./)
  assert.match(report(result), /flaky: test > passes after its first run failed once and passed on a rerun/)
})

// The companion holds a marker for a while; the load test fails when it runs at the same time.
const UNDER_LOAD = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\nimport { existsSync } from 'node:fs'\n\ntest('fails while another file is busy', async () => {\n  await new Promise((done) => setTimeout(done, 400))\n  assert.equal(existsSync(new URL('./.busy', import.meta.url)), false)\n})\n"
const BUSY = "import { test } from 'node:test'\nimport { rmSync, writeFileSync } from 'node:fs'\n\ntest('keeps another file busy', async () => {\n  const mark = new URL('./.busy', import.meta.url)\n  writeFileSync(mark, 'x')\n  await new Promise((done) => setTimeout(done, 1500))\n  rmSync(mark)\n})\n"

it('a test that fails twice in the full suite but passes when its file runs alone is noted, not counted as a regression', () => {
  const { repo, cli, verify } = setup({ extraTests: { 'test/load.test.js': UNDER_LOAD } })
  toDone(cli, repo)
  writeFile(repo, 'test/busy.test.js', BUSY)
  writeFile(repo, 'src/total.js', FIXED_TOTAL)
  const result = verify()
  assert.match(report(result), /## Regressions\n\nNone\./)
  assert.match(report(result), /suite only: test > fails while another file is busy failed twice in the full suite and passed when its file ran alone/)
  assert.equal(result.code, 0)
})

const LATER_RED = "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\n\ntest('a later feature not built yet', () => {\n  assert.fail('not built')\n})\n"

it('a failing test added after the tests were written is noted, not counted as a regression', () => {
  const { repo, cli, verify } = setup()
  toDone(cli, repo)
  writeFile(repo, 'test/later.test.js', LATER_RED)
  writeFile(repo, 'src/total.js', FIXED_TOTAL)
  const result = verify()
  assert.equal(result.code, 0)
  assert.match(report(result), /## Regressions\n\nNone\./)
  assert.match(report(result), /- not compared: test > a later feature not built yet fails now but did not pass when the suite was recorded/)
})

it('a run recorded before passing tests were kept counts every new failure as a regression', () => {
  const { repo, cli, verify } = setup()
  toDone(cli, repo)
  const baselinePath = join(dirname(cli('next').json.report), 'suite-baseline.json')
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
  writeFileSync(baselinePath, JSON.stringify(Object.fromEntries(Object.entries(baseline).map(([key, suite]) => [key, suite.failing]))))
  writeFile(repo, 'test/later.test.js', LATER_RED)
  writeFile(repo, 'src/total.js', FIXED_TOTAL)
  const result = verify()
  assert.equal(result.code, 1)
  assert.match(report(result), /## Regressions\n\n- test > a later feature not built yet \(other: not built\)\n/)
  assert.doesNotMatch(report(result), /tests not compared/)
})

it('verify lists an existing test the change edited, without failing on it', () => {
  const { repo, cli, verify } = setup({ extraTests: { 'test/old.test.js': OLD_TEST } })
  toDone(cli, repo)
  writeFile(repo, 'test/old.test.js', OLD_TEST.replace('assert.equal(total([{ price: 2, qty: 1 }]), 2)', 'assert.ok(true)'))
  writeFile(repo, 'src/total.js', FIXED_TOTAL)
  const result = verify()
  assert.equal(result.code, 0)
  assert.match(report(result), /## Existing tests changed\n\n- test\/old\.test\.js changed since spec-gate recorded it; check it was not weakened\n/)
})

it('verify says none when no existing test was edited', () => {
  const { repo, cli, verify } = setup({ extraTests: { 'test/old.test.js': OLD_TEST } })
  toDone(cli, repo)
  writeFile(repo, 'src/total.js', FIXED_TOTAL)
  assert.match(report(verify()), /## Existing tests changed\n\nNone\.\n/)
})

it('verify lists an existing test the writer edited before the tests were guarded', () => {
  const { repo, cli, verify } = setup({ extraTests: { 'test/old.test.js': OLD_TEST } })
  cli('start', '--request', REQUEST)
  cli('submit')
  writeFileSync(cli('next').json.output, stringify(CASES))
  cli('submit')
  cli('submit', '--approve')
  const writer = cli('next').json
  writeFile(repo, 'test/old.test.js', OLD_TEST.replace('assert.equal(total([{ price: 2, qty: 1 }]), 2)', 'assert.ok(true)'))
  writeFile(repo, 'test/total.test.js', C1_TEST)
  writeFileSync(writer.output, stringify({ files: ['test/total.test.js'] }))
  assert.equal(cli('submit').json.step, 'done')
  writeFile(repo, 'src/total.js', FIXED_TOTAL)
  assert.match(report(verify()), /## Existing tests changed\n\n- test\/old\.test\.js changed since spec-gate recorded it/)
})

it('verify lists an existing test the writer rewrote and listed as its own new file', () => {
  const { repo, cli, verify } = setup({ extraTests: { 'test/old.test.js': OLD_TEST } })
  cli('start', '--request', REQUEST)
  cli('submit')
  writeFileSync(cli('next').json.output, stringify(CASES))
  cli('submit')
  cli('submit', '--approve')
  const writer = cli('next').json
  writeFile(repo, 'test/old.test.js', C1_TEST)
  writeFileSync(writer.output, stringify({ files: ['test/old.test.js'] }))
  assert.equal(cli('submit').json.step, 'done')
  writeFile(repo, 'src/total.js', FIXED_TOTAL)
  assert.match(report(verify()), /## Existing tests changed\n\n- test\/old\.test\.js changed since spec-gate recorded it/)
})

import { it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { discoverProfile } from '../cli/lib/profile.js'
import { caseIdsMissing, changedSince, didNotLoad, hashFiles, failureKind, runnerRoot, runSuite, runTestFile, withBail, wrongReasons } from '../cli/lib/run-tests.js'
import { BUGGY_TOTAL, CATCHING_TEST, commitAll, makeFixtureRepo, writeFile } from './helpers.js'

const { repo } = makeFixtureRepo()
writeFile(repo, 'package.json', JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }))
writeFile(repo, 'src/total.js', BUGGY_TOTAL)
commitAll(repo, 'test script, total not yet multiplying by quantity')
const profile = discoverProfile(repo)
writeFile(repo, 'test/c1.test.js', CATCHING_TEST.replace('total multiplies price by quantity', 'C1: total multiplies price by quantity'))

it('runTestFile runs one file through its stack, reads per-test results and cleans up the report', () => {
  const result = runTestFile(profile, repo, 'test/c1.test.js')
  assert.equal(result.status, 'red')
  assert.equal(result.tests.length, 1)
  assert.match(result.tests[0].name, /C1: total multiplies price by quantity/)
  assert.equal(result.tests[0].status, 'fail')
  assert.equal(existsSync(join(repo, '.spec-gate-report.xml')), false)
})

it('a file no stack matches is unrunnable', () => {
  assert.equal(runTestFile(profile, repo, 'README.md').status, 'unrunnable')
})

it('the guard names a test file that was edited or deleted', () => {
  writeFile(repo, 'test/c2.test.js', "// C2\n")
  const hashes = hashFiles(repo, ['test/c1.test.js', 'test/c2.test.js'])
  assert.deepEqual(changedSince(repo, hashes), [])
  writeFile(repo, 'test/c1.test.js', "// edited\n")
  rmSync(join(repo, 'test/c2.test.js'))
  assert.deepEqual(changedSince(repo, hashes), ['test/c1.test.js', 'test/c2.test.js'])
})

it('the guard does not count a CRLF re-checkout as an edit, only a change of content', () => {
  writeFile(repo, 'test/c5.test.js', "// C5\nassert(1)\n")
  const hashes = hashFiles(repo, ['test/c5.test.js'])
  writeFile(repo, 'test/c5.test.js', "// C5\r\nassert(1)\r\n")
  assert.deepEqual(changedSince(repo, hashes), [])
  writeFile(repo, 'test/c5.test.js', "// C5\r\nassert(2)\r\n")
  assert.deepEqual(changedSince(repo, hashes), ['test/c5.test.js'])
})

it('caseIdsMissing names the cases no test file mentions', () => {
  writeFile(repo, 'test/c3.test.js', "test('C3: something', () => {})\n")
  assert.deepEqual(caseIdsMissing(repo, ['test/c3.test.js'], ['C3', 'C4']), ['C4'])
})

it('a test runs from the nearest package or module root that holds its runner', () => {
  writeFile(repo, 'web/package.json', '{}\n')
  writeFile(repo, 'svc/go.mod', 'module example.com/svc\n')
  const js = { name: 'vitest' }
  const go = { name: 'go' }
  assert.equal(runnerRoot(repo, 'web/src/deep/a.test.ts', js), 'web')
  assert.equal(runnerRoot(repo, 'test/c1.test.js', js), '.')
  assert.equal(runnerRoot(repo, 'svc/pkg/x/a_test.go', go), 'svc')
  assert.equal(runnerRoot(repo, 'pkg/a_test.go', go), '.')
  writeFile(repo, 'web/playwright.config.ts', 'export default {}\n')
  assert.equal(runnerRoot(repo, 'web/tests/e2e/a.spec.ts', { name: 'playwright' }), 'web')
})

const emptyJunit = (output) => ({
  stacks: [{ name: 'fake', test_globs: ['**/*.fake'], test_command: `printf '<testsuites tests="0"></testsuites>' > report.xml; echo '${output}'; exit 1`, report: 'junit', report_file: 'report.xml' }],
})

it('a JUnit report without a test case, from a runner that says it found no tests, is no-tests', () => {
  writeFile(repo, 'e2e/b.fake', '')
  assert.equal(runTestFile(emptyJunit('Error: No tests found'), repo, 'e2e/b.fake').status, 'no-tests')
  assert.equal(runTestFile(emptyJunit('No test files found, exiting with code 1'), repo, 'e2e/b.fake').status, 'no-tests')
  assert.equal(existsSync(join(repo, 'report.xml')), false)
})

it('a runner that could not start is red with its cause, not no-tests', () => {
  writeFile(repo, 'e2e/b.fake', '')
  const result = runTestFile(emptyJunit('Error: Process from config.webServer was not able to start. Exit code: 1'), repo, 'e2e/b.fake')
  assert.equal(result.status, 'red')
  assert.deepEqual(wrongReasons(result, ['C1']), ['e2e/b.fake: no test ran (the file did not load: Process from config.webServer was not able to start. Exit code: 1)'])
})

it('a file the runner finds no tests in is no-tests, not red', () => {
  const quiet = {
    stacks: [{ name: 'fake', test_globs: ['**/*.fake'], test_command: "echo 'No tests found, exiting with code 1'; exit 1", report: null, report_file: null }],
  }
  writeFile(repo, 'e2e/a.fake', '')
  const result = runTestFile(quiet, repo, 'e2e/a.fake')
  assert.equal(result.status, 'no-tests')
  assert.deepEqual(result.tests, [])
})

const failure = (message, extra = {}) => ({ type: '', message, body: '', ...extra })
const red = (failures, extra = {}) => ({
  file: 'a.test.js',
  status: 'red',
  timedOut: false,
  tests: Object.keys(failures).map((name) => ({ name, status: 'fail' })),
  failures,
  ...extra,
})

it('wrongReasons accepts a node --test assertion failure whose values mention a timeout', () => {
  const message = "Expected values to be strictly deep-equal:\n+   status: 'pending'\n-   status: 'timeout'"
  assert.deepEqual(wrongReasons(red({ 'C1: x': failure(message, { type: 'testCodeFailure' }) }), ['C1']), [])
})

it('wrongReasons accepts an assertion that only mentions an error code', () => {
  const found = failure("expected 'ECONNREFUSED' to be 'ETIMEDOUT'", { type: 'AssertionError' })
  assert.deepEqual(wrongReasons(red({ 'C1: x': found }), ['C1']), [])
})

it('wrongReasons reads a Playwright failure from its body, not from the location and title', () => {
  const message = 'refund.spec.ts:3:5 C5: shows the timeout notice'
  const asserted = failure(message, { body: 'Error: expect(locator).toBeVisible() failed' })
  assert.deepEqual(wrongReasons(red({ 'C5: shows the timeout notice': asserted }), ['C5']), [])
  const timedOut = failure(message, { body: 'Test timeout of 30000ms exceeded.' })
  const lines = wrongReasons(red({ 'C5: shows the timeout notice': timedOut }), ['C5'])
  assert.equal(lines.length, 1)
  assert.match(lines[0], /\(timeout\)/)
})

it('wrongReasons refuses a syntax error and a network error', () => {
  const syntax = wrongReasons(red({ 'C1: x': failure("SyntaxError: Unexpected token '}'") }), ['C1'])
  assert.equal(syntax.length, 1)
  assert.match(syntax[0], /\(syntax\)/)
  const network = wrongReasons(red({ 'C1: x': failure('connect ECONNREFUSED 127.0.0.1:5432') }), ['C1'])
  assert.equal(network.length, 1)
  assert.match(network[0], /\(network\)/)
})

it('wrongReasons refuses a failure typed as a timeout', () => {
  const lines = wrongReasons(red({ 'C1: x': failure('test did not finish', { type: 'testTimeoutFailure' }) }), ['C1'])
  assert.equal(lines.length, 1)
  assert.match(lines[0], /\(timeout\)/)
})

it('wrongReasons refuses a vitest timeout, but not an assertion that quotes one', () => {
  const vitest = 'Test timed out in 15000ms.\nIf this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".'
  const lines = wrongReasons(red({ 'C1: x': failure(vitest, { type: 'Error' }) }), ['C1'])
  assert.equal(lines.length, 1)
  assert.match(lines[0], /\(timeout\)/)
  assert.equal(failureKind(failure("expected 'Test timed out in 5ms' to be 'done'", { type: 'AssertionError' })), 'assertion')
})

it('wrongReasons accepts a file that did not load on a missing symbol only when the source names a case', () => {
  const unloaded = { file: 'b.test.js', status: 'red', timedOut: false, tests: [{ name: 'b.test.js', status: 'fail' }], failures: { 'b.test.js': failure("Cannot find module '../src/refund.js'") } }
  assert.deepEqual(wrongReasons(unloaded, ['C1', 'C2'], { source: 'it("C1: a") it("C2: b")' }), [])
  assert.deepEqual(wrongReasons(unloaded, ['C1', 'C2'], { source: 'it("C1: a")' }), [])
  assert.deepEqual(wrongReasons(unloaded, ['C1', 'C2'], { source: '' }), [
    "b.test.js: no test ran (the file did not load: Cannot find module '../src/refund.js')",
  ])
})

it('an export that is not there yet is missing code, though node words it as a SyntaxError', () => {
  assert.equal(failureKind(failure("SyntaxError: The requested module '../src/total.js' does not provide an export named 'refund'")), 'missing')
})

const GO_FIXTURES = fileURLToPath(new URL('fixtures/go', import.meta.url))
const goSuite = (suite_command) => ({ root: '.', stack: { name: 'go', report: 'go-json', report_file: null, suite_command } })

it('a Go suite counts a package that does not compile as a failing entry, so its vanished tests are not a silent pass', () => {
  const suite = runSuite(GO_FIXTURES, goSuite('cat build-failed.jsonl'))
  assert.deepEqual(suite.failing, ['example.com/shop/b [package failed]'])
  assert.deepEqual(suite.passing, ['TestParse'])
  assert.deepEqual(suite.reported, ['TestParse', 'example.com/shop/b [package failed]'])
  assert.equal(suite.failures['example.com/shop/b [package failed]'].message, 'b/b_test.go:6:11: not enough arguments in call to Total')
  assert.deepEqual(suite.packages, ['example.com/shop/b [package failed]'])
})

it('only a Go suite is read for package failures', () => {
  const suite = runSuite(GO_FIXTURES, { root: '.', stack: { name: 'node-test', report: 'junit', report_file: null, suite_command: 'cat build-failed.jsonl' } })
  assert.equal(suite.failing, null)
  assert.deepEqual(suite.packages, [])
})

it('a Go suite where no package compiles still has results to record', () => {
  const suite = runSuite(GO_FIXTURES, goSuite('grep -v TestParse build-failed.jsonl'))
  assert.deepEqual(suite.failing, ['example.com/shop/b [package failed]'])
  assert.deepEqual(suite.passing, [])
})

it('wrongReasons refuses a broken install: a missing runner or dependency is setup, not missing code', () => {
  const output = "Error: Cannot find module '/tmp/ws/post/node_modules/vitest/vitest.mjs'\n    at Module._resolveFilename"
  const crashed = { file: 'b.test.js', status: 'red', timedOut: false, tests: [], failures: {}, output }
  assert.deepEqual(wrongReasons(crashed, ['C1'], { source: 'C1' }), [
    "b.test.js: no test ran (the file did not load: Cannot find module '/tmp/ws/post/node_modules/vitest/vitest.mjs')",
  ])
  assert.equal(failureKind(failure("Cannot find package 'react' imported from /repo/src/card.tsx")), 'setup')
  assert.equal(failureKind(failure("Cannot find module '../src/refund.js'")), 'missing')
})

it('wrongReasons refuses a file that did not load for any other reason, and a timeout', () => {
  const unloaded = { file: 'b.test.js', status: 'red', timedOut: false, tests: [], failures: { 'b.test.js': failure("SyntaxError: Unexpected token '}'") } }
  assert.deepEqual(wrongReasons(unloaded, ['C3'], { source: 'C3' }), ["b.test.js: no test ran (the file did not load: SyntaxError: Unexpected token '}')"])
  assert.deepEqual(wrongReasons({ ...unloaded, timedOut: true }, ['C3']), ['b.test.js: no test ran (timed out)'])
})

it('wrongReasons reads a compile error from the output when the runner reports no failures', () => {
  const output = './refund_test.go:12:9: undefined: Refund\nFAIL\texample.com/shop [build failed]'
  const built = { file: 'refund_test.go', status: 'red', timedOut: false, tests: [], failures: {}, output }
  assert.deepEqual(wrongReasons(built, ['C1'], { source: 'func TestRefund(t *testing.T) { t.Run("C1: a", nil) }' }), [])
  const lines = wrongReasons(built, ['C1'], { source: '' })
  assert.equal(lines.length, 1)
  assert.match(lines[0], /no test ran \(the file did not load: .*undefined: Refund\)/)
  const hung = wrongReasons({ ...built, output: 'panic: test timed out after 10m0s' }, ['C1'], { source: 'C1' })
  assert.equal(hung.length, 1)
  assert.match(hung[0], /timed out/)
})

it('a node --test file that cannot load is read as a missing symbol, with the real cause', () => {
  const { repo: fixture } = makeFixtureRepo()
  writeFile(fixture, 'package.json', JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }))
  writeFile(fixture, 'src/total.js', BUGGY_TOTAL)
  commitAll(fixture, 'node test stack')
  writeFile(fixture, 'test/a.test.js', "import { test } from 'node:test'\nimport { x } from '../src/missing.js'\ntest('C1: a', () => {})\n")
  const result = runTestFile(discoverProfile(fixture), fixture, 'test/a.test.js')
  assert.equal(result.status, 'red')
  assert.deepEqual(wrongReasons(result, ['C1'], { source: 'C1' }), [])
  assert.equal(failureKind(Object.values(result.failures)[0]), 'missing')
})

it('headline reads the body when node --test reports only "test failed"', () => {
  const generic = { type: 'testCodeFailure', message: 'test failed', body: "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/x/src/refund.js'" }
  assert.equal(failureKind(generic), 'missing')
})

it('wrongReasons accepts a did-not-load file when its source names some case id', () => {
  const missing = red({ 'test > a.test.js': failure('Cannot find module ../src/refund.js') })
  assert.deepEqual(wrongReasons(missing, ['C1', 'C2'], { source: 'test("C1: x")' }), [])
  assert.equal(wrongReasons(missing, ['C1', 'C2'], { source: '' }).length, 1)
})

const hookFailure = (cause) => failure('failed running beforeEach hook', { type: 'hookFailed', body: `[Error [ERR_TEST_FAILURE]: failed running beforeEach hook] {\n  failureType: 'hookFailed',\n  cause: ${cause}\n      at TestContext.<anonymous> (file:///x/a.test.js:2:26)\n}` })

it('wrongReasons refuses a failed hook unless its cause is a missing symbol', () => {
  const refused = wrongReasons(red({ 'C1: x': hookFailure('Error: DATABASE_URL is not set') }), ['C1'])
  assert.equal(refused.length, 1)
  assert.match(refused[0], /DATABASE_URL is not set \(setup\)/)
  assert.deepEqual(wrongReasons(red({ 'C1: x': hookFailure('ReferenceError: seedRefunds is not defined') }), ['C1']), [])
})

it('failureKind reads a jest suite that failed to run by its cause', () => {
  const suite = (text) => failure('Test suite failed to run', { body: `Test suite failed to run\n\n  ${text}\n\n    at foo (a.js:1:1)` })
  assert.equal(failureKind(suite('Cannot find module ../src/refund from test/a.test.js')), 'missing')
  assert.equal(failureKind(suite('Error: DATABASE_URL is not set')), 'setup')
})

it('a vitest hook that throws is a setup failure, not a red test', () => {
  const hooked = {
    file: 'src/cart.test.ts',
    status: 'red',
    timedOut: false,
    tests: [{ name: 'src/cart.test.ts > C1: works', status: 'skip' }, { name: 'src/cart.test.ts > src/cart.test.ts', status: 'fail' }],
    failures: { 'src/cart.test.ts > src/cart.test.ts': failure('db is down', { type: 'Error', body: 'Error: db is down' }) },
  }
  const lines = wrongReasons(hooked, ['C1'], { source: "it('C1: works')" })
  assert.equal(lines.length, 1)
  assert.match(lines[0], /\(setup\)/)
})

it('a suite run can stop after a number of failures where its runner allows it', () => {
  assert.equal(withBail({ name: 'playwright' }, 'npx playwright test --reporter=junit', 7), 'npx playwright test --reporter=junit --max-failures=7')
  assert.equal(withBail({ name: 'vitest' }, 'npx vitest run --reporter=junit', 7), 'npx vitest run --reporter=junit --bail=7')
  assert.equal(withBail({ name: 'node-test' }, 'node --test', 7), 'node --test')
  assert.equal(withBail({ name: 'vitest' }, 'npx vitest run', null), 'npx vitest run')
})

it('a .NET test runs from the nearest directory holding a csproj', () => {
  writeFile(repo, 'tests/App.Tests/App.Tests.csproj', '<Project />\n')
  const dotnet = { name: 'dotnet' }
  assert.equal(runnerRoot(repo, 'tests/App.Tests/Invoices/InvoiceTests.cs', dotnet), 'tests/App.Tests')
  assert.equal(runnerRoot(repo, 'tests/App.Tests/CalcTests.cs', dotnet), 'tests/App.Tests')
  assert.equal(runnerRoot(repo, 'other/LooseTests.cs', dotnet), '.')
})

it('a TRX report with no result, from a filter that matched nothing, is no-tests', () => {
  const noMatch = {
    stacks: [{ name: 'fake', test_globs: ['**/*.fake'], test_command: "printf '<TestRun><Results /></TestRun>' > r.trx; echo 'No test matches the given testcase filter'; exit 0", report: 'trx', report_file: 'r.trx' }],
  }
  writeFile(repo, 'e2e/c.fake', '')
  const result = runTestFile(noMatch, repo, 'e2e/c.fake')
  assert.equal(result.status, 'no-tests')
  assert.deepEqual(result.tests, [])
})

const DOTNET_BUILD = [
  '  Determining projects to restore...',
  '  Restored /repo/tests/App.Tests/App.Tests.csproj (in 605 ms).',
  "/repo/tests/App.Tests/InvoiceTests.cs(5,51): error CS0246: The type or namespace name 'Invoice' could not be found (are you missing a using directive or an assembly reference?) [/repo/tests/App.Tests/App.Tests.csproj]",
].join('\n')

it('a .NET test file that does not compile on a missing type is the expected red when its source names a case', () => {
  const built = { file: 'tests/App.Tests/InvoiceTests.cs', status: 'red', timedOut: false, tests: [], failures: {}, output: DOTNET_BUILD }
  assert.deepEqual(wrongReasons(built, ['C1'], { source: 'public void C1_total() {}' }), [])
  const lines = wrongReasons(built, ['C1'], { source: '' })
  assert.equal(lines.length, 1)
  assert.match(lines[0], /did not load: .*error CS0246: The type or namespace name 'Invoice' could not be found/)
})

it('C# compiler errors for a missing type, member or name are missing; a parse error is syntax', () => {
  assert.equal(failureKind(failure("Invoice.cs(5,51): error CS0246: The type or namespace name 'Invoice' could not be found (are you missing a using directive or an assembly reference?)")), 'missing')
  assert.equal(failureKind(failure("InvoiceTests.cs(7,64): error CS1061: 'CalcTests' does not contain a definition for 'Missing'")), 'missing')
  assert.equal(failureKind(failure("InvoiceTests.cs(9,46): error CS0103: The name 'Pricing' does not exist in the current context")), 'missing')
  assert.equal(failureKind(failure("InvoiceTests.cs(3,5): error CS0117: 'Invoice' does not contain a definition for 'Empty'")), 'missing')
  assert.equal(failureKind(failure("InvoiceTests.cs(1,7): error CS0234: The type or namespace name 'Billing' does not exist in the namespace 'App'")), 'missing')
  assert.equal(failureKind(failure('InvoiceTests.cs(7,36): error CS1002: ; expected')), 'syntax')
})

it('a NuGet restore error is a broken install, never a red test', () => {
  assert.equal(failureKind(failure('/repo/tests/App.Tests/App.Tests.csproj : error NU1101: Unable to find package xunit.nosuchpkg. No packages exist with this id in source(s): nuget.org')), 'setup')
  assert.equal(failureKind(failure('/repo/App.Tests.csproj : error NU1301: Unable to load the service index for source https://api.nuget.org/v3/index.json.')), 'setup')
})

it('a TRX timeout is refused as a timeout', () => {
  assert.equal(failureKind(failure('Test exceeded execution timeout period.', { type: 'timeout' })), 'timeout')
})

it('a .NET restore or build error outside the known patterns is still the reason a file did not load', () => {
  const restore = "  Determining projects to restore...\n/repo/tests/App.Tests/App.Tests.csproj : error NU1301: Unable to load the service index for source https://api.nuget.org/v3/index.json. [/repo/App.sln]"
  const unrestored = { file: 'tests/App.Tests/InvoiceTests.cs', status: 'red', timedOut: false, tests: [], failures: {}, output: restore }
  const [reason] = wrongReasons(unrestored, ['C1'], { source: 'C1' })
  assert.match(reason, /did not load: .*error NU1301: Unable to load the service index/)
  const build = "  Determining projects to restore...\n/repo/tests/App.Tests/InvoiceTests.cs(5,51): error CS0029: Cannot implicitly convert type 'string' to 'int' [/repo/tests/App.Tests/App.Tests.csproj]"
  const [built] = wrongReasons({ ...unrestored, output: build }, ['C1'], { source: 'C1' })
  assert.match(built, /did not load: .*error CS0029/)
})

it('C# errors for a constructor, parameter or overload the fix adds are missing, not syntax or other', () => {
  assert.equal(failureKind(failure("InvoiceTests.cs(5,20): error CS1729: 'Invoice' does not contain a constructor that takes 1 arguments")), 'missing')
  assert.equal(failureKind(failure("InvoiceTests.cs(5,20): error CS7036: There is no argument given that corresponds to the required parameter 'lines' of 'Invoice.Invoice(int[])'")), 'missing')
  assert.equal(failureKind(failure("InvoiceTests.cs(5,20): error CS1501: No overload for method 'Total' takes 2 arguments")), 'missing')
  assert.equal(failureKind(failure("InvoiceTests.cs(5,20): error CS1503: Argument 1: cannot convert from 'string' to 'int'")), 'other')
  for (const code of ['CS1513: } expected', 'CS1514: { expected', 'CS1519: Invalid token', 'CS1525: Invalid expression term', 'CS1026: ) expected']) {
    assert.equal(failureKind(failure(`InvoiceTests.cs(5,20): error ${code}`)), 'syntax', code)
  }
})

const TRX_TWO_CLASSES = `<TestRun><Results>
<UnitTestResult testId="a" testName="Calc.Tests.CalcTests.Adds" outcome="Passed" />
<UnitTestResult testId="b" testName="Calc.Tests.MoreCalcTests.Extra" outcome="Failed"><Output><ErrorInfo><Message>boom</Message><StackTrace> in /repo/MoreCalcTests.cs:line 3</StackTrace></ErrorInfo></Output></UnitTestResult>
</Results><TestDefinitions>
<UnitTest name="Adds" id="a"><TestMethod className="Calc.Tests.CalcTests" name="Adds" /></UnitTest>
<UnitTest name="Extra" id="b"><TestMethod className="Calc.Tests.MoreCalcTests" name="Extra" /></UnitTest>
</TestDefinitions></TestRun>`

it('a .NET file keeps only the results of the class named like it, though the filter also matches longer names', () => {
  writeFile(repo, 'dn/two.trx', TRX_TWO_CLASSES)
  writeFile(repo, 'dn/CalcTests.cs', '')
  const substring = {
    stacks: [{ name: 'fake-dotnet', test_globs: ['dn/*Tests.cs'], test_command: 'cp dn/two.trx r.trx; echo {stem}; exit 1', report: 'trx', report_file: 'r.trx' }],
  }
  const result = runTestFile(substring, repo, 'dn/CalcTests.cs')
  assert.deepEqual(result.tests, [{ name: 'CalcTests > Adds', status: 'pass' }])
  assert.deepEqual(result.failures, {})
})

it('a failure in CRLF output reads the same as in LF output', () => {
  const outputs = [
    './refund_test.go:12:9: undefined: Refund\nFAIL\texample.com/shop [build failed]',
    "  Determining projects to restore...\n/repo/Shop.Tests.csproj : error NU1301: Unable to load the service index for source https://api.nuget.org/v3/index.json.\n",
    "/repo/CalcTests.cs(12,9): error CS0103: The name 'Refund' does not exist in the current context\n",
  ]
  for (const output of outputs) {
    const built = { file: 'x', status: 'red', timedOut: false, tests: [], failures: {}, output }
    assert.deepEqual(wrongReasons({ ...built, output: output.replaceAll('\n', '\r\n') }, ['C1'], { source: '' }), wrongReasons(built, ['C1'], { source: '' }))
  }
})

it('a file that did not load is recognised when the runner names it with backslashes', () => {
  const failure = { type: '', message: 'test failed', body: "Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'D:\\repo\\src\\refund.js'" }
  const result = { file: 'test/refund.test.js', status: 'red', timedOut: false, tests: [{ name: 'test\\refund.test.js', status: 'fail' }], failures: { 'test\\refund.test.js': failure } }
  assert.equal(didNotLoad(result), true)
  assert.deepEqual(wrongReasons(result, ['C1'], { source: 'C1' }), [])
})

it('runTestFile says whether its stack reports each test', () => {
  assert.equal(runTestFile(profile, repo, 'test/c1.test.js').perTest, true)
})

it('a jest run with no per-test report is judged from its output, not as a file that did not load', () => {
  const jest = (output) => ({ file: 'test/refund.test.js', status: 'red', timedOut: false, tests: [], failures: {}, output, perTest: false })
  const assertion = 'FAIL test/refund.test.js\n  ● refund › refuses 0\n\n    expect(received).toBe(expected)\n\n    Expected: 0\n    Received: 5'
  assert.deepEqual(wrongReasons(jest(assertion), []), [])
  assert.deepEqual(wrongReasons(jest(assertion), ['C1'], { source: 'C1' }), [])

  const missing = "FAIL test/refund.test.js\n  ● Test suite failed to run\n\n    Cannot find module '../src/refund' from 'test/refund.test.js'"
  assert.deepEqual(wrongReasons(jest(missing), ['C1'], { source: 'C1' }), [])
  assert.match(wrongReasons(jest(missing), ['C1'], { source: '' })[0], /did not load: Cannot find module/)

  const setup = 'FAIL test/refund.test.js\n  ● Test suite failed to run\n\n    Error: DATABASE_URL is not set'
  assert.match(wrongReasons(jest(setup), ['C1'], { source: 'C1' })[0], /DATABASE_URL is not set \(setup\)/)
  assert.match(wrongReasons(jest("FAIL a\n    SyntaxError: Unexpected token '}'"), [])[0], /\(syntax\)/)
  assert.match(wrongReasons(jest('FAIL a\n  ● refund › waits\n\n    thrown: "Exceeded timeout of 5000 ms for a test."'), [])[0], /\(timeout\)/)
})

it('a jest run is judged only by its failures: a green run, and passing test titles, never refuse it', () => {
  const jest = (output, status = 'red') => ({ file: 'test/refund.test.js', status, timedOut: false, tests: [], failures: {}, output, perTest: false })
  assert.deepEqual(wrongReasons(jest('PASS test/refund.test.js\n  ✓ C1: rejects a SyntaxError payload', 'green'), ['C1'], { source: 'C1' }), [])
  const titled = 'FAIL test/refund.test.js\n  ✓ C2: survives ECONNREFUSED\n  ✕ C1: refuses 0\n\n  ● refund › C1: refuses 0 with a SyntaxError message\n\n    expect(received).toBe(expected)\n\n    Expected: 0\n    Received: 5'
  assert.deepEqual(wrongReasons(jest(titled), ['C1'], { source: 'C1' }), [])
})

it('a ts-jest missing export or name is missing code, not setup', () => {
  const jest = (output) => ({ file: 'test/refund.test.ts', status: 'red', timedOut: false, tests: [], failures: {}, output, perTest: false })
  const missingExport = 'FAIL test/refund.test.ts\n  ● Test suite failed to run\n\n    test/refund.test.ts:1:10 - error TS2305: Module \'"../src/refund"\' has no exported member \'refund\'.'
  assert.deepEqual(wrongReasons(jest(missingExport), ['C1'], { source: 'C1' }), [])
  const missingName = "FAIL test/refund.test.ts\n  ● Test suite failed to run\n\n    test/refund.test.ts:3:5 - error TS2304: Cannot find name 'refund'."
  assert.deepEqual(wrongReasons(jest(missingName), ['C1'], { source: 'C1' }), [])
})

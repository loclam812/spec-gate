import { it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { goPackageFailures, hasCases, junitFailures, parseReport, reportFailures, reportFiles, trxFailures, trxFiles } from '../cli/lib/reports.js'

it('go-json keeps the final action of each test and subtest', () => {
  const output = [
    '{"Action":"run","Test":"TestA"}',
    '{"Action":"fail","Test":"TestA/sub"}',
    '{"Action":"fail","Test":"TestA"}',
    '{"Action":"pass","Test":"TestB"}',
    '{"Action":"skip","Test":"TestC"}',
    'not json',
    '{"Action":"fail","Package":"example.com/x"}',
  ].join('\n')
  assert.deepEqual([...parseReport('go-json', { output, xml: '' })], [
    ['TestA/sub', 'fail'],
    ['TestA', 'fail'],
    ['TestB', 'pass'],
    ['TestC', 'skip'],
  ])
})

it('junit reads passes, failures, errors, skips and escaped names', () => {
  const xml = [
    '<testsuites><testsuite name="s">',
    '<testcase name="adds &amp; totals" classname="suite"/>',
    '<testcase name="b" classname="suite"><failure message="x"/></testcase>',
    '<testcase name="c"><error/></testcase>',
    '<testcase name="d"><skipped/></testcase>',
    '</testsuite></testsuites>',
  ].join('')
  assert.deepEqual([...parseReport('junit', { output: '', xml })], [
    ['suite > adds & totals', 'pass'],
    ['suite > b', 'fail'],
    ['c', 'fail'],
    ['d', 'skip'],
  ])
})

it('junitFailures keeps the type, message and body of each failed or errored test', () => {
  const xml = [
    '<testsuites><testsuite name="s">',
    '<testcase name="C1: refuses" classname="refund"><failure type="AssertionError" message="expected 0 to be 1"/></testcase>',
    '<testcase name="C2: loads" classname="refund"><error message="Cannot find module &apos;./missing&apos;"/></testcase>',
    '<testcase name="C3: passes" classname="refund"/>',
    '<testcase name="C4: wraps" classname="refund"><failure type="testCodeFailure" message="Expected values:&#10;+ 1&#x0A;- 2">  Error: a &lt;b&gt;&#10;stack  </failure></testcase>',
    '</testsuite></testsuites>',
  ].join('')
  assert.deepEqual([...junitFailures(xml)], [
    ['refund > C1: refuses', { type: 'AssertionError', message: 'expected 0 to be 1', body: '' }],
    ['refund > C2: loads', { type: '', message: "Cannot find module './missing'", body: '' }],
    ['refund > C4: wraps', { type: 'testCodeFailure', message: 'Expected values:\n+ 1\n- 2', body: 'Error: a <b>\nstack' }],
  ])
})

it('junitFailures reads a failure body wrapped in CDATA as plain text', () => {
  const xml = '<testsuite><testcase classname="a.spec.ts" name="C1: x"><failure message="a.spec.ts:3:5 C1: x"><![CDATA[Error: expect(locator).toHaveText("<b> & c") failed]]></failure></testcase></testsuite>'
  assert.equal(junitFailures(xml).get('a.spec.ts > C1: x').body, 'Error: expect(locator).toHaveText("<b> & c") failed')
})

it('junit reads a raw greater-than sign inside a quoted attribute, as node --test writes it', () => {
  const xml = [
    '<testsuites>',
    '<testcase name="plain one" classname="test" file="/r/t.test.js"/>',
    '<testcase name="maps a -> b" classname="test" file="/r/t.test.js"/>',
    '<testcase name="total >= limit" classname="test" file="/r/t.test.js" failure="want total > limit">',
    '<failure type="testCodeFailure" message="want total > limit">stack</failure>',
    '</testcase>',
    '</testsuites>',
  ].join('\n')
  assert.deepEqual([...parseReport('junit', { output: '', xml })], [
    ['test > plain one', 'pass'],
    ['test > maps a -> b', 'pass'],
    ['test > total >= limit', 'fail'],
  ])
  assert.deepEqual(reportFailures('junit', xml), { 'test > total >= limit': { type: 'testCodeFailure', message: 'want total > limit', body: 'stack' } })
})

it('a name reported twice keeps its worst status, a failure over a pass and a pass over a skip, in first-seen order', () => {
  const junit = [
    '<testcase name="parses" classname="test"><failure message="x"/></testcase>',
    '<testcase name="parses" classname="test"/>',
    '<testcase name="loads" classname="test"/>',
    '<testcase name="loads" classname="test"><skipped/></testcase>',
  ].join('')
  assert.deepEqual([...parseReport('junit', { output: '', xml: junit })], [
    ['test > parses', 'fail'],
    ['test > loads', 'pass'],
  ])
  const goJson = ['{"Action":"fail","Test":"TestParse","Package":"x/a"}', '{"Action":"pass","Test":"TestParse","Package":"x/b"}'].join('\n')
  assert.deepEqual([...parseReport('go-json', { output: goJson, xml: '' })], [['TestParse', 'fail']])
  const trxRows = [
    '<TestRun><Results>',
    '<UnitTestResult testId="1" testName="Row" outcome="Failed"/>',
    '<UnitTestResult testId="1" testName="Row" outcome="Passed"/>',
    '</Results><TestDefinitions><UnitTest id="1"><TestMethod className="N.DataTests" name="Row"/></UnitTest></TestDefinitions></TestRun>',
  ].join('')
  assert.deepEqual([...parseReport('trx', { xml: trxRows })], [['DataTests > Row', 'fail']])
})

it('the file of a junit name reported twice is the one where it failed', () => {
  const xml = [
    '<testcase name="parses" classname="test" file="/r/a.test.js"><failure message="x"/></testcase>',
    '<testcase name="parses" classname="test" file="/r/b.test.js"/>',
  ].join('')
  assert.equal(reportFiles('junit', xml).get('test > parses'), '/r/a.test.js')
})

const goOutput = (name) => readFileSync(new URL(`fixtures/go/${name}.jsonl`, import.meta.url), 'utf8')
const GO_BUILD_FAILED = goOutput('build-failed')

it('a Go package that does not compile is one failure named after the package, with the compiler output', () => {
  assert.deepEqual(goPackageFailures(GO_BUILD_FAILED), {
    'example.com/shop/b [package failed]': {
      type: '',
      message: 'b/b_test.go:6:11: not enough arguments in call to Total',
      body: 'b/b_test.go:6:11: not enough arguments in call to Total\n\thave (number)\n\twant (int, int)',
    },
  })
  assert.deepEqual([...parseReport('go-json', { output: GO_BUILD_FAILED, xml: '' })], [['TestParse', 'pass']])
})

it('the compiler output of a Go build failure is that of the build Go names: its own, or that of a package it imports', () => {
  const failures = goPackageFailures(goOutput('source-build-failed'))
  assert.deepEqual(Object.keys(failures), ['example.com/shop/b [package failed]', 'example.com/shop/c [package failed]', 'example.com/shop/d [package failed]'])
  assert.equal(failures['example.com/shop/b [package failed]'].body, 'b/b.go:3:43: undefined: missing')
  assert.equal(failures['example.com/shop/c [package failed]'].body, 'b/b.go:3:43: undefined: missing')
  assert.equal(failures['example.com/shop/d [package failed]'].message, 'd/d_test.go:6:13: too many arguments in call to Half')
})

it('a Go build or setup failure printed as plain text is read too, without its compiler output', () => {
  const plain = ['# example.com/shop/b [example.com/shop/b.test]', 'b/b_test.go:6:11: undefined: Total', '{"Action":"pass","Package":"example.com/shop/a","Test":"TestParse"}', 'FAIL\texample.com/shop/b [build failed]', 'FAIL\texample.com/shop/c [setup failed]'].join('\n')
  assert.deepEqual(goPackageFailures(plain), {
    'example.com/shop/b [package failed]': { type: '', message: 'build failed', body: '' },
    'example.com/shop/c [package failed]': { type: '', message: 'setup failed', body: '' },
  })
})

it('a Go package whose test binary dies before any test is a failure, named by its panic', () => {
  const error = { type: '', message: 'panic: bad config', body: 'panic: bad config\nexample.com/shop/b.init.0()' }
  assert.deepEqual(goPackageFailures(goOutput('init-panic')), { 'example.com/shop/b [package failed]': error, 'example.com/shop/c [package failed]': error })
})

it('a Go package that fails while no test of it reports a failure is a failure: an exit inside a test, or after the tests', () => {
  const died = { type: '', message: 'unsupported quantity', body: 'unsupported quantity' }
  assert.deepEqual(goPackageFailures(goOutput('fatal-in-test')), { 'example.com/shop/b [package failed]': died, 'example.com/shop/c [package failed]': died })
  assert.deepEqual(goPackageFailures(goOutput('exit-after-tests')), {
    'example.com/shop/b [package failed]': { type: '', message: 'found 1 leaked connection', body: 'found 1 leaked connection' },
  })
})

it('a Go package whose test binary exits is one failure whatever its tests did, named by the last line it printed', () => {
  const failures = goPackageFailures(goOutput('exits'))
  assert.deepEqual(
    Object.entries(failures).map(([name, { message, body }]) => [name, message, body]),
    [
      ['example.com/shop/early [package failed]', 'exit status 3', 'exit status 3'],
      ['example.com/shop/noisy [package failed]', 'FAIL: could not reach the price service', 'starting the price service\nFAIL: could not reach the price service'],
      ['example.com/shop/quiet [package failed]', 'test binary exited while TestExit was running', ''],
      ['example.com/shop/report [package failed]', 'REPORT_DB is not set', 'REPORT_DB is not set'],
      ['example.com/shop/warm [package failed]', 'test binary failed', ''],
    ],
  )
})

it('a Go import cycle is named by the line that says so', () => {
  const failures = goPackageFailures(goOutput('import-cycle'))
  assert.deepEqual(Object.keys(failures), ['example.com/shop/b [package failed]', 'example.com/shop/c [package failed]'])
  assert.equal(failures['example.com/shop/c [package failed]'].message, 'imports example.com/shop/b from c.go: import cycle not allowed')
})

it('a Go package with a failing test, a passing run, a failure line a test binary printed, and a line Go did not write make no package failure', () => {
  assert.deepEqual(goPackageFailures(goOutput('test-failed')), {})
  assert.deepEqual(goPackageFailures('{"Action":"pass","Package":"example.com/shop/a","Test":"TestParse"}\n{"Action":"pass","Package":"example.com/shop/a"}'), {})
  assert.deepEqual(goPackageFailures('{"Action":"output","Package":"example.com/shop/a","Test":"TestParse","Output":"FAIL\\tnot/a/package [build failed]\\n"}'), {})
  assert.deepEqual(goPackageFailures('{"Action":"output","Package":"example.com/shop/a","Output":"FAIL\\tsome/pkg [build failed]\\n"}\n{"Action":"pass","Package":"example.com/shop/a"}'), {})
  assert.deepEqual(goPackageFailures('{"Action":"output","Output":5}\n7\nnull\n[1]'), {})
})

const trx = (framework) => readFileSync(new URL(`fixtures/trx/${framework}.trx`, import.meta.url), 'utf8')
const FRAMEWORKS = ['xunit', 'nunit', 'mstest']

for (const framework of FRAMEWORKS) {
  it(`trx from ${framework} reads every result under its class, one name per data row`, () => {
    const results = parseReport('trx', { xml: trx(framework) })
    assert.equal(results.size, 5)
    assert.deepEqual([...results.values()].sort(), ['fail', 'fail', 'pass', 'pass', 'skip'])
    assert.equal(results.get('CalcTests > Adds'), 'pass')
    assert.equal(results.get('CalcTests > Subtracts'), 'fail')
    assert.equal(results.get('CalcTests > Divides'), 'skip')
    const rows = [...results.keys()].filter((name) => name.startsWith('CalcTests > Doubles'))
    assert.equal(rows.length, 2)
    assert.deepEqual(rows.map((name) => results.get(name)).sort(), ['fail', 'pass'])
  })

  it(`trxFailures from ${framework} keeps the message and stack trace of each failed test`, () => {
    const failures = trxFailures(trx(framework))
    assert.equal(failures.size, 2)
    const subtracts = failures.get('CalcTests > Subtracts')
    assert.ok(subtracts.message.length > 0)
    assert.match(subtracts.body, /CalcTests\.cs/)
    assert.deepEqual(reportFailures('trx', trx(framework))['CalcTests > Subtracts'], subtracts)
  })

  it(`trxFiles from ${framework} maps each failed test to its source file from the stack trace`, () => {
    const files = trxFiles(trx(framework))
    assert.equal(files.size, 2)
    for (const file of files.values()) assert.equal(file, `/repo/test/fixtures/dotnet/${framework}/CalcTests.cs`)
    assert.deepEqual(reportFiles('trx', trx(framework)), files)
  })
}

it('a TRX outcome of Timeout is a failure typed as a timeout', () => {
  const xml = trx('xunit').replace(/(testName="Calc\.Tests\.CalcTests\.Subtracts"[^>]*?)outcome="Failed"/, '$1outcome="Timeout"')
  assert.equal(parseReport('trx', { xml }).get('CalcTests > Subtracts'), 'fail')
  assert.equal(trxFailures(xml).get('CalcTests > Subtracts').type, 'timeout')
})

it('hasCases tells a report with results from an empty one, per format', () => {
  assert.equal(hasCases('trx', '<TestRun/>'), false)
  assert.equal(hasCases('trx', trx('nunit')), true)
  assert.equal(hasCases('junit', '<testsuites/>'), false)
  assert.equal(hasCases('junit', '<testcase name="a"/>'), true)
  assert.deepEqual(reportFailures('go-json', ''), {})
  assert.equal(reportFiles('go-json', '').size, 0)
})

it('a CRLF report parses the same as LF', () => {
  const crlf = (text) => text.replaceAll('\n', '\r\n')
  const junit = '<testsuites>\n<testsuite name="s">\n<testcase name="b" classname="suite">\n<failure message="x" type="AssertionError">expected 1\nto be 2</failure>\n</testcase>\n</testsuite>\n</testsuites>\n'
  assert.deepEqual([...parseReport('junit', { output: '', xml: crlf(junit) })], [...parseReport('junit', { output: '', xml: junit })])
  assert.deepEqual(reportFailures('junit', crlf(junit)), reportFailures('junit', junit))
  for (const framework of ['xunit', 'nunit', 'mstest']) {
    const xml = trx(framework).replaceAll('\r\n', '\n')
    assert.deepEqual([...parseReport('trx', { xml: crlf(xml) })], [...parseReport('trx', { xml })])
    assert.deepEqual(reportFailures('trx', crlf(xml)), reportFailures('trx', xml))
    assert.deepEqual(reportFiles('trx', crlf(xml)), reportFiles('trx', xml))
  }
  const goJson = '{"Action":"pass","Test":"TestA"}\n{"Action":"fail","Test":"TestB"}\n'
  assert.deepEqual([...parseReport('go-json', { output: crlf(goJson), xml: '' })], [...parseReport('go-json', { output: goJson, xml: '' })])
})

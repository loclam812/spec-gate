export const REPORT_FORMATS = ['go-json', 'junit', 'trx']

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

// CDATA text is literal; everything outside it is entity-encoded.
const decode = (text) =>
  text
    .split(/(<!\[CDATA\[[\s\S]*?\]\]>)/)
    .map((part) => (part.startsWith('<![CDATA[') ? part.slice(9, -3) : decodeEntities(part)))
    .join('')

const decodeEntities = (text) =>
  text
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&(amp|lt|gt|quot|apos);/g, (_, name) => ENTITIES[name])

function attribute(attrs, name) {
  const match = attrs.match(new RegExp(`\\b${name}="([^"]*)"`))
  return match ? decode(match[1]) : null
}

// A quoted attribute value may hold a raw `>`: node --test does not escape it.
const ATTRS = String.raw`((?:"[^"]*"|[^>"])*?)`
const TESTCASE = new RegExp(String.raw`<testcase\b${ATTRS}(?:\/>|>([\s\S]*?)<\/testcase>)`, 'g')
const FAILURE = new RegExp(String.raw`<(failure|error)\b${ATTRS}(?:\/>|>([\s\S]*?)<\/\1>)`)

function junitCases(xml) {
  return [...xml.matchAll(TESTCASE)].map(([, attrs, body = '']) => {
    const name = attribute(attrs, 'name')
    const classname = attribute(attrs, 'classname')
    const status = /<(failure|error)\b/.test(body) ? 'fail' : /<skipped\b/.test(body) ? 'skip' : 'pass'
    return { name: classname ? `${classname} > ${name}` : name, body, status, file: attribute(attrs, 'file') ?? classname }
  })
}

// node --test names a case's file in its own attribute; vitest's classname is the file.
// A name reported from two files maps to the one where it failed, which is the one to rerun alone.
export function junitFiles(xml) {
  const cases = junitCases(xml)
  return new Map([...cases, ...cases.filter(({ status }) => status === 'fail')].map(({ name, file }) => [name, file]))
}

export function junitFailures(xml) {
  return new Map(
    junitCases(xml).flatMap(({ name, body }) => {
      const failed = body.match(FAILURE)
      if (!failed) return []
      const [, , attrs, text = ''] = failed
      return [[name, { type: attribute(attrs, 'type') ?? '', message: attribute(attrs, 'message') ?? '', body: decode(text).trim() }]]
    }),
  )
}

const RANK = { skip: 0, pass: 1, fail: 2 }

// Reporters name a test without its file, package or data row, so one name can come back twice.
// A failure must not hide behind a passing namesake; a pass beats a skip so the name stays in the
// suite baseline, where a later failure of it counts.
function worstByName(pairs) {
  const worst = new Map()
  for (const [name, status] of pairs) if (!worst.has(name) || RANK[status] > RANK[worst.get(name)]) worst.set(name, status)
  return worst
}

function parseGoJson(output) {
  const events = output.split('\n').flatMap((line) => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })
  const finals = events.filter(
    (event) => typeof event.Test === 'string' && ['pass', 'fail', 'skip'].includes(event.Action),
  )
  return worstByName(finals.map((event) => [event.Test, event.Action]))
}

const GO_NOT_BUILT = /^FAIL\t(\S+) \[(build|setup) failed\]/
const GO_RUNNER_LINE = /^(=== |--- |PASS$|FAIL(\t|$)|ok  \t|coverage: )/

// A Go package can fail in a way its tests do not report: it does not compile, its setup fails,
// or its test binary exits (a panic at init, log.Fatal inside a test, TestMain after the tests
// passed). Its tests then vanish or pass, so the package stands as one failure. Go before 1.24
// prints a build failure as plain text, whose compiler output is not read.
export function goPackageFailures(output) {
  const lines = output.split('\n').map((line) => {
    try {
      return JSON.parse(line)
    } catch {
      return line
    }
  })
  const events = lines.filter((line) => line && typeof line === 'object' && !Array.isArray(line))
  const ofTest = (event) => typeof event.Test === 'string'
  const text = (event) => String(event.Output ?? '').trimEnd()
  const key = (event) => `${event.Package} ${event.Test}`
  const tests = events.filter(ofTest)
  const withTests = new Set(tests.map((event) => event.Package))
  const withFailedTest = new Set(tests.filter((event) => event.Action === 'fail').map((event) => event.Package))
  const finished = new Set(tests.filter((event) => ['pass', 'fail', 'skip'].includes(event.Action)).map(key))
  const unfinished = new Map(tests.filter((event) => !finished.has(key(event))).map((event) => [event.Package, event.Test]))
  const failed = new Set(events.filter((event) => event.Action === 'fail' && !ofTest(event) && typeof event.Package === 'string').map((event) => event.Package))
  const notBuilt = new Map(
    lines.flatMap((line) => {
      const printed = typeof line === 'string' ? line : line?.Action === 'output' ? text(line) : ''
      const [, pkg, kind] = printed.match(GO_NOT_BUILT) ?? []
      // A test binary can print such a line itself; Go's own is about a package that failed and ran no test.
      return pkg && (typeof line === 'string' || (failed.has(pkg) && !withTests.has(pkg))) ? [[pkg, `${kind} failed`]] : []
    }),
  )
  // A failing test fails its package too. One that started and never finished means the binary
  // exited, which is told apart so that the package is listed the same before and after a change.
  const exited = [...failed].filter((pkg) => !notBuilt.has(pkg) && (!withFailedTest.has(pkg) || unfinished.has(pkg)))
  // The build that failed can be another package's: one that this package imports.
  const failedBuild = new Map(events.filter((event) => event.Action === 'fail' && typeof event.FailedBuild === 'string').map((event) => [event.Package, event.FailedBuild]))
  const compiler = (pkg) => events.filter((event) => event.Action === 'build-output' && failedBuild.has(pkg) && event.ImportPath === failedBuild.get(pkg)).map(text).filter((line) => line && !line.startsWith('#'))
  const printed = (pkg) => events.filter((event) => event.Action === 'output' && event.Package === pkg && !finished.has(key(event))).map(text).filter((line) => line && !GO_RUNNER_LINE.test(line))
  const failure = (pkg, error, message) => [`${pkg} [package failed]`, { type: '', message: message.trim(), body: error.join('\n') }]
  return Object.fromEntries([
    ...[...notBuilt].map(([pkg, kind]) => {
      const error = compiler(pkg)
      // An import cycle starts with the package it was found in; the line with a colon says what is wrong.
      return failure(pkg, error, error.find((line) => line.includes(': ')) ?? kind)
    }),
    ...exited.map((pkg) => {
      const error = printed(pkg)
      const silent = unfinished.has(pkg) ? `test binary exited while ${unfinished.get(pkg)} was running` : 'test binary failed'
      return failure(pkg, error, error.find((line) => line.startsWith('panic:')) ?? error.at(-1) ?? silent)
    }),
  ])
}

const TRX_STATUS = { Passed: 'pass', Failed: 'fail', Error: 'fail', Timeout: 'fail', Aborted: 'fail' }

// xUnit names a result by its full method name, NUnit and MSTest by the method alone; the class
// comes from the test definition, so every framework reads as `<class> > <test>`.
function trxResults(xml) {
  const classes = new Map(
    [...xml.matchAll(/<UnitTest\b([^>]*)>[\s\S]*?<TestMethod\b([^>]*?)\/?>/g)].map(([, attrs, method]) => [attribute(attrs, 'id'), attribute(method, 'className') ?? '']),
  )
  return [...xml.matchAll(/<UnitTestResult\b([^>]*?)(?:\/>|>([\s\S]*?)<\/UnitTestResult>)/g)].map(([, attrs, body = '']) => {
    const className = classes.get(attribute(attrs, 'testId')) ?? ''
    const testName = attribute(attrs, 'testName') ?? ''
    const test = testName.startsWith(`${className}.`) ? testName.slice(className.length + 1) : testName
    const outcome = attribute(attrs, 'outcome') ?? ''
    return { name: `${className.split('.').pop()} > ${test}`, status: TRX_STATUS[outcome] ?? 'skip', outcome, body }
  })
}

const element = (body, tag) => decode(body.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1] ?? '').trim()

export function trxFailures(xml) {
  return new Map(
    trxResults(xml)
      .filter(({ status }) => status === 'fail')
      .map(({ name, outcome, body }) => [name, { type: outcome === 'Timeout' ? 'timeout' : '', message: element(body, 'Message'), body: element(body, 'StackTrace') }]),
  )
}

// A TRX names no source file; the stack trace does. Frames under /_/ are a package's own source
// (deterministic build paths: MSTest's asserts come first), so the first other frame is the test's.
export function trxFiles(xml) {
  return new Map(
    [...trxFailures(xml)].flatMap(([name, { body }]) => {
      const file = [...body.matchAll(/ in (.+?):line \d+/g)].map((match) => match[1]).find((path) => !path.startsWith('/_/'))
      return file ? [[name, file]] : []
    }),
  )
}

// A Windows runner writes CRLF; failure bodies are shown to the user and matched line by line.
export function reportFailures(format, xml) {
  const lf = xml.replaceAll('\r\n', '\n')
  if (format === 'junit') return Object.fromEntries(junitFailures(lf))
  if (format === 'trx') return Object.fromEntries(trxFailures(lf))
  return {}
}

export function reportFiles(format, xml) {
  if (format === 'junit') return junitFiles(xml)
  if (format === 'trx') return trxFiles(xml)
  return new Map()
}

export function hasCases(format, xml) {
  if (format === 'junit') return /<testcase\b/.test(xml)
  if (format === 'trx') return /<UnitTestResult\b/.test(xml)
  return false
}

// Go subtests are read like junit leaves: a case id often names a t.Run, and a table test whose
// parent fails on both trees can still hold the subtest that catches the bug.
export function parseReport(format, { output, xml }) {
  if (format === 'go-json') return parseGoJson(output)
  if (format === 'junit') return worstByName(junitCases(xml).map(({ name, status }) => [name, status]))
  if (format === 'trx') return worstByName(trxResults(xml).map(({ name, status }) => [name, status]))
  throw new Error(`unknown report format "${format}"`)
}

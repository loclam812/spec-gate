import { it } from 'node:test'
import assert from 'node:assert/strict'
import { discoverProfile, screenNames, stackFor } from '../cli/lib/profile.js'
import { commitAll, makeFixtureRepo, writeFile } from './helpers.js'

function fullStackRepo() {
  const { repo } = makeFixtureRepo()
  writeFile(repo, 'go.mod', 'module example.com/shop\n\ngo 1.27\n')
  writeFile(repo, 'web/package.json', JSON.stringify({ devDependencies: { vitest: '4.1.0', '@playwright/test': '1.50.0' } }))
  writeFile(repo, 'pnpm-lock.yaml', 'lockfileVersion: 9\n')
  writeFile(repo, '.claude/skills/write-tests/SKILL.md', '---\nname: write-tests\n---\n')
  writeFile(repo, '.claude/skills/code-review/SKILL.md', '---\nname: code-review\n---\n')
  writeFile(repo, '.claude/skills/fix-bug/SKILL.md', '---\nname: fix-bug\n---\n')
  commitAll(repo, 'stack files')
  return repo
}

it('discovers stacks, setup, UI layer and skills from a repository', () => {
  const profile = discoverProfile(fullStackRepo())
  assert.deepEqual(profile.stacks.map((stack) => stack.name), ['go', 'vitest'])
  assert.equal(profile.setup, 'pnpm install --frozen-lockfile --prefer-offline')
  assert.equal(profile.ui_layer, 'playwright')
  assert.deepEqual(profile.skills, {
    test_writing: ['write-tests'],
    review: ['code-review'],
    bug_fix: ['fix-bug'],
  })
})

it('stackFor picks the stack whose globs match the test file', () => {
  const profile = discoverProfile(fullStackRepo())
  assert.equal(stackFor(profile, 'web/src/refund.test.tsx').name, 'vitest')
  assert.equal(stackFor(profile, 'pkg/refund/refund_test.go').name, 'go')
  assert.equal(stackFor(profile, 'README.md'), null)
})

it('a package whose test script runs node --test gets the node-test stack', () => {
  const { repo } = makeFixtureRepo()
  writeFile(repo, 'package.json', JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }))
  commitAll(repo, 'test script')
  const profile = discoverProfile(repo)
  assert.deepEqual(profile.stacks.map((stack) => stack.name), ['node-test'])
  assert.equal(stackFor(profile, 'test/refund.test.js').report, 'junit')
})

it('a committed node_modules package does not add its own test runner as a stack', () => {
  const { repo } = makeFixtureRepo()
  writeFile(repo, '.gitignore', '')
  writeFile(repo, 'package.json', JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }))
  writeFile(repo, 'node_modules/yaml/package.json', JSON.stringify({ devDependencies: { jest: '30.0.0' } }))
  commitAll(repo, 'vendored dependency')
  assert.deepEqual(discoverProfile(repo).stacks.map((stack) => stack.name), ['node-test'])
})

it('a repository with nothing recognisable has no stacks, setup, UI layer or skills', () => {
  const { repo } = makeFixtureRepo()
  assert.deepEqual(discoverProfile(repo), {
    stacks: [],
    setup: null,
    ui_layer: null,
    skills: { test_writing: [], review: [], bug_fix: [] },
  })
})

it('spec-named test files belong to the JS runners, and npx never installs a runner', () => {
  const profile = discoverProfile(fullStackRepo())
  assert.equal(stackFor(profile, 'web/src/refund.spec.ts').name, 'vitest')
  assert.match(stackFor(profile, 'web/src/refund.spec.ts').test_command, /^npx --no-install vitest run /)
})

it('a Go module in a subdirectory still gives the go stack', () => {
  const { repo } = makeFixtureRepo()
  writeFile(repo, 'svc/go.mod', 'module example.com/svc\n\ngo 1.27\n')
  commitAll(repo, 'go module below the root')
  assert.deepEqual(discoverProfile(repo).stacks.map((stack) => stack.name), ['go'])
})

function playwrightRepo(configPath, config, scripts = {}) {
  const { repo } = makeFixtureRepo()
  writeFile(repo, 'package.json', JSON.stringify({ scripts, devDependencies: { vitest: '5.0.3', '@playwright/test': '1.63.0' } }))
  writeFile(repo, configPath, config)
  commitAll(repo, 'vitest and playwright')
  return repo
}

it('a Playwright config with a testDir gives a playwright stack that owns that directory', () => {
  const profile = discoverProfile(playwrightRepo('playwright.config.ts', "export default defineConfig({\n  testDir: 'e2e',\n})\n"))
  assert.deepEqual(profile.stacks.map((stack) => stack.name), ['playwright', 'vitest'])
  const e2e = stackFor(profile, 'e2e/collection.spec.ts')
  assert.equal(e2e.name, 'playwright')
  assert.equal(e2e.report, 'junit')
  assert.match(e2e.test_command, /^PLAYWRIGHT_JUNIT_OUTPUT_FILE=\.spec-gate-report\.xml npx --no-install playwright test \{file\} --reporter=junit$/)
  assert.equal(stackFor(profile, 'src/total.spec.ts').name, 'vitest')
})

it('a Playwright testDir is resolved from the config directory, one per project', () => {
  const config = 'export default { projects: [{ testDir: "./tests/e2e" }, { testDir: "harness" }] }\n'
  const profile = discoverProfile(playwrightRepo('web/playwright.config.ts', config))
  assert.equal(stackFor(profile, 'web/tests/e2e/login.spec.ts').name, 'playwright')
  assert.equal(stackFor(profile, 'web/harness/smoke.spec.ts').name, 'playwright')
  assert.equal(stackFor(profile, 'web/src/login.spec.ts').name, 'vitest')
})

it('a Playwright config without a testDir adds no stack, since it would claim every spec file', () => {
  const profile = discoverProfile(playwrightRepo('playwright.config.ts', 'export default defineConfig({})\n'))
  assert.deepEqual(profile.stacks.map((stack) => stack.name), ['vitest'])
  assert.equal(profile.ui_layer, 'playwright')
})

it('the playwright stack first runs what the repository runs before playwright test', () => {
  const config = "export default { testDir: 'e2e' }\n"
  const inline = discoverProfile(playwrightRepo('playwright.config.ts', config, { e2e: 'npm run build:ui && playwright test' }))
  assert.match(inline.stacks[0].test_command, /^npm run build:ui && PLAYWRIGHT_JUNIT_OUTPUT_FILE=/)
  const pre = discoverProfile(playwrightRepo('playwright.config.ts', config, { 'test:e2e': 'playwright test', 'pretest:e2e': 'vite build' }))
  assert.match(pre.stacks[0].test_command, /^npm run pretest:e2e && PLAYWRIGHT_JUNIT_OUTPUT_FILE=/)
  const bare = discoverProfile(playwrightRepo('playwright.config.ts', config, { e2e: 'playwright test' }))
  assert.match(bare.stacks[0].test_command, /^PLAYWRIGHT_JUNIT_OUTPUT_FILE=/)
})

it('screen names come from the files in screens, pages and views directories', () => {
  const { repo } = makeFixtureRepo()
  writeFile(repo, 'web/src/screens/Checkout.tsx', '')
  writeFile(repo, 'web/src/screens/OrderSummary.tsx', '')
  writeFile(repo, 'web/src/screens/Checkout.test.tsx', '')
  writeFile(repo, 'app/pages/index.tsx', '')
  writeFile(repo, 'app/pages/404.tsx', '')
  writeFile(repo, 'app/pages/_app.tsx', '')
  writeFile(repo, 'app/pages/[id].tsx', '')
  writeFile(repo, 'app/pages/order-history.vue', '')
  commitAll(repo, 'screens')
  assert.deepEqual(screenNames(repo), ['Checkout', 'order history', 'Order Summary'])
})

function dotnetRepo(packageReference) {
  const { repo } = makeFixtureRepo()
  writeFile(repo, 'tests/App.Tests/App.Tests.csproj', `<Project Sdk="Microsoft.NET.Sdk">\n  <ItemGroup>\n    ${packageReference}\n  </ItemGroup>\n</Project>\n`)
  writeFile(repo, 'src/App/App.csproj', '<Project Sdk="Microsoft.NET.Sdk">\n</Project>\n')
  commitAll(repo, 'dotnet projects')
  return repo
}

it('a csproj that references xUnit, NUnit or MSTest gives the dotnet stack, restored with dotnet restore', () => {
  for (const reference of ['<PackageReference Include="xunit" Version="2.9.3" />', '<PackageReference Include="NUnit" Version="4.3.2" />', '<PackageReference Include="MSTest.TestFramework" Version="3.6.0" />', '<PackageReference Include="MSTest" Version="4.0.2" />']) {
    const profile = discoverProfile(dotnetRepo(reference))
    assert.deepEqual(profile.stacks.map((stack) => stack.name), ['dotnet'], reference)
    assert.equal(profile.setup, 'dotnet restore')
    assert.equal(stackFor(profile, 'tests/App.Tests/Invoices/InvoiceTests.cs').name, 'dotnet')
    assert.equal(stackFor(profile, 'src/App/Invoice.cs'), null)
  }
})

it('csproj files without a test framework add no stack', () => {
  const profile = discoverProfile(dotnetRepo('<PackageReference Include="Serilog" Version="4.0.0" />'))
  assert.deepEqual(profile.stacks, [])
})

it('the dotnet stack runs the file class through a TRX report and the suite without a filter', () => {
  const stack = discoverProfile(dotnetRepo('<PackageReference Include="xunit" Version="2.9.3" />')).stacks[0]
  assert.equal(stack.test_command, 'dotnet test --logger "trx;LogFileName=.spec-gate-report.trx" --results-directory . --filter FullyQualifiedName~{stem}')
  assert.equal(stack.suite_command, 'dotnet test --logger "trx;LogFileName=.spec-gate-report.trx" --results-directory .')
  assert.equal(stack.report, 'trx')
  assert.equal(stack.report_file, '.spec-gate-report.trx')
})

it('dotnet detection reads xunit.v3, any attribute order, MSTest.Sdk projects and Directory.Build.props', () => {
  for (const reference of ['<PackageReference Include="xunit.v3" Version="1.0.0" />', '<PackageReference Version="2.9.3" Include="xunit" />']) {
    assert.deepEqual(discoverProfile(dotnetRepo(reference)).stacks.map((stack) => stack.name), ['dotnet'], reference)
  }
  const { repo: sdkRepo } = makeFixtureRepo()
  writeFile(sdkRepo, 'tests/App.Tests/App.Tests.csproj', '<Project Sdk="MSTest.Sdk/3.6.1">\n</Project>\n')
  commitAll(sdkRepo, 'MSTest.Sdk project')
  assert.deepEqual(discoverProfile(sdkRepo).stacks.map((stack) => stack.name), ['dotnet'])
  const { repo: propsRepo } = makeFixtureRepo()
  writeFile(propsRepo, 'tests/App.Tests/App.Tests.csproj', '<Project Sdk="Microsoft.NET.Sdk">\n</Project>\n')
  writeFile(propsRepo, 'tests/Directory.Build.props', '<Project><ItemGroup><PackageReference Include="NUnit" Version="4.3.2" /></ItemGroup></Project>\n')
  commitAll(propsRepo, 'test packages from Directory.Build.props')
  assert.deepEqual(discoverProfile(propsRepo).stacks.map((stack) => stack.name), ['dotnet'])
})

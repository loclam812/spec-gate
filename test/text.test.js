import { it } from 'node:test'
import assert from 'node:assert/strict'
import { mockedImports } from '../cli/lib/text.js'

it('a module the test both imports and mocks is reported, once', () => {
  const vitest = "import { total } from '../src/total'\nimport { api } from '../src/api'\nvi.mock('../src/total', () => ({ total: () => 6 }))\nvi.mock('../src/api')\nvi.mock(\"../src/total\")\n"
  assert.deepEqual(mockedImports(vitest), ['../src/total', '../src/api'])
})

it('jest, node:test and dynamic imports count; a mock of a module the test never imports does not', () => {
  assert.deepEqual(mockedImports("const { total } = await import('./total.js')\njest.doMock('./total.js')\n"), ['./total.js'])
  assert.deepEqual(mockedImports("import { total } from './total.js'\nt.mock.module('./total.js', {})\n"), ['./total.js'])
  assert.deepEqual(mockedImports("import { total } from './total.js'\nvi.mock('./clock.js')\n"), [])
})

it('a CommonJS require and the typed vi.mock(import(…)) form count too', () => {
  assert.deepEqual(mockedImports("const { total } = require('../src/total')\njest.mock('../src/total')\n"), ['../src/total'])
  assert.deepEqual(mockedImports("import { total } from './total.js'\nvi.mock(import('./total.js'), () => ({}))\n"), ['./total.js'])
})

it('the import inside vi.mock(import(…)) is not itself an import of the module', () => {
  assert.deepEqual(mockedImports("import { total } from './total.js'\nvi.mock(import('./clock.js'))\n"), [])
})

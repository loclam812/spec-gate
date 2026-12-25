import { it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { tempDir } from './helpers.js'

it('a tempDir folder is gone once the process that made it ends', () => {
  const script = `
    import { writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    import { tempDir } from ${JSON.stringify(new URL('./helpers.js', import.meta.url).href)}
    const dir = tempDir()
    writeFileSync(join(dir, 'file'), 'x')
    console.log(dir)`
  const dir = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }).trim()
  assert.match(dir, /sg-test-/)
  assert.equal(existsSync(dir), false)
})

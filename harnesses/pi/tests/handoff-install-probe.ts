// Host acceptance only: inspect bounded installation evidence, never open the mailbox or a host.
import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { knownCheckouts } from '../src/handoff-known.ts'
import { installPath } from '../src/pi-host.ts'

const expected = process.argv.slice(2)
assert.equal(expected.length, 2, 'Pass the two expected checkout roots')
const roots = expected.map((path) => realpathSync(path))
assert.notEqual(roots[0], roots[1])
const known = knownCheckouts(dirname(installPath()))

for (const root of roots) {
  const name = basename(root)
  const matches = known.filter((p) => basename(p.root).toLowerCase() === name.toLowerCase())
  assert.equal(matches.length, 1, `Expected one known ${name} checkout`)
  assert.equal(matches[0]!.root, root)
  console.log(`Verified installation evidence: ${name}`)
}

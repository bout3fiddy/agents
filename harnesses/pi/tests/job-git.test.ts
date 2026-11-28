import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  applyToCheckout,
  commitPaths,
  materialize,
  openRepository,
  snapshotCheckout,
} from '../src/job-git.ts'

test('commit-tree reports the invalid parent when it exits before reading stdin', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-job-git-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', '--template=', root])
  const repo = await openRepository(root, join(root, 'state'))

  // Exceed the pipe capacity so the rejected commit leaves a write outstanding.
  const message = 'x'.repeat(4 * 1024 * 1024)
  await assert.rejects(
    commitPaths(repo, { directory: root, paths: [], parents: ['missing-parent'], message }),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /git commit-tree failed: .*missing-parent/)
      assert.ok(error.cause instanceof Error && 'code' in error.cause)
      assert.equal(error.cause.code, 128)
      return true
    },
  )
})

test('delivery detects a concurrent edit in the linked checkout and applies nothing', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'pi-job-git-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const primary = join(directory, 'primary')
  const linked = join(directory, 'linked')
  execFileSync('git', ['init', '-q', '--template=', primary])
  const repo = await openRepository(primary, join(directory, 'state'))
  await writeFile(join(primary, 'value'), 'base\n')
  const base = await snapshotCheckout(repo, ['value'])
  execFileSync('git', ['-C', primary, 'worktree', 'add', '-q', '--detach', linked, base])
  const checkout = await openRepository(linked, join(directory, 'state'))
  const copy = await materialize(checkout, base, join(directory, 'copy'))
  await writeFile(join(copy, 'value'), 'worker\n')
  await writeFile(join(copy, 'added'), 'new\n')
  const head = await commitPaths(checkout, {
    from: base,
    directory: copy,
    paths: ['added', 'value'],
    parents: [base],
    message: 'verified candidate',
  })

  await writeFile(join(linked, 'value'), 'user\n')
  assert.deepEqual(await applyToCheckout(checkout, base, head), {
    applied: [],
    conflicts: ['value'],
  })
  assert.equal(await readFile(join(linked, 'value'), 'utf8'), 'user\n')
  await assert.rejects(readFile(join(linked, 'added')), { code: 'ENOENT' })
})

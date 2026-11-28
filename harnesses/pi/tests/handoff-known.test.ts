import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { knownCheckouts } from '../src/handoff-known.ts'
import { HandoffStore } from '../src/handoff-store.ts'

// These are the installed source and historical file formats, not handoff database fixtures.
test('historical roots and the installed source never expand or redirect', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'known-checkout-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  const agent = join(base, 'private')
  const source = join(base, 'agents')
  const first = join(base, 'work', 'tldraw-sync')
  const second = join(base, 'archive', 'tldraw-sync')
  const unknown = join(base, 'other')
  const link = join(base, 'shortcut')

  for (const root of [source, first, second, unknown, agent, join(agent, 'secret')]) {
    execFileSync('git', ['init', '-q', '--template=', root])
  }

  await symlink(unknown, link)
  const installed = join(source, 'harnesses', 'pi')
  await mkdir(installed, { recursive: true })
  await writeFile(join(agent, 'harness-install.json'), JSON.stringify({ source: installed + '/' }))
  const execution = join(agent, 'harness-trust.json')
  const entry = { execution: 'required-isolation', decidedAt: 'test' }
  await writeFile(execution, JSON.stringify({ version: 1, projects: { [first]: entry } }))
  const trust = join(agent, 'trust.json')
  await writeFile(
    trust,
    JSON.stringify({
      [base]: true,
      [unknown]: false,
      [link]: true,
      [agent]: true,
      [join(agent, 'secret')]: true,
    }),
  )
  const known = knownCheckouts(agent)
  assert.deepEqual(known.map((p) => p.root).sort(), [source, first].sort())
  assert.equal(HandoffStore.open(agent), undefined, 'the evidence probe is read only')
  const mail = HandoffStore.open(agent, true)!
  t.after(() => mail.close())
  mail.remember(known)
  const address = mail.list().find((p) => p.root === first)!.address
  let launches = 0
  const send = (destination: string) =>
    mail.send(source, 'session', destination, 'key', 'discuss', 'Hi', (root) => {
      assert.equal(root, first)
      launches++
      return process.pid
    })

  await writeFile(trust, JSON.stringify({ [second]: true }))
  mail.remember(knownCheckouts(agent))
  assert.throws(() => send('tldraw-sync'), /Ambiguous/)

  for (const invalid of [first, '../tldraw-sync']) {
    assert.throws(() => send(invalid), /not a path/)
  }

  for (const invalid of ['shortcut', 'other', 'private', 'secret']) {
    assert.throws(() => send(invalid), /Unknown project name/)
  }

  assert.throws(() => send('agents'), /different known/)

  execFileSync('git', ['-C', first, 'config', 'core.worktree', unknown])
  assert.throws(() => send(address), /unsafe/)
  execFileSync('git', ['-C', first, 'config', '--unset', 'core.worktree'])
  assert.equal(launches, 0)
  const id = send(address)
  assert.equal(send(address), id)
  assert.equal(launches, 1)
  await rename(first, first + '.old')
  execFileSync('git', ['init', '-q', '--template=', first])
  mail.remember(knownCheckouts(agent))
  assert.throws(
    () =>
      mail.send(source, 'session', address, 'new', 'discuss', 'Again', () => {
        assert.fail('never wake a replacement checkout')
      }),
    /replaced/,
  )
  assert.equal(mail.list().find((p) => p.root === first)?.presence, 'stale')

  await chmod(execution, 0o666)
  assert.throws(() => knownCheckouts(agent), /Unsafe/)
  await rm(execution)
  await symlink(trust, execution)
  assert.throws(() => knownCheckouts(agent), /ELOOP/)
})

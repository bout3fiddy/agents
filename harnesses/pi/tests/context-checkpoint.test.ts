import assert from 'node:assert/strict'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent'
import type { Context } from '@earendil-works/pi-ai'
import { registerContextCheckpoint } from '../src/context-checkpoint.ts'
import { captureSession } from './session-support.ts'
import { fixture } from './support.ts'

const noPush = 'Do not push to origin.'
const revised = 'Use the revised local-only plan B.'
const blocker = 'EACCES at src/report.ts:17'
const bulk = 'obsolete verbose scratchpad '.repeat(300)
const text = (value: string) => [{ type: 'text' as const, text: value }]
const high = 254999 // Plus one output token: exactly 85% of capture's 300,000-token window.

async function conversation(t: TestContext, answer: (source: string) => Promise<string>) {
  const item = await fixture()
  const summaries: Context[] = []
  const payloads: string[] = []
  let input = 1
  const open = async (manager?: SessionManager) => {
    const captured = await captureSession(
      item.root,
      item.base,
      [registerContextCheckpoint],
      async (context) => {
        const source = JSON.stringify(context.messages)

        if (source.includes('Write a continuation checkpoint')) {
          summaries.push(context)
          return text(await answer(source))
        }

        payloads.push(source)
        return text('Noted.')
      },
      { inputTokens: () => input, sessionManager: manager },
    )
    return captured
  }
  let active = await open()
  const close = async () => {
    active.session.dispose()
    await active.runtime.settleCredentialWrites()
  }
  t.after(async () => {
    await close()
    await rm(item.base, { recursive: true, force: true })
  })
  return {
    get session() {
      return active.session
    },
    summaries,
    payloads,
    async prompt(value: string, tokens: number) {
      input = tokens
      await active.session.prompt(value)
    },
    async resume() {
      const path = active.session.sessionManager.getSessionFile()!
      await close()
      active = await open(SessionManager.open(path))
    },
  }
}

test('repeated checkpoints resume with decisions, not discarded bulk', async (t) => {
  const h = await conversation(t, async (source) =>
    [noPush, revised, blocker].filter((s) => source.includes(s)).join(' '),
  )
  const manager = h.session.sessionManager
  const identity = [manager.getSessionId(), manager.getSessionFile()]
  await h.prompt(`${noPush}\n${bulk}`, 1)
  const parent = manager.getLeafId()!
  await h.prompt(`Old plan A failed: ${blocker}`, high - 1)
  assert.equal(h.summaries.length, 0)
  assert.match(h.payloads.at(-1)!, /obsolete verbose/)
  await h.prompt(revised, high)
  assert.equal(h.summaries.length, 1)
  assert.equal(manager.getLeafEntry()?.type, 'compaction')
  assert.ok(manager.getBranch().some((e) => e.id === parent))
  assert.equal(h.session.getContextUsage()?.tokens, null, 'pre-checkpoint usage is stale')
  await h.prompt(`Prove it locally. ${bulk}`, 1)
  const reduced = h.payloads.at(-1)!
  assert.equal(reduced.split('obsolete verbose scratchpad').length - 1, 300, 'only the new bulk')

  for (const detail of [noPush, revised, blocker]) {
    assert.ok(reduced.includes(detail))
  }

  await h.resume()
  await h.prompt('Checkpoint after resume.', high)
  assert.equal(h.summaries.length, 2)
  await h.prompt('Continue.', 1)
  const latest = h.payloads.at(-1)!

  for (const detail of [noPush, revised, blocker]) {
    assert.ok(latest.includes(detail))
  }

  assert.doesNotMatch(latest, /obsolete verbose scratchpad/)
  const resumed = h.session.sessionManager
  assert.deepEqual([resumed.getSessionId(), resumed.getSessionFile()], identity)
  assert.equal(resumed.getBranch().filter((e) => e.type === 'compaction').length, 2)
  assert.ok(resumed.getBranch().some((e) => JSON.stringify(e).includes(bulk)))
})

test('trailing tool tokens trigger edits without dropping the exact error', async (t) => {
  const item = await fixture()
  const marker = 'discard this listing'
  const contents = 'a'.repeat(3500) + marker + 'z'.repeat(3500)
  await writeFile(join(item.root, 'bulk.txt'), contents)
  const payloads: string[] = []
  const { session, runtime } = await captureSession(
    item.root,
    item.base,
    [registerContextCheckpoint],
    async (context) => {
      payloads.push(JSON.stringify(context.messages))
      const path = payloads.length === 1 ? 'bulk.txt' : 'missing-evidence.txt'
      return payloads.length <= 2
        ? [{ type: 'toolCall', name: 'read', id: path, arguments: { path } }]
        : text('Noted.')
    },

    // The first large result crosses the threshold before the model has read it. On the next
    // boundary it is safe to trim, even if an earlier summary had no safe cut.
    { inputTokens: () => (payloads.length < 2 ? high - 1 : 1) },
  )
  t.after(async () => {
    session.dispose()
    await runtime.settleCredentialWrites()
    await rm(item.base, { recursive: true, force: true })
  })
  await session.prompt(`${noPush} ${revised}`)
  assert.equal(payloads.length, 3)
  assert.ok(payloads[1]!.includes(marker), 'the model saw the whole read result once')
  assert.ok(!payloads[2]!.includes(marker))
  const last = payloads[2]!

  for (const detail of [
    noPush,
    revised,
    'ENOENT',
    'missing-evidence.txt',
    'full tool result in session',
  ]) {
    assert.ok(last.includes(detail), detail)
  }

  const edits = session.sessionManager.getBranch().filter((e) => e.type === 'context_edit')
  assert.equal(edits.length, 1)
  assert.ok(JSON.stringify(session.sessionManager.getEntry(edits[0]!.targetId)).includes(contents))
})

test('Pi can compact earlier when its configured reserve requires it', async (t) => {
  const item = await fixture()
  let tokens = 1
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: true, reserveTokens: 60000, keepRecentTokens: 10 },
  })
  const { session, runtime } = await captureSession(
    item.root,
    item.base,
    [registerContextCheckpoint],
    async () => text('Noted.'),
    { inputTokens: () => tokens, settingsManager },
  )
  t.after(async () => {
    session.dispose()
    await runtime.settleCredentialWrites()
    await rm(item.base, { recursive: true, force: true })
  })
  await session.prompt(`${noPush} ${bulk}`)
  tokens = 241000
  await session.prompt(revised)
  await session.waitForIdle()
  const checkpoints = session.sessionManager.getBranch().filter((e) => e.type === 'compaction')
  assert.equal(checkpoints.length, 1)
  assert.equal(checkpoints[0]!.fromHook, false, 'native threshold ran below 85%')
})

test('a bounded prefix leaves uncovered user constraints verbatim', async (t) => {
  const h = await conversation(t, async (source) => (source.includes(noPush) ? noPush : ''))
  const first = `${'old+'.repeat(20000)} ${noPush}`
  const uncovered = `${'new+'.repeat(18000)} ${revised}`
  await h.prompt(first, 1)
  await h.prompt(uncovered, 1)
  await h.prompt('Continue.', high)
  assert.equal(h.summaries.length, 1)
  const input = h.summaries[0]!.messages.at(-1)!
  assert.ok(Buffer.byteLength(JSON.stringify(input)) < 131072)
  assert.ok(!JSON.stringify(input).includes('new+'))
  await h.prompt('Still local?', 1)
  const next = h.payloads.at(-1)!
  assert.ok(next.includes(noPush) && next.includes(uncovered))
  assert.ok(!next.includes('old+'))
})

test('a summary that saves no space leaves the projection unchanged', async (t) => {
  const h = await conversation(t, async () => 's'.repeat(1800))
  const original = `${noPush} ${'x'.repeat(1400)}`
  await h.prompt(original, 1)
  await h.prompt(revised, high)
  await h.prompt('Continue.', high)
  assert.equal(h.summaries.length, 1)
  assert.ok(h.payloads.at(-1)!.includes(original))
  assert.ok(!h.session.sessionManager.getBranch().some((e) => e.type === 'compaction'))
})

test('an oversized user entry stays intact and a failed summary does not loop', async (t) => {
  const h = await conversation(t, async () => {
    throw new Error('scripted provider failure')
  })
  const oversized = `Keep BEGIN-${'x'.repeat(140000)}-END intact.`
  await h.prompt(oversized, 1)
  await h.prompt('Still here.', high)
  assert.equal(h.summaries.length, 0, 'never dispatch a partially clipped user request')
  await h.prompt('Continue', high)
  assert.ok(h.payloads.at(-1)!.includes(oversized))
  const failed = await conversation(t, async () => {
    throw new Error('scripted provider failure')
  })
  await failed.prompt(`${noPush} ${bulk}`, 1)
  await failed.prompt(revised, high)
  await failed.prompt('Next boundary', high)
  assert.equal(failed.summaries.length, 1)
  assert.ok(failed.payloads.at(-1)!.includes(bulk))
  assert.equal(
    failed.session.sessionManager.getBranch().filter((e) => e.type === 'compaction').length,
    0,
  )
})

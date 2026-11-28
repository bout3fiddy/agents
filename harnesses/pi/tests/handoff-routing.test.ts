import assert from 'node:assert/strict'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { HandoffStore, leaseMs } from '../src/handoff-store.ts'
import { topicKeys } from '../src/handoff-routing.ts'
import { fixture } from './support.ts'

test('retained inbox, contextual routing, stable ties, expiry and competing moves', async (t) => {
  const { root, base } = await fixture()
  const peer = join(base, 'catalog')
  const other = join(base, 'other')
  await Promise.all([mkdir(peer), mkdir(other)])
  let now = 1
  const agent = join(base, 'agent')
  const mail = HandoffStore.open(agent, true, () => now)!
  const concurrent = HandoffStore.open(agent, false, () => now)!
  t.after(async () => {
    mail.close()
    concurrent.close()
    await rm(base, { recursive: true, force: true })
  })
  mail.enroll(root, 'reader')
  mail.enroll(peer, 'catalog')
  mail.enroll(other, 'other')
  const receiver = 'background'
  assert.ok(mail.heartbeat(root, receiver, false))
  const unexpected = () => assert.fail('A live receiver already owns execution')
  const send = (key: string, brief: string) =>
    mail.send(peer, 'remote', 'reader', key, 'discuss', brief, unexpected)
  const here = (session: string, id: string) =>
    mail.inbox(root, session, { id, followed: true }).rows.length
  const early = send('done', 'Before anyone opened the checkout')
  assert.equal(mail.claim('reader', receiver)?.id, early)
  mail.finish(early, 'done', 'Already answered.')
  assert.equal(mail.inbox(root, 'a').rows[0]!.revision, 0)
  mail.enter(root, 'b', 'b-host', topicKeys('Pricing'))
  assert.equal(here('b', early), 1)
  assert.equal(mail.inbox(root, 'b', { id: early }).rows[0]!.reply, 'Already answered.')
  mail.enter(root, 'a', 'a-host', topicKeys('ISBN'))
  const isbn = send('isbn', 'What ISBN format?')
  assert.equal(here('a', isbn), 1)
  assert.equal(here('b', isbn), 0)
  assert.equal(send('isbn', 'What ISBN format?'), isbn)
  assert.equal(mail.inbox(root, 'a', { id: isbn }).rows.length, 1)
  const background = send('bg', 'Unrelated geometry')
  assert.equal(here('a', background) + here('b', background), 0)
  assert.equal(mail.inbox(root, 'a', { id: background }).rows.length, 1)

  // Both hosts read the same inbox item, but only one can act on that revision.
  const seed = Number(process.env.PI_TEST_HANDOFF_SEED ?? 17)
  const [winner, loser] = seed % 2 ? (['a', 'b'] as const) : (['b', 'a'] as const)
  mail.moveHere(root, winner, `${winner}-host`, background, 0)
  assert.throws(() => concurrent.moveHere(root, loser, `${loser}-host`, background, 0), /changed/)
  assert.equal(here(winner, background), 1)
  assert.throws(
    () => mail.moveHere(other, winner, `${winner}-host`, background, 1),
    /no longer live/,
  )
  assert.throws(
    () => mail.checkAnswer(root, loser, `${loser}-host`, background, 1),
    /not following/,
  )
  assert.throws(
    () => mail.checkAnswer(root, winner, `${winner}-host`, 'unrelated', 1),
    /not following/,
  )
  assert.ok(mail.heartbeat(peer, 'peer-owner', false))
  mail.send(root, 'b', 'catalog', 'subject', 'discuss', 'Hyphen normalization', unexpected)
  const related = send('subject', 'Hyphen normalization rule')
  assert.equal(here('b', related), 1)
  assert.match(mail.inbox(root, 'b', { id: related }).rows[0]!.reason, /recent request/)
  const prior = mail.send(root, 'a', 'catalog', 'prior', 'discuss', 'Pricing', unexpected)
  const linked = mail.send(
    peer,
    'remote',
    'reader',
    'reply',
    'discuss',
    'Pricing',
    unexpected,
    prior,
  )
  assert.equal(here('a', linked), 1, 'explicit affinity beats a better topic match')
  assert.throws(
    () => mail.send(other, 'a', 'reader', 'bad', 'discuss', 'pricing', unexpected, prior),
    /reverse direction/,
  )
  assert.throws(
    () => mail.send(peer, 'a', 'reader', 'bad', 'discuss', 'x', unexpected, isbn),
    /reverse direction/,
  )
  mail.enter(root, 'b', 'b-host', topicKeys('ISBN'))
  const tie = send('tie', 'ISBN')
  assert.equal(here('a', tie), 1, 'stable tie independent of registration order')
  mail.exitViewer('a-host')
  const closed = mail.send(peer, 'remote', 'reader', 'next', 'discuss', 'ISBN', unexpected, prior)
  assert.equal(here('b', closed), 0, 'closed linked destination is not silently reassigned')

  // No event queue to drain or replay. Reopening reconstructs current receipts, not new work.
  mail.enter(root, 'a', 'reopened', topicKeys('ISBN'))
  assert.equal(here('a', closed), 1)
  now += leaseMs
  assert.throws(() => mail.moveHere(root, 'a', 'reopened', early, 1), /no longer live/)
  assert.ok(mail.heartbeat(root, 'replacement', false))
  const offline = send('offline', 'ISBN')
  assert.equal(here('a', offline) + here('b', offline), 0, 'expired viewers are not live')
  assert.equal(mail.claim('reader', 'replacement')?.id, offline)
  assert.equal(mail.claim('reader', 'replacement'), undefined)
})

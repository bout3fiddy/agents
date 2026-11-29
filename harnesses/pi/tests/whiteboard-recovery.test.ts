import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import test from 'node:test'
import { boardMessage } from '../src/whiteboard-feed.ts'
import { registerWhiteboard } from '../src/whiteboard.ts'
import { captureSession } from './session-support.ts'
import { fixture } from './support.ts'
import { FixtureBoard, ManualClock } from './whiteboard-support.ts'

const seed = Number(process.env.PI_WHITEBOARD_SEED ?? 0x5eed)

test('a replay does not repeat prior-owner work or acknowledge it for that owner', async (t) => {
  const { root, base } = await fixture()
  const board = new FixtureBoard()
  const clock = new ManualClock()
  const turns: string[] = []
  const { session, runtime } = await captureSession(
    root,
    base,
    [(pi) => registerWhiteboard(pi, board.open, clock)],
    async (context) => {
      turns.push(JSON.stringify(context.messages.at(-1)?.content))
      return [{ type: 'text', text: 'Seen.' }]
    },
  )
  t.after(async () => {
    await session.dispose()
    await runtime.settleCredentialWrites()
    await rm(base, { recursive: true, force: true })
  })
  await session.prompt('Before transfer')
  session.sessionManager.appendCustomMessageEntry(boardMessage, 'Old receipt', true, {
    owner: 'previous-owner',
    session: board.session,
    ids: ['prior'],
    time: 0,
  })
  board.add('prior')
  board.add('in-progress')
  board.events[1]!.state = 'working'
  board.add('new-id')
  await session.prompt('/start_whiteboard')
  await clock.tick()
  await session.waitForIdle()
  await clock.tick()
  assert.equal(turns.length, 2)
  assert.match(turns[1]!, /new-id/)
  assert.doesNotMatch(turns[1]!, /prior|in-progress/)
  assert.deepEqual(
    board.calls.filter((c) => c.command === 'ack').map((c) => c.args[1]),
    ['new-id'],
  )
})

test(`whiteboard recovery schedule, seed ${seed}`, async (t) => {
  const { root, base } = await fixture()
  const board = new FixtureBoard()
  const clock = new ManualClock()
  let random = seed

  function next() {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0
    return random >>> 16
  }

  const { session, runtime } = await captureSession(
    root,
    base,
    [(pi) => registerWhiteboard(pi, board.open, clock)],
    async () => [{ type: 'text', text: 'Request observed.' }],
  )
  t.after(async () => {
    await session.dispose()
    await runtime.settleCredentialWrites()
    await rm(base, { recursive: true, force: true })
  })
  const batches = () =>
    session.sessionManager
      .getBranch()
      .flatMap((entry) =>
        entry.type === 'custom_message' && entry.customType === boardMessage
          ? [entry.details as { ids: string[]; time: number }]
          : [],
      )
  await session.prompt('/start_whiteboard')
  let failReceipt = false
  const premature: string[] = []
  board.before = async (command, args) => {
    if (command === 'ack') {
      if (!batches().some((batch) => batch.ids.includes(args[1]!))) {
        premature.push(args[1]!)
      }

      if (failReceipt) {
        throw new Error('ACK unavailable')
      }
    }
  }

  // Escaped gap: this schedule also appended a retired host-work pause entry that nothing reads
  // any more, and asserted it suppressed wakes. Only the default seed avoided that coincidence.
  for (let tick = 0; tick < 24; tick++) {
    board.connected = next() % 6 !== 0
    failReceipt = next() % 4 === 0

    if (next() % 4 === 0) {
      await session.reload()
    }

    const shape = next() % 3
    board.add(
      `event-${tick}`,
      shape === 2 ? undefined : shape ? 'A note' : 'A private question',
      shape ? undefined : false,
    )

    if (board.connected) {
      board.replay()
    }

    await clock.tick()
    await session.waitForIdle()

    if (!board.connected) {
      assert.ok(!batches().some((batch) => batch.ids.includes(`event-${tick}`)))
    }
  }

  board.connected = true
  board.replay()
  failReceipt = false

  for (let tick = 0; tick < 8; tick++) {
    await clock.tick()
    await session.waitForIdle()
  }

  const delivered = batches()
  assert.deepEqual(premature, [])
  assert.deepEqual(delivered.flatMap((b) => b.ids).sort(), board.events.map((e) => e.id).sort())
  assert.ok(board.events.every((e) => e.state === 'received'))
  assert.ok(delivered.every((b, i) => !i || b.time >= delivered[i - 1]!.time + 5000))
})

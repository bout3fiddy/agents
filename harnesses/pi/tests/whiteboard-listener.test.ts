import assert from 'node:assert/strict'
import test from 'node:test'
import { Readable } from 'node:stream'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { BoardFeed } from '../src/whiteboard-feed.ts'
import { boardInstructions } from '../src/whiteboard-directives.ts'
import { listenBoard, readBoardLines } from '../src/whiteboard-listener.ts'
import { streamEvent } from '../src/whiteboard-protocol.ts'
import { directiveArgv, FixtureBoard, gate, ManualClock } from './whiteboard-support.ts'

const link = { owner: 'host', session: 'board', mode: 'native' as const }
const chat = {
  ...link,
  protocol: 4,
  id: 'one',
  kind: 'sketch_notify',
  state: 'queued',
  created_at_ms: 1,
  include_sketch: false,
  request_id: '00000000-0000-4000-8000-000000000001',
  text: 'Café 🦦\nprivate',
}
const signal = new AbortController().signal

// The consumer must finish a row before the parser offers the next, including rows sharing a chunk.
test('split UTF-8, coalesced rows, backpressure and private field projection', async () => {
  const first = gate()
  const release = gate()
  const row = JSON.stringify({ ...chat, extra_secret: 'not public' })
  const bytes = Buffer.from(row + '\n' + row + '\n')
  const split = bytes.indexOf(Buffer.from('🦦')) + 1
  const stream = Readable.from([bytes.subarray(0, split), bytes.subarray(split)])
  let count = 0
  const finished = readBoardLines(
    stream,
    async (value) => {
      const event = streamEvent(value, link)
      assert.equal(event.text, chat.text)
      assert.ok(!('sketch_hash' in event) && !('extra_secret' in event))

      if (++count === 1) {
        first.release()
        await release.wait
      }
    },
    signal,
  )
  await first.wait
  assert.equal(count, 1)
  release.release()
  await finished
  assert.equal(count, 2)
  assert.throws(() => streamEvent({ ...chat, sketch_hash: 'private' }, link))
})

test('reject truncated, oversized and malformed rows without leaking bytes', async () => {
  const invalid = [
    Buffer.from('{"secret":1}'),
    Buffer.alloc(32769, 32),
    Buffer.from([34, 255, 34, 10]),
    Buffer.from('secret\n'),
  ]

  for (const chunk of invalid) {
    let count = 0
    await assert.rejects(
      readBoardLines(
        Readable.from([chunk]),
        () => {
          count++
        },
        signal,
      ),
      (e: Error) => /whiteboard listener row/.test(e.message) && !e.message.includes('secret'),
    )
    assert.equal(count, 0)
  }
})

test('late listener failure can warn only the still active session', async () => {
  for (const dispose of [true, false]) {
    const board = new FixtureBoard()
    const notices: string[] = []
    let stale = false
    const ctx = {
      get sessionManager() {
        if (stale) {
          throw new Error('Disposed SDK context')
        }

        return { getSessionId: () => link.owner }
      },
      get ui() {
        assert.ok(!stale, 'Do not notify a disposed session')
        return { notify: (message: string) => notices.push(message) }
      },
      isIdle: () => true,
    } as unknown as ExtensionContext
    const feed = new BoardFeed(
      {} as ExtensionAPI,
      ctx,
      link,
      await board.open('', link.owner),
      signal,
      new ManualClock(),
      board.guidance,
    )
    feed.start()
    stale = dispose
    board.stream!.fail()
    await new Promise<void>((resolve) => setImmediate(resolve))
    await feed.stop()
    assert.equal(notices.length, dispose ? 0 : 1)
    assert.ok(!notices.join('').includes(board.privateArg))

    if (!dispose) {
      feed.start()
      const resume = await feed.pause()
      stale = true
      resume()
      assert.equal(board.starts, 2, 'Never restart a listener for a disposed context')
    }
  }
})

const secret = 'file;not a shell command'
const argv = JSON.stringify(['whiteboard-listen', '--binding', secret, '--jsonl'])
const run = (script: string, cancel: AbortSignal, consume: (row: unknown) => void) =>
  listenBoard(
    process.execPath,
    [
      '-e',
      `if(JSON.stringify(process.argv.slice(1))!==${JSON.stringify(argv)})` +
        `process.exit(99);${script}`,
      '--',
    ],
    process.cwd(),
    secret,
    cancel,
    consume,
  )
test('drain the subprocess on cancellation', async () => {
  const opened = gate()
  const stop = new AbortController()

  // A runner that cannot signal children must fail boundedly, not leave an orphan service.
  const listening = run('console.log(1);setTimeout(()=>console.log(2), 3000)', stop.signal, (n) => {
    assert.equal(n, 1)
    opened.release()
  })
  await opened.wait
  stop.abort()
  await listening
})

test('classify listener exits without leaking stderr or private argv', async () => {
  await assert.rejects(
    run("console.error('not_authorized');process.exit(1)", signal, () => assert.fail()),
    /Whiteboard listener refused \(not_authorized\)/,
  )

  for (const code of [1, 2]) {
    await assert.rejects(
      run(`console.error('private marker');process.exit(${code})`, signal, () =>
        assert.fail('Unexpected event'),
      ),
      (e: Error) =>
        !e.message.includes(secret) &&
        !e.message.includes('marker') &&
        e.message.includes(code === 2 ? 'transport exhausted' : 'listener refused'),
    )
  }
})

test('directions require the supported version, bounded instructions and argv map', async () => {
  const board = new FixtureBoard()
  const endpoint = await board.open('', link.owner)
  const reply = await endpoint.run('directives', [], signal)
  assert.equal(await boardInstructions(endpoint, signal), board.guidance)

  for (const change of [
    { status: 'failure' },
    { code: 'other' },
    { version: 2 },
    { protocol: 3 },
    { instructions: [] },
    { instructions: [3] },
    { instructions: ['a'.repeat(2049)] },
    { instructions: Array(65).fill('a') },
    { argv: {} },
    { argv: { listen: 'do not execute' } },
    { argv: { ...directiveArgv, answer: undefined } },
    { argv: { ...directiveArgv, attach: directiveArgv.attach.filter((v) => v !== '--interrupt') } },
    { argv: { ...directiveArgv, listen: directiveArgv.listen.filter((v) => v !== '--once') } },
    { argv: { ...directiveArgv, answer: directiveArgv.attach } },
    { argv: { ...directiveArgv, listen: ['shell', ...directiveArgv.listen.slice(1)] } },
  ]) {
    await assert.rejects(
      boardInstructions({ ...endpoint, run: async () => ({ ...reply, ...change }) }, signal),
      /Unsupported whiteboard directions/,
    )
  }
})

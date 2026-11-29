// Host-run integration check `native-board-disposable-cli`. It drives the released tldraw-sync
// CLI named by PI_WHITEBOARD_BIN against one disposable daemon: a temporary realpath directory
// holds its HOME, TMPDIR, BOARD_DATA_DIR and project, with no-op `open` and `xdg-open` first on
// PATH. It never reads or writes another board, and stops only the daemon it started.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { Context } from '@earendil-works/pi-ai'
import type { ExtensionUIContext } from '@earendil-works/pi-coding-agent'
import { invariant } from '../src/invariant.ts'
import { BoardCommandFailed, object, openBoardEndpoint } from '../src/whiteboard-cli.ts'
import { listenerFailure } from '../src/whiteboard-listener.ts'
import { editReceipt, editRequest, nativeScene } from '../src/whiteboard-native.ts'
import { parseLink, parsePoll, streamEvent, type BoardLink } from '../src/whiteboard-protocol.ts'
import { registerWhiteboard } from '../src/whiteboard.ts'
import { captureSession } from './session-support.ts'
import { gate, ManualClock } from './whiteboard-support.ts'

const execute = promisify(execFile)
const bin = process.env.PI_WHITEBOARD_BIN

if (!bin || !isAbsolute(bin)) {
  throw new Error('Set PI_WHITEBOARD_BIN to an expendable copy of the released tldraw-sync CLI')
}

// A short base keeps daemon socket paths under HOME and TMPDIR within the macOS 104-byte Unix
// socket path limit; the per-user macOS TMPDIR alone takes about 50 bytes.
const base = process.platform === 'darwin' ? '/tmp' : tmpdir()
const scratch = await realpath(await mkdtemp(join(base, 'wb-')))
const shims = join(scratch, 'bin')
const project = join(scratch, 'project')
const agent = join(scratch, 'agent')
const directories = ['home', 'tmp', 'data', 'bin', 'project', 'agent']
await Promise.all(directories.map((name) => mkdir(join(scratch, name), { mode: 0o700 })))

for (const name of ['open', 'xdg-open']) {
  await writeFile(join(shims, name), '#!/bin/sh\nexit 0\n')
  await chmod(join(shims, name), 0o700)
}

// Every CLI process pih starts inherits this environment, so it can only reach this daemon.
Object.assign(process.env, {
  HOME: join(scratch, 'home'),
  TMPDIR: join(scratch, 'tmp'),
  BOARD_DATA_DIR: join(scratch, 'data'),
  PATH: shims + ':' + process.env.PATH,
})
assert.equal(tmpdir(), join(scratch, 'tmp'))
await execute('git', ['init', '-q', project])

// The released CLI requires a port from 1 to 65535, so the operating system picks a free loopback
// port and the probe releases it before the daemon binds it.
async function freePort() {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  assert.ok(address !== null && typeof address === 'object', 'The probe has a TCP address')
  assert.ok(Number.isInteger(address.port) && address.port >= 1 && address.port <= 65535)
  return address.port
}

const port = await freePort()

async function daemon(command: 'start' | 'stop') {
  const args = command === 'start' ? ['start', '--port', String(port), '--no-open'] : ['stop']
  const options = { cwd: project, timeout: 60000, encoding: 'utf8' as const }

  // Daemon diagnostics can contain URLs. Do not copy the output or execFile error into a receipt.
  let reply: unknown

  try {
    const { stdout } = await execute(bin!, [...args, '--json'], options)
    reply = JSON.parse(stdout)
  } catch {
    throw new Error(`Disposable tldraw-sync ${command} did not return success`)
  }

  assert.ok(object(reply) && reply.status === 'success', `tldraw-sync ${command} succeeded`)
}

const signal = AbortSignal.timeout(180000)
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value))

function records(scene: Record<string, unknown>) {
  const value = scene.records
  assert.ok(object(value) || Array.isArray(value), 'The scene artifact lists records')
  return (Array.isArray(value) ? value : Object.values(value)).filter(object)
}

function hash(scene: Record<string, unknown>, id: string) {
  const hashes = scene.hashes
  assert.ok(object(hashes), 'The scene artifact maps record ids to hashes')
  const value = hashes[id]
  assert.ok(typeof value === 'string' && value, `The scene artifact hashes ${id}`)
  return value
}

// The disposable record the board's own server tests add.
function firstShape(parentId: unknown) {
  return {
    id: 'shape:new-first',
    typeName: 'shape',
    type: 'draw',
    x: 100,
    y: 100,
    rotation: 0,
    index: 'a1',
    parentId,
    isLocked: false,
    opacity: 1,
    meta: {},
    props: {
      color: 'black',
      fill: 'none',
      dash: 'draw',
      size: 'm',
      segments: [
        {
          type: 'free',
          points: [
            { x: 0, y: 0, z: 0.5 },
            { x: 10, y: 2, z: 0.5 },
          ],
        },
      ],
      isComplete: true,
      isClosed: false,
      isPen: true,
      scale: 1,
    },
  }
}

// One native board through the endpoint and the exact reply checks the tool uses.
async function nativeJourney() {
  const owner = 'native-live-a'
  const endpoint = await openBoardEndpoint(project, owner)
  const link = async () =>
    parseLink(await endpoint.run('link', ['--native'], signal), owner, endpoint.binding)
  const { link: board, draw } = await link()
  assert.deepEqual((await link()).link, board, 'A native relink reopens the same board')
  const timedOut = await execute(
    bin!,
    [
      'whiteboard-listen',
      '--binding',
      endpoint.binding,
      '--jsonl',
      '--once',
      '--timeout-ms',
      '100',
    ],
    { cwd: project, timeout: 10000, maxBuffer: 4096 },
  ).then(
    () => false,
    (error: unknown) =>
      object(error) &&
      error.code === 2 &&
      error.stdout === '' &&
      typeof error.stderr === 'string' &&
      error.stderr.includes('listen_timeout'),
  )
  assert.ok(timedOut, 'Silent one-shot listener reports listen_timeout with exit 2')
  assert.equal(parsePoll(await endpoint.run('poll', [], signal), board).mode, 'native')

  const read = async () => {
    const reply = nativeScene(await endpoint.run('scene', [], signal), board)
    const scene: unknown = JSON.parse(await readFile(reply.scene_path, 'utf8'))
    assert.ok(object(scene) && scene.session === board.session, 'The artifact names this board')
    assert.equal(scene.base_sequence, reply.base_sequence)
    assert.equal(records(scene).length, reply.records_count)
    return { reply, scene }
  }

  const edit = async (name: string, value: unknown) => {
    const path = join(project, name)
    await writeFile(path, JSON.stringify(value))
    const request = editRequest(bytes(value))
    return editReceipt(await endpoint.run('edit', ['--file', path], signal), board, request)
  }

  const empty = await read()
  const page = records(empty.scene).find((record) => record.typeName === 'page')
  assert.ok(page, 'A new board has a page')
  const addition = {
    base_sequence: empty.reply.base_sequence,
    adds: [firstShape(page.id)],
    updates: [],
    deletes: [],
  }

  // The released CLI requires all three arrays, as pih does: an omitted one writes nothing.
  const partial = join(project, 'partial.json')
  const { deletes: _omitted, ...incomplete } = addition
  assert.throws(() => editRequest(bytes(incomplete)), /must be arrays/)
  await writeFile(partial, JSON.stringify(incomplete))
  await assert.rejects(endpoint.run('edit', ['--file', partial], signal), (error: Error) => {
    assert.ok(error instanceof BoardCommandFailed && error.settled)
    assert.match(error.message, /Whiteboard edit rejected\./)
    return true
  })
  assert.equal((await read()).reply.base_sequence, empty.reply.base_sequence, 'Nothing written')
  const written = await edit('add.json', addition)
  assert.equal(written.code, 'edit_written')
  assert.equal(written.minted.length, 1)
  const id = written.minted[0]!.id
  assert.ok(id.startsWith('shape:') && id !== 'shape:new-first')

  // An identical file after an uncertain reply replays; it never applies twice.
  const replayed = await edit('add.json', addition)
  assert.deepEqual(
    [replayed.code, replayed.sequence, replayed.minted],
    ['edit_replayed', written.sequence, written.minted],
  )

  const added = await read()
  assert.ok(added.reply.base_sequence > empty.reply.base_sequence)
  const shape = records(added.scene).find((record) => record.id === id)
  assert.ok(shape && shape.x === 100, 'The minted shape is on the board')
  const moved = {
    base_sequence: added.reply.base_sequence,
    adds: [],
    updates: [{ record: { ...shape, x: 160 }, base_hash: hash(added.scene, id) }],
    deletes: [],
  }
  const update = await edit('move.json', moved)
  assert.deepEqual([update.code, update.minted], ['edit_written', []])
  const after = await read()
  const kept = records(after.scene).find((record) => record.id === id)
  assert.ok(kept && kept.x === 160, 'The original shape id was edited in place')

  // A different edit on a stale base is a conflict: settled, never rebased or retried.
  const stale = {
    base_sequence: added.reply.base_sequence,
    adds: [],
    updates: [{ record: { ...shape, x: 220 }, base_hash: hash(added.scene, id) }],
    deletes: [],
  }
  await assert.rejects(edit('stale.json', stale), (error: Error) => {
    assert.ok(error instanceof BoardCommandFailed && error.settled)
    assert.match(error.message, /conflicts with the board\. Read the scene again/)
    return true
  })
  const unchanged = records((await read()).scene).find((record) => record.id === id)
  assert.equal(unchanged?.x, 160, 'A conflict wrote nothing')
  return { board, minted: id, draw, hash: hash(after.scene, id), endpoint }
}

function text(message: Context['messages'][number] | undefined) {
  const content = message?.content
  return typeof content === 'string'
    ? content
    : (content ?? []).flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('')
}

const exposedNote = 'This request reached the previous owner.'
const racedNote = 'This request reached the previous owner during confirmation.'
const queuedNote = 'The previous owner did not poll this request.'
const queuedAnswer = 'Received the waiting request.'
const nextNote = 'Still paired after takeover — hello from the iPad.'
const nextAnswer = 'Received after takeover.'
type SendReceipt = { id: string; request: string; note: string }

// The daemon enforces the UUIDv7 timestamp window. Keep the random tail and RFC variant bits.
function requestId() {
  const time = Date.now().toString(16).padStart(12, '0')
  const random = randomUUID()
  return `${time.slice(0, 8)}-${time.slice(8)}-7${random.slice(15)}`
}

// Match the durable event first. Keep request text and the private chat payload out of errors.
function chatItem(items: unknown[], sent: SendReceipt) {
  const matches = items.filter((item) => object(item) && item.id === sent.id)
  assert.equal(matches.length, 1, 'Exactly one chat item has the durable event ID')
  const item: unknown = matches[0]
  assert.ok(object(item))
  assert.ok(item.request_id === sent.request, 'The item retains the client request ID')
  assert.ok(item.text === sent.note, 'The item retains the original note')
  return item
}

function checkInterruption(items: unknown[], exposed: SendReceipt[], unpolled: SendReceipt) {
  for (const sent of exposed) {
    const item = chatItem(items, sent)
    assert.ok(item.state === 'failed', 'An exposed request is terminal')
    assert.ok(item.status === 'Interrupted by handoff', 'Chat names the interruption')
    assert.ok(item.reply === null, 'An interruption has no reply')
    assert.ok(item.answer_seq === null, 'An interruption has no answer sequence')
    assert.ok(item.answered_at_ms === null, 'An interruption has no answer timestamp')
  }

  const waiting = chatItem(items, unpolled)
  assert.ok(waiting.state === 'queued', 'The unpolled request stays queued before the first ACK')
}

// Only this isolated loopback daemon receives the paired client's credential. Do not follow
// redirects or propagate fetch / JSON errors, which can include URLs or response data.
async function pairClient(session: string) {
  async function read(route: 'stage' | 'event/v2' | 'chat', options: RequestInit) {
    const url = `http://127.0.0.1:${port}/api/whiteboard/${route}?session=${session}`

    try {
      const response = await fetch(url, {
        ...options,
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      })
      assert.equal(response.status, 200)
      const value: unknown = await response.json()
      assert.ok(object(value))
      return value
    } catch {
      throw new Error(`Disposable paired client: ${route} request failed`)
    }
  }

  const stage = await read('stage', { headers: { 'x-board-stage': 'chat' } })
  assert.ok(stage.session === session && typeof stage.token === 'string' && stage.token.length > 0)
  const headers = { Authorization: `Bearer ${stage.token}`, 'Content-Type': 'application/json' }
  return {
    async send(note = nextNote): Promise<SendReceipt> {
      const request = requestId()
      const body = {
        kind: 'sketch_notify',
        request_id: request,
        include_sketch: false,
        text: note,
      }
      const row = await read('event/v2', { method: 'POST', headers, body: JSON.stringify(body) })
      assert.ok(
        row.request_id === request && row.kind === body.kind && row.include_sketch === false,
      )
      assert.ok(row.text === note && typeof row.id === 'string' && row.id.length > 0)
      return { id: row.id, request, note }
    },
    async chatItems(answers: number): Promise<unknown[]> {
      const chat = await read('chat', { headers })
      assert.ok(chat.protocol === 4 && chat.session === session)
      assert.ok(chat.answers_count === answers, 'Only explicit answers count')
      assert.ok(Array.isArray(chat.items))
      return chat.items
    },
  }
}

// Respond only to an actual listener wake, not a status or tool result echoing the note.
function answerWake(message: string, sent: SendReceipt) {
  const marker = 'Request data (JSON):\n'
  const offset = message.indexOf(marker)

  if (offset < 0) {
    return
  }

  const rows: unknown = JSON.parse(message.slice(offset + marker.length))
  assert.ok(Array.isArray(rows) && rows.length === 1 && object(rows[0]))
  const [event] = rows
  assert.equal(event.request_id, sent.request)
  assert.equal(event.id, sent.id)
  assert.equal(event.kind, 'sketch_notify')
  assert.ok(event.text === sent.note, 'The listener delivered the expected note')
  assert.equal(event.state, 'queued')
  assert.equal(event.include_sketch, false)
  assert.ok(!('sketch_hash' in event), 'Words-only listener row contains no sketch hash')
  const messageText = sent.note === queuedNote ? queuedAnswer : nextAnswer
  return { action: 'ack', event: sent.id, state: 'updated', message: messageText }
}

// The real tool path in a Pi session with a scripted host. The plan for a step may depend on
// the previous result, so it is a function of the results so far.
async function sessionJourney(
  start: string,
  plan: (results: string[]) => Record<string, string> | undefined,
  target?: BoardLink & {
    unpolled: () => SendReceipt
    confirm: (message: string, attempt: number) => Promise<void>
    checkInterruption: () => Promise<void>
    send: () => Promise<SendReceipt>
  },
) {
  invariant(start.startsWith('/start_whiteboard'), 'A journey starts a whiteboard')
  const clock = new ManualClock()
  const results: { isError: boolean; text: string }[] = []
  let sent: SendReceipt | undefined
  let arrived = gate()
  let streamError: string | undefined
  const queued = new Set<string>()
  const observed: typeof openBoardEndpoint = async (...args) => {
    const endpoint = await openBoardEndpoint(...args)
    return {
      ...endpoint,
      listen: async (cancel, consume) => {
        try {
          await endpoint.listen(cancel, (row) => {
            consume(row)

            if (object(row) && row.state === 'queued' && typeof row.id === 'string') {
              assert.ok(queued.size < 8, 'Unexpected stream backlog in disposable journey')
              queued.add(row.id)
              arrived.release()
            }
          })
        } catch (error) {
          streamError = listenerFailure(error)
          throw error
        } finally {
          if (!cancel.aborted) {
            streamError ??= 'Unexpected listener EOF'
            arrived.release()
          }
        }
      },
    }
  }

  async function deliver() {
    assert.ok(sent)
    const id = sent.id
    let timeout: NodeJS.Timeout | undefined
    const deadline = new Promise<never>((_, reject) => {
      timeout = setTimeout(
        () => reject(new Error('Timed out waiting for the sent board row')),
        15000,
      )
    })

    try {
      while (!queued.has(id)) {
        assert.equal(streamError, undefined, 'Listener failed before delivery: ' + streamError)
        await Promise.race([deadline, arrived.wait])
        arrived = gate()
      }

      await clock.tick()
      await session.waitForIdle()
    } finally {
      clearTimeout(timeout)
    }
  }

  const { session, runtime } = await captureSession(
    project,
    agent,
    [(pi) => registerWhiteboard(pi, observed, clock)],
    async (context) => {
      const last = context.messages.at(-1)

      if (last?.role === 'toolResult') {
        results.push({ isError: last.isError, text: text(last) })
      }

      // Only the request after linking uses the board.
      const asked = context.messages.some((m) => m.role === 'user' && text(m) === 'Use the board')
      const wake = sent && last?.role === 'user' ? answerWake(text(last), sent) : undefined
      const action = wake ?? (asked ? plan(results.map((r) => r.text)) : undefined)
      const call = { type: 'toolCall' as const, id: String(results.length), name: 'whiteboard' }
      return action ? [{ ...call, arguments: action }] : [{ type: 'text', text: 'Done.' }]
    },
  )
  const errors: string[] = []
  let confirmations = 0
  const ui = {
    select: async (title: string, options: string[]) => {
      if (title === 'Whiteboard') {
        return target ? 'Choose existing' : 'Start or reopen'
      }

      return options.find((option) => option.startsWith(target!.session + '  '))
    },
    confirm: async (_title: string, message: string) => {
      assert.ok(target, 'Only the picker requests confirmation')
      await target.confirm(message, confirmations)
      confirmations++
      return true
    },
    notify: (message: string, type?: string) => type === 'error' && errors.push(message),
  } as unknown as ExtensionUIContext

  try {
    await session.bindExtensions({ mode: 'tui', uiContext: ui })
    await session.prompt('Before the board')
    await session.prompt(start)
    assert.ok(!errors.length, `${start} linked`)

    if (target) {
      assert.equal(confirmations, 2, 'Stale recovery required fresh consent')
      await target.checkInterruption()
      sent = target.unpolled()
      await deliver()
    }

    await session.prompt('Use the board')
    await session.waitForIdle()

    if (target) {
      sent = await target.send()
      clock.time += 5000
      await deliver()
    }

    assert.equal(streamError, undefined, 'Active native listener must remain available')
    return { results, errors, owner: session.sessionManager.getSessionId(), sent }
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
    await session.dispose()
    await runtime.settleCredentialWrites()
  }
}

// The host's edit file, written once from the scene it read in the session.
function sessionEdit(sceneResult: string) {
  const scene = JSON.parse(sceneResult) as { base_sequence: number; scene_path: string }
  const artifact: unknown = JSON.parse(readFileSync(scene.scene_path, 'utf8'))
  assert.ok(object(artifact))
  const page = records(artifact).find((record) => record.typeName === 'page')
  const value = {
    base_sequence: scene.base_sequence,
    adds: [firstShape(page?.id)],
    updates: [],
    deletes: [],
  }
  writeFileSync(join(project, 'session-edit.json'), JSON.stringify(value), { flag: 'wx' })
  return { action: 'edit', file: 'session-edit.json' }
}

async function nativeSession() {
  let edit: Record<string, string> | undefined
  const { results } = await sessionJourney('/start_whiteboard', (done) => {
    if (done.length === 3) {
      edit = sessionEdit(done[2]!)
    }

    // The fifth step resends the identical file, as after an uncertain reply.
    const steps: (Record<string, string> | undefined)[] = [
      { action: 'status' },
      { action: 'snapshot' },
      { action: 'scene' },
      edit,
      edit,
    ]
    return steps[done.length]
  })
  assert.deepEqual(
    results.map((r) => r.isError),
    [false, true, false, false, false],
  )
  assert.equal(JSON.parse(results[0]!.text).mode, 'native')
  assert.match(results[1]!.text, /Validation failed for tool "whiteboard"/)
  assert.match(results[1]!.text, /"action": "snapshot"/)
  const [first, retry] = [JSON.parse(results[3]!.text), JSON.parse(results[4]!.text)]
  assert.deepEqual([first.code, retry.code], ['edit_written', 'edit_replayed'])
  assert.deepEqual(retry.minted, first.minted)
}

// Inspect both contenders before either can attach. Exactly one installation may succeed;
// the other must see a stale assignment, not an idempotent replay for a different owner.
async function raceFor(board: BoardLink) {
  const contenders = await Promise.all(
    ['contender-a', 'contender-b'].map(async (owner) => {
      const endpoint = await openBoardEndpoint(project, owner, undefined, board.session)
      const reply = await endpoint.run('inspect', [], signal)
      assert.equal(reply.code, 'inspected')
      assert.equal(reply.session, board.session)
      assert.equal(reply.leave, null)
      assert.equal(reply.displace, board.owner)
      assert.ok(typeof reply.revision === 'string' && /^[a-f0-9]{64}$/.test(reply.revision))
      const args = [
        '--revision',
        reply.revision,
        '--leave',
        '~',
        '--displace',
        board.owner,
        '--interrupt',
        '~',
      ]
      return { owner, endpoint, attach: () => endpoint.run('attach', args, signal) }
    }),
  )
  const results = await Promise.allSettled(contenders.map((c) => c.attach()))
  const winners = contenders.filter((_c, i) => results[i]?.status === 'fulfilled')
  assert.equal(winners.length, 1)
  const lost = results.find((r) => r.status === 'rejected')
  assert.ok(lost?.reason instanceof Error && /assignment changed/.test(lost.reason.message))
  return winners[0]!
}

async function resumeNative(native: Awaited<ReturnType<typeof nativeJourney>>) {
  const client = await pairClient(native.board.session)
  const winner = await raceFor(native.board)
  const exposed = await client.send(exposedNote)
  const oldLink = { ...native.board, owner: winner.owner }
  const poll = parsePoll(await winner.endpoint.run('poll', [], signal), oldLink)
  assert.deepEqual(
    poll.events.map((row) => row.id),
    [exposed.id],
  )
  const raced = await client.send(racedNote)
  let queued: SendReceipt | undefined

  function unpolled() {
    assert.ok(queued, 'A Send arrived after the old owner last polled')
    return queued
  }

  async function confirm(message: string, attempt: number) {
    assert.ok(message.includes(`Displace owner ${winner.owner} from board ${oldLink.session}.`))
    assert.ok(message.includes('remain in chat as interrupted, not answered or replayed'))
    assert.ok(message.includes('Unpolled requests stay queued'))
    assert.ok(!/[a-f0-9]{64}/.test(message), 'No recovery authority in the UI')
    const receivedCount = attempt === 0 ? 0 : 1
    assert.ok(
      message.includes(`1 unpolled, 1 exposed queued, ${receivedCount} received, 0 working.`),
      'Fresh delivery counts match this board',
    )

    if (attempt === 0) {

      // Change the set of exposed requests without changing the assignment, then leave one
      // newer Send unpolled. The first interrupt must not consume the stale confirmation.
      await winner.endpoint.run('ack', ['--event', exposed.id, '--state', 'received'], signal)
      const now = parsePoll(await winner.endpoint.run('poll', [], signal), oldLink)
      assert.ok(now.events.some((event) => event.id === raced.id && event.state === 'queued'))
      queued = await client.send(queuedNote)
    }
  }

  const { owner, results, sent } = await sessionJourney(
    '/start_whiteboard',
    (done) => (done.length === 1 ? { action: 'scene' } : undefined),
    {
      ...oldLink,
      unpolled,
      confirm,
      checkInterruption: async () => {
        checkInterruption(await client.chatItems(0), [exposed, raced], unpolled())
      },
      send: client.send,
    },
  )
  assert.deepEqual(
    results.map((r) => r.isError),
    [false, false, false],
    'ACK preserved request, read scene and ACK next Send',
  )
  assert.ok(sent, 'The paired client made a fresh Send after takeover')
  const items = await client.chatItems(2)
  assert.ok(chatItem(items, unpolled()).reply === queuedAnswer, 'Chat answered the waiting Send')
  assert.ok(chatItem(items, sent).reply === nextAnswer, 'Chat answered the fresh Send')
  assert.equal(JSON.parse(results[0]!.text).event, unpolled().id)
  const ack = JSON.parse(results[2]!.text)
  assert.deepEqual([ack.session, ack.owner, ack.state], [native.board.session, owner, 'updated'])
  const scene = JSON.parse(results[1]!.text)
  assert.equal(scene.session, native.board.session)
  const artifact: unknown = JSON.parse(await readFile(scene.scene_path, 'utf8'))
  assert.ok(object(artifact))
  assert.equal(hash(artifact, native.minted), native.hash, 'The drawn record survived transfer')
  await assert.rejects(native.endpoint.run('poll', [], signal), /no longer controls/)
  await assert.rejects(winner.endpoint.run('poll', [], signal), /no longer controls/)
  const endpoint = await openBoardEndpoint(project, owner, undefined, native.board.session)
  const reopened = parseLink(
    await endpoint.run('link', ['--native'], signal),
    owner,
    endpoint.binding,
  )
  assert.ok(reopened.draw === native.draw, 'The same iPad URL still opens the board')
  const status = parsePoll(await endpoint.run('poll', [], signal), reopened.link)
  assert.deepEqual(status.events, [], 'The new owner finished the paired request')
  await displaceListener(endpoint, reopened.link, client)
}

// A second CLI can authorize takeover independently while the old listener is still running.
async function displaceListener(
  endpoint: Awaited<ReturnType<typeof openBoardEndpoint>>,
  link: BoardLink,
  client: Awaited<ReturnType<typeof pairClient>>,
) {
  const received = gate()
  const stop = new AbortController()
  const cancel = AbortSignal.any([stop.signal, AbortSignal.timeout(15000)])
  const ids: string[] = []
  const closed = endpoint
    .listen(cancel, (row) => {
      const event = streamEvent(row, link)

      if (event.state === 'queued') {
        assert.ok(ids.length < 2, 'Expected only the pre-transfer request')
        ids.push(event.id)
        received.release()
      }
    })
    .then(
      () => false,
      (error: unknown) =>
        error instanceof Error && error.message.startsWith('Whiteboard listener refused'),
    )

  try {
    const sent = await client.send('Pre-transfer listener check')
    await Promise.race([received.wait, closed])
    assert.deepEqual(ids, [sent.id], 'The displaced listener was live')
    await endpoint.run('ack', ['--event', sent.id, '--state', 'received'], cancel)
    await endpoint.run(
      'ack',
      ['--event', sent.id, '--state', 'updated', '--message', 'Received before takeover.'],
      cancel,
    )
    const winner = await raceFor(link)
    assert.ok((await closed) && !cancel.aborted, 'Takeover ends the old listener, not a timeout')
    const fresh = await client.send('New owner alone')
    const status = parsePoll(await winner.endpoint.run('poll', [], signal), {
      ...link,
      owner: winner.owner,
    })
    assert.deepEqual(
      status.events.map((event) => event.id),
      [fresh.id],
    )
    assert.deepEqual(ids, [sent.id])
  } finally {
    stop.abort()
    await closed
  }
}

// The CLI owns the opaque binding format. A private but unreadable binding is not an invitation
// to create another board, convert the data or issue fresh credentials over the original file.
async function rejectMalformedBinding() {
  const endpoint = await openBoardEndpoint(project, 'invalid-binding')
  const original = Buffer.from('{truncated')
  await writeFile(endpoint.binding, original, { mode: 0o600, flag: 'wx' })
  await assert.rejects(endpoint.run('link', ['--native'], signal), BoardCommandFailed)
  assert.ok((await readFile(endpoint.binding)).equals(original), 'Binding bytes must not change')
}

try {
  await daemon('start')
  await rejectMalformedBinding()
  const native = await nativeJourney()
  await nativeSession()
  await resumeNative(native)
  console.log(
    `Disposable daemon: native board ${native.board.session} wrote, replayed, edited in place ` +
      `and refused a stale edit of ${native.minted}. The picker resumed the raced native board ` +
      'after stale recovery consent, interrupted the exposed request, preserved the unpolled ' +
      'request and answered the next Send via the same pairing; displaced bindings lost control.',
  )
} finally {

  // Even a lost start receipt can leave our isolated daemon running. Preserve the directory
  // if stopping fails rather than unlinking state beneath a still-running daemon.
  await daemon('stop')
  await rm(scratch, { recursive: true, force: true })
}

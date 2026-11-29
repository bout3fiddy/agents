import assert from 'node:assert/strict'
import type { BoardClock } from '../src/whiteboard-feed.ts'
import {
  boardProtocol,
  type BoardCommand,
  type BoardEndpoint,
  type BoardReply,
} from '../src/whiteboard-cli.ts'
import type { BoardEvent } from '../src/whiteboard-protocol.ts'

export function gate() {
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  return { release, wait }
}

export class ManualClock implements BoardClock {
  time = 10000
  delay?: number
  private callback?: () => Promise<void>
  now = () => this.time
  after(ms: number, callback: () => Promise<void>) {
    assert.equal(this.callback, undefined, 'Only one pending delivery timer per listener')
    this.delay = ms
    this.callback = callback
    return () => {
      this.callback = undefined
      this.delay = undefined
    }
  }
  tick() {
    this.time += this.delay ?? 2000

    if (!this.callback) {
      return Promise.resolve()
    }

    const callback = this.callback
    this.callback = undefined
    this.delay = undefined
    return callback()
  }
}

/** A journal row as the board stores it: an omitted include_sketch shares the sketch. */
export type BoardRow = Omit<BoardEvent, 'include_sketch'> & { include_sketch?: boolean }

const selection = ['--target', '<board-id>', '--owner', '<incoming-owner>']
const bindingArgs = ['--binding', '/private/never-in-model']
const template = (verb: string, ...args: string[]) => ['tldraw-sync', verb, ...args]
const ack = ['--event', '<event-id>', ...bindingArgs, '--state']
export const directiveArgv = {
  boards: template('session-list', '--json'),
  inspect: template('whiteboard-inspect', ...selection, '--json'),
  attach: template(
    'whiteboard-attach',
    ...selection,
    '--revision',
    '<revision>',
    '--leave',
    '<leave-or-~>',
    '--displace',
    '<displace-or-~>',
    '--interrupt',
    '<recovery-or-~>',
    '--out',
    '<new-private-file>',
    '--json',
  ),
  listen: template(
    'whiteboard-listen',
    ...bindingArgs,
    '--once',
    '--timeout-ms',
    '30000',
    '--jsonl',
  ),
  received: template('whiteboard-ack', ...ack, 'received', '--json'),
  working: template('whiteboard-ack', ...ack, 'working', '--json'),
  answer: template(
    'whiteboard-ack',
    ...ack,
    '<updated-or-failed>',
    '--message',
    '<reply>',
    '--json',
  ),
  scene: template('whiteboard-scene', ...bindingArgs, '--json'),
  edit: template('whiteboard-edit', ...bindingArgs, '--file', '<edit-file>', '--json'),
}

export class FixtureBoard {
  binding = '/private/fixture.json'
  session = 'board-1'
  events: BoardRow[] = []
  calls: { command: BoardCommand; args: string[] }[] = []
  before?: (command: BoardCommand, args: string[], signal: AbortSignal) => Promise<void>

  // The request ID the scripted edit reply names; a test sets it from the edit file it wrote.
  requestId = 'file-0000000000'
  private sequence = 0
  starts = 0
  stream?: { send: (event: BoardRow) => void; fail: () => void; signal: AbortSignal }
  corrupt: Record<string, unknown> = {}
  connected = true
  readonly guidance = 'Follow the tool-owned board workflow.'
  readonly privateArg = '/private/never-in-model'

  private async listen(owner: string, signal: AbortSignal, consume: (row: unknown) => void) {
    signal.throwIfAborted()
    assert.equal(this.stream, undefined, 'Previous listener drained before launch')
    this.starts++
    const done = gate()
    let failed = false
    const fail = () => {
      failed = true
      done.release()
    }
    const send = (event: BoardRow) => {
      if (!this.connected) {
        return
      }

      try {
        consume({ protocol: 4, session: this.session, owner, ...event, ...this.corrupt })
      } catch {
        fail()
      }
    }
    this.stream = { signal, send, fail }
    signal.addEventListener('abort', done.release, { once: true })

    try {
      this.events.forEach(send)
      await done.wait

      if (failed) {
        throw new Error(this.privateArg)
      }
    } finally {
      this.stream = undefined
      signal.removeEventListener('abort', done.release)
    }
  }

  replay() {
    this.events.forEach((row) => this.stream?.send(row))
  }
  add(id: string, text?: string, include_sketch?: boolean) {
    const request_id = '00000000-0000-4000-8000-' + String(++this.sequence).padStart(12, '0')
    this.events.push({
      id,
      kind: 'sketch_notify',
      request_id,
      ...(text === undefined ? {} : { text }),
      ...(include_sketch === undefined ? {} : { include_sketch }),
      ...(include_sketch !== false && { sketch_hash: 'source' }),
      state: 'queued',
      created_at_ms: 100,
    })
    this.stream?.send(this.events.at(-1)!)
  }
  open = async (_cwd: string, owner: string): Promise<BoardEndpoint> => ({
    binding: this.binding,
    listen: (signal, consume) => this.listen(owner, signal, consume),
    run: async (command, args, signal): Promise<BoardReply> => {
      this.calls.push({ command, args })
      await this.before?.(command, args, signal)
      const base = { protocol: boardProtocol, status: 'success', session: this.session, owner }

      if (command === 'directives') {
        return {
          ...base,
          code: 'directives',
          version: 1,
          instructions: [this.guidance],
          argv: directiveArgv,
        }
      }

      // Like the released CLI, `native` echoes the request rather than discovering the board.
      if (command === 'link') {
        return {
          ...base,
          draw_url: 'http://fixture/draw',
          stage_url: 'http://fixture/stage',
          binding_file: this.binding,
          native: args.includes('--native'),
        }
      }

      if (command === 'scene') {
        return {
          ...base,
          code: 'scene_read',
          base_sequence: this.sequence + 1,
          records_count: 2,
          scene_path: '/private/scene.json',
        }
      }

      if (command === 'edit') {
        assert.deepEqual(args.slice(0, 1), ['--file'])
        this.sequence++
        return {
          ...base,
          code: 'edit_written',
          result: 'written',
          sequence: this.sequence,
          minted: [{ placeholder: 'shape:new-first', id: 'shape:minted' + this.sequence }],
          request_id: this.requestId,
        }
      }

      if (command === 'ack') {
        const event = this.events.find((e) => e.id === args[1])
        assert.ok(event)

        if (args[3] === 'failed' || args[3] === 'updated') {
          this.events = this.events.filter((e) => e !== event)
        } else {
          event.state = args[3] as BoardEvent['state']
        }

        return base
      }

      assert.equal(command, 'poll')

      return {
        ...base,
        sketch_hash: 'source',
        agent_revision: 0,
        events: structuredClone(this.events),
      }
    },
  })
}

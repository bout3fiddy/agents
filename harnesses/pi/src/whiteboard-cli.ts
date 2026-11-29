import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, lstat, mkdir, mkdtemp, realpath, rename, rm, stat } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { parseLink } from './whiteboard-protocol.ts'
import { listenBoard } from './whiteboard-listener.ts'
import { invariant } from './invariant.ts'
import { projectRoot } from './tiger-style.ts'
import { projectTraces } from './traces.ts'

const execute = promisify(execFile)
export class MissingBoardCLI extends Error {
  constructor() {
    super('Install tldraw-sync on PATH or set PI_WHITEBOARD_BIN, then run /start_whiteboard.')
  }
}

// The one protocol this launcher speaks. tldraw-sync names the same number in
// src/shared/whiteboard.ts; the launcher, the CLI and the running daemon must all agree.
export const boardProtocol = 4

/** Three parties hold a protocol number. A mismatch names each one, so the fix is not a guess. */
export interface BoardVersions {
  requested: number
  cli?: number
  daemon?: number | 'stopped'
}

function upgradeAdvice({ requested, cli, daemon }: BoardVersions) {
  if (cli !== undefined && cli < requested) {
    return 'Upgrade tldraw-sync'
  }

  if (cli !== undefined && cli > requested) {
    return 'Update pih with `pih update`'
  }

  if (typeof daemon === 'number' && daemon !== requested) {
    return 'The daemon predates its CLI. Run `tldraw-sync stop`, which saves the board'
  }

  return 'Bring pih, tldraw-sync and its daemon to the same protocol'
}

export class BoardUpgradeRequired extends Error {
  readonly versions: BoardVersions

  constructor(versions: BoardVersions = { requested: boardProtocol }) {
    const daemon = versions.daemon === 'stopped' ? 'is not running' : 'reports'
    super(
      `Whiteboard protocol mismatch: pih requests ${versions.requested}, ` +
        `the tldraw-sync CLI supports ${versions.cli ?? 'an unknown version'}, ` +
        `the daemon ${daemon}${typeof versions.daemon === 'number' ? ' ' + versions.daemon : ''}` +
        `${versions.daemon === undefined ? ' an unknown version' : ''}. ` +
        `${upgradeAdvice(versions)}, then run /start_whiteboard.`,
    )
    this.versions = versions
  }
}
const commands = [
  'link',
  'poll',
  'ack',
  'scene',
  'edit',
  'directives',
  'session-list',
  'inspect',
  'attach',
] as const
export type BoardCommand = (typeof commands)[number]
export type BoardReply = Record<string, unknown>
export interface BoardEndpoint {
  binding: string
  listen: (signal: AbortSignal, consume: (row: unknown) => void) => Promise<void>
  run: (command: BoardCommand, args: string[], signal: AbortSignal) => Promise<BoardReply>
}

export function object(value: unknown): value is BoardReply {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function executable(name: string, cwd: string) {
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)
  const candidates = name.includes('/') ? [resolve(cwd, name)] : dirs.map((dir) => join(dir, name))

  for (const path of candidates) {
    try {
      await access(path, constants.X_OK)

      if ((await stat(path)).isFile()) {
        return path
      }
    } catch {
      // Not an executable candidate; continue the finite PATH search.
    }
  }

  return undefined
}

async function launch(root: string, cwd: string): Promise<[string, ...string[]]> {
  const override = process.env.PI_WHITEBOARD_BIN
  const bin = await executable(override || 'tldraw-sync', cwd)

  if (bin) {
    return [bin]
  }

  if (!override) {
    const main = join(dirname(root), 'tldraw-sync/src/cli/main.ts')
    const bun = await executable('bun', cwd)

    if (bun && (await stat(main).catch(() => undefined))?.isFile()) {
      return [bun, main]
    }
  }

  throw new MissingBoardCLI()
}

// The CLI default is relative to its module, not the project running pih. An opaque wrapper
// gives us no evidence of its installation root; only an explicit data directory works there.
async function boardDataDirectory(cwd: string, entryPath: string) {
  if (process.env.BOARD_DATA_DIR !== undefined) {
    return realpath(resolve(cwd, process.env.BOARD_DATA_DIR))
  }

  const entry = await realpath(entryPath)

  if (!entry.endsWith('/src/cli/main.ts')) {
    throw new Error('Cannot locate prepared whiteboard binding')
  }

  return realpath(resolve(dirname(entry), '../../data'))
}

export function boardId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{16}$/.test(value)
}

async function bindingPath(root: string, owner: string, target?: string) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(owner)) {
    throw new Error('Invalid whiteboard session owner')
  }

  const directory = join(projectTraces(root), 'harness/whiteboards')
  await mkdir(directory, { mode: 0o700, recursive: true })

  if (!(await lstat(directory)).isDirectory()) {
    throw new Error('Unsafe whiteboard directory')
  }

  if (target !== undefined && !boardId(target)) {
    throw new Error('Invalid existing whiteboard ID')
  }

  return join(directory, target ? `${owner}.${target}.json` : `${owner}.json`)
}

async function checkBinding(path: string, allowMissing: boolean) {
  if ((await realpath(dirname(path)).catch(() => undefined)) !== dirname(path)) {
    throw new Error('Unsafe whiteboard binding directory')
  }

  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (!allowMissing || error.code !== 'ENOENT') {
      throw new Error('Whiteboard binding unavailable')
    }
  })

  if (info && (!info.isFile() || info.nlink !== 1 || (info.mode & 0o777) !== 0o600)) {
    throw new Error('Unsafe whiteboard binding; expected a private regular file (0600)')
  }

  return Boolean(info)
}

// Even nested scene and edit reply fields must never expose binding credentials.
function publicField(key: string, value: unknown) {
  if (/token|credential|password|secret|authorization|binding_file/i.test(key)) {
    throw new Error('Unsafe whiteboard reply')
  }

  return value
}

function protocolNumber(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value < 10000
    ? value
    : undefined
}

// The CLI names the one protocol it speaks only in this fixed sentence. Nothing else is read
// from a failure message.
function requiredByCLI(failure: unknown) {
  const match =
    object(failure) && typeof failure.message === 'string'
      ? /^Whiteboard protocol (\d{1,4}) is required\.$/.exec(failure.message)
      : null
  return match ? protocolNumber(Number(match[1])) : undefined
}

/**
 * A CLI failure with a fixed hint. `settled` says the board certainly did not apply a native
 * edit: a conflict (exit 5) or a named rejection (exit 1). Any other edit failure may have
 * committed, so only the identical file may be sent again.
 */
export class BoardCommandFailed extends Error {
  constructor(
    message: string,
    readonly settled: boolean,
  ) {
    super(message)
  }
}

// Native edit rejections the CLI reports with exit 1 before anything is written.
const editRejections = ['request_id_reused', 'invalid_records', 'invalid_request', 'not_native']

// Scene codes a model can act on. The CLI's own message may quote drawn content, so only the
// code chooses the hint.
const hints: Record<string, string> = {
  not_native: 'This board is not native.',
  request_id_reused: 'That request_id named a different edit. Omit it or use a new one.',
  invalid_records: 'The edit records do not match the scene. Fix the file against the scene.',
  invalid_request: 'The edit file does not match the native edit schema.',
  not_running: 'No whiteboard daemon is running.',
  board_unavailable: 'The selected board is unavailable.',
  unknown_session: 'The selected board no longer exists.',
  personal_board: 'The personal board cannot be attached.',
  native_only: 'Only native boards can be attached.',
  confirmation_required: 'The assignment was not confirmed. Choose the board again.',
  binding_exists: 'The output binding already exists. Choose the board again.',
  not_authorized: 'This binding no longer controls the board.',
  stage_closed: 'Reopen the Mac stage with /start_whiteboard.',
}

function genericHint(command: BoardCommand) {
  if (command === 'link' || command === 'poll' || command === 'scene') {
    return 'Check the daemon with `tldraw-sync status`.'
  }

  return 'Check the daemon, open Mac stage and current revision.'
}

function commandFailure(command: BoardCommand, failure: unknown, exit?: unknown) {
  const code = object(failure) && failure.status === 'failure' ? failure.code : undefined
  const named = typeof code === 'string' && Object.hasOwn(hints, code) ? hints[code] : undefined

  if (command === 'attach') {
    if (code === 'event_in_flight') {
      return new AttachDeliveryInFlight(
        'Finish the outstanding delivery in its owning session. Neither board moved.',
      )
    }

    if (code === 'assignment_changed') {
      return new AttachNeedsInspection('The whiteboard assignment changed.')
    }

    if (code === 'binding_install_failed') {
      return uncertainAttach()
    }

    if (!named) {
      return uncertainAttach()
    }
  }

  if (command !== 'edit') {
    return new BoardCommandFailed(
      `Whiteboard ${command} failed. ${named || genericHint(command)}`,
      true,
    )
  }

  if (code !== undefined && exit === 5) {
    return new BoardCommandFailed(
      'Whiteboard edit conflicts with the board. Read the scene again and write a new edit ' +
        'on it; never resend this one.',
      true,
    )
  }

  if (exit === 1 && typeof code === 'string' && editRejections.includes(code)) {
    invariant(named !== undefined, 'Every edit rejection has a fixed hint')
    return new BoardCommandFailed(`Whiteboard edit rejected. ${named}`, true)
  }

  return new BoardCommandFailed(
    'Whiteboard edit outcome is unknown. Resend the identical file unchanged, or read the ' +
      'scene before writing another edit.',
    false,
  )
}

export class AttachNeedsInspection extends Error {}
export class AttachDeliveryInFlight extends AttachNeedsInspection {}
class AmbiguousAttachment extends AttachNeedsInspection {}

function uncertainAttach() {
  return new AmbiguousAttachment(
    'The assignment may have changed without a usable binding. Choose the same board to recover.',
  )
}

// Never overwrite a binding used by an endpoint for a different board. Each selected board has
// its own stable restore path; every attempt gets a new, nonexisting output in a private directory.
async function installAttached(
  binding: string,
  target: string,
  invoke: (out: string) => Promise<BoardReply>,
  signal: AbortSignal,
) {
  await checkBinding(binding, true)
  const directory = await mkdtemp(join(dirname(binding), '.attach-'))
  const out = join(directory, 'binding.json')

  try {
    const reply = await invoke(out)

    if (reply.code !== 'attached' || reply.session !== target || Object.keys(reply).length !== 3) {
      throw uncertainAttach()
    }

    try {
      await checkBinding(out, false)
      signal.throwIfAborted()
      await rename(out, binding)
    } catch {
      throw uncertainAttach()
    }

    return reply
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

// Replies that name artifacts must never carry binding credentials.
const guardedReplies: BoardCommand[] = ['scene', 'edit']

// Never attach stdout, stderr, argv or the underlying execFile error to a model-visible error.
export async function openBoardEndpoint(
  cwd: string,
  owner: string,
  requested = boardProtocol,
  target?: string,
): Promise<BoardEndpoint> {
  const root = await realpath(await projectRoot(cwd))
  const [bin, ...prefix] = await launch(root, cwd)
  const binding = await bindingPath(root, owner, target)

  // `status` needs no binding and changes nothing. It is asked only after a mismatch.
  async function daemonProtocol(signal: AbortSignal): Promise<BoardVersions['daemon']> {
    const options = { cwd, signal, timeout: 3000, maxBuffer: 65536, encoding: 'utf8' as const }
    let reply: unknown

    try {
      reply = JSON.parse((await execute(bin, [...prefix, 'status', '--json'], options)).stdout)
    } catch (error) {
      signal.throwIfAborted()

      try {
        reply = JSON.parse(object(error) ? String(error.stdout) : '')
      } catch {
        return undefined
      }
    }

    if (object(reply) && reply.status === 'failure' && reply.code === 'not_running') {
      return 'stopped'
    }

    return object(reply) && reply.status === 'success' ? protocolNumber(reply.protocol) : undefined
  }

  async function mismatch(cli: number | undefined, signal: AbortSignal) {
    return new BoardUpgradeRequired({ requested, cli, daemon: await daemonProtocol(signal) })
  }

  async function invoke(command: BoardCommand, argv: string[], signal: AbortSignal) {
    const link = command === 'link'
    const verb = command === 'session-list' ? command : 'whiteboard-' + command

    const options = {
      cwd,
      signal,
      timeout: command === 'poll' ? 1500 : 15000,
      maxBuffer: (command === 'poll' ? 2 : 1) * 1024 * 1024,
      killSignal: 'SIGKILL' as const,
      encoding: 'utf8' as const,
    }
    let response: unknown

    try {
      const { stdout } = await execute(bin, [...prefix, verb, ...argv, '--json'], options)
      response = JSON.parse(stdout, guardedReplies.includes(command) ? publicField : undefined)
    } catch (error) {
      signal.throwIfAborted()

      if (object(error) && error.code === 'ENOENT') {
        throw new MissingBoardCLI()
      }

      if (object(error) && typeof error.stdout === 'string') {
        try {
          response = JSON.parse(error.stdout)
        } catch {
          // Never expose malformed stdout (it may contain private credentials).
        }
      }

      if (object(response) && response.code === 'upgrade_required') {
        throw await mismatch(requiredByCLI(response), signal)
      }

      throw commandFailure(command, response, object(error) ? error.code : undefined)
    }

    if (!object(response) || response.status !== 'success') {
      throw commandFailure(command, response)
    }

    if ((link || command === 'poll') && response.protocol !== requested) {
      throw await mismatch(protocolNumber(response.protocol), signal)
    }

    return response
  }

  async function refresh(prior: string, signal: AbortSignal) {
    await checkBinding(prior, false)
    const directory = await mkdtemp(join(dirname(binding), '.refresh-'))
    const out = join(directory, 'binding.json')

    try {
      const args = [
        '--owner',
        owner,
        '--binding',
        prior,
        '--out',
        out,
        '--protocol',
        String(requested),
        '--native',
      ]
      const reply = await invoke('link', args, signal)
      const { link } = parseLink(reply, owner, out)

      if (target && link.session !== target) {
        throw new Error('Reopened whiteboard did not match the recorded board')
      }

      await checkBinding(out, false)
      signal.throwIfAborted()
      await rename(out, binding)
      return { ...reply, binding_file: binding }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }

  return {
    binding,
    async listen(signal, consume) {
      await checkBinding(binding, false)
      return listenBoard(bin, prefix, cwd, binding, signal, consume)
    },
    async run(command, args, signal) {
      if (!commands.includes(command)) {
        throw new Error('Unsupported whiteboard command')
      }

      if (command === 'session-list' || command === 'directives') {
        return invoke(command, [], signal)
      }

      if (command === 'inspect' || command === 'attach') {
        invariant(boardId(target), 'Inspection and attach require one selected target')
        const argv = ['--owner', owner, '--target', target]

        if (command === 'inspect') {
          const reply = await invoke(command, argv, signal)

          // The CLI's human-readable instructions can repeat the private recovery value.
          delete reply.message
          return reply
        }

        const [
          revisionKey,
          revision,
          leaveKey,
          leave,
          displaceKey,
          displace,
          interruptKey,
          recovery,
        ] = args

        if (
          args.length !== 8 ||
          revisionKey !== '--revision' ||
          !/^[a-f0-9]{64}$/.test(revision ?? '') ||
          leaveKey !== '--leave' ||
          (leave !== '~' && !boardId(leave)) ||
          displaceKey !== '--displace' ||
          (displace !== '~' && !/^[a-zA-Z0-9_-]{1,128}$/.test(displace ?? '')) ||
          interruptKey !== '--interrupt' ||
          (recovery !== '~' && !/^[a-f0-9]{64}$/.test(recovery ?? ''))
        ) {
          throw new Error('Invalid scoped whiteboard attachment')
        }

        try {
          return await installAttached(
            binding,
            target,
            (out) => invoke(command, [...argv, ...args, '--out', out], signal),
            signal,
          )
        } catch (error) {
          if (!(error instanceof AmbiguousAttachment)) {
            throw error
          }

          signal.throwIfAborted()

          try {
            const boardData = await boardDataDirectory(cwd, prefix[0] ?? bin)
            await refresh(join(boardData, 'bindings', revision + '.json'), signal)
            return { status: 'success', code: 'attached', session: target }
          } catch {
            signal.throwIfAborted()
            throw error
          }
        }
      }

      const link = command === 'link'

      if (link) {
        invariant(args.length === 1 && args[0] === '--native', 'Only native links may be opened')
      }

      const exists = await checkBinding(binding, link && !target)

      if (link && exists) {
        return refresh(binding, signal)
      }

      const argv = link ? ['--owner', owner, '--out', binding] : ['--binding', binding]

      if (link || command === 'poll') {
        argv.push('--protocol', String(requested))
      }

      const reply = await invoke(command, [...argv, ...args], signal)

      if (link) {
        await checkBinding(binding, false)
      }

      return reply
    },
  }
}

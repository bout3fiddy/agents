import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import {
  AttachNeedsInspection,
  boardId,
  object,
  type BoardReply,
  type openBoardEndpoint,
} from './whiteboard-cli.ts'

function invalid(): never {
  throw new Error('Invalid existing whiteboard response')
}

function boardOptions(reply: BoardReply) {
  if (reply.code !== 'sessions' || !Array.isArray(reply.sessions) || reply.sessions.length > 64) {
    return invalid()
  }

  const options = new Map<string, string>()
  const ids = new Set<string>()

  for (const row of reply.sessions) {
    if (!object(row)) {
      return invalid()
    }

    if (row.id === 'default') {
      continue
    }

    if (
      !boardId(row.id) ||
      ids.has(row.id) ||
      (row.name !== null && typeof row.name !== 'string')
    ) {
      return invalid()
    }

    // Names are untrusted terminal text, not identifiers. Drop controls (including bidi overrides)
    // and show the complete ID first even on a narrow terminal. Never present the stage URL.
    const name =
      row.name
        ?.slice(0, 128)
        .replace(/[\p{C}\p{Z}]/gu, ' ')
        .trim() || 'Unnamed board'
    ids.add(row.id)
    options.set(`${row.id}  ${name}`, row.id)
  }

  return options
}

function inspection(data: BoardReply, target: string) {
  if (
    data.code !== 'inspected' ||
    data.session !== target ||
    typeof data.revision !== 'string' ||
    !/^[0-9a-f]{64}$/.test(data.revision) ||
    (data.leave !== null && !boardId(data.leave)) ||
    (data.displace !== null &&
      (typeof data.displace !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(data.displace)))
  ) {
    return invalid()
  }

  const args = ['--revision', data.revision]
  const consequences: string[] = []

  if (data.leave !== null) {
    args.push('--leave', data.leave)
    consequences.push(`Leave board ${data.leave}.`)
  }

  if (data.displace !== null) {
    args.push('--displace', data.displace)
    consequences.push(`Displace owner ${data.displace} from board ${target}.`)
  }

  return { args, consequences }
}

export async function pickExisting(
  ctx: ExtensionContext,
  open: typeof openBoardEndpoint,
  owner: string,
  signal: AbortSignal,
  pauseListener: () => (() => void) | undefined,
) {
  function current() {
    signal.throwIfAborted()

    if (owner !== ctx.sessionManager.getSessionId()) {
      throw new Error('Whiteboard session changed')
    }
  }

  const registry = await open(ctx.cwd, owner)
  current()
  const options = boardOptions(await registry.run('session-list', [], signal))
  current()

  if (!options.size) {
    ctx.ui.notify('No existing shared boards. Use Start or reopen to open a board.', 'info')
    return
  }

  const selected = await ctx.ui.select('Choose an existing native board', [...options.keys()], {
    signal,
  })
  current()
  const target = selected && options.get(selected)

  if (!target) {
    return
  }

  const endpoint = await open(ctx.cwd, owner, undefined, target)

  // A stale or missing receipt permits one new inspection, never a replay of old authority.
  for (let attempt = 0; attempt < 2; attempt++) {
    current()
    const { args, consequences } = inspection(await endpoint.run('inspect', [], signal), target)
    current()

    if (
      consequences.length &&
      !(await ctx.ui.confirm(`Attach board ${target}?`, consequences.join('\n'), { signal }))
    ) {
      return
    }

    current()
    const resume = pauseListener()

    try {
      await endpoint.run('attach', args, signal)
      current()
      return { endpoint, link: { owner, session: target, mode: 'native' as const } }
    } catch (error) {
      if (!(error instanceof AttachNeedsInspection) || attempt > 0) {
        throw error
      }

      current()
      ctx.ui.notify(`${error.message} Inspecting the same board again.`, 'warning')
    } finally {
      resume?.()
    }
  }
}

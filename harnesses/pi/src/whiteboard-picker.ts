import { boardInstructions } from './whiteboard-directives.ts'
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

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

// A partial or malformed summary grants no authority.
function deliveries(data: BoardReply, target: string, leave: string | null) {
  const { deliveries: rows, recovery, interrupted } = data
  const sessions = leave === null ? [target] : [target, leave]

  if (
    !Array.isArray(interrupted) ||
    interrupted.length > 128 ||
    !Array.isArray(rows) ||
    rows.length !== sessions.length ||
    leave === target ||
    (recovery !== null && (typeof recovery !== 'string' || !/^[a-f0-9]{64}$/.test(recovery)))
  ) {
    return invalid()
  }

  const summary: string[] = []
  const exposed = new Map<string, number>()

  for (const [index, session] of sessions.entries()) {
    const row: unknown = rows[index]

    if (
      !object(row) ||
      row.session !== session ||
      !count(row.unpolled) ||
      !count(row.queued) ||
      !count(row.received) ||
      !count(row.working)
    ) {
      return invalid()
    }

    exposed.set(`${session}/queued`, row.queued)
    exposed.set(`${session}/received`, row.received)
    exposed.set(`${session}/working`, row.working)

    summary.push(
      `Board ${session}: ${row.unpolled} unpolled, ${row.queued} exposed queued, ` +
        `${row.received} received, ${row.working} working.`,
    )
  }

  const ids = new Set<string>()

  for (const entry of interrupted) {
    if (
      !object(entry) ||
      !boardId(entry.session) ||
      Object.keys(entry).length !== 3 ||
      typeof entry.id !== 'string' ||
      !/^[0-9a-f-]{36}$/.test(entry.id) ||
      typeof entry.state !== 'string'
    ) {
      return invalid()
    }

    const key = `${entry.session}/${entry.state}`
    const id = `${entry.session}/${entry.id}`
    const remaining = exposed.get(key)

    if (!remaining || ids.has(id)) {
      return invalid()
    }

    exposed.set(key, remaining - 1)
    ids.add(id)
    summary.push(`Interrupt ${entry.id} (${entry.state}) on board ${entry.session}.`)
  }

  if ((recovery !== null) !== ids.size > 0 || [...exposed.values()].some((n) => n !== 0)) {
    return invalid()
  }

  return { recovery, summary }
}

function inspection(data: BoardReply, target: string) {
  if (
    data.code !== 'inspected' ||
    data.workflow_version !== 1 ||
    data.session !== target ||
    typeof data.revision !== 'string' ||
    !/^[0-9a-f]{64}$/.test(data.revision) ||
    (data.leave !== null && !boardId(data.leave)) ||
    (data.displace !== null &&
      (typeof data.displace !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(data.displace)))
  ) {
    return invalid()
  }

  const args = [
    '--revision',
    data.revision,
    '--leave',
    data.leave ?? '~',
    '--displace',
    data.displace ?? '~',
  ]
  const consequences: string[] = []

  if (data.leave !== null) {
    consequences.push(`Leave board ${data.leave}.`)
  }

  if (data.displace !== null) {
    consequences.push(`Displace owner ${data.displace} from board ${target}.`)
  }

  const delivery = deliveries(data, target, data.leave)

  if (delivery.recovery) {
    consequences.push(
      ...delivery.summary,
      'Exposed requests will remain in chat as interrupted, not answered or replayed.',
      'Unpolled requests stay queued. Cancel to let the owning session finish instead.',
    )
  }

  return { args, consequences, delivery }
}

export async function pickExisting(
  ctx: ExtensionContext,
  open: typeof openBoardEndpoint,
  owner: string,
  signal: AbortSignal,
  pauseListener: () => Promise<() => void> | undefined,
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

  const instructions = await boardInstructions(endpoint, signal)

  // A stale or missing receipt permits one new inspection, never a replay of old authority.
  for (let attempt = 0; attempt < 2; attempt++) {
    current()
    const { args, consequences, delivery } = inspection(
      await endpoint.run('inspect', [], signal),
      target,
    )
    current()

    const title = delivery.recovery
      ? `Interrupt deliveries and attach board ${target}?`
      : `Attach board ${target}?`

    if (attempt > 0 && !consequences.length) {
      consequences.push(`Attach to the freshly inspected board ${target}.`)
    }

    if (
      consequences.length &&
      !(await ctx.ui.confirm(title, consequences.join('\n'), { signal }))
    ) {
      return
    }

    current()

    args.push('--interrupt', delivery.recovery ?? '~')

    const resume = await pauseListener()

    try {
      current()
      await endpoint.run('attach', args, signal)
      current()
      return { endpoint, instructions, link: { owner, session: target, mode: 'native' as const } }
    } catch (error) {
      resume?.()

      if (!(error instanceof AttachNeedsInspection) || attempt > 0) {
        throw error
      }

      current()
      ctx.ui.notify(`${error.message} Inspecting the same board again.`, 'warning')
    }
  }
}

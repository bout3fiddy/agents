import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { exactCheckout, knownCheckouts, type KnownCheckout } from './handoff-known.ts'
import { gitWorktreeRoot } from './tiger-style.ts'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { buildMessage, disposition } from './handoff-disposition.ts'
import { DeliveryLedger, liveSession } from './delivery.ts'
import { structuredResult } from './file-tools.ts'
import { capturePiHost, installPath } from './pi-host.ts'
import { HandoffStore, identity } from './handoff-store.ts'
import { evidenceLines, triageContent, triageOffers, type Obligation } from './handoff-triage.ts'
import { registerProjects } from './handoff-projects.ts'
import { IncomingConversation, registerInbox } from './handoff-inbox.ts'
import type { Launcher } from './job-runner.ts'
import { installedReceiver, Receiver } from './handoff-receiver.ts'
import type { HandleRequest } from './handoff-session.ts'
import { plain, SidebarModel, type SidebarEntry, type Tone } from './sidebar-model.ts'
import { projectResultType, type ProjectResultDetails } from './sidebar-notices.ts'

export type HandoffOptions = {
  agentDir: string
  wrapper?: string
  handle?: HandleRequest
  launch?: Launcher
  tickMs?: number
}
const outputSchema = Type.Object({}, { additionalProperties: true })

function launchOrigin(launched: string, agentDir: string) {
  const mail = HandoffStore.open(agentDir)

  try {

    // A pre-existing explicit address for this exact directory takes precedence over a parent.
    const local = mail?.local(launched)

    if (local && !local.name.startsWith('~')) {
      return { root: local.root, identity: local.identity }
    }
  } finally {
    mail?.close()
  }

  const top = gitWorktreeRoot(launched)
  const root = top ? realpathSync(top) : launched

  // Git configuration can point core.worktree elsewhere. Never advertise a different tree.
  if (launched !== root && !launched.startsWith(root + sep)) {
    throw new Error('The launch directory does not belong to the reported Git checkout')
  }

  // Check only ancestors of the launch directory. A nested .git marker cannot nominate its
  // parent as a project. Do not enumerate siblings, sessions, or any directory contents.
  let parent = launched

  for (let depth = 0; parent !== root; depth++) {
    if (depth >= 64 || lstatSync(join(parent, '.git'), { throwIfNoEntry: false })) {
      throw new Error('Cannot verify the enclosing checkout of this launch directory')
    }

    parent = dirname(parent)
  }

  const candidate = top && exactCheckout(root, realpathSync(agentDir))

  if (candidate) {
    remember(agentDir, [candidate])
    return candidate
  }

  return { root, identity: identity(root) }
}

function remember(agentDir: string, roots: KnownCheckout[]) {
  if (!roots.length) {
    return
  }

  const mail = HandoffStore.open(agentDir, true)!

  try {
    mail.remember(roots)
  } finally {
    mail.close()
  }
}

/**
 * The current run: a peer disposition, a triage of a build that ended without a job, and whether
 * a local user started it. Only a user turn may send a build after such an ending.
 */
export type BuildTurn = {
  request?: { id: string; revision: number }
  triage?: { id: string }
  autonomous?: boolean
}

// A triage turn reads, asks its destination one question or escalates. Nothing else.
const triageTools = new Set([
  'codemode',
  'project_status',
  'project_list',
  'project_send',
  'project_escalate',
  'job_status',
  'project_read',
  'project_search',
  'read',
  'grep',
  'find',
  'ls',
])
const unanswered = 'The source turn recorded no diagnostic question or escalation.'

type Outgoing = ReturnType<HandoffStore['outgoing']>[number]

/** One request this conversation sent, as its own receipt shows it. Never the peer's job. */
function outgoingEntry(request: Outgoing): SidebarEntry {
  const offline = request.receiver === 'offline'
  const words: Record<string, [string, Tone]> = {
    queued: [offline ? 'Queued · destination offline' : 'Queued', 'waiting'],
    pending: ['Waiting for the destination to decide', 'waiting'],
    admitted: ['Admitted · starting', 'working'],
    observing: ['Destination is observing existing work', 'working'],
    handling: ['Being handled', 'working'],
    job: [`Destination job ${request.job ?? ''} running`.replace('  ', ' '), 'working'],
    waiting: ['Destination needs a decision', 'attention'],
    done: ['Replied', 'done'],
    failed: ['Could not finish', 'failed'],
    interrupted: ['Interrupted · destination offline', 'failed'],
  }
  const owner = request.escalatedTo
  const triage: Record<string, [string, Tone]> = {
    pending: ['Ended without a destination job · returned here', 'attention'],
    woken: ['Ended without a destination job · diagnosing', 'attention'],
    closed: [owner ? `Ended without a job · escalated to ${owner}` : 'Diagnostic sent', 'failed'],
  }
  const [state, tone]: [string, Tone] = (request.triage && triage[request.triage]) ||
    words[request.state] || [request.state, 'unknown']
  const brief = plain(request.brief, 400)
  return {
    key: `outgoing:${request.id}`,
    project: `to ${request.destination}`,

    // The destination names the row, so similar briefs to different projects stay distinct.
    title: `${request.intent === 'build' ? 'Build' : 'Ask'} ${request.destination}: ${brief}`,
    state,
    tone,
    ...(request.state === 'waiting' && {
      action: `Answer in the ${request.destination} conversation`,
    }),
    detail: [`Request: ${brief}`, request.reply ? `Reply: ${request.reply}` : 'No reply yet.'],
    meta: [
      `Destination receiver: ${request.receiver}`,
      request.job
        ? `Destination job: ${request.job} (its details stay private to ${request.destination})`
        : '',
      `Request reference: ${request.id.slice(0, 8)}`,
    ],

    // Stable across refreshes: newest first comes from the query order.
    at: 0,
  }
}

export function registerHandoffs(
  pi: ExtensionAPI,
  options?: HandoffOptions,
  turn: BuildTurn = {},
  board = new SidebarModel(),
) {
  const agentDir = options?.agentDir ?? dirname(installPath())
  const startReceiver = installedReceiver(options?.wrapper)
  let origin: KnownCheckout | undefined
  let receiver: Receiver | undefined
  let inbox: IncomingConversation | undefined
  let timer: NodeJS.Timeout | undefined
  const ledger = new DeliveryLedger()
  pi.on('before_agent_start', (event, ctx) => {
    const custom = event.messageType === 'custom' ? event.message : undefined
    const details = custom?.details as ProjectResultDetails | undefined
    turn.request =
      custom?.customType === buildMessage
        ? (custom.details as { id: string; revision: number })
        : undefined
    turn.autonomous = event.messageType !== 'user'
    turn.triage = undefined
    const session = liveSession(ctx)

    // The obligation is woken by the start of its own turn, never by the offer.
    if (custom?.customType === projectResultType && details?.triage && receiver && session) {
      turn.triage = receiver.mail.wake(receiver.name, session, details.id)
        ? { id: details.id }
        : undefined
    }
  })

  // A triage left woken is escalated by the next idle tick, here or after a restart.
  pi.on('agent_settled', () => {
    turn.request = undefined
    turn.triage = undefined
    turn.autonomous = undefined
  })
  pi.on('tool_call', (event) => {
    if (turn.request && !['codemode', 'project_dispose'].includes(event.toolName)) {
      return { block: true, reason: 'Peer disposition cannot act on this checkout or another job.' }
    }

    if (turn.triage && !triageTools.has(event.toolName)) {
      return {
        block: true,
        reason:
          'A triage turn may read, ask its destination one question or escalate. Local or ' +
          'peer work needs a new user request.',
      }
    }

    if (
      [
        'project_list',
        'project_send',
        'project_status',
        'project_escalate',
        'project_incoming',
        'project_dispose',
      ].includes(event.toolName) &&
      !event.parentToolCallId
    ) {
      return { block: true, reason: 'Call project handoff tools in codemode.' }
    }

    return undefined
  })
  const requireHost = () => {
    if (process.env.PI_HARNESS_WORKER || (!options && !capturePiHost().wrapper)) {
      throw new Error('Project discovery is unavailable outside an installed pih host')
    }
  }
  const sourceRoot = () => {
    requireHost()

    if (!origin || origin.identity !== identity(origin.root)) {
      throw new Error('Handoffs require the originating interactive pih checkout')
    }

    return origin.root
  }
  const discover = () => {
    const root = sourceRoot()
    remember(agentDir, knownCheckouts(agentDir))
    return HandoffStore.discover(root, agentDir)
  }
  const current = (cwd: string) => {
    if (receiver && receiver.mail.local(cwd)?.name !== receiver.name) {
      void detach()
    }

    receiver ??= connect(cwd)

    if (!receiver) {
      throw new Error('This source is not a known project checkout.')
    }

    return receiver
  }
  const currentInbox = (ctx: ExtensionContext) => {
    if (!inbox || inbox.root !== sourceRoot() || inbox.session !== liveSession(ctx)) {
      throw new Error('No incoming work at this interactive checkout')
    }

    return inbox
  }
  registerInbox(pi, currentInbox)
  pi.registerTool({
    name: 'project_dispose',
    label: 'Decide pending peer build',
    outputSchema,
    description: 'During the selected conversation’s request turn, decide only that build.',
    parameters: Type.Object({ decision: disposition }, { additionalProperties: false }),
    async execute(_id, { decision }, _signal, _update, ctx) {
      const request = turn.request

      if (!request) {
        throw new Error('Only the pending peer build turn may decide')
      }

      return structuredResult(currentInbox(ctx).dispose(request.id, request.revision, decision))
    },
  })
  pi.on('input', (event, ctx) => {
    if (event.source === 'interactive' && inbox && inbox.session === liveSession(ctx)) {
      inbox.note(event.text)
    }
  })
  pi.registerTool({
    name: 'project_list',
    label: 'Discover known projects',
    outputSchema,
    description:
      'Read known pih projects and receiver presence, even from a disconnected source (null). ' +
      'Use addresses to distinguish ambiguous names. Never starts a receiver.',
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute() {
      return structuredResult(discover())
    },
  })
  pi.registerTool({
    name: 'project_send',
    label: 'Send one project request',
    outputSchema,
    description:
      'Send directly by known project name or explicit alias, without a setup or lookup step. ' +
      'Use discuss for advice; ' +
      'build only for local user-authorized implementation. Reuse the key for the identical send.',
    parameters: Type.Object(
      {
        destination: Type.String({ minLength: 1, maxLength: 255 }),
        key: Type.String({ maxLength: 80 }),
        intent: Type.Union([Type.Literal('discuss'), Type.Literal('build')]),
        brief: Type.String({ minLength: 1, maxLength: 8000 }),
        priorId: Type.Optional(
          Type.String({
            minLength: 36,
            maxLength: 36,
            description:
              'When responding to an earlier request FROM this destination, link its ID ' +
              'to show this follow-up in the originating conversation.',
          }),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_id, args, _signal, _update, ctx) {
      const source = sourceRoot()
      remember(agentDir, knownCheckouts(agentDir))
      const { mail, root } = current(source)
      const id = mail.send(
        root,
        ctx.sessionManager.getSessionId(),
        args.destination,
        args.key,
        args.intent,
        args.brief,
        startReceiver,
        args.priorId,
        { autonomous: turn.autonomous, triage: turn.triage?.id },
      )
      return structuredResult(mail.observe(root, id))
    },
  })
  pi.registerTool({
    name: 'project_escalate',
    label: 'Escalate a build that ended without a job',
    outputSchema,
    description:
      'For a build this conversation sent that ended without a destination job: record who ' +
      'must act, the evidenced blocker and the next authorized step. Never resends.',
    parameters: Type.Object(
      {
        id: Type.String({ minLength: 36, maxLength: 36 }),
        owner: Type.Union([
          Type.Literal('user'),
          Type.Literal('destination'),
          Type.Literal('source'),
        ]),
        blocker: Type.String({ minLength: 1, maxLength: 600 }),
        next: Type.String({ minLength: 1, maxLength: 400 }),
      },
      { additionalProperties: false },
    ),
    async execute(_id, args, _signal, _update, ctx) {
      const { mail, root, name } = current(sourceRoot())
      const resolution = {
        kind: 'escalated' as const,
        owner: args.owner,
        blocker: args.blocker,
        next: args.next,
      }

      if (!mail.resolveTriage(name, ctx.sessionManager.getSessionId(), args.id, resolution)) {
        throw new Error('No open build triage for that request in this conversation')
      }

      return structuredResult(mail.observe(root, args.id))
    },
  })
  pi.registerTool({
    name: 'project_status',
    label: 'Read project reply',
    outputSchema,
    description: 'Read one durable request from this source checkout. Never launches or retries.',
    parameters: Type.Object(
      { id: Type.String({ maxLength: 36 }) },
      { additionalProperties: false },
    ),
    async execute(_id, { id }) {
      const { mail, root } = current(sourceRoot())
      return structuredResult(mail.observe(root, id))
    },
  })

  /** One visible, evidenced escalation. Recorded first, so a crash cannot repeat a wake. */
  function escalate(host: Receiver, session: string, o: Obligation, reason: string) {
    const resolution = { kind: 'host-escalation' as const, owner: 'user' as const, reason }

    if (!host.mail.resolveTriage(host.name, session, o.request, resolution)) {
      return
    }

    const status = host.mail.observe(host.root, o.request)
    const evidence = evidenceLines(o)
    pi.sendMessage(
      {
        customType: projectResultType,
        display: true,
        details: {
          id: o.request,
          destination: status.destination,
          state: status.state,
          receiver: status.receiver,
          escalation: reason,
          evidence,
        } satisfies ProjectResultDetails,
        content: [
          `Host escalation: build request ${o.request} to ${status.destination} ended ` +
            'without a destination job. The request is terminal; your goal is unresolved.',
          reason,
          ...evidence.map((line) => `- ${line}`),
          'Owner: you. Nothing was resent. Next: open pih at the destination to inspect its ' +
            'setup, or ask for a changed request.',
        ].join('\n'),
      },
      { triggerTurn: false },
    )
  }

  /** Offer one triage turn, or escalate one that started without action. True when it acted. */
  function triage(session: string, host: Receiver, now: number) {
    for (const o of host.mail.obligations(host.name, session)) {
      if (turn.triage?.id === o.request) {
        continue
      }

      if (o.state === 'woken') {
        escalate(host, session, o, unanswered)
        return true
      }

      if (o.offers >= triageOffers) {
        escalate(host, session, o, `The triage turn did not start after ${triageOffers} offers.`)
        return true
      }

      const key = `triage:${o.request}`

      // Another host of this conversation may have offered or started it since the read.
      if (!ledger.dueWhileIdle(key, now) || !host.mail.offerTriage(host.name, session, o.request)) {
        continue
      }

      ledger.offer(key, now)
      const status = host.mail.observe(host.root, o.request)
      const content = triageContent({
        id: o.request,
        destination: status.destination,
        receiver: status.receiver,
        evidence: evidenceLines(o),
        peer: o.peer,
      })
      const details: ProjectResultDetails = {
        id: o.request,
        destination: status.destination,
        state: status.state,
        receiver: status.receiver,
        triage: true,
        evidence: evidenceLines(o),
      }
      pi.sendMessage(
        { customType: projectResultType, display: true, details, content },
        { triggerTurn: true },
      )
      return true
    }

    return false
  }

  function notify(ctx: ExtensionContext, session: string, host: Receiver) {
    if (!ctx.isIdle()) {
      return
    }

    const rows = host.mail.recent(host.name, session, startReceiver)

    if (triage(session, host, Date.now())) {
      return
    }

    if (!rows.length) {
      return
    }

    const delivered = new Set(
      ctx.sessionManager
        .getEntries()
        .flatMap((e) =>
          e.type === 'custom_message' && e.customType === projectResultType
            ? [(e.details as { id: string }).id]
            : [],
        ),
    )
    const now = Date.now()

    for (const row of rows) {
      if (delivered.has(row.id)) {
        host.mail.acknowledge(host.name, session, row.id)
        ledger.acknowledge(row.id)
      }
    }

    // A build that ended without a job is delivered as its triage, never as a plain reply.
    const next = rows.find((r) => !r.owed && !delivered.has(r.id) && ledger.dueWhileIdle(r.id, now))

    if (next) {
      ledger.offer(next.id, now)
      let reply: ReturnType<HandoffStore['observe']> | undefined

      try {
        reply = host.mail.observe(host.root, next.id)
      } catch {

        // Display words only. Delivery must not depend on them; the card then says less.
        reply = undefined
      }

      pi.sendMessage(
        {
          customType: projectResultType,
          display: true,

          // The terminal card reads these; the model reads the content and uses project_status.
          details: {
            id: next.id,
            ...(reply && {
              destination: reply.destination,
              ...(reply.recoveryOf && { recoveryOf: reply.recoveryOf }),
              state: reply.state,
              receiver: reply.receiver,
              ...(reply.job && { job: reply.job }),
              ...(reply.reply && { reply: reply.reply.slice(0, 2000) }),
            }),
          },
          content: [
            `Project request ${next.id} settled.`,
            reply?.recoveryOf &&
              `Linked outcome for ${reply.recoveryOf}; its original reply is unchanged.`,
            'Use project_status and report the result.',
          ]
            .filter(Boolean)
            .join(' '),
        },
        { triggerTurn: true },
      )
    }
  }

  function publishOutgoing(session: string, host: Receiver) {

    // A discussion that was answered is only a reply: it lives in Notifications, not Workers.
    const rows = host.mail.outgoing(host.name, session)
    const work = rows.filter((row) => row.intent === 'build' || row.state !== 'done')
    board.setWorkers('outgoing', work.map(outgoingEntry))
  }

  const detach = () => {
    const previous = receiver
    inbox?.close()
    inbox = undefined
    receiver = undefined
    board.setWorkers('outgoing', [])
    return previous?.close(startReceiver).catch(() => {
      console.error(
        'Project receiver could not release its lease cleanly; it expires automatically.',
      )
    })
  }
  const close = () => {
    origin = undefined
    clearInterval(timer)
    return detach()
  }
  const connect = (root: string) => {
    const mail = HandoffStore.open(agentDir)

    if (!mail) {
      return undefined
    }

    try {
      const p = mail.local(root)

      if (p) {
        return new Receiver(mail, p.root, p.name, randomUUID(), options?.handle)
      }

      mail.close()
      return undefined
    } catch (error) {
      mail.close()
      throw error
    }
  }
  registerProjects(
    pi,
    requireHost,
    (root) => {
      if (root !== sourceRoot()) {
        return
      }

      const host = current(root)
      host.mail.heartbeat(host.root, host.token, false, host.name)
    },
    discover,
    agentDir,
  )
  pi.on('session_shutdown', close)
  pi.on('session_start', async (_event, ctx) => {
    await close()

    if (
      ctx.mode !== 'tui' ||
      !ctx.hasUI ||
      process.env.PI_HARNESS_WORKER ||
      (!options && !capturePiHost().wrapper)
    ) {
      return
    }

    // Session files can carry a cwd. Only the actual interactive launch directory speaks for
    // the user. SDK fixtures supply the equivalent launch directory via their session context.
    const launched = realpathSync(options ? ctx.cwd : process.cwd())

    if (launched !== realpathSync(ctx.cwd)) {
      return
    }

    origin = launchOrigin(launched, agentDir)
    let displayError = ''
    let reportedFull = false
    const tick = () => {
      try {
        const session = liveSession(ctx)

        if (!session) {
          void close()
          return
        }

        // A user may enroll an already-open checkout without restarting or waking a model.
        const root = sourceRoot()
        receiver ??= connect(root)

        if (receiver) {
          if (!receiver.tick(false) && receiver.mail.local(root)?.name !== receiver.name) {
            void detach()
            return
          }

          try {
            inbox ??= new IncomingConversation(
              receiver.mail,
              root,
              session,
              randomUUID(),
              ctx,
              board,
              options?.launch,
            )
            inbox.refresh()
            publishOutgoing(session, receiver)

            if (reportedFull !== receiver.recoveryFull) {
              ctx.ui.setStatus(
                'project-recovery',
                receiver.recoveryFull
                  ? 'Mailbox full. Collect terminal requests to deliver the pending recovery.'
                  : undefined,
              )
              reportedFull = receiver.recoveryFull
            }

            if (inbox.offer(pi)) {
              return
            }

            displayError = ''
          } catch (error) {

            // A display failure must not release a receiver or abort a separate request turn.
            if (displayError !== String(error)) {
              displayError = String(error)
              ctx.ui.notify(`Incoming display unavailable: ${displayError}`, 'warning')
            }
          }

          notify(ctx, session, receiver)
        }
      } catch (error) {
        ctx.ui.notify(`Project handoff receiver stopped: ${String(error)}`, 'error')
        void close()
      }
    }
    timer = setInterval(tick, options?.tickMs ?? 1000)
    timer.unref()
    tick()
  })
}

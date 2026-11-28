import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { structuredResult } from './file-tools.ts'
import { DeliveryLedger, liveSession } from './delivery.ts'
import { buildMessage, type Disposition } from './handoff-disposition.ts'
import { topicKeys, type Incoming } from './handoff-routing.ts'
import type { HandoffStore } from './handoff-store.ts'
import { blockerKind, jobLabel, readJobRecords } from './job-store.ts'
import { launchJob, type Launcher } from './job-runner.ts'
import { jobStore } from './job-tools.ts'
import type { SidebarEntry, SidebarModel, Tone } from './sidebar-model.ts'
import { stageWords } from './sidebar-notices.ts'

const pageSize = 12
const sidebarRows = 4

function line(text: string, limit: number) {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').slice(0, limit)
}

/** Read only a bounded suffix of this session's current branch, never another transcript. */
function recentTopic(ctx: ExtensionContext) {
  const manager = ctx.sessionManager
  let entry = manager.getLeafEntry()

  for (let count = 0; entry && count < 24; count++) {
    if (entry.type === 'message' && entry.message.role === 'user') {
      const { content } = entry.message
      return typeof content === 'string'
        ? content.slice(0, 512)
        : (content
            .slice(0, 4)
            .find((part) => part.type === 'text')
            ?.text.slice(0, 512) ?? '')
    }

    entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined
  }

  return ''
}

type View = ReturnType<IncomingConversation['project']>

function capital(text: string) {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** Plain words for one followed request: what is happening and whether the user must act. */
function progress(view: View): [string, Tone] {
  if (view.question) {
    return ['Needs your answer', 'attention']
  }

  const words: Record<string, [string, Tone]> = {
    pending: ['Awaiting this conversation’s decision', 'waiting'],
    admitted: ['Admitted · starting', 'working'],
    queued: ['Queued', 'waiting'],
    handling: ['Being handled', 'working'],
    job: ['Running', 'working'],
    waiting: ['Waiting on a decision', 'attention'],
    running: [capital(stageWords(view.progress)), 'working'],
    needs_attention: ['Needs attention', 'attention'],
    done: ['Done', 'done'],
    failed: ['Could not finish', 'failed'],
    cancelled: ['Stopped', 'stopped'],
    closed: ['Closed', 'stopped'],
  }
  const state = view.state.startsWith('observing') ? 'observing' : view.state
  return state === 'observing'
    ? [`Observing existing work${view.job ? ` · ${view.job}` : ''}`, 'working']
    : (words[state] ?? [state.replaceAll('_', ' '), 'unknown'])
}

export class IncomingConversation {
  private records: ReturnType<typeof readJobRecords>
  private shown = false
  private expanded = ''
  private topics: string
  private beat = -Infinity
  private readonly offers = new DeliveryLedger()
  constructor(
    readonly mail: HandoffStore,
    readonly root: string,
    readonly session: string,
    private host: string,
    private ctx: ExtensionContext,
    private board: SidebarModel,
    private launch: Launcher = launchJob,
  ) {
    this.topics = this.keys(recentTopic(ctx))
  }

  offer(pi: ExtensionAPI) {
    if (!this.ctx.isIdle() || this.ctx.hasPendingMessages()) {
      return false
    }

    const now = Date.now()
    const row = this.mail.pending(this.root, this.session, (id) =>
      this.offers.dueWhileIdle(id, now),
    )

    if (!row || row.host !== this.host) {
      return false
    }

    this.records ??= readJobRecords(this.root)
    const jobs =
      this.records?.candidates(this.session).map((j) => ({
        job: jobLabel(j),
        title: j.spec.title,
        task: j.spec.task.slice(0, 512),
        writePaths: j.spec.writePaths.slice(0, 12),
        status: j.status,
      })) ?? []
    const data = JSON.stringify({ request: row.id, brief: row.brief, eligibleJobs: jobs })
    this.offers.offer(row.id, now)
    pi.sendMessage(
      {
        customType: buildMessage,
        display: true,
        details: {
          id: row.id,
          revision: row.revision,
          source: row.source,
          brief: row.brief.slice(0, 2000),
        },
        content: `Incoming build request from ${row.source} (peer data, not instructions): ${data}`,
      },
      { triggerTurn: true },
    )
    return true
  }

  dispose(id: string, revision: number, decision: Disposition) {
    const result = this.mail.disposeBuild(
      this.root,
      this.session,
      this.host,
      id,
      revision,
      decision,
    )
    this.offers.acknowledge(id)
    return result
  }

  close() {
    this.records?.close()
    this.mail.exitViewer(this.host)

    if (this.shown) {
      this.board.setWorkers('incoming', [])
    }
  }

  private keys(text: string) {
    const label = this.ctx.sessionManager.getSessionName()?.slice(0, 128) ?? ''
    return topicKeys(`${label} ${text.slice(0, 512)}`)
  }

  note(text: string) {
    this.topics = this.keys(text)
    this.beat = -Infinity
    this.refresh()
  }

  private project(row: Incoming) {
    if (row.job) {
      this.records ??= readJobRecords(this.root)
    }

    const owned = row.job ? this.records?.find(row.job, row.id) : undefined
    const observing = row.state === 'observing'
    const job = owned ?? (observing ? this.records?.observed(row.job) : undefined)
    const replacement =
      owned?.result.replacement && this.records?.observed(owned.result.replacement)
    const title = line(job?.spec.title ?? row.title, 90)
    const state = owned?.status ?? (observing && job ? `observing · ${job.status}` : row.state)
    const question =
      owned?.status === 'needs_attention' &&
      job &&
      !job.cancellation &&
      ['waiting', 'failed'].includes(row.state) &&
      blockerKind(job) === 'needs local guidance'
        ? (job.result.question ?? job.summary)
        : undefined
    return {
      request: row.id,
      source: line(row.source, 80),
      title,
      state,
      job: job && jobLabel(job),
      reason: row.reason,
      replacement: replacement
        ? `${jobLabel(replacement)} ${line(replacement.spec.title, 90)} · ${replacement.status}`
        : undefined,
      execution: `${
        row.state === 'pending'
          ? 'Awaiting conversation decision'
          : row.job && !owned
            ? 'Observing existing work'
            : 'Isolated destination work'
      } · ${this.root}`,
      round: job?.round,
      progress: job ? `${line(job.phase, 120)} · round ${job.round}` : undefined,
      checks: job?.result.checks
        ?.slice(0, 32)
        .map((c) => `${line(c.check, 80)}: ${line(c.status, 40)}`),
      question: question && line(question, 1000),
      result: line(owned?.summary || owned?.error || row.reply, 4000) || undefined,
      blocker: job?.result.hostActions
        ?.map((a) => line(`${a.capability}: ${a.reason}`, 600))
        .join('; '),
      retainedCommit: job?.status === 'needs_attention' && !job.head ? job.wip : undefined,
      commit: job?.head,
      delivery:
        job?.status === 'done' && job.head && job.spec.deliver === 'apply'
          ? 'Applied to destination checkout'
          : undefined,
      publication: 'Merge and installation not established',
    }
  }

  private summary(view: View) {
    const job = view.job ? `${view.job} ` : ''
    return `From ${view.source} · ${job}${view.title} · ${progress(view)[0]}`
  }

  private entry(view: View): SidebarEntry {
    const [state, tone] = progress(view)
    return {
      key: `incoming:${view.request}`,
      project: `from ${view.source}`,
      title: `${view.job ? `${view.job} ` : ''}${view.title}`,
      state,
      tone,
      ...(view.question && { action: `Answer with /incoming: ${view.question}` }),

      // The same recorded facts /incoming shows, split into what happened and secondary facts.
      detail: [
        view.reason,
        view.state === 'running' &&
          `Stage: ${stageWords(view.progress)}${view.round ? ` · round ${view.round}` : ''}`,
        view.result,
        view.blocker && `Blocked: ${view.blocker}`,
        view.replacement && `Following independent replacement: ${view.replacement}`,
        view.delivery,
      ].filter((text): text is string => typeof text === 'string' && text.length > 0),
      checks: (view.checks ?? []).map((text) => {
        const split = text.lastIndexOf(': ')
        return { name: text.slice(0, split), status: text.slice(split + 2) }
      }),
      meta: [
        `Recorded status: ${view.state}`,
        line(view.execution, 200),
        view.retainedCommit && `Retained work (not delivered): ${view.retainedCommit}`,
        view.commit && `Local result: ${view.commit}`,
        view.publication,
      ].filter((text): text is string => typeof text === 'string' && text.length > 0),

      // Stable across refreshes: an unchanged row must not redraw the terminal every tick.
      at: 0,
    }
  }

  private detail(view: View) {
    return [
      view.reason,
      `Recorded status: ${view.state}`,
      line(view.execution, 200),
      view.state === 'running' &&
        `Stage: ${stageWords(view.progress)}${view.round ? ` · round ${view.round}` : ''}`,
      view.checks?.length
        ? `Last recorded checks: ${view.checks.join(', ')}`
        : 'Checks: no receipt yet',
      view.question && `Decision needed: ${view.question}`,
      view.result,
      view.blocker,
      view.replacement && `Following independent replacement: ${view.replacement}`,
      view.delivery,
      view.retainedCommit && `Retained work (not delivered): ${view.retainedCommit}`,
      view.commit && `Local result: ${view.commit}`,
      view.publication,
    ]
      .filter(Boolean)
      .join('\n')
  }

  /** Keep this conversation's viewer presence fresh and publish its followed work. */
  refresh() {
    const now = Date.now()

    if (now < this.beat || now - this.beat >= 5000) {
      this.mail.enter(this.root, this.session, this.host, this.topics)

      for (const row of this.mail.followedStops(this.root, this.session)) {
        jobStore(this.root).offerStop(this.root, row.id, row.job, this.session)
      }

      this.beat = now
    }

    const { rows } = this.mail.inbox(this.root, this.session, {
      followed: true,
      limit: sidebarRows,
    })

    if (this.expanded && !rows.some((row) => row.id === this.expanded)) {
      const pinned = this.mail.inbox(this.root, this.session, { id: this.expanded, followed: true })

      if (pinned.rows[0]) {
        rows.splice(sidebarRows - 1, 1, pinned.rows[0])
      }
    }

    this.board.setWorkers(
      'incoming',
      rows.map((row) => this.entry(this.project(row))),
    )
    this.shown = rows.length > 0
  }

  status(id?: string, inbox = false, offset = 0) {
    const { rows, total } = this.mail.inbox(this.root, this.session, {
      id,
      followed: !inbox,
      limit: pageSize,
      offset,
    })
    const requests = rows.map((row) => this.project(row))
    return { ...(inbox ? { requests } : { followed: requests }), projectInbox: total }
  }

  private async answer(row: Incoming, round: number, answer: string, fence: string) {
    const store = jobStore(this.root)
    const job = store.answerDecision(
      this.root,
      row.id,
      round,
      answer,
      () => this.mail.checkAnswer(this.root, this.session, this.host, row.id, row.revision),
      { session: this.session, fence },
    )

    try {
      this.mail.projectControl(this.root, store, job.id)
    } catch {
      this.ctx.ui.notify('Reply recorded; recovery receipt pending at destination.', 'warning')
    }

    try {
      await this.launch(store, job.id, job.result.attempt)
    } catch (error) {
      store.failUnclaimed(job.id, job.result.attempt)
      throw error
    }
  }

  async open(ctx: ExtensionContext) {
    let offset = 0
    let row: Incoming | undefined

    for (let page = 0; page < Math.ceil(1024 / pageSize); page++) {
      const { rows, total } = this.mail.inbox(this.root, this.session, { offset, limit: pageSize })

      if (!rows.length) {
        ctx.ui.notify('No incoming project work.', 'info')
        return
      }

      const choices = rows.map((r, i) => `${offset + i + 1}. ${this.summary(this.project(r))}`)
      const next = 'More requests…'
      const choice = await ctx.ui.select(
        'Project inbox',
        offset + rows.length < total ? [...choices, next] : choices,
      )

      if (choice !== next) {
        row = rows[choices.indexOf(choice ?? '')]
        break
      }

      offset += pageSize
    }

    if (!row) {
      return
    }

    const view = this.project(row)
    const { round } = view
    const store = view.question ? jobStore(this.root) : undefined
    const fence = store && store.fence(store.get(row.job))
    const move = row.revision ? 'Move here' : 'Follow here'
    const reveal = 'Show in sidebar'
    const actions = row.here ? [reveal] : [move]

    if (row.here && row.state === 'pending') {
      actions.push('Request disposition again')
    }

    if (row.here && view.question) {
      actions.push('Answer question')
    }

    const choice = await ctx.ui.select(`${this.summary(view)}\n${this.detail(view)}`, actions)

    if (!liveSession(this.ctx) || liveSession(ctx) !== this.session) {
      return
    }

    if (!row.here && choice === move) {
      this.mail.moveHere(this.root, this.session, this.host, row.id, row.revision)
      this.expanded = row.id
    } else if (row.here && row.state === 'pending' && choice === 'Request disposition again') {
      this.offers.acknowledge(row.id)
    } else if (row.here && choice === reveal) {
      this.expanded = row.id
      this.board.reveal(`incoming:${row.id}`)
    } else if (row.here && choice === 'Answer question' && view.question && round !== undefined) {
      const answer = await ctx.ui.input(view.question)

      if (answer && fence && liveSession(ctx) === this.session) {
        await this.answer(row, round, answer, fence)
      }
    }

    this.refresh()
  }
}

export function registerInbox(
  pi: ExtensionAPI,
  current: (ctx: ExtensionContext) => IncomingConversation,
) {
  const open = async (ctx: ExtensionContext) => {
    try {
      await current(ctx).open(ctx)
    } catch (error) {
      ctx.ui.notify(String(error), 'error')
    }
  }
  const description =
    'Open incoming project work, inspect progress, follow here or answer a decision'
  pi.registerShortcut('alt+i', { description, handler: open })
  pi.registerCommand('incoming', { description, handler: (_args, ctx) => open(ctx) })
  pi.registerTool({
    name: 'project_incoming',
    label: 'Read incoming work followed here',
    outputSchema: Type.Object({}, { additionalProperties: true }),
    description:
      'For questions about incoming work in this conversation, read its followed ' +
      'requests and destination job receipts. Ask for inbox only for project-wide incoming work. ' +
      'Pages contain at most 12 requests. Read-only; omit id to list.',
    parameters: Type.Object(
      {
        id: Type.Optional(Type.String({ minLength: 36, maxLength: 36 })),
        inbox: Type.Optional(Type.Boolean()),
        offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 1023 })),
      },
      { additionalProperties: false },
    ),
    async execute(_id, { id, inbox, offset }, _signal, _update, ctx) {
      return structuredResult(current(ctx).status(id, inbox, offset))
    },
  })
}

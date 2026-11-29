import type { ExtensionAPI, MessageRenderOptions, Theme } from '@earendil-works/pi-coding-agent'
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui'
import { buildMessage } from './handoff-disposition.ts'
import { invariant } from './invariant.ts'
import { plain, verified, type Check, type SidebarEntry, type Tone } from './sidebar-model.ts'

/**
 * Friendly words for messages the host delivers to the orchestrator. The message content stays
 * exactly what the model reads; only the transcript card and the sidebar notice use these words.
 */
export const projectResultType = 'pi-project-result'
export const jobOutcomeType = 'pi-job-outcome'

export type ProjectResultDetails = {
  id: string
  destination?: string
  state?: string
  receiver?: string
  job?: string
  reply?: string

  /** A build that ended without a destination job, returned to this conversation. */
  triage?: boolean

  /** The host's escalation reason once no action was recorded. */
  escalation?: string

  /** Host-authored lines, shown on demand. Never peer text. */
  evidence?: string[]
}

/** A build returned without a job: concise state, host evidence on demand. */
function describeReturnedBuild(details: ProjectResultDetails, at: number): SidebarEntry {
  const destination = plain(details.destination, 80) || 'Another project'
  const escalation = plain(details.escalation, 300)
  return {
    key: `${escalation ? 'escalation' : 'triage'}:${details.id}`,
    project: destination,
    title: `Build ${destination}: ended without a destination job`,
    state: escalation ? `Needs you · ${sentence(escalation, 90)}` : 'Returned here to diagnose',
    tone: escalation ? 'failed' : 'attention',
    ...(escalation && { action: 'Fix the destination setup or ask for a changed request' }),
    detail: present([
      "The request is terminal; the user's goal it served is not done.",
      escalation && 'Nothing was resent.',
    ]),
    meta: present([
      ...(details.evidence ?? []).map((line) => plain(line, 400)),
      details.receiver && `Destination receiver: ${details.receiver}`,
      `Request reference: ${details.id.slice(0, 8)}`,
    ]),
    at,
  }
}

export type BuildRequestDetails = { id: string; revision: number; source?: string; brief?: string }

type JobOutcome = {
  id?: string
  title?: string
  mode?: string
  deliver?: string
  status?: string
  phase?: string
  round?: number
  branch?: string
  commit?: string
  summary?: string
  error?: string
  question?: string
  changed?: string[]
  checks?: { check: string; status: string }[]
  hostActions?: { capability: string; reason: string }[]
  findings?: string[]
  conflicts?: string[]
  cancellation?: { by?: string; reason?: string }
}

export const glyphs: Record<Tone, string> = {
  working: '●',
  waiting: '…',
  attention: '!',
  failed: '✗',
  done: '✓',
  stopped: '■',
  unknown: '?',
}

/**
 * The runner records a worker's latest step as the job phase, for example
 * `implementer: project_edit`. The sidebar names only the stage behind it, never the trace.
 */
const stages: Record<string, string> = {
  starting: 'starting',
  working: 'working',
  implementer: 'working',
  'task-worker': 'working',
  checking: 'checking',
  measuring: 'measuring performance',
  performance: 'measuring performance',
  delivering: 'delivering',
}

/** A running job's stage in a word or two. Unknown or empty phases read as working. */
export function stageWords(phase: string | undefined): string {
  const lead = plain(phase, 120).split(/[:·]/)[0]!.trim()
  const words = stages[lead] ?? 'working'
  invariant(!words.includes(':'), 'A stage never carries a worker trace')
  return words
}

function sentence(text: string | undefined, limit = 180) {
  const value = plain(text)
  const end = value.search(/(?<=[.!?])\s/)
  return (end > 0 ? value.slice(0, end) : value).slice(0, limit)
}

function capital(text: string) {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function present(lines: (string | false | 0 | undefined)[]): string[] {
  return lines.filter((line): line is string => typeof line === 'string' && line.length > 0)
}

/** One precise state for a job record and the tone that colors it. */
function jobState(job: JobOutcome, checks: Check[]): [string, Tone] {
  const failed = checks.filter((check) => check.status !== 'passed').length
  const status = job.status ?? 'unknown'

  if (status === 'needs_attention') {
    if (job.question) {
      return ['Needs your answer', 'attention']
    }

    if (job.hostActions?.length) {
      return ['Blocked · host action needed', 'attention']
    }

    return failed
      ? [`Checks failed · ${failed} of ${checks.length}`, 'failed']
      : ['Needs attention', 'attention']
  }

  const by = plain(job.cancellation?.by, 40)
  const words: Record<string, [string, Tone]> = {
    running: [capital(stageWords(job.phase)), 'working'],
    queued: ['Queued', 'waiting'],
    done: [checks.length && !failed ? 'Done · checks passed' : 'Done', 'done'],
    cancelled: [`Cancelled${by ? ` by ${by}` : ''}`, 'stopped'],
    closed: ['Closed', 'stopped'],
  }
  return words[status] ?? [capital(plain(status, 40).replaceAll('_', ' ')) || 'Unknown', 'unknown']
}

/** The jobs listed in an outcome message. The content is our own JSON after one guidance line. */
export function outcomeJobs(content: unknown): JobOutcome[] {
  const text = typeof content === 'string' ? content : ''
  const start = text.indexOf('\n')

  if (start < 0) {
    return []
  }

  try {
    const value: unknown = JSON.parse(text.slice(start + 1))
    return Array.isArray(value) ? (value.slice(0, 16) as JobOutcome[]) : []
  } catch {

    // A damaged or foreign message renders as an empty outcome, never as raw guidance.
    return []
  }
}

function delivery(job: JobOutcome) {
  if (job.deliver === 'apply') {
    return 'Applied to your checkout · not committed or pushed'
  }

  if (job.deliver === 'branch') {
    return `Committed on local branch ${plain(job.branch, 80) || 'recorded'} · not pushed`
  }

  return 'Result ready to read'
}

export function describeJob(job: JobOutcome, project: string): SidebarEntry {
  const label = plain(job.id, 12) || 'Job'
  const checks = (job.checks ?? []).slice(0, 16).map((c) => ({ name: c.check, status: c.status }))
  const status = job.status ?? 'unknown'
  const action = job.question
    ? `Decide: ${plain(job.question, 300)}`
    : job.hostActions?.length
      ? `Host action: ${job.hostActions.map((a) => `${a.capability}: ${a.reason}`).join('; ')}`
      : status === 'needs_attention'
        ? `Review: ${sentence(job.error) || 'the job stopped and needs a decision'}`
        : undefined
  const [state, tone] = jobState(job, checks)
  return {
    key: `job:${label}`,
    project,
    title: `${label} ${plain(job.title, 120)}`,
    state,
    tone,
    ...(action && { action }),
    detail: present([
      status === 'running' &&
        `Stage: ${stageWords(job.phase)}${job.round ? ` · round ${job.round}` : ''}`,
      status === 'done' && delivery(job),
      job.summary && `Result: ${job.summary}`,
      job.error && `Reason: ${job.error}`,
      job.changed?.length && `Changed: ${job.changed.slice(0, 12).join(', ')}`,
      ...(job.findings ?? []).slice(0, 6).map((finding) => `Finding: ${finding}`),
      ...(job.conflicts ?? []).slice(0, 6).map((path) => `Conflict: ${path}`),
      job.cancellation?.reason && `Stop reason: ${job.cancellation.reason}`,
    ]),
    checks,
    meta: present([job.commit && `Result commit: ${job.commit.slice(0, 12)}`]),

    // Callers stamp the time they know: the transcript entry or the job record.
    at: 0,
  }
}

export function describeProjectResult(details: ProjectResultDetails, at: number): SidebarEntry {
  if (details.triage || details.escalation) {
    return describeReturnedBuild(details, at)
  }

  const destination = plain(details.destination, 80) || 'Another project'
  const state = details.state ?? 'done'
  const reply = plain(details.reply, 2000)
  const failed = state === 'failed' || state === 'interrupted'
  const reason = reply ? ` · ${sentence(reply, 90)}` : ''
  return {
    key: `reply:${details.id}`,
    project: destination,
    title: `Reply from ${destination}`,
    state: failed
      ? `${state === 'failed' ? 'Could not finish' : 'Interrupted'}${reason}`
      : reply
        ? sentence(reply, 120)
        : 'Answered',
    tone: failed ? 'failed' : 'done',
    ...(failed && { action: 'Read the reason before sending the request again' }),
    detail: present([reply && `Reply: ${reply}`]),
    meta: present([
      details.job && `Destination job: ${details.job} (its details stay private to ${destination})`,
      details.receiver && `Destination receiver: ${details.receiver}`,
      `Request reference: ${details.id.slice(0, 8)}`,
    ]),
    at,
  }
}

export function describeBuildRequest(details: BuildRequestDetails, at: number): SidebarEntry {
  const source = plain(details.source, 80) || 'Another project'
  const brief = plain(details.brief, 2000)
  return {
    key: `build:${details.id}`,
    project: source,
    title: `Build request from ${source}`,
    state: brief ? `Received · ${sentence(brief, 110)}` : 'Received',
    tone: 'waiting',
    detail: present([
      brief && `Request: ${brief}`,
      'The conversation decides whether to admit it, ask a question or follow existing work.',
      'Its row in the Workers tab shows the current state.',
    ]),
    meta: [`Request reference: ${details.id.slice(0, 8)}`],
    at,
  }
}

type Color = Parameters<Theme['fg']>[0]

/**
 * The one color a state uses: accent while active, amber when it needs you, red when it failed,
 * green only for a verified completion. Every state also has a glyph and words.
 */
export function toneColor(entry: SidebarEntry): Color {
  const colors: Record<Tone, Color> = {
    working: 'accent',
    waiting: 'text',
    attention: 'warning',
    failed: 'error',
    done: verified(entry) ? 'success' : 'text',
    stopped: 'muted',
    unknown: 'muted',
  }
  return colors[entry.tone]
}

export function checkLine(check: Check) {
  return `${check.status === 'passed' ? '✓' : '✗'} ${check.name}: ${check.status}`
}

/** A compact transcript card. Monochrome-readable: every state has a glyph and words. */
export class NoticeCard {
  constructor(
    private readonly entries: SidebarEntry[],
    private readonly expanded: boolean,
    private readonly theme: Theme,
    private readonly pad: number,
    private readonly hint: string,
  ) {
    invariant(entries.length > 0, 'A notice card shows at least one entry')
  }

  invalidate() {}

  render(width: number): string[] {
    const inner = Math.max(8, width - this.pad * 2)
    const indent = ' '.repeat(this.pad)
    const lines: string[] = ['']
    const add = (text: string, style: (value: string) => string, prefix = '') => {
      for (const line of wrapTextWithAnsi(text, Math.max(4, inner - visibleWidth(prefix)))) {
        lines.push(indent + prefix + style(line))
      }
    }

    for (const entry of this.entries) {
      const tone = toneColor(entry)
      add(`${glyphs[entry.tone]} ${entry.title}`, (text) => this.theme.bold(text))
      add(entry.state, (text) => this.theme.fg(tone, text), '  ')

      if (entry.action) {
        add(`Needs you: ${entry.action}`, (text) => this.theme.fg('warning', text), '  ')
      }

      const shown = this.expanded ? entry.detail : entry.detail.slice(0, 1)

      for (const line of shown) {
        add(line, (text) => this.theme.fg('text', text), '  ')
      }

      if (this.expanded) {
        for (const check of entry.checks ?? []) {
          const color = check.status === 'passed' ? 'success' : 'error'
          add(checkLine(check), (text) => this.theme.fg(color, text), '  ')
        }

        for (const line of entry.meta ?? []) {
          add(line, (text) => this.theme.fg('muted', text), '  ')
        }
      }
    }

    const more = this.entries.some(
      (entry) => entry.detail.length > 1 || entry.checks?.length || entry.meta?.length,
    )

    if (!this.expanded && more && this.hint) {
      lines.push(indent + this.theme.fg('muted', `  ${this.hint}`))
    }

    return lines.map((line) => truncateToWidth(line, Math.max(1, width)))
  }
}

function expandHint(options: MessageRenderOptions) {
  const keys = options.keyText('app.tools.expand')
  return keys ? `${keys} for details` : ''
}

/** Replace raw guidance boxes for host-delivered messages. The model still reads the content. */
export function registerNoticeRenderers(pi: ExtensionAPI, project: () => string) {
  pi.registerMessageRenderer<ProjectResultDetails>(projectResultType, (message, options, theme) => {
    const details = message.details

    if (!details?.id) {
      return undefined
    }

    const entry = describeProjectResult(details, message.timestamp)
    return new NoticeCard([entry], options.expanded, theme, options.outputPad, expandHint(options))
  })
  pi.registerMessageRenderer<BuildRequestDetails>(buildMessage, (message, options, theme) => {
    const details = message.details

    if (!details?.id) {
      return undefined
    }

    const entry = describeBuildRequest(details, message.timestamp)
    return new NoticeCard([entry], options.expanded, theme, options.outputPad, expandHint(options))
  })
  pi.registerMessageRenderer(jobOutcomeType, (message, options, theme) => {
    const jobs = outcomeJobs(message.content)

    if (!jobs.length) {
      return undefined
    }

    const entries = jobs.map((job) => describeJob(job, project()))
    return new NoticeCard(entries, options.expanded, theme, options.outputPad, expandHint(options))
  })
}

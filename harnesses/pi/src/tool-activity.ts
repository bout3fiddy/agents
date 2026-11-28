import { highlightCode, type Theme, type ToolRenderers } from '@earendil-works/pi-coding-agent'
import {
  Text,
  replaceControlCharacters,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from '@earendil-works/pi-tui'
import { workerHandoff } from './host-file-routing.ts'
import { invariant } from './invariant.ts'

type Click = (event: TuiMouseEvent) => TuiMouseEventResult | undefined

class CompactRow implements Component {
  constructor(
    readonly render: (width: number) => string[],
    readonly handleMouse?: Click,
  ) {}

  invalidate() {}
}

const hidden = new CompactRow(() => [])

type ToolRenderContext = Parameters<NonNullable<ToolRenderers['renderCall']>>[2]

type DetailContext = Pick<ToolRenderContext, 'expanded' | 'state' | 'invalidate'>

/**
 * Whether a tool row shows its details: arguments, output, diffs and full diagnostics. Pi's
 * expansion, from its keyboard toggle or a click, applies to rows the user has already seen
 * settled and folded. A row that streams, runs, settles or is rebuilt while the expansion is
 * already on (live rows after a toggle, every row a reload or resume rebuilds) stays one compact
 * row, so raw details never flash in and never return by themselves.
 */
export function deliberateDetails(ctx: DetailContext, settled: boolean) {
  const state = ctx.state as { folded?: boolean }

  if (settled && !ctx.expanded) {
    state.folded = true
  }

  return settled && ctx.expanded && state.folded === true
}

/**
 * A click on a compact row that Pi already marks expanded opens it here: Pi's own handler would
 * only fold it, and the first click would appear to do nothing.
 */
export function openOnClick(ctx: DetailContext, settled: boolean): Click {
  return (event) => {
    const state = ctx.state as { folded?: boolean }

    if (event.type !== 'click' || event.button !== 'left' || !settled || !ctx.expanded) {
      return undefined
    }

    if (state.folded) {
      return undefined
    }

    state.folded = true
    ctx.invalidate()
    return { handled: true, render: true }
  }
}

// Pi's built-in renderers reuse their own Text, diff, or preview components on updates. Details
// render inside the harness's own shell, so they take no extra padding. The edit preview is
// computed against the current file, which a settled edit has already changed: reuse the diff
// its result recorded instead.
function detailContext<T extends ToolRenderContext>(name: string, ctx: T): T {
  return {
    ...ctx,
    lastComponent: ctx.lastComponent instanceof CompactRow ? undefined : ctx.lastComponent,
    outputPad: 0,
    ...(name === 'edit' && { argsComplete: false }),
  }
}

export function plainLine(value: string) {
  return replaceControlCharacters(stripTerminalSequences(value)).replace(/\p{Cf}/gu, '')
}

function clean(text: string) {
  return stripTerminalSequences(text).split('\n').map(plainLine).join('\n')
}

function jsonDetail(text: string) {
  const formatted = clean(text)
  return formatted.length <= 16000 ? highlightCode(formatted, 'json').join('\n') : formatted
}

// Preserve the original JSON tokens, including numeric precision, escape sequences and key order.
function prettyBlock(text: string) {
  const trimmed = text.trim()

  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return clean(text)
  }

  if (parsed(trimmed) === undefined) {
    return clean(text)
  }

  const pieces: string[] = []
  let depth = 0
  let previous = ''

  for (const [token] of trimmed.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/g)) {
    const closing = token === '}' || token === ']'
    const afterOpen = previous === '{' || previous === '['

    if (closing) {
      depth--
    }

    if ((afterOpen && !closing) || (closing && !afterOpen) || previous === ',') {
      pieces.push('\n', '  '.repeat(Math.min(depth, 32)))
    } else if (previous === ':') {
      pieces.push(' ')
    }

    pieces.push(token)

    if (token === '{' || token === '[') {
      depth++
    }

    previous = token
  }

  return jsonDetail(pieces.join(''))
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {

    // Display-only parse; malformed payloads render as cleaned text.
    return undefined
  }
}

function section(label: string, blocks: string[], theme: Theme) {
  return new Text([theme.fg('toolTitle', theme.bold(label)), ...blocks].join('\n'), 0, 0)
}

function field(args: unknown, key: string) {
  if (args && typeof args === 'object') {
    const value = (args as Record<string, unknown>)[key]

    if (typeof value === 'string') {
      return value
    }
  }

  return ''
}

type Outcome = { label: string; failed: boolean; reason: string }

type ToolResult = Parameters<NonNullable<ToolRenderers['renderResult']>>[0]

function firstText(result: ToolResult) {
  return result.content.find((part) => part.type === 'text')?.text.trim() ?? ''
}

/** File tools change nothing when they fail; say so instead of a generic failure. */
export function failureLabel(name: string) {
  return name === 'edit' ? 'Edit not applied' : name === 'write' ? 'Write not applied' : 'Failed'
}

/**
 * One short line for a failure. Host routing's guidance addresses the model, not the user: its
 * prose stays in the result and on expansion, and the row names the rule.
 */
export function failureReason(text: string) {
  if (text.includes(workerHandoff)) {
    const rest = text.replace(workerHandoff, '').trim()
    return rest || 'Product files change through a job'
  }

  const first = text.split('\n', 1)[0]?.trim() ?? ''
  return first && !/^[{[]/.test(first) ? plainLine(first) : 'Click for details'
}

function successLabel(name: string, text: string) {
  if (name === 'edit') {
    return 'Applied'
  }

  if (name === 'write') {
    return 'Written'
  }

  const value = name.startsWith('job_') && text.startsWith('{') ? parsed(text) : undefined

  if (value && typeof value === 'object') {
    const { id, status } = value as Record<string, unknown>

    if (typeof id === 'string' && typeof status === 'string') {
      return plainLine(id + ' ' + status)
    }
  }

  return 'Done'
}

export function outcomeOf(name: string, result: ToolResult, isError: boolean): Outcome {
  const text = firstText(result)

  if (isError) {
    return { label: failureLabel(name), failed: true, reason: failureReason(text) }
  }

  return { label: successLabel(name, text), failed: false, reason: '' }
}

/** Title, then as much of the target as fits, then the status, which is never cut. */
function activityRow(
  width: number,
  head: string,
  target: string,
  status: { text: string; color: 'error' | 'muted' | 'dim' } | undefined,
  theme: Theme,
) {
  const tail = status ? ' · ' + status.text : ''
  const room = width - visibleWidth(head) - visibleWidth(tail) - 3
  const subject = target && room >= 4 ? ' · ' + truncateToWidth(plainLine(target), room) : ''
  const styledTail = status ? theme.fg('muted', ' · ') + theme.fg(status.color, status.text) : ''
  return truncateToWidth(theme.fg('muted', plainLine(head) + subject) + styledTail, width)
}

type ActivityState = { outcome?: Outcome }

function activityRows(
  title: string,
  target: string,
  ctx: ToolRenderContext,
  theme: Theme,
): (width: number) => string[] {
  const state = ctx.state as ActivityState
  const running = ctx.isPartial && ctx.executionStarted
  return (width) => {
    const outcome = ctx.isPartial ? undefined : state.outcome
    const status = outcome
      ? { text: outcome.label, color: outcome.failed ? ('error' as const) : ('muted' as const) }
      : running
        ? { text: 'Running', color: 'dim' as const }
        : undefined
    const rows = [activityRow(width, '▸ ' + title, target, status, theme)]

    if (outcome?.failed && outcome.reason) {
      rows.push(theme.fg('muted', truncateToWidth('  ' + outcome.reason, width)))
    }

    invariant(rows.length <= 2, 'A folded tool row is at most a status and a reason')
    return rows
  }
}

/** At most this many attempted edits are listed in the details of a failed edit. */
const proposedEdits = 50

function proposedLines(args: unknown) {
  const { edits, content } = (args ?? {}) as { edits?: unknown; content?: unknown }
  const lines: string[] = []

  if (typeof content === 'string') {
    return content.split('\n')
  }

  for (const edit of Array.isArray(edits) ? edits.slice(0, proposedEdits) : []) {
    const { oldText, newText } = (edit ?? {}) as { oldText?: unknown; newText?: unknown }

    if (typeof oldText === 'string' && typeof newText === 'string') {
      lines.push(...oldText.split('\n').map((line) => '- ' + line))
      lines.push(...newText.split('\n').map((line) => '+ ' + line), '')
    }
  }

  return lines
}

/**
 * The details of a failed file change: the whole reason, then the attempted change plainly
 * labelled and never coloured as an applied diff.
 */
function notApplied(name: string, args: unknown, result: ToolResult, theme: Theme) {
  const path = field(args, 'path')
  const reason = result.content.flatMap((part) => (part.type === 'text' ? [part.text] : []))
  const proposed = proposedLines(args)
  const blocks = [theme.fg('muted', clean(reason.join('\n')).trim() || 'No reason recorded.')]

  if (proposed.length > 0) {
    blocks.push('', theme.fg('dim', 'Proposed change, not applied:'))
    blocks.push(...proposed.map((line) => theme.fg('dim', plainLine(line))))
  }

  return section(failureLabel(name) + (path ? ' · ' + plainLine(path) : ''), blocks, theme)
}

function fileChange(name: string) {
  return name === 'edit' || name === 'write'
}

export function compactTool(name: string, base?: ToolRenderers): ToolRenderers {
  const title = name.replaceAll('_', ' ')
  return {
    renderShell: 'self',
    renderCall(args, theme, ctx) {
      const settled = !ctx.isPartial

      if (deliberateDetails(ctx, settled)) {

        // The result renders a failed file change whole; the preview diff is never drawn.
        if (ctx.isError && fileChange(name)) {
          return hidden
        }

        return (
          base?.renderCall?.(args, theme, detailContext(name, ctx)) ??
          section(title + ' · arguments', [jsonDetail(JSON.stringify(args ?? {}, null, 2))], theme)
        )
      }

      const target = name.startsWith('job_')
        ? [field(args, 'id'), field(args, 'title')].filter(Boolean).join(' · ')
        : field(args, 'path') || field(args, 'title')
      return new CompactRow(activityRows(title, target, ctx, theme), openOnClick(ctx, settled))
    },
    renderResult(result, options, theme, ctx) {
      const state = ctx.state as ActivityState
      state.outcome = options.isPartial ? undefined : outcomeOf(name, result, ctx.isError)

      if (!deliberateDetails(ctx, !options.isPartial)) {
        return hidden
      }

      if (ctx.isError && fileChange(name)) {
        return notApplied(name, ctx.args, result, theme)
      }

      return (
        base?.renderResult?.(result, options, theme, detailContext(name, ctx)) ??
        section(
          ctx.isError ? 'Error' : 'Result',
          result.content.flatMap((part) => (part.type === 'text' ? [prettyBlock(part.text)] : [])),
          theme,
        )
      )
    },
  }
}

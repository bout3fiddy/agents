import {
  AssistantMessageComponent,
  ToolExecutionComponent,
  UserMessageComponent,
  type ExtensionAPI,
  type Theme,
} from '@earendil-works/pi-coding-agent'
import {
  Container,
  MouseRegion,
  sliceByColumn,
  stripTerminalSequences,
  visibleWidth,
  type Component,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from '@earendil-works/pi-tui'
import { invariant } from './invariant.ts'

/**
 * Conversation layout for Pi's transcript and composer.
 *
 * Assistant prose, tool activity and the composer share one text column: Pi's own one-cell
 * margin. User messages use a fitted, padded surface against the chat's right edge. Pi wraps
 * their Markdown at the inner width. The caption belongs to the layout, not the message.
 *
 * Pi exposes no hook for message layout. Its interactive mode mounts one component tree on the
 * renderer: the document (header, resources, chat) first, then the input dock containers. This
 * module decorates the chat container and the editor's container on that instance, without
 * touching Pi's classes, and removes the decoration on shutdown. `tests/transcript-layout.test.ts`
 * fails if a Pi update moves either container.
 */
export const textColumn = 1

/** Below this width the composer keeps Pi's own layout. */
export const layoutMinimum = 24

// Two gutters, a wide glyph and the five-cell clock must fit.
const transcriptMinimum = 8

/** In a split pane use the available width rather than squeezing text below this size. */
const comfortableWidth = 32

/** The widest a bubble grows, in percent of the chat width. */
export const bubbleShare = 80

/** Cells between a bubble and the right edge of the chat, matching the left margin. */
export const rightInset = 1

/** Horizontal padding cells a bubble adds around its text, per row. */
const bubbleFrame = 4

const decorated = Symbol.for('pi-harness.transcript-layout')

const escape = String.fromCharCode(27)
const bell = String.fromCharCode(7)

/** Ends any style or hyperlink a cropped row left open, before the bubble's right padding. */
const reset = escape + '[0m' + escape + ']8;;' + bell

/** OSC 133 prompt-zone markers. Pi's renderers only recognize them at the start of a line. */
export const zonePrefix = new RegExp(`^(?:${escape}\\]133;[ABC](?:${bell}|${escape}\\\\))+`)

/** Kitty and iTerm2 image sequences: rows below them are reserved for the image. */
function imageRow(line: string) {
  return line.includes(escape + '_G') || line.includes(escape + ']1337;File=')
}

export type Speaker = 'user' | 'assistant' | 'tool' | 'other'

/**
 * Rows a block shows. The child's own row 0 is shown at row `row` (negative when its first rows
 * were trimmed) and its column 0 at column `left`.
 */
export type Placed = { lines: string[]; left: number; row: number }

/** One transcript block as shown, with the child's own output it was placed from. */
type Block = Placed & {
  child: Component
  speaker: Speaker
  width: number
  childWidth: number
  source: readonly string[]
  timestamp: unknown
  region: MouseRegion
}

type Frame = { width: number; blocks: Block[]; tops: number[]; lines: readonly string[] }

type Layout = {
  render(width: number): readonly string[]
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined
  invalidate(): void
}

type Decorated = Container & { [decorated]?: Layout }

type Editor = Component & {
  getText(): string
  getPaddingX(): number
  borderColor?: (text: string) => string
}

export function speakerOf(child: Component): Speaker {
  if (child instanceof UserMessageComponent) {
    return 'user'
  }

  if (child instanceof AssistantMessageComponent) {
    return 'assistant'
  }

  return child instanceof ToolExecutionComponent ? 'tool' : 'other'
}

/** One blank row separates blocks, except between consecutive tool rows: they form a group. */
export function separated(before: Speaker, after: Speaker) {
  return !(before === 'tool' && after === 'tool')
}

/**
 * Cells a block already leaves before its text. Pi pads messages and framed tool output by its
 * `outputPad` setting; a tool that renders its own shell, as the harness's activity rows do,
 * starts at its first cell.
 */
export function leadingPad(child: Component) {
  if (child instanceof ToolExecutionComponent) {
    const definition = Reflect.get(child, 'toolDefinition') as { renderShell?: string } | undefined

    if (definition?.renderShell === 'self') {
      return 0
    }
  }

  return Reflect.get(child, 'outputPad') === 0 ? 0 : 1
}

function plain() {
  return Boolean(process.env.NO_COLOR)
}

/** A spacer row: no visible text and no styling, so dropping it loses nothing. */
function emptyRow(line: string) {
  const rest = line.replace(zonePrefix, '')
  return !rest.includes(escape) && rest.trim() === ''
}

/** A row with no visible text. Used only for the padding rows of Pi's user message panel. */
function textlessRow(line: string) {
  return stripTerminalSequences(line).trim() === ''
}

function sameRows(before: readonly string[], after: readonly string[]) {
  return (
    before === after ||
    (before.length === after.length && before.every((line, index) => line === after[index]))
  )
}

function zoneMarkers(lines: readonly string[]) {
  return lines.map((line) => zonePrefix.exec(line)?.[0] ?? '').join('')
}

type Trimmed = {
  first: number
  lead: string
  trail: string
  rows: { own: string; text: string }[]
}

/**
 * A block's rows without its own spacer rows, each split from its prompt markers. The markers of
 * trimmed rows are kept in `lead` and `trail`, so prompt navigation still finds every turn. Rows
 * after an image are kept: they reserve the image's height.
 */
function trim(source: readonly string[], spacer: (line: string) => boolean): Trimmed {
  let first = 0

  while (first < source.length && spacer(source[first]!)) {
    first++
  }

  let last = source.length - 1

  if (!source.some(imageRow)) {
    while (last >= first && spacer(source[last]!)) {
      last--
    }
  }

  const rows = source.slice(first, last + 1).map((line) => {
    const own = zonePrefix.exec(line)?.[0] ?? ''
    return { own, text: line.slice(own.length) }
  })
  invariant(rows.length <= source.length, 'Trimming never adds rows')
  const lead = zoneMarkers(source.slice(0, first))
  return { first, lead, trail: zoneMarkers(source.slice(last + 1)), rows }
}

/** Assistant, tool and other blocks: spacer rows trimmed, text moved to the shared column. */
export function decorate(source: readonly string[], prefix: number): Placed {
  invariant(prefix >= 0, 'A block is never moved left of its own output')
  const { first, lead, trail, rows } = trim(source, emptyRow)
  const lines = rows.map((row, index) => {
    const markers = (index === 0 ? lead : '') + row.own + (index === rows.length - 1 ? trail : '')
    return markers + ' '.repeat(prefix) + row.text
  })
  return { lines, left: prefix, row: -first }
}

const sendTime = Symbol('user turn send time')
const sgr = new RegExp(`${escape}\\[[0-9;:]*m`, 'g')

function clock(timestamp: unknown) {
  if (typeof timestamp !== 'number' && typeof timestamp !== 'string') {
    return ''
  }

  const date = new Date(timestamp)

  if (!Number.isFinite(date.getTime())) {
    return ''
  }

  return [date.getHours(), date.getMinutes()].map((n) => String(n).padStart(2, '0')).join(':')
}

/** The widest bubble for a chat width, padding included. */
export function bubbleLimit(width: number) {
  invariant(width >= transcriptMinimum, 'A decorated chat has room for padding')
  const share = Math.floor((width * bubbleShare) / 100)
  return Math.min(100, width - textColumn - rightInset, Math.max(comfortableWidth, share))
}

/** The width Pi renders a user message at, so it wraps inside the padded surface. */
export function userWidth(width: number, pad: number) {
  return bubbleLimit(width) - bubbleFrame + 2 * pad
}

/**
 * A sent user message as a bubble against the right edge. Pi drew the message at the bubble's
 * widest inner width with its own panel padding; each row is cropped to the longest row's cells
 * plus two padding cells on each side, so a short message gets a small bubble and the panel
 * colour fills it evenly.
 */
export function bubble(
  source: readonly string[],
  width: number,
  pad: number,
  theme: Theme,
  timestamp?: unknown,
) {
  const inner = bubbleLimit(width) - bubbleFrame
  invariant(inner >= 1, 'A bubble has room for text')
  const { first, lead, trail, rows } = trim(source, textlessRow)

  if (rows.length === 0) {
    return { lines: [], left: 0, row: 0 }
  }

  const used = rows.reduce(
    (max, row) => Math.max(max, visibleWidth(stripTerminalSequences(row.text).trimEnd()) - pad),
    1,
  )
  const content = Math.min(inner, used)
  const left = width - rightInset - (content + bubbleFrame)
  const indent = ' '.repeat(left)
  const background = plain() ? '' : theme.getBgAnsi('userMessageBg')
  const paint = (cells: string) => (background ? background + cells + escape + '[49m' : cells)
  const cushion = indent + paint(' '.repeat(content + bubbleFrame))
  const middle = rows.map((row, index) => {
    const cells = sliceByColumn(row.text, pad, content, true)
    const fill = ' '.repeat(2 + Math.max(0, content - visibleWidth(cells)))
    const own = index === 0 || index === rows.length - 1 ? '' : row.own
    return own + indent + paint('  ' + (cells + reset).replace(sgr, '$&' + background) + fill)
  })

  // Prompt markers belong at the start of the bubble's first and last rows.
  const opening = lead + (rows[0]?.own ?? '')
  const closing = (rows.length > 1 ? rows.at(-1)!.own : '') + trail
  const time = clock(timestamp)
  const caption =
    time && ' '.repeat(width - rightInset - time.length) + (plain() ? time : theme.fg('dim', time))
  const lines = [opening + cushion, ...middle, closing + cushion, ...(caption ? [caption] : [])]
  invariant(
    lines.every((line) => visibleWidth(line) <= width - rightInset),
    'A bubble fits inside the chat',
  )
  return { lines, left: pad >= 1 ? left + 2 - pad : left + 2, row: 1 - first }
}

class TranscriptLayout implements Layout {
  private blocks = new WeakMap<Component, Block>()
  private frame?: Frame

  constructor(
    private readonly chat: Container,
    private readonly theme: Theme,
    private readonly historyTime: (id: string) => number | undefined,
  ) {}

  invalidate() {
    this.blocks = new WeakMap()
    this.frame = undefined
    Container.prototype.invalidate.call(this.chat)
  }

  private block(child: Component, width: number): Block {
    const speaker = speakerOf(child)
    const pad = leadingPad(child)
    const prefix = textColumn - pad
    const childWidth = speaker === 'user' ? userWidth(width, pad) : width - prefix
    const source = child.render(childWidth)
    const cached = this.blocks.get(child)

    // Some components draw a fresh array of the same rows each frame; reuse their block too.
    const timestamp =
      speaker === 'user'
        ? (Reflect.get(child, sendTime) ??
          cached?.timestamp ??
          this.historyTime(Reflect.get(child, 'messageId')) ??
          Reflect.get(child, 'timestamp'))
        : undefined

    if (
      cached?.width === width &&
      cached.speaker === speaker &&
      cached.timestamp === timestamp &&
      sameRows(cached.source, source)
    ) {
      return cached
    }

    const placed =
      speaker !== 'user'
        ? decorate(source, prefix)
        : bubble(source, width, pad, this.theme, timestamp)
    const region = cached?.region ?? new MouseRegion(child, () => undefined)
    const block = { ...placed, child, speaker, width, childWidth, source, timestamp, region }
    this.blocks.set(child, block)
    return block
  }

  render(width: number): readonly string[] {
    if (width < transcriptMinimum) {
      this.frame = undefined
      return Container.prototype.render.call(this.chat, width)
    }

    const blocks = this.chat.children
      .map((child) => this.block(child, width))
      .filter((block) => block.lines.length > 0)
    const previous = this.frame

    if (
      previous?.width === width &&
      previous.blocks.length === blocks.length &&
      previous.blocks.every((block, index) => block === blocks[index])
    ) {
      return previous.lines
    }

    const lines: string[] = []
    const tops: number[] = []

    for (const [index, block] of blocks.entries()) {
      if (index > 0 && separated(blocks[index - 1]!.speaker, block.speaker)) {
        lines.push('')
      }

      tops.push(lines.length)
      lines.push(...block.lines)
    }

    invariant(tops.length === blocks.length, 'Every shown block has a first row')
    this.frame = { width, blocks, tops, lines }
    return lines
  }

  handleMouse(event: TuiMouseEvent) {
    if (event.width < transcriptMinimum) {
      return Container.prototype.handleMouse.call(this.chat, event)
    }

    if (event.y < 0 || event.y >= event.height) {
      return undefined
    }

    if (this.frame?.width !== event.width) {
      this.render(event.width)
    }

    const frame = this.frame
    invariant(frame?.width === event.width, 'A frame exists for the event width')
    const index = frame.tops.findLastIndex((top) => top <= event.y)
    const block = frame.blocks[index]

    if (!block || event.y >= frame.tops[index]! + block.lines.length || event.x < block.left) {
      return undefined
    }

    const y = event.y - frame.tops[index]! - block.row

    if (y < 0 || y >= block.source.length) {
      return undefined
    }

    return block.region.handleMouse({
      ...event,
      x: event.x - block.left,
      y,
      width: block.childWidth,
      height: block.source.length,
    })
  }
}

function isEditor(component: Component | undefined): component is Editor {
  const candidate = component as Partial<Editor> | undefined
  return typeof candidate?.getText === 'function' && typeof candidate.getPaddingX === 'function'
}

/**
 * The composer's text starts at the transcript's text column, so the draft and the messages
 * line up. Its borders extend across the added cells. With the editor's own padding at or past
 * the column, or with a dialog in place of the editor, Pi's drawing is used unchanged.
 */
class ComposerLayout implements Layout {
  private cache?: { source: readonly string[]; prefix: number; lines: readonly string[] }
  private region?: { editor: Editor; region: MouseRegion }

  constructor(private readonly dock: Container) {}

  invalidate() {
    this.cache = undefined
    Container.prototype.invalidate.call(this.dock)
  }

  private editor() {
    const [child] = this.dock.children
    const editor = this.dock.children.length === 1 && isEditor(child) ? child : undefined
    return editor && textColumn - editor.getPaddingX() > 0 ? editor : undefined
  }

  render(width: number): readonly string[] {
    const editor = this.editor()

    if (!editor || width < layoutMinimum) {
      return Container.prototype.render.call(this.dock, width)
    }

    const prefix = textColumn - editor.getPaddingX()
    const source = editor.render(width - prefix)

    if (this.cache?.source === source && this.cache.prefix === prefix) {
      return this.cache.lines
    }

    const style = (text: string) =>
      editor.borderColor && !plain() ? editor.borderColor(text) : text
    const rows = Reflect.get(editor, 'renderedVisibleLineCount')
    const bottom = typeof rows === 'number' ? rows + 1 : -1
    const lines = source.map((line, row) =>
      row === 0 || row === bottom ? style('─'.repeat(prefix)) + line : ' '.repeat(prefix) + line,
    )
    this.cache = { source, prefix, lines }
    return lines
  }

  handleMouse(event: TuiMouseEvent) {
    const editor = this.editor()

    if (!editor || event.width < layoutMinimum) {
      return Container.prototype.handleMouse.call(this.dock, event)
    }

    if (this.region?.editor !== editor) {
      this.region = { editor, region: new MouseRegion(editor, () => undefined) }
    }

    const prefix = textColumn - editor.getPaddingX()
    return this.region.region.handleMouse({
      ...event,
      x: Math.max(0, event.x - prefix),
      width: event.width - prefix,
    })
  }
}

function attach(container: Decorated, layout: Layout) {
  invariant(!claimed(container), 'Only an undecorated or harness-decorated container is decorated')
  container[decorated] = layout
  Object.assign(container, {
    render: (width: number) => layout.render(width),
    handleMouse: (event: TuiMouseEvent) => layout.handleMouse(event),
    invalidate: () => layout.invalidate(),
  })
}

function detach(container: Decorated) {
  if (container[decorated]) {
    delete container[decorated]
    Reflect.deleteProperty(container, 'render')
    Reflect.deleteProperty(container, 'handleMouse')
    Reflect.deleteProperty(container, 'invalidate')
  }
}

/** Pi's chat container and input dock container on this renderer, or nothing if Pi changed. */
export function conversationContainers(tui: TUI) {
  const [document] = tui.children
  const chat = document instanceof Container ? document.children.at(-1) : undefined
  const dock = tui.children.find(
    (child) =>
      child instanceof Container && child.children.length === 1 && isEditor(child.children[0]),
  )

  if (!(chat instanceof Container) || !(dock instanceof Container) || chat === dock) {
    return undefined
  }

  return { chat, dock }
}

/** Another extension already replaced this container's drawing: leave it alone. */
function claimed(container: Decorated) {
  return Object.hasOwn(container, 'render') && container[decorated] === undefined
}

export function attachConversationLayout(
  tui: TUI,
  theme: Theme,
  historyTime: (id: string) => number | undefined,
) {
  const found = conversationContainers(tui)

  if (!found || claimed(found.chat) || claimed(found.dock)) {
    return false
  }

  attach(found.chat, new TranscriptLayout(found.chat, theme, historyTime))
  attach(found.dock, new ComposerLayout(found.dock))
  tui.requestRender()
  return true
}

export function detachConversationLayout(tui: TUI) {
  for (const child of tui.children) {
    if (child instanceof Container) {
      detach(child)

      for (const nested of child.children) {
        if (nested instanceof Container) {
          detach(nested)
        }
      }
    }
  }

  tui.requestRender()
}

export function registerTranscriptLayout(pi: ExtensionAPI) {
  let mounted: TUI | undefined

  const release = () => {
    if (mounted) {
      detachConversationLayout(mounted)
    }

    mounted = undefined
  }

  pi.on('session_start', (_event, ctx) => {
    release()

    if (ctx.mode !== 'tui' || !ctx.hasUI || process.env.PI_HARNESS_WORKER) {
      return
    }

    // A widget is the extension API's route to the renderer. This one draws no rows.
    ctx.ui.setWidget(
      'pi-conversation-layout',
      (tui, theme) => {
        mounted = attachConversationLayout(tui, theme, (id) => {
          const entry = id && ctx.sessionManager.getEntry(id)
          return entry && entry.type === 'message' && entry.message.role === 'user'
            ? entry.message.timestamp
            : undefined
        })
          ? tui
          : undefined
        return { render: () => [], invalidate() {}, dispose: release }
      },
      { placement: 'belowEditor' },
    )
  })

  // Live turns lack the history entry metadata Pi passes to replayed components. Bind only
  // the user component appended between this exact message's start and end events.
  let firstChild = -1
  pi.on('message_start', ({ message }) => {
    firstChild =
      message.role === 'user' && mounted
        ? (conversationContainers(mounted)?.chat.children.length ?? -1)
        : -1
  })
  pi.on('message_end', ({ message }) => {
    const chat = mounted && conversationContainers(mounted)?.chat

    if (message.role === 'user' && chat && firstChild >= 0) {
      for (const child of chat.children.slice(firstChild)) {
        if (child instanceof UserMessageComponent) {
          Reflect.set(child, sendTime, message.timestamp)
        }
      }

      mounted?.requestRender()
    }

    firstChild = -1
  })
  pi.on('session_shutdown', () => release())
}

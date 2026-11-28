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
  stripTerminalSequences,
  type Component,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from '@earendil-works/pi-tui'
import { invariant } from './invariant.ts'

/**
 * Conversation layout for Pi's transcript and composer. Every transcript block and the composer
 * share one text column: a one-cell margin, then a two-cell speaker gutter. A user turn shows
 * `›` in its gutter on a theme background; assistant prose and tool rows keep a neutral, empty
 * gutter. Wrapped rows hang under the text column because each block renders at the narrower
 * width with its own renderer. Lines are only prefixed, never re-wrapped, so ANSI styling, code,
 * tables, diffs and images keep the renderer's exact output.
 *
 * Pi exposes no hook for message layout. Its interactive mode mounts one component tree on the
 * renderer: the document (header, resources, chat) first, then the input dock containers. This
 * module decorates the chat container and the editor's container on that instance, without
 * touching Pi's classes, and removes the decoration on shutdown. `tests/transcript-layout.test.ts`
 * fails if a Pi update moves either container.
 */
export const textColumn = 3
export const userMarker = '›'

/** Below this chat width Pi's own layout is used unchanged. */
export const gutterMinimum = 24

const decorated = Symbol.for('pi-harness.transcript-layout')

const escape = String.fromCharCode(27)
const bell = String.fromCharCode(7)

/** OSC 133 prompt-zone markers. Pi's renderers only recognize them at the start of a line. */
export const zonePrefix = new RegExp(`^(?:${escape}\\]133;[ABC](?:${bell}|${escape}\\\\))+`)

/** Kitty and iTerm2 image sequences: rows below them are reserved for the image. */
function imageRow(line: string) {
  return line.includes(escape + '_G') || line.includes(escape + ']1337;File=')
}

export type Speaker = 'user' | 'assistant' | 'tool' | 'other'

/** One transcript block as shown: its rows and where they come from in the child's own output. */
type Block = {
  child: Component
  speaker: Speaker
  width: number
  prefix: number
  skip: number
  source: readonly string[]
  lines: readonly string[]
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
 * `outputPad` setting; a tool that renders its own shell, as Pi's edit tool and the harness's
 * activity rows do, starts at its first cell.
 */
function leadingPad(child: Component) {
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

function gutter(speaker: Speaker, first: boolean, prefix: number, theme: Theme) {
  invariant(prefix >= 2, 'The gutter has room for its marker')
  const cells = speaker === 'user' && first ? ' ' + userMarker + ' '.repeat(prefix - 2) : ''
  const padded = cells || ' '.repeat(prefix)

  if (speaker !== 'user' || plain()) {
    return padded
  }

  return theme.bg('userMessageBg', theme.fg('userMessageText', padded))
}

/**
 * Trim a block's own spacer rows and prefix the rest with the gutter. Prompt markers on trimmed
 * rows move to the first or last shown row so prompt navigation still finds every turn. Rows
 * after an image are kept: they reserve the image's height.
 */
export function decorate(
  source: readonly string[],
  speaker: Speaker,
  prefix: number,
  theme: Theme,
): { skip: number; lines: string[] } {
  const spacer = speaker === 'user' ? textlessRow : emptyRow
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

  const lead = zoneMarkers(source.slice(0, first))
  const trail = zoneMarkers(source.slice(last + 1))
  const kept = source.slice(first, last + 1)
  const lines = kept.map((line, index) => {
    const own = zonePrefix.exec(line)?.[0] ?? ''
    const markers = (index === 0 ? lead : '') + own + (index === kept.length - 1 ? trail : '')
    return markers + gutter(speaker, index === 0, prefix, theme) + line.slice(own.length)
  })
  invariant(lines.length <= source.length, 'Decoration never adds rows')
  return { skip: first, lines }
}

class TranscriptLayout implements Layout {
  private blocks = new WeakMap<Component, Block>()
  private frame?: Frame

  constructor(
    private readonly chat: Container,
    private readonly theme: Theme,
  ) {}

  invalidate() {
    this.blocks = new WeakMap()
    this.frame = undefined
    Container.prototype.invalidate.call(this.chat)
  }

  private block(child: Component, width: number): Block {
    const speaker = speakerOf(child)
    const prefix = textColumn - leadingPad(child)
    const source = child.render(width - prefix)
    const cached = this.blocks.get(child)

    // Some components draw a fresh array of the same rows each frame; reuse their block too.
    if (cached?.width === width && cached.speaker === speaker && sameRows(cached.source, source)) {
      return cached
    }

    const { skip, lines } = decorate(source, speaker, prefix, this.theme)
    const region = cached?.region ?? new MouseRegion(child, () => undefined)
    const block = { child, speaker, width, prefix, skip, source, lines, region }
    this.blocks.set(child, block)
    return block
  }

  render(width: number): readonly string[] {
    if (width < gutterMinimum) {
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
    if (event.width < gutterMinimum) {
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

    if (!block || event.y >= frame.tops[index]! + block.lines.length || event.x < block.prefix) {
      return undefined
    }

    return block.region.handleMouse({
      ...event,
      x: event.x - block.prefix,
      y: event.y - frame.tops[index]! + block.skip,
      width: event.width - block.prefix,
      height: block.source.length,
    })
  }
}

function isEditor(component: Component | undefined): component is Editor {
  const candidate = component as Partial<Editor> | undefined
  return typeof candidate?.getText === 'function' && typeof candidate.getPaddingX === 'function'
}

/**
 * The composer uses the transcript's text column: `›` in the gutter of its first row, wrapped
 * and later rows hanging under the text. At padding 0 or 1 it wraps at the same width as a user
 * turn. Its borders extend across the gutter. Dialogs that replace the editor are left alone.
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
    return this.dock.children.length === 1 && isEditor(child) ? child : undefined
  }

  private prefix(editor: Editor) {
    return Math.max(2, textColumn - editor.getPaddingX())
  }

  render(width: number): readonly string[] {
    const editor = this.editor()

    if (!editor || width < gutterMinimum) {
      return Container.prototype.render.call(this.dock, width)
    }

    const prefix = this.prefix(editor)
    const source = editor.render(width - prefix)

    if (this.cache?.source === source && this.cache.prefix === prefix) {
      return this.cache.lines
    }

    const style = (text: string) =>
      editor.borderColor && !plain() ? editor.borderColor(text) : text
    const rows = Reflect.get(editor, 'renderedVisibleLineCount')
    const bottom = typeof rows === 'number' ? rows + 1 : -1
    const lines = source.map((line, row) => {
      if (row === 0 || row === bottom) {
        return style('─'.repeat(prefix)) + line
      }

      return (
        (row === 1 ? ' ' + style(userMarker) + ' '.repeat(prefix - 2) : ' '.repeat(prefix)) + line
      )
    })
    this.cache = { source, prefix, lines }
    return lines
  }

  handleMouse(event: TuiMouseEvent) {
    const editor = this.editor()

    if (!editor || event.width < gutterMinimum) {
      return Container.prototype.handleMouse.call(this.dock, event)
    }

    if (this.region?.editor !== editor) {
      this.region = { editor, region: new MouseRegion(editor, () => undefined) }
    }

    const prefix = this.prefix(editor)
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

export function attachConversationLayout(tui: TUI, theme: Theme) {
  const found = conversationContainers(tui)

  if (!found || claimed(found.chat) || claimed(found.dock)) {
    return false
  }

  attach(found.chat, new TranscriptLayout(found.chat, theme))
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
        mounted = attachConversationLayout(tui, theme) ? tui : undefined
        return { render: () => [], invalidate() {}, dispose: release }
      },
      { placement: 'belowEditor' },
    )
  })
  pi.on('session_shutdown', () => release())
}

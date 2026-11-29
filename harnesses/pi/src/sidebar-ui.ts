import type { Theme } from '@earendil-works/pi-coding-agent'
import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type Focusable,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from '@earendil-works/pi-tui'
import { invariant } from './invariant.ts'
import {
  noticeGroup,
  workerGroup,
  type Notice,
  type NoticeGroup,
  type SidebarEntry,
  type SidebarModel,
  type WorkerGroup,
} from './sidebar-model.ts'
import { checkLine, glyphs, toneColor } from './sidebar-notices.ts'

/** The rail's default width, the widths /sidebar wider and narrower step through, and the chat. */
export const sidebarColumns = 34
export const railLimits = { min: 26, max: 58, step: 8 }
export const chatColumns = 80

/** Columns a shown rail tolerates below its threshold, so a resize near it does not flap. */
const hysteresis = 6

/**
 * Whether the rail fits right of the chat. Showing it needs room for 80 chat cells; once
 * shown it stays until the terminal is a few columns narrower than that.
 */
export function railFits(columns: number, rail: number, shown: boolean): boolean {
  invariant(rail >= railLimits.min && rail <= railLimits.max, 'The rail width is clamped')
  const show = chatColumns + rail
  return columns >= (shown ? show - hysteresis : show)
}

export type SidebarTab = 'workers' | 'notifications'
type Color = Parameters<Theme['fg']>[0]
export type GroupId = WorkerGroup | NoticeGroup

/** Wider terminals give wrapped task names more room; explicit widths stay fixed. */
export function preferredColumns(columns: number) {
  return columns >= 176 ? railLimits.max : columns >= 140 ? 46 : sidebarColumns
}

const groups: Record<SidebarTab, [GroupId, string][]> = {
  workers: [
    ['current', 'Current'],
    ['failed', 'Failed'],
    ['done', 'Done'],
    ['cancelled', 'Cancelled'],
  ],
  notifications: [
    ['needs', 'Needs you'],
    ['unread', 'Unread'],
    ['read', 'Read'],
  ],
}

const headingColor: Record<GroupId, Color> = {
  current: 'accent',
  failed: 'error',
  done: 'text',
  cancelled: 'text',
  needs: 'warning',
  unread: 'accent',
  read: 'text',
}

/**
 * Which groups are open and which show every row. Shared by the rail and its drawer, so a
 * fold survives resizes, the drawer and refreshes. Recent outcomes start visible.
 */
export class SidebarFolds {
  readonly open: Record<GroupId, boolean> = {
    current: true,
    failed: true,
    done: true,
    cancelled: false,
    needs: true,
    unread: true,
    read: false,
  }
  readonly full = new Set<GroupId>()
  revision = 0

  toggle(group: GroupId) {
    this.open[group] = !this.open[group]
    this.revision++
  }

  expand(group: GroupId) {
    this.full.add(group)
    this.revision++
  }
}

type Item =
  | { kind: 'group'; key: string; group: GroupId; label: string; count: number }
  | { kind: 'entry'; key: string; entry: SidebarEntry | Notice }
  | { kind: 'more'; key: string; group: GroupId; hidden: number; firstHidden: string }

type Line = { text: string; item: number }

type Actions = {
  open(key: string): void

  /** Give keyboard focus back to the editor; `forward` is a key the sidebar did not use. */
  leave(forward?: string): void
}

const handled: TuiMouseEventResult = { handled: true, render: true }

/** Cells before sidebar content: the border facing the chat and one space. */
const leftEdge = 2

/** Cells before a row's text: the selection mark, the state glyph and a space. */
const rowIndent = 3

function pad(line: string, width: number) {
  const clipped = truncateToWidth(line, Math.max(0, width))
  return clipped + ' '.repeat(Math.max(0, width - visibleWidth(clipped)))
}

/**
 * Word-wrapped text in at most `limit` lines. Only text past the last line is elided, so a
 * short state and the start of every title stay whole.
 */
function wrapped(text: string, width: number, limit: number) {
  const lines = wrapTextWithAnsi(text, Math.max(4, width))

  if (lines.length <= limit) {
    return lines
  }

  const rest = truncateToWidth(lines.slice(limit - 1).join(' '), Math.max(4, width))
  return [...lines.slice(0, limit - 1), rest]
}

/**
 * The Workers and Notifications rail. It never takes focus on its own: clicks act without
 * moving keyboard focus. Esc or an unused key returns focus to the editor.
 */
export class SidebarView implements Component, Focusable {
  focused = false
  tab: SidebarTab = 'workers'
  private readonly selected: Record<SidebarTab, string | undefined> = {
    workers: undefined,
    notifications: undefined,
  }
  private width = sidebarColumns
  private hits: { row: number; tab?: SidebarTab; item?: Item; from?: number; to?: number }[] = []
  private cache?: { key: string; lines: string[] }

  constructor(
    private readonly model: SidebarModel,
    private readonly theme: Theme,
    private readonly rows: () => number,
    private readonly actions: Actions,
    readonly folds: SidebarFolds = new SidebarFolds(),
  ) {}

  invalidate() {
    this.cache = undefined
  }

  /** Every row the current tab lists, grouped, with folded and bounded groups collapsed. */
  items(): Item[] {
    const entries: (SidebarEntry | Notice)[] =
      this.tab === 'workers' ? this.model.workers() : this.model.notices()
    const of = (entry: SidebarEntry | Notice): GroupId =>
      this.tab === 'workers' ? workerGroup(entry) : noticeGroup(entry as Notice)
    const items: Item[] = []

    const sections = groups[this.tab]
      .map(([group, label]) => ({
        group,
        label,
        members: entries.filter((entry) => of(entry) === group),
        count: 0,
      }))
      .filter(({ members }) => members.length)
    let room = this.rows() - 5 - sections.length
    const inner = Math.max(4, this.width - leftEdge)

    // Reserve an overflow row for each open section. Give each a preview, then spend the
    // remaining cells in urgency order. The last entry replaces the overflow row.

    for (const section of sections) {
      if (this.folds.open[section.group]) {
        room--
      }
    }

    const allocate = (section: (typeof sections)[number], preview: boolean) => {
      if (!this.folds.open[section.group]) {
        return
      }

      while (section.count < section.members.length) {
        const entry = section.members[section.count]!
        const item = { kind: 'entry' as const, key: entry.key, entry }
        const cost =
          this.renderItem(item, false, inner).length -
          Number(section.count + 1 === section.members.length)

        if (!preview && !this.folds.full.has(section.group) && cost > room) {
          break
        }

        section.count++
        room -= cost

        if (preview) {
          break
        }
      }
    }
    sections.forEach((section) => allocate(section, true))
    sections.forEach((section) => allocate(section, false))

    for (const { group, label, members, count } of sections) {
      items.push({ kind: 'group', key: `group:${group}`, group, label, count: members.length })

      if (!this.folds.open[group]) {
        continue
      }

      const shown = members.slice(0, count)
      items.push(...shown.map((entry): Item => ({ kind: 'entry', key: entry.key, entry })))

      if (shown.length < members.length) {
        const hidden = members.length - shown.length
        items.push({
          kind: 'more',
          key: `more:${group}`,
          group,
          hidden,
          firstHidden: members[count]!.key,
        })
      }
    }

    invariant(
      items.filter((item) => item.kind === 'entry').length <= entries.length,
      'Every entry appears in at most one group',
    )
    return items
  }

  private index(items: Item[]) {
    const at = items.findIndex((item) => item.key === this.selected[this.tab])
    return at >= 0
      ? at
      : Math.max(
          0,
          items.findIndex((item) => item.kind === 'entry'),
        )
  }

  selectedKey(): string | undefined {
    const items = this.items()
    const item = items[this.index(items)]
    return item?.kind === 'entry' ? item.key : undefined
  }

  switchTo(tab: SidebarTab) {
    this.tab = tab
    this.cache = undefined
  }

  private move(delta: number) {
    const items = this.items()

    if (items.length) {
      const next = Math.max(0, Math.min(items.length - 1, this.index(items) + delta))
      this.selected[this.tab] = items[next]!.key
    }

    this.cache = undefined
  }

  /** A heading folds or unfolds, "+N more" shows the rest, an entry opens its pop-out. */
  private activate(item: Item | undefined) {
    if (item?.kind === 'group') {
      this.folds.toggle(item.group)
    } else if (item?.kind === 'more') {
      this.folds.expand(item.group)
      this.selected[this.tab] = item.firstHidden
    } else if (item) {
      this.actions.open(item.key)
    }
  }

  handleInput(data: string): void {
    if (matchesKey(data, 'escape')) {
      this.actions.leave()
    } else if (matchesKey(data, 'up') || data === 'k') {
      this.move(-1)
    } else if (matchesKey(data, 'down') || data === 'j') {
      this.move(1)
    } else if (matchesKey(data, 'tab') || matchesKey(data, 'left') || matchesKey(data, 'right')) {
      this.switchTo(this.tab === 'workers' ? 'notifications' : 'workers')
    } else if (matchesKey(data, 'enter') || data === ' ') {
      const items = this.items()
      this.activate(items[this.index(items)])
    } else if (data === 'a' && this.tab === 'notifications') {
      this.model.markAllRead()
    } else {

      // Typing goes to the editor. The key is delivered there, not swallowed.
      this.actions.leave(data)
    }

    this.cache = undefined
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === 'wheel' && event.wheelDelta) {
      this.move(event.wheelDelta < 0 ? -1 : 1)
      return handled
    }

    if (event.button !== 'left') {
      return undefined
    }

    // Claim the press so the renderer does not start a text selection and sends the click here.
    if (event.type !== 'click') {
      return { handled: true, render: false }
    }

    const hit = this.hits.find(
      (item) =>
        item.row === event.y &&
        (item.from === undefined || (event.x >= item.from && event.x < (item.to ?? 0))),
    )

    if (hit?.tab) {
      this.switchTo(hit.tab)
    } else if (hit?.item) {
      this.selected[this.tab] = hit.item.key
      this.activate(hit.item)
    }

    this.cache = undefined
    return handled
  }

  render(width: number): string[] {
    this.width = width
    const height = Math.max(1, this.rows())
    const key = [
      this.model.revision,
      this.folds.revision,
      width,
      height,
      this.focused,
      this.tab,
      this.selected[this.tab],
    ]
      .map(String)
      .join(':')

    if (this.cache?.key === key) {
      return this.cache.lines
    }

    this.hits = []
    const inner = Math.max(4, width - leftEdge)
    const body = [this.renderTabs(inner), this.theme.fg('borderMuted', '─'.repeat(inner))]
    const footer = this.renderFooter(inner)
    body.push(...this.renderItems(inner, height - body.length - footer.length, body.length))

    while (body.length < height - footer.length) {
      body.push('')
    }

    // The rail sits right of the chat, so its border faces the chat; focus brightens it.
    const edge = this.theme.fg(this.focused ? 'borderAccent' : 'borderMuted', '│')
    const lines = [...body, ...footer].slice(0, height).map((line) => pad(edge + ' ' + line, width))
    invariant(lines.length === height, 'The sidebar fills its column exactly')
    this.cache = { key, lines }
    return lines
  }

  private renderTabs(width: number) {
    const tabs: [SidebarTab, string, number][] = [
      ['workers', 'Workers', this.model.active()],
      ['notifications', 'Notifications', this.model.badge()],
    ]
    let column = leftEdge
    let line = ''

    for (const [tab, label, count] of tabs) {
      const text = ` ${label}${count ? ` ${count}` : ''} `
      const active = tab === this.tab
      this.hits.push({ row: 0, tab, from: column, to: column + visibleWidth(text) })
      line += active ? this.theme.inverse(this.theme.bold(text)) : this.theme.fg('text', text)
      line += ' '
      column += visibleWidth(text) + 1
    }

    return truncateToWidth(line, width)
  }

  private renderItems(width: number, space: number, top: number): string[] {
    const items = this.items()

    if (!items.length) {
      const empty =
        this.tab === 'workers'
          ? ['No background work yet.', 'Jobs and project requests appear here as they run.']
          : ['Nothing new.', 'Job outcomes, replies and decisions appear here.']
      return empty.flatMap((line) => wrapTextWithAnsi(this.theme.fg('muted', line), width))
    }

    const selected = this.index(items)
    const lines: Line[] = items.flatMap((item, index) =>
      this.renderItem(item, index === selected && this.focused, width).map((text) => ({
        text,
        item: index,
      })),
    )

    // Keep the selected item's lines in view; a last line says when more rows are below.
    const first = lines.findIndex((line) => line.item === selected)
    const last = lines.findLastIndex((line) => line.item === selected)
    const room = lines.length > space ? Math.max(1, space - 1) : space
    const start = Math.max(0, Math.min(first, last - room + 1, lines.length - room))
    const visible = lines.slice(start, start + room)
    visible.forEach((line, offset) => this.hits.push({ row: top + offset, item: items[line.item] }))
    const below = lines.length - start - visible.length
    const more = below > 0 ? [this.theme.fg('muted', `   ↓ ${below} more line(s)`)] : []
    return [...visible.map((line) => line.text), ...more]
  }

  private renderItem(item: Item, chosen: boolean, width: number): string[] {
    const mark = chosen ? '›' : ' '

    if (item.kind === 'group') {
      const fold = this.folds.open[item.group] ? '▾' : '▸'
      const text = `${mark}${fold} ${item.label} ${item.count}`
      return [this.theme.fg(headingColor[item.group], this.theme.bold(text))]
    }

    if (item.kind === 'more') {
      return [this.theme.fg('text', `${mark}  +${item.hidden} more · show all`)]
    }

    return this.tab === 'workers'
      ? this.workerRow(item.entry, mark, chosen, width)
      : this.noticeRow(item.entry as Notice, mark, chosen, width)
  }

  /** The title leads. Only active work needs a stage below its title. */
  private workerRow(entry: SidebarEntry, mark: string, chosen: boolean, width: number) {
    const room = width - rowIndent
    const title = chosen ? this.theme.bold(entry.title) : entry.title
    const lines = wrapped(this.theme.fg('text', title), room, 2)
    const glyph = this.theme.fg(toneColor(entry), glyphs[entry.tone])
    const rows = lines.map(
      (line, index) => (index ? ' '.repeat(rowIndent) : `${mark}${glyph} `) + line,
    )

    const context = workerGroup(entry) === 'current' ? entry.state : ''

    const project = chosen || entry.key.startsWith('outgoing:') ? entry.project : ''

    if (context || project) {
      const where = [context, project].filter(Boolean).join(' · ')
      rows.push(this.theme.fg('muted', truncateToWidth(`   ${where}`, width)))
    }

    return rows
  }

  private noticeRow(entry: Notice, mark: string, chosen: boolean, width: number) {
    const room = width - rowIndent
    const unread = entry.unread ? '• ' : ''
    const title = entry.unread || chosen ? this.theme.bold(`${unread}${entry.title}`) : entry.title
    const glyph = this.theme.fg(toneColor(entry), glyphs[entry.tone])
    const rows = wrapped(this.theme.fg('text', title), room, 2).map(
      (line, index) => (index ? ' '.repeat(rowIndent) : `${mark}${glyph} `) + line,
    )
    const second = entry.action
      ? `Needs you · ${entry.project}`
      : `${entry.project} · ${entry.state}`
    const color = entry.action ? 'warning' : 'muted'
    rows.push(this.theme.fg(color, truncateToWidth(' '.repeat(rowIndent) + second, width)))
    return rows
  }

  private renderFooter(width: number) {
    const readAll = this.tab === 'notifications' && this.model.unread() ? ' · a read all' : ''
    const help = this.focused
      ? ['↑↓ select · Enter open or fold', `Tab switch · Esc editor${readAll}`]
      : ['Click a row or a heading', 'F6 to browse']
    return [
      this.theme.fg('borderMuted', '─'.repeat(width)),
      ...help.map((line) => this.theme.fg('muted', line)),
    ]
  }
}

/**
 * The pop-out for one worker or notice. It reads the entry live from the model, so progress
 * keeps updating while it is open. It shows the full title, what is happening or came of it,
 * the checks and what is needed from you; secondary facts appear on demand. It never shows
 * worker traces: /workers is the deliberate place for those. Esc, Enter or q closes it.
 */
export class DetailView implements Component, Focusable {
  focused = false
  showMeta = false
  private offset = 0
  private bodyLength = 0
  private metaRow = -1

  constructor(
    private readonly model: SidebarModel,
    readonly key: string,
    private readonly theme: Theme,
    private readonly rows: () => number,
    private readonly close: () => void,
  ) {}

  invalidate() {}

  handleInput(data: string) {
    if (matchesKey(data, 'escape') || matchesKey(data, 'enter') || data === 'q') {
      this.close()
    } else if (data === 'd') {
      this.showMeta = !this.showMeta
    } else if (matchesKey(data, 'up') || data === 'k') {
      this.offset = Math.max(0, this.offset - 1)
    } else if (matchesKey(data, 'down') || data === 'j') {
      this.offset = Math.min(Math.max(0, this.bodyLength - 1), this.offset + 1)
    } else if (matchesKey(data, 'pageUp')) {
      this.offset = Math.max(0, this.offset - 10)
    } else if (matchesKey(data, 'pageDown')) {
      this.offset = Math.min(Math.max(0, this.bodyLength - 1), this.offset + 10)
    }
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === 'wheel' && event.wheelDelta) {
      this.handleInput(event.wheelDelta < 0 ? 'k' : 'j')
      return handled
    }

    if (event.button !== 'left') {
      return { handled: true, render: false }
    }

    if (event.type === 'click' && event.y === 1 && event.x >= event.width - 12) {
      this.close()
    } else if (event.type === 'click' && event.y === this.metaRow) {
      this.showMeta = !this.showMeta
    }

    return { handled: true, render: event.type === 'click' }
  }

  /** The sections, each a bold heading over readable lines. Empty sections are left out. */
  private sections(entry: SidebarEntry, width: number) {
    const lines: { text: string; meta?: true }[] = []
    const add = (text: string, color: Color) => {
      for (const line of wrapTextWithAnsi(text, Math.max(4, width - 2))) {
        lines.push({ text: '  ' + this.theme.fg(color, line) })
      }
    }
    const heading = (text: string, color: Color) => {
      lines.push({ text: '' }, { text: this.theme.fg(color, this.theme.bold(text)) })
    }

    if (entry.action) {
      heading('Needs you', 'warning')
      add(entry.action, 'text')
    }

    if (entry.detail.length) {
      const settled = entry.tone === 'done' || entry.tone === 'stopped' || entry.tone === 'failed'
      heading(settled ? 'Outcome' : 'What’s happening', 'accent')
      entry.detail.forEach((line) => add(line, 'text'))
    }

    if (entry.checks?.length) {
      heading('Checks', 'text')
      entry.checks.forEach((c) => add(checkLine(c), c.status === 'passed' ? 'success' : 'error'))
    }

    if (entry.meta?.length) {
      lines.push({ text: '' })
      const fold = this.showMeta
        ? '▾ Details · d hide'
        : `▸ Details (${entry.meta.length}) · d show`
      lines.push({ text: this.theme.fg('text', this.theme.bold(fold)), meta: true })

      if (this.showMeta) {
        entry.meta.forEach((line) => add(line, 'muted'))
      }
    }

    return lines.slice(lines[0]?.text === '' ? 1 : 0)
  }

  render(width: number): string[] {
    const entry = this.model.find(this.key)
    const inner = Math.max(1, width - 4)
    const edge = (text: string) => this.theme.fg('borderAccent', text)
    const close = '[× Close]'
    const heading = entry ? `${glyphs[entry.tone]} ${entry.title}` : 'No longer listed'
    const titleWidth = Math.max(1, inner - visibleWidth(close) - 1)
    const titles = wrapTextWithAnsi(this.theme.bold(heading), titleWidth)
    const state = entry
      ? this.theme.fg(toneColor(entry), this.theme.bold(entry.state)) +
        this.theme.fg('muted', ` · ${entry.project}`)
      : this.theme.fg('muted', 'This item has gone.')
    const header = pad(titles[0] ?? '', titleWidth) + ' ' + close

    // Only the first row is pinned: even a many-line title can scroll out of the way.
    const body = [
      ...[
        ...titles.slice(1),
        ...wrapTextWithAnsi(state, inner),
        this.theme.fg('borderMuted', '─'.repeat(inner)),
      ].map((text) => ({ text, meta: false })),
      ...(entry ? this.sections(entry, inner) : []),
    ]
    this.bodyLength = body.length
    const space = Math.max(1, Math.min(Math.floor(this.rows() * 0.9), 40) - 4)
    this.offset = Math.min(this.offset, Math.max(0, body.length - space))
    const visible = body.slice(this.offset, this.offset + space)
    const metaAt = visible.findIndex((line) => line.meta)
    this.metaRow = metaAt >= 0 ? 2 + metaAt : -1
    const position =
      body.length > space
        ? `${this.offset + 1}–${this.offset + visible.length} of ${body.length} · ↑↓ scroll · `
        : ''
    const keys = entry?.meta?.length ? 'd details · ' : ''
    const lines = [
      header,
      ...visible.map((line) => line.text),
      this.theme.fg('muted', `${position}${keys}Esc close`),
    ]
    return [
      edge(`╭${'─'.repeat(width - 2)}╮`),
      ...lines.map((line) => edge('│ ') + pad(line, inner) + edge(' │')),
      edge(`╰${'─'.repeat(width - 2)}╯`),
    ]
  }
}

/** One line above the editor when the rail does not fit beside the chat. */
export class SidebarIndicator implements Component {
  constructor(
    private readonly model: SidebarModel,
    private readonly theme: Theme,
    private readonly shown: () => boolean,
    private readonly open: () => void,
  ) {}

  invalidate() {}

  render(width: number): string[] {
    if (!this.shown()) {
      return []
    }

    const active = this.model.active()
    const badge = this.model.badge()
    const attention = this.model.workers().some((entry) => entry.action)
    const parts = [
      `Workers ${active ? `${active} current` : 'idle'}`,
      `Notifications ${badge ? `${badge} new` : 'none new'}`,
      ...(attention ? ['action needed'] : []),
    ]
    const text = `F6 browse · ${parts.join(' · ')}`
    return [truncateToWidth(this.theme.fg(attention ? 'warning' : 'text', text), width)]
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.button !== 'left') {
      return undefined
    }

    if (event.type === 'click') {
      this.open()
    }

    return { handled: true, render: event.type === 'click' }
  }
}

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
import type { Notice, SidebarEntry, SidebarModel } from './sidebar-model.ts'
import { glyphs } from './sidebar-notices.ts'

/** Columns the side-by-side sidebar takes, and the terminal width that leaves the chat enough. */
export const sidebarColumns = 34
export const wideColumns = 100

export type SidebarTab = 'workers' | 'notifications'

type Hit = { row: number; tab?: SidebarTab; key?: string; from?: number; to?: number }

type Actions = {
  open(key: string): void

  /** Give keyboard focus back to the editor; `forward` is a key the sidebar did not use. */
  leave(forward?: string): void
}

const handled: TuiMouseEventResult = { handled: true, render: true }

function pad(line: string, width: number) {
  const clipped = truncateToWidth(line, Math.max(0, width))
  return clipped + ' '.repeat(Math.max(0, width - visibleWidth(clipped)))
}

/**
 * The Workers and Notifications sidebar. It never takes focus on its own: clicks act without
 * moving keyboard focus, and only /sidebar focuses it. Esc or any key it does not use returns
 * focus to the editor, so a draft is never interrupted.
 */
export class SidebarView implements Component, Focusable {
  focused = false
  tab: SidebarTab = 'workers'
  private readonly selected: Record<SidebarTab, number> = { workers: 0, notifications: 0 }
  private hits: Hit[] = []
  private cache?: { key: string; lines: string[] }

  constructor(
    private readonly model: SidebarModel,
    private readonly theme: Theme,
    private readonly rows: () => number,
    private readonly actions: Actions,
  ) {}

  invalidate() {
    this.cache = undefined
  }

  private entries(): (SidebarEntry | Notice)[] {
    return this.tab === 'workers' ? this.model.workers() : this.model.notices()
  }

  selectedKey(): string | undefined {
    const entries = this.entries()
    return entries[Math.min(this.selected[this.tab], entries.length - 1)]?.key
  }

  switchTo(tab: SidebarTab) {
    this.tab = tab
    this.cache = undefined
  }

  private move(delta: number) {
    const count = this.entries().length
    this.selected[this.tab] = Math.max(0, Math.min(count - 1, this.selected[this.tab] + delta))
    this.cache = undefined
  }

  private openSelected() {
    const key = this.selectedKey()

    if (key) {
      this.actions.open(key)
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
    } else if (matchesKey(data, 'enter')) {
      this.openSelected()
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
    } else if (hit?.key) {
      const entries = this.entries()
      this.selected[this.tab] = Math.max(
        0,
        entries.findIndex((entry) => entry.key === hit.key),
      )
      this.actions.open(hit.key)
    }

    this.cache = undefined
    return handled
  }

  render(width: number): string[] {
    const height = Math.max(6, this.rows())
    const key = [
      this.model.revision,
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
    const inner = Math.max(4, width - 2)
    const body = [this.renderTabs(inner), this.theme.fg('dim', '─'.repeat(inner))]
    const footer = this.renderFooter(inner)
    body.push(...this.renderEntries(inner, height - body.length - footer.length, body.length))

    while (body.length < height - footer.length) {
      body.push('')
    }

    const lines = [...body, ...footer].map(
      (line) => ' ' + pad(line, inner) + this.theme.fg('borderMuted', '│'),
    )
    invariant(lines.length === height, 'The sidebar fills its column exactly')
    this.cache = { key, lines }
    return lines
  }

  private renderTabs(width: number) {
    const tabs: [SidebarTab, string, number][] = [
      ['workers', 'Workers', this.model.active()],
      ['notifications', 'Notifications', this.model.unread()],
    ]
    let column = 1
    let line = ''

    for (const [tab, label, count] of tabs) {
      const text = ` ${label}${count ? ` ${count}` : ''} `
      const active = tab === this.tab
      this.hits.push({ row: 0, tab, from: column, to: column + visibleWidth(text) })
      line += active ? this.theme.inverse(this.theme.bold(text)) : this.theme.fg('muted', text)
      line += ' '
      column += visibleWidth(text) + 1
    }

    return truncateToWidth(line, width)
  }

  private renderEntries(width: number, space: number, top: number): string[] {
    const entries = this.entries()

    if (!entries.length) {
      const empty =
        this.tab === 'workers'
          ? ['No background work yet.', 'Jobs and project requests appear here as they run.']
          : ['Nothing new.', 'Job outcomes, replies and decisions appear here.']
      return empty.flatMap((line) => wrapTextWithAnsi(this.theme.fg('dim', line), width))
    }

    const capacity = Math.max(1, Math.floor((space - 1) / 2))
    const selected = Math.min(this.selected[this.tab], entries.length - 1)
    const start = Math.max(0, Math.min(selected - capacity + 1, entries.length - capacity))
    const lines: string[] = []

    for (const [offset, entry] of entries.slice(start, start + capacity).entries()) {
      const chosen = start + offset === selected && this.focused
      const unread = 'unread' in entry && entry.unread ? '• ' : ''
      const mark = chosen ? '›' : ' '
      const title = `${mark}${glyphs[entry.tone]} ${unread}${entry.title}`
      const tone = entry.tone === 'attention' ? 'warning' : chosen ? 'accent' : 'text'
      this.hits.push({ row: top + lines.length, key: entry.key })
      lines.push(this.theme.fg(tone, chosen ? this.theme.bold(title) : title))
      this.hits.push({ row: top + lines.length, key: entry.key })
      const second = entry.action
        ? `Action needed · ${entry.project}`
        : `${entry.project} · ${entry.state}`
      lines.push(this.theme.fg(entry.action ? 'warning' : 'muted', `   ${second}`))
    }

    const hidden = entries.length - start - capacity

    if (hidden > 0) {
      lines.push(this.theme.fg('dim', `   +${hidden} more · ↓`))
    }

    return lines
  }

  private renderFooter(width: number) {
    const readAll = this.tab === 'notifications' && this.model.unread() ? ' · a read all' : ''
    const help = this.focused
      ? ['↑↓ select · Enter open', `Tab switch · Esc editor${readAll}`]
      : ['Click a tab or a row', '/sidebar to use the keyboard']
    return [
      this.theme.fg('dim', '─'.repeat(width)),
      ...help.map((line) => this.theme.fg('dim', line)),
    ]
  }
}

/**
 * The pop-out for one worker or notice. It reads the entry live from the model, so progress
 * keeps updating while it is open. Esc, Enter or q closes it and focus returns where it was.
 */
export class DetailView implements Component, Focusable {
  focused = false
  private offset = 0
  private bodyLength = 0

  constructor(
    private readonly model: SidebarModel,
    readonly key: string,
    private readonly extra: () => string[],
    private readonly theme: Theme,
    private readonly rows: () => number,
    private readonly close: () => void,
  ) {}

  invalidate() {}

  handleInput(data: string) {
    if (matchesKey(data, 'escape') || matchesKey(data, 'enter') || data === 'q') {
      this.close()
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

    if (event.type === 'click' && event.y === 0 && event.x >= event.width - 10) {
      this.close()
    }

    return { handled: true, render: event.type === 'click' }
  }

  render(width: number): string[] {
    const entry = this.model.find(this.key)
    const inner = Math.max(10, width - 4)
    const edge = (text: string) => this.theme.fg('borderMuted', text)
    const close = '[× Close]'
    const heading = entry ? `${glyphs[entry.tone]} ${entry.title}` : 'No longer listed'
    const header = [
      pad(this.theme.bold(heading), inner - visibleWidth(close) - 1) + ' ' + close,
      this.theme.fg('muted', entry ? `${entry.project} · ${entry.state}` : 'This item has gone.'),
    ]
    const body = [
      ...(entry?.action ? [this.theme.fg('warning', `Action needed: ${entry.action}`), ''] : []),
      ...(entry?.detail ?? []),
      ...this.extra(),
    ].flatMap((line) => (line ? wrapTextWithAnsi(line, inner) : ['']))
    this.bodyLength = body.length
    const space = Math.max(3, Math.min(this.rows() - 4, 40) - header.length - 2)
    this.offset = Math.min(this.offset, Math.max(0, body.length - space))
    const visible = body.slice(this.offset, this.offset + space)
    const position =
      body.length > space
        ? `${this.offset + 1}–${this.offset + visible.length} of ${body.length} · ↑↓ scroll · `
        : ''
    const lines = [
      ...header,
      this.theme.fg('dim', '─'.repeat(inner)),
      ...visible,
      this.theme.fg('dim', `${position}Esc close`),
    ]
    return [
      edge(`╭${'─'.repeat(width - 2)}╮`),
      ...lines.map((line) => edge('│ ') + pad(line, inner) + edge(' │')),
      edge(`╰${'─'.repeat(width - 2)}╯`),
    ]
  }
}

/** One line above the editor when the sidebar does not fit beside the chat. */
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
    const unread = this.model.unread()
    const attention = this.model.workers().some((entry) => entry.action)
    const parts = [
      `Workers ${active ? `${active} active` : 'idle'}`,
      `Notifications ${unread ? `${unread} new` : 'none new'}`,
      ...(attention ? ['action needed'] : []),
    ]
    const text = `◧ ${parts.join(' · ')} · click or /sidebar`
    return [truncateToWidth(this.theme.fg(attention ? 'warning' : 'muted', text), width)]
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

import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { invariant } from './invariant.ts'

/**
 * What the sidebar shows. Every source publishes plain, already-sanitized words; the model only
 * merges, bounds and orders them. Nothing here reads files, starts work or controls a job.
 */
export type Tone = 'working' | 'waiting' | 'attention' | 'done' | 'stopped' | 'unknown'

export type SidebarEntry = {

  /** Stable identity across refreshes, e.g. `job:<id>` or `request:<id>`. Never displayed. */
  key: string
  project: string
  title: string

  /** A few plain words: "Running checks", "Done · applied", "Waiting for your answer". */
  state: string
  tone: Tone

  /** What the user must do, if anything. Actionable entries sort first and never coalesce away. */
  action?: string

  /** Lines shown on demand in the detail pop-out. */
  detail: string[]
  at: number
}

export type Notice = SidebarEntry & { source: string; unread: boolean; repeats: number }

export const sidebarLimits = {
  workers: 24,
  notices: 40,
  detailLines: 80,
  lineChars: 600,
  titleChars: 160,
}

const toneRank: Record<Tone, number> = {
  attention: 0,
  working: 1,
  waiting: 2,
  unknown: 3,
  done: 4,
  stopped: 5,
}

/** One line of display text: no escape sequences, controls or line breaks; bounded length. */
export function plain(value: unknown, limit = sidebarLimits.lineChars): string {
  const text = typeof value === 'string' ? value : value === undefined ? '' : String(value)
  return stripTerminalSequences(text)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit)
}

function clean(entry: SidebarEntry): SidebarEntry {
  invariant(entry.key.length > 0, 'A sidebar entry needs a stable key')
  return {
    key: entry.key,
    project: plain(entry.project, 80) || 'This project',
    title: plain(entry.title, sidebarLimits.titleChars) || 'Untitled',
    state: plain(entry.state, 120),
    tone: entry.tone,
    ...(entry.action && { action: plain(entry.action) }),
    detail: entry.detail
      .map((line) => plain(line))
      .filter(Boolean)
      .slice(0, sidebarLimits.detailLines),
    at: Number.isFinite(entry.at) ? entry.at : 0,
  }
}

function byUrgency(left: SidebarEntry, right: SidebarEntry) {
  const actionable = Number(Boolean(right.action)) - Number(Boolean(left.action))
  return actionable || toneRank[left.tone] - toneRank[right.tone] || right.at - left.at
}

export class SidebarModel {

  /** Increases whenever visible content changes, so the view redraws only on change. */
  revision = 0

  /** A key the next view render should open, set by fallback commands such as /incoming. */
  revealKey?: string
  private readonly sources = new Map<string, { signature: string; entries: SidebarEntry[] }>()
  private readonly items: Notice[] = []

  /** Replace everything one source shows in the Workers tab. */
  setWorkers(source: string, entries: SidebarEntry[]) {
    const cleaned = entries.slice(0, sidebarLimits.workers).map(clean)
    const signature = JSON.stringify(cleaned)

    if (this.sources.get(source)?.signature === signature) {
      return
    }

    this.sources.set(source, { signature, entries: cleaned })
    this.revision++
  }

  workers(): SidebarEntry[] {
    const merged = [...this.sources.values()].flatMap((group) => group.entries)
    const result = merged.sort(byUrgency).slice(0, sidebarLimits.workers)
    invariant(result.length <= sidebarLimits.workers, 'Worker rows stay bounded')
    return result
  }

  /** Workers still in flight or waiting on someone. */
  active(): number {
    return this.workers().filter((entry) =>
      ['working', 'waiting', 'attention'].includes(entry.tone),
    ).length
  }

  /**
   * Add or update a notice. A notice with the same key replaces the earlier one in place, so
   * routine repeats coalesce into one row. `seen` records history that is already on screen.
   */
  notify(source: string, entry: SidebarEntry, seen = false) {
    const next = clean(entry)
    const index = this.items.findIndex((item) => item.key === next.key)
    const previous = index >= 0 ? this.items.splice(index, 1)[0] : undefined
    const changed =
      !previous ||
      previous.state !== next.state ||
      previous.action !== next.action ||
      previous.title !== next.title

    this.items.unshift({
      ...next,
      source,
      unread: seen ? Boolean(previous?.unread) : changed || Boolean(previous?.unread),
      repeats: (previous?.repeats ?? 0) + (previous && changed ? 1 : 0),
    })
    this.trim()
    this.revision++
  }

  /** Drop the oldest read, non-actionable notices first; never an unread actionable one. */
  private trim() {
    for (let guard = 0; this.items.length > sidebarLimits.notices; guard++) {
      invariant(guard <= sidebarLimits.notices * 2, 'Notice retention terminates')
      const victim = this.items.findLastIndex((item) => !item.unread && !item.action)
      const fallback = this.items.findLastIndex((item) => !(item.unread && item.action))
      this.items.splice(victim >= 0 ? victim : fallback >= 0 ? fallback : this.items.length - 1, 1)
    }

    invariant(this.items.length <= sidebarLimits.notices, 'Notice retention is bounded')
  }

  notices(): Notice[] {
    return [...this.items].sort(
      (left, right) =>
        Number(right.unread && Boolean(right.action)) -
          Number(left.unread && Boolean(left.action)) || right.at - left.at,
    )
  }

  unread(): number {
    return this.items.filter((item) => item.unread).length
  }

  markRead(key: string) {
    const item = this.items.find((notice) => notice.key === key)

    if (item?.unread) {
      item.unread = false
      this.revision++
    }
  }

  markAllRead() {
    if (this.items.some((item) => item.unread)) {
      this.items.forEach((item) => (item.unread = false))
      this.revision++
    }
  }

  /** A different conversation starts with its own notices; worker sources republish. */
  resetNotices() {
    this.items.length = 0
    this.revealKey = undefined
    this.revision++
  }

  find(key: string): SidebarEntry | Notice | undefined {
    return this.items.find((item) => item.key === key) ?? this.workers().find((w) => w.key === key)
  }

  reveal(key: string) {
    this.revealKey = key
    this.revision++
  }
}

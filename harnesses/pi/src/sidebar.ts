import { basename } from 'node:path'
import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent'
import {
  HStack,
  isViewportTUI,
  type Component,
  type OverlayHandle,
  type TUI,
} from '@earendil-works/pi-tui'
import { liveSession } from './delivery.ts'
import { buildMessage } from './handoff-disposition.ts'
import { invariant } from './invariant.ts'
import { jobView, type Job } from './job-store.ts'
import { jobStore } from './job-tools.ts'
import type { SidebarEntry, SidebarModel } from './sidebar-model.ts'
import {
  describeBuildRequest,
  describeJob,
  describeProjectResult,
  jobOutcomeType,
  outcomeJobs,
  projectResultType,
  registerNoticeRenderers,
  type BuildRequestDetails,
  type ProjectResultDetails,
} from './sidebar-notices.ts'
import {
  DetailView,
  SidebarIndicator,
  SidebarView,
  sidebarColumns,
  wideColumns,
  type SidebarTab,
} from './sidebar-ui.ts'
import { WorkersCatalog } from './workers-data.ts'

/** Marks a layout root this extension wrapped, holding Pi's own root. Survives reloads. */
const baseRoot = Symbol.for('pi-harness.sidebar.base-root')
const transcriptWindow = 200
const settledJobs = 6

type Wrapped = Component & { [baseRoot]?: Component }

function ago(at: string) {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(at)) / 1000))

  if (!Number.isFinite(seconds)) {
    return 'time unknown'
  }

  return seconds < 90 ? `${seconds}s ago` : `${Math.round(seconds / 60)} min ago`
}

type Focus = { getFocusedComponent?(): Component | null }

/**
 * Pi's fullscreen renderer lays out one root: the transcript above the input dock. The sidebar
 * wraps that exact root in a horizontal stack, so chat, editor, footer and scrolling keep their
 * own behavior. Pi exposes `setLayoutRoot` but not a getter; the field is read by name and its
 * presence is pinned by a test. Without a viewport renderer the sidebar falls back to a drawer.
 */
export function attachSidebar(tui: TUI, view: Component, visible: (width: number) => boolean) {
  if (!isViewportTUI(tui)) {
    return false
  }

  const current = Reflect.get(tui, 'layoutRoot') as Wrapped | undefined

  if (!current || typeof current.render !== 'function') {
    return false
  }

  const base = current[baseRoot] ?? current
  const root: Wrapped = new HStack([
    { component: view, basis: sidebarColumns, shrink: 0, visible: (v) => visible(v.width) },
    { component: base, basis: 0, grow: 1, shrink: 1, minSize: 20 },
  ])
  root[baseRoot] = base
  tui.setLayoutRoot(root)
  return true
}

export function detachSidebar(tui: TUI) {
  if (!isViewportTUI(tui)) {
    return
  }

  const current = Reflect.get(tui, 'layoutRoot') as Wrapped | undefined

  if (current?.[baseRoot]) {
    tui.setLayoutRoot(current[baseRoot])
  }
}

function attached(tui: TUI) {
  return Boolean(isViewportTUI(tui) && (Reflect.get(tui, 'layoutRoot') as Wrapped)?.[baseRoot])
}

function workEntry(job: Job): SidebarEntry {
  const entry = describeJob(jobView(job), basename(job.root))
  return {
    ...entry,
    key: `work:${job.id}`,
    detail: [
      ...entry.detail,
      `Mode: ${job.spec.mode} · delivery: ${job.spec.deliver}`,
      `Write scope: ${job.spec.writePaths.slice(0, 8).join(', ') || 'read only'}`,
      `Checkout: ${job.root}`,
    ],
    at: Date.parse(job.updatedAt),
  }
}

/** This session's open jobs and a few recently settled ones, from the job store only. */
export function localWorkers(ctx: ExtensionContext): SidebarEntry[] {
  const session = liveSession(ctx)

  if (!session) {
    return []
  }

  const jobs = jobStore(ctx.cwd).list({ session, limit: 40 })
  const open = jobs.filter((job) => ['queued', 'running', 'needs_attention'].includes(job.status))
  const settled = jobs.filter((job) => !open.includes(job)).slice(0, settledJobs)
  return [...open, ...settled].map(workEntry)
}

/** The notices one transcript entry carries, in the same words its inline card uses. */
export function noticesOf(
  entry: ReturnType<ExtensionContext['sessionManager']['getEntries']>[number],
  project: string,
): { source: string; entry: SidebarEntry }[] {
  if (entry.type !== 'custom_message') {
    return []
  }

  const at = Date.parse(entry.timestamp)

  if (entry.customType === jobOutcomeType) {
    return outcomeJobs(entry.content).map((job) => ({
      source: 'jobs',
      entry: { ...describeJob(job, project), at },
    }))
  }

  if (entry.customType === projectResultType && entry.details) {
    const details = entry.details as ProjectResultDetails
    return [{ source: 'projects', entry: describeProjectResult(details, at) }]
  }

  if (entry.customType === buildMessage && entry.details) {
    const details = entry.details as BuildRequestDetails
    return [{ source: 'projects', entry: describeBuildRequest(details, at) }]
  }

  return []
}

export type SidebarControl = { open(ctx: ExtensionContext, tab?: SidebarTab): void }

export function registerSidebar(
  pi: ExtensionAPI,
  model: SidebarModel,
  options: { pollMs?: number } = {},
): SidebarControl {
  let ctx: ExtensionContext | undefined
  let tui: TUI | undefined
  let theme: Theme | undefined
  let view: SidebarView | undefined
  let preference: 'auto' | 'shown' | 'hidden' = 'auto'
  let timer: ReturnType<typeof setInterval> | undefined
  let watermark: string | undefined
  let returnFocus: Component | null = null
  let drawer: { handle: OverlayHandle; view: SidebarView } | undefined
  let detail: { handle: OverlayHandle; view: DetailView } | undefined
  let drawn = -1
  let failure = ''
  const extras = new Map<string, string[]>()
  const project = () => (ctx ? basename(ctx.cwd) : 'This project')
  const rows = () => tui?.terminal.rows ?? 24
  const content = () => model.workers().length > 0 || model.notices().length > 0
  const shown = () => preference === 'shown' || (preference === 'auto' && content())
  const sideBySide = () =>
    Boolean(tui && attached(tui) && tui.terminal.columns >= wideColumns && shown())
  const focusedComponent = () => (tui as Focus | undefined)?.getFocusedComponent?.() ?? null

  registerNoticeRenderers(pi, project)

  function closeDetail() {
    detail?.handle.hide()
    detail = undefined
    tui?.requestRender()
  }

  function openDetail(key: string) {
    if (!tui || !theme) {
      return
    }

    model.markRead(key)

    if (detail?.view.key === key) {
      return
    }

    detail?.handle.hide()
    const column = sideBySide() ? sidebarColumns : drawer ? Math.min(sidebarColumns + 4, 40) : 0
    const width = Math.max(30, Math.min(76, tui.terminal.columns - column - 1))
    const card = new DetailView(model, key, () => extras.get(key) ?? [], theme, rows, closeDetail)
    const handle = tui.showOverlay(card, {
      anchor: 'top-left',
      col: Math.max(0, Math.min(column, tui.terminal.columns - width)),
      row: 1,
      width,
      maxHeight: '90%',
    })
    detail = { handle, view: card }
    void loadActivity(key)
    tui.requestRender()
  }

  /** Latest worker activity for one local job, read only while its detail is open. */
  async function loadActivity(key: string) {
    const session = ctx && liveSession(ctx)

    if (!ctx || !session || !key.startsWith('work:')) {
      return
    }

    const job = key.slice('work:'.length)
    const rowsOfJob = (await new WorkersCatalog(ctx.cwd, undefined, session).list()).filter(
      (row) => row.info.taskId === job,
    )

    // A queued or checking job has a placeholder row and no worker process of its own.
    const workers = rowsOfJob.filter((row) => !row.job)
    const latest = workers.find((row) => row.active) ?? workers[0]
    const placeholder = rowsOfJob.find((row) => row.job)
    const activity = latest && `${latest.state.tool ?? latest.state.stage}`
    const lines = latest
      ? [
          '',
          `Worker: ${latest.info.role} · ${latest.info.model} · ${latest.state.status}`,
          `Latest activity: ${activity} · ${ago(latest.state.updatedAt)}`,
          latest.state.summary ? `Worker note: ${latest.state.summary}` : '',
          'Open /workers for the full worker conversation.',
        ]
      : [
          '',
          placeholder
            ? `No worker process is running now; the job is at ${placeholder.state.stage}.`
            : 'No worker activity recorded yet.',
        ]
    extras.set(
      key,
      lines.filter((line, index) => index === 0 || line),
    )
    tui?.requestRender()
  }

  function leave(forward?: string) {
    const target = returnFocus
    returnFocus = null

    if (drawer) {
      drawer.handle.hide()
      drawer = undefined
    } else if (tui && view && focusedComponent() === view) {
      tui.setFocus(target)
    }

    if (forward && target?.handleInput) {
      target.handleInput(forward)
    }

    tui?.requestRender()
  }

  function openDrawer(tab?: SidebarTab) {
    if (!tui || !theme) {
      return
    }

    if (drawer) {
      drawer.handle.focus()
      return
    }

    const panel = new SidebarView(model, theme, rows, { open: openDetail, leave })
    panel.switchTo(tab ?? view?.tab ?? 'workers')
    returnFocus = focusedComponent()
    const width = Math.min(sidebarColumns + 4, tui.terminal.columns)
    drawer = {
      view: panel,
      handle: tui.showOverlay(panel, { anchor: 'top-left', width, maxHeight: '100%' }),
    }
  }

  function open(context: ExtensionContext, tab?: SidebarTab) {
    if (!tui || !view || context.mode !== 'tui') {
      const summary = `Workers ${model.active()} active · ${model.unread()} new notification(s)`
      context.ui.notify(`${summary}. The sidebar needs the interactive terminal.`, 'info')
      return
    }

    if (preference === 'hidden' || !shown()) {
      preference = 'shown'
    }

    if (tab) {
      view.switchTo(tab)
    }

    if (!sideBySide()) {
      openDrawer(tab)
    } else if (focusedComponent() !== view) {
      returnFocus = focusedComponent()
      tui.setFocus(view)
    }

    tui.requestRender()
  }

  /** Transcript entries since the last look. Older history arrives already read. */
  function scan(context: ExtensionContext, history: boolean) {
    const manager = context.sessionManager
    const fresh = []
    let entry = manager.getLeafEntry()
    let reached = false

    for (let count = 0; entry && count < transcriptWindow; count++) {
      if (entry.id === watermark) {
        reached = true
        break
      }

      fresh.push(entry)
      entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined
    }

    const seen = history || (!reached && entry !== undefined)
    watermark = manager.getLeafEntry()?.id

    for (const item of fresh.reverse()) {
      for (const notice of noticesOf(item, project())) {
        model.notify(notice.source, notice.entry, seen)
      }
    }
  }

  function tick() {
    const context = ctx

    if (!context || !liveSession(context)) {
      return
    }

    try {
      model.setWorkers('jobs', localWorkers(context))
      scan(context, false)

      if (detail) {
        void loadActivity(detail.view.key)
      }

      if (model.revealKey) {
        const key = model.revealKey
        model.revealKey = undefined
        openDetail(key)
      }

      failure = ''
    } catch (error) {
      if (failure !== String(error)) {
        failure = String(error)
        context.ui.notify(`Sidebar could not refresh: ${failure.slice(0, 200)}`, 'warning')
      }
    }

    if (model.revision !== drawn) {
      drawn = model.revision
      tui?.requestRender()
    }
  }

  function close() {
    clearInterval(timer)
    timer = undefined
    detail?.handle.hide()
    drawer?.handle.hide()
    detail = undefined
    drawer = undefined

    if (tui) {
      detachSidebar(tui)
    }

    tui = undefined
    view = undefined
    ctx = undefined
  }

  function mount(context: ExtensionContext) {
    context.ui.setWidget(
      'pi-sidebar',
      (renderer, colors) => {
        tui = renderer
        theme = colors
        view = new SidebarView(model, colors, rows, { open: openDetail, leave })
        const visible = (width: number) => width >= wideColumns && shown()
        attachSidebar(renderer, view, visible)
        const indicator = new SidebarIndicator(
          model,
          colors,
          () => shown() && !sideBySide(),
          () => openDrawer(),
        )
        return {
          render(width: number) {

            // A renderer switch remounts Pi's own root; wrap it again after this frame.
            if (view && isViewportTUI(renderer) && !attached(renderer)) {
              const current = view
              queueMicrotask(() => {
                if (current === view && !attached(renderer)) {
                  attachSidebar(renderer, current, visible)
                }
              })
            }

            return indicator.render(width)
          },
          handleMouse: (event) => indicator.handleMouse(event),
          invalidate: () => view?.invalidate(),
          dispose: () => detachSidebar(renderer),
        }
      },
      { placement: 'aboveEditor' },
    )
  }

  pi.on('session_start', (_event, context) => {
    close()

    if (context.mode !== 'tui' || !context.hasUI || process.env.PI_HARNESS_WORKER) {
      return
    }

    ctx = context
    watermark = undefined
    model.resetNotices()
    scan(context, true)
    mount(context)
    invariant(ctx === context, 'The sidebar follows the started session')
    timer = setInterval(tick, options.pollMs ?? 1000)
    timer.unref()
    tick()
  })
  pi.on('agent_settled', () => tick())
  pi.on('session_tree', () => {
    watermark = undefined

    if (ctx) {
      scan(ctx, true)
    }
  })
  pi.on('session_shutdown', () => {
    const context = ctx
    close()

    if (context && liveSession(context)) {
      context.ui.setWidget('pi-sidebar', undefined)
    }
  })
  pi.registerCommand('sidebar', {
    description: 'Focus the Workers and Notifications sidebar; add workers, notifications or hide',
    getArgumentCompletions: (prefix) =>
      ['workers', 'notifications', 'show', 'hide']
        .filter((value) => value.startsWith(prefix.trim()))
        .map((value) => ({ value, label: value })),
    async handler(args, context) {
      const choice = args.trim().toLowerCase()

      if (choice === 'hide') {
        preference = 'hidden'
        leave()
      } else if (choice === 'show') {
        preference = 'shown'
      } else if (choice === 'workers' || choice === 'notifications') {
        open(context, choice)
      } else if (!choice) {
        open(context)
      } else {
        context.ui.notify('Use /sidebar, /sidebar workers, notifications, show or hide.', 'info')
      }

      tui?.requestRender()
    },
  })
  return { open }
}

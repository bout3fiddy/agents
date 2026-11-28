import assert from 'node:assert/strict'
import test from 'node:test'
import type { Theme } from '@earendil-works/pi-coding-agent'
import {
  Text,
  TuiAltScreen,
  visibleWidth,
  VStack,
  type TuiMouseEvent,
} from '@earendil-works/pi-tui'
import { attachSidebar, detachSidebar } from '../src/sidebar.ts'
import { SidebarModel, sidebarLimits, type SidebarEntry } from '../src/sidebar-model.ts'
import {
  describeJob,
  describeProjectResult,
  NoticeCard,
  outcomeJobs,
} from '../src/sidebar-notices.ts'
import { SidebarView, sidebarColumns } from '../src/sidebar-ui.ts'
import { VirtualTerminal } from './terminal-support.ts'

// No colors at all: every state must still read through its glyph and its words.
const monochrome = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  inverse: (text: string) => `[${text}]`,
} as unknown as Theme

function entry(key: string, patch: Partial<SidebarEntry> = {}): SidebarEntry {
  return {
    key,
    project: 'reader',
    title: `Title ${key}`,
    state: 'Running',
    tone: 'working',
    detail: [],
    at: 1,
    ...patch,
  }
}

function mouse(type: TuiMouseEvent['type'], x: number, y: number): TuiMouseEvent {
  return {
    type,
    button: 'left',
    x,
    y,
    screenX: x,
    screenY: y,
    width: sidebarColumns,
    height: 20,
    shift: false,
    alt: false,
    ctrl: false,
  }
}

test('notices coalesce by key, keep unread state and never drop an unread decision', () => {
  const model = new SidebarModel()
  model.notify('jobs', entry('job:j1', { state: 'Running' }))
  model.notify('jobs', entry('job:j1', { state: 'Running' }))
  assert.equal(model.notices().length, 1, 'A routine repeat is one row')
  assert.equal(model.notices()[0]!.repeats, 0)
  model.notify('jobs', entry('job:j1', { state: 'Finished', tone: 'done' }))
  assert.equal(model.notices()[0]!.repeats, 1)
  model.markRead('job:j1')
  assert.equal(model.unread(), 0)
  model.notify('jobs', entry('job:j1', { state: 'Finished', tone: 'done' }))
  assert.equal(model.unread(), 0, 'An unchanged repeat does not become unread again')

  // A decision, then enough routine notices to exceed retention several times over.
  model.notify('jobs', entry('job:j2', { tone: 'attention', action: 'Decide: ISBN-10?', at: 0 }))

  for (let index = 0; index < sidebarLimits.notices * 3; index++) {
    model.notify('jobs', entry(`job:r${index}`, { at: 10 + index }))
    model.markRead(`job:r${index}`)
  }

  assert.equal(model.notices().length, sidebarLimits.notices)
  assert.equal(model.notices()[0]!.key, 'job:j2', 'An unread decision stays first')
  assert.equal(model.unread(), 1)
})

test('worker rows are bounded, ordered by urgency and redraw only on change', () => {
  const model = new SidebarModel()
  const many = Array.from({ length: 40 }, (_, index) => entry(`work:${index}`, { at: index }))
  model.setWorkers('jobs', [
    ...many,
    entry('work:blocked', { tone: 'attention', action: 'Decide' }),
  ])
  assert.equal(model.workers().length, sidebarLimits.workers)
  const revision = model.revision
  model.setWorkers('jobs', [
    ...many,
    entry('work:blocked', { tone: 'attention', action: 'Decide' }),
  ])
  assert.equal(model.revision, revision, 'Identical data does not request a frame')
  model.setWorkers('outgoing', [entry('outgoing:1', { tone: 'attention', action: 'Answer' })])
  assert.equal(model.workers()[0]!.action, 'Answer')
  assert.ok(model.revision > revision)
  model.setWorkers('jobs', [entry('work:\x1b[31mred\x1b[0m', { title: 'A\x07\nB\x1b[2J' })])
  const controls = (text: string) => [...text].some((character) => character < ' ')
  assert.ok(
    model.workers().every((row) => !controls(row.title)),
    'No controls',
  )
  assert.equal(model.workers()[1]?.title, 'A B', 'Escapes and line breaks are removed')
})

test('outcome cards use plain words and never show the model guidance', () => {
  const guidance = 'Background job outcome. A done job passed the checks the host ran.'
  const content = `${guidance}\n${JSON.stringify([
    {
      id: 'j7',
      title: 'Add parser',
      deliver: 'apply',
      status: 'done',
      summary: 'Parser added.',
      checks: [{ check: 'contract', status: 'passed' }],
    },
    { id: 'j8', title: 'Pick edition', status: 'needs_attention', question: 'ISBN-10 too?' },
  ])}`
  const jobs = outcomeJobs(content)
  assert.equal(jobs.length, 2)
  assert.deepEqual(outcomeJobs(`${guidance}\n{damaged`), [])
  const done = describeJob(jobs[0]!, 'reader')
  assert.equal(
    done.state,
    'Finished · Applied to your checkout · not committed or pushed · checks passed',
  )
  const blocked = describeJob(jobs[1]!, 'reader')
  assert.equal(blocked.tone, 'attention')
  assert.equal(blocked.action, 'Decide: ISBN-10 too?')
  const lines = new NoticeCard([done, blocked], false, monochrome, 1, 'ctrl+o for details').render(
    60,
  )
  const text = lines.join('\n')
  assert.match(text, /✓ j7 Add parser/)
  assert.match(text, /! j8 Pick edition/)
  assert.match(text, /Action: Decide: ISBN-10 too\?/)
  assert.ok(!text.includes('Background job outcome'), text)
  assert.ok(lines.every((line) => visibleWidth(line) <= 60))
  const failed = describeProjectResult(
    {
      id: 'a'.repeat(36),
      destination: 'catalog',
      state: 'failed',
      reply: 'Receiver stopped. Inspect.',
    },
    0,
  )
  assert.equal(failed.tone, 'attention')
  assert.ok(failed.action)
  assert.ok(!`${failed.title} ${failed.state}`.includes('aaaaaaaa'), 'No request ID in the row')
})

test('the sidebar fills exact display cells and maps clicks and keys to entries', () => {
  const model = new SidebarModel()
  model.setWorkers('jobs', [
    entry('work:1', {
      title: '漢字の検証と🙂の幅を確かめる長いタイトル',
      tone: 'attention',
      action: 'Decide',
    }),
    entry('work:2', { title: 'Second' }),
  ])
  model.notify('jobs', entry('job:j1', { title: 'Reply from catalog', tone: 'done' }))
  const opened: string[] = []
  const left: (string | undefined)[] = []
  const view = new SidebarView(model, monochrome, () => 20, {
    open: (key) => opened.push(key),
    leave: (forward) => left.push(forward),
  })
  const lines = view.render(sidebarColumns)
  assert.equal(lines.length, 20)
  assert.ok(
    lines.every((line) => visibleWidth(line) === sidebarColumns),
    lines.join('\n'),
  )
  assert.ok(lines.every((line) => line.endsWith('│')))
  assert.match(lines[0]!, /\[ Workers 2 \]/, 'The active tab reads without color')

  // The press is claimed so no text selection starts; the click on a second line opens it.
  assert.deepEqual(view.handleMouse(mouse('press', 3, 5)), { handled: true, render: false })
  view.handleMouse(mouse('click', 3, 5))
  assert.deepEqual(opened, ['work:2'])
  const tab = lines[0]!.indexOf('Notifications')
  view.handleMouse(mouse('click', tab, 0))
  assert.equal(view.tab, 'notifications')
  assert.match(view.render(sidebarColumns).join('\n'), /• Reply from catalog/)

  // Keys without modifiers; anything else goes back to the editor with the key itself.
  view.handleInput('\r')
  assert.deepEqual(opened, ['work:2', 'job:j1'])
  view.handleInput('a')
  assert.equal(model.unread(), 0)
  view.handleInput('x')
  view.handleInput('\x1b')
  assert.deepEqual(left, ['x', undefined])
})

test('the sidebar wraps Pi’s own layout root and restores the same root', () => {
  const terminal = new VirtualTerminal(120, 30)
  const tui = new TuiAltScreen(terminal)
  const base = new VStack([new Text('chat', 0, 0)])
  tui.setLayoutRoot(base)
  const view = new Text('sidebar', 0, 0)
  assert.ok(
    attachSidebar(tui, view, () => true),
    'Pi still exposes its layout root',
  )
  const wrapped = Reflect.get(tui, 'layoutRoot')
  assert.notEqual(wrapped, base)
  assert.ok(
    attachSidebar(tui, view, () => true),
    'A reload wraps the original root again',
  )
  assert.notEqual(Reflect.get(tui, 'layoutRoot'), wrapped)
  detachSidebar(tui)
  assert.equal(Reflect.get(tui, 'layoutRoot'), base, 'Exactly the original root, not a nest')
})

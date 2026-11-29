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
import { attachSidebar, detachSidebar, detailPlacement } from '../src/sidebar.ts'
import {
  noticeGroup,
  SidebarModel,
  sidebarLimits,
  workerGroup,
  type SidebarEntry,
} from '../src/sidebar-model.ts'
import {
  describeJob,
  describeProjectResult,
  NoticeCard,
  outcomeJobs,
  stageWords,
} from '../src/sidebar-notices.ts'
import {
  chatColumns,
  DetailView,
  railFits,
  railLimits,
  SidebarFolds,
  SidebarView,
  sidebarColumns,
} from '../src/sidebar-ui.ts'
import { VirtualTerminal } from './terminal-support.ts'

// No colors at all, as with NO_COLOR: every state must still read through its glyph and words.
const monochrome = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  inverse: (text: string) => `[${text}]`,
} as unknown as Theme

/** Records the color of every span, so tests can check which states get which color. */
function recording() {
  const spans: { color: string; text: string }[] = []
  const theme = {
    fg: (color: string, text: string) => {
      spans.push({ color, text })
      return text
    },
    bold: (text: string) => text,
    inverse: (text: string) => `[${text}]`,
  } as unknown as Theme
  return { theme, spans }
}

function entry(key: string, patch: Partial<SidebarEntry> = {}): SidebarEntry {
  return {
    key,
    project: 'reader',
    title: `Title ${key}`,
    state: 'Working',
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

function rail(model: SidebarModel, rows = 24) {
  const opened: string[] = []
  const left: (string | undefined)[] = []
  const view = new SidebarView(model, monochrome, () => rows, {
    open: (key) => opened.push(key),
    leave: (forward) => left.push(forward),
  })
  return { view, opened, left }
}

/** The row a text first appears on, in rendered lines. */
function rowOf(lines: string[], text: string) {
  const row = lines.findIndex((line) => line.includes(text))
  assert.ok(row >= 0, `${text} is rendered:\n${lines.join('\n')}`)
  return row
}

test('notices coalesce by key, keep unread state and never drop an unread decision', () => {
  const model = new SidebarModel()
  model.notify('jobs', entry('job:j1', { state: 'Working' }))
  model.notify('jobs', entry('job:j1', { state: 'Working' }))
  assert.equal(model.notices().length, 1, 'A routine repeat is one row')
  assert.equal(model.notices()[0]!.repeats, 0)
  model.notify('jobs', entry('job:j1', { state: 'Done', tone: 'done' }))
  assert.equal(model.notices()[0]!.repeats, 1)
  model.markRead('job:j1')
  assert.equal(model.unread(), 0)
  model.notify('jobs', entry('job:j1', { state: 'Done', tone: 'done' }))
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

test('worker states are plain words for every status, never the recorded worker trace', () => {
  const traces = ['implementer: project_edit', 'task-worker: bash', 'performance: model', '']
  const phases = [...traces, 'starting', 'working', 'checking', 'measuring', 'delivering', 'x:y']
  const statuses = ['queued', 'running', 'needs_attention', 'done', 'cancelled', 'closed', 'odd']
  const seen = new Set<string>()

  for (const status of statuses) {
    for (const phase of phases) {
      const job = describeJob({ id: 'j1', title: 'Parse', status, phase, round: 2 }, 'reader')
      const words = [job.state, ...job.detail, ...(job.meta ?? [])].join('\n')
      assert.ok(!/project_edit|bash|implementer:|task-worker:|x:y/.test(words), words)
      assert.ok(job.state.length > 0 && job.state.length <= 40, job.state)
      seen.add(job.state)
    }
  }

  // Each status reads as one precise state; a running job names its stage only.
  for (const expected of ['Queued', 'Starting', 'Working', 'Checking', 'Delivering', 'Done']) {
    assert.ok(seen.has(expected), `${expected} in ${[...seen].join(', ')}`)
  }

  assert.equal(stageWords('implementer: project_edit'), 'working')
  assert.equal(stageWords('checking · round 3'), 'checking')
  const blocked = describeJob(
    { id: 'j9', status: 'needs_attention', hostActions: [{ capability: 'git', reason: 'push' }] },
    'reader',
  )
  assert.equal(blocked.state, 'Blocked · host action needed')
  assert.equal(blocked.tone, 'attention')
  const failed = describeJob(
    { id: 'j8', status: 'needs_attention', checks: [{ check: 'lint', status: 'failed' }] },
    'reader',
  )
  assert.equal(failed.state, 'Checks failed · 1 of 1')
  assert.equal(failed.tone, 'failed')
  assert.equal(workerGroup(failed), 'current', 'An unresolved failure stays current')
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
  assert.equal(done.state, 'Done · checks passed')
  assert.equal(done.detail[0], 'Applied to your checkout · not committed or pushed')
  const blocked = describeJob(jobs[1]!, 'reader')
  assert.equal(blocked.tone, 'attention')
  assert.equal(blocked.state, 'Needs your answer')
  assert.equal(blocked.action, 'Decide: ISBN-10 too?')
  const lines = new NoticeCard([done, blocked], false, monochrome, 1, 'ctrl+o for details').render(
    60,
  )
  const text = lines.join('\n')
  assert.match(text, /✓ j7 Add parser/)
  assert.match(text, /Applied to your checkout/)
  assert.match(text, /! j8 Pick edition/)
  assert.match(text, /Needs you: Decide: ISBN-10 too\?/)
  assert.ok(!text.includes('Background job outcome'), text)
  assert.ok(lines.every((line) => visibleWidth(line) <= 60))
  const expanded = new NoticeCard([done], true, monochrome, 1, '').render(60).join('\n')
  assert.match(expanded, /✓ contract: passed/)
  const failed = describeProjectResult(
    {
      id: 'a'.repeat(36),
      destination: 'catalog',
      state: 'failed',
      reply: 'Receiver stopped. Inspect.',
    },
    0,
  )
  assert.equal(failed.tone, 'failed')
  assert.ok(failed.action)
  assert.ok(!`${failed.title} ${failed.state}`.includes('aaaaaaaa'), 'No request ID in the row')
})

test('colors are selective: accent active, amber for you, red failed, green verified', () => {
  const model = new SidebarModel()
  const checks = [{ name: 'contract', status: 'passed' }]
  model.setWorkers('jobs', [
    entry('work:active', { state: 'Working' }),
    entry('work:ask', { state: 'Needs your answer', tone: 'attention', action: 'Decide' }),
    entry('work:failed', { state: 'Could not finish', tone: 'failed' }),
    entry('work:verified', { state: 'Done · checks passed', tone: 'done', checks }),
    entry('work:done', { state: 'Done', tone: 'done' }),
  ])
  const folds = new SidebarFolds()
  const { theme, spans } = recording()
  new SidebarView(model, theme, () => 30, { open() {}, leave() {} }, folds).render(sidebarColumns)
  const color = (text: string) => spans.find((span) => span.text === text)?.color
  assert.equal(color('●'), 'accent')
  assert.equal(color('!'), 'warning')
  assert.equal(color('Could not finish'), undefined, 'The heading already names failed rows')
  assert.ok(spans.some((span) => span.text === '✓' && span.color === 'success'))
  assert.ok(spans.some((span) => span.text === '✓' && span.color === 'text'))
  assert.ok(!spans.some((span) => span.color === 'dim'), 'Nothing is dim-on-dim')
})

test('the rail fills exact display cells and maps clicks and keys to rows and headings', () => {
  const model = new SidebarModel()
  model.setWorkers('jobs', [
    entry('work:1', {
      title: '漢字の検証と🙂の幅を確かめる長いタイトル',
      state: 'Needs your answer',
      tone: 'attention',
      action: 'Decide',
    }),
    entry('work:2', { title: 'Second' }),
    entry('work:3', { title: 'Finished', state: 'Done', tone: 'done' }),
  ])
  model.notify('jobs', entry('job:j1', { title: 'Reply from catalog', tone: 'done' }))
  const { view, opened, left } = rail(model, 20)

  for (const width of [railLimits.min, sidebarColumns, railLimits.max]) {
    const lines = view.render(width)
    assert.equal(lines.length, 20)
    assert.ok(
      lines.every((line) => visibleWidth(line) === width),
      lines.join('\n'),
    )
    assert.ok(
      lines.every((line) => line.startsWith('│')),
      'The border faces the chat',
    )
    assert.ok(lines.join('\n').includes('Needs your answer'), 'The state is never clipped')
  }

  const lines = view.render(sidebarColumns)
  assert.match(lines[0]!, /\[ Workers 2 \]/, 'The active tab reads without color')
  assert.match(lines.join('\n'), /▾ Current 2/)
  assert.match(lines.join('\n'), /▾ Done 1/)
  assert.ok(lines.join('\n').includes('Finished'), 'Recent outcomes are visible')

  // The press is claimed so no text selection starts; a click on a row opens it.
  const second = rowOf(lines, 'Second')
  assert.deepEqual(view.handleMouse(mouse('press', 4, second)), { handled: true, render: false })
  view.handleMouse(mouse('click', 4, second))
  assert.deepEqual(opened, ['work:2'])

  // A click on a heading unfolds it, and the rows below move by the rows it adds.
  view.handleMouse(mouse('click', 4, rowOf(lines, 'Done 1')))
  assert.match(view.render(sidebarColumns).join('\n'), /▸ Done 1/)
  view.handleMouse(mouse('click', 4, rowOf(view.render(sidebarColumns), 'Done 1')))
  const unfolded = view.render(sidebarColumns)
  assert.match(unfolded.join('\n'), /▾ Done 1/)
  view.handleMouse(mouse('click', 4, rowOf(unfolded, 'Finished')))
  assert.deepEqual(opened, ['work:2', 'work:3'])
  const tab = lines[0]!.indexOf('Notifications')
  view.handleMouse(mouse('click', tab, 0))
  assert.equal(view.tab, 'notifications')
  assert.match(view.render(sidebarColumns).join('\n'), /• Reply from catalog/)

  // Keys without modifiers; anything else goes back to the editor with the key itself.
  view.focused = true
  view.handleInput('\r')
  assert.deepEqual(opened, ['work:2', 'work:3', 'job:j1'])
  view.handleInput('a')
  assert.equal(model.unread(), 0)
  view.handleInput('x')
  view.handleInput('\x1b')
  assert.deepEqual(left, ['x', undefined])
})

test('groups are exclusive, counts are conserved and folds survive refreshes', () => {
  const model = new SidebarModel()
  const groupRows = 14
  const settled = Array.from({ length: groupRows + 3 }, (_, index) =>
    entry(`work:d${index}`, { title: `Done ${index}`, tone: 'done', state: 'Done' }),
  )
  const workers = [
    entry('work:run'),
    entry('work:ask', { tone: 'attention', action: 'Decide' }),
    entry('work:stop', { tone: 'stopped', state: 'Cancelled' }),
    entry('work:fail', { tone: 'failed', state: 'Could not finish' }),
    ...settled,
  ]
  model.setWorkers('jobs', workers)
  const groups = model.workers().map(workerGroup)
  assert.deepEqual(
    ['current', 'failed', 'done', 'cancelled'].map((g) => groups.filter((x) => x === g).length),
    [2, 1, groupRows + 3, 1],
  )
  assert.equal(model.active(), 2, 'The Workers badge counts current rows only')
  const { view } = rail(model, 22)
  let text = view.render(sidebarColumns).join('\n')
  assert.match(text, /▾ Failed 1/, 'Failed history is visible')
  assert.match(text, /▸ Cancelled 1/)
  assert.match(text, /\+\d+ more · show all/, 'A long group is bounded')
  view.focused = true

  // Select "+3 more" with the keyboard and show the rest.
  const items = view.items()
  const more = items.findIndex((item) => item.kind === 'more')
  const first = items.findIndex((item) => item.kind === 'entry')

  for (let step = first; step < more; step++) {
    view.handleInput('j')
  }

  view.handleInput('\r')
  text = view.render(sidebarColumns).join('\n')
  assert.ok(view.items().some((item) => item.key === `work:d${groupRows + 2}`))

  // A job settles: it moves from Current to Done, and the folds stay as the user left them.
  model.setWorkers('jobs', [
    ...workers.slice(1),
    entry('work:run', { tone: 'done', state: 'Done' }),
  ])
  text = view.render(sidebarColumns).join('\n')
  assert.match(text, /▾ Current 1/)
  assert.match(text, new RegExp(`▾ Done ${groupRows + 4}`))
  assert.ok(view.items().some((item) => item.key === 'group:cancelled'))

  // Notifications: Needs you, Unread and Read are exclusive; reading keeps an action visible.
  model.notify('jobs', entry('job:ask', { action: 'Decide', tone: 'attention' }))
  model.notify('jobs', entry('job:new'))
  model.notify('jobs', entry('job:old'))
  model.markRead('job:old')
  const badge = () => model.badge()
  assert.equal(badge(), 2)
  model.markRead('job:ask')
  assert.equal(noticeGroup(model.notices().find((n) => n.key === 'job:ask')!), 'needs')
  assert.equal(badge(), 2, 'Reading does not clear Needs you')
  const counts = ['needs', 'unread', 'read'].map(
    (group) => model.notices().filter((notice) => noticeGroup(notice) === group).length,
  )
  assert.deepEqual(counts, [1, 1, 1])
  assert.equal(
    counts.reduce((sum, count) => sum + count, 0),
    model.notices().length,
  )
})

test('failed briefs spend the available height on tasks, not repeated status labels', () => {
  const model = new SidebarModel()
  model.setWorkers(
    'requests',
    Array.from({ length: 12 }, (_, i) =>
      entry(`outgoing:${i}`, {
        title: `Validate catalog edition ${i}`,
        project: 'Build · to catalog',
        state: 'Could not finish',
        tone: 'failed',
        at: i,
      }),
    ),
  )
  const tall = rail(model, 32).view.render(46).join('\n')
  assert.match(tall, /▾ Failed 12/)
  assert.equal(tall.match(/Validate catalog edition/g)?.length, 12)
  assert.ok(!tall.includes('Could not finish'))
  const { view, opened } = rail(model, 14)
  const compact = view.render(46)
  const more = rowOf(compact, 'show all')
  const overflow = view.items().find((item) => item.kind === 'more')
  assert.ok(overflow?.kind === 'more' && overflow.hidden > 0)
  view.handleMouse(mouse('click', 4, more))
  view.handleInput('\r')
  assert.deepEqual(opened, [overflow.firstHidden], 'Expanding lands on the first hidden task')
})

test('scrolling, focus and resizing never mark anything read', () => {
  const model = new SidebarModel()

  for (let index = 0; index < 12; index++) {
    model.notify('jobs', entry(`job:${index}`, { at: index }))
  }

  const { view } = rail(model, 12)
  view.switchTo('notifications')
  const unread = model.unread()
  assert.match(
    view.render(sidebarColumns).join('\n'),
    /\+10 more · show all/,
    'Overflow is announced',
  )

  for (const width of [railLimits.min, sidebarColumns, railLimits.max]) {
    view.focused = !view.focused
    view.render(width)
    view.handleMouse({ ...mouse('wheel', 3, 3), wheelDelta: 1 })
    view.handleInput('j')
    view.render(width)
  }

  assert.equal(model.unread(), unread)
})

test('rail and pop-out geometry hold at 60, 80, 100, 120 and 160 columns', () => {
  const model = new SidebarModel()
  const long = '漢字🙂 '.repeat(30) + 'end'
  model.setWorkers('jobs', [
    entry('work:1', {
      title: long,
      detail: ['Stage: working'],
      checks: [{ name: 'contract', status: 'failed' }],
      meta: ['Checkout: /tmp'],
    }),
  ])

  for (const columns of [60, 80, 100, 120, 160]) {
    const wide = railFits(columns, sidebarColumns, false)
    assert.equal(wide, columns >= chatColumns + sidebarColumns, `${columns} columns`)
    const panel = wide ? sidebarColumns : columns >= 60 ? sidebarColumns + 4 : 0
    const place = detailPlacement(columns, panel)
    assert.ok(place.col >= 0 && place.col + place.width <= columns, `${columns}: on screen`)

    if (columns - panel - 1 >= 40) {
      assert.ok(place.col + place.width <= columns - panel, `${columns}: left of the panel`)
    } else {
      assert.equal(place.width, Math.min(76, columns), `${columns}: uses the available width`)
    }

    const card = new DetailView(
      model,
      'work:1',
      monochrome,
      () => 50,
      () => {},
    )
    card.showMeta = true
    const lines = card.render(place.width)
    assert.ok(
      lines.every((line) => visibleWidth(line) === place.width),
      lines.join('\n'),
    )
    const words = lines.join(' ').replace(/[│\s]+/g, ' ')
    assert.ok(words.includes('end'), 'The full title is shown when opened')
    assert.match(words, /What’s happening .* Checks ✗ contract: failed .* Checkout: \/tmp/)
  }

  // Hysteresis: once shown, the rail stays until six columns below the threshold.
  const threshold = chatColumns + sidebarColumns
  assert.equal(railFits(threshold - 1, sidebarColumns, false), false)
  assert.equal(railFits(threshold - 6, sidebarColumns, true), true)
  assert.equal(railFits(threshold - 7, sidebarColumns, true), false)
  assert.throws(() => railFits(120, railLimits.max + 1, false), /clamped/)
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
    attachSidebar(tui, view, () => true, railLimits.max),
    'A reload or width change wraps the original root again',
  )
  assert.notEqual(Reflect.get(tui, 'layoutRoot'), wrapped)
  detachSidebar(tui)
  assert.equal(Reflect.get(tui, 'layoutRoot'), base, 'Exactly the original root, not a nest')
})

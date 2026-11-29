import assert from 'node:assert/strict'
import { mkdir, realpath, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import test from 'node:test'
import { sliceByColumn, visibleWidth } from '@earendil-works/pi-tui'
import { createHarness } from '../src/extension.ts'
import { HandoffStore } from '../src/handoff-store.ts'
import { jobStore } from '../src/job-tools.ts'
import { SidebarModel } from '../src/sidebar-model.ts'
import { chatColumns, railLimits, sidebarColumns } from '../src/sidebar-ui.ts'
import { rightInset } from '../src/transcript-layout.ts'
import { captureSession } from './session-support.ts'
import { fixture } from './support.ts'
import { interactive, locate, VirtualTerminal, type Screen } from './terminal-support.ts'

const escape = '\x1b'
const up = '\x1b[A'
const enter = '\r'
const border = '│'

/** Display cells of the right-hand rail on a terminal this wide: its border, then its text. */
type Geometry = { columns: number; rail: number }
const railStart = ({ columns, rail }: Geometry) => columns - rail

/** The rail is right of the chat: every row has its border in the same display cell. */
function besideChat(view: Screen, at: Geometry) {
  return view.lines.every((line) => sliceByColumn(line, railStart(at), 1, true) === border)
}

function railText(view: Screen, at: Geometry) {
  const start = railStart(at) + 1
  return view.lines.map((line) => sliceByColumn(line, start, at.rail - 1)).join('\n')
}

function chatText(view: Screen, at: Geometry) {
  return view.lines.map((line) => sliceByColumn(line, 0, railStart(at))).join('\n')
}

/** Screen cell of text inside the rail only, so the same words in the chat never match. */
function locateInRail(view: Screen, text: string, at: Geometry) {
  const start = railStart(at) + 1

  for (const [y, line] of view.lines.entries()) {
    const cells = sliceByColumn(line, start, at.rail - 1)
    const x = cells.indexOf(text)

    if (x >= 0) {
      return { x: start + visibleWidth(cells.slice(0, x)), y }
    }
  }

  throw new Error(`Not in the rail: ${text}\n${view.text}`)
}

/** Wrapped rows read as one line of words. */
const flat = (text: string) => text.replace(/\s+/g, ' ')

/** A pop-out's words without its frame and close button, so a wrapped title reads whole. */
const words = (text: string) => flat(text.replaceAll('│', ' ').replace('[× Close]', ' '))

/** The open pop-out's cells only, from its top corner to its bottom corner. */
function popout(view: Screen) {
  const corner = locate(view, '╭')
  const top = view.lines[corner.y]!
  const width = visibleWidth(top.slice(0, top.indexOf('╮') + 1)) - corner.x
  const bottom = view.lines.findIndex((line, y) => y > corner.y && line.includes('╰'))
  assert.ok(bottom > corner.y, view.text)
  const cells = view.lines.slice(corner.y, bottom + 1)
  return { ...corner, width, text: cells.map((l) => sliceByColumn(l, corner.x, width)).join('\n') }
}

/** Text that only a worker trace would put in the rail or its pop-out. */
const traces = ['project_edit', 'implementer:', 'Latest activity', 'Worker note']

function traceFree(text: string) {
  return traces.every((trace) => !text.includes(trace))
}

function restore(name: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[name]
  } else {
    process.env[name] = value
  }
}

const similar = 'Refactor the ISBN validation pipeline used by the catalog'

test('sidebar journey in the real fullscreen terminal', { timeout: 90000 }, async (t) => {
  const { root, base } = await fixture()
  const checkout = await realpath(root)
  const agentDir = join(base, 'agent')

  // The harness reads its install receipt from the agent directory. Without this the user's real
  // ~/.pi/agent receipt relabels the footer and can schedule an automatic reload mid-test.
  const inherited = {
    coding: process.env.PI_CODING_AGENT_DIR,
    harness: process.env.PI_HARNESS_AGENT_DIR,
  }
  process.env.PI_CODING_AGENT_DIR = agentDir
  process.env.PI_HARNESS_AGENT_DIR = agentDir
  t.after(() => {
    restore('PI_CODING_AGENT_DIR', inherited.coding)
    restore('PI_HARNESS_AGENT_DIR', inherited.harness)
  })
  const peer = join(base, 'catalog')
  await mkdir(peer)
  const mail = HandoffStore.open(agentDir, true)!
  mail.enroll(checkout, 'reader')
  mail.enroll(peer, 'catalog')
  const board = new SidebarModel()
  const seen: string[] = []
  const unexpected = () => assert.fail('No receiver launch expected')
  const { session } = await captureSession(
    checkout,
    agentDir,
    [
      createHarness({
        sidebar: board,
        handoffs: { agentDir, handle: unexpected, tickMs: 50 },
        jobs: { tickMs: 50, retryMs: 60000 },
      }),
    ],
    async (context) => {
      seen.push(JSON.stringify(context.messages))
      return [{ type: 'text', text: 'Noted.' }]
    },
  )
  const terminal = new VirtualTerminal(120, 40)
  const ui = await interactive(session, terminal)
  const at = { columns: 120, rail: sidebarColumns }
  const size = (columns: number, rows = 40) => {
    at.columns = columns
    terminal.setSize(columns, rows)
  }
  const beside = (v: Screen) => besideChat(v, at)
  const rail = (v: Screen) => railText(v, at)
  const chat = (v: Screen) => chatText(v, at)
  const command = (text: string) => {
    terminal.type(text)
    terminal.key(enter)
  }
  t.after(async () => {
    ui.stop()
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
    await session.dispose()
    mail.close()
    await rm(base, { recursive: true, force: true })
  })

  // Nothing to show yet: the chat keeps the whole width.
  let view = await ui.until('startup', (v) => v.text.includes('Pi harness'))
  assert.ok(!beside(view), view.text)
  assert.ok(!view.text.includes('Global Pi'), 'The isolated agent directory has no receipt')

  // Real job records for this session. A running job's phase is the runner's own worker trace;
  // only plain stage words may reach the screen. Two long titles share their first words.
  const store = jobStore(checkout)
  const sessionId = session.sessionManager.getSessionId()
  const spec = {
    task: 'Fixture work',
    mode: 'implement' as const,
    deliver: 'apply' as const,
    writePaths: ['src/**'],
    model: 'capture/capture',
  }
  const job = (title: string) => {
    const created = store.create({ root: checkout, session: sessionId, spec: { ...spec, title } })
    assert.ok(store.claim(created.id, process.pid))
    return created
  }
  const running = job('Add ISBN parser')
  store.update(running.id, { phase: 'implementer: project_edit', round: 1 })
  const blocked = job('Pick ISBN edition 版本🙂')
  store.finish(blocked.id, 'needs_attention', {
    error: 'Worker needs a decision.',
    result: { question: 'Should the validator accept ISBN-10 as well?' },
  })
  const done = job('Normalize hyphens')
  store.finish(done.id, 'done', {
    summary: 'Hyphens normalized.',
    result: { checks: [{ check: 'contract', status: 'passed' }] },
  })
  store.update(job(`${similar} imports`).id, { phase: 'checking' })
  store.update(job(`${similar} exports`).id, { phase: 'delivering' })

  // A discussion this conversation sent to another project, answered by its receiver.
  assert.ok(mail.heartbeat(peer, 'catalog-receiver', false))
  const request = mail.send(
    checkout,
    sessionId,
    'catalog',
    'isbn',
    'discuss',
    'How do you store an ISBN?',
    unexpected,
  )
  assert.equal(mail.claim('catalog', 'catalog-receiver')?.id, request)
  mail.finish(request, 'done', 'ISBN-13 strings, hyphens removed.')

  view = await ui.until(
    'rail, outcome card and reply card',
    (v) =>
      beside(v) &&
      v.text.includes('Reply from catalog') &&
      v.text.includes('Decide: Should the validator') &&
      rail(v).includes('Add ISBN parser') &&
      rail(v).includes('Done 1'),
  )

  // The rail is the rightmost column: the chat starts at the left edge, the border faces it.
  assert.ok(
    view.lines.every((line) => visibleWidth(line) <= at.columns),
    view.text,
  )
  assert.ok(chat(view).includes('Pi harness'), view.text)

  // The footer names each open job's state in the rail's words, never the worker trace, and
  // the chat beside the rail keeps the conversation's text column.
  assert.ok(traceFree(view.text), view.text)
  assert.match(chat(view), /Jobs · j\d+ (Working|Checking|Delivering)/)
  assert.match(chat(view), /^ Noted\./m)

  // Friendly inline cards replace raw guidance; the dispatcher still receives it.
  assert.ok(!view.text.includes('[pi-project-result]'), view.text)
  assert.ok(!view.text.includes('[pi-job-outcome]'), view.text)
  assert.ok(!view.text.includes('Use project_status'), view.text)
  assert.ok(!view.text.includes(request.slice(0, 8)), 'No request ID on screen')
  await ui.until('dispatcher turns', () => seen.join('\n').includes('Use project_status'))
  await ui.until('outcome turn', () => seen.join('\n').includes('Background job outcome'))
  assert.match(chat(view), /! j2 Pick ISBN edition/)

  // Current first with the decision ahead of active work; recent history visible; the
  // answered discussion is only a notification. Every state is whole and in plain words.
  const text = rail(view)
  assert.match(text, /Workers 4/)
  assert.match(text, /▾ Current 4/)
  assert.match(text, /! j2 Pick ISBN edition/)
  assert.match(text, /● j1 Add ISBN parser/)
  assert.match(text, /● j4 Refactor/)
  assert.match(text, /● j5 Refactor/)
  assert.match(text, /▾ Done 1/)
  assert.ok(text.includes('Normalize hyphens'), 'Recent outcomes start visible')
  assert.ok(!text.includes('How do you store'), 'An answered discussion is not a worker')
  assert.ok(text.indexOf('Needs your answer') < text.indexOf('j1 Add ISBN'), text)
  assert.match(flat(text), /j2 Pick ISBN edition 版本🙂/, 'A short title wraps whole')
  assert.ok(traceFree(text), text)
  t.diagnostic(`wide 120x40\n${view.text}`)

  // A click on a folded heading opens it without moving keyboard focus.
  terminal.type('draft')
  view = await ui.until('draft', (v) => chat(v).includes('draft'))
  const heading = locateInRail(view, 'Done 1', at)
  terminal.click(heading.x, heading.y)
  await ui.until('done folded', (v) => rail(v).includes('▸ Done 1'))
  terminal.click(heading.x, heading.y)
  view = await ui.until('done open', (v) => rail(v).includes('▾ Done 1'))
  assert.match(flat(rail(view)), /✓ j3 Normalize hyphens/)
  terminal.type(' text')
  view = await ui.until('draft continues', (v) => chat(v).includes('draft text'))

  // Keyboard only: F6 focuses it, arrows select, Enter opens, Esc returns.
  for (let index = 0; index < 'draft text'.length; index++) {
    terminal.key('\x7f')
  }

  terminal.key('\x1b[17~')
  view = await ui.until('rail focused', (v) => rail(v).includes('Esc editor'))
  assert.match(rail(view), /›▾ Done 1/, 'Focus resumes on the heading last clicked')
  terminal.key(up)
  view = await ui.until('selection moved', (v) => rail(v).includes('›● j1'))
  const project = basename(checkout).slice(0, 12)
  assert.ok(rail(view).includes(project), 'The selected row also says where it runs')
  terminal.key(enter)
  view = await ui.until('worker detail', (v) => v.text.includes('[× Close]'))

  // The pop-out sits left of the rail, fully on screen; the rail stays readable beside it.
  let card = popout(view)
  assert.ok(card.x >= 0 && card.x + card.width <= railStart(at), view.text)
  assert.ok(beside(view), view.text)
  assert.match(card.text, /Working · /)
  assert.match(card.text, /What’s happening/)
  assert.match(card.text, /Stage: working · round 1/)
  assert.match(card.text, /▸ Details \(4\) · d show/)
  assert.ok(!card.text.includes('Write scope'), 'Secondary facts wait until asked for')
  assert.ok(traceFree(card.text), card.text)
  terminal.key('d')
  view = await ui.until('details shown', (v) => v.text.includes('Write scope: src/**'))
  card = popout(view)
  assert.match(card.text, /Open \/workers to inspect the worker conversation\./)
  assert.ok(traceFree(card.text), card.text)
  t.diagnostic(`worker detail\n${view.text}`)
  terminal.key(escape)
  view = await ui.until('back in rail', (v) => !v.text.includes('[× Close]'))
  assert.match(rail(view), /Esc editor/)

  // Notifications: exclusive groups, and the badge counts Needs you plus Unread once each.
  terminal.key('\t')
  view = await ui.until('notifications', (v) => rail(v).includes('Reply from catalog'))
  const needs = board.notices().filter((notice) => notice.action).length
  const unread = board.notices().filter((notice) => notice.unread && !notice.action).length
  assert.ok(needs > 0 && unread > 0)
  assert.equal(board.badge(), needs + unread)
  assert.match(rail(view), new RegExp(`Notifications ${needs + unread}`))
  assert.match(rail(view), new RegExp(`▾ Needs you ${needs}`))
  assert.match(rail(view), new RegExp(`▾ Unread ${unread}`))
  terminal.key(escape)
  view = await ui.until('editor focus', (v) => rail(v).includes('F6 to browse'))
  command('/sidebar')
  await ui.until('focused again', (v) => rail(v).includes('Esc editor'))
  terminal.type('h')
  view = await ui.until('typing returns to editor', (v) => rail(v).includes('F6 to browse'))
  assert.match(chat(view), /^ h\s*$/m)
  terminal.key('\x7f')

  // The /workers panel entry point opens the Workers tab; /sidebar hide and show toggle it.
  command('/workers panel')
  view = await ui.until('workers tab', (v) => rail(v).includes('Add ISBN parser'))
  terminal.key(escape)
  command('/sidebar hide')
  view = await ui.until('hidden', (v) => !beside(v) && !v.text.includes('F6 browse'))
  command('/sidebar show')
  view = await ui.until('shown', beside)

  // Clicking a notification opens its detail and marks it read; Esc closes it, the draft stays.
  terminal.type('draft text')
  view = await ui.until('draft', (v) => chat(v).includes('draft text'))
  const tab = locateInRail(view, 'Notifications', at)
  terminal.click(tab.x + 1, tab.y)
  view = await ui.until('notifications tab', (v) => rail(v).includes('Reply from catalog'))
  const before = board.unread()
  const row = locateInRail(view, 'Reply from catalog', at)
  terminal.click(row.x, row.y)
  view = await ui.until('detail pop-out', (v) => v.text.includes('[× Close]'))
  assert.match(view.text, /Reply: ISBN-13 strings, hyphens removed\./)
  assert.equal(board.unread(), before - 1)
  terminal.key(escape)
  view = await ui.until('detail closed', (v) => !v.text.includes('[× Close]'))
  terminal.type('!')
  view = await ui.until('draft intact', (v) => chat(v).includes('draft text!'))

  // The exact boundary. Showing needs 80 chat columns; once shown the rail stays until six
  // columns narrower, and once hidden it waits for the full width again. Resizing reads nothing.
  const threshold = chatColumns + sidebarColumns
  const read = board.unread()
  size(threshold - 6)
  view = await ui.until('hysteresis keeps it', (v) => beside(v) && v.text.includes('draft text!'))
  terminal.key('\x1b[17~')
  await ui.until('browse before resize', (v) => rail(v).includes('Esc editor'))
  size(threshold - 7)
  view = await ui.until('narrow', (v) => v.text.includes('F6 browse') && !beside(v))
  terminal.key('\x1b[D')
  terminal.type('X')
  await ui.until('resize returned to draft', (v) => v.text.includes('draft textX!'))
  terminal.key('\x7f')
  terminal.key('\x1b[C')
  size(threshold - 1)
  view = await ui.until('still narrow', (v) => v.text.includes('F6 browse'))
  assert.ok(!beside(view), view.text)
  size(threshold - 7)
  view = await ui.until('narrow again', (v) => v.text.includes('F6 browse'))
  assert.equal(board.unread(), read, 'Resizing marks nothing read')

  // Narrow: one line opens a drawer at the right edge over the chat; Esc returns to the draft.
  const indicator = locate(view, 'F6 browse')
  terminal.click(indicator.x, indicator.y)
  view = await ui.until('drawer', (v) => v.text.includes('Esc editor'))
  const drawer = { columns: at.columns, rail: sidebarColumns + 4 }
  assert.equal(sliceByColumn(view.lines[0]!, railStart(drawer), 1, true), border, view.text)
  assert.match(railText(view, drawer), /▾ Needs you 1/, 'The drawer keeps the tab last used')
  assert.match(railText(view, drawer), /▸ Read 1/)
  t.diagnostic(`narrow drawer ${at.columns}\n${view.text}`)
  terminal.key(escape)
  view = await ui.until('drawer closed', (v) => !v.text.includes('Esc editor'))
  terminal.key('\x1b[17~')
  await ui.until('drawer via F6 with draft', (v) => v.text.includes('Esc editor'))
  terminal.key(enter)
  await ui.until('narrow detail', (v) => v.text.includes('[× Close]'))
  terminal.key(escape)
  await ui.until('drawer restored', (v) => !v.text.includes('[× Close]'))
  terminal.key(escape)
  await ui.until('drawer released', (v) => !v.text.includes('Esc editor'))
  terminal.type('?')
  view = await ui.until('draft after drawer', (v) => v.text.includes('draft text!?'))
  size(threshold)
  view = await ui.until('wide at the threshold', beside)

  // Wide again at a new width: clicks land on rows drawn in the moved column, and the fold
  // opened earlier is still open.
  size(132)
  view = await ui.until('wide again', beside)
  const workers = locateInRail(view, 'Workers', at)
  terminal.click(workers.x + 1, workers.y)
  view = await ui.until('workers after resize', (v) => rail(v).includes('▾ Done 1'))
  const similarRow = locateInRail(view, 'j4 Refactor', at)
  terminal.click(similarRow.x, similarRow.y)
  view = await ui.until('detail after resize', (v) => v.text.includes('[× Close]'))
  card = popout(view)
  assert.match(words(card.text), new RegExp(`j4 ${similar} imports`))
  assert.match(card.text, /Checking/)
  assert.ok(traceFree(card.text), card.text)
  terminal.key(escape)
  view = await ui.until('detail closed after resize', (v) => !v.text.includes('[× Close]'))

  // Explicit width controls need an empty editor: wider moves the border, clicks follow it and
  // reset restores it. The draft is retyped after.
  for (let index = 0; index < 'draft text!?'.length; index++) {
    terminal.key('\x7f')
  }

  await ui.until('editor empty', (v) => !chat(v).includes('draft text'))
  command('/sidebar wider')
  at.rail = sidebarColumns + railLimits.step
  view = await ui.until('wider', beside)
  const wider = locateInRail(view, 'j5 Refactor', at)
  terminal.click(wider.x, wider.y)
  view = await ui.until('detail in wider rail', (v) => v.text.includes('[× Close]'))
  card = popout(view)
  assert.match(words(card.text), new RegExp(`j5 ${similar} exports`))
  terminal.key(escape)
  await ui.until('closed in wider rail', (v) => !v.text.includes('[× Close]'))
  command('/sidebar reset')
  at.rail = sidebarColumns
  view = await ui.until('reset', beside)
  terminal.type('kept')
  await ui.until('draft after width change', (v) => chat(v).includes('kept'))

  // A sent message is a content-sized bubble against the chat's right edge, beside the rail
  // and never under it, at this width and after a resize that keeps the rail.
  for (let index = 0; index < 'kept'.length; index++) {
    terminal.key('\x7f')
  }

  const note = 'Keep this note beside the rail'
  command(note)
  const bubbleBeside = (v: Screen) => {
    const found = locate(v, note)
    const time = sliceByColumn(v.lines[found.y + 2] ?? '', 0, railStart(at)).trim()
    const right = found.x + visibleWidth(note) + 1
    return beside(v) && /^\d\d:\d\d$/.test(time) ? { ...found, right } : undefined
  }

  for (const [columns, expectedRail] of [
    [132, 34],
    [160, 46],
    [192, 58],
    [threshold - 6, 34],
  ] as const) {
    at.rail = expectedRail
    size(columns)
    view = await ui.until(`bubble at ${columns}`, (v) => {
      try {
        return Boolean(bubbleBeside(v))
      } catch {
        return false
      }
    })
    const sent = bubbleBeside(view)!
    assert.equal(sent.right, railStart(at) - rightInset - 1, view.text)
  }
})

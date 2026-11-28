import assert from 'node:assert/strict'
import { mkdir, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createHarness } from '../src/extension.ts'
import { HandoffStore } from '../src/handoff-store.ts'
import { jobStore } from '../src/job-tools.ts'
import { SidebarModel } from '../src/sidebar-model.ts'
import { captureSession } from './session-support.ts'
import { fixture } from './support.ts'
import { interactive, locate, VirtualTerminal, type Screen } from './terminal-support.ts'

const escape = '\x1b'
const down = '\x1b[B'
const enter = '\r'
const border = '│'

/** The sidebar column is beside the chat: every row has its border in the same cell. */
function sideBySide(view: Screen) {
  return view.lines.every((line) => [...line][33] === border)
}

function sidebarCells(view: Screen) {
  return view.lines.map((line) => [...line].slice(0, 33).join('')).join('\n')
}

function restore(name: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[name]
  } else {
    process.env[name] = value
  }
}

function chatCells(view: Screen) {
  return view.lines.map((line) => [...line].slice(34).join('')).join('\n')
}

test('sidebar journey in the real fullscreen terminal', { timeout: 60000 }, async (t) => {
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
  const terminal = new VirtualTerminal(120, 36)
  const ui = await interactive(session, terminal)
  t.after(async () => {
    ui.stop()
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
    await session.dispose()
    mail.close()
    await rm(base, { recursive: true, force: true })
  })

  // Nothing to show yet: the chat keeps the whole width.
  let view = await ui.until('startup', (v) => v.text.includes('Pi harness'))
  assert.ok(!sideBySide(view), view.text)
  assert.ok(!view.text.includes('Global Pi'), 'The isolated agent directory has no receipt')

  // Real job records for this session: one running, one blocked on a decision, one done.
  const store = jobStore(checkout)
  const sessionId = session.sessionManager.getSessionId()
  const spec = {
    task: 'Fixture work',
    mode: 'implement' as const,
    deliver: 'apply' as const,
    writePaths: ['src/**'],
    model: 'capture/capture',
  }
  const running = store.create({
    root: checkout,
    session: sessionId,
    spec: { ...spec, title: 'Add ISBN parser' },
  })
  assert.ok(store.claim(running.id, process.pid))
  store.update(running.id, { phase: 'checks' })
  const blocked = store.create({
    root: checkout,
    session: sessionId,
    spec: { ...spec, title: 'Pick ISBN edition' },
  })
  assert.ok(store.claim(blocked.id, process.pid))
  const question = 'Should the validator accept ISBN-10 as well?'
  store.finish(blocked.id, 'needs_attention', {
    error: 'Worker needs a decision.',
    result: { question },
  })

  // A request this conversation sent to another project, answered by that project's receiver.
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
    'sidebar, outcome card and reply card',
    (v) =>
      sideBySide(v) &&
      v.text.includes('Reply from catalog') &&
      v.text.includes('Decide: Should the validator') &&
      sidebarCells(v).includes('Add ISBN parser'),
  )

  // Friendly inline cards replace raw guidance; the dispatcher still receives it.
  assert.ok(!view.text.includes('[pi-project-result]'), view.text)
  assert.ok(!view.text.includes('[pi-job-outcome]'), view.text)
  assert.ok(!view.text.includes('Use project_status'), view.text)
  assert.ok(!view.text.includes(request.slice(0, 8)), 'No request ID on screen')
  await ui.until('dispatcher turns', () => seen.join('\n').includes('Use project_status'))
  await ui.until('outcome turn', () => seen.join('\n').includes('Background job outcome'))
  assert.match(chatCells(view), /! j2 Pick ISBN edition/)
  assert.match(sidebarCells(view), /Workers 2/)
  assert.match(sidebarCells(view), /to catalog/)
  t.diagnostic(`wide 120x36\n${view.text}`)

  // Keyboard only, no modifiers: /sidebar focuses it, arrows select, Enter opens, Esc returns.
  terminal.type('/sidebar')
  terminal.key(enter)
  view = await ui.until('sidebar focused', (v) => sidebarCells(v).includes('Esc editor'))
  assert.match(sidebarCells(view), /›! j2 Pick ISBN edition/)
  terminal.key(down)
  view = await ui.until('selection moved', (v) => sidebarCells(v).includes('›● j1 Add ISBN'))
  terminal.key(enter)
  view = await ui.until('worker detail', (v) => v.text.includes('[× Close]'))
  assert.match(view.text, /Write scope: src\/\*\*/)
  view = await ui.until('worker activity', (v) =>
    v.text.includes('No worker process is running now; the job is at checks.'),
  )
  t.diagnostic(`worker detail\n${view.text}`)
  terminal.key(escape)
  view = await ui.until('back in sidebar', (v) => !v.text.includes('[× Close]'))
  assert.match(sidebarCells(view), /Esc editor/)
  terminal.key('\t')
  view = await ui.until('tab key', (v) => sidebarCells(v).includes('Reply from catalog'))
  terminal.key(escape)
  view = await ui.until('editor focus', (v) => sidebarCells(v).includes('/sidebar to use'))
  terminal.type('/sidebar')
  terminal.key(enter)
  await ui.until('focused again', (v) => sidebarCells(v).includes('Esc editor'))
  terminal.type('h')
  view = await ui.until('typing returns to editor', (v) => sidebarCells(v).includes('/sidebar to'))
  assert.match(chatCells(view), /^h\s*$/m)
  terminal.key('\x7f')

  // The /workers panel entry point opens the Workers tab; /sidebar hide and show toggle it.
  terminal.type('/workers panel')
  terminal.key(enter)
  view = await ui.until('workers tab', (v) => sidebarCells(v).includes('Add ISBN parser'))
  terminal.key(escape)
  terminal.type('/sidebar hide')
  terminal.key(enter)
  view = await ui.until('hidden', (v) => !sideBySide(v) && !v.text.includes('click or /sidebar'))
  terminal.type('/sidebar show')
  terminal.key(enter)
  view = await ui.until('shown', sideBySide)

  // A draft survives clicks on the sidebar; clicks never move keyboard focus.
  terminal.type('draft text')
  view = await ui.until('draft', (v) => chatCells(v).includes('draft text'))
  const tab = locate(view, 'Notifications')
  terminal.click(tab.x + 1, tab.y)
  view = await ui.until('notifications tab', (v) => sidebarCells(v).includes('Reply from catalog'))
  terminal.type('!')
  view = await ui.until('typing continues', (v) => chatCells(v).includes('draft text!'))

  // Clicking a notification opens its detail; Esc closes it and the draft continues.
  const unread = board.unread()
  const row = locate(view, 'Reply from catalog')
  assert.ok(row.x < 33, 'The row clicked is in the sidebar')
  terminal.click(row.x, row.y)
  view = await ui.until('detail pop-out', (v) => v.text.includes('[× Close]'))
  assert.match(view.text, /Reply: ISBN-13 strings, hyphens removed\./)
  assert.match(view.text, /Destination receiver: live/)
  t.diagnostic(`notification detail\n${view.text}`)
  assert.equal(board.unread(), unread - 1)
  terminal.key(escape)
  view = await ui.until('detail closed', (v) => !v.text.includes('[× Close]'))
  terminal.type(' more')
  view = await ui.until('draft intact', (v) => chatCells(v).includes('draft text! more'))

  // Narrow: the chat takes the full width; one indicator line opens a drawer over it.
  terminal.setSize(80, 30)
  view = await ui.until('narrow', (v) => v.text.includes('click or /sidebar') && !sideBySide(v))
  assert.match(view.text, /draft text! more/)
  t.diagnostic(`narrow 80x30\n${view.text}`)
  const indicator = locate(view, 'click or /sidebar')
  terminal.click(indicator.x, indicator.y)
  view = await ui.until(
    'drawer',
    (v) => v.text.includes('Esc editor') && v.lines[0]!.includes('Workers'),
  )
  t.diagnostic(`narrow drawer\n${view.text}`)
  terminal.key(escape)
  view = await ui.until('drawer closed', (v) => !v.lines[0]!.includes('Workers'))
  terminal.type('?')
  view = await ui.until('draft after drawer', (v) => v.text.includes('draft text! more?'))

  // Wide again: the sidebar returns beside the chat.
  terminal.setSize(120, 36)
  view = await ui.until('wide again', sideBySide)
})

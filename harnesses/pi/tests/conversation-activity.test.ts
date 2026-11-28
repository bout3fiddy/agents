import assert from 'node:assert/strict'
import { realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import type { AssistantMessage, Context } from '@earendil-works/pi-ai'
import { stripTerminalSequences, type Container } from '@earendil-works/pi-tui'
import { createHarness } from '../src/extension.ts'
import { workerHandoff } from '../src/host-file-routing.ts'
import { captureSession } from './session-support.ts'
import { fixture } from './support.ts'
import { interactive, locate, VirtualTerminal, type Screen } from './terminal-support.ts'

const enter = '\r'
const expandTools = '\x0f'

type Message = Context['messages'][number]

function userText(message: Message) {
  if (message.role !== 'user') {
    return ''
  }

  return typeof message.content === 'string'
    ? message.content
    : message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('')
}

function called(context: Context, id: string) {
  return context.messages.some(
    (message) =>
      message.role === 'assistant' &&
      message.content.some((part) => part.type === 'toolCall' && part.id === id),
  )
}

function said(context: Context, text: string) {
  return context.messages.some(
    (message) =>
      message.role === 'assistant' &&
      message.content.some((part) => part.type === 'text' && part.text === text),
  )
}

/**
 * Each turn named `First` or `Second` runs a long successful shell command, an edit host routing
 * refuses, and a job start, then answers once. Every other model request gets no reply.
 */
function scripted(context: Context): AssistantMessage['content'] {
  const last = context.messages.at(-1)

  if (last?.role === 'toolResult') {
    const label = last.toolCallId.split('-')[0]!
    const results = context.messages.filter(
      (message) => message.role === 'toolResult' && message.toolCallId.startsWith(label + '-'),
    ).length
    const answer = label + ' done.'
    return results === 3 && !said(context, answer) ? [{ type: 'text', text: answer }] : []
  }

  const label = last ? /^(First|Second)\b/.exec(userText(last))?.[1]?.toLowerCase() : undefined

  if (!label || called(context, label + '-shell')) {
    return []
  }

  const edits = [{ oldText: 'value = 0', newText: 'value = 1' }]
  return [
    { type: 'text', text: 'Working on the ' + label + ' turn.' },
    {
      type: 'toolCall',
      id: label + '-shell',
      name: 'bash',
      arguments: { command: `seq -f '${label}-%g' 1 120` },
    },
    {
      type: 'toolCall',
      id: label + '-edit',
      name: 'edit',
      arguments: { path: 'src/value.js', edits },
    },
    {
      type: 'toolCall',
      id: label + '-start',
      name: 'job_start',
      arguments: {
        title: label + ' job',
        task: 'Make value 1.',
        mode: 'implement',
        writePaths: ['src/**'],
      },
    },
  ]
}

/** Set CONVERSATION_SCREENS=1 to print each compared screen for review. */
function show(label: string, view: Screen) {
  if (process.env.CONVERSATION_SCREENS) {
    const rows = view.lines.map((line) => line.trimEnd())
    const last = rows.findLastIndex(Boolean)
    process.stderr.write(`\n=== ${label} ===\n${rows.slice(0, last + 1).join('\n')}\n`)
  }
}

test('tool activity stays compact unless the user expands it', { timeout: 90000 }, async (t) => {
  const { root, base } = await fixture()
  const checkout = await realpath(root)
  const agentDir = join(base, 'agent')
  const inherited = process.env.PI_HARNESS_AGENT_DIR
  process.env.PI_HARNESS_AGENT_DIR = agentDir
  const launches: string[] = []
  const launch = async (_store: unknown, id: string) => void launches.push(id)
  const { session } = await captureSession(
    checkout,
    agentDir,
    [createHarness({ jobs: { launch, tickMs: 60000, retryMs: 60000 } })],
    async (context) => scripted(context),
  )
  const terminal = new VirtualTerminal(160, 60)
  const ui = await interactive(session, terminal)
  t.after(async () => {
    ui.stop()
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
    await session.dispose()

    if (inherited === undefined) {
      delete process.env.PI_HARNESS_AGENT_DIR
    } else {
      process.env.PI_HARNESS_AGENT_DIR = inherited
    }

    await rm(base, { recursive: true, force: true })
  })
  await ui.until('startup', (v) => v.text.includes('Pi harness'))

  // The whole transcript, scrolled or not, so output that ran off the screen still counts.
  const chat = Reflect.get(ui.mode, 'chatContainer') as Container
  const transcript = () =>
    chat
      .render(160)
      .map((line) => stripTerminalSequences(line).trimEnd())
      .join('\n')
  const send = async (text: string, answer: string) => {
    terminal.type(text)
    terminal.key(enter)
    return ui.until(answer, (v) => v.text.includes(answer) && !transcript().includes('Running'))
  }

  // Default: one truthful row per tool. No shell output, no job payload, no routing prose and
  // no diff for an edit that was refused.
  let view = await send('First turn', 'first done.')
  show('first turn, 160 columns', view)
  let text = transcript()
  assert.match(text, /▸ Run shell command · 1 call · Done/, text)
  assert.match(text, /▸ edit · src\/value\.js · Edit not applied\n {3}Product files change/, text)
  assert.match(text, /▸ job start · first job · j1 queued/, text)
  assert.doesNotMatch(text, /first-120|"checkout"|"writePaths"|Host file tools|value = 1/)
  assert.doesNotMatch(text, /Applied/)
  assert.equal(launches.length, 1, 'The job started; only its row is folded')

  // The model still receives the whole output and the routing guidance.
  const results = session.messages.filter((message) => message.role === 'toolResult')
  const resultText = JSON.stringify(results)
  assert.ok(resultText.includes('first-120'), 'The shell output reaches the model')
  assert.ok(resultText.includes(JSON.stringify(workerHandoff).slice(1, -1)))

  // Deliberate expansion by keyboard shows everything that settled while folded.
  terminal.key(expandTools)
  view = await ui.until('expanded', (v) => v.text.includes('Tool output: expanded'))
  text = transcript()
  assert.match(text, /first-1\n[\s\S]*first-120/, text)
  assert.match(text, /Edit not applied · src\/value\.js\n Host file tools are for setup/, text)
  assert.match(text, /Proposed change, not applied:\n - value = 0\n \+ value = 1/, text)
  assert.match(text, /"writePaths": \[/, text)

  // Rows that stream, run and settle while expansion is on arrive folded: no raw flash.
  view = await send('Second turn', 'second done.')
  show('second turn while expanded, 160 columns', view)
  text = transcript()
  assert.match(text, /first-120/, 'Rows opened deliberately stay open')
  assert.doesNotMatch(text, /second-120|"title": "second job"/, text)
  assert.match(text, /▸ job start · second job · j2 queued/, text)
  assert.match(text, /▸ edit · src\/value\.js · Edit not applied/, text)

  // A click opens a folded row at once, even while expansion is on.
  const row = locate(view, 'job start · second job')
  terminal.click(row.x + 2, row.y)
  await ui.until('clicked open', () => transcript().includes('"title": "second job"'))

  // A rebuild, as a reload or resume does, never re-expands rows by itself.
  Reflect.get(ui.mode, 'renderCurrentSessionState').call(ui.mode)
  view = ui.screen()
  show('rebuilt while expansion is on, 160 columns', view)
  text = transcript()
  assert.doesNotMatch(text, /first-120|second-120|"writePaths"|Host file tools/, text)
  assert.match(text, /▸ edit · src\/value\.js · Edit not applied/, text)

  // A split terminal keeps the rows short, and the status is never cut.
  terminal.setSize(52, 60)
  view = await ui.until('split', (v) => v.text.includes('Edit not applied'))
  show('rebuilt, split terminal of 52 columns', view)
  assert.match(view.text, /▸ edit · src\/value\.js · Edit not applied/, view.text)
  assert.match(view.text, /▸ job start · second job · j2 queued/, view.text)
})

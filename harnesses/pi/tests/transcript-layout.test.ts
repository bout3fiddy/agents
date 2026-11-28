import assert from 'node:assert/strict'
import { realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import {
  AssistantMessageComponent,
  getMarkdownTheme,
  initTheme,
  type Theme,
} from '@earendil-works/pi-coding-agent'
import type { AssistantMessage, Context } from '@earendil-works/pi-ai'
import {
  stripTerminalSequences,
  visibleWidth,
  type Container,
  type TUI,
} from '@earendil-works/pi-tui'
import { createHarness } from '../src/extension.ts'
import {
  bubble,
  bubbleLimit,
  bubbleMinimum,
  conversationContainers,
  decorate,
  edgeMarked,
  layoutMinimum,
  rightInset,
  separated,
  textColumn,
  zonePrefix,
} from '../src/transcript-layout.ts'
import { captureSession } from './session-support.ts'
import { fixture } from './support.ts'
import { interactive, locate, VirtualTerminal, type Screen } from './terminal-support.ts'

const enter = '\r'
const newline = '\n'
const up = '\x1b[A'

/** Final answer: prose that wraps, then blocks whose layout belongs to Pi's Markdown renderer. */
const answer = [
  'The parser now keeps every ISBN as a thirteen digit string, and hyphens are removed before ' +
    'the checksum runs so the stored form never depends on how the user typed it.',
  '',
  '```ts',
  'export function normalize(isbn: string): string {',
  "  return isbn.replaceAll('-', '') // 版本 🙂",
  '}',
  '```',
  '',
  '| Field | Before | After |',
  '| ----- | ------ | ----- |',
  '| isbn  | 0-306-40615-2 | 9780306406157 |',
  '| title | 表 | 表 |',
  '',
  '```diff',
  '- const value = 0',
  '+ const value = 1',
  '```',
].join('\n')

const opening = 'I will read the source and search for callers.'

const typed = ['Please review the ISBN parser 版本 🙂', 'and keep tables intact']
const wrapping =
  'This last request line is deliberately long so the composer wraps it onto a hanging ' +
  'continuation row under the text column, even on a wide terminal that leaves the chat a ' +
  'hundred and sixty columns.'

/** One tool round, then the answer. The host's stop check and any later turn get no reply. */
function scripted(context: Context): AssistantMessage['content'] {
  const last = context.messages.at(-1)
  const answered = context.messages.some(
    (message) =>
      message.role === 'assistant' &&
      message.content.some((part) => part.type === 'text' && part.text === answer),
  )

  if (answered) {
    return []
  }

  if (last?.role === 'toolResult') {
    const results = context.messages.filter((message) => message.role === 'toolResult').length
    return results >= 2 ? [{ type: 'text', text: answer }] : []
  }

  return [
    { type: 'text', text: opening },
    { type: 'toolCall', id: 'read-1', name: 'project_read', arguments: { path: 'src/value.js' } },
    { type: 'toolCall', id: 'search-1', name: 'project_search', arguments: { query: 'value' } },
  ]
}

/** Run with NO_COLOR set to `value`, or unset, and restore the ambient setting after. */
function colour<T>(value: string | undefined, run: () => T): T {
  const ambient = process.env.NO_COLOR
  const apply = (next: string | undefined) => {
    if (next === undefined) {
      delete process.env.NO_COLOR
    } else {
      process.env.NO_COLOR = next
    }
  }
  apply(value)

  try {
    return run()
  } finally {
    apply(ambient)
  }
}

/** Set TRANSCRIPT_LAYOUT_SCREENS=1 to print each compared screen for review. */
function show(label: string, view: Screen) {
  if (process.env.TRANSCRIPT_LAYOUT_SCREENS) {
    const rows = view.lines.map((line) => line.trimEnd())
    const last = rows.findLastIndex(Boolean)
    process.stderr.write(`\n=== ${label} ===\n${rows.slice(0, last + 1).join('\n')}\n`)
  }
}

/** Display cell where a row's text starts, after its gutter. */
function textStart(line: string) {
  return visibleWidth(line) - visibleWidth(line.trimStart())
}

function row(view: Screen, text: string) {
  const at = locate(view, text)
  return { ...at, line: view.lines[at.y]! }
}

/**
 * The sent user turn on screen: its bordered rows, the bubble's columns, and the column where
 * its text starts on each row.
 */
function sentBubble(view: Screen, text: string) {
  const at = locate(view, text)
  let top = at.y

  while (top > 0 && !view.lines[top]!.includes('╭')) {
    top--
  }

  let bottom = at.y

  while (bottom < view.lines.length - 1 && !view.lines[bottom]!.includes('╰')) {
    bottom++
  }

  const frame = view.lines[top]!
  const left = visibleWidth(frame.slice(0, frame.indexOf('╭')))
  const right = left + visibleWidth(frame.trim()) - 1
  const rows = view.lines.slice(top + 1, bottom)
  const starts = rows.map((line) => left + 1 + textStart(line.slice(line.indexOf('│') + 1)))
  return { top, bottom, left, right, rows, starts }
}

/** Pi's own rendering of the final answer at the block's width, with nothing of ours applied. */
function piAnswer(width: number) {
  const message: AssistantMessage = {
    role: 'assistant',
    api: 'openai-completions',
    provider: 'capture',
    model: 'capture',
    content: [{ type: 'text', text: answer }],
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: 0,
  }
  const component = new AssistantMessageComponent(message, false, getMarkdownTheme())
  const lines = component
    .render(width - (textColumn - 1))
    .map((line) => stripTerminalSequences(line).trimEnd())
  const first = lines.findIndex(Boolean)
  const last = lines.findLastIndex(Boolean)
  return lines.slice(first, last + 1).map((line) => (line ? ' '.repeat(textColumn - 1) + line : ''))
}

/** The answer's rows on screen, as many as Pi's own rendering has, blank rows included. */
function answerRows(view: Screen, count: number) {
  const top = locate(view, 'The parser now keeps').y
  return view.lines.slice(top, top + count).map((line) => line.trimEnd())
}

function sameAnswer(view: Screen, width: number) {
  const expected = piAnswer(width)
  assert.deepEqual(answerRows(view, expected.length), expected)
}

test('blocks are prefixed or cropped, never re-wrapped, and keep prompt markers', () => {
  initTheme('dark', false)
  const theme = { bg: (_: string, s: string) => s, fg: (_: string, s: string) => s } as Theme
  const zoneStart = '\x1b]133;A\x07'
  const zoneEnd = '\x1b]133;B\x07\x1b]133;C\x07'
  const source = [
    zoneStart + '\x1b[44m      \x1b[49m',
    '\x1b[44m \x1b[1mbold\x1b[22m 表🙂 \x1b[49m',
    '\x1b[44m tail   \x1b[49m',
    zoneEnd + '\x1b[44m      \x1b[49m',
  ]
  const tool = decorate(['', ...source.slice(1, 3), ''], 1)
  assert.equal(tool.row, -1)
  assert.deepEqual(tool.lines, [' ' + source[1], ' ' + source[2]])

  // Only unstyled spacer rows are trimmed; a styled panel row is content.
  const panel = decorate(['', source[1]!, '\x1b[42m   \x1b[49m', ''], 0)
  assert.deepEqual(panel.lines, [source[1], '\x1b[42m   \x1b[49m'])

  // Rows reserved below an image keep their height.
  assert.equal(decorate(['', '\x1b_Gf=100;AAAA\x1b\\', '', ''], 0).lines.length, 3)
  assert.deepEqual(decorate(['', ''], 0).lines, [])

  // A user bubble: the textless panel rows go, the border takes their place and the prompt
  // markers, and the text keeps its styling and wide characters, cropped to its longest row.
  const width = 60
  const user = colour('1', () => bubble(source, width, 1, theme))
  const content = visibleWidth('bold 表🙂')
  const left = width - rightInset - (content + 4)
  assert.equal(user.lines.length, 4)
  assert.equal(user.lines[0], zoneStart + ' '.repeat(left) + '╭' + '─'.repeat(content + 2) + '╮')
  assert.ok(user.lines[3]!.startsWith(zoneEnd + ' '.repeat(left) + '╰'), user.lines[3])
  const rows = user.lines.map((line) => stripTerminalSequences(line.replace(zonePrefix, '')))
  assert.deepEqual(rows.slice(1, 3), [
    ' '.repeat(left) + '│ bold 表🙂 │',
    ' '.repeat(left) + '│ tail      │',
  ])
  assert.ok(user.lines[1]!.includes('\x1b[1mbold'), 'Styling inside the bubble is Pi’s own')
  assert.ok(user.lines.every((line) => visibleWidth(line) === width - rightInset))

  // Long rows wrap inside the widest bubble, which never reaches the left margin.
  const long = [' ' + 'x'.repeat(bubbleLimit(160) - 4) + ' ']
  const wide = colour('1', () => bubble(long, 160, 1, theme))
  assert.equal(visibleWidth(wide.lines[1]!), 160 - rightInset)
  assert.ok(stripTerminalSequences(wide.lines[1]!).startsWith(' '.repeat(160 - 1 - 128) + '│'))
  assert.ok(bubbleLimit(bubbleMinimum) < bubbleMinimum - textColumn - rightInset)

  // A narrow chat keeps the rows and marks the right edge; Pi's own panel is untouched.
  const narrow = colour('1', () => edgeMarked(['', ' hi', ''], 30, theme))
  assert.deepEqual(narrow.lines.map(stripTerminalSequences), [' hi' + ' '.repeat(26) + '│'])
  assert.ok(!separated('tool', 'tool'))
  assert.ok(separated('assistant', 'tool') && separated('tool', 'assistant'))
  assert.ok(separated('user', 'user'))
})

test('Pi still mounts the chat and the editor where the layout looks for them', async (t) => {
  const { root, base } = await fixture()
  t.after(() => rm(base, { recursive: true, force: true }))
  const { session } = await captureSession(
    await realpath(root),
    join(base, 'agent'),
    [],
    async () => [],
  )
  const ui = await interactive(session, new VirtualTerminal(100, 30))
  t.after(async () => {
    ui.stop()
    await session.dispose()
  })
  const found = conversationContainers(ui.renderer as unknown as TUI)
  assert.ok(found, 'Pi moved its chat or editor container')
  assert.equal(found.chat, Reflect.get(ui.mode, 'chatContainer'))
  assert.equal(found.dock, Reflect.get(ui.mode, 'editorContainer'))

  // The composer reads the editor's visible row count to find its bottom border.
  const editor = Reflect.get(ui.mode, 'editor') as object
  editor.constructor.prototype.render.call(editor, 60)
  assert.equal(typeof Reflect.get(editor, 'renderedVisibleLineCount'), 'number')
})

test('conversation layout in the real fullscreen terminal', { timeout: 90000 }, async (t) => {
  const { root, base } = await fixture()
  const checkout = await realpath(root)
  const agentDir = join(base, 'agent')
  const inherited = process.env.PI_HARNESS_AGENT_DIR
  const ambientColour = process.env.NO_COLOR
  delete process.env.NO_COLOR
  process.env.PI_HARNESS_AGENT_DIR = agentDir
  await writeFile(join(checkout, 'src', 'value.js'), 'export const value = 0\n')
  const { session } = await captureSession(
    checkout,
    agentDir,
    [createHarness({ jobs: { tickMs: 60000, retryMs: 60000 } })],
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

    if (ambientColour !== undefined) {
      process.env.NO_COLOR = ambientColour
    }

    await rm(base, { recursive: true, force: true })
  })
  await ui.until('startup', (v) => v.text.includes('Pi harness'))

  // Composer: typed text and wrapped rows at the transcript's text column, the caret's own row,
  // and no extra glyph before the draft.
  terminal.type(typed[0]!)
  terminal.key(newline)
  terminal.type(typed[1]!)
  terminal.key(newline)
  terminal.type(wrapping)
  let view = await ui.until('typed draft', (v) => v.text.includes('continuation row'))
  show('composer draft, 160 columns', view)
  const draft = row(view, typed[0]!)
  assert.equal(draft.line.slice(0, textColumn).trim(), '', view.text)
  assert.equal(draft.x, textColumn, view.text)
  assert.equal(row(view, typed[1]!).x, textColumn, view.text)
  const wrapped = row(view, 'This last request')
  assert.equal(textStart(view.lines[wrapped.y + 1]!), textColumn, view.text)
  assert.ok(view.lines[draft.y - 1]!.startsWith('───'), 'The border spans the margin')

  // A click in the composer places the caret under the pointer.
  const target = row(view, 'and keep')
  terminal.click(target.x + 'and '.length, target.y)
  terminal.type('X')
  view = await ui.until('click edit', (v) => v.text.includes('and Xkeep'))
  terminal.key('\x7f')
  view = await ui.until('click edit undone', (v) => v.text.includes('and keep tables'))

  terminal.key(enter)
  view = await ui.until('answer', (v) => v.text.includes('+ const value = 1'))
  show('conversation, 160 columns', view)

  // The sent turn is a bubble against the chat's right edge, no wider than its share of the
  // chat. Every row inside it starts at the same column: wrapped words are left-aligned.
  const sent = sentBubble(view, typed[0]!)
  assert.equal(sent.right, 160 - rightInset - 1, view.text)
  assert.ok(sent.right - sent.left + 1 <= bubbleLimit(160), view.text)
  assert.ok(sent.left > textColumn + 8, 'The bubble keeps clear of the assistant column')
  assert.equal(sent.rows.length, 4, 'Three lines, the long one wrapped once\n' + view.text)
  assert.deepEqual(sent.starts, Array(4).fill(sent.left + 2), view.text)
  assert.match(sent.rows.join('\n'), /This last request[^\n]*\n[^\n]*hundred and sixty columns/)

  // Assistant prose and tool rows start at the text column.
  const prose = row(view, opening)
  const read = row(view, 'project read')
  const search = row(view, 'project search')
  const final = row(view, 'The parser now keeps')
  assert.equal(prose.x, textColumn)
  assert.equal(textStart(read.line), textColumn, view.text)
  assert.equal(final.x, textColumn)

  // One blank row where the speaker changes, none inside the tool group.
  assert.equal(view.lines[sent.bottom + 1]!.trim(), '', view.text)
  assert.equal(prose.y, sent.bottom + 2, view.text)
  assert.equal(read.y, prose.y + 2, view.text)
  assert.equal(search.y, read.y + 1, 'Related tool rows stay together\n' + view.text)
  assert.equal(final.y, search.y + 2, view.text)

  // Code, table and diff rows are exactly Pi's own rendering, behind the gutter.
  sameAnswer(view, 160)
  assert.ok(
    view.lines.every((line) => visibleWidth(line) <= 160),
    view.text,
  )
  const raw = ui.renderer.getScreenLines()
  assert.ok(
    raw.every((line) => visibleWidth(line) <= 160),
    'ANSI rows fit the terminal',
  )

  // Prompt navigation still finds the turn, and an unchanged transcript returns the same rows
  // without copying them.
  const chat = Reflect.get(ui.mode, 'chatContainer') as Container
  const document = chat.render(160)
  const zone = document.findIndex((line) => line.startsWith('\x1b]133;A'))
  assert.ok(document[zone]!.includes('╭') && document[zone + 1]!.includes('Please'))
  const zoneEnd = document.findIndex((line) => line.startsWith('\x1b]133;B'))
  assert.ok(zoneEnd > zone + 1 && document[zoneEnd]!.includes('╰'), 'The turn ends at its border')
  assert.equal(chat.render(160), document, 'An unchanged frame is reused')

  // A split terminal: same conversation, narrower chat, same column and grouping rules.
  terminal.setSize(80, 60)
  view = await ui.until('split', (v) => v.lines.every((line) => visibleWidth(line) <= 80))
  show('same conversation, split terminal of 80 columns', view)
  const split = sentBubble(view, typed[0]!)
  assert.equal(split.right, 80 - rightInset - 1, view.text)
  assert.ok(split.left >= 80 - rightInset - bubbleLimit(80), view.text)
  assert.ok(
    split.starts.every((start) => start === split.left + 2),
    view.text,
  )
  assert.equal(row(view, opening).x, textColumn, view.text)
  assert.equal(row(view, 'project search').y, row(view, 'project read').y + 1, view.text)
  sameAnswer(view, 80)

  // A narrow pane keeps the speakers apart with a bar at the message's right edge.
  terminal.setSize(bubbleMinimum - 8, 60)
  view = await ui.until('compact', (v) => !v.text.includes('╭'))
  show('compact terminal of 32 columns', view)
  const compact = row(view, 'Please')
  assert.equal(compact.line.trimEnd().at(-1), '│', view.text)
  assert.equal(visibleWidth(compact.line.trimEnd()), bubbleMinimum - 8, view.text)
  assert.equal(row(view, 'I will read').x, textColumn, view.text)

  // Below the minimum width Pi's own layout returns: no decoration, nothing lost.
  terminal.setSize(layoutMinimum - 2, 60)
  view = await ui.until('narrow', (v) => v.lines.every((line) => visibleWidth(line) <= 22))
  show('narrow terminal of 22 columns', view)
  assert.ok(!view.text.includes('╭'), view.text)
  assert.notEqual(row(view, 'columns.').line.trimEnd().at(-1), '│', view.text)
  terminal.setSize(160, 60)
  view = await ui.until('wide again', (v) => v.text.includes('│ Please'))

  // Clicking a tool row still opens its details; clicking it again folds them.
  const tool = row(view, 'project read')
  terminal.click(tool.x + 2, tool.y)
  view = await ui.until('tool details', (v) => v.text.includes('export const value = 0'))
  show('tool row opened by a click', view)
  terminal.click(row(view, 'project read').x + 2, row(view, 'project read').y)
  view = await ui.until('tool folded', (v) => !v.text.includes('export const value = 0'))

  // Text selection still runs over the transcript; it selects the user's words.
  const words = row(view, 'Please review')
  terminal.key(`\x1b[<0;${words.x + 1};${words.y + 1}M`)
  terminal.key(`\x1b[<32;${words.x + 14};${words.y + 1}M`)
  terminal.key(`\x1b[<0;${words.x + 14};${words.y + 1}m`)
  ui.screen()
  assert.ok(ui.renderer.hasActiveSelection(), 'Dragging selects text')
  const selected = Reflect.get(ui.renderer, 'getActiveSelectionText').call(ui.renderer)
  assert.match(String(selected), /Please review/)
  ui.renderer.resetTextSelection()

  // History: Up in the empty editor restores the sent draft with its rows.
  terminal.key(up)
  const draftRow = (v: Screen) => v.lines.findLastIndex((line) => line.includes(typed[0]!))
  view = await ui.until('history', (v) => draftRow(v) > row(v, '+ const value').y)
  show('history restored into the composer', view)
  const restored = draftRow(view)
  assert.equal(textStart(view.lines[restored]!), textColumn, view.text)
  assert.equal(textStart(view.lines[restored + 1]!), textColumn, view.text)

  // The bubble's border is drawn in a muted theme colour. Under NO_COLOR the harness adds no
  // styling: the border is plain and the words are unchanged.
  const turnRow = (value: string | undefined) =>
    colour(value, () => {
      chat.invalidate()
      return chat
        .render(160)
        .map((line) => line.replace(zonePrefix, ''))
        .find((line) => stripTerminalSequences(line).includes(typed[0]!))!
    })
  const coloured = turnRow(undefined)
  const monochrome = turnRow('1')
  const border = coloured.indexOf('│')
  assert.ok(coloured.slice(0, border).includes('\x1b['), 'The border is styled')
  assert.match(monochrome, /^ +│/, JSON.stringify(monochrome))
  assert.equal(stripTerminalSequences(monochrome), stripTerminalSequences(coloured))

  // Shutdown restores Pi's own containers.
  await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
  const found = conversationContainers(ui.renderer as unknown as TUI)
  assert.ok(found && !Object.hasOwn(found.chat, 'render') && !Object.hasOwn(found.dock, 'render'))
})

test('NO_COLOR keeps the bubble and edge bar as plain glyphs', () => {
  const theme = {
    bg: () => assert.fail('No harness background under NO_COLOR'),
    fg: () => assert.fail('No harness colour under NO_COLOR'),
  } as unknown as Theme
  const { lines } = colour('1', () => bubble([' hello', ' world'], 50, 1, theme))
  const left = ' '.repeat(50 - rightInset - 9)
  assert.deepEqual(lines.map(stripTerminalSequences), [
    left + '╭───────╮',
    left + '│ hello │',
    left + '│ world │',
    left + '╰───────╯',
  ])
  const marked = colour('1', () => edgeMarked([' hello'], 30, theme).lines)
  assert.deepEqual(marked.map(stripTerminalSequences), [' hello' + ' '.repeat(23) + '│'])
})

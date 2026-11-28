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
  conversationContainers,
  decorate,
  gutterMinimum,
  separated,
  textColumn,
  userMarker,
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

test('decorate prefixes rows without re-wrapping and moves prompt markers', () => {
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
  const user = decorate(source, 'user', 2, theme)
  assert.equal(user.skip, 1)
  assert.equal(user.lines.length, 2)
  assert.ok(user.lines[0]!.startsWith(zoneStart + ' ' + userMarker), user.lines[0])
  assert.ok(user.lines[1]!.startsWith(zoneEnd + '  '), user.lines[1])

  // Exactly the source rows follow the gutter: styling and wide characters are untouched.
  assert.equal(user.lines[0]!.slice(zoneStart.length + 2), source[1])
  assert.equal(user.lines[1]!.slice(zoneEnd.length + 2), source[2])

  // Only unstyled spacer rows are trimmed from other blocks; a styled panel row is content.
  const tool = decorate(['', source[1]!, '\x1b[42m   \x1b[49m', ''], 'tool', 2, theme)
  assert.deepEqual(tool.lines, ['  ' + source[1], '  \x1b[42m   \x1b[49m'])

  // Rows reserved below an image keep its height.
  const image = decorate(['', '\x1b_Gf=100;AAAA\x1b\\', '', ''], 'tool', 2, theme)
  assert.equal(image.lines.length, 3)
  assert.deepEqual(decorate(['', ''], 'assistant', 2, theme).lines, [])

  // The user panel's theme background continues under the gutter; assistant rows stay neutral.
  const marking = {
    bg: (token: string, s: string) => `<${token}>${s}</>`,
    fg: (token: string, s: string) => `{${token}}${s}{/}`,
  } as unknown as Theme
  const panel = colour(undefined, () => decorate([' a', ' b'], 'user', 2, marking).lines)
  assert.deepEqual(panel, [
    `<userMessageBg>{userMessageText} ${userMarker}{/}</> a`,
    '<userMessageBg>{userMessageText}  {/}</> b',
  ])
  assert.deepEqual(decorate([' a'], 'assistant', 2, marking).lines, ['   a'])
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

  // Composer: `›` in the gutter of the first row, typed text and wrapped rows at the text column.
  terminal.type(typed[0]!)
  terminal.key(newline)
  terminal.type(typed[1]!)
  terminal.key(newline)
  terminal.type(wrapping)
  let view = await ui.until('typed draft', (v) => v.text.includes('continuation row'))
  show('composer draft, 160 columns', view)
  const draft = row(view, typed[0]!)
  assert.equal(draft.line.slice(0, 3), ' ' + userMarker + ' ', view.text)
  assert.equal(draft.x, textColumn, view.text)
  assert.equal(row(view, typed[1]!).x, textColumn, view.text)
  const wrapped = row(view, 'This last request')
  const hanging = view.lines[wrapped.y + 1]!
  assert.equal(textStart(hanging), textColumn, view.text)
  assert.ok(view.lines[draft.y - 1]!.startsWith('───'), 'The border spans the gutter')

  // A click in the composer places the caret under the pointer, after the gutter.
  const target = row(view, 'and keep')
  terminal.click(target.x + 'and '.length, target.y)
  terminal.type('X')
  view = await ui.until('click edit', (v) => v.text.includes('and Xkeep'))
  terminal.key('\x7f')
  view = await ui.until('click edit undone', (v) => v.text.includes('and keep tables'))
  const composed = [view.lines[wrapped.y]!.trimEnd(), hanging.trimEnd()]

  terminal.key(enter)
  view = await ui.until('answer', (v) => v.text.includes('+ const value = 1'))
  show('conversation, 160 columns', view)

  // The user turn: marker, then the same rows the composer showed, wrapped at the same width.
  const turn = row(view, typed[0]!)
  assert.equal(turn.line.slice(0, 3), ' ' + userMarker + ' ', view.text)
  assert.equal(turn.x, textColumn, view.text)
  assert.equal(row(view, typed[1]!).x, textColumn, view.text)
  const sent = row(view, 'This last request')
  assert.deepEqual(
    [sent.line.trimEnd(), view.lines[sent.y + 1]!.trimEnd()].map((line) => line.slice(textColumn)),
    composed.map((line) => line.slice(textColumn)),
    'Composer and transcript wrap the same words onto the same rows',
  )

  // Assistant prose and tool rows are neutral and start at the text column.
  const prose = row(view, opening)
  const read = row(view, 'project read')
  const search = row(view, 'project search')
  const final = row(view, 'The parser now keeps')
  assert.equal(prose.line.slice(0, textColumn).trim(), '', 'Assistant gutter is empty')
  assert.equal(prose.x, textColumn)
  assert.equal(textStart(read.line), textColumn, view.text)

  // One blank row where the speaker changes, none inside the tool group.
  assert.equal(view.lines[sent.y + 2]!.trim(), '', view.text)
  assert.equal(prose.y, sent.y + 3, view.text)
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
  assert.ok(document.some((line) => line.startsWith('\x1b]133;A') && line.includes('Please')))
  assert.equal(chat.render(160), document, 'An unchanged frame is reused')

  // A split terminal: same conversation, narrower chat, same column and grouping rules.
  terminal.setSize(80, 60)
  view = await ui.until('split', (v) => v.lines.every((line) => visibleWidth(line) <= 80))
  show('same conversation, split terminal of 80 columns', view)
  assert.equal(row(view, typed[0]!).line.slice(0, 3), ' ' + userMarker + ' ', view.text)
  assert.equal(row(view, 'project search').y, row(view, 'project read').y + 1, view.text)
  sameAnswer(view, 80)

  // Below the minimum width Pi's own layout returns: no gutter, nothing lost.
  terminal.setSize(gutterMinimum - 2, 60)
  view = await ui.until('narrow', (v) => v.lines.every((line) => visibleWidth(line) <= 22))
  show('narrow terminal of 22 columns', view)
  assert.ok(!view.text.includes(userMarker + ' Please'), view.text)
  terminal.setSize(160, 60)
  view = await ui.until('wide again', (v) => v.text.includes(' ' + userMarker + ' Please'))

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
  assert.equal(view.lines[restored]!.slice(0, 3), ' ' + userMarker + ' ', view.text)
  assert.equal(textStart(view.lines[restored + 1]!), textColumn, view.text)

  // The user turn's theme background starts in the gutter. Under NO_COLOR the harness adds no
  // styling: the cue is the glyph alone and the words are unchanged.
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
  assert.ok(coloured.startsWith('\x1b['), 'The panel styling begins in the gutter')
  assert.ok(coloured.indexOf(userMarker) > 0, JSON.stringify(coloured))
  assert.ok(monochrome.startsWith(' ' + userMarker), JSON.stringify(monochrome))
  assert.equal(stripTerminalSequences(monochrome), stripTerminalSequences(coloured))

  // Shutdown restores Pi's own containers.
  await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
  const found = conversationContainers(ui.renderer as unknown as TUI)
  assert.ok(found && !Object.hasOwn(found.chat, 'render') && !Object.hasOwn(found.dock, 'render'))
})

test('NO_COLOR keeps the gutter cue as a glyph without harness styling', () => {
  const theme = {
    bg: () => assert.fail('No harness background under NO_COLOR'),
    fg: () => assert.fail('No harness colour under NO_COLOR'),
  } as unknown as Theme
  const { lines } = colour('1', () => decorate([' hello', ' world'], 'user', 2, theme))
  assert.deepEqual(lines, [' ' + userMarker + ' hello', '   world'])
})

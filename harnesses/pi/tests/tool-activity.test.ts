import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  createEditToolDefinition,
  initTheme,
  ToolExecutionComponent,
  type ToolRenderers,
} from '@earendil-works/pi-coding-agent'
import { stripTerminalSequences, type TUI } from '@earendil-works/pi-tui'
import { workerHandoff } from '../src/host-file-routing.ts'
import { compactTool, failureReason } from '../src/tool-activity.ts'

initTheme('dark', false)

test('job tools show readable nested parameters and receipts in the transcript', () => {
  const args = { id: 'j12', text: 'Update' }
  const view = new ToolExecutionComponent(
    'job_message',
    'call',
    args,
    {},
    compactTool('job_message'),
    { requestRender() {} } as TUI,
    process.cwd(),
  )
  const receipt =
    '{"revision":2,"messages":[{"text":"a, {b}","revision":2}],"sequence":9007199254740993}'
  const content = [
    { type: 'text' as const, text: receipt },
    { type: 'text' as const, text: 'A plain diagnostic.' },
  ]
  view.updateResult({ content, details: {}, isError: false })
  const read = () =>
    view
      .render(80)
      .map(stripTerminalSequences)
      .map((s) => s.trimEnd())
      .join('\n')
  const folded = read()
  assert.match(folded, /job message · j12/)
  assert.doesNotMatch(folded, /"messages"/)
  view.setExpanded(true)
  const expanded = read()
  assert.match(expanded, /job message · arguments\n\{\n  "id":/)
  assert.match(
    expanded,
    /Result\n\{\n  "revision": 2,\n  "messages": \[\n    \{\n      "text": "a, \{b\}"/,
  )
  assert.match(expanded, /"sequence": 9007199254740993\n\}\nA plain diagnostic\./)
  assert.equal(content[0]?.text, receipt)
  view.updateResult({
    content: [{ type: 'text', text: '{"partial":' }],
    details: {},
    isError: true,
  })
  assert.match(read(), /Error\n\{"partial":/)
  view.setExpanded(false)
  assert.match(read(), /Failed/)
})

test('an applied edit shows Pi’s diff on request; a failed one never looks applied', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-harness-edit-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'value.js'), 'export const value = 0\n')
  const tool = createEditToolDefinition(root)
  const args = { path: 'value.js', edits: [{ oldText: 'value = 0', newText: 'value = 1' }] }
  const view = () =>
    new ToolExecutionComponent(
      'edit',
      'edit-1',
      args,
      {},
      compactTool('edit', tool as unknown as ToolRenderers),
      { requestRender() {} } as TUI,
      root,
    )
  const read = (component: ToolExecutionComponent) =>
    component
      .render(80)
      .map((line) => stripTerminalSequences(line).trimEnd())
      .join('\n')
  const context = { cwd: root } as Parameters<typeof tool.execute>[4]
  const applied = await tool.execute('edit-1', args, undefined, undefined, context)
  assert.equal(await readFile(join(root, 'value.js'), 'utf8'), 'export const value = 1\n')
  const done = view()
  done.updateResult({ ...applied, isError: false })
  assert.equal(read(done), '\n▸ edit · value.js · Applied')
  done.setExpanded(true)
  assert.match(read(done), /-1 export const value = 0\n\+1 export const value = 1/)

  // The same edit again matches nothing. The file is unchanged and the row says so.
  const failure = await tool
    .execute('edit-1', args, undefined, undefined, context)
    .then(() => assert.fail('The repeated edit should not apply'))
    .catch((error: Error) => error.message)
  const refused = view()
  refused.updateResult({ content: [{ type: 'text', text: failure }], details: {}, isError: true })
  const folded = read(refused)
  assert.match(folded, /^\n▸ edit · value\.js · Edit not applied\n {2}Could not find/)
  assert.doesNotMatch(folded, /Applied/)
  refused.setExpanded(true)
  const details = read(refused)
  assert.match(details, /Edit not applied · value\.js\nCould not find/)
  assert.match(details, /Proposed change, not applied:\n- value = 0\n\+ value = 1/)
  assert.doesNotMatch(details, /\+1 export/, 'No applied-looking diff')
  assert.equal(await readFile(join(root, 'value.js'), 'utf8'), 'export const value = 1\n')

  // Host routing's guidance to the model is summarized; an added reason is kept.
  assert.equal(failureReason(workerHandoff), 'Product files change through a job')
  assert.equal(
    failureReason('Use a plain path without shorthand. ' + workerHandoff),
    'Use a plain path without shorthand.',
  )
  assert.equal(failureReason('{"error":1}'), 'Click for details')
})

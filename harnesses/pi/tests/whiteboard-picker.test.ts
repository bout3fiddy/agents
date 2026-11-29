import assert from 'node:assert/strict'
import { lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { ExtensionUIContext } from '@earendil-works/pi-coding-agent'
import { openBoardEndpoint } from '../src/whiteboard-cli.ts'
import { registerWhiteboard } from '../src/whiteboard.ts'
import { captureSession } from './session-support.ts'
import { fixture } from './support.ts'
import { directiveArgv, gate, ManualClock } from './whiteboard-support.ts'

const target = '1111111111111111'
const other = '2222222222222222'
const revision = 'a'.repeat(64)
const newer = 'b'.repeat(64)
const success = (code: string, data = {}) => ({ status: 'success', code, ...data })
const failure = (code: string) => ({ status: 'failure', code, message: 'private-marker' })
const inspect = (rev = revision, leave: string | null = other, displace: string | null = 'old') =>
  success('inspected', {
    workflow_version: 1,
    session: target,
    revision: rev,
    leave,
    displace,
    deliveries: [target, ...(leave ? [leave] : [])].map((session) => ({
      session,
      unpolled: 0,
      queued: 0,
      received: 0,
      working: 0,
    })),
    recovery: null,
    interrupted: [],
  })
const token = 'c'.repeat(64)
const deliveries = [
  { session: target, unpolled: 1, queued: 2, received: 3, working: 4 },
  { session: other, unpolled: 5, queued: 0, received: 0, working: 1 },
]
const recoverable = {
  ...inspect(),
  deliveries,
  interrupted: deliveries.flatMap((row) =>
    ['queued', 'received', 'working'].flatMap((state) =>
      Array.from({ length: row[state as 'queued' | 'received' | 'working'] }, (_, i) => ({
        session: row.session,
        id:
          `00000000-0000-4000-800${['queued', 'received', 'working'].indexOf(state)}-` +
          String(i).padStart(12, '0'),
        state,
      })),
    ),
  ),
  recovery: token,
  message: `private-marker ${token}`,
}
const sessions = ['default', other, target].map((id) => ({
  id,
  name: 'Notes',
  named_by: 'person',
  label: 'Notes',
  created_at_ms: 1,
  stage_url: 'http://stage',
}))
const list = success('sessions', { sessions })
const attached = success('attached', { session: target })

// Disposable subprocess: consume a bounded response schedule and capture only argv. Fresh output
// files must not exist, even on a second attach after a failure to install the first binding.
const cli = `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args[0] === 'whiteboard-directives') {
  console.log(JSON.stringify({status:'success', code:'directives', protocol:4, version:1,
    instructions:['Answer the person'], argv:${JSON.stringify(directiveArgv)}}))
  process.exit(0)
}
const plan = JSON.parse(fs.readFileSync('plan.json', 'utf8'))
fs.appendFileSync('calls', JSON.stringify(args) + '\\n')
const step = plan.shift()
fs.writeFileSync('plan.json', JSON.stringify(plan))
if (!step) process.exit(99)
const out = args.indexOf('--out')
if (out !== -1 && step.status === 'success' && !step.missing) {
  const path = args[out + 1]
  const link = args[0] === 'whiteboard-link'
  if (!link || !fs.existsSync(path)) {
    fs.writeFileSync(path, 'private-marker', { mode: 0o600, flag: 'wx' })
  }
  if (link) step.binding_file = path
}
if (step.dropReply) process.exit(1)
delete step.missing
console.log(JSON.stringify(step))
if (step.status === 'failure') process.exit(1)
`

async function harness(t: TestContext, installed = false) {
  const { base, root } = await fixture()
  const bin = join(base, installed ? 'src/cli/main.ts' : 'cli.cjs')
  await mkdir(dirname(bin), { recursive: true })
  await writeFile(bin, cli, { mode: 0o700 })
  const previous = process.env.PI_WHITEBOARD_BIN
  const priorData = process.env.BOARD_DATA_DIR
  const data = join(base, 'data')
  await mkdir(join(data, 'bindings'), { recursive: true, mode: 0o700 })

  if (installed) {
    delete process.env.BOARD_DATA_DIR
  } else {
    process.env.BOARD_DATA_DIR = data
  }

  process.env.PI_WHITEBOARD_BIN = bin
  const clock = new ManualClock()
  let active: { binding: string; send: (event: object) => void } | undefined
  const open: typeof openBoardEndpoint = async (...args) => {
    const endpoint = await openBoardEndpoint(...args)
    return {
      ...endpoint,
      listen: async (signal, consume) => {
        assert.equal(active, undefined)
        const done = gate()
        active = { binding: endpoint.binding, send: consume }
        signal.addEventListener('abort', done.release, { once: true })
        await done.wait
        active = undefined
      },
    }
  }
  const model: string[] = []
  const { session, runtime } = await captureSession(
    root,
    base,
    [(pi) => registerWhiteboard(pi, open, clock)],
    async (context) => {
      model.push(JSON.stringify(context.messages.at(-1)?.content))
      return [{ type: 'text', text: 'Done.' }]
    },
  )
  t.after(async () => {
    await session.dispose()
    await runtime.settleCredentialWrites()

    if (priorData === undefined) {
      delete process.env.BOARD_DATA_DIR
    } else {
      process.env.BOARD_DATA_DIR = priorData
    }

    if (previous === undefined) {
      delete process.env.PI_WHITEBOARD_BIN
    } else {
      process.env.PI_WHITEBOARD_BIN = previous
    }

    await rm(base, { recursive: true, force: true })
  })
  const prompts: string[] = []
  const notices: string[] = []
  const confirmations: boolean[] = []
  const choices: (string | undefined)[] = []
  const ui = {
    select: async (_title: string, options: string[]) => {
      prompts.push(options.join('\n'))
      return choices.shift()
    },
    confirm: async (title: string, message: string) => {
      prompts.push(title + '\n' + message)
      return confirmations.shift() ?? false
    },
    notify: (message: string) => notices.push(message),
  } as unknown as ExtensionUIContext
  await session.bindExtensions({ mode: 'tui', uiContext: ui })
  await session.prompt('Begin session')
  const owner = session.sessionManager.getSessionId()
  const endpoint = await openBoardEndpoint(root, owner, undefined, target)
  const links = () =>
    session.sessionManager
      .getEntries()
      .filter((e) => e.type === 'custom' && e.customType === 'pi-whiteboard-link')

  async function plan(...rows: object[]) {
    await writeFile(join(root, 'plan.json'), JSON.stringify(rows))
    await writeFile(join(root, 'calls'), '')
  }

  async function calls(): Promise<string[][]> {
    const rows = (await readFile(join(root, 'calls'), 'utf8')).trim()
    assert.ok((await readFile(join(root, 'plan.json'), 'utf8')) === '[]', 'CLI plan not exhausted')
    return rows ? rows.split('\n').map((row) => JSON.parse(row)) : []
  }

  async function pick(...answers: boolean[]) {
    choices.push('Choose existing', `${target}  Notes`)
    confirmations.push(...answers)
    await session.prompt('/start_whiteboard')
  }

  return {
    root,
    data,
    listener: () => active,
    owner,
    session,
    clock,
    model,
    endpoint,
    links,
    choices,
    prompts,
    notices,
    plan,
    calls,
    pick,
  }
}

test('cancel or unfinished delivery keeps the old binding, link and listener', async (t) => {
  const h = await harness(t)
  await h.plan(
    success('linked', {
      session: other,
      owner: h.owner,
      protocol: 4,
      native: true,
      draw_url: 'http://local/draw',
      stage_url: 'http://local/stage',
    }),
  )
  await h.session.prompt('/start_whiteboard native')
  const oldBinding = (await h.calls())[0]![4]!
  assert.equal(h.links().length, 1)

  for (const [choices, rows] of [
    [[undefined], []],
    [['Choose existing', undefined], [list]],
    [
      ['Choose existing', `${target}  Notes`],
      [list, inspect()],
    ],
  ] as const) {
    h.choices.push(...choices)
    await h.plan(...rows)
    await h.session.prompt('/start_whiteboard')
    assert.equal((await h.calls()).length, rows.length)
    assert.equal(h.links().length, 1)
  }

  await h.plan(list, recoverable)
  await h.pick(false)
  assert.equal((await h.calls()).length, 2, 'Declining interruption never calls attach')
  assert.equal(h.links().length, 1)

  // The refusal permits inspection, not interruption. The second prompt is declined.
  await h.plan(list, inspect(), failure('event_in_flight'), recoverable)
  await h.pick(true)
  assert.equal((await h.calls()).length, 4, 'An unfinished delivery is not silently retried')
  assert.match(h.notices.at(-1)!, /Finish the outstanding delivery/)
  assert.equal(h.links().length, 1)
  await assert.rejects(lstat(h.endpoint.binding), { code: 'ENOENT' })
  await h.clock.tick()
  assert.equal(h.listener()?.binding, oldBinding)
  assert.equal(h.model.length, 1, 'No model invocation for the picker')

  // A later, explicitly approved transfer replaces the live poller without a reload.
  await h.plan(list, inspect(), attached)
  await h.pick(true)
  assert.equal((await h.calls()).length, 3)
  assert.equal(h.links().length, 2)
  await h.clock.tick()
  assert.equal(h.listener()?.binding, h.endpoint.binding)
  assert.notEqual(h.endpoint.binding, oldBinding)
})

test('reopen after detach requires the exact picked ID', async (t) => {
  const h = await harness(t)
  await h.plan(list, inspect(), attached)
  await h.pick(true)
  await h.session.prompt('/stop_whiteboard')
  await h.session.reload()
  assert.equal(h.clock.delay, undefined)
  const entries = h.links()
  const reply = {
    owner: h.owner,
    protocol: 4,
    native: true,
    draw_url: 'http://local/draw',
    stage_url: 'http://local/stage',
  }

  for (const id of [other, target]) {
    await h.plan(success('linked', { ...reply, session: id }))
    await h.session.prompt('/start_whiteboard native')
    const [refresh] = await h.calls()
    const out = refresh![refresh!.indexOf('--out') + 1]!
    assert.notEqual(out, h.endpoint.binding)
    assert.deepEqual(
      [refresh],
      [
        [
          'whiteboard-link',
          '--owner',
          h.owner,
          '--binding',
          h.endpoint.binding,
          '--out',
          out,
          '--protocol',
          '4',
          '--native',
          '--json',
        ],
      ],
    )

    if (id !== target) {
      assert.match(h.notices.at(-1)!, /did not match/)
      assert.deepEqual(h.links(), entries)
      assert.equal(h.clock.delay, undefined)
    }
  }

  assert.equal(h.links().length, entries.length + 1)
  await h.clock.tick()
  assert.equal(h.listener()?.binding, h.endpoint.binding)
})

test('a stale attach requires consent to displace the winner', async (t) => {
  const h = await harness(t)
  await h.plan(list, inspect(), failure('assignment_changed'), inspect(newer, null, 'winner'))
  await h.pick(true, false)
  assert.deepEqual(
    (await h.calls()).map((args) => args[0]),
    ['session-list', 'whiteboard-inspect', 'whiteboard-attach', 'whiteboard-inspect'],
  )
  assert.deepEqual(h.prompts.slice(-2), [
    `Attach board ${target}?\nLeave board ${other}.\nDisplace owner old from board ${target}.`,
    `Attach board ${target}?\nDisplace owner winner from board ${target}.`,
  ])
  assert.equal(h.links().length, 0)
  assert.equal(h.clock.delay, undefined)
})

test('a newly exposed request needs fresh inspection and interrupt consent', async (t) => {
  const h = await harness(t)
  const clean = {
    ...inspect(),
    deliveries: deliveries.map((row) => ({ ...row, queued: 0, received: 0, working: 0 })),
    recovery: null,
  }
  await h.plan(list, clean, failure('event_in_flight'), recoverable, attached)
  await h.pick(true, true)
  const calls = await h.calls()
  assert.equal(calls[2]![calls[2]!.indexOf('--interrupt') + 1], '~')
  const args = calls[4]!
  assert.deepEqual(args.slice(5, args.indexOf('--out')), [
    '--revision',
    revision,
    '--leave',
    other,
    '--displace',
    'old',
    '--interrupt',
    token,
  ])
  const prompt = h.prompts.at(-1)!
  assert.match(prompt, /Interrupt deliveries/)
  assert.ok(
    prompt.includes(`Interrupt ${recoverable.interrupted[0]!.id} (queued) on board ${target}.`),
  )
  assert.ok(prompt.includes(`Leave board ${other}.`))
  assert.ok(prompt.includes(`Displace owner old from board ${target}.`))
  assert.ok(prompt.includes(`${target}: 1 unpolled, 2 exposed queued, 3 received, 4 working.`))
  assert.ok(prompt.includes(`${other}: 5 unpolled, 0 exposed queued, 0 received, 1 working.`))
  assert.match(prompt, /remain in chat as interrupted, not answered or replayed/)
  assert.match(prompt, /Unpolled requests stay queued/)
  const visible = JSON.stringify([
    h.model,
    h.notices,
    h.prompts,
    h.session.sessionManager.getEntries(),
  ])
  assert.ok(!visible.includes(token) && !visible.includes('private-marker'))
  assert.equal(h.links().length, 1)
})

test('stale recovery cannot spend old consent on a different set of requests', async (t) => {
  const h = await harness(t)
  await h.plan(list, recoverable, failure('no_response'), inspect(newer, null, null))
  await h.pick(true, false)
  assert.equal((await h.calls()).length, 4, 'An ambiguous interrupt is not silently retried')
  assert.equal(h.links().length, 0)

  const fresh = { ...recoverable, revision: newer, displace: 'winner', recovery: 'd'.repeat(64) }

  for (const consent of [false, true]) {
    await h.plan(
      list,
      recoverable,
      failure('assignment_changed'),
      fresh,
      ...(consent ? [attached] : []),
    )
    await h.pick(true, consent)
    const calls = await h.calls()
    assert.equal(calls.length, consent ? 5 : 4)
    assert.equal(calls[3]![0], 'whiteboard-inspect')
    assert.ok(h.prompts.at(-1)!.includes('Displace owner winner'))

    if (consent) {
      const args = calls[4]!
      assert.deepEqual(args.slice(5, args.indexOf('--out')), [
        '--revision',
        newer,
        '--leave',
        other,
        '--displace',
        'winner',
        '--interrupt',
        fresh.recovery,
      ])
    } else {
      assert.equal(h.links().length, 0)
    }
  }
})

test('invalid responses cannot authorize attach; retries are bounded', async (t) => {
  const h = await harness(t)

  for (const rows of [
    [list, { ...inspect(), session: other }],
    [list, { ...inspect(), leave: 'default' }],
    [list, { ...inspect(), displace: 'private-marker\nunsafe' }],
    [list, { ...inspect(), revision: 'old' }],
    [list, { ...inspect(), workflow_version: 2 }],
    [list, { ...inspect(), deliveries: [deliveries[0], deliveries[1]] }],
    ...[{ id: 'bad' }, { token: 'private-marker' }].map((change) => [
      list,
      {
        ...recoverable,
        interrupted: [
          { ...recoverable.interrupted[0], ...change },
          ...recoverable.interrupted.slice(1),
        ],
      },
    ]),
    [list, { ...inspect(), deliveries: undefined }],
    [list, { ...inspect(), recovery: undefined }],
    [list, { ...recoverable, recovery: token.toUpperCase() }],
    [list, { ...recoverable, interrupted: undefined }],
    [list, { ...recoverable, interrupted: [] }],
    [
      list,
      { ...recoverable, interrupted: [recoverable.interrupted[0], recoverable.interrupted[0]] },
    ],
    [list, { ...recoverable, deliveries: deliveries.slice().reverse() }],
    [list, { ...recoverable, deliveries: deliveries.slice(0, 1) }],
    ...[-1, 0.5, '2', 2 ** 53].map((queued) => [
      list,
      {
        ...recoverable,
        deliveries: [{ ...deliveries[0], queued }, deliveries[1]],
      },
    ]),
  ]) {
    const before = h.notices.length
    await h.plan(...rows)
    await h.pick()
    assert.equal(h.notices.length, before + 1)
    assert.deepEqual(
      (await h.calls()).map((args) => args[0]),
      ['session-list', 'whiteboard-inspect'],
    )
    assert.match(h.notices.at(-1)!, /Invalid existing whiteboard response/)
  }

  for (const rows of [[...sessions, ...sessions], Array(65).fill(sessions[0])]) {
    h.choices.push('Choose existing')
    await h.plan(success('sessions', { sessions: rows }))
    await h.session.prompt('/start_whiteboard')
    assert.deepEqual(await h.calls(), [['session-list', '--json']])
    assert.match(h.notices.at(-1)!, /Invalid existing whiteboard response/)
  }

  const absent = failure('no_response')
  const again = inspect(newer, null, null)
  await h.plan(list, inspect(), absent, again, absent)
  await h.pick(true, true)
  assert.equal((await h.calls()).length, 5)
  assert.match(h.notices.at(-1)!, /assignment may have changed/)
  assert.equal(h.links().length, 0)
  assert.equal(h.clock.delay, undefined)
  assert.doesNotMatch(JSON.stringify(h.notices), /private-marker/)
})

for (const installed of [false, true]) {
  test(`lost attach receipt uses prepared proof, installed path: ${installed}`, async (t) => {
    const h = await harness(t, installed)
    const prepared = join(h.data, 'bindings', revision + '.json')
    await writeFile(prepared, 'opaque fixture', { mode: 0o600 })
    const refreshed = success('linked', {
      owner: h.owner,
      session: target,
      protocol: 4,
      native: true,
      draw_url: 'http://local/draw',
      stage_url: 'http://local/stage',
    })
    await h.plan(list, inspect(), failure('binding_install_failed'), refreshed)
    await h.pick(true)
    const calls = await h.calls()
    assert.equal(calls.filter((args) => args[0] === 'whiteboard-attach').length, 1)
    const proof = calls.at(-1)!
    const out = proof[proof.indexOf('--out') + 1]!
    assert.deepEqual(proof, [
      'whiteboard-link',
      '--owner',
      h.owner,
      '--binding',
      await realpath(prepared),
      '--out',
      out,
      '--protocol',
      '4',
      '--native',
      '--json',
    ])
    assert.notEqual(out, h.endpoint.binding)
    assert.notEqual(out, prepared)
    assert.equal(h.links().length, 1)
    assert.equal(h.listener()?.binding, h.endpoint.binding)
    assert.equal(await readFile(prepared, 'utf8'), 'opaque fixture')
    assert.ok(!JSON.stringify([h.links(), h.prompts, h.notices, h.model]).includes(prepared))
  })
}

test('a prepared binding for the wrong board is not proof of transfer', async (t) => {
  const h = await harness(t)
  await writeFile(join(h.data, 'bindings', revision + '.json'), 'opaque', { mode: 0o600 })
  const wrong = success('linked', {
    owner: h.owner,
    session: other,
    protocol: 4,
    native: true,
    draw_url: 'http://local/draw',
    stage_url: 'http://local/stage',
  })
  await h.plan(list, inspect(), failure('binding_install_failed'), wrong, inspect(newer))
  await h.pick(true, false)
  assert.deepEqual(
    (await h.calls()).map((args) => args[0]),
    [
      'session-list',
      'whiteboard-inspect',
      'whiteboard-attach',
      'whiteboard-link',
      'whiteboard-inspect',
    ],
  )
  assert.equal(h.links().length, 0)
  assert.equal(h.listener(), undefined)
  await assert.rejects(lstat(h.endpoint.binding), { code: 'ENOENT' })
})

const faults = {
  no_response: { ...attached, dropReply: true },
  'missing-file': { ...attached, missing: true },
  'wrong-target': { ...attached, session: other },
  binding_install_failed: failure('binding_install_failed'),
}

for (const [fault, first] of Object.entries(faults)) {
  test(`picker recovers ${fault} and routes the next Send after reload`, async (t) => {
    const h = await harness(t)
    await h.plan(list, inspect(), first, inspect(newer, null, null), attached)
    await h.pick(true, true)
    const calls = await h.calls()
    const inspectArgs = ['whiteboard-inspect', '--owner', h.owner, '--target', target, '--json']
    assert.deepEqual(calls[0], ['session-list', '--json'])
    assert.deepEqual(calls[1], inspectArgs)
    assert.deepEqual(calls[3], inspectArgs)
    const attachArgs = ['whiteboard-attach', '--owner', h.owner, '--target', target, '--revision']
    const out = (args: string[]) => args[args.indexOf('--out') + 1]!
    const firstOut = out(calls[2]!)
    const secondOut = out(calls[4]!)
    assert.deepEqual(calls[2], [
      ...attachArgs,
      revision,
      '--leave',
      other,
      '--displace',
      'old',
      '--interrupt',
      '~',
      '--out',
      firstOut,
      '--json',
    ])
    assert.deepEqual(calls[4], [
      ...attachArgs,
      newer,
      '--leave',
      '~',
      '--displace',
      '~',
      '--interrupt',
      '~',
      '--out',
      secondOut,
      '--json',
    ])
    assert.notEqual(firstOut, secondOut)
    assert.notEqual(secondOut, h.endpoint.binding)
    assert.equal(dirname(dirname(secondOut)), dirname(h.endpoint.binding))
    await assert.rejects(lstat(dirname(firstOut)), { code: 'ENOENT' })
    assert.equal((await lstat(h.endpoint.binding)).mode & 0o777, 0o600)
    assert.equal(h.prompts[1], `${other}  Notes\n${target}  Notes`)
    assert.equal(h.links().length, 1)
    await h.session.reload()
    const send = {
      id: 'notify',
      kind: 'sketch_notify',
      text: 'Still paired',
      request_id: '00000000-0000-4000-8000-000000000001',
      sketch_hash: 's',
      state: 'queued',
      created_at_ms: 1,
    }
    h.listener()!.send({ ...send, protocol: 4, session: target, owner: h.owner })
    await h.clock.tick()
    await h.session.waitForIdle()
    assert.match(h.model.at(-1)!, /Still paired/)
    assert.equal(h.listener()?.binding, await realpath(h.endpoint.binding))
    assert.doesNotMatch(
      JSON.stringify([h.model, h.notices, h.links(), h.prompts]),
      /private-marker/,
    )
  })
}

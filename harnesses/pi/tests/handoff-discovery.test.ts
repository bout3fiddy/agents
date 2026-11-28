import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { ExtensionToolContext, ExtensionUIContext } from '@earendil-works/pi-coding-agent'
import { HandoffStore } from '../src/handoff-store.ts'
import { registerInspectionMode } from '../src/inspection-mode.ts'
import { registerHandoffs } from '../src/handoff-tools.ts'
import { captureSession } from './session-support.ts'
import { fixture } from './support.ts'
import { gate } from './whiteboard-support.ts'

const noDialogs = { notify: () => {} } as unknown as ExtensionUIContext

async function projectHosts(t: TestContext) {
  const { base, root } = await fixture()
  const agentDir = join(base, 'agent')
  await mkdir(agentDir)
  const hosts: Awaited<ReturnType<typeof captureSession>>[] = []
  t.after(async () => {
    for (const { session, runtime } of hosts) {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
      session.dispose()
      await runtime.settleCredentialWrites()
    }

    await rm(base, { recursive: true, force: true })
  })
  const host = async (...args: Parameters<typeof captureSession>) => {
    const result = await captureSession(...args)
    hosts.push(result)
    return result
  }
  return { base, root, agentDir, host }
}

for (const known of [false, true]) {
  test(`discovery without a source receiver: destination registered = ${known}`, async (t) => {
    const { base, root, agentDir, host } = await projectHosts(t)

    if (known) {
      const destination = join(base, 'catalog')
      await mkdir(destination)
      const mail = HandoffStore.open(agentDir, true)!
      mail.enroll(destination, 'catalog')
      mail.close()
    }

    const { session } = await host(
      root,
      agentDir,
      [(pi) => registerHandoffs(pi, { agentDir })],
      async () => assert.fail('Discovery must not start a model'),
    )
    const list = session.getToolDefinition('project_list')!
    await assert.rejects(
      () => list.execute('probe', {}, undefined, undefined, { cwd: root } as ExtensionToolContext),
      /originating interactive/,
    )
    await session.bindExtensions({ mode: 'tui', uiContext: noDialogs })
    const result = await list.execute('probe', {}, undefined, undefined, {
      cwd: root,
    } as ExtensionToolContext)
    const [part] = result.content
    assert.ok(part?.type === 'text')
    const snapshot = JSON.parse(part.text)
    assert.equal(snapshot.source, null)
    assert.deepEqual(
      snapshot.projects.map((p: { name: string }) => p.name),
      known ? ['catalog'] : [],
    )
    assert.equal(existsSync(join(agentDir, 'handoffs-v1')), known)

    if (known) {
      await chmod(join(agentDir, 'handoffs-v1'), 0o755)
      await assert.rejects(
        () =>
          list.execute('probe', {}, undefined, undefined, {
            cwd: root,
          } as ExtensionToolContext),
        /must be private/,
      )
    }
  })
}

test('a host without the installed launcher reports unavailable rather than empty', async (t) => {
  const { root, agentDir, host } = await projectHosts(t)
  const { session } = await host(root, agentDir, [registerHandoffs], async () =>
    assert.fail('Discovery must not start a model'),
  )
  await assert.rejects(
    () =>
      session
        .getToolDefinition('project_list')!
        .execute('probe', {}, undefined, undefined, { cwd: root } as ExtensionToolContext),
    /outside an installed pih host/,
  )
})

test(
  'the configured harness checkout is known before its receiver opens',
  {
    timeout: 10000,
  },
  async (t) => {
    const { base, root, agentDir, host } = await projectHosts(t)
    const agents = join(base, 'agents')
    await mkdir(join(agents, 'harnesses', 'pi'), { recursive: true })

    for (const checkout of [root, agents]) {
      execFileSync('git', ['init', '-q', '--template=', checkout])
    }

    const sourcePath = join(await realpath(agents), 'harnesses', 'pi') + '/'
    await writeFile(join(agentDir, 'harness-install.json'), JSON.stringify({ source: sourcePath }))
    const settled = gate()
    const source = await host(
      root,
      agentDir,
      [
        (pi) => {
          const tools = ['project_list', 'project_send', 'project_status']
          registerInspectionMode(pi, new Set(tools))
          pi.on('session_start', () => pi.setActiveTools(['codemode', ...tools]))
          registerHandoffs(pi, { agentDir, tickMs: 60000 })
        },
      ],
      async (ctx) => {
        const results = ctx.messages.filter((m) => m.role === 'toolResult')

        if (results.length) {
          return [{ type: 'text', text: 'Sent.' }]
        }

        return [
          {
            type: 'toolCall',
            name: 'codemode',
            id: 'ask',
            arguments: {
              code:
                'text(await tools.project_send({destination:"agents", key:"question", ' +
                'intent:"discuss", brief:"Which harness owns handoffs?"}))',
            },
          },
        ]
      },
    )
    await source.session.bindExtensions({ mode: 'tui', uiContext: noDialogs })
    const list = await source.session
      .getToolDefinition('project_list')!
      .execute('probe', {}, undefined, undefined, { cwd: root } as ExtensionToolContext)
    assert.match(JSON.stringify(list.content), /agents/)
    assert.equal(
      HandoffStore.discover(root, agentDir).projects.find((p) => p.name === 'agents')?.presence,
      'offline',
    )
    const destination = await host(
      agents,
      agentDir,
      [
        (pi) =>
          registerHandoffs(pi, {
            agentDir,
            tickMs: 10,
            handle: async (mail, cwd, r) => {
              assert.equal(cwd, await realpath(agents))
              assert.equal(r.intent, 'discuss')
              assert.equal(r.brief, 'Which harness owns handoffs?')
              mail.finish(r.id, 'done', 'The Pi harness.')
              settled.release()
            },
          }),
      ],
      async () => assert.fail('No foreground destination model'),
    )
    await destination.session.bindExtensions({ mode: 'tui', uiContext: noDialogs })
    await source.session.prompt('Ask agents which harness owns handoffs.')
    const output = JSON.stringify(source.session.messages.filter((m) => m.role === 'toolResult'))
    assert.match(output, /queued/, output)
    await settled.wait
    const id = /[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/.exec(output)?.[0]
    assert.ok(id)
    const mail = HandoffStore.open(agentDir)!

    try {
      assert.equal(mail.observe(root, id).reply, 'The Pi harness.')
      assert.deepEqual(
        mail.list().map((p) => p.presence),
        ['live', 'live'],
      )
    } finally {
      mail.close()
    }

    assert.ok(!existsSync(join(agentDir, 'harness-trust.json')))
  },
)

test('optional manager: explicit confirmation, both endpoints, and untrusted inputs', async (t) => {
  const { base, root, agentDir, host } = await projectHosts(t)
  const target = join(base, 'catalog')
  await mkdir(target)
  const trust = JSON.stringify({
    version: 1,
    projects: {
      [target]: { execution: 'required-isolation', decidedAt: 'test' },
    },
  })
  await writeFile(join(agentDir, 'harness-trust.json'), trust)
  const { session } = await host(
    root,
    agentDir,
    [
      (pi) =>
        registerHandoffs(pi, {
          agentDir,
          tickMs: 60000,
        }),
    ],
    async () => assert.fail('Management is not a model turn'),
  )
  let action = 'Connect this checkout'
  let pathChoice = 'Enter an absolute checkout path'
  let consent = false
  let confirmed = ''
  const notices: string[] = []
  const ui = {
    select: async (_title: string, options: string[]) =>
      options.includes(target) ? pathChoice : action,
    input: async (title: string) =>
      title === 'Enter an absolute checkout path' ? '../catalog' : '',
    confirm: async (_title: string, message: string) => {
      confirmed = message
      return consent
    },
    notify: (message: string) => notices.push(message),
  } as unknown as ExtensionUIContext
  await session.bindExtensions({ mode: 'rpc', uiContext: ui })
  await session.prompt('/projects')
  assert.match(notices.pop()!, /interactive pih/)
  assert.equal(confirmed, '')
  await session.bindExtensions({ mode: 'tui', uiContext: ui })
  assert.equal(HandoffStore.open(agentDir), undefined, 'opening the UI is not consent')
  await session.prompt('/projects')
  assert.ok(confirmed.includes(JSON.stringify(await realpath(root))))
  assert.ok(confirmed.includes('"project"'))
  assert.equal(HandoffStore.open(agentDir), undefined, 'cancel did not create a registry')
  consent = true
  await session.prompt('/projects')
  action = 'Connect another checkout'
  await session.prompt('/projects')
  assert.match(notices.pop()!, /absolute directory path/)
  assert.equal(HandoffStore.discover(root, agentDir).projects.length, 1)
  pathChoice = target
  await session.prompt('/projects')
  assert.ok(confirmed.includes(JSON.stringify(await realpath(target))))
  assert.deepEqual(
    HandoffStore.discover(root, agentDir).projects.map((p) => [p.name, p.presence]),
    [
      ['catalog', 'offline'],
      ['project', 'live'],
    ],
  )
  assert.equal(session.getToolDefinition('projects'), undefined)
  const old = process.env.PI_HARNESS_WORKER

  try {
    process.env.PI_HARNESS_WORKER = '1'
    await session.prompt('/projects')
    assert.match(notices.pop()!, /unavailable/)
    await assert.rejects(
      () =>
        session
          .getToolDefinition('project_list')!
          .execute('worker', {}, undefined, undefined, { cwd: root } as ExtensionToolContext),
      /unavailable/,
    )
  } finally {
    if (old === undefined) {
      delete process.env.PI_HARNESS_WORKER
    } else {
      process.env.PI_HARNESS_WORKER = old
    }
  }

  await rename(target, target + '-old')
  await mkdir(target)
  assert.equal(HandoffStore.discover(root, agentDir).projects[0]?.presence, 'stale')
})

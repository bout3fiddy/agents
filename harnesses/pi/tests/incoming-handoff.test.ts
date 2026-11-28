import assert from 'node:assert/strict'
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createHarness } from '../src/extension.ts'
import { HandoffStore } from '../src/handoff-store.ts'
import { jobStore, startScopedJob } from '../src/job-tools.ts'
import { gate } from './whiteboard-support.ts'
import { captureSession } from './session-support.ts'
import { evidence, fixture } from './support.ts'
import { runJob, type Launcher } from '../src/job-runner.ts'
import { Receiver } from '../src/handoff-receiver.ts'
import { type ExtensionUIContext } from '@earendil-works/pi-coding-agent'
import { SidebarModel } from '../src/sidebar-model.ts'

test('a live destination sees a running job owned by a separate receiver', async (t) => {
  const { root, base } = await fixture()
  const checkout = await realpath(root)
  const agentDir = join(base, 'agent')
  const peer = join(base, 'catalog')
  await mkdir(peer)
  const mail = HandoffStore.open(agentDir, true)!
  t.after(async () => {
    mail.close()
    await rm(base, { recursive: true, force: true })
  })
  mail.enroll(peer, 'catalog')
  mail.enroll(checkout, 'reader')
  assert.ok(mail.heartbeat(checkout, 'separate-receiver', false))
  const unexpected = () => assert.fail('display must not launch or claim work')
  const id = mail.send(peer, 'remote', 'reader', 'isbn', 'build', 'Validate ISBN', unexpected)
  assert.equal(mail.claim('reader', 'separate-receiver')?.id, id)
  const job = await startScopedJob(
    { title: 'Validate ISBN', task: 'Validate ISBN', mode: 'implement', writePaths: ['src'] },
    checkout,
    id,
    'test',
    async (store, jobId) => {
      assert.ok(store.claim(jobId, process.pid))
    },
    (created) => mail.attach(id, created.id),
  )
  const board = new SidebarModel()
  const widgets: string[] = []
  let status = ''
  const { session } = await captureSession(
    checkout,
    agentDir,
    [createHarness({ handoffs: { agentDir, handle: unexpected }, sidebar: board })],
    async (ctx) => {
      const result = ctx.messages.findLast((m) => m.role === 'toolResult')

      if (result) {
        status = JSON.stringify(result.content)
        return [{ type: 'text', text: 'Read the followed job.' }]
      }

      return [
        {
          type: 'toolCall',
          id: 'lookup',
          name: 'codemode',
          arguments: { code: 'text(await tools.project_incoming({}))' },
        },
      ]
    },
  )

  try {
    await session.bindExtensions({
      mode: 'tui',
      uiContext: {
        ...session.extensionRunner.getUIContext(),
        setWidget(key) {
          widgets.push(key)
        },
      },
    })

    // The followed request is a sidebar row in plain words, not a bottom list with an ID prefix.
    const [row] = board.workers().filter((entry) => entry.key === `incoming:${id}`)
    assert.equal(row?.project, 'from catalog')
    assert.equal(row?.title, 'j1 Validate ISBN')
    assert.match(row?.state ?? '', /^(Starting|Working|Checking|Delivering)$/)
    assert.equal(row?.tone, 'working')
    assert.ok(!`${row?.title} ${row?.state}`.includes(id.slice(0, 8)), 'No request ID in the row')
    assert.ok(row?.meta?.some((line) => line.includes('Isolated destination work')))
    assert.ok(!widgets.includes('project-incoming'), 'The bottom incoming rows are gone')
    await session.prompt('How is that incoming job doing?')
    assert.match(status, /Validate ISBN/)
    assert.match(status, /running/)
    assert.equal(jobStore(checkout).list().length, 1)
    assert.equal(jobStore(checkout).get(job.id).session, id)
  } finally {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
    await session.dispose()
  }
})

test('a collected failure can be resumed, then superseded without replay', async (t) => {
  const { base, root } = await fixture()
  const checkout = await realpath(root)
  const agentDir = join(base, 'agent')
  const peer = join(base, 'peer')
  await mkdir(peer)
  const mail = HandoffStore.open(agentDir, true)!
  mail.enroll(peer, 'catalog')
  mail.enroll(checkout, 'reader')
  const noLaunch = () => assert.fail('Unexpected receiver or replacement execution')
  const receiver = new Receiver(mail, checkout, 'reader', 'background', noLaunch)
  assert.ok(receiver.tick(false))
  const request = mail.send(
    peer,
    'source-chat',
    'reader',
    'edition',
    'build',
    'Choose edition',
    noLaunch,
  )
  assert.equal(mail.claim('reader', 'background')?.id, request)
  const store = jobStore(checkout)
  const spec = {
    title: 'Catalog edition',
    task: 'Set edition',
    mode: 'implement' as const,
    isolation: 'required' as const,
    deliver: 'apply' as const,
    writePaths: ['src/**'],
    model: 'test',
  }
  const { job } = store.createOnce(
    { root: checkout, session: request, key: request, spec },
    (created) => mail.attach(request, created.id),
  )
  const adapter = join(root, '.pi/harness.json')
  const { checks } = JSON.parse(await readFile(adapter, 'utf8'))
  await writeFile(adapter, JSON.stringify({ checks: [{ ...checks[0], runner: 'host' }] }))
  const stop = await runJob(store, job.id, async (req) => {
    await writeFile(join(req.workspace, 'src/value.js'), '// kept\n')
    return evidence(req, { verdict: 'blocked', summary: 'Choose the catalog edition.' })
  })
  assert.ok(stop?.wip)
  receiver.tick(false)
  assert.equal(mail.observe(peer, request).state, 'waiting')

  // A receiver from before recovery support already reported the failure to its source.
  mail.finish(request, 'failed', 'Original failure')
  mail.acknowledge('catalog', 'source-chat', request)
  const replacement = store.create({
    root: checkout,
    session: 'independent',
    spec: { ...spec, title: 'Local catalog' },
  })
  let code = ''
  let beforeTool: (() => void) | undefined
  const launches: string[] = []
  const host = await captureSession(
    checkout,
    agentDir,
    [
      createHarness({
        handoffs: { agentDir, handle: noLaunch },
        jobs: {
          launchRoot: checkout,
          launch: async (s, id) => {
            launches.push(id)
            await runJob(s, id, async (req) => {
              assert.equal(await readFile(join(req.workspace, 'src/value.js'), 'utf8'), '// kept\n')
              assert.match(req.task, /Use edition 13/)
              return evidence(req)
            })
          },
        },
      }),
    ],
    async () => {
      const command = code
      code = ''

      if (command) {
        beforeTool?.()
        beforeTool = undefined
      }

      return command
        ? [{ type: 'toolCall', id: 'control', name: 'codemode', arguments: { code: command } }]
        : [{ type: 'text', text: 'Noted.' }]
    },
  )
  t.after(async () => {
    await host.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
    await host.session.waitForIdle()
    host.session.dispose()
    await receiver.close()
    await rm(base, { recursive: true, force: true })
  })
  await host.session.bindExtensions({
    mode: 'tui',
    uiContext: host.session.extensionRunner.getUIContext(),
  })
  await host.session.waitForIdle()
  const retry = 'text(await tools.job_retry({id:"j1",guidance:"Use edition 13"}))'
  const chat = host.session.sessionId
  mail.enter(checkout, 'other-chat', 'other-view', '')
  mail.enter(checkout, chat, 'local-view', '')
  const move = (session: string, viewer: string) => {
    const [row] = mail.inbox(checkout, chat, { id: request }).rows
    mail.moveHere(checkout, session, viewer, request, row!.revision)
  }
  beforeTool = () => move('other-chat', 'other-view')
  code = retry
  await host.session.prompt('Resume Catalog edition: Use edition 13')
  assert.deepEqual(launches, [], 'moving the request invalidates an in-flight confirmation')
  code = retry
  await host.session.prompt('Did j1 continue?')
  assert.deepEqual(launches, [], 'a status question does not authorize the scripted retry')
  const followControl = HandoffStore.prototype.followControl
  const fault = t.mock.method(
    HandoffStore.prototype,
    'followControl',
    function (this: HandoffStore, ...args: Parameters<typeof followControl>) {
      followControl.apply(this, args)
      throw new Error('Lost acknowledgement after mail commit')
    },
    { times: 1 },
  )
  code = retry
  await host.session.prompt('Continue j1: Use edition 13')
  assert.deepEqual(launches, [job.id])
  const [routed] = mail.inbox(checkout, chat, { id: request }).rows
  assert.ok(routed && !routed.here, 'resuming does not move the request')
  assert.equal(store.get(job.id).round, 2)
  assert.equal(store.get(job.id).result.hostActions?.[0]?.capability, 'host-only-check')
  assert.equal(fault.mock.callCount(), 1)
  assert.equal(mail.observations('reader').length, 1)
  receiver.tick(false)
  assert.equal(mail.observe(peer, request).reply, 'Original failure')
  const follow = mail.recent('catalog', 'source-chat')
  assert.equal(follow.length, 1)
  assert.equal(mail.observe(peer, follow[0]!.id).recoveryOf, request)
  assert.equal(mail.observe(peer, follow[0]!.id).state, 'failed')
  mail.acknowledge('catalog', 'source-chat', follow[0]!.id)
  code = retry
  await host.session.prompt('Resume Catalog edition: Use edition 13')
  assert.deepEqual(launches, [job.id], 'unchanged host-only gate stays blocked')
  const other = store.create({
    root: checkout,
    session: 'other-request',
    key: 'other-request',
    spec: { ...spec, title: 'Other peer build' },
  })
  code = `text(await tools.job_close({id:"j1",reason:"Follow it",replacement:"${other.id}"}))`
  await host.session.prompt('Supersede Catalog edition with Other peer build')
  assert.equal(store.get(job.id).status, 'needs_attention', 'cannot export another peer job')
  code =
    'text(await tools.job_close({id:"j1",reason:"Independent implementation",replacement:"j2"}))'
  await host.session.prompt('Supersede Catalog edition with Local catalog')
  assert.equal(store.get(job.id).status, 'closed')
  assert.equal(store.get(job.id).result.replacement, replacement.id)
  receiver.tick(false)
  assert.equal(mail.observations('reader')[0]?.job, replacement.id)
  assert.deepEqual(launches, [job.id])
  store.requestCancel(replacement.id)
  receiver.tick(false)
  receiver.tick(false)
  assert.equal(mail.recent('catalog', 'source-chat').length, 1)
  assert.equal(mail.observe(peer, request).reply, 'Original failure')
})

test('a stale observation cannot settle an in-flight recovery receipt', async (t) => {
  const item = await fixture()
  const root = await realpath(item.root)
  const peer = join(item.base, 'peer')
  await mkdir(peer)
  const mail = HandoffStore.open(join(item.base, 'agent'), true)!
  mail.enroll(peer, 'catalog')
  mail.enroll(root, 'reader')
  const noLaunch = () => assert.fail('An observer cannot launch a job')
  const receiver = new Receiver(mail, root, 'reader', 'owner', noLaunch)
  t.after(async () => {
    await receiver.close()
    await rm(item.base, { recursive: true, force: true })
  })
  assert.ok(receiver.tick(false))
  const id = mail.send(peer, 'source-chat', 'reader', 'edition', 'build', 'Set edition', noLaunch)
  assert.equal(mail.claim('reader', 'owner')?.id, id)
  const store = jobStore(root)
  const job = await startScopedJob(
    {
      title: 'Edition',
      mode: 'implement',
      task: 'Set edition',
      writePaths: ['src'],
      key: id,
      isolation: 'required',
    },
    root,
    id,
    'test',
    async () => {},
    (j) => mail.attach(id, j.id),
  )
  store.finish(job.id, 'needs_attention')
  mail.finish(id, 'failed', 'Original failure')
  mail.followControl('reader', id, job.id, 1)
  const [receipt] = mail.observations('reader')
  const settle = mail.settleObservation.bind(mail)
  t.mock.method(
    mail,
    'settleObservation',
    (...args: Parameters<typeof settle>) => {
      const current = store.get(job.id)
      store.control(job.id, 'destination', store.fence(current), (j) =>
        store.requeue(j.id, 'Use 13'),
      )
      mail.projectControl(root, store, job.id)
      settle(...args)
    },
    { times: 1 },
  )
  receiver.tick(false)
  assert.equal(mail.observe(peer, receipt!.id).state, 'observing')
  store.finish(job.id, 'done', { result: { checks: [{ check: 'contract', status: 'passed' }] } })
  receiver.tick(false)
  assert.equal(mail.observe(peer, receipt!.id).state, 'done')
  assert.equal(mail.observe(peer, id).reply, 'Original failure')
})

test('linked build admission and fenced answer', { timeout: 20000 }, async (t) => {
  const { base, root } = await fixture()
  const checkout = await realpath(root)
  const agentDir = join(base, 'agent')
  const peer = join(base, 'peer')
  await mkdir(peer)
  const mail = HandoffStore.open(agentDir, true)!
  mail.enroll(checkout, 'reader')
  mail.enroll(peer, 'catalog')
  const unexpected = () => assert.fail('No launch or foreground model expected')
  const receiver = new Receiver(mail, checkout, 'reader', 'receiver', unexpected)
  assert.ok(receiver.tick(false))
  assert.ok(mail.heartbeat(peer, 'peer', false))
  const guidance: string[] = []
  const launch: Launcher = async (store, id) => {
    await runJob(store, id, async (req) => {
      guidance.push(req.task)
      return evidence(req, {
        verdict: 'blocked',
        summary: 'Install the chosen catalog.',
        hostActions: [{ capability: 'dependencies', reason: 'Install ISBN-13 catalog.' }],
      })
    })
  }
  const hosts: Awaited<ReturnType<typeof captureSession>>[] = []
  const boards: SidebarModel[] = []
  t.after(async () => {
    for (const { session } of hosts) {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
      await session.waitForIdle()
      await session.dispose()
    }

    await receiver.close()
    await rm(base, { recursive: true, force: true })
  })
  let observed = ''
  const admitted = gate()
  let offered = false
  const open = async (ui: Partial<ExtensionUIContext>) => {
    const board = new SidebarModel()
    boards.push(board)
    const host = await captureSession(
      checkout,
      agentDir,
      [
        createHarness({
          handoffs: {
            agentDir,
            handle: unexpected,
            launch,
            tickMs: 25,
          },
          sidebar: board,
        }),
      ],
      async (ctx) => {
        const result = ctx.messages.at(-1)

        if (!offered && JSON.stringify(ctx.messages).includes('Incoming build request from')) {
          if (result?.role === 'toolResult') {
            offered = true
            admitted.release()
            return [{ type: 'text', text: 'Admitted for separate isolated execution.' }]
          }

          return [
            {
              type: 'toolCall',
              name: 'codemode',
              id: 'admit',
              arguments: {
                code: 'text(await tools.project_dispose({decision:{action:"admit"}}))',
              },
            },
          ]
        }

        if (
          result?.role === 'user' &&
          JSON.stringify(result.content).includes('Before you stop:')
        ) {
          return [{ type: 'text', text: 'The requested lookup is complete.' }]
        }

        if (result?.role === 'toolResult') {
          observed = JSON.stringify(result.content)
          return [{ type: 'text', text: 'Read the current subscription.' }]
        }

        return [
          {
            type: 'toolCall',
            name: 'codemode',
            id: 'check',
            arguments: { code: 'text(await tools.project_incoming({}))' },
          },
        ]
      },
    )
    hosts.push(host)
    await host.session.bindExtensions({
      mode: 'tui',
      uiContext: {
        ...host.session.extensionRunner.getUIContext(),
        ...ui,
      },
    })
    return host.session
  }
  let action = 'Show in sidebar'
  let error = ''
  const a = await open({
    select: async (title, choices) => {
      if (title === 'Project inbox') {
        return choices[0]
      }

      assert.ok(choices.includes(action), `${title}: ${choices}`)
      return action
    },
    notify: (text) => {
      error = text
    },
    input: async () => {

      // B moves the subscription while A has the human answer editor open.
      await b.prompt('/incoming')
      return 'Stale answer from A'
    },
  })
  let bAction = 'Move here'
  let replay = false
  const b = await open({
    select: async (title, choices) => {
      if (title === 'Project inbox') {
        return choices[0]
      }

      assert.ok(choices.includes(bAction), `${title}: ${choices}`)
      return bAction
    },
    input: async () => {
      if (!replay) {
        replay = true
        await b.prompt('/incoming')
        return 'Replayed answer'
      }

      return 'Use ISBN-13'
    },
    notify: (text) => {
      error = text
    },
  })
  const prior = mail.send(
    checkout,
    a.sessionId,
    'catalog',
    'discussion',
    'discuss',
    'ISBN?',
    unexpected,
  )
  const send = () =>
    mail.send(peer, 'remote', 'reader', 'build', 'build', 'Validate ISBN', unexpected, prior)
  const id = send()
  assert.equal(mail.claim('reader', 'receiver'), undefined, 'linked host decides before dispatch')
  await admitted.wait
  await a.waitForIdle()
  assert.equal(mail.observe(peer, id).state, 'admitted')
  assert.equal(mail.claim('reader', 'receiver')?.id, id)
  const question = 'Which ISBN edition should the validator accept?'
  const job = await startScopedJob(
    {
      title: 'ISBN',
      task: 'Validate ISBN',
      writePaths: ['src/**'],
      key: id,
      mode: 'implement',
      isolation: 'required',
    },
    checkout,
    id,
    'test',
    async (store, jobId) => {
      const blocked = await runJob(store, jobId, (req) =>
        evidence(req, { verdict: 'blocked', summary: 'Need edition.', question }),
      )
      assert.equal(blocked?.result.question, question, blocked?.error)
    },
    (created) => mail.attach(id, created.id),
  )
  assert.ok(receiver.tick(false))
  assert.equal(mail.observe(peer, id).state, 'waiting')
  const store = jobStore(checkout)
  const round = store.get(job.id).round
  assert.throws(
    () => store.answerDecision(checkout, 'unrelated', round, 'No', () => job.id),
    /not waiting/,
  )
  assert.throws(() => store.answerDecision(peer, id, round, 'No', () => job.id), /not waiting/)
  assert.deepEqual(store.takeMessages(job.id), [])
  assert.deepEqual(mail.inbox(checkout, b.sessionId, { followed: true }).rows, [])
  await b.prompt('Is my incoming work blocked?')
  assert.doesNotMatch(observed, /Need edition/)
  await a.prompt('Which decision does the incoming build need?')
  assert.ok(observed.includes(question))
  assert.match(observed, /Linked to the originating conversation/)
  await a.prompt('/incoming')
  const followed = boards[0]!.find(`incoming:${id}`)
  const expanded = followed?.detail.join('\n') ?? ''
  assert.match(expanded, /Linked to the originating conversation/)
  assert.ok(followed?.action?.includes(question))
  assert.equal(followed?.tone, 'attention')
  assert.match(followed?.action ?? '', /^Answer with \/incoming: Which ISBN edition/)
  action = 'Answer question'
  await a.prompt('/incoming')
  assert.match(error, /not following/)
  assert.deepEqual(guidance, [])
  bAction = 'Answer question'
  await b.prompt('/incoming')
  assert.equal(guidance.length, 1)
  assert.match(guidance[0]!, /Use ISBN-13/)
  assert.doesNotMatch(guidance[0]!, /Replayed answer|Stale answer/)
  assert.ok(receiver.tick(false))
  assert.match(mail.observe(peer, id).reply!, /Install the chosen catalog/)
  assert.equal(send(), id)
  assert.equal(jobStore(checkout).list().length, 1)
  assert.equal(jobStore(checkout).get(job.id).session, id)
})

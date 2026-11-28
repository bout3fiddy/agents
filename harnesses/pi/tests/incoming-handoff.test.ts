import assert from 'node:assert/strict'
import { mkdir, realpath, rm } from 'node:fs/promises'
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

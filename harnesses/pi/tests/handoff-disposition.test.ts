import assert from 'node:assert/strict'
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createHarness } from '../src/extension.ts'
import { Receiver } from '../src/handoff-receiver.ts'
import { HandoffStore, leaseMs } from '../src/handoff-store.ts'
import { runJob } from '../src/job-runner.ts'
import { jobStore } from '../src/job-tools.ts'
import { captureSession } from './session-support.ts'
import { evidence, fixture } from './support.ts'
import { gate } from './whiteboard-support.ts'

const script = (code: string) => [
  { type: 'toolCall' as const, name: 'codemode', id: 'decision', arguments: { code } },
]
const reply = (text: string) => [{ type: 'text' as const, text }]

for (const outcome of ['success', 'blocker'] as const) {
  test(
    `busy registered orchestrator observes ${outcome} without dispatch`,
    { timeout: 20000 },
    async (t) => {
      const { base, root: path } = await fixture()
      const root = await realpath(path)
      const peer = join(base, 'catalog')
      const agentDir = join(base, 'agent')
      await mkdir(peer)
      const mail = HandoffStore.open(agentDir, true)!
      t.after(async () => {
        mail.close()
        await rm(base, { recursive: true, force: true })
      })
      mail.enroll(root, 'reader')
      mail.enroll(peer, 'catalog')
      let launches = 0
      const unexpected = () => {
        launches++
        throw new Error('Duplicate implementation')
      }
      const receiver = new Receiver(
        HandoffStore.open(agentDir)!,
        root,
        'reader',
        'background',
        unexpected,
      )
      assert.ok(receiver.tick(false))
      const busy = gate()
      const idle = gate()
      const decided = gate()
      let step = 0
      let observed = ''
      const { session } = await captureSession(
        root,
        agentDir,
        [
          createHarness({
            jobs: { launch: unexpected },
            handoffs: { agentDir, tickMs: 10, handle: unexpected },
          }),
        ],
        async (ctx) => {
          const messages = JSON.stringify(ctx.messages)

          if (!messages.includes('Incoming build request')) {
            busy.release()
            await idle.wait
            return reply('Continuing local work.')
          }

          observed = JSON.stringify(ctx.messages.filter((message) => message.role !== 'system'))
          step++

          if (step === 1) {
            return script('text(await tools.job_message({id:"j1",text:"Unauthorized steering"}))')
          }

          if (step === 2) {
            return script(
              'text(await tools.project_dispose({decision:{action:"follow",job:"j1"}}))',
            )
          }

          decided.release()
          return reply('Following the existing implementation.')
        },
      )
      await session.bindExtensions({
        mode: 'tui',
        uiContext: session.extensionRunner.getUIContext(),
      })
      const foreground = session.prompt('PRIVATE_LOCAL_CONTEXT: implementing ISBN validation.')
      await busy.wait
      const store = jobStore(root)
      const job = store.create({
        root,
        session: session.sessionId,
        spec: {
          model: 'test',
          mode: 'implement',
          deliver: 'apply',
          title: 'Validate ISBN',
          task: 'Implement ISBN validation',
          writePaths: ['src/**'],
        },
      })
      const started = gate()
      const complete = gate()
      let workers = 0
      const running = runJob(store, job.id, async (req) => {
        workers++
        started.release()
        await complete.wait

        if (outcome === 'blocker') {
          return evidence(req, {
            verdict: 'blocked',
            summary: 'Need edition',
            question: 'ISBN-10 or ISBN-13?',
          })
        }

        await writeFile(join(req.workspace, 'src/value.js'), 'export const value = 1\n')
        return evidence(req)
      })

      try {
        await started.wait
        const send = () =>
          mail.send(
            peer,
            'source-session',
            'reader',
            'isbn',
            'build',
            'Implement ISBN validation',
            unexpected,
          )
        const id = send()
        assert.ok(receiver.tick(false))
        assert.equal(mail.observe(peer, id).state, 'pending')
        assert.equal(step, 0)
        idle.release()
        await foreground
        await decided.wait
        await session.waitForIdle()
        assert.match(observed, /Peer disposition cannot act/)
        assert.match(observed, /Implement ISBN validation/)
        assert.equal(mail.observe(peer, id).state, 'observing')
        assert.equal(send(), id)
        assert.deepEqual(store.takeMessages(job.id), [])
        assert.ok(receiver.tick(false))
        assert.equal(mail.observe(peer, id).reply, undefined)
        assert.equal(store.get(job.id).session, session.sessionId)
        assert.equal(store.list().length, 1)
        await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
        await receiver.close()
        complete.release()
        const done = await running
        assert.equal(done?.status, outcome === 'success' ? 'done' : 'needs_attention', done?.error)
        const replacement = new Receiver(
          HandoffStore.open(agentDir)!,
          root,
          'reader',
          'next',
          unexpected,
        )

        try {
          assert.ok(replacement.tick(false))
          const result = mail.observe(peer, id)
          assert.equal(result.job, job.id)

          if (outcome === 'success') {
            assert.equal(result.state, 'done')
            assert.ok(done?.head && result.reply?.includes(done.head))
            assert.match(result.reply!, /Observed j1: done.*contract: passed/)
          } else {
            assert.equal(result.state, 'failed')
            assert.equal(result.reply, 'Observed j1: needs_attention.')
          }

          assert.doesNotMatch(result.reply!, /PRIVATE_LOCAL_CONTEXT/)
          assert.deepEqual(
            mail.recent('catalog', 'source-session').map((row) => row.id),
            [id],
          )
          assert.equal(mail.recent('catalog', 'wrong-session').length, 0)
          assert.equal(workers, 1)
          assert.equal(launches, 0)
        } finally {
          await replacement.close()
        }
      } finally {
        complete.release()
        idle.release()
        await running
        await session.dispose()
      }
    },
  )
}

test('receipt projection fences eligibility, missing evidence and failed jobs', async (t) => {
  const { base, root: path } = await fixture()
  const root = await realpath(path)
  const peer = join(base, 'catalog')
  const agentDir = join(base, 'agent')
  await mkdir(peer)
  const mail = HandoffStore.open(agentDir, true)!
  const unexpected = () => assert.fail('Observation must not dispatch')
  const receiver = new Receiver(mail, root, 'reader', 'observer', unexpected)
  t.after(async () => {
    await receiver.close()
    await rm(base, { recursive: true, force: true })
  })
  mail.enroll(root, 'reader')
  mail.enroll(peer, 'catalog')
  mail.enter(root, 'local', 'host', '')
  const send = (key: string) => mail.send(peer, 'source', 'reader', key, 'build', key, unexpected)
  const store = jobStore(root)
  const create = (session: string, checkout = root) =>
    store.create({
      session,
      root: checkout,
      spec: {
        mode: 'implement',
        deliver: 'apply',
        writePaths: ['src'],
        model: 'fixture',
        title: 'ISBN',
        task: 'ISBN validation',
      },
    })
  const local = create('local')
  create('other')
  create('local', peer)
  const id = send('ISBN')
  const decide = (request: string, action: 'already_done' | 'follow', job: string) =>
    mail.disposeBuild(root, 'local', 'host', request, 1, { action, job })

  for (const invalid of ['j2', 'j3']) {
    assert.throws(() => decide(id, 'follow', invalid), /eligible job/)
  }

  assert.throws(() => decide(id, 'already_done', 'j1'), /eligible job/)
  decide(id, 'follow', 'j1')
  store.finish(local.id, 'needs_attention', { result: { question: 'Private local decision?' } })
  assert.ok(receiver.tick(false))
  assert.equal(mail.observe(peer, id).state, 'failed')
  assert.equal(mail.observe(peer, id).reply, 'Observed j1: needs_attention.')
  assert.throws(() => mail.checkAnswer(root, 'local', 'host', id, 1), /not following/)
  assert.equal(store.get(local.id).status, 'needs_attention')

  const completed = create('local')
  const later = send('ISBN-follow-up')
  decide(later, 'follow', 'j4')
  store.finish(completed.id, 'done', {
    head: 'a'.repeat(40),
    summary: 'Private local text',
    result: { checks: [{ check: 'isbn-check', status: 'passed' }] },
  })
  assert.ok(receiver.tick(false))
  const answered = send('already-done')
  decide(answered, 'already_done', 'j4')

  for (const request of [later, answered]) {
    const result = mail.observe(peer, request)
    assert.equal(result.job, completed.id)
    assert.equal(result.state, 'done')
    assert.equal(
      result.reply,
      `Observed j4: done. Local result: ${'a'.repeat(40)}. Recorded checks: isbn-check: passed.`,
    )
  }

  const missing = create('local')
  store.finish(missing.id, 'done')
  const unverified = send('missing-evidence')
  decide(unverified, 'already_done', 'j5')
  assert.equal(mail.observe(peer, unverified).state, 'failed')
  assert.match(mail.observe(peer, unverified).reply!, /No passing check/)
})

test('competing hosts and late return cannot duplicate execution', async (t) => {
  const { base, root } = await fixture()
  const peer = join(base, 'catalog')
  const agentDir = join(base, 'agent')
  await mkdir(peer)
  let now = 1
  const mail = HandoffStore.open(agentDir, true, () => now)!
  const other = HandoffStore.open(agentDir, false, () => now)!
  t.after(async () => {
    mail.close()
    other.close()
    await rm(base, { recursive: true, force: true })
  })
  mail.enroll(root, 'reader')
  mail.enroll(peer, 'catalog')
  let starts = 0
  let token = ''
  const start = (_cwd: string, owner: string) => {
    starts++
    token = owner
    return process.pid
  }
  const send = (key: string) => mail.send(peer, 'origin', 'reader', key, 'build', key, start)
  const seed = Number(process.env.PI_TEST_HANDOFF_SEED ?? 15)
  const order = seed % 2 ? ['b', 'a'] : ['a', 'b']

  for (const host of order) {
    mail.enter(root, 'session', host, '')
  }

  const id = send('ambiguous')
  const decide = (host: string) =>
    other.disposeBuild(root, 'session', host, id, 1, {
      action: 'clarify',
      topic: 'scope',
    })
  assert.throws(() => decide('b'), /no longer pending/)
  assert.throws(
    () =>
      other.disposeBuild(root, 'session', 'a', id, 1, {
        action: 'already_done',
        job: 'j14',
      }),
    /eligible job/,
  )
  decide('a')
  assert.match(mail.observe(peer, id).reply!, /Which destination behavior/)
  assert.equal(mail.observe(peer, id).triage, undefined, 'a clarification is a deliberate reply')
  assert.throws(() => decide('a'), /no longer pending/)
  const lost = send('lost')
  assert.equal(starts, 0, 'no detached receiver raced a live conversation')
  now += leaseMs
  other.recent('catalog', 'origin', start)
  assert.equal(starts, 1, 'source recovered abandoned pending work')
  assert.ok(mail.heartbeat(root, token, true))
  mail.enter(root, 'session', 'a', '')
  assert.throws(
    () => mail.disposeBuild(root, 'session', 'a', lost, 1, { action: 'admit' }),
    /no longer pending/,
  )
  assert.equal(other.claim('reader', token)?.id, lost)
  assert.equal(send('lost'), lost)
  assert.equal(mail.claim('reader', token), undefined)
  mail.enter(root, 'unrelated', 'c', '')
  const unrelated = send('geometry')
  assert.equal(mail.observe(peer, unrelated).state, 'queued')
  assert.equal(mail.claim('reader', token)?.id, unrelated)
  assert.equal(other.claim('reader', token), undefined)
  assert.equal(starts, 1)

  mail.exitViewer('c')
  const closing = send('quit')
  mail.exitViewer('a')
  assert.ok(mail.release('reader', token, false, start))
  assert.equal(starts, 2, 'normal shutdown hands off even with the source gone')
  assert.ok(other.heartbeat(root, token, true))
  assert.equal(other.claim('reader', token)?.id, closing)
  assert.equal(mail.claim('reader', token), undefined)
})

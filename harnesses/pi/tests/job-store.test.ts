import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { jobLimits, JobStore, jobView, schemaVersion, type JobSpec } from '../src/job-store.ts'

async function store(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), 'pi-job-store-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const jobs = new JobStore(base, join(base, 'state'))
  t.after(() => jobs.close())
  return { base, jobs }
}

const spec: JobSpec = {
  title: 'Count',
  task: 'Count the files.',
  mode: 'research',
  deliver: 'none',
  writePaths: [],
  model: 'fixture/model',
}

test('a keyed job is created once per session however often the script runs', async (t) => {
  const { base, jobs } = await store(t)
  const first = jobs.create({ root: base, session: 's1', spec, key: 'count' })
  const again = jobs.create({ root: base, session: 's1', spec, key: 'count' })
  const other = jobs.create({ root: base, session: 's2', spec, key: 'count' })
  assert.equal(again.id, first.id)
  assert.notEqual(other.id, first.id)
  assert.deepEqual(
    jobs.list().map((job) => job.number),
    [2, 1],
  )
})

test('jobs resolve by short label, number or UUID prefix', async (t) => {
  const { base, jobs } = await store(t)
  const job = jobs.create({ root: base, session: 's1', spec })
  assert.equal(jobs.get('j1').id, job.id)
  assert.equal(jobs.get('1').id, job.id)
  assert.equal(jobs.get(job.id.slice(0, 8)).id, job.id)
  assert.throws(() => jobs.get('j9'), /No job j9/)
  assert.equal(jobs.find('../etc'), undefined)
  assert.equal(jobView(job).id, 'j1')
})

test('numeric UUID prefixes resolve only when unique and not a job number', async (t) => {
  const { base, jobs } = await store(t)
  const first = jobs.create({ root: base, session: 's1', spec })
  const second = jobs.create({ root: base, session: 's1', spec })
  const id = '68865097-aaaa-4000-8000-000000000001'
  const sibling = '68865098-bbbb-4000-8000-000000000002'
  const db = new DatabaseSync(join(jobs.directory, 'jobs.db'))

  try {
    const replace = db.prepare('UPDATE jobs SET id = ? WHERE id = ?')
    replace.run(id, first.id)
    replace.run(sibling, second.id)
    assert.equal(jobs.get('68865097').id, id)
    assert.equal(jobs.find('688650'), undefined)
    assert.equal(jobs.find('j68865097'), undefined)
    db.prepare('UPDATE jobs SET number = ? WHERE id = ?').run(68865097, sibling)
    assert.equal(jobs.get('68865097').id, sibling)
    assert.equal(jobs.get('j68865097').id, sibling)
    assert.equal(jobs.get(id).id, id)
  } finally {
    db.close()
  }
})

test('only one runner claims a job, and a finished job always has an event', async (t) => {
  const { base, jobs } = await store(t)
  const job = jobs.create({ root: base, session: 's1', spec })
  assert.equal(jobs.claim(job.id, process.pid), true)
  assert.equal(jobs.claim(job.id, process.pid), false)
  assert.deepEqual(jobs.pendingEvents('s1'), [])
  jobs.finish(job.id, 'done', { summary: 'Three files.' })
  const [event] = jobs.pendingEvents('s1')
  assert.equal(event?.job, job.id)
  jobs.acknowledge([event!.id])
  assert.deepEqual(jobs.pendingEvents('s1'), [])
  assert.equal(jobs.get(job.id).summary, 'Three files.')
})

test('a runner that died leaves its job for the host with an event', async (t) => {
  const { base, jobs } = await store(t)
  const job = jobs.create({ root: base, session: 's1', spec })
  jobs.claim(job.id, 2 ** 22 + 12345)
  assert.deepEqual(jobs.reconcile(), [], 'a fresh heartbeat is not yet silence')
  const [lost] = jobs.reconcile(Date.now() + jobLimits.staleMs + 1000)
  assert.equal(lost?.status, 'needs_attention')
  assert.match(lost!.error!, /runner stopped before finishing/)
  assert.equal(jobs.pendingEvents('s1').length, 1)
})

test('an interrupted launch is fenced unless a runner has already claimed it', async (t) => {
  const { base, jobs } = await store(t)
  assert.throws(
    () =>
      jobs.createOnce({ root: base, session: 's1', spec }, () => {
        throw new Error('receiver was replaced')
      }),
    /receiver was replaced/,
  )
  assert.deepEqual(jobs.list(), [], 'an interrupted link cannot leave an orphan job')
  const first = jobs.create({ root: base, session: 's1', spec })
  assert.equal(jobs.failUnclaimed(first.id).status, 'needs_attention')
  assert.equal(jobs.claim(first.id, process.pid), false)
  const second = jobs.create({ root: base, session: 's1', spec })
  assert.ok(jobs.claim(second.id, process.pid))
  assert.equal(jobs.failUnclaimed(second.id).status, 'running')
  assert.deepEqual(
    jobs.pendingEvents('s1').map((e) => e.job),
    [first.id],
  )
})

test('the user cancels; a queued job ends at once and a running one is signalled', async (t) => {
  const { base, jobs } = await store(t)
  const queued = jobs.create({ root: base, session: 's1', spec })
  assert.equal(jobs.requestCancel(queued.id).status, 'cancelled')
  const running = jobs.create({ root: base, session: 's1', spec })
  jobs.claim(running.id, process.pid)
  assert.equal(jobs.heartbeat(running.id), false)
  assert.equal(jobs.requestCancel(running.id).status, 'running')
  assert.equal(jobs.heartbeat(running.id), true)
  assert.throws(() => jobs.requeue(running.id), /only a stopped job can be retried/)
})

test('manual stop wins a pending model stop, including after a lost runner', async (t) => {
  const { base, jobs } = await store(t)
  const { id } = jobs.create({ root: base, session: 's1', spec })
  jobs.claim(id, 2 ** 22 + 12345)
  const first = jobs.requestCancel(id, 'Restart with corrected guidance.')
  assert.deepEqual(jobs.requestCancel(id, 'Repeated stop.'), first)
  const manual = jobs.requestCancel(id)
  assert.deepEqual(jobs.requestCancel(id, 'Override the stop.'), manual)
  const [lost] = jobs.reconcile(Date.now() + jobLimits.staleMs + 1)
  assert.equal(lost?.status, 'cancelled')
  assert.equal(lost.cancellation?.by, 'user')
  assert.throws(() => jobs.requeue(id, 'Ignore the user.'), /user stopped this job/)
  assert.deepEqual(jobs.takeMessages(id), [])
  assert.equal(jobs.pendingEvents('s1').length, 1)
})

test('a retry before feed delivery supersedes only the retried outcome', async (t) => {
  const { base, jobs } = await store(t)
  const { id } = jobs.create({ root: base, session: 's1', spec })
  const sibling = jobs.create({ root: base, session: 's1', spec })
  jobs.finish(sibling.id, 'done')
  assert.throws(() => jobs.requestCancel(id, '  '), /cancellation reason/)
  jobs.requestCancel(id, 'Correct the input.')
  assert.equal(jobs.claim(id, process.pid), false)
  jobs.requeue(id, 'New input.')
  assert.equal(jobs.claim(id, process.pid), true)
  assert.equal(jobs.claim(id, process.pid), false)
  assert.deepEqual(
    jobs.pendingEvents('s1').map((event) => event.job),
    [sibling.id],
  )
  assert.deepEqual(jobs.takeMessages(id), ['New input.'])
  jobs.requestCancel(id, 'Late stop during delivery.')
  const done = jobs.finish(id, 'done', { summary: 'Already delivered.' })
  assert.equal(done.status, 'done')
  assert.deepEqual(jobs.requestCancel(id, 'Too late.'), done)
  assert.throws(() => jobs.requeue(id), /is done/)
})

test('retry without replacement guidance keeps the queued decision exactly once', async (t) => {
  const { base, jobs } = await store(t)
  const { id } = jobs.create({ root: base, session: 'origin', spec })
  jobs.finish(id, 'needs_attention')
  jobs.addMessage(id, 'Use the local decision.')
  jobs.requeue(id)
  assert.deepEqual(jobs.takeMessages(id), ['Use the local decision.'])
  assert.deepEqual(jobs.takeMessages(id), [])
})

test('two controllers cannot resume and supersede the same checkpoint', async (t) => {
  const { base, jobs } = await store(t)
  const peer = new JobStore(base, jobs.directory)
  t.after(() => peer.close())
  const replacement = jobs.create({ root: base, session: 'local', spec })

  const seed = Number(process.env.PI_TEST_RECOVERY_SEED ?? 31)
  let state = seed >>> 0

  for (let schedule = 0; schedule < 12; schedule++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    const winner = ['resume', 'supersede', 'cancel'][(schedule + seed) % 3]
    const job = jobs.finish(
      jobs.create({ root: base, session: 'background', spec }).id,
      'needs_attention',
    )
    const seen = jobs.fence(job)
    const resume = () => jobs.control(job.id, 'a', seen, (j) => jobs.requeue(j.id, 'New decision'))
    const supersede = () =>
      peer.control(job.id, 'b', seen, (j) =>
        peer.closeStopped(j.id, 'Use the selected replacement', replacement),
      )

    const cancel = () => peer.control(job.id, 'c', seen, (j) => peer.requestCancel(j.id))
    jobs.addMessage(job.id, 'Undelivered old guidance')

    if (state & 2) {
      jobs.acknowledge(jobs.pendingEvents(job.session).map((event) => event.id))
    }

    if (winner === 'resume') {
      const queued = resume()
      assert.throws(supersede, /changed/)
      assert.equal(
        peer.claim(job.id, process.pid, ''),
        false,
        'stale runner cannot claim new attempt',
      )
      assert.equal(peer.failUnclaimed(job.id, '').status, 'queued')
      assert.equal(peer.claim(job.id, process.pid, queued.result.attempt), true)
      assert.deepEqual(peer.takeMessages(job.id), ['New decision'])
      peer.requestCancel(job.id)
      assert.equal(jobs.finish(job.id, 'needs_attention').status, 'cancelled')
      assert.throws(resume, /changed/)
      assert.equal(peer.pendingEvents('a').filter((event) => event.job === job.id).length, 1)
    } else if (winner === 'supersede') {
      const closed = supersede()
      assert.equal(closed.result.replacement, replacement.id)
      assert.throws(resume, /changed/)
      assert.throws(supersede, /changed/)
      assert.deepEqual(jobs.takeMessages(job.id), ['Undelivered old guidance'])
      assert.equal(peer.pendingEvents('b').filter((event) => event.job === job.id).length, 1)
    } else {
      assert.equal(cancel().cancellation?.by, 'user')
      assert.throws(() => jobs.requeue(job.id), /user stopped/)
    }

    for (const stale of state & 1 ? [cancel, resume, supersede] : [supersede, resume, cancel]) {
      assert.throws(stale, /changed/, `seed ${seed}, schedule ${schedule}`)
    }

    assert.deepEqual(jobs.get(replacement.id), replacement)
  }
})

test('guidance is handed to a round exactly once', async (t) => {
  const { base, jobs } = await store(t)
  const job = jobs.create({ root: base, session: 's1', spec })
  jobs.addMessage(job.id, 'Count hidden files too.')
  assert.deepEqual(jobs.takeMessages(job.id), ['Count hidden files too.'])
  assert.deepEqual(jobs.takeMessages(job.id), [])
})

test('state written by another schema version is set aside, never migrated', async (t) => {
  const { base, jobs } = await store(t)
  jobs.create({ root: base, session: 's1', spec })
  jobs.close()
  const path = join(base, 'state', 'jobs.db')
  const old = new DatabaseSync(path)
  old.exec(`PRAGMA user_version = ${schemaVersion + 1}`)
  old.close()
  const fresh = new JobStore(base, join(base, 'state'))
  t.after(() => fresh.close())
  assert.deepEqual(fresh.list(), [])
  assert.ok((await readdir(join(base, 'state'))).includes(`jobs.db.v${schemaVersion + 1}`))
})

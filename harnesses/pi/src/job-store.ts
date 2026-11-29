import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { invariant } from './invariant.ts'
import { StateStore } from './state.ts'
import type { Design, ImplementerModel, TaskIsolation, WorkerThinking } from './contracts.ts'

/** Raised when the schema changes shape. State written by another version is set aside. */
export const schemaVersion = 2

export const jobLimits = {

  /** Runner heartbeat period, and the silence after which a runner is taken for dead. */
  heartbeatMs: 2000,
  staleMs: 20000,
  summary: 4000,
  message: 8000,
}

export type JobMode = 'implement' | 'documents' | 'research'
export type JobDelivery = 'apply' | 'branch' | 'none'

/** What the host asked for. Fixed when the job is created; a retry reuses it unchanged. */
export type JobSpec = {
  title: string
  task: string
  mode: JobMode
  deliver: JobDelivery
  writePaths: string[]
  design?: Design

  /** Commit-ish the work starts from. Absent: the checkout's working tree as it stands. */
  base?: string

  /** Branch that receives the result when deliver is branch. */
  branch?: string
  thinking?: WorkerThinking
  implementerModel?: ImplementerModel
  isolation?: TaskIsolation

  /** Host model in provider/model form, inherited by roles that do not name their own. */
  model: string
  checkoutIdentity?: string
}

export const activeStatuses = ['queued', 'running'] as const
export type JobStatus =
  (typeof activeStatuses)[number] | 'done' | 'needs_attention' | 'cancelled' | 'closed'

export type JobResult = {
  question?: string
  replacement?: string
  attempt?: string
  databaseRequired?: boolean
  changed?: string[]
  checks?: { check: string; status: string }[]
  hostActions?: { capability: string; reason: string }[]
  findings?: string[]
  conflicts?: string[]
  model?: string
}

export type Job = {
  id: string
  number: number
  root: string
  session: string
  spec: JobSpec
  status: JobStatus
  phase: string
  round: number

  /** Commits in the repository's object store: where work started, its latest state, its result. */
  base?: string
  wip?: string
  head?: string
  pid?: number
  heartbeat?: number
  cancellation?: { by: 'user' | 'orchestrator'; reason: string; at: number }
  summary?: string
  error?: string
  result: JobResult
  createdAt: string
  updatedAt: string
}

export type JobEvent = {
  id: number
  job: string
  session: string
  type: 'outcome'
  at: string
}

type Row = Record<string, string | number | null>

/** The checkout that owns the repository's shared state: the primary one, or cwd without Git. */
export function primaryRoot(cwd: string): string {
  const root = realpathSync(cwd)

  try {
    const common = execFileSync(
      'git',
      ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim()
    return common.endsWith('/.git') ? realpathSync(dirname(common)) : root
  } catch {
    return root
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function toJob(row: Row): Job {
  const text = (name: string) => (row[name] === null ? undefined : String(row[name]))
  const number = (name: string) => (row[name] === null ? undefined : Number(row[name]))
  return {
    id: String(row.id),
    number: Number(row.number),
    root: String(row.root),
    session: String(row.session),
    spec: JSON.parse(String(row.spec)) as JobSpec,
    status: String(row.status) as JobStatus,
    phase: String(row.phase),
    round: Number(row.round),
    base: text('base'),
    wip: text('wip'),
    head: text('head'),
    pid: number('pid'),
    heartbeat: number('heartbeat'),
    cancellation: row.cancel === null ? undefined : JSON.parse(String(row.cancel)),
    summary: text('summary'),
    error: text('error'),
    result: JSON.parse(String(row.result)) as JobResult,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

const columns: Record<string, string> = {
  status: 'status',
  phase: 'phase',
  round: 'round',
  base: 'base',
  wip: 'wip',
  head: 'head',
  pid: 'pid',
  summary: 'summary',
  error: 'error',
}

export type JobPatch = Partial<
  Pick<Job, 'status' | 'phase' | 'round' | 'base' | 'wip' | 'head' | 'pid' | 'summary' | 'error'>
> & { result?: JobResult }

/**
 * Every job of one repository, in one SQLite file shared by all of its checkouts. Host sessions
 * and detached runners open it concurrently; each change is one transaction, so there is no
 * separate lock, journal or delivery receipt to reconcile.
 */
export class JobStore {
  readonly directory: string
  private readonly db: DatabaseSync

  constructor(
    readonly root: string,
    directory?: string,
  ) {
    this.directory = directory ?? new StateStore(root).directory
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    this.db = this.connect(join(this.directory, 'jobs.db'))
  }

  /** The store of the repository that cwd belongs to. */
  static open(cwd: string): JobStore {
    return new JobStore(primaryRoot(cwd))
  }

  private connect(path: string): DatabaseSync {
    const options = { timeout: 5000 }
    let db = new DatabaseSync(path, options)
    const metadata = db
      .prepare(
        `SELECT user_version AS version FROM pragma_user_version
         WHERE EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'jobs')`,
      )
      .get()

    if (metadata && metadata.version !== schemaVersion) {
      const version = Number(metadata.version)

      // Another version wrote this file. Nothing is migrated: it is kept beside a fresh store.
      db.close()
      renameSync(path, `${path}.v${version}`)

      for (const suffix of ['-wal', '-shm']) {
        if (existsSync(path + suffix)) {
          renameSync(path + suffix, `${path}.v${version}${suffix}`)
        }
      }

      db = new DatabaseSync(path, options)
    }

    db.exec('PRAGMA journal_mode = WAL')
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS jobs(
        id TEXT PRIMARY KEY, number INTEGER NOT NULL UNIQUE, root TEXT NOT NULL,
        session TEXT NOT NULL, key TEXT, spec TEXT NOT NULL, status TEXT NOT NULL,
        phase TEXT NOT NULL, round INTEGER NOT NULL DEFAULT 0, base TEXT, wip TEXT, head TEXT,
        pid INTEGER, heartbeat INTEGER, cancel TEXT, summary TEXT,
        error TEXT, result TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL, UNIQUE(session, key));
      CREATE TABLE IF NOT EXISTS events(
        id INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT NOT NULL, session TEXT NOT NULL,
        type TEXT NOT NULL, at TEXT NOT NULL, acked_at TEXT);
      CREATE TABLE IF NOT EXISTS messages(
        id INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT NOT NULL, text TEXT NOT NULL,
        at TEXT NOT NULL, taken_at TEXT);
      CREATE INDEX IF NOT EXISTS event_revision ON events(job,type,id);
      CREATE INDEX IF NOT EXISTS control_mail ON events(job)
        WHERE type='control' AND acked_at='pending';
      PRAGMA user_version = ${schemaVersion};
      COMMIT;`)
    return db
  }

  close() {
    if (this.db.isOpen) {
      this.db.close()
    }
  }

  /** One atomic change. A change made inside another joins the outer one. */
  private transaction<T>(
    action: () => T,
    begin: 'BEGIN IMMEDIATE' | 'BEGIN' = 'BEGIN IMMEDIATE',
  ): T {
    if (this.db.isTransaction) {
      return action()
    }

    this.db.exec(begin)

    try {
      const value = action()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * Record a job. A key makes creation idempotent within its session: a script that runs twice,
   * or loops, gets the job it already started instead of a second one.
   */
  createOnce(
    input: { root: string; session: string; spec: JobSpec; key?: string },
    link?: (job: Job) => void,
  ): {
    job: Job
    created: boolean
  } {
    return this.transaction(() => {
      if (input.key) {
        const existing = this.db
          .prepare('SELECT * FROM jobs WHERE session = ? AND key = ?')
          .get(input.session, input.key) as Row | undefined

        if (existing) {
          return { job: toJob(existing), created: false }
        }
      }

      const next = this.db.prepare('SELECT COALESCE(MAX(number), 0) + 1 AS n FROM jobs').get() as {
        n: number
      }
      const id = randomUUID()
      const now = new Date().toISOString()
      this.db
        .prepare(
          `INSERT INTO jobs(id, number, root, session, key, spec, status, phase, created_at,
             updated_at) VALUES (?, ?, ?, ?, ?, ?, 'queued', 'queued', ?, ?)`,
        )
        .run(
          id,
          next.n,
          input.root,
          input.session,
          input.key ?? null,
          JSON.stringify(input.spec),
          now,
          now,
        )
      const job = this.get(id)

      // Link a handoff before commit. A rejected link rolls back; a crash can leave an
      // undelivered link, never a launched job whose source cannot identify it.
      link?.(job)
      return { job, created: true }
    })
  }

  create(input: { root: string; session: string; spec: JobSpec; key?: string }): Job {
    return this.createOnce(input).job
  }

  /** Resolve a job by its UUID, a unique prefix of it, or its short form such as j12. */
  find(reference: string): Job | undefined {
    const key = reference.trim()
    const short = /^j?(\d{1,9})$/i.exec(key)

    if (short) {
      const row = this.db.prepare('SELECT * FROM jobs WHERE number = ?').get(Number(short[1]))

      if (row) {
        return toJob(row as Row)
      }
    }

    if (!/^[a-f0-9-]{6,36}$/.test(key)) {
      return undefined
    }

    const rows = this.db.prepare('SELECT * FROM jobs WHERE id GLOB ? LIMIT 2').all(key + '*')
    return rows.length === 1 ? toJob(rows[0] as Row) : undefined
  }

  requestOrigin(job: Job) {
    return Boolean(this.db.prepare('SELECT 1 FROM jobs WHERE id=? AND key=session').get(job.id))
  }

  target(root: string, name: string) {
    if (/^j\d+$/i.test(name)) {
      const job = this.find(name)
      return job?.root === root ? job : undefined
    }

    const rows = this.db
      .prepare(
        "SELECT * FROM jobs WHERE root=? AND json_extract(spec,'$.title')=? COLLATE NOCASE LIMIT 2",
      )
      .all(root, name)
    return rows.length === 1 ? toJob(rows[0] as Row) : undefined
  }

  get(reference: string): Job {
    const job = this.find(reference)

    if (!job) {
      throw new Error(`No job ${reference}. job_status lists the jobs of this repository.`)
    }

    return job
  }

  list(
    filter: {
      root?: string
      session?: string
      open?: boolean
      stopped?: boolean
      limit?: number
    } = {},
  ): Job[] {
    const where: string[] = []
    const values: (string | number)[] = []

    if (filter.root) {
      where.push('root = ?')
      values.push(filter.root)
    }

    if (filter.session) {
      where.push('session = ?')
      values.push(filter.session)
    }

    if (filter.stopped) {
      where.push("status IN ('needs_attention', 'cancelled')")
    }

    if (filter.open) {
      where.push("status IN ('queued', 'running', 'needs_attention')")
    }

    const rows = this.db
      .prepare(
        `SELECT * FROM jobs ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
           ORDER BY number DESC LIMIT ?`,
      )
      .all(...values, filter.limit ?? 200)
    return (rows as Row[]).map(toJob)
  }

  update(id: string, patch: JobPatch): Job {
    const sets = ['updated_at = ?']
    const values: (string | number | null)[] = [new Date().toISOString()]

    for (const [name, value] of Object.entries(patch)) {
      if (name === 'result') {
        sets.push(`result = json_patch(?, CASE WHEN json_extract(result,'$.databaseRequired')
          THEN '{"databaseRequired":true}' ELSE '{}' END)`)
        values.push(JSON.stringify(value))
      } else {
        invariant(columns[name], `unknown job column ${name}`)
        sets.push(`${columns[name]} = ?`)
        values.push(
          typeof value === 'string' ? value.slice(0, 16000) : ((value as number | null) ?? null),
        )
      }
    }

    this.db.prepare(`UPDATE jobs SET ${sets.join(', ')} WHERE id = ?`).run(...values, id)
    return this.get(id)
  }

  /** Fence a lost launch: a late runner can no longer claim it. A running job is untouched. */
  failUnclaimed(id: string, attempt = '') {
    return this.transaction(() => {
      const job = this.get(id)
      return job.status === 'queued' && (job.result.attempt ?? '') === attempt
        ? this.finish(id, 'needs_attention', { error: 'Job launch did not complete.' })
        : job
    })
  }

  /** A runner takes a queued job. False when another runner, or a cancellation, got there first. */
  claim(id: string, pid: number, attempt = this.get(id).result.attempt ?? ''): boolean {
    const outcome = this.db
      .prepare(
        `UPDATE jobs SET status = 'running', phase = 'starting', pid = ?, heartbeat = ?,
           error = NULL, updated_at = ? WHERE id = ? AND status = 'queued' AND cancel IS NULL
           AND coalesce(json_extract(result,'$.attempt'),'')=?`,
      )
      .run(pid, Date.now(), new Date().toISOString(), id, attempt)
    return Number(outcome.changes) === 1
  }

  /** Beat, and report whether this attempt has a stop request. */
  heartbeat(id: string): boolean {
    const row = this.db
      .prepare('UPDATE jobs SET heartbeat = ? WHERE id = ? RETURNING cancel')
      .get(Date.now(), id)
    return row?.cancel != null
  }

  /**
   * End a run. The outcome event is written with the status in one transaction, so a job can
   * never be finished without its session having something to be told.
   */
  finish(id: string, status: Exclude<JobStatus, 'queued' | 'running'>, patch: JobPatch = {}): Job {
    return this.transaction(() => {
      const current = this.get(id)

      // Two observers can find the same dead runner. The first to finish it wins.
      if (current.status !== 'queued' && current.status !== 'running') {
        return current
      }

      // A committed delivery wins a late stop. Otherwise honour the stop even if the worker
      // returned or failed before its next heartbeat observed the request.
      if (current.cancellation && status !== 'done') {
        status = 'cancelled'
        patch = { ...patch, summary: current.cancellation.reason }
      }

      const job = this.update(id, { ...patch, status, phase: status })
      this.db.prepare('UPDATE jobs SET pid = NULL WHERE id = ?').run(id)
      this.publish(job)
      return this.get(id)
    })
  }

  private publish(job: Job) {
    const controller = this.db
      .prepare("SELECT session FROM events WHERE job=? AND type='control' ORDER BY id DESC LIMIT 1")
      .get(job.id)?.session
    const insert = this.db.prepare(
      "INSERT INTO events(job, session, type, at) VALUES (?, ?, 'outcome', ?)",
    )
    const at = new Date().toISOString()
    const recipients = new Set([job.session])

    if (typeof controller === 'string') {
      recipients.add(controller)
    }

    const follows = this.db
      .prepare("SELECT DISTINCT session FROM events WHERE job=? AND type='follow'")
      .all(job.id)

    for (const follow of follows) {
      recipients.add(String(follow.session))
    }

    for (const session of recipients) {
      insert.run(job.id, session, at)
    }
  }

  /** A replacement subscription is notification only, never a controller grant. */
  private followReplacement(target: Job, session: string) {
    if (session === target.session) {
      return
    }

    const rows = this.db
      .prepare("SELECT session FROM events WHERE job=? AND type='follow'")
      .all(target.id)

    if (rows.some((row) => row.session === session)) {
      return
    }

    if (rows.length >= 128) {
      throw new Error('Replacement notification limit reached.')
    }

    const at = new Date().toISOString()
    this.db
      .prepare("INSERT INTO events(job,session,type,at,acked_at) VALUES(?,?,'follow',?,?)")
      .run(target.id, session, at, at)

    if (target.status === 'done') {
      this.db
        .prepare("INSERT INTO events(job,session,type,at) VALUES(?,?,'outcome',?)")
        .run(target.id, session, at)
    }
  }

  /** Copy a retained stop to its selected chat once, including after a receiver restart. */
  offerStop(root: string, request: string, id: string, session: string) {
    this.db
      .prepare(
        `INSERT INTO events(job, session, type, at)
      SELECT j.id, ?, 'outcome', e.at FROM jobs j JOIN events e ON e.id=(
        SELECT MAX(id) FROM events WHERE job=j.id AND session=j.session AND type='outcome')
      WHERE j.root=? AND j.id=? AND j.session=? AND j.status='needs_attention'
        AND NOT EXISTS(SELECT 1 FROM events WHERE job=j.id AND session=?
          AND type='outcome' AND id>=e.id)`,
      )
      .run(session, root, id, request, session)
  }

  fence(job: Job) {
    const revision = this.db
      .prepare("SELECT MAX(id) AS n FROM events WHERE job=? AND (session=? OR type='control')")
      .get(job.id, job.session)?.n
    return JSON.stringify([
      job.id,
      job.round,
      job.status,
      job.result.attempt,
      job.cancellation,
      revision ?? 0,
    ])
  }

  /** Commit the exact selection and its notification address together. Never change origin. */
  control(id: string, session: string, fence: string, change: (job: Job) => Job) {
    return this.transaction(() => {
      const job = this.get(id)

      if (this.fence(job) !== fence) {
        throw new Error('The selected job changed. Inspect its current state before acting.')
      }

      const at = new Date().toISOString()
      this.db
        .prepare("INSERT INTO events(job,session,type,at,acked_at) VALUES(?,?,'control',?,?)")
        .run(job.id, session, at, job.spec.isolation === 'required' ? 'pending' : at)
      return change(job)
    })
  }

  /** Serialize a stopped-job observation with changes made by other host processes. */
  observeStopped(id: string, action: (job: Job) => void) {
    this.transaction(() => {
      const current = this.get(id)

      if (current.status !== 'queued' && current.status !== 'running') {
        action(current)
      }
    })
  }

  pendingControls(root: string, linked: string[]) {
    invariant(linked.length <= 1024, 'Controls are bounded by retained mail')
    return this.db
      .prepare(
        `SELECT DISTINCT j.id,j.session FROM events e JOIN jobs j ON e.job=j.id
      WHERE e.type='control' AND e.acked_at='pending' AND j.root=?
        AND j.id IN (SELECT value FROM json_each(?)) AND json_extract(spec,'$.isolation')='required'
      LIMIT 1024`,
      )
      .all(root, JSON.stringify(linked)) as Pick<Job, 'id' | 'session'>[]
  }

  /** Lock order: job state, then mailbox. Replaying the mail insert uses the same event key. */
  projectControl(id: string, publish: (job: Job, revision: number) => boolean | void) {
    const pending = this.db.prepare(
      "SELECT MAX(id) AS n FROM events WHERE job=? AND type='control' AND acked_at='pending'",
    )

    if (!pending.get(id)?.n) {
      return
    }

    this.transaction(() => {
      const revision = Number(pending.get(id)?.n)

      if (!revision) {
        return
      }

      if (publish(this.get(id), revision) === false) {
        return
      }

      this.db
        .prepare("UPDATE events SET acked_at=? WHERE job=? AND type='control' AND id<=?")
        .run(new Date().toISOString(), id, revision)
    })
  }

  closeStopped(id: string, reason: string, replacement?: Job) {
    return this.transaction(() => {
      const job = this.get(id)

      if (job.status !== 'needs_attention') {
        throw new Error(
          `Job ${jobLabel(job)} is ${job.status}. Only a needs_attention job can be closed.`,
        )
      }

      if (replacement) {
        const target = this.get(replacement.id)

        if (
          job.root !== target.root ||
          target.spec.mode !== job.spec.mode ||
          this.requestOrigin(target) ||
          !['queued', 'running', 'done'].includes(target.status) ||
          target.cancellation
        ) {
          throw new Error('Replacement must be active or completed local work in this checkout.')
        }

        const controller = this.db
          .prepare(
            "SELECT session FROM events WHERE job=? AND type='control' ORDER BY id DESC LIMIT 1",
          )
          .get(id)?.session
        invariant(typeof controller === 'string', 'Supersession requires a local selection')
        this.followReplacement(target, controller)
        this.followReplacement(target, job.session)
      }

      const closed = this.update(id, {
        status: 'closed',
        phase: 'closed',
        summary: reason,
        result: { ...job.result, ...(replacement && { replacement: replacement.id }) },
      })
      this.publish(closed)
      return closed
    })
  }

  /** A destination human may answer only the decision they saw, never retry an arbitrary job.
   * Lock the job store before reading the mail link (same lock order as createOnce). */
  answerDecision(
    root: string,
    request: string,
    round: number,
    answer: string,
    link: () => string,
    viewer?: { session: string; fence: string },
  ) {
    const text = answer.trim()

    if (!text || text.length > jobLimits.message) {
      throw new Error(`Answer must be 1–${jobLimits.message} characters`)
    }

    return this.transaction(() => {
      const id = link()
      const job = this.get(id)

      if (
        job.id !== id ||
        job.root !== root ||
        job.session !== request ||
        job.spec.isolation !== 'required' ||
        !job.spec.writePaths.length ||
        job.spec.writePaths.includes('**') ||
        job.round !== round ||
        job.status !== 'needs_attention' ||
        job.cancellation ||
        blockerKind(job) !== 'needs local guidance'
      ) {
        throw new Error('That job is not waiting for this answer')
      }

      return viewer
        ? this.control(job.id, viewer.session, viewer.fence, (selected) =>
            this.requeue(selected.id, text),
          )
        : this.requeue(job.id, text)
    })
  }

  /** Put a stopped job back in the queue for another run from its latest commit. */
  requeue(id: string, guidance?: string, userAuthorized = false): Job {
    return this.transaction(() => {
      const job = this.get(id)

      if (job.status !== 'needs_attention' && job.status !== 'cancelled') {
        throw new Error(`Job j${job.number} is ${job.status}; only a stopped job can be retried`)
      }

      if (job.cancellation?.by === 'user' && !userAuthorized) {
        throw new Error('The user stopped this job; retry only on a new request from the user.')
      }

      // No old outcome may wake the host describing the new attempt as finished.
      this.db
        .prepare("DELETE FROM events WHERE job = ? AND type = 'outcome' AND acked_at IS NULL")
        .run(id)
      this.db.prepare('UPDATE jobs SET cancel = NULL, pid = NULL WHERE id = ?').run(id)

      // A new decision supersedes pending guidance. Without one, keep the held decision.
      if (guidance) {
        this.db
          .prepare('UPDATE messages SET taken_at=? WHERE job=? AND taken_at IS NULL')
          .run(new Date().toISOString(), id)
        this.addMessage(id, guidance)
      }

      const result = { ...job.result, attempt: randomUUID() }
      delete result.question
      return this.update(id, { status: 'queued', phase: 'queued', summary: undefined, result })
    })
  }

  /** Only a queued job ends here. A running job's owner finishes it and emits the event. */
  requestCancel(id: string, reason?: string): Job {
    return this.transaction(() => {
      const job = this.get(id)
      const manual = reason === undefined
      const active = job.status === 'queued' || job.status === 'running'

      if (!active && !(manual && ['cancelled', 'needs_attention'].includes(job.status))) {
        return job
      }

      if (!manual && job.cancellation) {
        return job
      }

      const why = manual ? 'Stopped by the user.' : reason.trim()

      if (!why || why.length > 1000) {
        throw new Error('Give a cancellation reason of 1 to 1000 characters.')
      }

      const cancellation = { by: manual ? 'user' : 'orchestrator', reason: why, at: Date.now() }
      this.db
        .prepare('UPDATE jobs SET cancel = ? WHERE id = ?')
        .run(JSON.stringify(cancellation), id)

      if (job.status === 'queued') {
        return this.finish(id, 'cancelled')
      }

      if (!active) {
        const stopped = this.update(id, { status: 'cancelled', phase: 'cancelled', summary: why })
        this.publish(stopped)
        return stopped
      }

      return this.get(id)
    })
  }

  /** Runners that died without finishing leave their job for the host, with its work kept. */
  reconcile(now = Date.now(), candidates = this.list({ open: true })): Job[] {
    const lost: Job[] = []

    for (const job of candidates) {
      const silent = now - (job.heartbeat ?? Date.parse(job.updatedAt)) > jobLimits.staleMs

      if (job.status === 'queued' && now - Date.parse(job.updatedAt) > 60_000) {
        const stopped = this.failUnclaimed(job.id, job.result.attempt)

        if (stopped.status === 'needs_attention') {
          lost.push(stopped)
        }
      } else if (job.status === 'running' && silent && !(job.pid && processAlive(job.pid))) {
        this.transaction(() => {
          const current = this.get(job.id)

          if (
            current.status === 'running' &&
            current.pid === job.pid &&
            current.heartbeat === job.heartbeat
          ) {
            lost.push(
              this.finish(job.id, 'needs_attention', {
                error: 'The job runner stopped before finishing. Its latest work is kept.',
              }),
            )
          }
        })
      }
    }

    return lost
  }

  /** Outcomes a session has not yet been shown, oldest first. */
  pendingEvents(session: string, root?: string): JobEvent[] {
    return this.db
      .prepare(
        `SELECT e.* FROM events e JOIN jobs j ON e.job=j.id WHERE e.session=? AND e.type='outcome'
           AND e.acked_at IS NULL AND (? IS NULL OR j.root=? OR j.session=e.session)
           ORDER BY e.id LIMIT 128`,
      )
      .all(session, root ?? null, root ?? null) as JobEvent[]
  }

  /** Freeze the event and its job state in one read snapshot, not across a concurrent retry. */
  pendingOutcomes(session: string, root: string) {
    return this.transaction(() => {
      const events = this.pendingEvents(session, root)
      const jobs = new Map(
        [...new Set(events.map((event) => event.job))].map((id) => [id, this.get(id)] as const),
      )
      return { events, jobs }
    }, 'BEGIN')
  }

  acknowledge(ids: number[]) {
    const at = new Date().toISOString()

    for (const id of ids) {
      this.db
        .prepare('UPDATE events SET acked_at = ? WHERE id = ? AND acked_at IS NULL')
        .run(at, id)
    }
  }

  /** Guidance for a job with no worker to hand it to yet. The next round reads it. */
  addMessage(id: string, text: string) {
    this.transaction(() => {
      const full = this.db
        .prepare('SELECT 1 FROM messages WHERE job=? AND taken_at IS NULL LIMIT 1 OFFSET 31')
        .get(id)

      if (full) {
        throw new Error('Job guidance queue is full. Wait for the next worker round.')
      }

      this.db
        .prepare('INSERT INTO messages(job, text, at) VALUES (?, ?, ?)')
        .run(id, text.slice(0, jobLimits.message), new Date().toISOString())
    })
  }

  takeMessages(id: string): string[] {
    return this.transaction(() => {
      const rows = this.db
        .prepare('SELECT id, text FROM messages WHERE job = ? AND taken_at IS NULL ORDER BY id')
        .all(id) as { id: number; text: string }[]
      this.db
        .prepare('UPDATE messages SET taken_at = ? WHERE job = ? AND taken_at IS NULL')
        .run(new Date().toISOString(), id)
      return rows.map((row) => row.text)
    })
  }
}

/** Observation must not bootstrap traces, initialize a missing DB or set aside an old version. */
export function readJobRecords(root: string) {
  const directory = new StateStore(primaryRoot(root), undefined, false).directory
  const path = join(directory, 'jobs.db')

  const file = lstatSync(path, { throwIfNoEntry: false })

  if (!file) {
    return undefined
  }

  if (!file.isFile() || realpathSync(path) !== path) {
    throw new Error('Project job records must be a regular file in the checkout')
  }

  const db = new DatabaseSync(path, { readOnly: true, timeout: 2000 })

  try {
    if (db.prepare('PRAGMA user_version').get()?.user_version !== schemaVersion) {
      db.close()
      return undefined
    }

    const linked = db.prepare('SELECT * FROM jobs WHERE id=? AND session=? AND root=?')
    return {
      find(id: string, request: string) {
        const row = linked.get(id, request, root)
        return row && toJob(row as Row)
      },
      candidates(session: string) {
        const rows = db
          .prepare(
            `SELECT * FROM jobs WHERE root=? AND session=?
          AND status IN ('running','queued','done') AND json_extract(spec,'$.mode')='implement'
          ORDER BY (status='done'),number DESC LIMIT 12`,
          )
          .all(root, session) as Row[]
        return rows.map(toJob)
      },
      observed(id: string) {
        const row = db.prepare('SELECT * FROM jobs WHERE root=? AND id=?').get(root, id)
        return row && toJob(row as Row)
      },
      linked(request: string, limit: number) {
        const rows = db
          .prepare(
            `SELECT * FROM jobs WHERE root=? AND (session=? OR key=?)
          ORDER BY number DESC LIMIT ?`,
          )
          .all(root, request, request, limit) as Row[]
        return rows.map(toJob)
      },
      close: () => db.close(),
    }
  } catch (error) {
    db.close()
    throw error
  }
}

export const jobLabel = (job: Pick<Job, 'number'>) => `j${job.number}`

export function jobDirectory(store: JobStore, id: string): string {
  return join(store.directory, 'jobs', id)
}

export function blockerKind(job: Job) {
  if (
    job.result.hostActions?.some((action) => action.capability === 'host-only-check') &&
    job.spec.isolation === 'required'
  ) {
    return 'unavailable under required isolation'
  }

  if (job.result.hostActions?.length) {
    return 'host action required'
  }

  if (job.result.question || job.summary?.startsWith('Blocked:')) {
    return 'needs local guidance'
  }

  return 'inspect retained failure'
}

/** What the host model is shown of a job: enough to decide the next step, nothing to re-derive. */
export function jobView(job: Job) {
  return {
    id: jobLabel(job),
    title: job.spec.title,
    mode: job.spec.mode,
    deliver: job.spec.deliver,
    status: job.status,
    phase: job.phase,
    ...(job.status === 'needs_attention' && { blockerKind: blockerKind(job) }),
    ...(job.cancellation && { cancellation: job.cancellation }),
    round: job.round,
    ...(job.root && { checkout: job.root }),
    ...(job.spec.branch && job.spec.deliver === 'branch' && { branch: job.spec.branch }),
    ...(job.head && { commit: job.head }),
    ...(job.summary && { summary: job.summary.slice(0, jobLimits.summary) }),
    ...(job.error && { error: job.error.slice(0, jobLimits.summary) }),
    ...job.result,
  }
}

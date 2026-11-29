import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import {
  exactCheckout,
  safeAgentDirectory,
  separateCheckout,
  stableAddress,
  type KnownCheckout,
} from './handoff-known.ts'
import { DatabaseSync } from 'node:sqlite'
import { ConversationRoutes, routingSchema } from './handoff-routing.ts'
import { blockerKind, readJobRecords, type Job, type JobStore } from './job-store.ts'
import { outcome, resolveDisposition, type Disposition } from './handoff-disposition.ts'
import {
  evidenceLines,
  normalBrief,
  obligationSchema,
  triageOffers,
  type DestinationRecord,
  type Obligation,
  type Resolution,
} from './handoff-triage.ts'
import { invariant } from './invariant.ts'
import { gitWorktreeRoot } from './tiger-style.ts'
import { installPath } from './pi-host.ts'

export const leaseMs = 30_000
const projectLimit = 128
const namePattern = /^[a-z][a-z0-9-]{0,39}$/
export type Intent = 'discuss' | 'build'
type Project = {
  name: string
  root: string
  identity: string
  token: string
  pid: number
  beat: number
  ready: number
}
export type Request = {
  id: string
  source: string
  session: string
  dest: string
  intent: Intent
  brief: string
  key: string
  token: string
  state:
    | 'pending'
    | 'admitted'
    | 'observing'
    | 'queued'
    | 'handling'
    | 'job'
    | 'waiting'
    | 'done'
    | 'failed'
  reply: string
  job: string
}
export type StartReceiver = (root: string, token: string, agentDir: string) => number

/** Who is sending: a user turn, or an autonomous turn, possibly one triaging a request. */
export type SendGuard = { autonomous?: boolean; triage?: string }

function projectName(p: Project) {
  return p.name.startsWith('~') ? suggestedName(p.root) : p.name
}

function destinationRoute(routes: Project[], input: string) {
  if (!input || input.length > 255 || input.includes('/') || input.includes('\\')) {
    throw new Error('Use a project name or address, not a path')
  }

  const name = input.toLowerCase()
  const alias = routes.some((p) => p.name === name && !p.name.startsWith('~'))
  const matches = routes.filter((p) => {
    if (name.startsWith('~')) {
      return stableAddress(p) === name
    }

    if (alias) {
      return projectName(p) === name
    }

    return suggestedName(p.root) === name || basename(p.root).toLowerCase() === name
  })

  if (matches.length > 1) {
    throw new Error('Ambiguous project name. Use project_list and ask which checkout is meant.')
  }

  if (!matches[0]) {
    throw new Error('Unknown project name in this installation')
  }

  return matches[0]
}

class CheckoutChanged extends Error {}

export function identity(root: string) {
  const stat = statSync(root, { bigint: true })

  if (!stat.isDirectory() || realpathSync(root) !== root) {
    throw new CheckoutChanged('Checkout root changed')
  }

  return `${stat.dev}:${stat.ino}`
}

export function suggestedName(root: string) {
  const slug = basename(root)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return (/^[a-z]/.test(slug) ? slug : `project-${slug || 'root'}`).slice(0, 40)
}

function sameCheckout(p: Project, agent: string) {
  if (p.name.startsWith('~')) {
    return exactCheckout(p.root, agent)?.identity === p.identity
  }

  return separateCheckout(p.root, agent) && identity(p.root) === p.identity
}

function presence(p: Project, now: number, agent: string) {
  try {
    if (!sameCheckout(p, agent)) {
      return 'stale'
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    const stale = code === 'ENOENT' || code === 'ENOTDIR' || error instanceof CheckoutChanged
    return stale ? 'stale' : 'unavailable'
  }

  return live(p, now) ? (p.ready ? 'live' : 'starting') : 'offline'
}

function live(p: Project, now: number) {
  if (!p.token || p.beat + leaseMs <= now || p.beat > now || p.pid <= 0) {
    return false
  }

  try {
    process.kill(p.pid, 0)
    return true
  } catch (error) {

    // Signal permission and process existence are separate; the lease still has to be fresh.
    if ((error as NodeJS.ErrnoException).code === 'EPERM') {
      return true
    }

    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      throw error
    }

    return false
  }
}

/** This database routes between checkouts; jobs and their receipts stay in the job store. */
export class HandoffStore {
  private constructor(
    private db: DatabaseSync,
    readonly agentDir: string,
    private now: () => number,
  ) {
    this.conversations = new ConversationRoutes(db, now, leaseMs)
  }

  private readonly conversations: ConversationRoutes

  static discover(cwd: string, agent = dirname(installPath())) {
    const mail = this.connect(agent, 'read', Date.now)

    try {
      const projects = mail?.list() ?? []
      const root = realpathSync(cwd)
      const source = projects.find((p) => p.root === root)
      return { source: source?.name ?? null, projects }
    } finally {
      mail?.close()
    }
  }

  static open(agent = dirname(installPath()), create = false, now = Date.now) {
    return this.connect(agent, create ? 'create' : 'existing', now)
  }

  private static connect(agent: string, mode: 'read' | 'existing' | 'create', now: () => number) {
    const create = mode === 'create'

    if (create) {
      mkdirSync(agent, { recursive: true, mode: 0o700 })
    } else if (!lstatSync(agent, { throwIfNoEntry: false })) {
      return undefined
    }

    agent = safeAgentDirectory(agent)
    const dir = join(agent, 'handoffs-v1')
    const path = join(dir, 'mail.sqlite')

    if (create) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    }

    const metadata = lstatSync(dir, { throwIfNoEntry: false })

    if (!metadata) {
      return undefined
    }

    if (!metadata.isDirectory() || metadata.uid !== process.getuid?.() || metadata.mode & 0o077) {
      throw new Error('Handoff directory must be private and owned by the user')
    }

    if (create) {
      closeSync(openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600))
    }

    const file = lstatSync(path, { throwIfNoEntry: false })

    if (!file) {
      return undefined
    }

    if (!file.isFile() || file.nlink !== 1 || file.uid !== metadata.uid || file.mode & 0o077) {
      throw new Error('Unsafe handoff database')
    }

    const db = new DatabaseSync(path, { readOnly: mode === 'read' })

    try {
      db.exec('PRAGMA busy_timeout = 2000')

      if (!create && !db.prepare("SELECT 1 FROM sqlite_master WHERE name='projects'").get()) {
        throw new Error('Handoff registry is not initialized')
      }

      if (create) {
        db.exec(`
      CREATE TABLE IF NOT EXISTS projects(name TEXT PRIMARY KEY, root TEXT UNIQUE NOT NULL,
        identity TEXT NOT NULL, token TEXT DEFAULT '', pid INTEGER DEFAULT 0,
        beat INTEGER DEFAULT 0, ready INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY, source TEXT NOT NULL,
        session TEXT NOT NULL, key TEXT NOT NULL, dest TEXT NOT NULL, intent TEXT NOT NULL,
        brief TEXT NOT NULL, token TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued',
        job TEXT NOT NULL DEFAULT '', reply TEXT NOT NULL DEFAULT '', notified INTEGER DEFAULT 0,
        UNIQUE(source,key));
    `)
      }

      if (mode !== 'read') {
        db.exec(routingSchema)
        db.exec(obligationSchema)
      }

      return new HandoffStore(db, realpathSync(agent), now)
    } catch (error) {
      db.close()
      throw error
    }
  }

  close() {
    this.db.close()
  }

  private atomic<T>(op: () => T) {
    this.db.exec('BEGIN IMMEDIATE')

    try {
      const value = op()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  remember(candidates: KnownCheckout[]) {
    this.atomic(() => {
      const roots = new Set(this.routes().map((p) => p.root))
      const insert = this.db.prepare('INSERT INTO projects(name,root,identity) VALUES(?,?,?)')

      for (const candidate of candidates) {
        const { root, identity: fingerprint } = candidate

        // Never refresh the fingerprint of an existing route (including a stale one).
        if (roots.has(root)) {
          continue
        }

        if (!separateCheckout(root, this.agentDir) || identity(root) !== fingerprint) {
          throw new Error('Unsafe or changed project candidate')
        }

        if (roots.size >= projectLimit) {
          throw new Error('Project capacity reached')
        }

        insert.run(stableAddress(candidate), root, fingerprint)
        roots.add(root)
      }
    })
  }

  enroll(root: string, name: string, expectedIdentity?: string) {
    if (!namePattern.test(name)) {
      throw new Error('Use a short lowercase project name')
    }

    root = expectedIdentity ? root : realpathSync(root)

    if (!separateCheckout(root, this.agentDir)) {
      throw new Error('A project must be separate from the private agent directory')
    }

    this.atomic(() => {
      const fingerprint = identity(root)

      if (expectedIdentity && expectedIdentity !== fingerprint) {
        throw new Error('Checkout changed during confirmation')
      }

      const existing = this.local(root)

      if (existing?.name === name) {
        return
      }

      const routes = this.routes()

      if (routes.some((p) => p.name === name)) {
        throw new Error('That alias belongs to another checkout')
      }

      if (existing) {
        if (!existing.name.startsWith('~') || this.hasRequests(existing.name)) {
          throw new Error(
            `Checkout already connected as ${existing.name}; collect retained mail first`,
          )
        }

        this.db.prepare('DELETE FROM viewers WHERE dest=?').run(existing.name)
        this.db
          .prepare("UPDATE projects SET name=?, token='', ready=0 WHERE root=?")
          .run(name, root)
        return
      }

      if (routes.length >= projectLimit) {
        throw new Error('Project capacity reached')
      }

      this.db
        .prepare('INSERT INTO projects(name,root,identity) VALUES(?,?,?)')
        .run(name, root, fingerprint)
    })
  }

  private hasRequests(name: string) {
    return this.db
      .prepare('SELECT 1 FROM requests WHERE source=? OR dest=? LIMIT 1')
      .get(name, name)
  }

  leave(root: string, name: string) {
    this.atomic(() => {
      const p = this.local(root)

      if (!p || p.name !== name) {
        throw new Error('Alias does not match this checkout')
      }

      if (this.hasRequests(p.name)) {
        throw new Error('Collect and forget retained requests at their sources before leaving')
      }

      this.db.prepare('DELETE FROM viewers WHERE dest=?').run(p.name)
      this.db.prepare('DELETE FROM projects WHERE name=?').run(p.name)
    })
  }

  local(cwd: string) {
    const root = realpathSync(cwd)
    const p = this.db.prepare('SELECT * FROM projects WHERE root=?').get(root) as
      Project | undefined

    if (p && !sameCheckout(p, this.agentDir)) {
      throw new Error('Enrolled checkout was replaced')
    }

    return p
  }

  private routes() {
    const rows = this.db
      .prepare('SELECT * FROM projects ORDER BY name LIMIT ?')
      .all(projectLimit + 1) as Project[]

    if (rows.length > projectLimit) {
      throw new Error('Invalid handoff registry: project capacity exceeded')
    }

    return rows
  }

  list() {
    return this.routes().map((p) => ({
      name: projectName(p),
      address: stableAddress(p),
      root: p.root,
      presence: presence(p, this.now(), this.agentDir),
    }))
  }

  private retire(p: Project, reason: string) {
    this.db
      .prepare(
        `UPDATE requests SET state='failed',reply=? WHERE dest=? AND token=?
      AND state IN ('queued','handling')`,
      )
      .run(reason, p.name, p.token)
  }

  private selectOwner(p: Project, token: string, pid: number, ready: number) {
    invariant(this.db.isTransaction, 'Receiver election must serialize with admission')
    invariant(token.length > 0 && Number.isSafeInteger(pid) && pid > 0, 'Invalid receiver identity')
    this.retire(p, 'Previous receiver stopped. Inspect destination jobs before any new send.')
    this.db
      .prepare('UPDATE projects SET token=?,pid=?,ready=?,beat=? WHERE name=?')
      .run(token, pid, ready, this.now(), p.name)
  }

  private reserve(p: Project, start: StartReceiver) {
    if (live(p, this.now())) {
      return { token: p.token, failure: '' }
    }

    const token = randomUUID()
    let pid: number

    try {
      pid = start(p.root, token, this.agentDir)
    } catch {
      return {
        token,
        failure: 'Launch failed. Check the installed pih wrapper and destination permissions.',
      }
    }

    this.selectOwner(p, token, pid, 0)
    return { token, failure: '' }
  }

  /** Reserve a launch and enqueue in one transaction. No message field is an executable or path. */
  send(
    cwd: string,
    session: string,
    dest: string,
    key: string,
    intent: Intent,
    brief: string,
    start: StartReceiver,
    priorId = '',
    guard: SendGuard = {},
  ) {
    if (
      !['discuss', 'build'].includes(intent) ||
      !brief.trim() ||
      brief.length > 8000 ||
      !/^[a-zA-Z0-9_-]{1,80}$/.test(key)
    ) {
      throw new Error('Invalid project request')
    }

    return this.atomic(() => {
      const source = this.local(cwd)?.name
      const p = destinationRoute(this.routes(), dest)

      if (!source || source === p.name) {
        throw new Error('Two different known projects required')
      }

      dest = p.name

      const prior = this.db
        .prepare('SELECT * FROM requests WHERE source=? AND key=?')
        .get(source, key) as Request | undefined

      if (prior) {
        if (
          prior.dest !== dest ||
          prior.brief !== brief ||
          prior.intent !== intent ||
          this.conversations.prior(prior.id) !== priorId
        ) {
          throw new Error('Request key already used with different content')
        }

        return prior.id
      }

      const count = this.db.prepare('SELECT count(*) AS n FROM requests').get()!.n

      if (Number(count) >= 1024) {
        throw new Error('Mailbox full; forget collected terminal requests')
      }

      this.guardSend(source, session, p.name, intent, brief, guard)

      if (
        !sameCheckout(p, this.agentDir) ||
        (p.name.startsWith('~') && gitWorktreeRoot(p.root) !== p.root)
      ) {
        throw new Error('Destination checkout was replaced or is unsafe')
      }

      const origin = priorId ? this.conversations.origin(priorId, source, dest) : ''
      const id = randomUUID()

      this.db
        .prepare(
          `INSERT INTO requests(id,source,session,key,dest,intent,brief,token,state,reply)
        VALUES(?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(id, source, session, key, dest, intent, brief, '', 'pending', '')
      const selected = this.conversations.assign(dest, source, id, brief, priorId, origin)

      if (intent !== 'build' || !selected) {
        const { token, failure } = this.reserve(p, start)
        this.db
          .prepare('UPDATE requests SET token=?,state=?,reply=? WHERE id=?')
          .run(token, failure ? 'failed' : 'queued', failure, id)
      }

      if (guard.triage) {
        const closed = this.closeTriage(guard.triage, { kind: 'diagnostic', request: id })
        invariant(closed, 'A guarded triage send closes its open obligation')
      }

      return id
    })
  }

  /**
   * Zero automatic resends: an autonomous turn may not send a build to a destination where this
   * conversation's build ended without a job. A triage turn may ask that destination one
   * question that is not the unchanged brief.
   */
  private guardSend(
    source: string,
    session: string,
    dest: string,
    intent: Intent,
    brief: string,
    guard: SendGuard,
  ) {
    invariant(this.db.isTransaction, 'A send guard must serialize with the send')
    invariant(!guard.triage || guard.autonomous, 'A triage turn is never user input')

    if (!guard.autonomous) {
      return
    }

    const lineage = this.db
      .prepare(
        `SELECT 1 FROM obligations o JOIN requests r ON r.id=o.request
        WHERE r.source=? AND r.session=? AND r.dest=? LIMIT 1`,
      )
      .get(source, session, dest)

    if (intent === 'build' && (lineage || guard.triage)) {
      throw new Error(
        'No automatic build resend after a build ended without a destination job. ' +
          'Escalate with project_escalate; a new build needs a new user request.',
      )
    }

    if (!guard.triage) {
      return
    }

    const row = this.db
      .prepare(
        `SELECT r.dest,r.brief,o.state FROM obligations o JOIN requests r ON r.id=o.request
        WHERE o.request=? AND r.source=? AND r.session=?`,
      )
      .get(guard.triage, source, session) as { dest: string; brief: string; state: string }

    if (!row || row.state === 'closed') {
      throw new Error('This triage already recorded its action')
    }

    if (row.dest !== dest) {
      throw new Error('A triage question goes only to the destination that ended the build')
    }

    if (normalBrief(row.brief) === normalBrief(brief)) {
      throw new Error('The unchanged brief is refused. Ask what the host record leaves open.')
    }
  }

  private closeTriage(id: string, resolution: Resolution) {
    invariant(this.db.isTransaction, 'Closing a triage must serialize with its action')
    return (
      this.db
        .prepare(
          `UPDATE obligations SET state='closed',resolution=?
          WHERE request=? AND state IN ('pending','woken')`,
        )
        .run(JSON.stringify(resolution), id).changes > 0
    )
  }

  /**
   * The destination host ends a handled build that linked no job. Its own lookup is the
   * evidence; the model's answer is kept apart as unverified peer text.
   */
  endWithoutJob(id: string, summary: string, record: DestinationRecord, peer: string) {
    invariant(record.observer === 'destination host', 'Only a host record is evidence')
    const reply = peer ? `${summary} Destination explanation (unverified): ${peer}` : summary
    return this.atomic(() => {
      const ended = this.db
        .prepare(
          `UPDATE requests SET state='failed',reply=? WHERE id=? AND intent='build' AND job=''
          AND state='handling'`,
        )
        .run(reply.slice(0, 4000), id).changes

      // A receiver retired before this turn ended: its obligation still gets the real lookup.
      this.db
        .prepare("UPDATE obligations SET evidence=?,peer=? WHERE request=? AND evidence=''")
        .run(JSON.stringify(record), peer.slice(0, 4000), id)
      return ended > 0
    })
  }

  /** This conversation's open obligations, oldest first. */
  obligations(source: string, session: string) {
    return this.db
      .prepare(
        `SELECT o.*,r.dest,r.brief FROM obligations o JOIN requests r ON r.id=o.request
        WHERE r.source=? AND r.session=? AND o.state<>'closed' ORDER BY r.rowid LIMIT 16`,
      )
      .all(source, session) as (Obligation & { dest: string; brief: string })[]
  }

  /** Count one durable wake offer. False once the offers are spent or the turn has started. */
  offerTriage(source: string, session: string, id: string) {
    return (
      this.db
        .prepare(
          `UPDATE obligations SET offers=offers+1 WHERE request=? AND state='pending'
          AND offers<? AND request IN (SELECT id FROM requests WHERE source=? AND session=?)`,
        )
        .run(id, triageOffers, source, session).changes > 0
    )
  }

  /** Recorded on the actual start of the triage turn, never on the offer. */
  wake(source: string, session: string, id: string) {
    return (
      this.db
        .prepare(
          `UPDATE obligations SET state='woken' WHERE request=? AND state='pending'
          AND request IN (SELECT id FROM requests WHERE source=? AND session=?)`,
        )
        .run(id, source, session).changes > 0
    )
  }

  resolveTriage(source: string, session: string, id: string, resolution: Resolution) {
    return this.atomic(() => {
      const own = this.db
        .prepare('SELECT 1 FROM requests WHERE id=? AND source=? AND session=?')
        .get(id, source, session)
      return Boolean(own) && this.closeTriage(id, resolution)
    })
  }

  /** A cold process must redeem its exact reservation; an interactive host may elect itself. */
  heartbeat(cwd: string, token: string, cold: boolean, expectedName?: string) {
    return this.atomic(() => {
      const p = this.local(cwd)

      if (!p || (expectedName !== undefined && expectedName !== p.name)) {
        return false
      }

      if (p.token !== token) {
        if (cold || live(p, this.now())) {
          return false
        }

        this.selectOwner(p, token, process.pid, 1)
      } else {
        if (p.pid !== process.pid) {
          return false
        }

        if (!live(p, this.now())) {
          this.retire(p, 'Receiver lease expired; no automatic retry.')
          this.db.prepare("UPDATE projects SET token='',ready=0 WHERE name=?").run(p.name)
          return false
        }

        if (!p.ready || this.now() - p.beat >= leaseMs / 6) {
          this.db.prepare('UPDATE projects SET ready=1,beat=? WHERE name=?').run(this.now(), p.name)
        }
      }

      return true
    })
  }

  claim(dest: string, token: string) {
    return this.atomic(() => {
      const p = this.db.prepare('SELECT * FROM projects WHERE name=?').get(dest) as
        Project | undefined

      if (!p || p.token !== token || !p.ready || p.pid !== process.pid || !live(p, this.now())) {
        return undefined
      }

      this.conversations.releaseAbsent(dest)
      return this.db
        .prepare(
          `UPDATE requests SET state='handling',token=? WHERE id=(SELECT id
        FROM requests WHERE dest=? AND ((token=? AND state='queued') OR state='admitted')
        ORDER BY rowid LIMIT 1) RETURNING *`,
        )
        .get(token, dest, token) as Request | undefined
    })
  }

  finish(id: string, state: 'done' | 'failed', reply: string) {
    this.db
      .prepare(
        `UPDATE requests SET state=?,reply=? WHERE id=? AND state IN ('handling','job','waiting')`,
      )
      .run(state, reply.slice(0, 4000), id)
  }

  failHandling(id: string, reason: string) {
    this.db
      .prepare("UPDATE requests SET state='failed',reply=? WHERE id=? AND state='handling'")
      .run(reason, id)
  }

  attach(id: string, job: string) {
    this.atomic(() => {
      const owner = this.db
        .prepare(
          `SELECT p.* FROM projects p JOIN requests r
        ON p.name=r.dest AND p.token=r.token WHERE r.id=? AND r.state='handling'`,
        )
        .get(id) as Project | undefined

      if (
        !owner ||
        owner.pid !== process.pid ||
        !live(owner, this.now()) ||
        !sameCheckout(owner, this.agentDir)
      ) {
        throw new Error('Request lost its receiver before launch')
      }

      this.db.prepare("UPDATE requests SET state='job',job=? WHERE id=?").run(job, id)
    })
  }

  /** UI reads and moves use the verified launch checkout, never a peer-supplied route. */
  private destination(root: string) {
    const p = this.local(root)

    if (!p) {
      throw new Error('Unknown destination checkout')
    }

    return p.name
  }

  enter(root: string, session: string, host: string, topics: string) {
    this.atomic(() => this.conversations.pulse(this.destination(root), session, host, topics))
  }

  exitViewer(host: string) {
    this.conversations.leave(host)
  }

  inbox(
    root: string,
    session: string,
    options: {
      id?: string
      followed?: boolean
      offset?: number
      limit?: number
    } = {},
  ) {
    const dest = this.destination(root)
    return {
      total: this.conversations.count(dest),
      rows: this.conversations.rows(
        dest,
        session,
        options.id,
        options.followed,
        options.offset,
        options.limit,
      ),
    }
  }

  pending(root: string, session: string, due: (id: string) => boolean) {
    const dest = this.destination(root)
    const row = this.conversations.pending(dest, session).find((r) => r.host && due(r.id))

    if (!row?.host) {
      return undefined
    }

    const request = this.db
      .prepare(
        `SELECT r.brief,p.name,p.root FROM requests r
      JOIN projects p ON p.name=r.source WHERE r.id=? AND r.state='pending'`,
      )
      .get(row.id)
    return (
      request && {
        ...row,
        host: row.host,
        source: projectName(request as Project),
        brief: String(request.brief),
      }
    )
  }

  disposeBuild(
    root: string,
    session: string,
    host: string,
    id: string,
    revision: number,
    decision: Disposition,
  ) {
    return this.atomic(() => {
      const dest = this.destination(root)
      this.conversations.requireViewer(dest, session, host)
      const pending = this.conversations.pending(dest, session, id)[0]

      if (!pending || pending.host !== host || pending.revision !== revision) {
        throw new Error('Build is no longer pending for this conversation')
      }

      const result = resolveDisposition(root, session, decision)
      this.db
        .prepare('UPDATE requests SET state=?,job=?,reply=? WHERE id=?')
        .run(result.state, result.job, result.reply, id)
      return { state: result.state }
    })
  }

  moveHere(root: string, session: string, host: string, id: string, revision: number) {
    this.atomic(() => this.conversations.move(this.destination(root), session, host, id, revision))
  }

  /** Called with the job write lock held. A concurrent move must precede or follow the action. */
  controlSelected(
    root: string,
    session: string,
    job: Job,
    route: { destination: string; revision: number },
    change: () => Job,
  ) {
    return this.atomic(() => {
      const dest = this.destination(root)
      const row = this.conversations.rows(dest, session, job.session)[0]

      if (
        dest !== route.destination ||
        !row ||
        row.revision !== route.revision ||
        row.intent !== 'build' ||
        row.job !== job.id
      ) {
        throw new Error('The selected handoff changed. Inspect its current conversation.')
      }

      return change()
    })
  }

  checkAnswer(root: string, session: string, host: string, id: string, revision: number) {
    const dest = this.destination(root)
    this.conversations.requireViewer(dest, session, host)
    const row = this.conversations.rows(dest, session, id)[0]

    if (
      !row?.here ||
      row.revision !== revision ||
      !['waiting', 'failed'].includes(row.state) ||
      !row.job
    ) {
      throw new Error('This conversation is not following that active request')
    }

    if (row.state === 'failed') {
      const records = readJobRecords(root)

      try {
        const job = records?.find(row.job, id)

        if (
          !job ||
          job.status !== 'needs_attention' ||
          job.spec.isolation !== 'required' ||
          blockerKind(job) !== 'needs local guidance'
        ) {
          throw new Error('This conversation is not following a recoverable admitted job')
        }
      } finally {
        records?.close()
      }
    }

    return row.job
  }

  markWaiting(id: string) {
    this.db.prepare("UPDATE requests SET state='waiting' WHERE id=? AND state='job'").run(id)
  }

  resumeJob(id: string) {
    this.db.prepare("UPDATE requests SET state='job' WHERE id=? AND state='waiting'").run(id)
  }

  followedStops(root: string, session: string) {
    return this.db
      .prepare(
        `SELECT r.id,r.job FROM requests r JOIN follows f ON r.id=f.request
      WHERE r.dest=? AND f.session=? AND r.state IN ('waiting','failed') AND r.job<>''
      AND r.key NOT LIKE 'recovery:%' LIMIT 1024`,
      )
      .all(this.destination(root), session) as Pick<Request, 'id' | 'job'>[]
  }

  controlledRequests(dest: string) {
    return this.db
      .prepare(
        `SELECT id,job FROM requests WHERE dest=? AND job<>''
      AND state IN ('failed','job','waiting') AND key NOT LIKE 'recovery:%' LIMIT 1024`,
      )
      .all(dest) as Pick<Request, 'id' | 'job'>[]
  }

  projectControl(root: string, store: JobStore, id: string) {
    const dest = this.destination(root)
    return store.projectControl(id, (job, revision) => {
      invariant(job.root === root, 'Recovery receipt must belong to this exact checkout')
      return this.followControl(dest, job.session, job.id, revision, job.result.replacement)
    })
  }

  /** A settled answer stays immutable. A new observation has its own delivery receipt. */
  followControl(
    dest: string,
    id: string,
    original: string,
    revision: number,
    replacement?: string,
  ) {
    return this.atomic(() => {
      const row = this.db
        .prepare('SELECT * FROM requests WHERE dest=? AND id=? AND job=?')
        .get(dest, id, original) as Request | undefined

      if (!row || row.intent !== 'build') {
        return
      }

      if (replacement) {
        this.finish(id, 'failed', 'Original job closed; a separate replacement is being followed.')
      } else if (row.state !== 'failed') {
        this.resumeJob(id)
        return
      }

      const key = `recovery:${id}:${revision}`

      const existing = this.db
        .prepare(
          `SELECT 1 FROM requests WHERE source=? AND
        (key=? OR (key GLOB ? AND job=? AND state='observing')) LIMIT 1`,
        )
        .get(row.source, key, `recovery:${id}:*`, replacement ?? original)

      if (existing) {
        return
      }

      if (Number(this.db.prepare('SELECT count(*) AS n FROM requests').get()!.n) >= 1024) {
        return false as const
      }

      const kind = replacement ? 'Independent replacement' : 'Recovery'
      this.db
        .prepare(
          `INSERT INTO requests(id,source,session,key,dest,intent,brief,token,state,job)
        VALUES(?,?,?,?,?,'build',?,'','observing',?)`,
        )
        .run(
          randomUUID(),
          row.source,
          row.session,
          key,
          dest,
          `${kind} for ${id}: ${row.brief.slice(0, 120)}`,
          replacement ?? original,
        )
    })
  }

  observations(dest: string) {
    return this.db
      .prepare("SELECT id,job FROM requests WHERE dest=? AND state='observing'")
      .all(dest) as Pick<Request, 'id' | 'job'>[]
  }

  settleObservation(id: string, read: () => Job | undefined) {
    this.atomic(() => {

      // Serialize this read-only job snapshot with followControl's receipt reuse decision.
      const job = read()

      if (job?.status === 'queued' || job?.status === 'running') {
        return
      }

      const { state, reply } = outcome(job)
      this.db
        .prepare(
          `UPDATE requests SET state=?,reply=CASE WHEN key LIKE 'recovery:%'
          THEN substr(brief,1,instr(brief,':')-1) || '. ' ELSE '' END || ?
          WHERE id=? AND state='observing'`,
        )
        .run(state, reply.slice(0, 4000), id)
    })
  }

  jobs(dest: string) {
    return this.db
      .prepare("SELECT id,job FROM requests WHERE dest=? AND state IN ('job','waiting')")
      .all(dest) as Pick<Request, 'id' | 'job'>[]
  }

  release(name: string, token: string, onlyIdle: boolean, start?: StartReceiver) {
    return this.atomic(() => {
      const p = this.db.prepare('SELECT * FROM projects WHERE name=?').get(name) as
        Project | undefined

      if (!p || p.token !== token || p.pid !== process.pid) {
        return true
      }

      if (
        onlyIdle &&
        this.db
          .prepare(
            `SELECT 1 FROM requests WHERE dest=?
        AND state IN ('queued','handling','job','pending','admitted','observing') LIMIT 1`,
          )
          .get(p.name)
      ) {
        return false
      }

      this.retire(p, 'Receiver stopped. Inspect destination jobs before a new send.')
      this.db.prepare("UPDATE projects SET token='',ready=0 WHERE name=?").run(p.name)

      if (start) {
        this.recoverDestination({ ...p, token: '', ready: 0 }, start)
      }

      return true
    })
  }

  observe(cwd: string, id: string) {
    const source = this.local(cwd)?.name ?? ''
    const r = this.db.prepare('SELECT * FROM requests WHERE source=? AND id=?').get(source, id) as
      Request | undefined

    if (!r) {
      throw new Error('Unknown request at this source')
    }

    const p = this.db.prepare('SELECT * FROM projects WHERE name=?').get(r.dest) as Project
    const online = live(p, this.now())
    const offline = !online || r.token !== p.token
    const state = offline && ['queued', 'handling'].includes(r.state) ? 'interrupted' : r.state
    const o = this.db.prepare('SELECT * FROM obligations WHERE request=?').get(id) as
      Obligation | undefined
    return {
      id,
      destination: projectName(p),
      state,
      receiver: online ? (p.ready ? 'live' : 'starting') : 'offline',
      job: r.job || undefined,
      ...(r.key.startsWith('recovery:') && { recoveryOf: r.key.split(':')[1] }),
      reply: r.reply || undefined,
      ...(o && {
        triage: {
          state: o.state,
          hostRecord: evidenceLines(o),
          ...(o.peer && { peerExplanation: { untrusted: true, text: o.peer.slice(0, 1200) } }),
          ...(o.resolution && { resolution: JSON.parse(o.resolution) as Resolution }),
        },
      }),
    }
  }

  /**
   * This conversation's own recent requests to other projects, for display. Only the request
   * receipt is read: the destination's job store and transcripts stay private to it.
   */
  outgoing(source: string, session: string, limit = 8) {
    invariant(limit > 0 && limit <= 32, 'Outgoing request display is bounded')
    const rows = this.db
      .prepare(
        `SELECT r.id,r.intent,r.brief,r.state,r.reply,r.job,r.token AS sent,
        coalesce(o.state,'') AS triage,coalesce(o.resolution,'') AS resolution,p.* FROM requests r
        JOIN projects p ON p.name=r.dest LEFT JOIN obligations o ON o.request=r.id
        WHERE r.source=? AND r.session=? ORDER BY r.rowid DESC LIMIT ?`,
      )
      .all(source, session, limit) as (Project &
      Request & { sent: string; triage: string; resolution: string })[]
    const now = this.now()
    return rows.map((r) => {
      const online = live(r, now)
      const offline = !online || r.sent !== r.token
      return {
        id: r.id,
        destination: projectName(r),
        intent: r.intent,
        brief: r.brief.slice(0, 400),
        state: offline && ['queued', 'handling'].includes(r.state) ? 'interrupted' : r.state,
        receiver: online ? (r.ready ? 'live' : 'starting') : 'offline',
        job: r.job || undefined,
        reply: r.reply.slice(0, 2000) || undefined,
        triage: r.triage || undefined,
        escalatedTo: r.resolution
          ? (JSON.parse(r.resolution) as Resolution & { owner?: string }).owner
          : undefined,
      }
    })
  }

  private recoverBuilds(source: string, session: string, start: StartReceiver) {
    const routes = this.db
      .prepare(
        `SELECT DISTINCT p.* FROM projects p JOIN requests r
      ON r.dest=p.name WHERE r.source=? AND r.session=?
      AND r.state IN ('pending','admitted','observing','job')`,
      )
      .all(source, session) as Project[]

    for (const route of routes) {
      if (live(route, this.now())) {
        continue
      }

      this.atomic(() => {
        const p = this.db.prepare('SELECT * FROM projects WHERE name=?').get(route.name) as Project

        if (!live(p, this.now())) {
          this.recoverDestination(p, start)
        }
      })
    }
  }

  private recoverDestination(p: Project, start: StartReceiver) {
    invariant(this.db.isTransaction, 'Recovery must serialize with receiver election')
    this.conversations.releaseAbsent(p.name)
    const work = this.db
      .prepare(
        `SELECT 1 FROM requests WHERE dest=?
          AND (state='admitted' OR (state='job' AND reply='') OR (state='observing' AND reply=''
            AND (token='' OR token<>?))) LIMIT 1`,
      )
      .get(p.name, p.token)

    if (!work) {
      return
    }

    const safe =
      presence(p, this.now(), this.agentDir) === 'offline' &&
      (!p.name.startsWith('~') || gitWorktreeRoot(p.root) === p.root)
    const { token, failure } = safe
      ? this.reserve(p, start)
      : { token: '', failure: 'Destination checkout changed. Inspect locally.' }
    this.db
      .prepare(
        `UPDATE requests SET token=?,reply=?,state=CASE
          WHEN state IN ('job','observing') THEN state WHEN ?<>'' THEN 'failed' ELSE 'queued' END
          WHERE dest=? AND state IN ('admitted','observing','job')`,
      )
      .run(token, failure, failure, p.name)
  }

  recent(source: string, session: string, start?: StartReceiver) {
    if (start) {
      this.recoverBuilds(source, session, start)
    }

    // Reconcile failed launches even if the destination died before its first heartbeat.
    const destinations = this.db
      .prepare(
        `SELECT DISTINCT p.* FROM projects p JOIN requests r
      ON r.dest=p.name WHERE r.source=? AND r.session=? AND r.state IN ('queued','handling')`,
      )
      .all(source, session) as Project[]

    for (const p of destinations) {
      if (!live(p, this.now())) {
        this.atomic(() => {
          const latest = this.db
            .prepare('SELECT * FROM projects WHERE name=?')
            .get(p.name) as Project

          if (!live(latest, this.now())) {
            this.retire(
              latest,
              latest.ready
                ? 'Receiver interrupted; inspect before retry.'
                : 'Launch interrupted. Check installed pih and checkout permissions.',
            )
            this.db.prepare("UPDATE projects SET token='',ready=0 WHERE name=?").run(p.name)
          }
        })
      }
    }

    return this.db
      .prepare(
        `SELECT r.id,o.request IS NOT NULL AS owed FROM requests r
      LEFT JOIN obligations o ON o.request=r.id WHERE r.source=? AND r.session=?
      AND r.notified=0 AND r.state IN ('done','failed') ORDER BY r.rowid`,
      )
      .all(source, session) as { id: string; owed: number }[]
  }

  acknowledge(source: string, session: string, id: string) {
    this.db
      .prepare('UPDATE requests SET notified=1 WHERE source=? AND session=? AND id=?')
      .run(source, session, id)
  }

  forget(cwd: string, id: string) {
    this.atomic(() => {
      const status = this.observe(cwd, id)

      if (!['done', 'failed', 'interrupted'].includes(status.state)) {
        throw new Error('Request is active')
      }

      this.db.prepare('DELETE FROM obligations WHERE request=?').run(id)
      this.db.prepare('DELETE FROM requests WHERE id=?').run(id)
    })
  }
}

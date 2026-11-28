import { basename } from 'node:path'
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { invariant } from './invariant.ts'

// Additive projection of retained mail, including requests admitted before there was a UI.
// No transcript, job authority, or copy of a job's mutable status belongs here.
export const routingSchema = `
  CREATE TABLE IF NOT EXISTS viewers(dest TEXT, session TEXT, host TEXT PRIMARY KEY,
    beat INTEGER NOT NULL, pid INTEGER NOT NULL, topics TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS follows(request TEXT PRIMARY KEY REFERENCES requests(id)
    ON DELETE CASCADE, prior TEXT NOT NULL, session TEXT NOT NULL, reason TEXT NOT NULL,
    revision INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS incoming_destination ON requests(dest);`

const ignored = new Set(
  (
    'the and for not but out our are any you can does how why was were has had did use get set ' +
    'about after again build change check could discuss doing from ' +
    'have here implement incoming into need please project request should some status task ' +
    'that their them then there these this update want what when where which with work would'
  ).split(' '),
)

/** Compare bounded local topic fingerprints. Never persist a label, prompt or transcript. */
export function topicKeys(value: string) {
  const words =
    value
      .slice(0, 512)
      .toLowerCase()
      .match(/\bj\d{1,9}\b|\b[a-z][a-z0-9_-]{2,39}\b/g) ?? []
  return [...new Set(words.filter((word) => !ignored.has(word)))]
    .slice(0, 24)
    .map((word) => {
      const hash = createHash('sha256').update(word).digest('hex').slice(0, 16)
      return /^j\d+$/.test(word) ? `job:${hash}` : hash
    })
    .join(' ')
}

type Viewer = { session: string; topics: string; pid: number }
type PendingBuild = { id: string; revision: number; host: string | null }
type Interaction = { session: string; dest: string; brief: string }

function topicScore(topics: string, keys: Set<string>) {
  const overlap = topics.split(' ').filter((key) => keys.has(key))
  return overlap.length + (overlap.some((key) => key.startsWith('job:')) ? 24 : 0)
}

function present(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      return false
    }

    if ((error as NodeJS.ErrnoException).code === 'EPERM') {
      return true
    }

    throw error
  }
}

export type Incoming = {
  id: string
  source: string
  title: string
  intent: string
  job: string
  state: string
  reply: string
  reason: string
  revision: number
  here: number
}

export class ConversationRoutes {
  constructor(
    private db: DatabaseSync,
    private now: () => number,
    private leaseMs: number,
  ) {
    db.function('viewer_present', (pid) => Number(present(Number(pid))))
  }

  // Bind disposition to one live host even if two windows opened the same session file.
  private readonly owner = `SELECT host FROM viewers v WHERE v.dest=r.dest AND v.session=f.session
    AND v.beat>? AND v.beat<=? AND viewer_present(v.pid) ORDER BY host LIMIT 1`

  pending(dest: string, session: string, id = '') {
    const now = this.now()
    return this.db
      .prepare(
        `SELECT r.id,f.revision,(${this.owner}) AS host FROM requests r
        JOIN follows f ON f.request=r.id WHERE r.dest=? AND f.session=? AND r.state='pending'
        AND (?='' OR r.id=?) ORDER BY r.rowid LIMIT 1024`,
      )
      .all(now - this.leaseMs, now, dest, session, id, id) as PendingBuild[]
  }

  releaseAbsent(dest: string) {
    invariant(this.db.isTransaction, 'Fallback must serialize with disposition')
    const now = this.now()
    this.db
      .prepare(
        `UPDATE requests AS r SET state='admitted' WHERE dest=? AND state='pending'
      AND NOT EXISTS(SELECT 1 FROM follows f WHERE f.request=r.id AND (${this.owner}) IS NOT NULL)`,
      )
      .run(dest, now - this.leaseMs, now)
  }

  prior(id: string) {
    return this.db.prepare('SELECT prior FROM follows WHERE request=?').get(id)?.prior ?? ''
  }

  // Called within the send transaction, including validation before reserving a receiver.
  origin(prior: string, source: string, dest: string) {
    const row = this.db
      .prepare('SELECT session FROM requests WHERE id=? AND source=? AND dest=?')
      .get(prior, dest, source)

    if (!row) {
      throw new Error('Prior request must be a retained request in the reverse direction')
    }

    return String(row.session)
  }

  private live(dest: string) {
    const now = this.now()
    const viewers = (
      this.db
        .prepare(
          `SELECT session, topics, pid FROM viewers WHERE dest=?
      AND beat>? AND beat<=? ORDER BY session, host`,
        )
        .all(dest, now - this.leaseMs, now) as Viewer[]
    ).filter((v) => present(v.pid))

    // Use recent outbound briefs only for ranking a return from that same peer. A peer's
    // identity alone is not a topic match. These fingerprints never leave the routing decision.
    const recent = this.db
      .prepare(
        `SELECT session,dest,substr(brief,1,512) AS brief FROM requests
      WHERE source=? ORDER BY rowid DESC LIMIT 8`,
      )
      .all(dest) as Interaction[]
    const contacts = recent.map((row) => ({
      session: row.session,
      peer: row.dest,
      topics: topicKeys(row.brief),
    }))
    return viewers.map((viewer) => ({
      ...viewer,
      contacts: contacts.filter((c) => c.session === viewer.session),
    }))
  }

  /** Resolve only unassigned mail. A closed conversation keeps its subscription until moved. */
  assign(
    dest: string,
    source: string,
    id: string,
    brief: string,
    prior = '',
    origin = '',
    viewers = this.live(dest),
  ) {
    invariant(this.db.isTransaction, 'Routing must serialize with admission and moves')
    let session = origin
    let reason = 'Linked to the originating conversation'

    if (!session) {
      const keys = new Set(topicKeys(brief).split(' ').filter(Boolean))
      let best = 0

      for (const viewer of viewers) {
        const topic = topicScore(viewer.topics, keys)
        const related = Math.max(
          0,
          ...viewer.contacts
            .filter((c) => c.peer === source)
            .map((c) => topicScore(c.topics, keys)),
        )
        const score = Math.max(topic, related)

        if (score > best) {
          best = score
          session = viewer.session
          reason =
            related > topic
              ? 'Related recent request to this peer'
              : topic > 24
                ? 'Matching job reference'
                : 'Shared topic with this conversation'
        } else if (score && score === best && viewer.session !== session) {
          reason = 'Equal topic match · stable conversation order'
        }
      }

      if (!session && viewers.length && viewers.every((v) => v.session === viewers[0]!.session)) {
        session = viewers[0]!.session
        reason = 'Only live conversation at this checkout'
      }
    }

    if (session) {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO follows(request,prior,session,reason,revision)
        VALUES(?,?,?,?,1)`,
        )
        .run(id, prior, session, reason)
    }

    return viewers.some((viewer) => viewer.session === session)
  }

  pulse(dest: string, session: string, host: string, topics: string) {
    invariant(this.db.isTransaction, 'Viewer registration must serialize with routing')
    const now = this.now()
    const previous = this.db.prepare('SELECT * FROM viewers WHERE host=?').get(host)
    const fresh = previous && (previous.beat as number)
    const unchanged =
      previous?.session === session &&
      previous.dest === dest &&
      previous.topics === topics &&
      fresh !== undefined &&
      fresh <= now &&
      fresh > now - this.leaseMs

    if (unchanged && now - fresh < this.leaseMs / 6) {
      return
    }

    this.db.prepare('DELETE FROM viewers WHERE beat<=? OR beat>?').run(now - this.leaseMs, now)

    if (!previous && Number(this.db.prepare('SELECT count(*) AS n FROM viewers').get()!.n) >= 256) {
      throw new Error('Live project conversation limit reached')
    }

    this.db
      .prepare('INSERT OR REPLACE INTO viewers VALUES(?,?,?,?,?,?)')
      .run(dest, session, host, now, process.pid, topics)

    if (!unchanged) {
      const pending = this.db
        .prepare(
          `SELECT id,source,substr(brief,1,512) AS brief FROM requests r WHERE dest=? AND
        NOT EXISTS(SELECT 1 FROM follows f WHERE f.request=r.id) ORDER BY r.rowid LIMIT 1024`,
        )
        .all(dest) as { id: string; source: string; brief: string }[]
      const viewers = this.live(dest)

      for (const row of pending) {
        this.assign(dest, row.source, row.id, row.brief, '', '', viewers)
      }
    }
  }

  leave(host: string) {
    this.db.prepare('DELETE FROM viewers WHERE host=?').run(host)
  }

  rows(dest: string, session: string, id?: string, followed = false, offset = 0, limit = 24) {
    const rows = this.db
      .prepare(
        `SELECT r.id, p.name AS source, p.root AS sourceRoot, substr(r.brief,1,90) AS title,
      r.job,r.intent,r.state,r.reply,coalesce(f.reason,'Project inbox · no matching conversation')
      AS reason, coalesce(f.revision,0) AS revision, coalesce(f.session=?,0) AS here
      FROM requests r JOIN projects p ON p.name=r.source LEFT JOIN follows f ON f.request=r.id
      WHERE r.dest=? AND (?='' OR r.id=?) AND (?=0 OR f.session=?)
      ORDER BY r.rowid DESC LIMIT ? OFFSET ?`,
      )
      .all(
        session,
        dest,
        id ?? '',
        id ?? '',
        Number(followed),
        session,
        limit,
        offset,
      ) as (Incoming & { sourceRoot: string })[]
    return rows.map(({ sourceRoot, ...row }) => ({
      ...row,
      source: row.source.startsWith('~') ? basename(sourceRoot) : row.source,
    }))
  }

  count(dest: string) {
    return Number(this.db.prepare('SELECT count(*) AS n FROM requests WHERE dest=?').get(dest)!.n)
  }

  requireViewer(dest: string, session: string, host: string) {
    const now = this.now()

    if (
      !this.db
        .prepare(
          `SELECT 1 FROM viewers WHERE dest=? AND session=? AND host=? AND pid=?
      AND beat>? AND beat<=?`,
        )
        .get(dest, session, host, process.pid, now - this.leaseMs, now)
    ) {
      throw new Error('This destination conversation is no longer live')
    }
  }

  move(dest: string, session: string, host: string, id: string, revision: number) {
    invariant(this.db.isTransaction, 'A redirect must compare and assign atomically')
    this.requireViewer(dest, session, host)
    const row = this.rows(dest, session, id)[0]

    if (!row || row.revision !== revision) {
      throw new Error('Incoming row changed; reopen the inbox')
    }

    this.db
      .prepare(
        `INSERT INTO follows VALUES(?,'',?,'Followed here by user',1)
      ON CONFLICT(request) DO UPDATE SET session=excluded.session, reason=excluded.reason,
      revision=follows.revision+1`,
      )
      .run(id, session)
  }
}

import { spawn } from 'node:child_process'
import { dirname, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { HandoffStore, type StartReceiver } from './handoff-store.ts'
import { handleRequest, type HandleRequest } from './handoff-session.ts'
import { diagnose } from './handoff-triage.ts'
import { blockerKind, readJobRecords } from './job-store.ts'
import { jobStore } from './job-tools.ts'
import { capturePiHost } from './pi-host.ts'

export function installedReceiver(wrapper = capturePiHost().wrapper): StartReceiver {
  return (cwd, token, agentDir) => {
    if (!wrapper || !isAbsolute(wrapper)) {
      throw new Error('No installed pih launcher')
    }

    const child = spawn(wrapper, ['project-receive', token], {
      cwd,
      detached: true,
      stdio: 'ignore',
      env: {
        HOME: join(agentDir, 'handoffs-v1'),
        PATH: [
          dirname(process.execPath),
          '/opt/homebrew/bin',
          '/usr/local/bin',
          '/usr/bin',
          '/bin',
          '/usr/sbin',
          '/sbin',
        ].join(':'),
        PI_HARNESS_ISOLATION: 'required',
      },
    })

    // An exec failure is reported asynchronously as well as by the missing PID on POSIX.
    child.once('error', () => {})
    child.unref()

    if (!child.pid) {
      throw new Error('Destination failed to spawn')
    }

    return child.pid
  }
}

/** A tick never waits on a model. A foreground conversation can be busy while mail is served. */
export class Receiver {
  recoveryFull = false
  private handling?: Promise<void>
  private records: ReturnType<typeof readJobRecords>
  private readonly controller = new AbortController()
  constructor(
    readonly mail: HandoffStore,
    readonly root: string,
    readonly name: string,
    readonly token: string,
    private handle: HandleRequest = handleRequest,
  ) {}

  tick(cold: boolean) {
    if (!this.mail.heartbeat(this.root, this.token, cold, this.name)) {
      return false
    }

    this.recoveryFull = false
    const linked = this.mail.controlledRequests(this.name)

    if (linked.length) {
      const store = jobStore(this.root)
      const requests = new Map(linked.map((row) => [row.id, row.job]))

      for (const job of store.pendingControls(this.root, [...requests.values()])) {
        if (requests.get(job.session) === job.id) {
          store.projectControl(job.id, (current, revision) => {
            const delivered = this.mail.followControl(
              this.name,
              job.session,
              job.id,
              revision,
              current.result.replacement,
            )
            this.recoveryFull ||= delivered === false
            return delivered
          })
        }
      }
    }

    // An adopted job belongs to another execution. Never reconcile, fail or answer it here.
    for (const item of this.mail.observations(this.name)) {
      this.records ??= readJobRecords(this.root)
      this.mail.settleObservation(item.id, () => this.records?.observed(item.job))
    }

    const jobs = this.mail.jobs(this.name)

    if (jobs.length) {
      const store = jobStore(this.root)

      let working = false

      for (const item of jobs) {
        let job = store.find(item.job)

        if (!job || job.id !== item.job || job.root !== this.root || job.session !== item.id) {
          this.mail.finish(item.id, 'failed', 'Destination job record is missing; inspect locally.')
          continue
        }

        job = store.reconcile(Date.now(), [job])[0] ?? job

        if (job.status !== 'running' && job.status !== 'queued') {
          store.observeStopped(job.id, (current) => {
            if (
              current.status === 'needs_attention' &&
              blockerKind(current) === 'needs local guidance' &&
              !current.cancellation
            ) {
              this.mail.markWaiting(item.id)
              return
            }

            const checks = current.status === 'needs_attention' && current.result.checks
            const summary = current.summary || current.error || 'Inspect the destination job.'
            const reply = [`${current.status}: ${summary}`]

            if (checks && checks.length) {
              reply.push(
                `Recorded checks: ${checks.map((c) => `${c.check}: ${c.status}`).join(', ')}`,
              )
            }

            this.mail.finish(
              item.id,
              current.status === 'done' ? 'done' : 'failed',
              reply.join('\n'),
            )
          })
        } else if (job.status === 'queued' && Date.now() - Date.parse(job.updatedAt) > 60_000) {
          store.failUnclaimed(job.id, job.result.attempt)
        } else {
          this.mail.resumeJob(item.id)
          working = true
        }
      }

      if (working) {
        return true
      }
    }

    if (this.handling) {
      return true
    }

    const request = this.mail.claim(this.name, this.token)

    if (request) {
      this.handling = this.handle(this.mail, this.root, request, this.controller.signal)
        .catch((error: unknown) => {
          const summary =
            'Destination could not complete its turn. Check model ' +
            'settings, authentication and project instructions there. Do not blindly resend.'

          if (request.intent !== 'build') {
            this.mail.failHandling(request.id, summary)
            return
          }

          // Only the error class crosses: provider messages can carry account details.
          const failure = `did not complete (${error instanceof Error ? error.name : 'unknown'})`
          const record = diagnose(this.root, request.id, { failure })
          this.mail.endWithoutJob(request.id, summary, record, '')
        })
        .finally(() => {
          this.handling = undefined
        })
    }

    return true
  }

  idleExit() {
    return !this.handling && this.mail.release(this.name, this.token, true)
  }

  async close(start?: StartReceiver) {
    this.controller.abort()

    try {
      this.mail.release(this.name, this.token, false, start)
    } finally {
      try {
        await this.handling
      } finally {
        this.records?.close()
        this.mail.close()
      }
    }
  }
}

export async function serve(root: string, token: string) {
  const mail = HandoffStore.open()
  const project = mail?.local(root)

  if (!mail || !project) {
    mail?.close()
    throw new Error('No enrolled destination here')
  }

  const receiver = new Receiver(mail, root, project.name, token)

  try {

    // A detached host serves until its generation loses ownership or drains all admitted work.
    while (receiver.tick(true) && !receiver.idleExit()) {
      await delay(500)
    }
  } finally {
    await receiver.close()
  }
}

import { realpathSync } from 'node:fs'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { liveSession } from './delivery.ts'
import { HandoffStore, identity } from './handoff-store.ts'
import { blockerKind, type Job, type JobStore } from './job-store.ts'

type Action = 'retry' | 'message' | 'cancel' | 'close' | 'supersede'
type Selection = {
  prompt: string
  session: string
  checkout: string
  identity: string
  job: Job
  fence: string
  action: Action
  detail: string
  replacement?: Job
  replacementFence?: string
  peer?: { destination: string; revision: number }
}

/** Parse only an entire imperative, not quoted text, mentions, negations or status questions. */
export function jobSelection(
  prompt: string,
  store: JobStore,
  root: string,
  session: string,
  agentDir?: string,
  previousInput?: string,
) {
  if (prompt.length > 8400) {
    return undefined
  }

  const [command, ...body] = prompt.trim().split(': ')
  const continuation = /^(?:please )?(continue) (j\d+)( with that decision)?[.!]?$/i.exec(command!)
  const match =
    continuation ??
    /^(?:please )?(retry|resume|guide|cancel|close|supersede) ([^:\n?]+?)$/i.exec(command!)
  const detail = continuation?.[3] && !body.length ? previousInput : body.join(': ').trim()

  if (!match || (continuation && !detail)) {
    return undefined
  }

  const verb = match[1]!.toLowerCase()
  const action = (
    verb === 'resume' || continuation ? 'retry' : verb === 'guide' ? 'message' : verb
  ) as Action
  const names = action === 'supersede' ? match[2]!.split(/ with /i) : [match[2]!]
  const label = /^(j\d+)(?: now)?[.!]?$/i.exec(names[0]!)
  const job = store.target(root, label?.[1] ?? names[0]!)
  const replacement = names.length === 2 ? store.target(root, names[1]!) : undefined

  if (!job || (action === 'supersede' && !replacement)) {
    return undefined
  }

  const checkoutIdentity = identity(root)

  if (job.spec.checkoutIdentity && job.spec.checkoutIdentity !== checkoutIdentity) {
    return undefined
  }

  let peer: Selection['peer']
  const requestOrigin = store.requestOrigin(job)

  if (requestOrigin || !job.spec.checkoutIdentity) {
    const mail = HandoffStore.open(agentDir)

    try {
      const destination = mail?.local(root)
      const row = destination && mail!.inbox(root, session, { id: job.session }).rows[0]

      if (row || requestOrigin) {
        if (
          !row ||
          row.job !== job.id ||
          row.intent !== 'build' ||
          job.spec.isolation !== 'required' ||
          !job.spec.writePaths.length ||
          job.spec.writePaths.includes('**')
        ) {
          return undefined
        }

        peer = { destination: destination!.name, revision: row.revision }
      } else if (root !== store.root) {
        return undefined
      }
    } finally {
      mail?.close()
    }
  }

  return {
    prompt,
    action,
    job,
    detail: detail ?? '',
    session,
    checkout: root,
    identity: checkoutIdentity,
    fence: store.fence(job),
    replacement,
    replacementFence: replacement && store.fence(replacement),
    peer,
  } satisfies Selection
}

export function controlSelection(
  store: JobStore,
  grant: Selection,
  agentDir: string | undefined,
  change: (job: Job) => Job,
) {
  return store.control(grant.job.id, grant.session, grant.fence, (job) => {
    if (!grant.peer) {
      return change(job)
    }

    const mail = HandoffStore.open(agentDir)

    if (!mail) {
      throw new Error('The selected handoff is no longer available.')
    }

    try {
      return mail.controlSelected(grant.checkout, grant.session, job, grant.peer, () => change(job))
    } finally {
      mail.close()
    }
  })
}

/** Never infer a grant from a transcript, tool argument or the timestamp of the last user entry. */
export function humanJobControl(
  pi: ExtensionAPI,
  open: (root: string) => JobStore,
  launchRoot: string,
  agentDir?: string,
) {
  let pending: Selection | undefined
  let current: Selection | undefined

  // Keep one human utterance as data, never as authority. Only an exact new imperative acts.
  type LocalInput = { text: string; session: string; identity: string }
  let previous: LocalInput | undefined
  let candidate: LocalInput | undefined
  const reset = () => {
    candidate = undefined
    pending = undefined
    current = undefined
  }
  pi.on('session_shutdown', () => {
    previous = undefined
    reset()
  })
  pi.on('agent_settled', reset)
  pi.on('input', (event, ctx) => {
    const context = previous
    previous = undefined
    reset()

    if (
      event.source !== 'interactive' ||
      event.streamingBehavior ||
      process.env.PI_HARNESS_WORKER ||
      ctx.mode !== 'tui' ||
      !ctx.hasUI
    ) {
      return
    }

    const root = realpathSync(ctx.cwd)
    const session = liveSession(ctx)

    if (root === realpathSync(launchRoot) && session) {
      const checkout = identity(root)
      const prior =
        context?.session === session && context.identity === checkout ? context.text : undefined
      pending = jobSelection(event.text, open(root), root, session, agentDir, prior)

      if (!pending && event.text.length <= 8000) {
        candidate = { text: event.text, session, identity: checkout }
      }
    }
  })
  pi.on('before_agent_start', (event) => {
    current = event.messageType === 'user' && event.prompt === pending?.prompt ? pending : undefined

    if (event.messageType === 'user' && event.prompt === candidate?.text) {
      previous = candidate
    }

    candidate = undefined
    pending = undefined
  })
  const apply = (
    ctx: ExtensionContext,
    store: JobStore,
    job: Job,
    action: Action,
    detail: string,
    change: (selected: Job, replacement?: Job) => Job,
  ) => {
    const grant = current

    if (
      !grant ||
      grant.action !== action ||
      grant.job.id !== job.id ||
      grant.session !== liveSession(ctx) ||
      grant.checkout !== realpathSync(ctx.cwd) ||
      grant.identity !== identity(grant.checkout) ||
      (grant.detail && grant.detail !== detail)
    ) {
      throw new Error(
        'Job belongs to another session or was stopped by the user; retry only on a new request ' +
          'from the user targeting this job and action.',
      )
    }

    current = undefined
    const changed = controlSelection(store, grant, agentDir, (selected) => {
      if (
        grant.replacement &&
        (grant.replacementFence !== store.fence(store.get(grant.replacement.id)) ||
          (grant.replacement.spec.checkoutIdentity &&
            grant.replacement.spec.checkoutIdentity !== grant.identity))
      ) {
        throw new Error('Replacement changed before confirmation.')
      }

      if (
        action === 'cancel' &&
        !['queued', 'running', 'needs_attention'].includes(selected.status)
      ) {
        throw new Error('The job is already stopped. Nothing changed.')
      }

      if (action === 'retry' && blockerKind(selected) === 'unavailable under required isolation') {
        throw new Error('This gate cannot run under required isolation. Do not retry unchanged.')
      }

      if (
        (action === 'message' || (action === 'retry' && job.session !== grant.session)) &&
        !grant.detail
      ) {
        throw new Error('Include the local guidance after a colon in the request.')
      }

      return change(selected, grant.replacement)
    })

    if (grant.peer) {

      // Announce before returning to the chat: the source can elect a read-only observer even
      // if this host exits immediately. A crash leaves the same idempotent event for the receiver.
      try {
        const mail = HandoffStore.open(agentDir)

        try {
          const destination = mail?.local(grant.checkout)

          if (!mail || destination?.name !== grant.peer.destination) {
            throw new Error('Destination identity changed')
          }

          mail.projectControl(grant.checkout, store, job.id)
        } finally {
          mail?.close()
        }
      } catch {
        ctx.ui.notify(
          'Control recorded; the destination receiver will reconcile the receipt.',
          'warning',
        )
      }
    }

    return changed
  }
  return {
    apply,
    targeted: (job: Job, action: Action) => current?.job.id === job.id && current.action === action,
  }
}

export type HumanJobControl = ReturnType<typeof humanJobControl>

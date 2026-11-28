import { realpathSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { HandoffStore, identity, suggestedName } from './handoff-store.ts'
import { installPath } from './pi-host.ts'
import { readTrustRegistry } from './worker-execution.ts'

const here = 'Connect this checkout'
const other = 'Connect another checkout'
const enterPath = 'Enter an absolute checkout path'

async function choosePath(ctx: ExtensionContext, agentDir: string) {
  let suggestions: string[] = []

  try {
    const registry = await readTrustRegistry(join(agentDir, 'harness-trust.json'))
    suggestions = Object.keys(registry.projects)
      .filter((path) => path !== ctx.cwd)
      .sort()
  } catch {
    ctx.ui.notify('Path suggestions are unavailable. You can still choose a directory.', 'warning')
  }

  const choice = suggestions.length
    ? await ctx.ui.select('Choose the exact checkout', [...suggestions, enterPath])
    : enterPath

  if (choice !== enterPath) {
    return choice && suggestions.includes(choice) ? choice : undefined
  }

  const path = await ctx.ui.input(enterPath)

  if (path !== undefined && !isAbsolute(path)) {
    throw new Error('Choose an absolute directory path')
  }

  return path
}

/** Only the interactive command can ask a human to connect a checkout. */
export function registerProjects(
  pi: ExtensionAPI,
  requireHost: () => void,
  attach: (root: string) => void,
  discover: () => ReturnType<typeof HandoffStore.discover>,
  agentDir = dirname(installPath()),
) {
  pi.registerCommand('projects', {
    description: 'Show project handoff addresses and optionally connect an exact checkout',
    async handler(args, ctx) {
      try {
        requireHost()

        if (ctx.mode !== 'tui' || !ctx.hasUI || args.trim()) {
          throw new Error('Use /projects without arguments in the interactive pih editor')
        }

        const session = ctx.sessionManager.getSessionId()
        const { source, projects } = discover()
        const rows = projects.map((p) => `${p.name} · ${p.presence} · ${JSON.stringify(p.root)}`)
        const title = rows.length ? `${rows.length} known projects` : 'No known projects'
        const heading = `${title} · This checkout: ${source ?? 'not connected'}`
        const action = await ctx.ui.select(heading, [
          ...(source ? [] : [here]),
          other,
          'Close',
          ...rows,
        ])
        const selected = action && projects[rows.indexOf(action)]

        if (selected) {
          ctx.ui.notify(
            `Name: ${selected.name}\nAddress: ${selected.address}\n` +
              `Checkout: ${JSON.stringify(selected.root)}`,
            'info',
          )
          return
        }

        if (action !== here && action !== other) {
          return
        }

        const path = action === here ? ctx.cwd : await choosePath(ctx, agentDir)

        if (!path) {
          return
        }

        const root = realpathSync(path)
        const fingerprint = identity(root)
        const suggestion = suggestedName(root)
        const input = await ctx.ui.input(`Project alias (Enter for ${suggestion})`, suggestion)

        if (input === undefined) {
          return
        }

        const alias = input.trim() || suggestion

        if (
          !(await ctx.ui.confirm(
            'Connect for project handoffs?',
            `${JSON.stringify(alias)} → ${JSON.stringify(root)}\n` +
              'Execution trust is unchanged. No request is sent.',
          ))
        ) {
          return
        }

        requireHost()

        if (ctx.sessionManager.getSessionId() !== session) {
          throw new Error('The confirming session changed; nothing connected')
        }

        const mail = HandoffStore.open(agentDir, true)!

        try {
          mail.enroll(root, alias, fingerprint)
        } finally {
          mail.close()
        }

        if (realpathSync(ctx.cwd) === root) {
          attach(root)
        }

        ctx.ui.notify(`Connected ${alias} for handoffs. Execution trust is unchanged.`, 'info')
      } catch (error) {
        ctx.ui.notify(`Project handoffs: ${String(error)}`, 'error')
      }
    },
  })
}

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { SidebarControl } from './sidebar.ts'
import { WorkersCatalog } from './workers-data.ts'
import { WorkersView } from './workers-ui.ts'

export function registerWorkers(
  pi: ExtensionAPI,
  window = { open: false },
  sidebar?: SidebarControl,
): void {
  const catalog = (ctx: ExtensionContext) =>
    new WorkersCatalog(
      ctx.cwd,
      (row, text) => {
        pi.sendMessage(
          {
            customType: 'pi-worker-guidance',
            display: false,
            content:
              `The user sent guidance directly to ${row.info.role} ${row.id}:\n${text}\n` +
              'Preserve this update in discussion. The selected worker receives it directly; ' +
              'do not restart or duplicate its work merely because this notice arrived.',
          },
          { deliverAs: 'nextTurn', triggerTurn: false },
        )
      },
      ctx.sessionManager.getSessionId(),
    )

  pi.registerCommand('workers', {
    description: 'Browse live subagents and send guidance; /workers panel opens the sidebar',
    async handler(args, ctx) {
      if (ctx.mode !== 'tui') {
        ctx.ui.notify(
          '/workers requires an interactive terminal. Use job_status otherwise.',
          'info',
        )
        return
      }

      // The side panel is the Workers tab of the sidebar.
      if (args.trim() === 'panel') {
        if (sidebar) {
          sidebar.open(ctx, 'workers')
        } else {
          ctx.ui.notify('The sidebar is unavailable in this host.', 'info')
        }

        return
      }

      if (window.open) {
        return
      }

      window.open = true

      try {
        await ctx.ui.custom<void>(
          (tui, theme, _keys, done) =>
            new WorkersView(
              catalog(ctx),
              theme,
              () =>
                Math.max(6, Math.min(tui.terminal.rows - 4, Math.floor(tui.terminal.rows * 0.94))),
              () => tui.requestRender(),
              () => done(),
            ),
          { overlay: true, overlayOptions: { width: '94%', maxHeight: '94%', margin: 1 } },
        )
      } finally {
        window.open = false
      }
    },
  })
}

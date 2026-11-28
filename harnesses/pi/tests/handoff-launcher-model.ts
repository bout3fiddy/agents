import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { registerCapture } from './session-support.ts'

/** Script only the source model. Both hosts, the code tool, delivery and launcher are real. */
export default function sourceModel(pi: ExtensionAPI) {
  let outcome = ''
  registerCapture(pi, async (context) => {
    const results = context.messages.filter((m) => m.role === 'toolResult')
    const notice = /Project request ([0-9a-f-]{36}) settled/.exec(JSON.stringify(context.messages))
    const code = !results.length
      ? 'text(await tools.project_send({destination:"tldraw-sync",key:"ask",' +
        'intent:"discuss",brief:"Explain the fixture value"}))'
      : notice && results.length === 1
        ? `text(await tools.project_status({id:${JSON.stringify(notice[1])}}))`
        : undefined

    if (code) {
      return [
        { type: 'toolCall', name: 'codemode', id: `call${results.length}`, arguments: { code } },
      ]
    }

    if (
      results.some((r) => r.isError) ||
      results.length > 1 ||
      !JSON.stringify(results).includes('queued')
    ) {
      outcome = JSON.stringify(results.map((r) => r.content))
    }

    return [{ type: 'text', text: 'Received.' }]
  })
  pi.on('agent_end', (_event, ctx) => {
    if (outcome) {
      writeFileSync(join(process.cwd(), 'outcome.json'), outcome)
      ctx.shutdown()
    }
  })
}

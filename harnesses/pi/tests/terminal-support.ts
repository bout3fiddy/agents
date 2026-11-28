import { setTimeout as delay } from 'node:timers/promises'
import {
  initTheme,
  InteractiveMode,
  type AgentSession,
  type AgentSessionRuntime,
} from '@earendil-works/pi-coding-agent'
import {
  stripTerminalSequences,
  visibleWidth,
  type Terminal,
  type TuiAltScreen,
} from '@earendil-works/pi-tui'

/**
 * A terminal with no device behind it. Pi's production fullscreen renderer draws into it; tests
 * read the composed screen rows, type keys, click with SGR mouse reports and resize it.
 */
export class VirtualTerminal implements Terminal {
  kittyProtocolActive = false
  private input?: (data: string) => void
  private resize?: () => void

  constructor(
    public columns: number,
    public rows: number,
  ) {}

  start(onInput: (data: string) => void, onResize: () => void) {
    this.input = onInput
    this.resize = onResize
  }

  stop() {}
  async drainInput() {}
  write() {}
  moveBy() {}
  hideCursor() {}
  showCursor() {}
  clearLine() {}
  clearFromCursor() {}
  clearScreen() {}
  setTitle() {}
  setProgress() {}
  setProgramStatus() {}

  type(text: string) {
    for (const character of text) {
      this.input?.(character)
    }
  }

  key(sequence: string) {
    this.input?.(sequence)
  }

  /** A left click at zero-based screen cell (x, y), as an SGR press and release. */
  click(x: number, y: number) {
    this.input?.(`\x1b[<0;${x + 1};${y + 1}M`)
    this.input?.(`\x1b[<0;${x + 1};${y + 1}m`)
  }

  setSize(columns: number, rows: number) {
    this.columns = columns
    this.rows = rows
    this.resize?.()
  }
}

export type Screen = { lines: string[]; text: string }

/** Mount Pi's interactive mode on a virtual terminal and bind the session's extensions to it. */
export async function interactive(session: AgentSession, terminal: VirtualTerminal) {
  process.env.PI_OFFLINE = '1'
  initTheme('dark', false)
  const host = { session, setRebindSession() {}, setBeforeSessionInvalidate() {} }
  const mode = new InteractiveMode(host as unknown as AgentSessionRuntime, {
    tuiMode: 'fullscreen',
    terminal,
  })
  await mode.init()
  const renderer = Reflect.get(mode, 'renderer') as TuiAltScreen
  const state = { stopped: false }

  // The same idle-input loop InteractiveMode.run() drives: submitted text becomes a prompt or
  // an extension command. Its pending read is abandoned when the test stops.
  const loop = async () => {
    for (;;) {
      const input: string = await Reflect.get(mode, 'getUserInput').call(mode)

      if (state.stopped) {
        return
      }

      await session.prompt(input).catch((error: unknown) => {
        Reflect.get(mode, 'showError').call(mode, String(error))
      })
    }
  }
  void loop()
  const screen = (): Screen => {
    renderer.renderNow()
    const lines = renderer.getScreenLines().map((line) => stripTerminalSequences(line))
    return { lines, text: lines.join('\n') }
  }

  /** Wait for a rendered state; bounded so a regression fails with the last screen. */
  const until = async (label: string, predicate: (view: Screen) => boolean, limitMs = 10000) => {
    const deadline = Date.now() + limitMs
    let view = screen()

    while (!predicate(view)) {
      if (Date.now() > deadline) {
        throw new Error(`${label}\n${view.text}`)
      }

      await delay(20)
      view = screen()
    }

    return view
  }

  const stop = () => {
    state.stopped = true
    Reflect.get(mode, 'stop')?.call(mode)
  }

  return { mode, renderer, screen, until, stop }
}

/** Screen cell of the first occurrence of text at or below row `from`, in display cells. */
export function locate(view: Screen, text: string, from = 0): { x: number; y: number } {
  for (const [y, line] of view.lines.entries()) {
    const x = y >= from ? line.indexOf(text) : -1

    if (x >= 0) {
      return { x: visibleWidth(line.slice(0, x)), y }
    }
  }

  throw new Error(`Not on screen: ${text}\n${view.text}`)
}

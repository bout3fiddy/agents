import { spawn } from 'node:child_process'

// Only errors created here have fixed, public text. In particular, never quote spawn errors.
class ListenerFailure extends Error {}

export function listenerFailure(error: unknown) {
  return error instanceof ListenerFailure ? error.message : 'Whiteboard listener stopped'
}

// A maximal row can contain 4000 escaped code points plus its bounded metadata.
const lineBytes = 32 * 1024

/** Read one row at a time. The pipe, iterator and scratch space all have bounded capacity. */
export async function readBoardLines(
  source: AsyncIterable<Buffer>,
  consume: (row: unknown) => void | Promise<void>,
  signal: AbortSignal,
) {
  const line = Buffer.alloc(lineBytes)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let length = 0

  for await (const chunk of source) {
    for (let start = 0; start < chunk.length;) {
      signal.throwIfAborted()
      const newline = chunk.indexOf(10, start)
      const end = newline < 0 ? chunk.length : newline

      if (end - start > lineBytes - length) {
        throw new ListenerFailure('Oversized whiteboard listener row')
      }

      length += chunk.copy(line, length, start, end)
      start = end + 1

      if (newline >= 0) {
        let row: unknown

        try {
          row = JSON.parse(decoder.decode(line.subarray(0, length)))
        } catch {
          throw new ListenerFailure('Invalid whiteboard listener row')
        }

        await consume(row)
        length = 0
      }
    }
  }

  if (length) {
    throw new ListenerFailure('Incomplete whiteboard listener row')
  }
}

// Drain stderr, but retain at most one short public failure code. Never surface a CLI message.
function diagnostic(pipe: NodeJS.ReadableStream) {
  const buffer = Buffer.alloc(64)
  let length = 0
  pipe.on('data', (chunk: Buffer) => {
    if (chunk.length > buffer.length - length) {
      length = buffer.length + 1
    } else {
      length += chunk.copy(buffer, length)
    }
  })
  return () => {
    const code = length <= buffer.length ? buffer.toString('utf8', 0, length).trim() : ''
    return ['not_authorized', 'listen_busy', 'invalid_binding', 'listen_timeout'].includes(code)
      ? ` (${code})`
      : ''
  }
}

export async function listenBoard(
  bin: string,
  prefix: string[],
  cwd: string,
  binding: string,
  signal: AbortSignal,
  consume: (row: unknown) => void | Promise<void>,
) {
  signal.throwIfAborted()
  const child = spawn(bin, [...prefix, 'whiteboard-listen', '--binding', binding, '--jsonl'], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const reason = diagnostic(child.stderr)
  let failed = false
  child.on('error', () => {
    failed = true
  })
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve))
  let deadline: NodeJS.Timeout | undefined
  const stop = () => {
    if (deadline || child.exitCode !== null || child.signalCode !== null) {
      return
    }

    child.kill('SIGTERM')
    deadline = setTimeout(() => child.kill('SIGKILL'), 1500)
    deadline.unref()
  }
  signal.addEventListener('abort', stop, { once: true })

  try {
    await readBoardLines(child.stdout, consume, signal)
    const code = await closed

    if (!signal.aborted && (failed || code !== 0)) {
      const message = code === 2 ? 'Whiteboard transport exhausted' : 'Whiteboard listener refused'
      throw new ListenerFailure(message + reason())
    }
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
    await closed
    clearTimeout(deadline)
  }
}

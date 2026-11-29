import { boardProtocol, object, type BoardEndpoint } from './whiteboard-cli.ts'

const selection = ['--target', '--owner']
const ack = ['whiteboard-ack', '--binding', '--event', '--state', '--json']
const capabilities = {
  boards: ['session-list', '--json'],
  inspect: ['whiteboard-inspect', ...selection, '--json'],
  attach: [
    'whiteboard-attach',
    ...selection,
    '--revision',
    '--leave',
    '--displace',
    '--interrupt',
    '--out',
    '--json',
  ],
  listen: ['whiteboard-listen', '--binding', '--once', '--timeout-ms', '--jsonl'],
  received: [...ack, 'received'],
  working: [...ack, 'working'],
  answer: [...ack, '--message'],
  scene: ['whiteboard-scene', '--binding', '--json'],
  edit: ['whiteboard-edit', '--binding', '--file', '--json'],
}

// Only the text is model-facing. Command templates are capability metadata, never commands
// supplied by the model or strings to interpolate into a shell.
export async function boardInstructions(endpoint: BoardEndpoint, signal: AbortSignal) {
  const data = await endpoint.run('directives', [], signal)
  const { instructions, argv } = data

  if (
    data.status !== 'success' ||
    data.code !== 'directives' ||
    data.version !== 1 ||
    data.protocol !== boardProtocol ||
    !Array.isArray(instructions) ||
    !instructions.length ||
    instructions.length > 64 ||
    !instructions.every(
      (line: unknown) =>
        typeof line === 'string' && line.trim() && line.length <= 2048 && !line.includes('\0'),
    ) ||
    !object(argv) ||
    Object.keys(argv).length > 64 ||
    !Object.values(argv).every(
      (args: unknown) =>
        Array.isArray(args) &&
        args[0] === 'tldraw-sync' &&
        args.length <= 64 &&
        args.every(
          (arg: unknown) =>
            typeof arg === 'string' && arg.length > 0 && arg.length <= 512 && !arg.includes('\0'),
        ),
    ) ||
    !Object.entries(capabilities).every(([name, [verb, ...flags]]) => {
      const args = argv[name]
      return Array.isArray(args) && args[1] === verb && flags.every((flag) => args.includes(flag))
    })
  ) {
    throw new Error('Unsupported whiteboard directions. Update tldraw-sync and pih.')
  }

  const guidance = instructions.join('\n')

  if (Buffer.byteLength(guidance) > 16 * 1024) {
    throw new Error('Oversized whiteboard directions')
  }

  return guidance
}

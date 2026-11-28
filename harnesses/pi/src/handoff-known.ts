import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path'
import { validRegistry } from './worker-execution.ts'

function contains(parent: string, path: string) {
  const rel = relative(parent, path)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

export function separateCheckout(root: string, agent: string) {
  return !contains(root, agent) && !contains(agent, root)
}

/** Source names are data from the installation, never session text, cwd hints or a disk scan. */
function evidence(agent: string, name: string): Record<string, unknown> | undefined {
  const path = join(agent, name)
  let fd: number

  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined
    }

    throw error
  }

  try {
    const st = fstatSync(fd)

    if (
      !st.isFile() ||
      st.uid !== process.getuid?.() ||
      st.mode & 0o022 ||
      st.nlink !== 1 ||
      st.size > 262144
    ) {
      throw new Error(`Unsafe or oversized project evidence: ${name}`)
    }

    const bytes = Buffer.alloc(st.size + 1)

    if (readSync(fd, bytes) !== st.size) {
      throw new Error(`Project evidence changed during read: ${name}`)
    }

    let data: unknown

    try {
      data = JSON.parse(bytes.toString('utf8', 0, st.size))
    } catch {
      throw new Error(`Invalid JSON in project evidence: ${name}`)
    }

    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error(`Invalid project evidence: ${name}`)
    }

    return data as Record<string, unknown>
  } finally {
    closeSync(fd)
  }
}

export type KnownCheckout = { root: string; identity: string }

export function exactCheckout(root: string, agent: string): KnownCheckout | undefined {
  if (!isAbsolute(root) || !separateCheckout(root, agent)) {
    return undefined
  }

  const directory = lstatSync(root, { bigint: true, throwIfNoEntry: false })

  if (
    !directory?.isDirectory() ||
    directory.uid !== BigInt(process.getuid!()) ||
    directory.mode & 0o022n ||
    realpathSync(root) !== root
  ) {
    return undefined
  }

  const git = lstatSync(join(root, '.git'), { throwIfNoEntry: false })

  if (!git?.isDirectory() && !git?.isFile()) {
    return undefined
  }

  return { root, identity: `${directory.dev}:${directory.ino}` }
}

export function safeAgentDirectory(agent: string) {
  const dir = lstatSync(agent)

  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o022) {
    throw new Error('Unsafe installation agent directory')
  }

  return realpathSync(agent)
}

/** Read only exact user decisions. A parent trust rule never includes any of its children. */
export function knownCheckouts(agent: string): KnownCheckout[] {
  agent = safeAgentDirectory(agent)
  const install = evidence(agent, 'harness-install.json')
  const roots = new Set<string>()

  if (install) {
    if (typeof install.source !== 'string' || !isAbsolute(install.source)) {
      throw new Error('Invalid harness installation source')
    }

    const source = normalize(install.source).replace(/\/$/, '')

    if (
      basename(source) === 'pi' &&
      basename(dirname(source)) === 'harnesses' &&
      lstatSync(source, { throwIfNoEntry: false })?.isDirectory() &&
      realpathSync(source) === source
    ) {
      roots.add(dirname(dirname(source)))
    }
  }

  const execution = evidence(agent, 'harness-trust.json')

  if (execution) {
    for (const root of Object.keys(validRegistry(execution, 'harness-trust.json').projects)) {
      roots.add(root)
    }
  }

  const decisions = Object.entries(evidence(agent, 'trust.json') ?? {})

  if (decisions.length > 256) {
    throw new Error('Too many Pi project decisions')
  }

  for (const [root, value] of decisions) {
    if (value === true) {
      roots.add(root)
    } else if (value !== false && value !== null) {
      throw new Error('Invalid Pi project decision')
    }
  }

  return [...roots].flatMap((root) => exactCheckout(root, agent) ?? [])
}

export function stableAddress(project: KnownCheckout) {
  const digest = createHash('sha256').update(project.root).update('\0').update(project.identity)
  return `~${digest.digest('hex').slice(0, 32)}`
}

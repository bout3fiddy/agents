import { Type, type Static } from 'typebox'
import { Check } from 'typebox/value'
import { engineeringReviewSchema } from './testing-assessment.ts'
import { hostCapability } from './capabilities.ts'
import type { ExecutionPolicy } from './worker-execution.ts'

export const roleNames = [
  'orchestrator',
  'design-advisor',
  'task-worker',
  'implementer',
  'performance',
] as const

export type RoleName = (typeof roleNames)[number]
export type WorkerRole = Exclude<RoleName, 'orchestrator' | 'design-advisor'>

export const thinkingSchema = Type.Union([
  Type.Literal('low'),
  Type.Literal('medium'),
  Type.Literal('high'),
])
export const implementerModelSchema = Type.Union([Type.Literal('opus'), Type.Literal('fable')], {
  description:
    'Explicitly requested Claude implementer for scoped work, including research or documents.',
})
export type ImplementerModel = Static<typeof implementerModelSchema>
export const specialistThinkingSchema = Type.Union([Type.Literal('medium'), Type.Literal('high')])
export const workflowSpecialistsSchema = Type.Object(
  {
    performance: Type.Optional(specialistThinkingSchema),
  },
  { additionalProperties: false },
)
export type WorkerThinking = Static<typeof thinkingSchema>

export const taskTitleSchema = Type.String({
  minLength: 1,
  maxLength: 80,
  description: 'Short, distinctive task name for the worker tree, such as AWS rehearsal preflight.',
})

export const writePathSchema = Type.String({
  minLength: 1,
  maxLength: 200,
  description: 'Use an exact relative filename, directory/** for a subtree, or ** for all paths.',
})

export const performanceReviewSchema = Type.Optional(
  Type.Boolean({
    description: 'Set only for an explicit user request for a performance specialist.',
  }),
)

export type TaskIsolation = 'required'

/** Host only: a dispatch tool marks work whose input is external or untrusted. The value is
 * stored on the task and applied by every runner; no value exists that lifts isolation. */
export const taskIsolationSchema = Type.Optional(
  Type.Literal('required', {
    description:
      'Set required when the task input is external or untrusted. Its workers and verification ' +
      'then run in the sandbox even in a project the user enrolled as trusted-local, and ' +
      'nothing runs on the host. Omit otherwise. No value lifts isolation.',
  }),
)

export const designSchema = Type.Object(
  {
    objective: Type.String({ minLength: 1, maxLength: 2000 }),
    design: Type.String({ minLength: 1, maxLength: 16000 }),
    invariants: Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), {
      minItems: 1,
      maxItems: 30,
    }),
    acceptance: Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), {
      minItems: 1,
      maxItems: 30,
    }),
    writePaths: Type.Array(writePathSchema, {
      minItems: 1,
      maxItems: 50,
    }),
    performanceReview: performanceReviewSchema,
    database: Type.Boolean(),
    performance: Type.Boolean(),
    unresolved: Type.Array(Type.String({ maxLength: 1000 }), { maxItems: 20 }),
  },
  { additionalProperties: false },
)

export type Design = Static<typeof designSchema>
export type Checkpoint = Design & {
  version: number
  hash: string
  acceptedAt: string

  /** The host pinned this scope for isolated work. Resuming the recorded scope keeps it. */
  isolation?: TaskIsolation
}

export const resultSchema = Type.Object(
  {
    verdict: Type.Union([Type.Literal('pass'), Type.Literal('changes'), Type.Literal('blocked')]),
    summary: Type.String({ minLength: 1, maxLength: 4000 }),
    findings: Type.Array(
      Type.Object(
        {
          severity: Type.Union([Type.Literal('required'), Type.Literal('suggestion')]),
          location: Type.String({ maxLength: 300 }),
          formatterPath: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 300,
              description:
                'Exact path only if pinned formatting alone resolves this entire finding.',
            }),
          ),
          problem: Type.String({ minLength: 1, maxLength: 1500 }),
          evidence: Type.String({ minLength: 1, maxLength: 2000 }),
        },
        { additionalProperties: false },
      ),
      { maxItems: 30 },
    ),
    databaseImpact: Type.Boolean(),
    evidence: Type.Array(Type.String({ maxLength: 1000 }), { maxItems: 30 }),
    question: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 1000,
        description:
          'Only when blocked on a human decision: one question answerable within scope. ' +
          'For missing capabilities use hostActions instead.',
      }),
    ),
    hostActions: Type.Optional(
      Type.Array(
        Type.Object({
          capability: hostCapability,
          reason: Type.String({ minLength: 1, maxLength: 1000 }),
        }),
        { maxItems: 8 },
      ),
    ),
  },
  { additionalProperties: false },
)

export class ProviderQuotaError extends Error {
  constructor(
    message: string,
    readonly retryAt: number,
  ) {
    super(message)
  }
}

export const engineeringResultSchema = Type.Object(
  { ...resultSchema.properties, engineeringReview: engineeringReviewSchema },
  { additionalProperties: false },
)

export const implementerResultSchema = Type.Object(
  { ...resultSchema.properties, engineeringReview: Type.Optional(engineeringReviewSchema) },
  { additionalProperties: false },
)

export type WorkerResult = Static<typeof resultSchema> & {
  engineeringReview?: Static<typeof engineeringReviewSchema>
}
export type Role = {
  name: RoleName
  backend: 'pi' | 'claude-cli'
  prompt: string
  model: string
  thinking: WorkerThinking
  skills: string[]
  tools: string[]
  writes: string[]
  mayDelegate: boolean
}

export type CommandResult = {
  argv: string[]
  exitCode: number | null
  output: string
  timedOut: boolean
  aborted: boolean
  truncated: boolean
  durationMs: number

  /** The sandbox profile or launcher could not be started; the command did not run. */
  sandboxStartFailed?: true

  /** Runner used for this attempt. */
  runner?: 'sandbox' | 'host'
}

export type ProjectCheck = {
  id: string
  argv: string[]
  required: boolean
  kind: 'test' | 'database' | 'benchmark' | 'static'
  timeoutMs: number

  /** Host checks run after sandbox checks pass, outside the worker sandbox. Required isolation
   * refuses them; a trusted-local project runs every check as a local command. */
  runner?: 'sandbox' | 'host'
}

export type Project = {
  root: string
  checks: ProjectCheck[]
  instrumentationPaths: string[]
  databasePaths: string[]
  nodeModules?: string

  /** The host's execution decision for this root, frozen at dispatch. Absent means isolated.
   * Commands run under the stricter of this and the host's current decision. */
  execution?: ExecutionPolicy
}

export type VerificationBlocker = 'missing-required-check' | 'host-only-check' | 'sandbox-startup'

export type Receipt = {
  scopedLintOutput?: string
  inheritedLintPaths?: string[]
  snapshot: string
  check: string
  result: CommandResult
} & (
  | { status: 'unavailable'; blocker: VerificationBlocker }
  | { status: 'passed' | 'failed' | 'skipped'; blocker?: never }
)

export type WorkerRequest = {
  checkout?: { pinnedBase: string; head: string; clean: boolean }
  implementerModel?: ImplementerModel
  thinking?: Role['thinking']
  role: WorkerRole
  task: string
  workspace: string
  project: Project
  checkpoint: Checkpoint
  model: string
  outputPath: string
  baseline: Record<string, string>
  originals?: string
  changedFiles?: string[]
  documentsOnly?: boolean
  parentWorkerId?: string
  liveWorkerId?: string
  reviewOf?: string
}

export type ModelRoute = {
  requestedModel: string
  actualModel: string
  fallbackReason?: 'quota-cached' | 'quota-confirmed'
  confirmedAt?: number
  retryAt?: number
}

export type WorkerEvidence = Partial<ModelRoute> & {
  quotaFallbackFrom?: string
  formatterProof?: { path: string; before: string; after: string }[]
  closedReview?: { snapshot: string; model: string; paths: string[] }
  thinking?: string
  liveWorkerId?: string

  /** The execution decision in force when the worker submitted. */
  execution?: ExecutionPolicy
  role: WorkerRole
  snapshot: string
  result: WorkerResult
  commands: CommandResult[]
  turns: number
  model: string
}

export function validateDesign(value: unknown): Design {
  if (!Check(designSchema, value)) {
    throw new Error(
      'Invalid design: provide bounded objective, design, invariants, ' + 'criteria and scope',
    )
  }

  return value
}

/** Read-only reports may complete while identifying required changes in the subject. */
export function completedResult(verdict: WorkerResult['verdict'], readOnlyReport: boolean) {
  return verdict === 'pass' || (readOnlyReport && verdict === 'changes')
}

export function validateResult(value: unknown): WorkerResult {
  if (!Check(resultSchema, value) && !Check(engineeringResultSchema, value)) {
    throw new Error('Invalid worker result')
  }

  if (
    value.question !== undefined &&
    (value.verdict !== 'blocked' || !value.question.trim() || value.hostActions?.length)
  ) {
    throw new Error('A human question must be a decision blocker, not a host action')
  }

  if (value.verdict === 'pass' && value.findings.some((item) => item.severity === 'required')) {
    throw new Error('A passing verdict cannot contain required findings')
  }

  return value
}

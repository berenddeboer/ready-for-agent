import { Runtime, Schema } from "effect"

/**
 * CLI-owned envelope version for finite operator commands.
 *
 * Additive fields on existing documents stay on version 1. A version bump
 * is reserved for removing or renaming fields or changing document shape.
 */
export const CLI_SCHEMA_VERSION = 1 as const

/**
 * Finite operator commands that emit one versioned JSON document.
 * Long-running `start` is intentionally excluded.
 */
export type FiniteCommandName =
  | "add"
  | "candidates"
  | "intake"
  | "retry"
  | "set-model"
  | "status"
  | "sandbox"
  | "skills"

/** Canonical Repository identity shared across finite CLI JSON documents. */
export type CanonicalRepositoryIdentity = {
  readonly id: string
  readonly forge: string
  readonly forgeHost: string
  readonly projectPath: string
}

export type AddSuccessDocument = {
  readonly schemaVersion: typeof CLI_SCHEMA_VERSION
  readonly command: "add"
  readonly repository: CanonicalRepositoryIdentity
  readonly localPath: string
  readonly isBare: boolean
}

export type IntakeCandidateAction = "IMPLEMENT_NOW" | "QUEUE"

export type CandidatesSuccessDocument = {
  readonly schemaVersion: typeof CLI_SCHEMA_VERSION
  readonly command: "candidates"
  readonly repository: CanonicalRepositoryIdentity
  readonly issuesReconciledAt: string | null
  readonly candidates: readonly {
    readonly issueNumber: number
    readonly nativeId: string
    readonly displayId: string
    readonly title: string
    readonly url: string
    readonly action: IntakeCandidateAction
  }[]
}

type IntakeCreatedResult = {
  readonly issueNumber: number
  readonly title: string
  readonly url: string
  readonly action: IntakeCandidateAction
  readonly outcome: "CREATED"
  readonly workItem: {
    readonly id: string
    readonly state: string
    readonly status: string
  }
}

type IntakeFailedResult = {
  readonly issueNumber: number
  readonly title: string
  readonly url: string
  readonly action: IntakeCandidateAction
  readonly outcome: "FAILED"
  readonly error: {
    readonly code: string
    readonly message: string
  }
}

/** Discriminated per-Issue Intake outcome for CLI JSON (CREATED | FAILED). */
export type IntakeIssueResult = IntakeCreatedResult | IntakeFailedResult

export type IntakeSuccessDocument = {
  readonly schemaVersion: typeof CLI_SCHEMA_VERSION
  readonly command: "intake"
  readonly repository: CanonicalRepositoryIdentity
  readonly issuesReconciledAt: string | null
  readonly results: readonly IntakeIssueResult[]
}

type RetryWorkItemRef = {
  readonly id: string
  readonly state: string
  readonly status: string
}

type RetryRetriedResult = {
  readonly issueNumber: number | null
  readonly outcome: "RETRIED"
  readonly workItem: RetryWorkItemRef
}

type RetrySkippedResult = {
  readonly issueNumber: number | null
  readonly outcome: "SKIPPED"
  readonly workItem: RetryWorkItemRef
  readonly reason: {
    readonly code: string
    readonly message: string
  }
}

type RetryFailedResult = {
  readonly issueNumber: number | null
  readonly outcome: "FAILED"
  readonly workItem: RetryWorkItemRef
  readonly error: {
    readonly code: string
    readonly message: string
  }
}

type RetryLimitReachedResult = {
  readonly issueNumber: number | null
  readonly outcome: "LIMIT_REACHED"
  readonly workItem: RetryWorkItemRef
  readonly reason: {
    readonly code: string
    readonly message: string
  }
}

type RetryDeferredResult = {
  readonly issueNumber: number | null
  readonly outcome: "DEFERRED"
  readonly workItem: RetryWorkItemRef
  readonly reason: {
    readonly code: string
    readonly message: string
  }
  readonly retryAt: string
}

/** Discriminated per-item Retry outcome for CLI JSON. */
export type RetryWorkItemResult =
  | RetryRetriedResult
  | RetrySkippedResult
  | RetryFailedResult
  | RetryLimitReachedResult
  | RetryDeferredResult

export type RetrySuccessDocument = {
  readonly schemaVersion: typeof CLI_SCHEMA_VERSION
  readonly command: "retry"
  readonly repository: CanonicalRepositoryIdentity
  readonly results: readonly RetryWorkItemResult[]
}

type SetModelExecutionProfile = {
  readonly buildModel: string
  readonly buildThinkingLevel: string | null
  readonly reviewSameAsBuild: boolean
  readonly reviewModel: string
  readonly reviewThinkingLevel: string | null
}

export type SetModelSuccessDocument = {
  readonly schemaVersion: typeof CLI_SCHEMA_VERSION
  readonly command: "set-model"
  readonly repository: CanonicalRepositoryIdentity
  readonly workItem: {
    readonly id: string
    readonly state: string
    readonly paused: boolean
    readonly executionProfile: SetModelExecutionProfile | null
  }
}

export type StatusLaneId =
  "QUEUE" | "BUILD" | "REVIEW" | "PR" | "ATTENTION" | "MERGED"

type StatusCauseChainLink = {
  readonly name?: string
  readonly code?: string
  readonly message?: string
}

/** Bounded sanitized cause chain from the latest Step Run reason_detail. */
type StatusStepRunReasonDetail = {
  readonly causeChain: readonly StatusCauseChainLink[]
  readonly code?: string
  readonly classification?: string
  readonly providerCode?: string
  readonly provider?: {
    readonly id: string
    readonly label: string
  }
  readonly model?: string
}

/**
 * Harness-owned latest Step Run reason. Null when the Work Item has no
 * Step Run. `detail` is null when no sanitized cause chain was persisted.
 */
export type StatusStepRunReason = {
  readonly code: string | null
  readonly message: string | null
  readonly detail: StatusStepRunReasonDetail | null
  readonly retryAt: string | null
}

export type StatusWorkItemRow = {
  readonly repository: CanonicalRepositoryIdentity
  readonly id: string
  readonly issueNumber: number | null
  readonly issueTitle: string | null
  readonly state: string
  readonly status: string
  readonly statusLabel: string
  readonly statusMessage: string | null
  readonly paused: boolean
  readonly canRetry: boolean
  readonly latestStepRunReason: StatusStepRunReason | null
  readonly pullRequestNumber: number | null
  readonly createdAt: string
  readonly updatedAt: string
  readonly stateReadyAt: string
  readonly postponedUntil: string | null
}

export type StatusLane = {
  readonly id: StatusLaneId
  readonly label: string
  readonly count: number
  readonly workItems: readonly StatusWorkItemRow[]
}

export type StatusCiGate = {
  readonly enabled: boolean
  readonly status: "DISABLED" | "OPEN" | "CLOSED" | "DEGRADED"
  readonly observedAt: string | null
  readonly defaultBranch: string | null
  readonly diagnostic: string | null
  readonly definitions: readonly {
    readonly identity: string
    readonly displayLabel: string
    readonly failureLatched: boolean
    readonly diagnostic: string | null
    readonly htmlUrl: string | null
  }[]
  readonly activeIncident: {
    readonly status: string
    readonly summary: string
  } | null
  readonly latestResolvedIncident: {
    readonly status: string
    readonly summary: string
    readonly recoveryReason: string | null
  } | null
}

export type StatusSuccessDocument = {
  readonly schemaVersion: typeof CLI_SCHEMA_VERSION
  readonly command: "status"
  readonly repository: CanonicalRepositoryIdentity | null
  readonly ciGate: StatusCiGate | null
  readonly lanes: readonly StatusLane[]
}

type CommandErrorBody = {
  readonly code: string
  readonly message: string
}

export type CommandErrorDocument = {
  readonly schemaVersion: typeof CLI_SCHEMA_VERSION
  readonly command: FiniteCommandName
  readonly error: CommandErrorBody
}

/** Compact single-line JSON (no pretty-print whitespace). */
export const encodeCompactJson = (value: unknown): string =>
  JSON.stringify(value)

export const buildAddSuccessDocument = (added: {
  readonly id: string
  readonly forge: string
  readonly forgeHost: string
  readonly projectPath: string
  readonly localPath: string
  readonly isBare: boolean
}): AddSuccessDocument => ({
  schemaVersion: CLI_SCHEMA_VERSION,
  command: "add",
  repository: {
    id: added.id,
    forge: added.forge,
    forgeHost: added.forgeHost,
    projectPath: added.projectPath,
  },
  localPath: added.localPath,
  isBare: added.isBare,
})

export const buildCandidatesSuccessDocument = (input: {
  readonly repository: CanonicalRepositoryIdentity
  readonly issuesReconciledAt: string | null
  readonly candidates: readonly {
    readonly issueNumber: number
    readonly nativeId: string
    readonly displayId: string
    readonly title: string
    readonly url: string
    readonly action: IntakeCandidateAction
  }[]
}): CandidatesSuccessDocument => ({
  schemaVersion: CLI_SCHEMA_VERSION,
  command: "candidates",
  repository: input.repository,
  issuesReconciledAt: input.issuesReconciledAt,
  candidates: input.candidates,
})

export const buildIntakeSuccessDocument = (input: {
  readonly repository: CanonicalRepositoryIdentity
  readonly issuesReconciledAt: string | null
  readonly results: readonly IntakeIssueResult[]
}): IntakeSuccessDocument => ({
  schemaVersion: CLI_SCHEMA_VERSION,
  command: "intake",
  repository: input.repository,
  issuesReconciledAt: input.issuesReconciledAt,
  results: input.results,
})

/** True when any candidate-local failure is present (CLI exits nonzero). */
export const intakeHasFailedResults = (
  results: readonly IntakeIssueResult[],
): boolean => results.some((result) => result.outcome === "FAILED")

export const buildSetModelSuccessDocument = (input: {
  readonly repository: CanonicalRepositoryIdentity
  readonly workItem: SetModelSuccessDocument["workItem"]
}): SetModelSuccessDocument => ({
  schemaVersion: CLI_SCHEMA_VERSION,
  command: "set-model",
  repository: input.repository,
  workItem: input.workItem,
})

export const buildRetrySuccessDocument = (input: {
  readonly repository: CanonicalRepositoryIdentity
  readonly results: readonly RetryWorkItemResult[]
}): RetrySuccessDocument => ({
  schemaVersion: CLI_SCHEMA_VERSION,
  command: "retry",
  repository: input.repository,
  results: input.results,
})

/** True when any per-item Retry failure is present (CLI exits nonzero). */
export const retryHasFailedResults = (
  results: readonly RetryWorkItemResult[],
): boolean =>
  results.some(
    (result) =>
      result.outcome === "FAILED" || result.outcome === "LIMIT_REACHED",
  )

export const toCanonicalRepositoryIdentity = (repository: {
  readonly id: string
  readonly forge: string
  readonly forgeHost: string
  readonly projectPath: string
}): CanonicalRepositoryIdentity => ({
  id: repository.id,
  forge: repository.forge,
  forgeHost: repository.forgeHost,
  projectPath: repository.projectPath,
})

export const buildStatusSuccessDocument = (options: {
  readonly repository: CanonicalRepositoryIdentity | null
  readonly ciGate?: StatusCiGate | null
  readonly lanes: readonly StatusLane[]
}): StatusSuccessDocument => ({
  schemaVersion: CLI_SCHEMA_VERSION,
  command: "status",
  repository: options.repository,
  ciGate: options.ciGate ?? null,
  lanes: options.lanes,
})

export const buildCommandErrorDocument = (options: {
  readonly command: FiniteCommandName
  readonly code: string
  readonly message: string
}): CommandErrorDocument => ({
  schemaVersion: CLI_SCHEMA_VERSION,
  command: options.command,
  error: {
    code: options.code,
    message: options.message,
  },
})

const FiniteCommandNameSchema = Schema.Literals([
  "add",
  "candidates",
  "intake",
  "retry",
  "set-model",
  "status",
  "sandbox",
  "skills",
])

/**
 * Expected finite-command failure. Marked as already reported so
 * `BunRuntime.runMain` does not pretty-print a multi-frame stack after the
 * CLI writes the versioned JSON error document once on stderr.
 */
export class FiniteCommandFailed extends Schema.TaggedError<FiniteCommandFailed>()(
  "FiniteCommandFailed",
  {
    command: FiniteCommandNameSchema,
    code: Schema.String,
    message: Schema.String,
  },
) {
  override readonly [Runtime.errorReported] = false

  get document(): CommandErrorDocument {
    return buildCommandErrorDocument({
      command: this.command,
      code: this.code,
      message: this.message,
    })
  }
}

/** Map LocalGit tagged failures to stable CLI-owned error codes. */
export const localGitErrorCode = (tag: string): string => {
  switch (tag) {
    case "PathNotFound":
      return "PATH_NOT_FOUND"
    case "NotADirectory":
      return "NOT_A_DIRECTORY"
    case "NotAGitRepository":
      return "NOT_A_GIT_REPOSITORY"
    case "NoForgeRemote":
      return "NO_FORGE_REMOTE"
    default:
      return "LOCAL_GIT_ERROR"
  }
}

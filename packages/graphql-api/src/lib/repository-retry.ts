import { Effect, Result, Schema } from "effect"
import {
  type DatabaseError,
  DbService,
  RepositoryNotFoundError,
} from "@ready-for-agent/db-service"
import { evaluateUnfinishedWorkItem } from "@ready-for-agent/lifecycle-model"
import {
  type ActiveStepRunExistsError,
  type AutonomousRetryDeferredError,
  type AutonomousRetryLimitReachedError,
  DEFAULT_AUTONOMOUS_RETRY_LIMIT,
  type RetryNotEligibleError,
  WorkItemLifecycle,
  type WorkItemRecord,
  type WorkItemTerminalError,
  isRetryableFailedWorkItem,
  shouldCompleteParkedAttentionWhenIssueNoLongerRelevant,
} from "@ready-for-agent/work-item-lifecycle"
import { toGraphQLError } from "./to-graphql-error.js"
import { workItemCanAutonomousRetry } from "./work-item-projection.js"

export type RetryWorkItemsSelectorInput = {
  readonly nativeId?: string | null
  readonly workItemId?: string | null
  readonly allRetryable?: boolean | null
}

export type RetryWorkItemsSelector =
  | { readonly kind: "issue"; readonly nativeId: string }
  | { readonly kind: "work-item"; readonly workItemId: string }
  | { readonly kind: "all-retryable" }

export type RetryWorkItemsItemError = {
  readonly code: string
  readonly message: string
}

/** Discriminated Retry result for one Work Item (GraphQL union payload). */
export type RetryWorkItemsItemResult =
  | {
      readonly __typename: "RetryWorkItemsRetried"
      readonly issueNumber: number | null
      readonly workItem: WorkItemRecord
    }
  | {
      readonly __typename: "RetryWorkItemsSkipped"
      readonly issueNumber: number | null
      readonly workItem: WorkItemRecord
      readonly reason: RetryWorkItemsItemError
    }
  | {
      readonly __typename: "RetryWorkItemsFailed"
      readonly issueNumber: number | null
      readonly workItem: WorkItemRecord
      readonly error: RetryWorkItemsItemError
    }
  | {
      readonly __typename: "RetryWorkItemsLimitReached"
      readonly issueNumber: number | null
      readonly workItem: WorkItemRecord
      readonly reason: RetryWorkItemsItemError
    }
  | {
      readonly __typename: "RetryWorkItemsDeferred"
      readonly issueNumber: number | null
      readonly workItem: WorkItemRecord
      readonly reason: RetryWorkItemsItemError
      readonly retryAt: string
    }

export type RetryWorkItemsResult = {
  readonly repository: {
    readonly id: string
    readonly forge: string
    readonly forgeHost: string
    readonly projectPath: string
    readonly issuesReconciledAt: Date | null
  }
  readonly results: readonly RetryWorkItemsItemResult[]
}

export class InvalidRetrySelectorError extends Schema.TaggedError<InvalidRetrySelectorError>()(
  "InvalidRetrySelectorError",
  {
    reason: Schema.String,
    message: Schema.String,
  },
) {}

export class WorkItemNotInRepositoryError extends Schema.TaggedError<WorkItemNotInRepositoryError>()(
  "WorkItemNotInRepositoryError",
  {
    workItemId: Schema.String,
    repositoryId: Schema.String,
  },
) {}

export class NoUnfinishedWorkItemError extends Schema.TaggedError<NoUnfinishedWorkItemError>()(
  "NoUnfinishedWorkItemError",
  {
    repositoryId: Schema.String,
    nativeId: Schema.String,
  },
) {}

const isTagged = (
  error: unknown,
): error is { readonly _tag: string } & Record<string, unknown> =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  typeof (error as { _tag: unknown })._tag === "string"

const compareRetryTargets = (
  left: WorkItemRecord,
  right: WorkItemRecord,
): number => {
  const priority = { ci_repair: 0, spec_validation: 1, issue: 2 }
  const byOrigin = priority[left.origin] - priority[right.origin]
  if (byOrigin !== 0) return byOrigin
  if (left.origin === "issue" && right.origin === "issue") {
    return (
      left.issueNumber - right.issueNumber || left.id.localeCompare(right.id)
    )
  }
  return left.id.localeCompare(right.id)
}

const displayedIssueNumber = (workItem: WorkItemRecord): number | null =>
  workItem.origin === "issue" ? workItem.issueNumber : null

const isUnfinishedWorkItem = (workItem: WorkItemRecord): boolean =>
  evaluateUnfinishedWorkItem({
    id: workItem.id,
    state: workItem.state,
    canRetry: isRetryableFailedWorkItem(workItem),
  })._tag === "match"

export const parseRetryWorkItemsSelector = (
  input: RetryWorkItemsSelectorInput,
): RetryWorkItemsSelector | InvalidRetrySelectorError => {
  const nativeId =
    typeof input.nativeId === "string" ? input.nativeId.trim() : ""
  const workItemId =
    typeof input.workItemId === "string" ? input.workItemId.trim() : ""
  const hasIssue = nativeId.length > 0
  const hasWorkItem = workItemId.length > 0
  const hasAllRetryable = input.allRetryable === true
  const selectedCount =
    Number(hasIssue) + Number(hasWorkItem) + Number(hasAllRetryable)

  if (selectedCount !== 1) {
    return new InvalidRetrySelectorError({
      reason: "exactly_one_selector",
      message:
        "Exactly one of nativeId, workItemId, or allRetryable=true is required",
    })
  }

  if (hasIssue) {
    return { kind: "issue", nativeId }
  }

  if (hasWorkItem) {
    return { kind: "work-item", workItemId }
  }

  return { kind: "all-retryable" }
}

export const snapshotRetryTargets = (input: {
  readonly selector: RetryWorkItemsSelector
  readonly repositoryId: string
  readonly workItems: readonly WorkItemRecord[]
  readonly relevantIssueNumbers?: ReadonlySet<number>
}):
  | readonly WorkItemRecord[]
  | WorkItemNotInRepositoryError
  | NoUnfinishedWorkItemError => {
  const selector = input.selector
  switch (selector.kind) {
    case "all-retryable":
      return input.workItems
        .filter((workItem) => {
          if (!workItemCanAutonomousRetry(workItem)) {
            return false
          }
          const relevantIssueNumbers = input.relevantIssueNumbers
          if (relevantIssueNumbers === undefined) {
            return true
          }
          if (workItem.origin !== "issue") {
            return true
          }
          const latest = workItem.stepRuns.at(-1)
          return !shouldCompleteParkedAttentionWhenIssueNoLongerRelevant({
            state: workItem.state,
            paused: workItem.paused,
            waitingForBlockers: workItem.waitingForBlockers,
            waitingForCiRepair: workItem.waitingForCiRepair,
            waitingSince: workItem.waitingSince,
            pullRequestNumber: workItem.pullRequestNumber,
            failureCode: workItem.failureCode,
            latestStatus: latest?.status,
            hasActiveStepRun: workItem.stepRuns.some(
              (stepRun) =>
                stepRun.status === "queued" || stepRun.status === "running",
            ),
            issueNumber: workItem.issueNumber,
            issueNativeId: workItem.issueSource.nativeId,
            origin: workItem.origin,
            issues: [...relevantIssueNumbers].map((issueNumber) => ({
              issueNumber,
              state: "OPEN",
            })),
          })
        })
        .slice()
        .sort(compareRetryTargets)
    case "work-item": {
      const workItem = input.workItems.find(
        (candidate) => candidate.id === selector.workItemId,
      )
      if (workItem === undefined) {
        // Presence is resolved by getWorkItem; this path is a repo mismatch
        // when the Work Item exists elsewhere, or a missing row after load.
        return new WorkItemNotInRepositoryError({
          workItemId: selector.workItemId,
          repositoryId: input.repositoryId,
        })
      }
      if (workItem.repositoryId !== input.repositoryId) {
        return new WorkItemNotInRepositoryError({
          workItemId: workItem.id,
          repositoryId: input.repositoryId,
        })
      }
      return [workItem]
    }
    case "issue": {
      const unfinished = input.workItems
        .filter(
          (workItem) =>
            workItem.origin === "issue" &&
            workItem.issueSource.nativeId === selector.nativeId &&
            isUnfinishedWorkItem(workItem),
        )
        .slice()
        .sort(
          (left, right) =>
            right.createdAt.getTime() - left.createdAt.getTime() ||
            right.id.localeCompare(left.id),
        )
      const current = unfinished[0]
      if (current === undefined) {
        return new NoUnfinishedWorkItemError({
          repositoryId: input.repositoryId,
          nativeId: selector.nativeId,
        })
      }
      return [current]
    }
    default: {
      const _exhaustive: never = selector
      return _exhaustive
    }
  }
}

type ItemLocalRetryTag =
  | "RetryNotEligibleError"
  | "WorkItemTerminalError"
  | "ActiveStepRunExistsError"
  | "WorkItemNotFoundError"
  | "AutonomousRetryLimitReachedError"
  | "AutonomousRetryDeferredError"

/**
 * Per-item Retry races continue the sequence. Infrastructure and unexpected
 * defects remain operation-level and stop processing.
 */
export const isItemLocalRetryError = (
  error: unknown,
): error is
  | RetryNotEligibleError
  | WorkItemTerminalError
  | ActiveStepRunExistsError
  | AutonomousRetryLimitReachedError
  | AutonomousRetryDeferredError
  | { readonly _tag: "WorkItemNotFoundError" } => {
  if (!isTagged(error)) {
    return false
  }
  switch (error._tag as ItemLocalRetryTag | string) {
    case "RetryNotEligibleError":
    case "WorkItemTerminalError":
    case "ActiveStepRunExistsError":
    case "WorkItemNotFoundError":
    case "AutonomousRetryLimitReachedError":
    case "AutonomousRetryDeferredError":
      return true
    default:
      return false
  }
}

export const toRetryItemError = (error: unknown): RetryWorkItemsItemError => {
  const graphQlError = toGraphQLError(error)
  const code =
    typeof graphQlError.extensions?.code === "string"
      ? graphQlError.extensions.code
      : "INTERNAL_SERVER_ERROR"
  return {
    code,
    message: graphQlError.message,
  }
}

const isSkippedRetryError = (error: unknown): boolean => {
  if (!isTagged(error)) {
    return false
  }
  return (
    error._tag === "RetryNotEligibleError" ||
    error._tag === "WorkItemTerminalError"
  )
}

/**
 * Synchronous best-effort Repository Retry:
 * 1. Resolve Repository
 * 2. Validate exactly one selector
 * 3. Snapshot accepted targets (canRetry, unfinished Issue WI, or one WI)
 * 4. Empty --all-retryable → successful no-op
 * 5. Sequential ordinary Work Item Retry
 *
 * Ineligible races and concurrent active-run conflicts become result data;
 * infrastructure and unexpected defects fail the Effect.
 */
export const parseMaxAutonomousRetries = (
  value: number | null | undefined,
): number | InvalidRetrySelectorError => {
  if (value === null || value === undefined) {
    return DEFAULT_AUTONOMOUS_RETRY_LIMIT
  }
  if (!Number.isInteger(value) || value < 0) {
    return new InvalidRetrySelectorError({
      reason: "invalid_max_autonomous_retries",
      message: "maxAutonomousRetries must be a non-negative integer",
    })
  }
  return value
}

export const retryWorkItems = (
  repositoryId: string,
  selectorInput: RetryWorkItemsSelectorInput,
  maxAutonomousRetriesInput?: number | null,
): Effect.Effect<
  RetryWorkItemsResult,
  | RepositoryNotFoundError
  | InvalidRetrySelectorError
  | WorkItemNotInRepositoryError
  | NoUnfinishedWorkItemError
  | DatabaseError
  | unknown,
  DbService | WorkItemLifecycle
> =>
  Effect.gen(function* () {
    const db = yield* DbService
    const lifecycle = yield* WorkItemLifecycle

    const repositories = yield* db.listRepositories
    const repository = repositories.find(({ id }) => id === repositoryId)
    if (repository === undefined) {
      return yield* new RepositoryNotFoundError({ repositoryId })
    }

    const selector = parseRetryWorkItemsSelector(selectorInput)
    if (selector instanceof InvalidRetrySelectorError) {
      return yield* selector
    }

    const maxAutonomousRetries = parseMaxAutonomousRetries(
      maxAutonomousRetriesInput,
    )
    if (maxAutonomousRetries instanceof InvalidRetrySelectorError) {
      return yield* maxAutonomousRetries
    }

    const workItems =
      selector.kind === "work-item"
        ? yield* lifecycle
            .getWorkItem(selector.workItemId)
            .pipe(Effect.map((workItem) => [workItem] as const))
        : selector.kind === "issue"
          ? yield* lifecycle.listWorkItemsForIssue(
              repository.id,
              selector.nativeId,
            )
          : yield* lifecycle.listWorkItemsForRepository(repository.id)

    const issues =
      selector.kind === "all-retryable"
        ? yield* db.listIssues(repository.id, { includeBacklog: true })
        : []
    const snapshot = snapshotRetryTargets({
      selector,
      repositoryId: repository.id,
      workItems,
      relevantIssueNumbers:
        selector.kind === "all-retryable"
          ? new Set(
              issues
                .filter((issue) => issue.state === "OPEN")
                .map((issue) => issue.issueNumber),
            )
          : undefined,
    })
    if (
      snapshot instanceof WorkItemNotInRepositoryError ||
      snapshot instanceof NoUnfinishedWorkItemError
    ) {
      return yield* snapshot
    }

    if (snapshot.length === 0) {
      return {
        repository,
        results: [],
      }
    }

    const results: RetryWorkItemsItemResult[] = []

    const retryOptions =
      selector.kind === "all-retryable"
        ? { autonomous: { maxRetries: maxAutonomousRetries } }
        : undefined

    for (const target of snapshot) {
      const outcome = yield* Effect.result(
        lifecycle.retry(target.id, retryOptions),
      )
      if (Result.isSuccess(outcome)) {
        results.push({
          __typename: "RetryWorkItemsRetried",
          issueNumber: displayedIssueNumber(outcome.success),
          workItem: outcome.success,
        })
        continue
      }

      const failure = outcome.failure
      if (isItemLocalRetryError(failure)) {
        if (
          isTagged(failure) &&
          failure._tag === "AutonomousRetryLimitReachedError"
        ) {
          results.push({
            __typename: "RetryWorkItemsLimitReached",
            issueNumber: displayedIssueNumber(target),
            workItem: target,
            reason: {
              code: "LIMIT_REACHED",
              message: `Autonomous Retry Budget exhausted (${String(failure.used)}/${String(failure.max)}) for Work Item ${target.id}`,
            },
          })
          continue
        }
        if (
          isTagged(failure) &&
          failure._tag === "AutonomousRetryDeferredError" &&
          typeof failure.retryAt === "number" &&
          Number.isFinite(failure.retryAt)
        ) {
          const retryAt = new Date(failure.retryAt).toISOString()
          results.push({
            __typename: "RetryWorkItemsDeferred",
            issueNumber: displayedIssueNumber(target),
            workItem: target,
            reason: {
              code: "DEFERRED",
              message: `Provider hold until ${retryAt}`,
            },
            retryAt,
          })
          continue
        }
        const mapped = toRetryItemError(failure)
        if (isSkippedRetryError(failure)) {
          results.push({
            __typename: "RetryWorkItemsSkipped",
            issueNumber: displayedIssueNumber(target),
            workItem: target,
            reason: mapped,
          })
          continue
        }
        results.push({
          __typename: "RetryWorkItemsFailed",
          issueNumber: displayedIssueNumber(target),
          workItem: target,
          error: mapped,
        })
        continue
      }

      const operationFailure: unknown = failure
      return yield* Effect.fail(operationFailure)
    }

    return {
      repository,
      results,
    }
  })

import type { IssueTracker } from "./generated/forge.js"
import {
  type LifecyclePredicateName,
  matchesLifecyclePredicateExpression,
} from "./generated/predicate-expressions.js"
import {
  TERMINAL_WORK_ITEM_STATES,
  type TerminalWorkItemState,
  type WorkItemState,
} from "./generated/work-item-state.js"
import {
  type ForgeRelevancePolicy,
  type HierarchyObservationPolicy,
  type OpenDraftClosingPullRequestPolicy,
  relevancePolicyForIssueTracker,
} from "./relevance-policy.js"

export interface IssuePredicateShape {
  readonly isCurrentIssue: boolean
  readonly state: string
  readonly hasChildren: boolean
  readonly blockedBy: readonly unknown[]
}

export interface WorkItemPredicateShape {
  readonly id?: string
  readonly state: WorkItemState
  readonly canRetry: boolean
}

export interface RelevantIssuePredicateShape {
  readonly state: string
  readonly author: string | null
  readonly parent: {
    readonly state: string
    readonly isReadyLabeled: boolean
  } | null
  readonly hasChildren: boolean
  readonly hierarchySupported: boolean
  readonly closingPullRequests: readonly ClosingPullRequestPredicateShape[]
}

export interface ClosingPullRequestPredicateShape {
  readonly number: number
  readonly repository: string
  readonly state: "OPEN" | "MERGED" | "CLOSED"
  readonly isDraft: boolean
  readonly sourceBranch?: string | null
  readonly sourceRepository?: string | null
}

export interface PendingSelfOwnership {
  readonly branch: string
  readonly sourceRepository: string
}

export interface RelevantIssuePredicateContext extends ForgeRelevancePolicy {
  readonly repositoryName: string
  readonly workItemPullRequestNumbers: ReadonlySet<number>
  readonly pendingSelfOwnership?: readonly PendingSelfOwnership[]
  readonly authorScope:
    | { readonly includeAll: true }
    | { readonly includeAll: false; readonly operatorLogin: string }
}

export type RelevantIssuePredicateContextInput = Omit<
  RelevantIssuePredicateContext,
  keyof ForgeRelevancePolicy
> & {
  readonly issueTracker: IssueTracker
}

/**
 * Resolve current-tracker policy facts and assemble the relevance context.
 * Callers pass the configured Issue Tracker; decision functions never see
 * the name.
 */
export const relevantIssuePredicateContext = ({
  issueTracker,
  ...rest
}: RelevantIssuePredicateContextInput): RelevantIssuePredicateContext => ({
  ...relevancePolicyForIssueTracker(issueTracker),
  ...rest,
})

export type ClosingPullRequestClassificationKind =
  "exact_owned" | "pending_self" | "competing" | "deferred"

export interface ClassifiedClosingPullRequest {
  readonly number: number
  readonly repository: string
  readonly kind: ClosingPullRequestClassificationKind
}

export interface ClosingPullRequestClassification {
  readonly active: readonly ClassifiedClosingPullRequest[]
  readonly exactOwned: readonly ClassifiedClosingPullRequest[]
  readonly pendingSelf: readonly ClassifiedClosingPullRequest[]
  readonly competing: readonly ClassifiedClosingPullRequest[]
  readonly deferred: readonly ClassifiedClosingPullRequest[]
  readonly satisfiesClosingPullRequestCondition: boolean
}

export type LifecyclePredicateFailure =
  | { readonly _tag: "issue_missing" }
  | { readonly _tag: "issue_not_open"; readonly state: string }
  | { readonly _tag: "issue_not_leaf" }
  | { readonly _tag: "issue_blocked"; readonly blockerCount: number }
  | {
      readonly _tag: "unfinished_work_item_exists"
      readonly workItemId: string | null
    }
  | {
      readonly _tag: "work_item_finished"
      readonly state: "complete" | "failed" | "abandoned"
    }
  | { readonly _tag: "issue_hierarchy_unsupported" }
  | {
      readonly _tag: "issue_parent_not_open"
      readonly state: string
    }
  | { readonly _tag: "issue_parent_not_ready" }
  | { readonly _tag: "issue_closing_pull_request_unowned" }
  | { readonly _tag: "issue_author_not_in_scope" }

export interface LifecyclePredicateMatch {
  readonly _tag: "match"
}

export type LifecyclePredicateResult<
  Failure extends LifecyclePredicateFailure = LifecyclePredicateFailure,
> = LifecyclePredicateMatch | Failure

export type LeafIssueFailure =
  | Extract<LifecyclePredicateFailure, { readonly _tag: "issue_missing" }>
  | Extract<LifecyclePredicateFailure, { readonly _tag: "issue_not_leaf" }>

export type ImplementableIssueFailure =
  | LeafIssueFailure
  | Extract<LifecyclePredicateFailure, { readonly _tag: "issue_not_open" }>
  | Extract<LifecyclePredicateFailure, { readonly _tag: "issue_blocked" }>

export type ActionableIssueFailure =
  | ImplementableIssueFailure
  | Extract<
      LifecyclePredicateFailure,
      { readonly _tag: "unfinished_work_item_exists" }
    >

export type UnfinishedWorkItemFailure = Extract<
  LifecyclePredicateFailure,
  { readonly _tag: "work_item_finished" }
>

export type RelevantIssueFailure = Exclude<
  LifecyclePredicateFailure,
  Extract<
    LifecyclePredicateFailure,
    {
      readonly _tag:
        | "issue_not_leaf"
        | "issue_blocked"
        | "unfinished_work_item_exists"
        | "work_item_finished"
    }
  >
>

const MATCH: LifecyclePredicateMatch = { _tag: "match" }

const matchesExpression = (
  name: LifecyclePredicateName,
  classes: readonly string[],
  properties: Readonly<Record<string, string | number | boolean>>,
): boolean =>
  matchesLifecyclePredicateExpression(name, {
    classes: new Set(classes),
    properties,
  })

export const evaluateLeafIssue = (
  issue: Pick<IssuePredicateShape, "hasChildren"> | null | undefined,
): LifecyclePredicateResult<LeafIssueFailure> => {
  if (issue == null) {
    return { _tag: "issue_missing" }
  }
  if (
    matchesExpression("LeafIssue", ["Issue"], {
      hasChildren: issue.hasChildren,
    })
  ) {
    return MATCH
  }
  return { _tag: "issue_not_leaf" }
}

export const evaluateImplementableIssue = (
  issue: IssuePredicateShape | null | undefined,
): LifecyclePredicateResult<ImplementableIssueFailure> => {
  if (issue == null) {
    return { _tag: "issue_missing" }
  }
  if (!issue.isCurrentIssue) {
    return { _tag: "issue_missing" }
  }
  if (
    matchesExpression("ImplementableIssue", ["Issue"], {
      isCurrentIssue: issue.isCurrentIssue,
      isOpenIssue: issue.state === "OPEN",
      hasChildren: issue.hasChildren,
      listedBlockerCount: issue.blockedBy.length,
    })
  ) {
    return MATCH
  }
  if (issue.state !== "OPEN") {
    return { _tag: "issue_not_open", state: issue.state }
  }

  const leaf = evaluateLeafIssue(issue)
  if (leaf._tag !== "match") {
    return leaf
  }

  if (issue.blockedBy.length > 0) {
    return {
      _tag: "issue_blocked",
      blockerCount: issue.blockedBy.length,
    }
  }
  throw new Error("Implementable Issue expression rejected valid facts")
}

export const evaluateUnfinishedWorkItem = (
  workItem: WorkItemPredicateShape,
): LifecyclePredicateResult<UnfinishedWorkItemFailure> => {
  if (
    matchesExpression("UnfinishedWorkItem", ["WorkItem"], {
      currentState: workItem.state,
      canRetry: workItem.canRetry,
    })
  ) {
    return MATCH
  }
  switch (workItem.state) {
    case "complete":
    case "failed":
    case "abandoned":
      return { _tag: "work_item_finished", state: workItem.state }
    default:
      return MATCH
  }
}

export const isTerminalWorkItemState = (
  state: WorkItemState,
): state is TerminalWorkItemState =>
  (TERMINAL_WORK_ITEM_STATES as readonly WorkItemState[]).includes(state)

/**
 * Work Items already in `complete` — the terminal, successfully-completed
 * state — among the given Work Items for one Issue.
 *
 * This is a sibling check to {@link evaluateUnfinishedWorkItem}, kept
 * independent of Issue-level facts on purpose: Intake Candidate
 * classification must veto an Issue whose Work Item already shipped even
 * when the forge Issue's own state or label still looks startable (for
 * example, a forge close that silently failed or lagged behind the
 * harness's own completion record).
 *
 * Named `shippedWorkItems` (rather than `completedWorkItems`) to avoid
 * colliding with the unrelated GraphQL `Query.completedWorkItems` field,
 * which paginates historical Complete/Abandoned Work Items across every
 * Repository for the Jobs UI.
 */
export const shippedWorkItems = (
  workItems: readonly WorkItemPredicateShape[],
): readonly WorkItemPredicateShape[] =>
  workItems.filter((workItem) => workItem.state === "complete")

export const evaluateActionableIssue = (
  issue: IssuePredicateShape | null | undefined,
  workItems: readonly WorkItemPredicateShape[],
): LifecyclePredicateResult<ActionableIssueFailure> => {
  const implementable = evaluateImplementableIssue(issue)
  if (implementable._tag !== "match") {
    return implementable
  }

  const unfinishedWorkItems = workItems.filter(
    (workItem) => evaluateUnfinishedWorkItem(workItem)._tag === "match",
  )
  if (
    issue !== null &&
    issue !== undefined &&
    matchesExpression("ActionableIssue", ["Issue"], {
      isCurrentIssue: issue.isCurrentIssue,
      isOpenIssue: issue.state === "OPEN",
      hasChildren: issue.hasChildren,
      listedBlockerCount: issue.blockedBy.length,
      unfinishedWorkItemCount: unfinishedWorkItems.length,
    })
  ) {
    return MATCH
  }
  const unfinished = unfinishedWorkItems[0]
  if (unfinished !== undefined) {
    return {
      _tag: "unfinished_work_item_exists",
      workItemId: unfinished.id ?? null,
    }
  }
  throw new Error("Actionable Issue expression rejected valid facts")
}

const openDraftClosingPullRequestIsActive = (
  policy: OpenDraftClosingPullRequestPolicy,
): boolean => {
  switch (policy.kind) {
    case "active":
      return true
    case "inactive":
      return false
    default: {
      const _exhaustive: never = policy
      return _exhaustive
    }
  }
}

const activeClosingPullRequest = (
  pullRequest: ClosingPullRequestPredicateShape,
  openDraftClosingPullRequest: OpenDraftClosingPullRequestPolicy,
  issueState: string,
): boolean => {
  if (pullRequest.state === "OPEN") {
    return (
      openDraftClosingPullRequestIsActive(openDraftClosingPullRequest) ||
      !pullRequest.isDraft
    )
  }
  return pullRequest.state === "MERGED" && issueState !== "OPEN"
}

const sameIdentity = (left: string, right: string): boolean =>
  left.toLowerCase() === right.toLowerCase()

const sourceIdentity = (
  pullRequest: ClosingPullRequestPredicateShape,
): { readonly branch: string; readonly repository: string } | null => {
  const branch = pullRequest.sourceBranch?.trim() ?? ""
  const repository = pullRequest.sourceRepository?.trim() ?? ""
  if (branch === "" || repository === "") {
    return null
  }
  return { branch, repository }
}

const classifyActiveClosingPullRequest = (
  pullRequest: ClosingPullRequestPredicateShape,
  context: RelevantIssuePredicateContext,
): ClassifiedClosingPullRequest => {
  if (
    pullRequest.repository.toLowerCase() === context.repositoryName &&
    context.workItemPullRequestNumbers.has(pullRequest.number)
  ) {
    return {
      number: pullRequest.number,
      repository: pullRequest.repository,
      kind: "exact_owned",
    }
  }

  const pending = context.pendingSelfOwnership ?? []
  if (pending.length > 0) {
    const source = sourceIdentity(pullRequest)
    if (source === null) {
      return {
        number: pullRequest.number,
        repository: pullRequest.repository,
        kind: "deferred",
      }
    }
    const isPendingSelf = pending.some(
      (candidate) =>
        candidate.branch === source.branch &&
        sameIdentity(candidate.sourceRepository, source.repository),
    )
    return {
      number: pullRequest.number,
      repository: pullRequest.repository,
      kind: isPendingSelf ? "pending_self" : "competing",
    }
  }

  return {
    number: pullRequest.number,
    repository: pullRequest.repository,
    kind: "competing",
  }
}

export const classifyActiveClosingPullRequests = (
  issue: Pick<RelevantIssuePredicateShape, "state" | "closingPullRequests">,
  context: RelevantIssuePredicateContext,
): ClosingPullRequestClassification => {
  const active = issue.closingPullRequests
    .filter((pullRequest) =>
      activeClosingPullRequest(
        pullRequest,
        context.openDraftClosingPullRequest,
        issue.state,
      ),
    )
    .map((pullRequest) =>
      classifyActiveClosingPullRequest(pullRequest, context),
    )
  const exactOwned = active.filter((item) => item.kind === "exact_owned")
  const pendingSelf = active.filter((item) => item.kind === "pending_self")
  const competing = active.filter((item) => item.kind === "competing")
  const deferred = active.filter((item) => item.kind === "deferred")
  return {
    active,
    exactOwned,
    pendingSelf,
    competing,
    deferred,
    satisfiesClosingPullRequestCondition:
      active.length === 0 ||
      exactOwned.length > 0 ||
      pendingSelf.length > 0 ||
      deferred.length > 0,
  }
}

/**
 * A competing pull request does not stop a Work Item in these states. Issue
 * discovery uses the same list to decide which closed Issues to still read.
 */
export const COMPETING_PULL_REQUEST_EXEMPT_STATES: readonly WorkItemState[] = [
  ...TERMINAL_WORK_ITEM_STATES,
  "local_cleanup",
]

export const competingPullRequestIdentity = (
  pullRequest: Pick<ClassifiedClosingPullRequest, "repository" | "number">,
): string => `${pullRequest.repository}#${pullRequest.number}`

export interface CompetingIssueClosingPullRequestObservation {
  readonly issueNumber: number
  readonly identities: readonly {
    readonly repository: string
    readonly number: number
  }[]
}

export const formatCompetingIssueClosingPullRequestMessage = (
  identities: readonly string[],
): string => {
  const unique = [...new Set(identities)].sort((left, right) =>
    left.localeCompare(right),
  )
  if (unique.length === 0) {
    return "Open Issue-closing PR is not owned by this Work Item. Autonomous work stopped; review that PR, then Reset this Work Item to discard the local attempt."
  }
  if (unique.length === 1) {
    return `Open Issue-closing PR ${unique[0]} is not owned by this Work Item. Autonomous work stopped; review that PR, then Reset this Work Item to discard the local attempt.`
  }
  return `Open Issue-closing PRs ${unique.join(", ")} are not owned by this Work Item. Autonomous work stopped; review those PRs, then Reset this Work Item to discard the local attempt.`
}

const unsupportedHierarchyFailure = (): RelevantIssueFailure => ({
  _tag: "issue_hierarchy_unsupported",
})

const evaluateExpectedUnsupportedHierarchy = (
  issue: RelevantIssuePredicateShape,
): RelevantIssueFailure | undefined => {
  if (issue.state !== "OPEN") {
    return { _tag: "issue_not_open", state: issue.state }
  }
  if (issue.parent !== null || issue.hasChildren) {
    return unsupportedHierarchyFailure()
  }
  return undefined
}

const evaluateSupportedHierarchy = (
  issue: RelevantIssuePredicateShape,
): RelevantIssueFailure | undefined => {
  if (issue.parent === null) {
    if (issue.state !== "OPEN") {
      return { _tag: "issue_not_open", state: issue.state }
    }
    return undefined
  }
  if (issue.parent.state !== "OPEN") {
    return {
      _tag: "issue_parent_not_open",
      state: issue.parent.state,
    }
  }
  if (!issue.parent.isReadyLabeled) {
    return { _tag: "issue_parent_not_ready" }
  }
  return undefined
}

const evaluateHierarchyObservation = (
  issue: RelevantIssuePredicateShape,
  policy: HierarchyObservationPolicy,
): RelevantIssueFailure | undefined => {
  if (issue.hierarchySupported) {
    return evaluateSupportedHierarchy(issue)
  }
  switch (policy.kind) {
    case "expected_unsupported":
      return evaluateExpectedUnsupportedHierarchy(issue)
    case "required":
      return unsupportedHierarchyFailure()
    default: {
      const _exhaustive: never = policy
      return _exhaustive
    }
  }
}

export const evaluateRelevantIssue = (
  issue: RelevantIssuePredicateShape | null | undefined,
  context: RelevantIssuePredicateContext,
): LifecyclePredicateResult<RelevantIssueFailure> => {
  if (issue == null) {
    return { _tag: "issue_missing" }
  }

  const hierarchyFailure = evaluateHierarchyObservation(
    issue,
    context.hierarchyObservation,
  )

  const classification = classifyActiveClosingPullRequests(issue, context)
  const satisfiesClosingPullRequestCondition =
    classification.satisfiesClosingPullRequestCondition
  const isIssueAuthorIncluded =
    context.authorScope.includeAll ||
    (issue.author !== null &&
      issue.author.toLowerCase() ===
        context.authorScope.operatorLogin.toLowerCase())

  if (
    matchesExpression("RelevantIssue", ["ReadyLabeledIssue"], {
      isInSupportedIssueHierarchy: hierarchyFailure === undefined,
      satisfiesClosingPullRequestCondition,
      isIssueAuthorIncluded,
    })
  ) {
    return MATCH
  }
  if (hierarchyFailure !== undefined) {
    return hierarchyFailure
  }
  if (
    classification.active.length > 0 &&
    !satisfiesClosingPullRequestCondition
  ) {
    return { _tag: "issue_closing_pull_request_unowned" }
  }

  if (!isIssueAuthorIncluded) {
    return { _tag: "issue_author_not_in_scope" }
  }

  throw new Error("Relevant Issue expression rejected valid facts")
}

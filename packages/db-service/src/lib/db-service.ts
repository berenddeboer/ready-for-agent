import {
  Clock,
  Context,
  Effect,
  Layer,
  Option,
  PubSub,
  Queue,
  Schema,
  Stream,
} from "effect"
import { SqlClient } from "effect/sql"
import type { SqlError } from "effect/sql/SqlError"
import { ulid } from "ulidx"
import { isSelectableAgentBackendId } from "@ready-for-agent/agent-backend"
import {
  COMPETING_PULL_REQUEST_EXEMPT_STATES,
  isForge,
  isIssueTracker,
  persistedIssueIdentity,
} from "@ready-for-agent/lifecycle-model"
import {
  AgentBackendChangeBlockedError,
  DatabaseError,
  GuaranteedMinAgentTurnsExceedsCapError,
  InvalidConfigInputError,
  InvalidIssueInputError,
  InvalidRepositoryInputError,
  InvalidRepositorySettingsError,
  LocalPathInUseError,
  RepositoryAlreadyExistsError,
  RepositoryHasRunningStepError,
  RepositoryIdentityChangeBlockedError,
  RepositoryNotFoundError,
  StaleCiGateSelectionError,
} from "./errors.js"
import { repositorySubscriptions } from "./repository-subscriptions.js"
import {
  type AddRepositoryInput,
  type BackendModelPrefs,
  type CiFailureIncidentDefinitionRecord,
  CiFailureIncidentDefinitionSqlRow,
  type CiFailureIncidentRecord,
  CiFailureIncidentSqlRow,
  CiGateDefinitionObservationSqlRow,
  type CiGateDefinitionRecord,
  CiGateDefinitionSqlRow,
  type CiGateSnapshotRecord,
  CiGateStateSqlRow,
  type CiRepairAuthorizationRecord,
  CiRepairAuthorizationSqlRow,
  type CommitCiGateSnapshotInput,
  ConfigRecord,
  ConfigSqlRow,
  GuaranteedMinSumSqlRow,
  type IssueDependency,
  IssueDependencySqlRow,
  IssueRecord,
  IssueSqlRow,
  IssueTracker,
  LinearTeamWorkflowSelection,
  type ProviderRecoveryEpisodeRecord,
  ProviderRecoveryEpisodeSqlRow,
  RemoteExecution,
  RepositoryId,
  RepositoryRecord,
  RepositorySettingsConfigSqlRow,
  RepositorySettingsSqlRow,
  RepositorySqlRow,
  RunningStepSqlRow,
  type StoreIssueInput,
  UnfinishedCreatePrWorkItem,
  UnfinishedCreatePrWorkItemSqlRow,
  type UpdateConfigInput,
  type UpdateRepositorySettingsInput,
  WorkItemPullRequest,
  WorkItemPullRequestSqlRow,
  defaultIssueTrackerForForge,
  emptyBackendModelPrefs,
} from "./types.js"

type BackendModelPrefsMap = Record<string, BackendModelPrefs>

const parseBackendModelPrefsMap = (raw: string): BackendModelPrefsMap => {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return {}
    }
    const out: BackendModelPrefsMap = {}
    for (const [backendId, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        continue
      }
      const entry = value as Record<string, unknown>
      const asOptionalString = (field: unknown): string | null =>
        typeof field === "string" && field.trim().length > 0
          ? field.trim()
          : null
      out[backendId] = {
        defaultModel: asOptionalString(entry.defaultModel),
        defaultThinkingLevel: asOptionalString(entry.defaultThinkingLevel),
        reviewModel: asOptionalString(entry.reviewModel),
        reviewThinkingLevel: asOptionalString(entry.reviewThinkingLevel),
      }
    }
    return out
  } catch {
    return {}
  }
}

const serializeBackendModelPrefsMap = (map: BackendModelPrefsMap): string =>
  JSON.stringify(map)

const prefsForBackend = (
  map: BackendModelPrefsMap,
  backendId: string,
): BackendModelPrefs => map[backendId] ?? emptyBackendModelPrefs()

const formatSqlError = (error: SqlError): string => {
  const parts: string[] = [error.message]

  let current: unknown = error.cause
  while (current) {
    if (current instanceof Error) {
      parts.push(current.message)
      current = current.cause
    } else if (typeof current === "object" && current !== null) {
      const obj = current as Record<string, unknown>
      if ("message" in obj && typeof obj["message"] === "string") {
        parts.push(obj["message"])
      }
      current = "cause" in obj ? obj["cause"] : undefined
    } else if (typeof current === "string") {
      parts.push(current)
      break
    } else {
      break
    }
  }

  return parts.join(" -> ")
}

const isUniqueConstraint = (error: SqlError): boolean => {
  const message = formatSqlError(error).toLowerCase()
  return (
    message.includes("unique") ||
    message.includes("constraint") ||
    message.includes("sqlite_constraint")
  )
}

const trimRequired = (
  value: string,
  field: "forgeHost" | "projectPath" | "localPath",
): Effect.Effect<string, InvalidRepositoryInputError> => {
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    return Effect.fail(
      new InvalidRepositoryInputError({
        field,
        message: `${field} cannot be empty`,
      }),
    )
  }
  return Effect.succeed(trimmed)
}

const normalizeOptionalSetting = (
  value: string | null,
): Effect.Effect<string | null, InvalidRepositorySettingsError> => {
  if (value === null) {
    return Effect.succeed(null)
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    return Effect.succeed(null)
  }
  return Effect.succeed(trimmed)
}

const normalizeRequiredRepositorySetting = (
  value: string,
  field: "forgeHost" | "projectPath",
): Effect.Effect<string, InvalidRepositorySettingsError> => {
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    return Effect.fail(
      new InvalidRepositorySettingsError({
        field,
        message: `${field} cannot be empty`,
      }),
    )
  }
  return Effect.succeed(field === "forgeHost" ? trimmed.toLowerCase() : trimmed)
}

const normalizeOptionalConfigSetting = (
  value: string | null,
): Effect.Effect<string | null, InvalidConfigInputError> => {
  if (value === null) {
    return Effect.succeed(null)
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    return Effect.succeed(null)
  }
  return Effect.succeed(trimmed)
}

/**
 * Unfinished Work Items include Needs Human, paused, and Waiting for Worker
 * Slot. Terminal complete/failed/abandoned do not.
 */
const isUnfinishedStateSql = (column = "state") =>
  `${column} NOT IN ('complete', 'failed', 'abandoned')`

/**
 * Backend-change gates count only unfinished ordinary Work Items. An Explicit
 * Work Item Execution Profile is immutable, so those Work Items do not block
 * Repository or Harness default backend changes.
 */
const isSettingsResolvedUnfinishedSql = (tableAlias?: string) => {
  const stateColumn = tableAlias === undefined ? "state" : `${tableAlias}.state`
  const profileColumn =
    tableAlias === undefined
      ? "execution_profile_present"
      : `${tableAlias}.execution_profile_present`
  return `${isUnfinishedStateSql(stateColumn)} AND ${profileColumn} = 0`
}

/**
 * Normalize a Repository Agent Backend override. Empty/whitespace → null
 * (inherit). Non-null must be a selectable built-in backend id.
 */
const normalizeRepositoryAgentBackendOverride = (
  value: string | null,
): Effect.Effect<string | null, InvalidRepositorySettingsError> => {
  if (value === null) {
    return Effect.succeed(null)
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    return Effect.succeed(null)
  }
  if (!isSelectableAgentBackendId(trimmed)) {
    return Effect.fail(
      new InvalidRepositorySettingsError({
        field: "selectedAgentBackend",
        message: `Unknown Agent Backend: ${trimmed}`,
      }),
    )
  }
  return Effect.succeed(trimmed)
}

const effectiveAgentBackend = (
  repositoryOverride: string | null,
  harnessDefault: string,
): string => repositoryOverride ?? harnessDefault

/**
 * Normalize a Repository guaranteed-minimum concurrent Agent Turns floor.
 * Null clears the guarantee (fully fair-share). Non-null must be a
 * non-negative integer.
 */
const normalizeGuaranteedMinAgentTurns = (
  value: number | null,
): Effect.Effect<number | null, InvalidRepositorySettingsError> => {
  if (value === null) {
    return Effect.succeed(null)
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    return Effect.fail(
      new InvalidRepositorySettingsError({
        field: "guaranteedMinConcurrentAgentTurns",
        message:
          "guaranteedMinConcurrentAgentTurns must be a non-negative integer",
      }),
    )
  }
  return Effect.succeed(value)
}

const toDatabaseError = (error: SqlError) =>
  new DatabaseError({
    message: `Database error: ${formatSqlError(error)}`,
    cause: error,
  })

const toSchemaDatabaseError = (error: Schema.SchemaError) =>
  new DatabaseError({
    message: `Database row shape error: ${error.message}`,
    cause: error,
  })

const decodeRepositoryRows = (rows: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownEffect(Schema.Array(RepositorySqlRow))(rows).pipe(
    Effect.mapError(toSchemaDatabaseError),
  )
const decodeCiGateDefinitionRows = (rows: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownEffect(Schema.Array(CiGateDefinitionSqlRow))(rows).pipe(
    Effect.mapError(toSchemaDatabaseError),
  )
const decodeCiGateStateRows = (rows: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownEffect(Schema.Array(CiGateStateSqlRow))(rows).pipe(
    Effect.mapError(toSchemaDatabaseError),
  )
const decodeCiGateDefinitionObservationRows = (rows: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownEffect(Schema.Array(CiGateDefinitionObservationSqlRow))(
    rows,
  ).pipe(Effect.mapError(toSchemaDatabaseError))
const decodeCiFailureIncidentRows = (rows: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownEffect(Schema.Array(CiFailureIncidentSqlRow))(rows).pipe(
    Effect.mapError(toSchemaDatabaseError),
  )
const decodeCiFailureIncidentDefinitionRows = (rows: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownEffect(Schema.Array(CiFailureIncidentDefinitionSqlRow))(
    rows,
  ).pipe(Effect.mapError(toSchemaDatabaseError))
const decodeCiRepairAuthorizationRows = (rows: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownEffect(Schema.Array(CiRepairAuthorizationSqlRow))(
    rows,
  ).pipe(Effect.mapError(toSchemaDatabaseError))
const millisOrNull = (value: Date | null): number | null =>
  value === null ? null : value.getTime()
const decodeProviderRecoveryEpisodeRows = (rows: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownEffect(Schema.Array(ProviderRecoveryEpisodeSqlRow))(
    rows,
  ).pipe(Effect.mapError(toSchemaDatabaseError))
const decodeConfigRows = (rows: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownEffect(Schema.Array(ConfigSqlRow))(rows).pipe(
    Effect.mapError(toSchemaDatabaseError),
  )
const decodeGuaranteedMinSumRows = (rows: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownEffect(Schema.Array(GuaranteedMinSumSqlRow))(rows).pipe(
    Effect.mapError(toSchemaDatabaseError),
  )
const decodeRepositorySettingsConfigRows = (rows: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownEffect(Schema.Array(RepositorySettingsConfigSqlRow))(
    rows,
  ).pipe(Effect.mapError(toSchemaDatabaseError))
const decodeRepositorySettingsRows = (rows: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownEffect(Schema.Array(RepositorySettingsSqlRow))(rows).pipe(
    Effect.mapError(toSchemaDatabaseError),
  )
const decodeIssueRows = (rows: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownEffect(Schema.Array(IssueSqlRow))(rows).pipe(
    Effect.mapError(toSchemaDatabaseError),
  )
const decodeIssueDependencyRows = (rows: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownEffect(Schema.Array(IssueDependencySqlRow))(rows).pipe(
    Effect.mapError(toSchemaDatabaseError),
  )
const decodeUnfinishedCreatePrWorkItemRows = (rows: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownEffect(Schema.Array(UnfinishedCreatePrWorkItemSqlRow))(
    rows,
  ).pipe(Effect.mapError(toSchemaDatabaseError))

const decodeWorkItemPullRequestRows = (rows: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownEffect(Schema.Array(WorkItemPullRequestSqlRow))(
    rows,
  ).pipe(Effect.mapError(toSchemaDatabaseError))
const decodeRunningStepRows = (rows: ReadonlyArray<unknown>) =>
  Schema.decodeUnknownEffect(Schema.Array(RunningStepSqlRow))(rows).pipe(
    Effect.mapError(toSchemaDatabaseError),
  )

const repositorySelectColumns = `id, forge, issue_tracker, forge_host, project_path, local_path, is_bare, paused,
             selected_agent_backend, default_model, default_thinking_level,
             review_model, review_thinking_level, backend_model_prefs, merge_policy,
             guaranteed_min_concurrent_agent_turns,
             include_all_issue_authors, wait_for_ready_for_review_checks,
             automatic_ci_repair,
             linear_project_id, linear_project_name, linear_workflow_statuses,
             issues_reconciled_at, saved_pull_request_count,
             credential_configured, credential_secret_name`

const issueSelectColumns = `id, repository_id, issue_number, issue_tracker,
                issue_native_id, issue_display_id, title, body, url, state,
                github_created_at, issue_author, parent_issue_number,
                parent_issue_url, parent_native_id, parent_display_id,
                parent_position, has_children, is_backlog`

const completeIssueReference = (
  reference: IssueDependency,
): IssueDependency => {
  const identity = persistedIssueIdentity({
    issueNumber: reference.issueNumber,
    nativeId: reference.nativeId,
    displayId: reference.displayId,
  })
  return {
    issueNumber: reference.issueNumber,
    issueUrl: reference.issueUrl,
    nativeId: identity.nativeId,
    displayId: identity.displayId,
  }
}

const parseLinearWorkflowStatuses = (
  raw: string,
): readonly LinearTeamWorkflowSelection[] => {
  try {
    const parsed: unknown = JSON.parse(raw)
    return Schema.decodeUnknownSync(Schema.Array(LinearTeamWorkflowSelection))(
      parsed,
    )
  } catch {
    return []
  }
}

const toRepositoryRecord = (row: RepositorySqlRow): RepositoryRecord =>
  RepositoryRecord.make({
    id: row.id,
    forge: row.forge,
    issueTracker: row.issueTracker,
    forgeHost: row.forgeHost,
    projectPath: row.projectPath,
    localPath: row.localPath,
    isBare: row.isBare,
    paused: row.paused,
    selectedAgentBackend: row.selectedAgentBackend,
    defaultModel: row.defaultModel,
    defaultThinkingLevel: row.defaultThinkingLevel,
    reviewModel: row.reviewModel,
    reviewThinkingLevel: row.reviewThinkingLevel,
    mergePolicy: row.mergePolicy,
    guaranteedMinConcurrentAgentTurns: row.guaranteedMinConcurrentAgentTurns,
    includeAllIssueAuthors: row.includeAllIssueAuthors,
    waitForReadyForReviewChecks: row.waitForReadyForReviewChecks,
    automaticCiRepair: row.automaticCiRepair,
    linearProjectId: row.linearProjectId,
    linearProjectName: row.linearProjectName,
    linearWorkflowStatuses: parseLinearWorkflowStatuses(
      row.linearWorkflowStatuses,
    ),
    issuesReconciledAt: row.issuesReconciledAt,
    savedPullRequestCount: row.savedPullRequestCount,
    credentialConfigured: row.credentialConfigured,
  })

const toIssueRecord = (
  row: IssueSqlRow,
  blockedBy: readonly IssueDependency[],
): IssueRecord => {
  const identity = persistedIssueIdentity({
    issueNumber: row.issueNumber,
    nativeId: row.nativeId,
    displayId: row.displayId,
  })
  return {
    id: row.id,
    repositoryId: row.repositoryId,
    issueNumber: row.issueNumber,
    issueTracker: row.issueTracker,
    nativeId: identity.nativeId,
    displayId: identity.displayId,
    title: row.title,
    body: row.body,
    url: row.url,
    state: row.state,
    ...(row.isBacklog ? { isBacklog: true } : {}),
    githubCreatedAt: new Date(row.githubCreatedAt),
    issueAuthor: row.issueAuthor,
    parentPosition: row.parentPosition,
    hasChildren: row.hasChildren,
    parent:
      row.parentIssueNumber === null || row.parentIssueUrl === null
        ? null
        : completeIssueReference({
            issueNumber: row.parentIssueNumber,
            issueUrl: row.parentIssueUrl,
            nativeId: row.parentNativeId ?? "",
            displayId: row.parentDisplayId ?? "",
          }),
    blockedBy: blockedBy.map(completeIssueReference),
  }
}

const pullRequestCountIntervalMs = 90_000

/** Earlier versions also saved failures of other credentials, now ignored. */
const GITHUB_CLI_CREDENTIAL = "ambient"

type PullRequestCountAttempt = {
  readonly repository: RepositoryRecord
  readonly attemptId: string
  readonly attemptedAt: number
  readonly previousCount: number | null
}

export interface DbServiceShape {
  readonly repositoryChanges: Stream.Stream<void>
  readonly issueChanges: Stream.Stream<string>
  readonly workItemChanges: Stream.Stream<string>
  /**
   * The new Pipeline revision, for each change that can affect a Pipeline card.
   * Freshness times, unchanged Issues, credentials and PR counts are not such
   * changes; they only reach the streams above.
   */
  readonly pipelineChanges: Stream.Stream<number>
  /**
   * Read this before reading the cards: they then include every change up to
   * and including this revision.
   */
  readonly pipelineRevision: Effect.Effect<number>
  /**
   * Publish that a repository's issues were refreshed. Issue mutations
   * (`storeIssue`, `deleteIssue`, `markIssuesReconciled`) do **not** publish
   * automatically so batch reconciles can notify once; callers must invoke this
   * after a successful mutation batch when subscribers should refresh. The
   * Pipeline is only told when an Issue was stored or deleted since last time.
   */
  readonly notifyIssuesChanged: (repositoryId: string) => Effect.Effect<void>
  readonly notifyWorkItemsChanged: (repositoryId: string) => Effect.Effect<void>
  readonly notifyRepositoriesChanged: Effect.Effect<void>
  /** Whether a paired destination is notified when Issues become available. */
  readonly notifiesAboutAvailableWork: (
    repositoryId: string,
  ) => Effect.Effect<boolean, DatabaseError>
  readonly beginPullRequestCount: (
    repository: RepositoryRecord,
  ) => Effect.Effect<PullRequestCountAttempt | null, DatabaseError>
  readonly savePullRequestCount: (
    attempt: PullRequestCountAttempt,
    count: number,
  ) => Effect.Effect<void, DatabaseError>
  /**
   * Save whether the Forge credential was found, for display only, unless the
   * Repository was removed or now points at another project. Publishes
   * `repositoryChanges` only when the outcome changes.
   */
  readonly saveRepositoryCredential: (
    repository: RepositoryRecord,
    configured: boolean,
  ) => Effect.Effect<void, DatabaseError>
  /**
   * Save the outcome of the latest completed operation with the GitHub CLI
   * login. Publishes
   * `repositoryChanges` only when the outcome differs from the saved one.
   */
  readonly recordGitHubAuthentication: (
    outcome: "succeeded" | "failed",
  ) => Effect.Effect<void, DatabaseError>
  /** GitHub Repositories, when the GitHub CLI login is saved as failing. */
  readonly listGitHubAuthenticationFailures: Effect.Effect<
    readonly { readonly forgeHost: string; readonly projectPath: string }[],
    DatabaseError
  >
  readonly recordConfirmedMerge: (
    workItemId: string,
    observedPr: number,
  ) => Effect.Effect<void, DatabaseError>
  readonly getConfig: Effect.Effect<ConfigRecord, DatabaseError>
  /**
   * Nullable maximum Provider Recovery wait in milliseconds. Null means keep
   * retrying. Measured from the episode start, not from the latest failure.
   */
  readonly getProviderRecoveryMaxWaitMs: Effect.Effect<
    number | null,
    DatabaseError
  >
  readonly setProviderRecoveryMaxWaitMs: (
    value: number | null,
  ) => Effect.Effect<number | null, InvalidConfigInputError | DatabaseError>
  readonly listProviderRecoveryEpisodes: Effect.Effect<
    readonly ProviderRecoveryEpisodeRecord[],
    DatabaseError
  >
  readonly getProviderRecoveryEpisode: (
    workItemId: string,
  ) => Effect.Effect<ProviderRecoveryEpisodeRecord | null, DatabaseError>
  readonly getBackendModelPrefs: (
    backendId: string,
  ) => Effect.Effect<BackendModelPrefs, DatabaseError>
  /**
   * Repository-scoped build/review prefs for one Agent Backend. Empty when
   * that backend has no stored override on the Repository.
   */
  readonly getRepositoryBackendModelPrefs: (
    repositoryId: string,
    backendId: string,
  ) => Effect.Effect<BackendModelPrefs, DatabaseError | RepositoryNotFoundError>
  readonly updateConfig: (
    input: UpdateConfigInput,
  ) => Effect.Effect<
    ConfigRecord,
    | InvalidConfigInputError
    | AgentBackendChangeBlockedError
    | GuaranteedMinAgentTurnsExceedsCapError
    | DatabaseError
  >
  /**
   * Fleet-wide unfinished Work Item total (not terminal complete/failed/
   * abandoned; includes Needs Human, and paused).
   * Visibility/UI only — backend-change gates use scoped blocking counts
   * (inheriting repos for harness default; one repository for override).
   */
  readonly countUnfinishedWorkItems: Effect.Effect<number, DatabaseError>
  /**
   * Unfinished ordinary Work Items on Repositories that inherit the harness
   * default (override is null). Explicit-profile Work Items are excluded.
   * Blocks changing Config.selectedAgentBackend when > 0.
   */
  readonly countBlockingUnfinishedForGlobalDefault: Effect.Effect<
    number,
    DatabaseError
  >
  /**
   * Unfinished ordinary Work Items on one Repository. Explicit-profile Work
   * Items are excluded. Blocks changing that Repository's Agent Backend
   * override when > 0.
   */
  readonly countBlockingUnfinishedForRepository: (
    repositoryId: string,
  ) => Effect.Effect<number, DatabaseError>
  /**
   * Selected-or-in-use Agent Backend ids: harness default ∪ distinct
   * Repository overrides ∪ unfinished Work Items' captured backends.
   * Used to hot-activate / drop Active backends after settings Save.
   */
  readonly listSelectedOrInUseBackendIds: Effect.Effect<
    ReadonlyArray<string>,
    DatabaseError
  >
  readonly addRepository: (
    input: AddRepositoryInput,
  ) => Effect.Effect<
    RepositoryRecord,
    | InvalidRepositoryInputError
    | RepositoryAlreadyExistsError
    | LocalPathInUseError
    | DatabaseError
  >
  readonly updateRepositorySettings: (
    input: UpdateRepositorySettingsInput,
  ) => Effect.Effect<
    RepositoryRecord,
    | InvalidRepositorySettingsError
    | AgentBackendChangeBlockedError
    | RepositoryIdentityChangeBlockedError
    | RepositoryAlreadyExistsError
    | RepositoryNotFoundError
    | GuaranteedMinAgentTurnsExceedsCapError
    | DatabaseError
  >
  readonly listCiGateDefinitions: (
    repositoryId: string,
  ) => Effect.Effect<
    readonly CiGateDefinitionRecord[],
    RepositoryNotFoundError | DatabaseError
  >
  readonly loadCiGateSelection: (repositoryId: string) => Effect.Effect<
    {
      readonly definitions: readonly CiGateDefinitionRecord[]
      readonly revision: string | null
    },
    RepositoryNotFoundError | DatabaseError
  >
  readonly loadCiGateSnapshot: (
    repositoryId: string,
  ) => Effect.Effect<
    CiGateSnapshotRecord,
    RepositoryNotFoundError | DatabaseError
  >
  /**
   * Resolved CI Failure Incidents with `resolved_at` at or after
   * `resolvedSinceMs`, newest recovery first. Does not include an open
   * incident. Rows outside the window are not loaded, and their definitions
   * are not loaded. This is a query window, not deletion. It does not change
   * `latestResolvedIncident`.
   */
  readonly listResolvedCiFailureIncidents: (
    repositoryId: string,
    options: { readonly resolvedSinceMs: number },
  ) => Effect.Effect<
    readonly CiFailureIncidentRecord[],
    RepositoryNotFoundError | DatabaseError
  >
  readonly commitCiGateSnapshot: (
    input: CommitCiGateSnapshotInput,
  ) => Effect.Effect<
    void,
    RepositoryNotFoundError | DatabaseError | StaleCiGateSelectionError
  >
  /**
   * Append-only CI Repair authorization history for one Work Item, oldest first.
   * Incident payloads are loaded with each row so GraphQL can project history
   * after the incident resolves.
   */
  readonly listCiRepairAuthorizations: (
    workItemId: string,
  ) => Effect.Effect<readonly CiRepairAuthorizationRecord[], DatabaseError>
  readonly pauseRepository: (
    repositoryId: string,
  ) => Effect.Effect<RepositoryRecord, RepositoryNotFoundError | DatabaseError>
  readonly unpauseRepository: (
    repositoryId: string,
  ) => Effect.Effect<RepositoryRecord, RepositoryNotFoundError | DatabaseError>
  readonly listRepositories: Effect.Effect<
    readonly RepositoryRecord[],
    DatabaseError
  >
  readonly removeRepository: (
    repositoryId: string,
  ) => Effect.Effect<
    void,
    RepositoryNotFoundError | RepositoryHasRunningStepError | DatabaseError
  >
  /**
   * Upsert one issue. Does not publish `issueChanges`; call `notifyIssuesChanged`
   * after the mutation batch when UI/subscribers should refresh.
   */
  readonly storeIssue: (
    input: StoreIssueInput,
  ) => Effect.Effect<
    IssueRecord,
    InvalidIssueInputError | RepositoryNotFoundError | DatabaseError
  >
  /**
   * Lists Relevant Issues by default. Reconciliation and existing Work Items
   * can also read Backlog Issues.
   */
  readonly listIssues: (
    repositoryId: string,
    options?: { readonly includeBacklog: true },
  ) => Effect.Effect<
    readonly IssueRecord[],
    RepositoryNotFoundError | DatabaseError
  >
  readonly listWorkItemPullRequests: (
    repositoryId: string,
  ) => Effect.Effect<
    readonly WorkItemPullRequest[],
    RepositoryNotFoundError | DatabaseError
  >
  /** Issues whose Work Item would stop for a competing pull request. */
  readonly listActiveWorkItemIssueNumbers: (
    repositoryId: string,
  ) => Effect.Effect<readonly number[], RepositoryNotFoundError | DatabaseError>
  readonly listUnfinishedCreatePrWorkItems: (
    repositoryId: string,
  ) => Effect.Effect<
    readonly UnfinishedCreatePrWorkItem[],
    RepositoryNotFoundError | DatabaseError
  >
  /**
   * Delete one issue. Does not publish `issueChanges`; call `notifyIssuesChanged`
   * after the mutation batch when UI/subscribers should refresh.
   */
  readonly deleteIssue: (
    repositoryId: string,
    issueNumber: number,
  ) => Effect.Effect<void, RepositoryNotFoundError | DatabaseError>
  readonly deleteIssueByNativeId: (
    repositoryId: string,
    issueTracker: IssueTracker,
    nativeId: string,
  ) => Effect.Effect<void, RepositoryNotFoundError | DatabaseError>
  /**
   * Record reconciliation completion. Does not publish `issueChanges`; call
   * `notifyIssuesChanged` after the mutation batch when UI/subscribers should refresh.
   */
  readonly markIssuesReconciled: (
    repositoryId: string,
    reconciledAt: Date,
  ) => Effect.Effect<void, RepositoryNotFoundError | DatabaseError>
}

export class DbService extends Context.Service<DbService, DbServiceShape>()(
  "@ready-for-agent/db-service/DbService",
) {}

/**
 * Process-global PubSubs. Survive Effect Layer rebuilds and HMR so workers and
 * GraphQL subscriptions always share the same signal channel (in-layer PubSubs
 * leave zombie workers publishing to a bus nobody listens to). Kept intentionally
 * outside Layer lifecycle; do not replace with Layer-scoped PubSub without a
 * shared root layer that outlives both the job worker and GraphQL runtime.
 */
const repositoryChangesKey = Symbol.for(
  "@ready-for-agent/db-service/repository-changes",
)
const issueChangesKey = Symbol.for("@ready-for-agent/db-service/issue-changes")
const workItemChangesKey = Symbol.for(
  "@ready-for-agent/db-service/work-item-changes",
)

const pipelineChangesKey = Symbol.for(
  "@ready-for-agent/db-service/pipeline-changes",
)

type PipelineChanges = {
  readonly revisions: PubSub.PubSub<number>
  /** Starts at the clock so that a restarted Harness never counts backwards. */
  revision: number
  /** Repositories with Issue changes the Pipeline has not been told about. */
  readonly unannouncedIssues: Set<string>
}

type InvalidationGlobal = typeof globalThis & {
  [pipelineChangesKey]?: PipelineChanges
  [repositoryChangesKey]?: PubSub.PubSub<void>
  [issueChangesKey]?: PubSub.PubSub<string>
  [workItemChangesKey]?: PubSub.PubSub<string>
}

const getRepositoryChanges = (): PubSub.PubSub<void> => {
  const globalState = globalThis as InvalidationGlobal
  globalState[repositoryChangesKey] ??= Effect.runSync(PubSub.unbounded<void>())
  return globalState[repositoryChangesKey]
}

const getIssueChanges = (): PubSub.PubSub<string> => {
  const globalState = globalThis as InvalidationGlobal
  globalState[issueChangesKey] ??= Effect.runSync(PubSub.unbounded<string>())
  return globalState[issueChangesKey]
}

const getWorkItemChanges = (): PubSub.PubSub<string> => {
  const globalState = globalThis as InvalidationGlobal
  globalState[workItemChangesKey] ??= Effect.runSync(PubSub.unbounded<string>())
  return globalState[workItemChangesKey]
}

const getPipelineChanges = (): PipelineChanges => {
  const globalState = globalThis as InvalidationGlobal
  globalState[pipelineChangesKey] ??= {
    revisions: Effect.runSync(PubSub.unbounded<number>()),
    revision: Date.now(),
    unannouncedIssues: new Set(),
  }
  return globalState[pipelineChangesKey]
}

const publishPipelineChanged = (): Effect.Effect<void> =>
  Effect.suspend(() => {
    const changes = getPipelineChanges()
    changes.revision += 1
    return PubSub.publish(changes.revisions, changes.revision)
  }).pipe(Effect.asVoid)

const recordIssuesChanged = (repositoryId: string): Effect.Effect<void> =>
  Effect.sync(() => {
    getPipelineChanges().unannouncedIssues.add(repositoryId)
  })

const publishRepositoryChanged = (): Effect.Effect<void> =>
  PubSub.publish(getRepositoryChanges(), undefined).pipe(Effect.asVoid)

const publishIssuesChanged = (repositoryId: string): Effect.Effect<void> =>
  Effect.gen(function* () {
    yield* PubSub.publish(getIssueChanges(), repositoryId)
    yield* PubSub.publish(getRepositoryChanges(), undefined)
    // A failed reconciliation leaves its Issue changes for the next one to
    // announce, even if that one finds nothing new.
    if (getPipelineChanges().unannouncedIssues.delete(repositoryId)) {
      yield* publishPipelineChanged()
    }
  }).pipe(Effect.asVoid)

const publishWorkItemsChanged = (repositoryId: string): Effect.Effect<void> =>
  PubSub.publish(getWorkItemChanges(), repositoryId).pipe(
    Effect.andThen(publishPipelineChanged()),
  )

const repositoryChangesStream: Stream.Stream<void> = Stream.fromPubSub(
  getRepositoryChanges(),
)

const issueChangesStream: Stream.Stream<string> = Stream.fromPubSub(
  getIssueChanges(),
)

const workItemChangesStream: Stream.Stream<string> = Stream.fromPubSub(
  getWorkItemChanges(),
)

const pipelineChangesStream: Stream.Stream<number> = Stream.fromPubSub(
  getPipelineChanges().revisions,
)

/** The parts of the CI Gate that Pipeline cards show or act on. */
const pipelineCiGate = ({
  observations,
  activeIncident,
}: CiGateSnapshotRecord): string =>
  JSON.stringify([
    observations
      .filter(({ failureLatched }) => failureLatched)
      .map(({ identity }) => identity),
    activeIncident && [
      activeIncident.id,
      activeIncident.summary,
      activeIncident.definitions.map(({ displayLabel }) => displayLabel),
    ],
  ])

export const DbServiceLive = Layer.effect(
  DbService,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    const configSelect = `selected_agent_backend, default_model, default_thinking_level,
                    review_model, review_thinking_level, backend_model_prefs,
                    max_concurrent_agent_turns, max_concurrent_work_items, remote_execution`

    const decodeRemote = Schema.decodeUnknownOption(
      Schema.fromJsonString(RemoteExecution),
    )
    // Config is read frequently. Warn once per service without logging stored data.
    const warnInvalidRemote = yield* Effect.cached(
      Effect.logWarning(
        "Stored remote execution settings are invalid. Remote execution is disabled; start the Harness with --experimental and reconfigure it in Harness Settings.",
      ),
    )
    const toConfigRecord = Effect.fn("DbService.toConfigRecord")(function* (
      row: ConfigSqlRow,
    ) {
      const remoteExecution =
        row.remoteExecution === null
          ? undefined
          : Option.getOrUndefined(decodeRemote(row.remoteExecution))
      if (row.remoteExecution !== null && remoteExecution === undefined) {
        yield* warnInvalidRemote
      }
      return ConfigRecord.make({
        ...(remoteExecution === undefined ? {} : { remoteExecution }),
        selectedAgentBackend: row.selectedAgentBackend,
        defaultModel: row.defaultModel,
        defaultThinkingLevel: row.defaultThinkingLevel,
        reviewModel: row.reviewModel,
        reviewThinkingLevel: row.reviewThinkingLevel,
        maxConcurrentAgentTurns: row.maxConcurrentAgentTurns,
        maxConcurrentWorkItems: row.maxConcurrentWorkItems,
      })
    })

    const readCount = (rows: readonly { readonly count: number }[]): number => {
      const count = rows[0]?.count
      return typeof count === "number" && Number.isFinite(count) ? count : 0
    }

    /** Fleet-wide unfinished total (visibility; not the global backend gate). */
    const countUnfinishedWorkItems: Effect.Effect<number, DatabaseError> =
      Effect.gen(function* () {
        const rows = (yield* sql
          .unsafe(
            `SELECT COUNT(*) AS count FROM work_item
             WHERE ${isUnfinishedStateSql()}`,
          )
          .pipe(Effect.mapError(toDatabaseError))) as readonly {
          readonly count: number
        }[]
        return readCount(rows)
      }).pipe(Effect.withSpan("DbService.countUnfinishedWorkItems"))

    /**
     * Unfinished ordinary Work Items on Repositories that inherit the harness
     * default (override is null). Explicit-profile Work Items do not block.
     */
    const countBlockingUnfinishedForGlobalDefault: Effect.Effect<
      number,
      DatabaseError
    > = Effect.gen(function* () {
      const rows = (yield* sql
        .unsafe(
          `SELECT COUNT(*) AS count
             FROM work_item wi
             INNER JOIN repository r ON r.id = wi.repository_id
             WHERE ${isSettingsResolvedUnfinishedSql("wi")}
               AND r.selected_agent_backend IS NULL`,
        )
        .pipe(Effect.mapError(toDatabaseError))) as readonly {
        readonly count: number
      }[]
      return readCount(rows)
    }).pipe(
      Effect.withSpan("DbService.countBlockingUnfinishedForGlobalDefault"),
    )

    /**
     * Unfinished ordinary Work Items on one Repository (blocks that repo's
     * override change). Explicit-profile Work Items do not block.
     */
    const countBlockingUnfinishedForRepository = (
      repositoryId: string,
    ): Effect.Effect<number, DatabaseError> =>
      Effect.gen(function* () {
        const rows = (yield* sql
          .unsafe(
            `SELECT COUNT(*) AS count FROM work_item
             WHERE repository_id = ?
               AND ${isSettingsResolvedUnfinishedSql()}`,
            [repositoryId],
          )
          .pipe(Effect.mapError(toDatabaseError))) as readonly {
          readonly count: number
        }[]
        return readCount(rows)
      }).pipe(Effect.withSpan("DbService.countBlockingUnfinishedForRepository"))

    const readConfigRow = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      yield* sql
        .unsafe(
          `INSERT OR IGNORE INTO config (
               id, selected_agent_backend, default_model, default_thinking_level,
               review_model, review_thinking_level, backend_model_prefs,
               max_concurrent_agent_turns, max_concurrent_work_items,
               created_at, updated_at
             ) VALUES ('default', 'opencode', NULL, NULL, NULL, NULL, '{}', 2, 5, ?, ?)`,
          [now, now],
        )
        .pipe(Effect.mapError(toDatabaseError))

      const rows = yield* sql
        .unsafe(
          `SELECT ${configSelect}
             FROM config WHERE id = 'default'`,
        )
        .pipe(Effect.mapError(toDatabaseError))
      const decoded = yield* decodeConfigRows(rows)
      const row = decoded[0]
      if (!row) {
        return yield* new DatabaseError({
          message: "No config returned after initialization",
        })
      }
      return row
    })

    const getConfig: Effect.Effect<ConfigRecord, DatabaseError> = Effect.gen(
      function* () {
        return yield* toConfigRecord(yield* readConfigRow)
      },
    ).pipe(Effect.withSpan("DbService.getConfig"))

    const getProviderRecoveryMaxWaitMs: Effect.Effect<
      number | null,
      DatabaseError
    > = Effect.gen(function* () {
      yield* readConfigRow
      const rows = (yield* sql
        .unsafe(
          `SELECT provider_recovery_max_wait_ms AS max_wait_ms
           FROM config WHERE id = 'default'`,
        )
        .pipe(Effect.mapError(toDatabaseError))) as readonly {
        readonly max_wait_ms: number | null
      }[]
      const value = rows[0]?.max_wait_ms
      return typeof value === "number" && Number.isFinite(value) ? value : null
    }).pipe(Effect.withSpan("DbService.getProviderRecoveryMaxWaitMs"))

    const setProviderRecoveryMaxWaitMs = Effect.fn(
      "DbService.setProviderRecoveryMaxWaitMs",
    )(function* (value: number | null) {
      if (value !== null && (!Number.isSafeInteger(value) || value < 1)) {
        return yield* new InvalidConfigInputError({
          field: "providerRecoveryMaxWaitMs",
          message:
            "providerRecoveryMaxWaitMs must be a positive integer or null",
        })
      }
      yield* readConfigRow
      const now = yield* Clock.currentTimeMillis
      yield* sql
        .unsafe(
          `UPDATE config
           SET provider_recovery_max_wait_ms = ?, updated_at = ?
           WHERE id = 'default'`,
          [value, now],
        )
        .pipe(Effect.mapError(toDatabaseError))
      return value
    })

    const providerRecoveryEpisodeSelect = `work_item_id, lifecycle_step, status,
      provider_id, provider_label, model, provider_code, reason_message,
      episode_started_at, attempt_count, next_attempt_at, escalated, exhausted_at`

    const toProviderRecoveryEpisodeRecord = (
      row: typeof ProviderRecoveryEpisodeSqlRow.Type,
    ): ProviderRecoveryEpisodeRecord => ({
      workItemId: row.workItemId,
      lifecycleStep: row.lifecycleStep,
      status: row.status,
      providerId: row.providerId,
      providerLabel: row.providerLabel,
      model: row.model,
      providerCode: row.providerCode,
      reasonMessage: row.reasonMessage,
      episodeStartedAt: row.episodeStartedAt,
      attemptCount: row.attemptCount,
      nextAttemptAt: row.nextAttemptAt,
      escalated: row.escalated,
      exhaustedAt: row.exhaustedAt,
    })

    const listProviderRecoveryEpisodes: Effect.Effect<
      readonly ProviderRecoveryEpisodeRecord[],
      DatabaseError
    > = Effect.gen(function* () {
      const rows = yield* sql
        .unsafe(
          `SELECT ${providerRecoveryEpisodeSelect}
           FROM provider_recovery_episode`,
        )
        .pipe(Effect.mapError(toDatabaseError))
      const decoded = yield* decodeProviderRecoveryEpisodeRows(rows)
      return decoded.map(toProviderRecoveryEpisodeRecord)
    }).pipe(Effect.withSpan("DbService.listProviderRecoveryEpisodes"))

    const getProviderRecoveryEpisode = Effect.fn(
      "DbService.getProviderRecoveryEpisode",
    )(function* (workItemId: string) {
      const rows = yield* sql
        .unsafe(
          `SELECT ${providerRecoveryEpisodeSelect}
           FROM provider_recovery_episode
           WHERE work_item_id = ?`,
          [workItemId],
        )
        .pipe(Effect.mapError(toDatabaseError))
      const decoded = yield* decodeProviderRecoveryEpisodeRows(rows)
      const row = decoded[0]
      return row === undefined ? null : toProviderRecoveryEpisodeRecord(row)
    })

    /**
     * Selected-or-in-use set for Active multi-backend registry sync after Save.
     */
    const listSelectedOrInUseBackendIds: Effect.Effect<
      ReadonlyArray<string>,
      DatabaseError
    > = Effect.gen(function* () {
      const config = yield* getConfig
      const ids = new Set<string>()
      const harnessDefault = config.selectedAgentBackend.trim()
      if (
        harnessDefault.length > 0 &&
        isSelectableAgentBackendId(harnessDefault)
      ) {
        ids.add(harnessDefault)
      }
      const overrideRows = (yield* sql
        .unsafe(
          `SELECT DISTINCT selected_agent_backend AS selectedAgentBackend
           FROM repository
           WHERE selected_agent_backend IS NOT NULL
             AND trim(selected_agent_backend) != ''`,
        )
        .pipe(Effect.mapError(toDatabaseError))) as readonly {
        readonly selectedAgentBackend: string | null
      }[]
      for (const row of overrideRows) {
        const id = row.selectedAgentBackend?.trim()
        if (
          id !== undefined &&
          id.length > 0 &&
          isSelectableAgentBackendId(id)
        ) {
          ids.add(id)
        }
      }
      const captureRows = (yield* sql
        .unsafe(
          `SELECT DISTINCT agent_backend AS agentBackend
           FROM work_item
           WHERE ${isUnfinishedStateSql()}
             AND agent_backend IS NOT NULL
             AND trim(agent_backend) != ''`,
        )
        .pipe(Effect.mapError(toDatabaseError))) as readonly {
        readonly agentBackend: string | null
      }[]
      for (const row of captureRows) {
        const id = row.agentBackend?.trim()
        if (
          id !== undefined &&
          id.length > 0 &&
          isSelectableAgentBackendId(id)
        ) {
          ids.add(id)
        }
      }
      if (ids.size === 0) {
        return ["opencode"]
      }
      // Stable order: harness default first (operational input for Active seed /
      // setSelectedOrInUse proxy fallback), then remaining selectable ids sorted.
      const primary =
        harnessDefault.length > 0 &&
        isSelectableAgentBackendId(harnessDefault) &&
        ids.has(harnessDefault)
          ? harnessDefault
          : null
      const remaining = [...ids].filter((id) => id !== primary).sort()
      return primary === null ? remaining : [primary, ...remaining]
    }).pipe(Effect.withSpan("DbService.listSelectedOrInUseBackendIds"))

    const getBackendModelPrefs = Effect.fn("DbService.getBackendModelPrefs")(
      function* (backendId: string) {
        const row = yield* readConfigRow
        const map = parseBackendModelPrefsMap(row.backendModelPrefs)
        return prefsForBackend(map, backendId.trim())
      },
    )

    const getRepositoryBackendModelPrefs = Effect.fn(
      "DbService.getRepositoryBackendModelPrefs",
    )(function* (repositoryId: string, backendId: string) {
      const rows = (yield* sql
        .unsafe(
          `SELECT backend_model_prefs AS backendModelPrefs
           FROM repository WHERE id = ?`,
          [repositoryId],
        )
        .pipe(Effect.mapError(toDatabaseError))) as readonly {
        readonly backendModelPrefs: string
      }[]
      const row = rows[0]
      if (row === undefined) {
        return yield* new RepositoryNotFoundError({ repositoryId })
      }
      return prefsForBackend(
        parseBackendModelPrefsMap(row.backendModelPrefs ?? "{}"),
        backendId.trim(),
      )
    })

    /**
     * Re-project flat model columns from backendModelPrefs for repositories
     * that inherit the harness default (selected_agent_backend IS NULL). Explicit
     * overrides keep their own effective backend projection.
     */
    const projectInheritingRepositoryFlatColumns = (
      now: number,
      harnessDefaultBackendId: string,
    ): Effect.Effect<void, SqlError> =>
      Effect.gen(function* () {
        const rows = (yield* sql.unsafe(
          `SELECT id, backend_model_prefs AS backendModelPrefs FROM repository
           WHERE selected_agent_backend IS NULL`,
        )) as readonly {
          readonly id: string
          readonly backendModelPrefs: string
        }[]
        for (const row of rows) {
          const prefs = prefsForBackend(
            parseBackendModelPrefsMap(row.backendModelPrefs ?? "{}"),
            harnessDefaultBackendId,
          )
          yield* sql.unsafe(
            `UPDATE repository SET
               default_model = ?,
               default_thinking_level = ?,
               review_model = ?,
               review_thinking_level = ?,
               updated_at = ?
             WHERE id = ?`,
            [
              prefs.defaultModel,
              prefs.defaultThinkingLevel,
              prefs.reviewModel,
              prefs.reviewThinkingLevel,
              now,
              row.id,
            ],
          )
        }
      })

    const updateConfig = Effect.fn("DbService.updateConfig")(function* (
      input: UpdateConfigInput,
    ) {
      const selectedAgentBackend = input.selectedAgentBackend.trim()
      if (selectedAgentBackend.length === 0) {
        return yield* new InvalidConfigInputError({
          field: "selectedAgentBackend",
          message: "selectedAgentBackend cannot be empty",
        })
      }
      if (!isSelectableAgentBackendId(selectedAgentBackend)) {
        return yield* new InvalidConfigInputError({
          field: "selectedAgentBackend",
          message: `Unknown Agent Backend: ${selectedAgentBackend}`,
        })
      }

      if (
        !Number.isSafeInteger(input.maxConcurrentAgentTurns) ||
        input.maxConcurrentAgentTurns < 1
      ) {
        return yield* new InvalidConfigInputError({
          field: "maxConcurrentAgentTurns",
          message: "maxConcurrentAgentTurns must be a positive integer",
        })
      }
      const maxConcurrentAgentTurns = input.maxConcurrentAgentTurns
      if (
        !Number.isSafeInteger(input.maxConcurrentWorkItems) ||
        input.maxConcurrentWorkItems < 1
      ) {
        return yield* new InvalidConfigInputError({
          field: "maxConcurrentWorkItems",
          message: "maxConcurrentWorkItems must be a positive integer",
        })
      }
      const maxConcurrentWorkItems = input.maxConcurrentWorkItems

      // Ensure config row exists (fresh DBs) before the write transaction.
      yield* readConfigRow

      // Normalize model fields once. Null/whitespace-only means "inherit
      // backend default" and is a valid resting state on every update,
      // whether or not selectedAgentBackend is also changing (issue #33).
      const defaultModel = yield* normalizeOptionalConfigSetting(
        input.defaultModel,
      )
      const defaultThinkingLevel = yield* normalizeOptionalConfigSetting(
        input.defaultThinkingLevel,
      )
      const reviewModel = yield* normalizeOptionalConfigSetting(
        input.reviewModel,
      )
      const reviewThinkingLevel = yield* normalizeOptionalConfigSetting(
        input.reviewThinkingLevel,
      )

      const now = yield* Clock.currentTimeMillis
      const { rows, repositoryProjectionChanged } = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            // Re-read config + unfinished count inside the transaction so a
            // concurrent Implement Now cannot race past the idle gate.
            // Production SqlClient uses BEGIN IMMEDIATE (write lock at start).
            const latestRows = yield* sql
              .unsafe(`SELECT ${configSelect} FROM config WHERE id = 'default'`)
              .pipe(Effect.mapError(toDatabaseError))
            const latestDecoded = yield* decodeConfigRows(latestRows)
            const latest = latestDecoded[0]
            if (!latest) {
              return yield* new DatabaseError({
                message: "No config returned during update",
              })
            }
            const changing =
              selectedAgentBackend !== latest.selectedAgentBackend
            if (changing) {
              // Gate on ordinary inheriting WIP only. Explicit-override WIP
              // and explicit-profile Work Items do not block this change.
              const count = yield* countBlockingUnfinishedForGlobalDefault
              if (count > 0) {
                return yield* new AgentBackendChangeBlockedError({
                  message: `Cannot change default Agent Backend while ${count} Work Item(s) are unfinished on Repositories that inherit the default`,
                  unfinishedWorkItemCount: count,
                  scope: "global",
                })
              }
              yield* projectInheritingRepositoryFlatColumns(
                now,
                selectedAgentBackend,
              ).pipe(Effect.mapError(toDatabaseError))
            }
            if (maxConcurrentAgentTurns < latest.maxConcurrentAgentTurns) {
              // Only lowering the cap can newly oversubscribe guarantees.
              const guaranteedSumResult = yield* sql
                .unsafe(
                  `SELECT COALESCE(SUM(guaranteed_min_concurrent_agent_turns), 0) AS sum
                    FROM repository
                    WHERE guaranteed_min_concurrent_agent_turns IS NOT NULL`,
                )
                .pipe(Effect.mapError(toDatabaseError))
              const guaranteedSumRows =
                yield* decodeGuaranteedMinSumRows(guaranteedSumResult)
              const guaranteedSum = guaranteedSumRows[0]?.sum ?? 0
              if (guaranteedSum > maxConcurrentAgentTurns) {
                return yield* new GuaranteedMinAgentTurnsExceedsCapError({
                  message: `Cannot lower maxConcurrentAgentTurns to ${maxConcurrentAgentTurns}: the sum of all Repositories' guaranteed-minimum Agent Turns (${guaranteedSum}) would exceed it`,
                  maxConcurrentAgentTurns,
                  sumOfGuaranteedMinConcurrentAgentTurns: guaranteedSum,
                })
              }
            }
            // Same-backend updates may set defaultModel to null: that is the
            // valid "inherit backend default" resting state also returned by
            // getConfig, so the write side must accept what the read side
            // can return (issue #33).
            // Merge prefs from the in-txn row so concurrent writers do not
            // clobber each other's per-backend map entries.
            const prefsMap = parseBackendModelPrefsMap(latest.backendModelPrefs)
            prefsMap[selectedAgentBackend] = {
              defaultModel,
              defaultThinkingLevel,
              reviewModel,
              reviewThinkingLevel,
            }
            const backendModelPrefs = serializeBackendModelPrefsMap(prefsMap)
            const written = yield* sql
              .unsafe(
                `INSERT INTO config (
                   id, selected_agent_backend, default_model, default_thinking_level,
                   review_model, review_thinking_level, backend_model_prefs,
                   max_concurrent_agent_turns, max_concurrent_work_items,
                   remote_execution, agent_backend_configured_at, created_at, updated_at
                 ) VALUES ('default', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT (id) DO UPDATE SET
                   selected_agent_backend = excluded.selected_agent_backend,
                   default_model = excluded.default_model,
                   default_thinking_level = excluded.default_thinking_level,
                   review_model = excluded.review_model,
                   review_thinking_level = excluded.review_thinking_level,
                   backend_model_prefs = excluded.backend_model_prefs,
                   max_concurrent_agent_turns = excluded.max_concurrent_agent_turns,
                   max_concurrent_work_items = excluded.max_concurrent_work_items,
                   remote_execution = excluded.remote_execution,
                   agent_backend_configured_at = excluded.agent_backend_configured_at,
                   updated_at = excluded.updated_at
                 RETURNING ${configSelect}`,
                [
                  selectedAgentBackend,
                  defaultModel,
                  defaultThinkingLevel,
                  reviewModel,
                  reviewThinkingLevel,
                  backendModelPrefs,
                  maxConcurrentAgentTurns,
                  maxConcurrentWorkItems,
                  input.remoteExecution === undefined
                    ? latest.remoteExecution
                    : input.remoteExecution === null
                      ? null
                      : JSON.stringify(input.remoteExecution),
                  now,
                  now,
                  now,
                ],
              )
              .pipe(Effect.mapError(toDatabaseError))
            // Publish from in-txn changing (not a pre-txn snapshot) so concurrent
            // reverse-switches still notify clients after repo flat re-projection.
            return {
              rows: written,
              repositoryProjectionChanged: changing,
            }
          }),
        )
        .pipe(
          Effect.mapError((error: unknown) => {
            if (
              typeof error === "object" &&
              error !== null &&
              "_tag" in error
            ) {
              const tag = (error as { _tag: string })._tag
              if (
                tag === "AgentBackendChangeBlockedError" ||
                tag === "DatabaseError" ||
                tag === "InvalidConfigInputError" ||
                tag === "GuaranteedMinAgentTurnsExceedsCapError"
              ) {
                return error as
                  | AgentBackendChangeBlockedError
                  | DatabaseError
                  | InvalidConfigInputError
                  | GuaranteedMinAgentTurnsExceedsCapError
              }
            }
            return toDatabaseError(error as SqlError)
          }),
        )
      const decoded = yield* decodeConfigRows(rows)
      const row = decoded[0]
      if (!row) {
        return yield* new DatabaseError({
          message: "No config returned from update",
        })
      }
      if (repositoryProjectionChanged) {
        yield* publishRepositoryChanged()
      }
      return yield* toConfigRecord(row)
    })

    const addRepository = Effect.fn("DbService.addRepository")(function* (
      input: AddRepositoryInput,
    ) {
      const forgeHost = (yield* trimRequired(
        input.forgeHost,
        "forgeHost",
      )).toLowerCase()
      const projectPath = yield* trimRequired(input.projectPath, "projectPath")
      const localPath = yield* trimRequired(input.localPath, "localPath")
      const now = yield* Clock.currentTimeMillis
      const id = RepositoryId.make(`repo-${ulid()}`)

      const existingByForgeIdentity = yield* sql
        .unsafe(
          `SELECT id FROM repository
             WHERE forge = ? AND forge_host = ? AND lower(project_path) = ?
             LIMIT 1`,
          [input.forge, forgeHost, projectPath.toLowerCase()],
        )
        .pipe(Effect.mapError(toDatabaseError))

      if (existingByForgeIdentity[0]) {
        return yield* new RepositoryAlreadyExistsError({
          forge: input.forge,
          forgeHost,
          projectPath,
        })
      }

      const existingByPath = yield* sql`
        SELECT id FROM repository WHERE local_path = ${localPath} LIMIT 1
      `.pipe(Effect.mapError(toDatabaseError))

      if (existingByPath[0]) {
        return yield* new LocalPathInUseError({ localPath })
      }

      const result = yield* sql
        .unsafe(
          `INSERT INTO repository (
               id, forge, issue_tracker, forge_host, project_path, local_path, is_bare, paused,
               selected_agent_backend,
               default_model, default_thinking_level, review_model, review_thinking_level,
               backend_model_prefs,
               merge_policy, include_all_issue_authors, wait_for_ready_for_review_checks,
               created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, '{}', ?, ?, ?, ?, ?)
             RETURNING ${repositorySelectColumns}`,
          [
            id,
            input.forge,
            defaultIssueTrackerForForge(input.forge),
            forgeHost,
            projectPath,
            localPath,
            input.isBare,
            true,
            "off",
            false,
            true,
            now,
            now,
          ],
        )
        .pipe(
          Effect.mapError((error: SqlError) => {
            if (isUniqueConstraint(error)) {
              const message = formatSqlError(error).toLowerCase()
              if (
                message.includes("local_path") ||
                message.includes("localpath")
              ) {
                return new LocalPathInUseError({ localPath })
              }
              return new RepositoryAlreadyExistsError({
                forge: input.forge,
                forgeHost,
                projectPath,
              })
            }
            return toDatabaseError(error)
          }),
        )

      const decoded = yield* decodeRepositoryRows(result)
      const row = decoded[0]
      if (!row) {
        return yield* new DatabaseError({
          message: "No repository returned from insert",
        })
      }

      const repository = toRepositoryRecord(row)
      yield* publishRepositoryChanged()
      return repository
    })

    const replaceCiGateDefinitions = Effect.fn(
      "DbService.replaceCiGateDefinitions",
    )(function* (input: {
      readonly repositoryId: string
      readonly definitions: readonly CiGateDefinitionRecord[]
      readonly now: number
    }) {
      const normalized: CiGateDefinitionRecord[] = []
      const seen = new Set<string>()
      for (const definition of input.definitions) {
        const identity = definition.identity.trim()
        const displayLabel = definition.displayLabel.trim()
        const kind = definition.kind.trim()
        const diagnosticMetadata =
          definition.diagnosticMetadata === null
            ? null
            : definition.diagnosticMetadata.trim() === ""
              ? null
              : definition.diagnosticMetadata.trim()
        if (
          identity.length === 0 ||
          displayLabel.length === 0 ||
          kind.length === 0
        ) {
          return yield* new InvalidRepositorySettingsError({
            field: "selectedCiGateDefinitionIdentities",
            message:
              "Each CI Gate Definition needs a stable identity, display label, and kind",
          })
        }
        if (seen.has(identity)) {
          return yield* new InvalidRepositorySettingsError({
            field: "selectedCiGateDefinitionIdentities",
            message: `Duplicate CI Gate Definition identity: ${identity}`,
          })
        }
        seen.add(identity)
        normalized.push({
          identity,
          displayLabel,
          kind,
          diagnosticMetadata,
        })
      }
      yield* sql
        .unsafe(`DELETE FROM ci_gate_definition WHERE repository_id = ?`, [
          input.repositoryId,
        ])
        .pipe(Effect.mapError(toDatabaseError))
      for (const definition of normalized) {
        yield* sql
          .unsafe(
            `INSERT INTO ci_gate_definition (
               id, repository_id, identity, display_label, kind,
               diagnostic_metadata, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              `cgd-${ulid()}`,
              input.repositoryId,
              definition.identity,
              definition.displayLabel,
              definition.kind,
              definition.diagnosticMetadata,
              input.now,
              input.now,
            ],
          )
          .pipe(Effect.mapError(toDatabaseError))
      }
    })

    const updateRepositorySettings = Effect.fn(
      "DbService.updateRepositorySettings",
    )(function* (input: UpdateRepositorySettingsInput) {
      const requestedForgeHost =
        input.forgeHost === undefined
          ? undefined
          : yield* normalizeRequiredRepositorySetting(
              input.forgeHost,
              "forgeHost",
            )
      const requestedProjectPath =
        input.projectPath === undefined
          ? undefined
          : yield* normalizeRequiredRepositorySetting(
              input.projectPath,
              "projectPath",
            )
      const defaultModel = yield* normalizeOptionalSetting(input.defaultModel)
      const defaultThinkingLevel = yield* normalizeOptionalSetting(
        input.defaultThinkingLevel,
      )
      const reviewModel = yield* normalizeOptionalSetting(input.reviewModel)
      const reviewThinkingLevel = yield* normalizeOptionalSetting(
        input.reviewThinkingLevel,
      )
      // undefined = leave override unchanged; null/string = set/clear after validate.
      const requestedOverride =
        input.selectedAgentBackend === undefined
          ? undefined
          : yield* normalizeRepositoryAgentBackendOverride(
              input.selectedAgentBackend,
            )
      // undefined = leave guarantee unchanged; null/number = clear/set after validate.
      const requestedGuaranteedMin =
        input.guaranteedMinConcurrentAgentTurns === undefined
          ? undefined
          : yield* normalizeGuaranteedMinAgentTurns(
              input.guaranteedMinConcurrentAgentTurns,
            )
      const now = yield* Clock.currentTimeMillis
      const result = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            // Re-read harness default and repo row inside the txn so concurrent
            // config switches cannot mis-key prefs / flat columns.
            const configRows = yield* sql
              .unsafe(
                `SELECT selected_agent_backend AS selectedAgentBackend,
                        max_concurrent_agent_turns AS maxConcurrentAgentTurns
                 FROM config WHERE id = 'default'`,
              )
              .pipe(Effect.mapError(toDatabaseError))
            const decodedConfigRows =
              yield* decodeRepositorySettingsConfigRows(configRows)
            const configRow = decodedConfigRows[0]
            const harnessDefault = configRow?.selectedAgentBackend ?? "opencode"
            const maxConcurrentAgentTurns =
              configRow?.maxConcurrentAgentTurns ?? 2
            const existingRows = yield* sql
              .unsafe(
                `SELECT forge,
                        issue_tracker AS issueTracker,
                        forge_host AS forgeHost,
                        project_path AS projectPath,
                        selected_agent_backend AS selectedAgentBackend,
                        backend_model_prefs AS backendModelPrefs,
                        guaranteed_min_concurrent_agent_turns AS guaranteedMinConcurrentAgentTurns,
                        automatic_ci_repair AS automaticCiRepair,
                        linear_project_id AS linearProjectId,
                        linear_project_name AS linearProjectName,
                        linear_workflow_statuses AS linearWorkflowStatuses
                 FROM repository WHERE id = ?`,
                [input.repositoryId],
              )
              .pipe(Effect.mapError(toDatabaseError))
            const decodedExistingRows =
              yield* decodeRepositorySettingsRows(existingRows)
            const existing = decodedExistingRows[0]
            if (!existing) {
              return yield* new RepositoryNotFoundError({
                repositoryId: input.repositoryId,
              })
            }
            const nextForge = input.forge ?? existing.forge
            const nextIssueTracker =
              input.issueTracker ??
              (existing.issueTracker === existing.forge
                ? nextForge
                : existing.issueTracker)
            if (nextIssueTracker === "linear" && nextForge !== "github") {
              return yield* new InvalidRepositorySettingsError({
                field: "issueTracker",
                message:
                  "Linear is available only for GitHub-hosted Repositories",
              })
            }
            if (
              isForge(nextIssueTracker) &&
              nextIssueTracker !== nextForge &&
              nextIssueTracker !== existing.issueTracker
            ) {
              return yield* new InvalidRepositorySettingsError({
                field: "issueTracker",
                message:
                  "Forge-hosted Issue Trackers must match the Repository hosting Forge",
              })
            }
            const existingLinearWorkflowStatuses = parseLinearWorkflowStatuses(
              existing.linearWorkflowStatuses,
            )
            let nextLinearProjectId =
              input.linearProjectId === undefined
                ? existing.linearProjectId
                : input.linearProjectId === null ||
                    input.linearProjectId.trim() === ""
                  ? null
                  : input.linearProjectId.trim()
            let nextLinearProjectName =
              input.linearProjectName === undefined
                ? existing.linearProjectName
                : input.linearProjectName === null ||
                    input.linearProjectName.trim() === ""
                  ? null
                  : input.linearProjectName.trim()
            let nextLinearWorkflowStatuses =
              input.linearWorkflowStatuses === undefined
                ? existingLinearWorkflowStatuses
                : input.linearWorkflowStatuses
            if (nextIssueTracker !== "linear") {
              nextLinearProjectId = null
              nextLinearProjectName = null
              nextLinearWorkflowStatuses = []
            }
            if (nextIssueTracker === "linear") {
              if (nextLinearProjectId === null) {
                return yield* new InvalidRepositorySettingsError({
                  field: "linearProjectId",
                  message: "Select a Linear project mapped to this Repository",
                })
              }
              if (nextLinearWorkflowStatuses.length === 0) {
                return yield* new InvalidRepositorySettingsError({
                  field: "linearWorkflowStatuses",
                  message:
                    "Choose In Progress and Done statuses for each Linear team",
                })
              }
              for (const selection of nextLinearWorkflowStatuses) {
                if (
                  selection.teamId.trim() === "" ||
                  selection.inProgressStateId.trim() === "" ||
                  selection.doneStateId.trim() === ""
                ) {
                  return yield* new InvalidRepositorySettingsError({
                    field: "linearWorkflowStatuses",
                    message:
                      "Each Linear team needs In Progress and Done statuses",
                  })
                }
              }
              const mappedRows = (yield* sql
                .unsafe(
                  `SELECT id FROM repository
                   WHERE linear_project_id = ?
                     AND id <> ?
                   LIMIT 1`,
                  [nextLinearProjectId, input.repositoryId],
                )
                .pipe(Effect.mapError(toDatabaseError))) as readonly {
                readonly id: string
              }[]
              if (mappedRows.length > 0) {
                return yield* new InvalidRepositorySettingsError({
                  field: "linearProjectId",
                  message:
                    "That Linear project is already mapped to another Repository",
                })
              }
            }
            const nextForgeHost = requestedForgeHost ?? existing.forgeHost
            const nextProjectPath = requestedProjectPath ?? existing.projectPath
            const identityChanging =
              nextForge !== existing.forge ||
              nextForgeHost !== existing.forgeHost ||
              nextProjectPath.toLowerCase() !==
                existing.projectPath.toLowerCase()
            if (identityChanging) {
              const workItemRows = (yield* sql
                .unsafe(
                  `SELECT COUNT(*) AS count FROM work_item
                   WHERE repository_id = ?`,
                  [input.repositoryId],
                )
                .pipe(Effect.mapError(toDatabaseError))) as readonly {
                readonly count: number
              }[]
              const workItemCount = readCount(workItemRows)
              if (workItemCount > 0) {
                return yield* new RepositoryIdentityChangeBlockedError({
                  repositoryId: input.repositoryId,
                  workItemCount,
                  message: `Cannot change Repository Forge identity while ${workItemCount} Work Item(s) exist on this Repository`,
                })
              }
              const duplicateRows = (yield* sql
                .unsafe(
                  `SELECT id FROM repository
                   WHERE forge = ?
                     AND forge_host = ?
                     AND lower(project_path) = lower(?)
                     AND id <> ?
                   LIMIT 1`,
                  [
                    nextForge,
                    nextForgeHost,
                    nextProjectPath,
                    input.repositoryId,
                  ],
                )
                .pipe(Effect.mapError(toDatabaseError))) as readonly {
                readonly id: string
              }[]
              if (duplicateRows.length > 0) {
                return yield* new RepositoryAlreadyExistsError({
                  forge: nextForge,
                  forgeHost: nextForgeHost,
                  projectPath: nextProjectPath,
                })
              }
            }
            const previousOverride = existing.selectedAgentBackend ?? null
            const nextOverride =
              requestedOverride === undefined
                ? previousOverride
                : requestedOverride
            const overrideChanging = nextOverride !== previousOverride
            if (overrideChanging) {
              const count = yield* countBlockingUnfinishedForRepository(
                input.repositoryId,
              )
              if (count > 0) {
                return yield* new AgentBackendChangeBlockedError({
                  message: `Cannot change Repository Agent Backend while ${count} Work Item(s) are unfinished on this Repository`,
                  unfinishedWorkItemCount: count,
                  scope: "repository",
                  repositoryId: input.repositoryId,
                })
              }
            }
            const previousGuaranteedMin =
              existing.guaranteedMinConcurrentAgentTurns ?? null
            const nextGuaranteedMin =
              requestedGuaranteedMin === undefined
                ? previousGuaranteedMin
                : requestedGuaranteedMin
            const guaranteedMinRaised =
              (nextGuaranteedMin ?? 0) > (previousGuaranteedMin ?? 0)
            if (guaranteedMinRaised) {
              const otherRepoSumResult = yield* sql
                .unsafe(
                  `SELECT COALESCE(SUM(guaranteed_min_concurrent_agent_turns), 0) AS sum
                   FROM repository
                   WHERE id <> ?
                     AND guaranteed_min_concurrent_agent_turns IS NOT NULL`,
                  [input.repositoryId],
                )
                .pipe(Effect.mapError(toDatabaseError))
              const otherRepoSumRows =
                yield* decodeGuaranteedMinSumRows(otherRepoSumResult)
              const otherRepoSum = otherRepoSumRows[0]?.sum ?? 0
              const totalGuaranteed = otherRepoSum + (nextGuaranteedMin ?? 0)
              if (totalGuaranteed > maxConcurrentAgentTurns) {
                return yield* new GuaranteedMinAgentTurnsExceedsCapError({
                  message: `Cannot set guaranteed-minimum Agent Turns to ${nextGuaranteedMin}: the sum of all Repositories' guarantees (${totalGuaranteed}) would exceed maxConcurrentAgentTurns (${maxConcurrentAgentTurns})`,
                  maxConcurrentAgentTurns,
                  sumOfGuaranteedMinConcurrentAgentTurns: totalGuaranteed,
                })
              }
            }
            const effectiveBackend = effectiveAgentBackend(
              nextOverride,
              harnessDefault,
            )
            const prefsMap = parseBackendModelPrefsMap(
              existing.backendModelPrefs ?? "{}",
            )
            // Model settings write to the effective backend's map entry.
            prefsMap[effectiveBackend] = {
              defaultModel,
              defaultThinkingLevel,
              reviewModel,
              reviewThinkingLevel,
            }
            // When only the override changes, flat columns should still reflect
            // the (possibly empty) prefs for the new effective backend — which
            // we just wrote from this request's model fields.
            const backendModelPrefs = serializeBackendModelPrefsMap(prefsMap)
            // Omitted leaves the stored opt-in. Allowed on every Forge.
            const nextAutomatic =
              input.automaticCiRepair ?? existing.automaticCiRepair
            const updatedRows = yield* sql
              .unsafe(
                `UPDATE repository
             SET forge = ?,
                 issue_tracker = ?,
                 forge_host = ?,
                 project_path = ?,
                 ${
                   identityChanging
                     ? `saved_pull_request_count = NULL,
                 pull_request_count_observed_at = NULL,
                 pull_request_count_attempt_id = NULL,
                 pull_request_count_attempted_at = NULL,
                 credential_configured = NULL,
                 credential_secret_name = NULL,`
                     : ""
                 }
                 paused = ?,
                 selected_agent_backend = ?,
                 default_model = ?,
                 default_thinking_level = ?,
                 review_model = ?,
                 review_thinking_level = ?,
                 backend_model_prefs = ?,
                 merge_policy = ?,
                 guaranteed_min_concurrent_agent_turns = ?,
                 include_all_issue_authors = ?,
                 wait_for_ready_for_review_checks = ?,
                 automatic_ci_repair = ?,
                 linear_project_id = ?,
                 linear_project_name = ?,
                 linear_workflow_statuses = ?,
                 updated_at = ?
             WHERE id = ?
             RETURNING ${repositorySelectColumns}`,
                [
                  nextForge,
                  nextIssueTracker,
                  nextForgeHost,
                  nextProjectPath,
                  input.paused,
                  nextOverride,
                  defaultModel,
                  defaultThinkingLevel,
                  reviewModel,
                  reviewThinkingLevel,
                  backendModelPrefs,
                  input.mergePolicy,
                  nextGuaranteedMin,
                  input.includeAllIssueAuthors,
                  input.waitForReadyForReviewChecks,
                  nextAutomatic,
                  nextLinearProjectId,
                  nextLinearProjectName,
                  JSON.stringify(nextLinearWorkflowStatuses),
                  now,
                  input.repositoryId,
                ],
              )
              .pipe(Effect.mapError(toDatabaseError))
            // An identity round trip must retire the old observation revision
            // even when the operator keeps the saved definitions.
            if (
              input.selectedCiGateDefinitions !== undefined ||
              identityChanging
            ) {
              yield* replaceCiGateDefinitions({
                repositoryId: input.repositoryId,
                definitions:
                  input.selectedCiGateDefinitions ??
                  (yield* listCiGateDefinitions(input.repositoryId)),
                now,
              })
            }
            return updatedRows
          }),
        )
        .pipe(
          Effect.mapError((error: unknown) => {
            if (
              typeof error === "object" &&
              error !== null &&
              "_tag" in error
            ) {
              const tag = (error as { _tag: string })._tag
              if (
                tag === "RepositoryNotFoundError" ||
                tag === "DatabaseError" ||
                tag === "AgentBackendChangeBlockedError" ||
                tag === "RepositoryIdentityChangeBlockedError" ||
                tag === "RepositoryAlreadyExistsError" ||
                tag === "InvalidRepositorySettingsError" ||
                tag === "GuaranteedMinAgentTurnsExceedsCapError"
              ) {
                return error as
                  | RepositoryNotFoundError
                  | DatabaseError
                  | AgentBackendChangeBlockedError
                  | RepositoryIdentityChangeBlockedError
                  | RepositoryAlreadyExistsError
                  | InvalidRepositorySettingsError
                  | GuaranteedMinAgentTurnsExceedsCapError
              }
            }
            if (isUniqueConstraint(error as SqlError)) {
              return new RepositoryAlreadyExistsError({
                forge: input.forge ?? "github",
                forgeHost: requestedForgeHost ?? "",
                projectPath: requestedProjectPath ?? "",
              })
            }
            return toDatabaseError(error as SqlError)
          }),
        )

      const decoded = yield* decodeRepositoryRows(result)
      const row = decoded[0]
      if (!row) {
        return yield* new RepositoryNotFoundError({
          repositoryId: input.repositoryId,
        })
      }

      const repository = toRepositoryRecord(row)
      yield* publishRepositoryChanged()
      // Cards show the CI Gate selection and link to the forge project.
      yield* publishPipelineChanged()
      return repository
    })

    const setRepositoryPaused = Effect.fn("DbService.setRepositoryPaused")(
      function* (repositoryId: string, paused: boolean) {
        const now = yield* Clock.currentTimeMillis
        const result = yield* sql
          .unsafe(
            `UPDATE repository
             SET paused = ?,
                 updated_at = ?
             WHERE id = ?
             RETURNING ${repositorySelectColumns}`,
            [paused, now, repositoryId],
          )
          .pipe(Effect.mapError(toDatabaseError))

        const decoded = yield* decodeRepositoryRows(result)
        const row = decoded[0]
        if (!row) {
          return yield* new RepositoryNotFoundError({ repositoryId })
        }

        const repository = toRepositoryRecord(row)
        yield* publishRepositoryChanged()
        return repository
      },
    )

    const pauseRepository = Effect.fn("DbService.pauseRepository")(function* (
      repositoryId: string,
    ) {
      return yield* setRepositoryPaused(repositoryId, true)
    })

    const unpauseRepository = Effect.fn("DbService.unpauseRepository")(
      function* (repositoryId: string) {
        return yield* setRepositoryPaused(repositoryId, false)
      },
    )

    const listRepositories: Effect.Effect<
      readonly RepositoryRecord[],
      DatabaseError
    > = Effect.gen(function* () {
      const repositories = yield* sql
        .unsafe(
          `SELECT ${repositorySelectColumns}
           FROM repository
           ORDER BY forge ASC, forge_host ASC, lower(project_path) ASC`,
        )
        .pipe(Effect.mapError(toDatabaseError))

      const decoded = yield* decodeRepositoryRows(repositories)
      return decoded.map((row) => toRepositoryRecord(row))
    }).pipe(Effect.withSpan("DbService.listRepositories"))

    const loadCiGateSelection = Effect.fn("DbService.loadCiGateSelection")(
      function* (repositoryId: string) {
        yield* ensureRepositoryExists(repositoryId)
        const rows = yield* sql
          .unsafe(
            `SELECT id, identity,
                    display_label,
                    kind,
                    diagnostic_metadata
             FROM ci_gate_definition
             WHERE repository_id = ?
             ORDER BY display_label COLLATE NOCASE, identity`,
            [repositoryId],
          )
          .pipe(Effect.mapError(toDatabaseError))
        const selected = yield* decodeCiGateDefinitionRows(rows)
        // Replacement gives every row a fresh id, even for A -> B -> A.
        return {
          revision: selected[0]?.id ?? null,
          definitions: selected.map(({ id: _id, ...definition }) => definition),
        }
      },
    )
    const listCiGateDefinitions = (repositoryId: string) =>
      loadCiGateSelection(repositoryId).pipe(
        Effect.map(({ definitions }) => definitions),
      )

    const loadIncidentDefinitions = Effect.fn(
      "DbService.loadIncidentDefinitions",
    )(function* (incidentId: string) {
      const rows = yield* sql
        .unsafe(
          `SELECT definition_identity,
                  display_label,
                  first_failed_run_identity,
                  first_failed_run_html_url,
                  first_failed_job_name,
                  first_failed_job_html_url,
                  joined_at
           FROM ci_failure_incident_definition
           WHERE incident_id = ?
           ORDER BY joined_at ASC, definition_identity ASC`,
          [incidentId],
        )
        .pipe(Effect.mapError(toDatabaseError))
      return yield* decodeCiFailureIncidentDefinitionRows(rows)
    })

    const toIncidentRecord = (
      row: CiFailureIncidentSqlRow,
      definitions: readonly CiFailureIncidentDefinitionRecord[],
    ): CiFailureIncidentRecord => ({
      id: row.id,
      repositoryId: row.repositoryId,
      status: row.status,
      openedAt: row.openedAt,
      resolvedAt: row.resolvedAt,
      recoveryReason: row.recoveryReason,
      summary: row.summary,
      definitions: [...definitions],
    })

    const loadIncidentByQuery = Effect.fn("DbService.loadIncidentByQuery")(
      function* (query: string, params: readonly unknown[]) {
        const rows = yield* sql
          .unsafe(query, params)
          .pipe(Effect.mapError(toDatabaseError))
        const decoded = yield* decodeCiFailureIncidentRows(rows)
        const row = decoded[0]
        if (row === undefined) {
          return null
        }
        const definitions = yield* loadIncidentDefinitions(row.id)
        return toIncidentRecord(row, definitions)
      },
    )

    const loadCiGateSnapshot = Effect.fn("DbService.loadCiGateSnapshot")(
      function* (repositoryId: string) {
        yield* ensureRepositoryExists(repositoryId)
        const stateRows = yield* sql
          .unsafe(
            `SELECT repository_id,
                    default_branch,
                    last_observed_at
             FROM ci_gate_state
             WHERE repository_id = ?
             LIMIT 1`,
            [repositoryId],
          )
          .pipe(Effect.mapError(toDatabaseError))
        const states = yield* decodeCiGateStateRows(stateRows)
        const observationRows = yield* sql
          .unsafe(
            `SELECT definition_identity,
                    last_observed_at,
                    last_run_identity,
                    last_run_html_url,
                    last_head_sha,
                    last_head_ref,
                    last_event,
                    last_raw_status,
                    last_raw_conclusion,
                    last_run_created_at,
                    last_run_updated_at,
                    failure_latched,
                    latched_run_identity,
                    latched_run_html_url,
                    observation_error,
                    observation_error_kind,
                    last_run_order_key,
                    latched_run_order_key,
                    last_early_job_failure
             FROM ci_gate_definition_observation
             WHERE repository_id = ?
             ORDER BY definition_identity ASC`,
            [repositoryId],
          )
          .pipe(Effect.mapError(toDatabaseError))
        const observations =
          yield* decodeCiGateDefinitionObservationRows(observationRows)
        const activeIncident = yield* loadIncidentByQuery(
          `SELECT id, repository_id, status, opened_at, resolved_at,
                  recovery_reason, summary
           FROM ci_failure_incident
           WHERE repository_id = ? AND status = 'open'
           ORDER BY opened_at DESC, id DESC
           LIMIT 1`,
          [repositoryId],
        )
        const latestResolvedIncident = yield* loadIncidentByQuery(
          `SELECT id, repository_id, status, opened_at, resolved_at,
                  recovery_reason, summary
           FROM ci_failure_incident
           WHERE repository_id = ? AND status = 'resolved'
           ORDER BY resolved_at DESC, opened_at DESC, id DESC
           LIMIT 1`,
          [repositoryId],
        )
        const state = states[0]
        return {
          state:
            state === undefined
              ? null
              : {
                  repositoryId: state.repositoryId,
                  defaultBranch: state.defaultBranch,
                  lastObservedAt: state.lastObservedAt,
                },
          observations,
          activeIncident,
          latestResolvedIncident,
        } satisfies CiGateSnapshotRecord
      },
    )

    const listResolvedCiFailureIncidents = Effect.fn(
      "DbService.listResolvedCiFailureIncidents",
    )(function* (
      repositoryId: string,
      options: { readonly resolvedSinceMs: number },
    ) {
      yield* ensureRepositoryExists(repositoryId)
      const rows = yield* sql
        .unsafe(
          `SELECT id, repository_id, status, opened_at, resolved_at,
                  recovery_reason, summary
           FROM ci_failure_incident
           WHERE repository_id = ? AND status = 'resolved'
             AND resolved_at >= ?
           ORDER BY resolved_at DESC, opened_at DESC, id DESC`,
          [repositoryId, options.resolvedSinceMs],
        )
        .pipe(Effect.mapError(toDatabaseError))
      const decoded = yield* decodeCiFailureIncidentRows(rows)
      const incidents: CiFailureIncidentRecord[] = []
      for (const row of decoded) {
        const definitions = yield* loadIncidentDefinitions(row.id)
        incidents.push(toIncidentRecord(row, definitions))
      }
      return incidents
    })

    const upsertIncident = Effect.fn("DbService.upsertIncident")(function* (
      incident: CiFailureIncidentRecord,
      now: number,
    ) {
      yield* sql
        .unsafe(
          `INSERT INTO ci_failure_incident (
             id, repository_id, status, opened_at, resolved_at,
             recovery_reason, summary, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             status = excluded.status,
             opened_at = excluded.opened_at,
             resolved_at = excluded.resolved_at,
             recovery_reason = excluded.recovery_reason,
             summary = excluded.summary,
             updated_at = excluded.updated_at`,
          [
            incident.id,
            incident.repositoryId,
            incident.status,
            incident.openedAt.getTime(),
            millisOrNull(incident.resolvedAt),
            incident.recoveryReason,
            incident.summary,
            now,
            now,
          ],
        )
        .pipe(Effect.mapError(toDatabaseError))
      yield* sql
        .unsafe(
          `DELETE FROM ci_failure_incident_definition WHERE incident_id = ?`,
          [incident.id],
        )
        .pipe(Effect.mapError(toDatabaseError))
      for (const definition of incident.definitions) {
        yield* sql
          .unsafe(
            `INSERT INTO ci_failure_incident_definition (
               incident_id, definition_identity, display_label,
               first_failed_run_identity, first_failed_run_html_url,
               first_failed_job_name, first_failed_job_html_url, joined_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              incident.id,
              definition.identity,
              definition.displayLabel,
              definition.firstFailedRunIdentity,
              definition.firstFailedRunHtmlUrl,
              definition.firstFailedJobName ?? null,
              definition.firstFailedJobHtmlUrl ?? null,
              definition.joinedAt.getTime(),
            ],
          )
          .pipe(Effect.mapError(toDatabaseError))
      }
    })

    const listCiRepairAuthorizations = Effect.fn(
      "DbService.listCiRepairAuthorizations",
    )(function* (workItemId: string) {
      const rows = yield* sql
        .unsafe(
          `SELECT id, repository_id, work_item_id, incident_id, source_action,
                  authorized_at
           FROM ci_repair_authorization
           WHERE work_item_id = ?
           ORDER BY authorized_at ASC, id ASC`,
          [workItemId],
        )
        .pipe(Effect.mapError(toDatabaseError))
      const decoded = yield* decodeCiRepairAuthorizationRows(rows)
      const authorizations: CiRepairAuthorizationRecord[] = []
      for (const row of decoded) {
        const incident = yield* loadIncidentByQuery(
          `SELECT id, repository_id, status, opened_at, resolved_at,
                  recovery_reason, summary
           FROM ci_failure_incident
           WHERE id = ?
           LIMIT 1`,
          [row.incidentId],
        )
        if (incident === null) {
          continue
        }
        authorizations.push({
          id: row.id,
          repositoryId: row.repositoryId,
          workItemId: row.workItemId,
          sourceAction: row.sourceAction,
          authorizedAt: row.authorizedAt,
          incident,
        })
      }
      return authorizations
    })

    const commitCiGateSnapshot = Effect.fn("DbService.commitCiGateSnapshot")(
      function* (input: CommitCiGateSnapshotInput) {
        yield* ensureRepositoryExists(input.repositoryId)
        const now = yield* Clock.currentTimeMillis
        const committed = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              // Check in the same transaction as the latch and incident writes.
              const expected = input.expectedSelection
              if (expected !== undefined) {
                const current = yield* sql`
                  SELECT 1 FROM repository
                  WHERE id = ${input.repositoryId}
                    AND forge = ${expected.forge}
                    AND forge_host = ${expected.forgeHost}
                    AND lower(project_path) = lower(${expected.projectPath})
                    AND (SELECT id FROM ci_gate_definition
                         WHERE repository_id = ${input.repositoryId}
                         ORDER BY display_label COLLATE NOCASE, identity LIMIT 1)
                        IS ${expected.revision}
                `.pipe(Effect.mapError(toDatabaseError))
                if (current.length === 0) return null
              }
              const before = pipelineCiGate(
                yield* loadCiGateSnapshot(input.repositoryId),
              )
              yield* sql
                .unsafe(
                  `INSERT INTO ci_gate_state (
                     repository_id, default_branch, last_observed_at,
                     created_at, updated_at
                   ) VALUES (?, ?, ?, ?, ?)
                   ON CONFLICT(repository_id) DO UPDATE SET
                     default_branch = excluded.default_branch,
                     last_observed_at = excluded.last_observed_at,
                     updated_at = excluded.updated_at`,
                  [
                    input.repositoryId,
                    input.defaultBranch,
                    millisOrNull(input.lastObservedAt),
                    now,
                    now,
                  ],
                )
                .pipe(Effect.mapError(toDatabaseError))
              yield* sql
                .unsafe(
                  `DELETE FROM ci_gate_definition_observation
                   WHERE repository_id = ?`,
                  [input.repositoryId],
                )
                .pipe(Effect.mapError(toDatabaseError))
              for (const observation of input.observations) {
                yield* sql
                  .unsafe(
                    `INSERT INTO ci_gate_definition_observation (
                       id, repository_id, definition_identity,
                       last_observed_at, last_run_identity, last_run_html_url,
                       last_head_sha, last_head_ref, last_event,
                       last_raw_status, last_raw_conclusion,
                       last_run_created_at, last_run_updated_at,
                       failure_latched, latched_run_identity,
                       latched_run_html_url, observation_error,
                       observation_error_kind, last_run_order_key,
                       latched_run_order_key, last_early_job_failure,
                       created_at, updated_at
                     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                      `cgo-${ulid()}`,
                      input.repositoryId,
                      observation.identity,
                      millisOrNull(observation.lastObservedAt),
                      observation.lastRunIdentity,
                      observation.lastRunHtmlUrl,
                      observation.lastHeadSha,
                      observation.lastHeadRef,
                      observation.lastEvent,
                      observation.lastRawStatus,
                      observation.lastRawConclusion,
                      millisOrNull(observation.lastRunCreatedAt),
                      millisOrNull(observation.lastRunUpdatedAt),
                      observation.failureLatched ? 1 : 0,
                      observation.latchedRunIdentity,
                      observation.latchedRunHtmlUrl,
                      observation.observationError,
                      observation.observationErrorKind,
                      observation.lastRunOrderKey ?? null,
                      observation.latchedRunOrderKey ?? null,
                      observation.lastEarlyJobFailure === true ? 1 : 0,
                      now,
                      now,
                    ],
                  )
                  .pipe(Effect.mapError(toDatabaseError))
              }
              for (const incident of input.incidentsToUpsert) {
                yield* upsertIncident(incident, now)
              }
              const after = pipelineCiGate(
                yield* loadCiGateSnapshot(input.repositoryId),
              )
              return { pipelineChanged: after !== before }
            }),
          )
          .pipe(
            Effect.mapError((error: unknown) => {
              if (
                typeof error === "object" &&
                error !== null &&
                "_tag" in error
              ) {
                const tag = (error as { _tag: string })._tag
                if (
                  tag === "RepositoryNotFoundError" ||
                  tag === "DatabaseError"
                ) {
                  return error as RepositoryNotFoundError | DatabaseError
                }
              }
              return toDatabaseError(error as SqlError)
            }),
          )
        if (committed === null) {
          return yield* new StaleCiGateSelectionError({
            repositoryId: input.repositoryId,
          })
        }
        yield* publishRepositoryChanged()
        if (committed.pipelineChanged) yield* publishPipelineChanged()
      },
    )

    const ensureRepositoryExists = Effect.fn(
      "DbService.ensureRepositoryExists",
    )(function* (repositoryId: string) {
      const repository = yield* sql`
          SELECT id FROM repository WHERE id = ${repositoryId} LIMIT 1
        `.pipe(Effect.mapError(toDatabaseError))

      if (!repository[0]) {
        return yield* new RepositoryNotFoundError({ repositoryId })
      }
    })

    const removeRepository = Effect.fn("DbService.removeRepository")(function* (
      repositoryId: string,
    ) {
      const now = yield* Clock.currentTimeMillis
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const runningRows = yield* sql
              .unsafe(
                `SELECT step_run.id AS step_run_id, step_run.work_item_id AS work_item_id
                 FROM step_run
                 INNER JOIN work_item ON work_item.id = step_run.work_item_id
                 WHERE work_item.repository_id = ?
                   AND step_run.status = 'running'
                 ORDER BY step_run.queued_at ASC, step_run.id ASC
                 LIMIT 1`,
                [repositoryId],
              )
              .pipe(Effect.mapError(toDatabaseError))
            const running = yield* decodeRunningStepRows(runningRows)

            if (running[0]) {
              return yield* new RepositoryHasRunningStepError({
                repositoryId,
                stepRunId: running[0].stepRunId,
                workItemId: running[0].workItemId,
              })
            }

            yield* sql.unsafe(
              `UPDATE step_run
                 SET status = 'cancelled',
                     finished_at = ?,
                     reason_code = 'repository_removed',
                     reason_message = 'Repository was removed before the Step Run started',
                     updated_at = ?
                 WHERE status = 'queued'
                   AND work_item_id IN (
                     SELECT id FROM work_item WHERE repository_id = ?
                   )`,
              [now, now, repositoryId],
            )

            yield* sql.unsafe(
              `DELETE FROM job_queue
                 WHERE id IN (
                   SELECT step_run.queue_job_id
                   FROM step_run
                   INNER JOIN work_item ON work_item.id = step_run.work_item_id
                   WHERE work_item.repository_id = ?
                     AND step_run.queue_job_id IS NOT NULL
                 )`,
              [repositoryId],
            )

            yield* sql.unsafe(
              `UPDATE work_item
                 SET state = 'abandoned',
                     state_ready_at = ?,
                     updated_at = ?
                 WHERE repository_id = ?
                   AND state NOT IN ('complete', 'failed', 'abandoned', 'needs_human')`,
              [now, now, repositoryId],
            )

            yield* sql.unsafe(
              `DELETE FROM step_run
                 WHERE work_item_id IN (
                   SELECT id FROM work_item WHERE repository_id = ?
                 )`,
              [repositoryId],
            )

            yield* sql`DELETE FROM work_item WHERE repository_id = ${repositoryId}`

            yield* sql.unsafe(
              `DELETE FROM issue_dependency
               WHERE issue_id IN (
                 SELECT id FROM issue WHERE repository_id = ?
               )`,
              [repositoryId],
            )
            yield* sql`DELETE FROM issue WHERE repository_id = ${repositoryId}`
            const result = yield* sql`
              DELETE FROM repository WHERE id = ${repositoryId} RETURNING id
            `

            if (!result[0]) {
              return yield* new RepositoryNotFoundError({ repositoryId })
            }
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error instanceof RepositoryNotFoundError ||
            error instanceof RepositoryHasRunningStepError ||
            error instanceof DatabaseError
              ? error
              : toDatabaseError(error),
          ),
        )
      yield* publishRepositoryChanged()
      yield* publishWorkItemsChanged(repositoryId)
    })

    const storeIssue = Effect.fn("DbService.storeIssue")(function* (
      input: StoreIssueInput,
    ) {
      if (!Number.isSafeInteger(input.issueNumber) || input.issueNumber <= 0) {
        return yield* new InvalidIssueInputError({
          field: "issueNumber",
          message: "issueNumber must be a positive integer",
        })
      }
      if (
        input.issueTracker !== undefined &&
        !isIssueTracker(input.issueTracker)
      ) {
        return yield* new InvalidIssueInputError({
          field: "issueTracker",
          message: "issueTracker must be a supported Issue Tracker",
        })
      }
      if (input.nativeId !== undefined && input.nativeId.trim().length === 0) {
        return yield* new InvalidIssueInputError({
          field: "nativeId",
          message: "nativeId cannot be empty",
        })
      }
      if (
        input.displayId !== undefined &&
        input.displayId.trim().length === 0
      ) {
        return yield* new InvalidIssueInputError({
          field: "displayId",
          message: "displayId cannot be empty",
        })
      }
      if (input.title.trim().length === 0) {
        return yield* new InvalidIssueInputError({
          field: "title",
          message: "title cannot be empty",
        })
      }
      if (input.url.trim().length === 0) {
        return yield* new InvalidIssueInputError({
          field: "url",
          message: "url cannot be empty",
        })
      }
      if (input.state !== "OPEN" && input.state !== "CLOSED") {
        return yield* new InvalidIssueInputError({
          field: "state",
          message: "state must be OPEN or CLOSED",
        })
      }
      if (Number.isNaN(input.githubCreatedAt.getTime())) {
        return yield* new InvalidIssueInputError({
          field: "githubCreatedAt",
          message: "githubCreatedAt must be a valid date",
        })
      }

      if (
        input.parent !== null &&
        (!Number.isSafeInteger(input.parent.issueNumber) ||
          input.parent.issueNumber <= 0 ||
          !URL.canParse(input.parent.issueUrl))
      ) {
        return yield* new InvalidIssueInputError({
          field: "parent",
          message: "parent must have a positive issue number and valid URL",
        })
      }
      if (
        input.parentPosition !== null &&
        (!Number.isSafeInteger(input.parentPosition) ||
          input.parentPosition < 0)
      ) {
        return yield* new InvalidIssueInputError({
          field: "parentPosition",
          message: "parentPosition must be a non-negative integer or null",
        })
      }

      for (const dependency of input.blockedBy) {
        if (
          !Number.isSafeInteger(dependency.issueNumber) ||
          dependency.issueNumber <= 0
        ) {
          return yield* new InvalidIssueInputError({
            field: "blockedBy",
            message: "blockedBy issue numbers must be positive integers",
          })
        }
        if (!URL.canParse(dependency.issueUrl)) {
          return yield* new InvalidIssueInputError({
            field: "blockedBy",
            message: "blockedBy issue URLs must be valid URLs",
          })
        }
      }

      yield* ensureRepositoryExists(input.repositoryId)
      const trackerRows = yield* sql
        .unsafe(`SELECT issue_tracker FROM repository WHERE id = ? LIMIT 1`, [
          input.repositoryId,
        ])
        .pipe(Effect.mapError(toDatabaseError))
      const decodedTracker = yield* Schema.decodeUnknownEffect(
        Schema.Array(
          Schema.Struct({ issueTracker: IssueTracker }).pipe(
            Schema.encodeKeys({ issueTracker: "issue_tracker" }),
          ),
        ),
      )(trackerRows).pipe(Effect.mapError(toSchemaDatabaseError))
      const repositoryTracker = decodedTracker[0]?.issueTracker
      if (repositoryTracker === undefined) {
        return yield* new DatabaseError({
          message: `Repository ${input.repositoryId} has an invalid Issue Tracker`,
        })
      }
      const issueTracker = input.issueTracker ?? repositoryTracker
      const identity = persistedIssueIdentity({
        issueNumber: input.issueNumber,
        nativeId: input.nativeId?.trim(),
        displayId: input.displayId?.trim(),
      })
      const parent =
        input.parent === null ? null : completeIssueReference(input.parent)

      const now = yield* Clock.currentTimeMillis
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const issueAuthor =
              input.issueAuthor === null
                ? null
                : input.issueAuthor.trim() || null

            const result = yield* sql
              .unsafe(
                `INSERT INTO issue (
               id, repository_id, issue_number, issue_tracker,
                issue_native_id, issue_display_id, title, body, url, state,
                github_created_at, issue_author, parent_issue_number,
                 parent_issue_url, parent_native_id, parent_display_id,
                 parent_position, has_children, is_backlog,
                 created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (repository_id, issue_tracker, issue_native_id) DO UPDATE SET
               issue_number = excluded.issue_number,
               issue_tracker = excluded.issue_tracker,
               issue_native_id = excluded.issue_native_id,
               issue_display_id = excluded.issue_display_id,
               title = excluded.title,
               body = excluded.body,
               url = excluded.url,
                state = excluded.state,
                github_created_at = excluded.github_created_at,
                 issue_author = excluded.issue_author,
                 parent_issue_number = excluded.parent_issue_number,
                 parent_issue_url = excluded.parent_issue_url,
                 parent_native_id = excluded.parent_native_id,
                 parent_display_id = excluded.parent_display_id,
                 parent_position = excluded.parent_position,
                 has_children = excluded.has_children,
                 is_backlog = excluded.is_backlog,
                 updated_at = excluded.updated_at
              RETURNING ${issueSelectColumns}`,
                [
                  `issue-${ulid()}`,
                  input.repositoryId,
                  input.issueNumber,
                  issueTracker,
                  identity.nativeId,
                  identity.displayId,
                  input.title,
                  input.body,
                  input.url,
                  input.state,
                  input.githubCreatedAt.getTime(),
                  issueAuthor,
                  parent?.issueNumber ?? null,
                  parent?.issueUrl ?? null,
                  parent?.nativeId ?? null,
                  parent?.displayId ?? null,
                  input.parentPosition,
                  input.hasChildren,
                  input.isBacklog ?? false,
                  now,
                  now,
                ],
              )
              .pipe(Effect.mapError(toDatabaseError))

            const decoded = yield* decodeIssueRows(result)
            const row = decoded[0]
            if (!row) {
              return yield* new DatabaseError({
                message: "No issue returned from upsert",
              })
            }

            yield* sql`
              DELETE FROM issue_dependency WHERE issue_id = ${row.id}
            `.pipe(Effect.mapError(toDatabaseError))
            const dependencies = [
              ...new Map(
                input.blockedBy.map((dependency) => [
                  dependency.issueUrl,
                  completeIssueReference(dependency),
                ]),
              ).values(),
            ].sort(
              (left, right) =>
                left.issueNumber - right.issueNumber ||
                left.issueUrl.localeCompare(right.issueUrl),
            )
            for (const dependency of dependencies) {
              yield* sql
                .unsafe(
                  `INSERT INTO issue_dependency (
                 id, issue_id, blocking_issue_number,
                 blocking_issue_url, blocking_native_id, blocking_display_id,
                 created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
                  [
                    `issue-dependency-${ulid()}`,
                    row.id,
                    dependency.issueNumber,
                    dependency.issueUrl,
                    dependency.nativeId,
                    dependency.displayId,
                    now,
                  ],
                )
                .pipe(Effect.mapError(toDatabaseError))
            }

            return IssueRecord.make(toIssueRecord(row, dependencies))
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error instanceof DatabaseError ||
            error instanceof InvalidIssueInputError ||
            error instanceof RepositoryNotFoundError
              ? error
              : toDatabaseError(error),
          ),
          Effect.tap(() => recordIssuesChanged(input.repositoryId)),
        )
    })

    const listIssues = Effect.fn("DbService.listIssues")(function* (
      repositoryId: string,
      options?: { readonly includeBacklog: true },
    ) {
      yield* ensureRepositoryExists(repositoryId)

      const issues = yield* sql
        .unsafe(
          `SELECT ${issueSelectColumns}
             FROM issue WHERE repository_id = ? AND (is_backlog = 0 OR ?)
             ORDER BY issue_number ASC`,
          [repositoryId, options?.includeBacklog ?? false],
        )
        .pipe(Effect.mapError(toDatabaseError))

      const dependencyRows = yield* sql
        .unsafe(
          `SELECT d.issue_id, d.blocking_issue_number,
               d.blocking_issue_url, d.blocking_native_id,
               d.blocking_display_id
             FROM issue_dependency d
             INNER JOIN issue i ON i.id = d.issue_id
             WHERE i.repository_id = ?
             ORDER BY d.blocking_issue_number ASC,
               d.blocking_issue_url ASC`,
          [repositoryId],
        )
        .pipe(Effect.mapError(toDatabaseError))
      const dependencies = yield* decodeIssueDependencyRows(dependencyRows)
      const dependenciesByIssue = new Map<string, IssueDependency[]>()
      for (const dependency of dependencies) {
        const records = dependenciesByIssue.get(dependency.issueId) ?? []
        records.push(
          completeIssueReference({
            issueNumber: dependency.issueNumber,
            issueUrl: dependency.issueUrl,
            nativeId: dependency.nativeId,
            displayId: dependency.displayId,
          }),
        )
        dependenciesByIssue.set(dependency.issueId, records)
      }

      const decodedIssues = yield* decodeIssueRows(issues)
      return decodedIssues.map((issue) =>
        IssueRecord.make(
          toIssueRecord(issue, dependenciesByIssue.get(issue.id) ?? []),
        ),
      )
    })

    const listWorkItemPullRequests = Effect.fn(
      "DbService.listWorkItemPullRequests",
    )(function* (repositoryId: string) {
      yield* ensureRepositoryExists(repositoryId)
      const rows = yield* sql
        .unsafe(
          `SELECT issue_number, pull_request_number
             FROM work_item
             WHERE repository_id = ? AND pull_request_number IS NOT NULL
               AND origin = 'issue'
             ORDER BY issue_number ASC, pull_request_number ASC`,
          [repositoryId],
        )
        .pipe(Effect.mapError(toDatabaseError))

      const decoded = yield* decodeWorkItemPullRequestRows(rows)
      return decoded.map((row) =>
        WorkItemPullRequest.make({
          issueNumber: row.issueNumber,
          pullRequestNumber: row.pullRequestNumber,
        }),
      )
    })

    const listUnfinishedCreatePrWorkItems = Effect.fn(
      "DbService.listUnfinishedCreatePrWorkItems",
    )(function* (repositoryId: string) {
      yield* ensureRepositoryExists(repositoryId)
      const rows = yield* sql
        .unsafe(
          `SELECT id, issue_number
             FROM work_item
             WHERE repository_id = ?
               AND state = 'create_pr'
               AND origin = 'issue'
             ORDER BY issue_number ASC, id ASC`,
          [repositoryId],
        )
        .pipe(Effect.mapError(toDatabaseError))

      const decoded = yield* decodeUnfinishedCreatePrWorkItemRows(rows)
      return decoded.map((row) =>
        UnfinishedCreatePrWorkItem.make({
          workItemId: row.workItemId,
          issueNumber: row.issueNumber,
        }),
      )
    })

    const listActiveWorkItemIssueNumbers = Effect.fn(
      "DbService.listActiveWorkItemIssueNumbers",
    )(function* (repositoryId: string) {
      yield* ensureRepositoryExists(repositoryId)
      const exemptStates = COMPETING_PULL_REQUEST_EXEMPT_STATES.map(
        () => "?",
      ).join(", ")
      const rows = yield* sql
        .unsafe(
          `SELECT DISTINCT issue_number AS issueNumber
             FROM work_item
             WHERE repository_id = ?
               AND origin = 'issue'
               AND state NOT IN (${exemptStates})
             ORDER BY issue_number ASC`,
          [repositoryId, ...COMPETING_PULL_REQUEST_EXEMPT_STATES],
        )
        .pipe(Effect.mapError(toDatabaseError))
      const decoded = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ issueNumber: Schema.Int })),
      )(rows).pipe(Effect.mapError(toSchemaDatabaseError))
      return decoded.map(({ issueNumber }) => issueNumber)
    })

    const deleteIssue = Effect.fn("DbService.deleteIssue")(function* (
      repositoryId: string,
      issueNumber: number,
    ) {
      yield* ensureRepositoryExists(repositoryId)
      yield* sql
        .unsafe(
          `DELETE FROM issue_dependency
             WHERE issue_id IN (
               SELECT id FROM issue
               WHERE repository_id = ? AND issue_number = ?
             )`,
          [repositoryId, issueNumber],
        )
        .pipe(Effect.mapError(toDatabaseError))
      yield* sql
        .unsafe(
          `DELETE FROM issue
             WHERE repository_id = ? AND issue_number = ?`,
          [repositoryId, issueNumber],
        )
        .pipe(Effect.mapError(toDatabaseError))
      yield* recordIssuesChanged(repositoryId)
    })

    const deleteIssueByNativeId = Effect.fn("DbService.deleteIssueByNativeId")(
      function* (
        repositoryId: string,
        issueTracker: IssueTracker,
        nativeId: string,
      ) {
        yield* ensureRepositoryExists(repositoryId)
        yield* sql
          .unsafe(
            `DELETE FROM issue_dependency
             WHERE issue_id IN (
               SELECT id FROM issue
               WHERE repository_id = ? AND issue_tracker = ? AND issue_native_id = ?
             )`,
            [repositoryId, issueTracker, nativeId],
          )
          .pipe(Effect.mapError(toDatabaseError))
        yield* sql
          .unsafe(
            `DELETE FROM issue
             WHERE repository_id = ? AND issue_tracker = ? AND issue_native_id = ?`,
            [repositoryId, issueTracker, nativeId],
          )
          .pipe(Effect.mapError(toDatabaseError))
        yield* recordIssuesChanged(repositoryId)
      },
    )

    const subscriptions = repositorySubscriptions(sql, listIssues)
    const observationRetries = yield* Queue.unbounded<string>()
    const observeWorkItems = (repositoryId: string) =>
      subscriptions.observeWorkItems(repositoryId).pipe(
        Effect.catch(() =>
          Effect.gen(function* () {
            yield* Effect.logWarning("Retrying Work Item observation", {
              repositoryId,
            })
            yield* Queue.offer(observationRetries, repositoryId)
          }),
        ),
      )

    // Reconcile the last durable baselines before exposing DbService to the
    // lifecycle worker. No HTTP calls or replay of existing subscriptions.
    const watchedRepositories = yield* sql<{ repositoryId: string }>`
      SELECT DISTINCT repository_id AS repositoryId FROM repository_subscription`.pipe(
      Effect.mapError(toDatabaseError),
    )
    for (const { repositoryId } of watchedRepositories)
      yield* observeWorkItems(repositoryId)
    yield* Effect.gen(function* () {
      const pending = yield* Queue.takeAll(observationRetries)
      yield* Effect.sleep("1 second")
      for (const repositoryId of new Set(pending))
        yield* observeWorkItems(repositoryId)
    }).pipe(Effect.forever, Effect.forkScoped)
    const markIssuesReconciled = Effect.fn("DbService.markIssuesReconciled")(
      function* (repositoryId: string, reconciledAt: Date) {
        const now = yield* Clock.currentTimeMillis
        const result = yield* sql.unsafe(
          `UPDATE repository
             SET issues_reconciled_at = ?, updated_at = ?
             WHERE id = ?
             RETURNING id`,
          [reconciledAt.getTime(), now, repositoryId],
        )

        if (!result[0]) {
          return yield* new RepositoryNotFoundError({ repositoryId })
        }
        yield* subscriptions.refreshReconciledIssues(repositoryId)
      },
      sql.withTransaction,
      (commit, repositoryId) =>
        commit.pipe(Effect.andThen(observeWorkItems(repositoryId))),
      Effect.mapError((error) =>
        error._tag === "SqlError" ? toDatabaseError(error) : error,
      ),
    )

    const notifyIssuesChanged = Effect.fn("DbService.notifyIssuesChanged")(
      function* (repositoryId: string) {
        yield* publishIssuesChanged(repositoryId)
      },
    )

    const notifyWorkItemsChanged = Effect.fn(
      "DbService.notifyWorkItemsChanged",
    )(function* (repositoryId: string) {
      yield* publishWorkItemsChanged(repositoryId)
      yield* observeWorkItems(repositoryId)
    })

    const notifiesAboutAvailableWork = Effect.fn(
      "DbService.notifiesAboutAvailableWork",
    )((repositoryId: string) =>
      subscriptions
        .notifiesAboutAvailableWork(repositoryId)
        .pipe(Effect.mapError(toDatabaseError)),
    )

    // Commit the attempt before contacting the Forge. Even failed attempts
    // respect the interval, and no database transaction spans the lookup.
    const beginPullRequestCount = Effect.fn("DbService.beginPullRequestCount")(
      function* (repository: RepositoryRecord) {
        const attemptedAt = yield* Clock.currentTimeMillis
        // The clock controls cadence only. Changing projects and back can
        // make two different attempts eligible in the same millisecond.
        const attemptId = ulid()
        const [row] = yield* sql<{ previousCount: number | null }>`
          UPDATE repository SET pull_request_count_attempted_at = ${attemptedAt},
            pull_request_count_attempt_id = ${attemptId}
          WHERE id = ${repository.id} AND forge = ${repository.forge}
            AND forge_host = ${repository.forgeHost}
            AND project_path = ${repository.projectPath} COLLATE NOCASE
            AND (pull_request_count_attempted_at IS NULL
              OR pull_request_count_attempted_at <= ${attemptedAt - pullRequestCountIntervalMs})
          RETURNING saved_pull_request_count AS previousCount`.pipe(
          Effect.mapError(toDatabaseError),
        )
        return row
          ? {
              repository,
              attemptId,
              attemptedAt,
              previousCount: row.previousCount,
            }
          : null
      },
    )

    const savePullRequestCount = Effect.fn("DbService.savePullRequestCount")(
      function* (
        { repository, attemptId, previousCount }: PullRequestCountAttempt,
        count: number,
      ) {
        const observedAt = yield* Clock.currentTimeMillis
        const saved = yield* sql`
          UPDATE repository SET saved_pull_request_count = ${count},
            pull_request_count_observed_at = ${observedAt},
            pull_request_count_attempt_id = NULL
          WHERE id = ${repository.id} AND forge = ${repository.forge}
            AND forge_host = ${repository.forgeHost}
            AND project_path = ${repository.projectPath} COLLATE NOCASE
            AND pull_request_count_attempt_id = ${attemptId}
          RETURNING id`.pipe(Effect.mapError(toDatabaseError))
        if (saved.length > 0 && count !== previousCount) {
          yield* publishRepositoryChanged()
        }
      },
    )

    const saveRepositoryCredential = Effect.fn(
      "DbService.saveRepositoryCredential",
    )(function* (repository: RepositoryRecord, configured: boolean) {
      const saved = yield* sql`
        UPDATE repository SET credential_configured = ${configured}
        WHERE id = ${repository.id} AND forge = ${repository.forge}
          AND forge_host = ${repository.forgeHost}
          AND project_path = ${repository.projectPath} COLLATE NOCASE
          AND credential_configured IS NOT ${configured}
        RETURNING id`.pipe(Effect.mapError(toDatabaseError))
      if (saved.length > 0) yield* publishRepositoryChanged()
    })

    const recordGitHubAuthentication = Effect.fn(
      "DbService.recordGitHubAuthentication",
    )(function* (outcome: "succeeded" | "failed") {
      const changed = yield* (
        outcome === "failed"
          ? sql`INSERT INTO github_authentication_failure (credential)
              VALUES (${GITHUB_CLI_CREDENTIAL}) ON CONFLICT DO NOTHING RETURNING credential`
          : sql`DELETE FROM github_authentication_failure
              WHERE credential = ${GITHUB_CLI_CREDENTIAL} RETURNING credential`
      ).pipe(Effect.mapError(toDatabaseError))
      if (changed.length > 0) yield* publishRepositoryChanged()
    })

    const listGitHubAuthenticationFailures = sql<{
      forgeHost: string
      projectPath: string
    }>`
        SELECT repository.forge_host AS forgeHost,
          repository.project_path AS projectPath
        FROM repository
        INNER JOIN github_authentication_failure AS failure
          ON failure.credential = ${GITHUB_CLI_CREDENTIAL}
        WHERE repository.forge = 'github'
      `.pipe(
      Effect.mapError(toDatabaseError),
      Effect.withSpan("DbService.listGitHubAuthenticationFailures"),
    )

    return DbService.of({
      recordConfirmedMerge: Effect.fn(function* (
        workItemId: string,
        observedPr: number,
      ) {
        const rows = yield* sql<{
          repositoryId: string
        }>`UPDATE work_item SET confirmed_merge_pr_number=${observedPr}
            WHERE id=${workItemId} AND pull_request_number=${observedPr}
              AND confirmed_merge_pr_number IS NOT ${observedPr}
            RETURNING repository_id AS repositoryId`.pipe(
          Effect.mapError(toDatabaseError),
        )
        if (rows[0]) yield* observeWorkItems(rows[0].repositoryId)
      }),
      repositoryChanges: repositoryChangesStream,
      issueChanges: issueChangesStream,
      workItemChanges: workItemChangesStream,
      pipelineChanges: pipelineChangesStream,
      pipelineRevision: Effect.sync(() => getPipelineChanges().revision),
      notifyIssuesChanged,
      notifyWorkItemsChanged,
      notifyRepositoriesChanged: publishRepositoryChanged(),
      notifiesAboutAvailableWork,
      beginPullRequestCount,
      savePullRequestCount,
      saveRepositoryCredential,
      recordGitHubAuthentication,
      listGitHubAuthenticationFailures,
      getConfig,
      getProviderRecoveryMaxWaitMs,
      setProviderRecoveryMaxWaitMs,
      listProviderRecoveryEpisodes,
      getProviderRecoveryEpisode,
      getBackendModelPrefs,
      getRepositoryBackendModelPrefs,
      updateConfig,
      countUnfinishedWorkItems,
      countBlockingUnfinishedForGlobalDefault,
      countBlockingUnfinishedForRepository,
      listSelectedOrInUseBackendIds,
      addRepository,
      updateRepositorySettings,
      listCiGateDefinitions,
      loadCiGateSelection,
      loadCiGateSnapshot,
      listResolvedCiFailureIncidents,
      listCiRepairAuthorizations,
      commitCiGateSnapshot,
      pauseRepository,
      unpauseRepository,
      listRepositories,
      removeRepository,
      storeIssue,
      listIssues,
      listWorkItemPullRequests,
      listActiveWorkItemIssueNumbers,
      listUnfinishedCreatePrWorkItems,
      deleteIssue,
      deleteIssueByNativeId,
      markIssuesReconciled,
    })
  }),
)

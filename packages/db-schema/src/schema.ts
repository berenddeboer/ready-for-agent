import { sql } from "drizzle-orm"
import {
  index,
  integer,
  real,
  snakeCase,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core"
import { ulid } from "ulidx"
import {
  FORGES,
  ISSUE_TRACKERS,
  OPERATIONAL_LIFECYCLE_STEPS,
  WORK_ITEM_ORIGINS,
  WORK_ITEM_STATES,
} from "@ready-for-agent/lifecycle-model"

export const repository = snakeCase.table(
  "repository",
  {
    id: text()
      .primaryKey()
      .$defaultFn(() => `repo-${ulid()}`),
    forge: text({ enum: FORGES }).notNull().default("github"),
    /**
     * Configured Issue Tracker. Adding a Repository selects the hosting Forge.
     */
    issueTracker: text({ enum: ISSUE_TRACKERS }).notNull().default("github"),
    forgeHost: text().notNull().default("github.com"),
    projectPath: text().notNull(),
    localPath: text().notNull().unique(),
    isBare: integer({ mode: "boolean" }).notNull(),
    paused: integer({ mode: "boolean" }).notNull().default(true),
    /**
     * Optional Agent Backend override. Null means inherit harness default.
     * New and migrated rows stay null.
     */
    selectedAgentBackend: text(),
    defaultModel: text(),
    defaultThinkingLevel: text(),
    reviewModel: text(),
    reviewThinkingLevel: text(),
    /**
     * Per-Agent-Backend model preferences (JSON map keyed by backend id).
     * Flat model columns mirror this row's effective backend entry.
     */
    backendModelPrefs: text().notNull().default("{}"),
    /**
     * Three-state Merge Policy. `off` requires a human merge, `classify`
     * runs Decide PR Merge, `always` skips Classify. New Repositories
     * default to `off`.
     */
    mergePolicy: text({ enum: ["off", "classify", "always"] })
      .notNull()
      .default("off"),
    /**
     * Optional guaranteed-minimum concurrent Agent Turns floor. Null means no
     * guarantee — fully fair-share, identical to ordinary contention-based
     * admission. When set, this Repository is admitted up to this many
     * concurrent Agent Turns ahead of fair-share rotation whenever it has
     * pending demand. Honored as a priority claim under contention, not
     * reserved idle capacity: an unmet guarantee with no pending demand does
     * not withhold capacity from other Repositories.
     */
    guaranteedMinConcurrentAgentTurns: integer({ mode: "number" }),
    includeAllIssueAuthors: integer({ mode: "boolean" })
      .notNull()
      .default(false),
    /**
     * When true (default), a known draft-to-ready transition starts a Ready-Phase
     * Status Check Round (90s Check-Start Deadline). When false, settled
     * non-failing draft-phase checks may advance to Decide PR Merge without that wait.
     */
    waitForReadyForReviewChecks: integer({ mode: "boolean" })
      .notNull()
      .default(true),
    /**
     * Opt-in automatic CI repair. Off for existing and new Repositories.
     * When on, a qualifying failure of a selected CI Gate Definition starts a
     * CI Repair Work Item when none is unfinished. Repository Paused does not
     * block that start. Allowed on every Forge.
     */
    automaticCiRepair: integer({ mode: "boolean" }).notNull().default(false),
    /**
     * Mapped Linear project id when Issue Tracker is Linear. Null otherwise.
     * Unique among Repositories when set: one Linear project maps to one
     * Repository.
     */
    linearProjectId: text(),
    linearProjectName: text(),
    /**
     * JSON array of per-team In Progress/Done workflow status selections.
     */
    linearWorkflowStatuses: text().notNull().default("[]"),
    issuesReconciledAt: integer({ mode: "number" }),
    savedPullRequestCount: integer(),
    pullRequestCountObservedAt: integer(),
    pullRequestCountAttemptedAt: integer(),
    pullRequestCountAttemptId: text(),
    /** Last observed credential details, for display only. Null until checked. */
    credentialConfigured: integer({ mode: "boolean" }),
    /** Keymaxxer secret name, never the token. Null for ambient credentials. */
    credentialSecretName: text(),
    createdAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
    updatedAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (t) => [
    uniqueIndex("repository_forge_host_project_path_lower_uidx").on(
      t.forge,
      t.forgeHost,
      sql`lower(${t.projectPath})`,
    ),
    uniqueIndex("repository_linear_project_id_uidx")
      .on(t.linearProjectId)
      .where(
        sql`${t.linearProjectId} IS NOT NULL AND ${t.linearProjectId} != ''`,
      ),
  ],
)

export const config = snakeCase.table("config", {
  id: text().primaryKey().default("default"),
  /** Active Agent Backend for the Harness instance (OpenCode by default). */
  selectedAgentBackend: text().notNull().default("opencode"),
  /** Set only after an operator saves the Harness Agent Backend selection. */
  agentBackendConfiguredAt: integer({ mode: "number" }),
  defaultModel: text(),
  defaultThinkingLevel: text(),
  reviewModel: text(),
  reviewThinkingLevel: text(),
  /**
   * Per-Agent-Backend model preferences (JSON map keyed by backend id).
   * Flat model columns mirror the selected backend entry.
   */
  backendModelPrefs: text().notNull().default("{}"),
  maxConcurrentAgentTurns: integer({ mode: "number" }).notNull().default(2),
  maxConcurrentWorkItems: integer({ mode: "number" }).notNull().default(5),
  remoteExecution: text(),
  /**
   * Maximum elapsed Provider Recovery wait in milliseconds, measured from the
   * episode start. Null means keep retrying.
   */
  providerRecoveryMaxWaitMs: integer({ mode: "number" }),
  createdAt: integer({ mode: "number" })
    .notNull()
    .$defaultFn(() => Date.now()),
  updatedAt: integer({ mode: "number" })
    .notNull()
    .$defaultFn(() => Date.now()),
})

export const issue = snakeCase.table(
  "issue",
  {
    id: text()
      .primaryKey()
      .$defaultFn(() => `issue-${ulid()}`),
    repositoryId: text()
      .notNull()
      .references(() => repository.id, { onDelete: "cascade" }),
    issueNumber: integer().notNull(),
    /**
     * Configured Issue Tracker that sourced this Issue. Distinct from the
     * Repository hosting Forge when they later diverge.
     */
    issueTracker: text({ enum: ISSUE_TRACKERS }).notNull().default("github"),
    /**
     * Tracker-native identity. Existing Forge Issues store the issue number
     * as text; Linear identity is not required to be a positive integer.
     */
    issueNativeId: text().notNull().default(""),
    /**
     * Human-readable identifier. May change without changing native identity.
     */
    issueDisplayId: text().notNull().default(""),
    title: text().notNull(),
    body: text().notNull(),
    url: text().notNull(),
    state: text({ enum: ["OPEN", "CLOSED"] }).notNull(),
    githubCreatedAt: integer({ mode: "number" }).notNull(),
    issueAuthor: text(),
    parentIssueNumber: integer(),
    parentIssueUrl: text(),
    parentNativeId: text(),
    parentDisplayId: text(),
    parentPosition: integer(),
    hasChildren: integer({ mode: "boolean" }).notNull().default(false),
    isBacklog: integer({ mode: "boolean" }).notNull().default(false),
    createdAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
    updatedAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (t) => [
    index("issue_repository_id_issue_number_idx").on(
      t.repositoryId,
      t.issueNumber,
    ),
    uniqueIndex("issue_repository_id_tracker_native_id_uidx").on(
      t.repositoryId,
      t.issueTracker,
      t.issueNativeId,
    ),
  ],
)

export const issueDependency = snakeCase.table(
  "issue_dependency",
  {
    id: text()
      .primaryKey()
      .$defaultFn(() => `issue-dependency-${ulid()}`),
    issueId: text()
      .notNull()
      .references(() => issue.id, { onDelete: "cascade" }),
    blockingIssueNumber: integer().notNull(),
    blockingIssueUrl: text().notNull(),
    blockingNativeId: text().notNull().default(""),
    blockingDisplayId: text().notNull().default(""),
    createdAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (t) => [
    uniqueIndex("issue_dependency_issue_id_blocking_url_uidx").on(
      t.issueId,
      t.blockingIssueUrl,
    ),
  ],
)

/**
 * Background job queue (SQS-style visibility timeout semantics).
 * See xplain: type job queue "qjob"
 */
export const jobQueue = snakeCase.table(
  "job_queue",
  {
    id: text()
      .primaryKey()
      .$defaultFn(() => `qjob-${ulid()}`),
    queue: text().notNull(),
    /**
     * Stable identity for recurring entries. Null for one-shot jobs.
     * Non-null (queue, key) pairs are unique.
     */
    key: text(),
    jobPayload: text({ mode: "json" })
      .$type<Record<string, unknown>>()
      .notNull(),
    jobAttempts: integer({ mode: "number" }).notNull().default(0),
    jobRetryLimit: integer({ mode: "number" }).notNull().default(5),
    availableAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
    lockedUntil: integer({ mode: "number" }),
    createdAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
    updatedAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (t) => [
    index("job_queue_ready_idx").on(
      t.queue,
      t.lockedUntil,
      t.jobAttempts,
      t.availableAt,
    ),
    uniqueIndex("job_queue_queue_key_uidx")
      .on(t.queue, t.key)
      .where(sql`${t.key} IS NOT NULL`),
  ],
)

/**
 * Tracks completed jobs for at-least-once delivery / 2PC with workers.
 * See xplain: type completed job "cj"
 */
export const completedJob = snakeCase.table(
  "completed_job",
  {
    id: text()
      .primaryKey()
      .$defaultFn(() => `cj-${ulid()}`),
    queue: text().notNull(),
    jobId: text().notNull(),
    createdAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
    updatedAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (t) => [uniqueIndex("completed_job_queue_job_id_uidx").on(t.queue, t.jobId)],
)

/**
 * Durable operator-requested implementation attempt for one Issue, or one
 * CI Repair Work Item.
 * See xplain: type work item "wi"
 */
export const workItem = snakeCase.table(
  "work_item",
  {
    id: text()
      .primaryKey()
      .$defaultFn(() => `wi-${ulid()}`),
    repositoryId: text()
      .notNull()
      .references(() => repository.id, { onDelete: "cascade" }),
    /**
     * Only an ordinary Issue Work Item has Issue identity columns. Internal
     * CI Repair and Spec Validation use their own inputs.
     */
    origin: text({ enum: WORK_ITEM_ORIGINS }).notNull().default("issue"),
    /**
     * Positive Issue number for an Issue-origin Work Item. Null otherwise.
     */
    issueNumber: integer(),
    /**
     * Original Issue Source captured at creation. Survives later Repository
     * Issue Tracker changes. Null for internal Work Items.
     */
    issueTracker: text({ enum: ISSUE_TRACKERS }),
    issueNativeId: text(),
    issueDisplayId: text(),
    issueUrl: text(),
    issueTitle: text(),
    pullRequestNumber: integer(),
    confirmedMergePrNumber: integer(),
    /** Active Agent Backend captured at Work Item creation (provenance). */
    agentBackend: text().notNull().default("opencode"),
    /** Implement Remotely: the checkout lives on a MicroVM. Never changes. */
    remote: integer({ mode: "boolean" }).notNull().default(false),
    /**
     * Whether this Work Item has an Explicit Work Item Execution Profile.
     * Existing and ordinary Work Items stay 0 (settings-resolved models).
     */
    executionProfilePresent: integer({ mode: "boolean" })
      .notNull()
      .default(false),
    executionProfileBuildModel: text(),
    executionProfileBuildThinkingLevel: text(),
    executionProfileReviewSameAsBuild: integer({ mode: "boolean" }),
    executionProfileReviewModel: text(),
    executionProfileReviewThinkingLevel: text(),
    state: text({ enum: WORK_ITEM_STATES }).notNull(),
    stateReadyAt: integer({ mode: "number" }).notNull(),
    paused: integer({ mode: "boolean" }).notNull().default(false),
    /**
     * Set only by earlier versions, for a Work Item waiting for a Worker Slot.
     * Startup gives those Work Items their Step Run and clears it.
     */
    waitingSince: integer({ mode: "number" }),
    /**
     * Whether this Work Item is Waiting for blockers (Queue hold). Distinct from
     * Step Run Queued.
     */
    waitingForBlockers: integer({ mode: "boolean" }).notNull().default(false),
    /**
     * Durable Waiting for CI Repair hold while the Repository CI Gate is Closed.
     * Ordinary remote work waits before its next Step Run; merge-approved work
     * stays at Merge PR. Distinct from Waiting for blockers. Not a Lifecycle
     * Step.
     */
    waitingForCiRepair: integer({ mode: "boolean" }).notNull().default(false),
    /**
     * Durable merge policy for this Work Item.
     * `ordinary` follows the live Repository Merge Policy and Decide PR Merge.
     * `always` skips Decide PR Merge and advances to Merge PR after checks settle.
     */
    mergeMode: text({ enum: ["ordinary", "always"] })
      .notNull()
      .default("ordinary"),
    /**
     * Work Item Auto-merge override. Null follows the live Repository
     * Merge Policy; true/false is a concrete Classify/Off pin
     * for this Work Item. Distinct from Merge Mode Always.
     */
    autoMergeOverride: integer({ mode: "boolean" }),
    /**
     * Set when an Autonomous Retry was accepted but no Step Run could be
     * created yet. The next durably created Step Run consumes a budget permit.
     */
    pendingAutonomousRetry: integer({ mode: "boolean" })
      .notNull()
      .default(false),
    /**
     * When set, successful advancement into this Lifecycle Step pauses the Work
     * Item (no Step Run enqueued) so the operator can inspect local work.
     */
    pauseBeforeStep: text({ enum: OPERATIONAL_LIFECYCLE_STEPS }),
    worktreePath: text(),
    /**
     * Exact commit OID at Create Worktree success; Assess Changes baseline.
     */
    startingCommitOid: text(),
    /**
     * Durable No-Change Outcome summary or Spec Validation findings (Markdown).
     */
    completionSummary: text(),
    /**
     * Canonical publication title for git commit subject and PR title.
     * Null until Commit generates, seeds, or falls back to harness copy.
     */
    publicationTitle: text(),
    /**
     * Canonical publication body (Markdown) for git commit body and PR body.
     * Issue-origin Work Items include a normalized `Closes #<issue>` reference.
     * A CI Repair Work Item does not. Null until Commit generates, seeds, or
     * falls back to harness copy.
     */
    publicationBody: text(),
    /** Default branch named on a CI Repair Work Item. Null for Issue origin. */
    ciRepairDefaultBranch: text(),
    /**
     * Triggering commit SHA when the latest observed run is the latched
     * failure. Null when unknown or for Issue origin.
     */
    ciRepairHeadSha: text(),
    /**
     * JSON array of failing runs `{runIdentity, htmlUrl, displayLabel}` for a
     * CI Repair Work Item. Null for Issue origin.
     */
    ciRepairFailingRuns: text(),
    /**
     * JSON CI Repair retry request and its observed result, retained with the
     * Work Item across restarts. Null until a retry is requested. Keeping the
     * result lets Implement resume without authorizing a second retry.
     */
    ciRepairRetry: text(),
    /** Spec admission key, reused only after a completed close-out and explicit reopening. */
    specValidationKey: text(),
    /** Frozen approved Spec and original tracker reference. */
    specValidationInput: text(),
    /** Requirement-level findings, persisted before any tracker close-out. */
    specValidationFindings: text(),
    sessionId: text(),
    resumeAnswer: text(),
    pendingImplementStop: text(),
    failureCode: text(),
    failureMessage: text(),
    /**
     * Latest Check-Start Anchor instant (ms since epoch). Null until first
     * Watch observation establishes Last PR Change or a conservative fallback.
     */
    checkStartAnchorAt: integer({ mode: "number" }),
    /**
     * Head SHA the Check-Start Anchor is scoped to. A replacement head must not
     * inherit a prior head's anchor or observation fallback.
     */
    checkStartAnchorHeadSha: text(),
    /**
     * Current head SHA first observed when GitHub omitted a valid push time.
     */
    checkStartObservedHeadSha: text(),
    /**
     * First-observation instant (ms) for checkStartObservedHeadSha.
     */
    checkStartObservedHeadAt: integer({ mode: "number" }),
    /**
     * Last observed Work Item PR draft flag from Watch (1/0). Null until the
     * first boolean draft observation. Used to detect an external draft-to-ready
     * transition that must create a ready-phase Check-Start Anchor.
     */
    checkStartLastObservedIsDraft: integer({ mode: "number" }),
    createdAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
    updatedAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (t) => [
    index("work_item_complete_ready_at_idx")
      .on(t.stateReadyAt)
      .where(sql`${t.state} = 'complete'`),
    uniqueIndex("work_item_one_unfinished_v6_uidx")
      .on(t.repositoryId, t.issueTracker, t.issueNativeId)
      .where(
        sql`${t.origin} = 'issue' AND ${t.state} NOT IN ('complete', 'failed', 'abandoned')`,
      ),
    uniqueIndex("work_item_one_unfinished_ci_repair_uidx")
      .on(t.repositoryId)
      .where(
        sql`${t.origin} = 'ci_repair' AND ${t.state} NOT IN ('complete', 'failed', 'abandoned')`,
      ),
    uniqueIndex("work_item_spec_validation_uidx").on(
      t.repositoryId,
      t.specValidationKey,
    ),
    index("work_item_repository_issue_created_idx")
      .on(t.repositoryId, t.issueNumber, t.createdAt)
      .where(sql`${t.origin} = 'issue'`),
    index("work_item_repository_native_id_created_idx")
      .on(t.repositoryId, t.issueNativeId, t.createdAt)
      .where(sql`${t.origin} = 'issue'`),
  ],
)

/**
 * One scheduled execution attempt for a Work Item Lifecycle Step.
 * See xplain: type step run "srun"
 */
export const stepRun = snakeCase.table(
  "step_run",
  {
    id: text()
      .primaryKey()
      .$defaultFn(() => `srun-${ulid()}`),
    workItemId: text()
      .notNull()
      .references(() => workItem.id, { onDelete: "cascade" }),
    step: text({ enum: OPERATIONAL_LIFECYCLE_STEPS }).notNull(),
    status: text({
      enum: [
        "queued",
        "running",
        "succeeded",
        "failed",
        "interrupted",
        "cancelled",
        "postponed",
      ],
    }).notNull(),
    queueJobId: text(),
    queuedAt: integer({ mode: "number" }).notNull(),
    startedAt: integer({ mode: "number" }),
    finishedAt: integer({ mode: "number" }),
    reasonCode: text(),
    reasonMessage: text(),
    /**
     * Optional JSON diagnostic payload for failed Step Runs (cause chain +
     * machine-readable code). Operator-facing summary stays in reasonMessage.
     */
    reasonDetail: text(),
    /** Present exactly when this finished Step Run was postponed for GitHub. */
    postponedUntil: integer({ mode: "number" }),
    /**
     * Cumulative ms spent blocked on an OpenCode session slot (completed waits).
     * Excluded from max-duration / visibility-lease productive time, and from
     * Review's no-progress interval after the matching checkpoint snapshot.
     */
    sessionWaitMs: integer({ mode: "number" }).notNull().default(0),
    /** Wall-clock start of the current OpenCode session-slot wait, if any. */
    sessionWaitStartedAt: integer({ mode: "number" }),
    /**
     * Instant of the latest Review Progress Checkpoint. Null when none has
     * completed or the Step Run is not Review. Existing rows stay null.
     */
    progressCheckpointAt: integer({ mode: "number" }),
    /**
     * Kind of the latest Review Progress Checkpoint (`reviewing` or
     * `verified_apply`). Null when none has completed.
     */
    progressCheckpointKind: text(),
    /**
     * `session_wait_ms` (plus any open wait) snapshotted at the latest Review
     * Progress Checkpoint so later waits are not subtracted twice.
     */
    progressCheckpointSessionWaitMs: integer({ mode: "number" }),
    createdAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
    updatedAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (t) => [
    uniqueIndex("step_run_one_active_uidx")
      .on(t.workItemId)
      .where(sql`${t.status} IN ('queued', 'running')`),
    index("step_run_work_item_id_queued_at_idx").on(t.workItemId, t.queuedAt),
  ],
)

/**
 * One MicroVM launch for a remote Work Item, with the latest AWS observation.
 * See xplain: type remote checkout attempt "rfa"
 */
export const remoteCheckoutAttempt = snakeCase.table(
  "remote_checkout_attempt",
  {
    /** Also the AWS client token and the OpenCode Machine name. */
    id: text().primaryKey(),
    /** Null once Reset erased the Work Item; the usage still counts. */
    workItemId: text().references(() => workItem.id, { onDelete: "set null" }),
    /** JSON remote execution settings used for this launch. */
    settings: text().notNull(),
    /**
     * Baseline US dollar rates at launch, kept for historical estimates. Null
     * for launches before rates were recorded.
     */
    vcpuSecondUsd: real(),
    gbSecondUsd: real(),
    /** Null until AWS confirms an identity. */
    vmId: text(),
    /** Last MicroVM state AWS reported. */
    state: text(),
    startedAt: integer({ mode: "number" }),
    terminatedAt: integer({ mode: "number" }),
    createdAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
    updatedAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (t) => [index("remote_checkout_attempt_work_item_id_idx").on(t.workItemId)],
)

/**
 * One period a MicroVM was observed running or suspended. Periods of an
 * attempt follow each other; the last one is open until the next observation.
 * See xplain: type remote checkout interval "rci"
 */
export const remoteCheckoutInterval = snakeCase.table(
  "remote_checkout_interval",
  {
    id: text()
      .primaryKey()
      .$defaultFn(() => `rci-${ulid()}`),
    attemptId: text()
      .notNull()
      .references(() => remoteCheckoutAttempt.id, { onDelete: "cascade" }),
    state: text().$type<"running" | "suspended">().notNull(),
    startedAt: integer({ mode: "number" }).notNull(),
    /** Null while the MicroVM is still in this state. */
    endedAt: integer({ mode: "number" }),
  },
  (t) => [
    index("remote_checkout_interval_attempt_id_idx").on(t.attemptId),
    uniqueIndex("remote_checkout_interval_one_open_uidx")
      .on(t.attemptId)
      .where(sql`${t.endedAt} IS NULL`),
  ],
)

/**
 * Model actually selected for one agent execution of a Step Run.
 * Absent for legacy runs and for steps that did not use that role.
 * See xplain: type step run agent model "sram"
 */
export const stepRunAgentModel = snakeCase.table(
  "step_run_agent_model",
  {
    id: text()
      .primaryKey()
      .$defaultFn(() => `sram-${ulid()}`),
    stepRunId: text()
      .notNull()
      .references(() => stepRun.id, { onDelete: "cascade" }),
    /** `build` or `review`. Thinking level is not part of this identity. */
    role: text({ enum: ["build", "review"] }).notNull(),
    /**
     * Catalog or provider-qualified model id as selected for this execution.
     * Not rewritten when settings or the live catalog change.
     */
    model: text().notNull(),
    createdAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (t) => [
    uniqueIndex("step_run_agent_model_run_role_uidx").on(t.stepRunId, t.role),
    index("step_run_agent_model_model_idx").on(t.model),
  ],
)

/**
 * Observed green or red PR Status Check execution for a Work Item.
 * See xplain: type pr status check "psc"
 */
export const prStatusCheck = snakeCase.table(
  "pr_status_check",
  {
    id: text()
      .primaryKey()
      .$defaultFn(() => `psc-${ulid()}`),
    workItemId: text()
      .notNull()
      .references(() => workItem.id, { onDelete: "cascade" }),
    externalId: text().notNull(),
    name: text().notNull(),
    outcome: text({ enum: ["green", "red"] }).notNull(),
    handledAt: integer({ mode: "number" }),
    handledByStepRunId: text().references(() => stepRun.id, {
      onDelete: "set null",
    }),
    observedAt: integer({ mode: "number" }).notNull(),
    createdAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
    updatedAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (t) => [
    uniqueIndex("pr_status_check_work_item_external_uidx").on(
      t.workItemId,
      t.externalId,
    ),
    index("pr_status_check_work_item_handled_idx").on(
      t.workItemId,
      t.handledAt,
    ),
    index("pr_status_check_handled_by_step_run_idx").on(t.handledByStepRunId),
  ],
)

/**
 * Durable Autonomous Retry Budget permits for one Work Item at one
 * Lifecycle Step. The initial Step Run is free; each reserved row is one
 * accepted Autonomous Retry whose Step Run was durably created.
 * See xplain: type autonomous retry "artry"
 */
export const autonomousRetry = snakeCase.table(
  "autonomous_retry",
  {
    id: text()
      .primaryKey()
      .$defaultFn(() => `artry-${ulid()}`),
    workItemId: text()
      .notNull()
      .references(() => workItem.id, { onDelete: "cascade" }),
    lifecycleStep: text({ enum: OPERATIONAL_LIFECYCLE_STEPS }).notNull(),
    /**
     * `reserved` counts against the budget once the matching Step Run exists.
     */
    status: text({ enum: ["reserved"] }).notNull(),
    createdAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
    updatedAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (t) => [
    index("autonomous_retry_budget_idx").on(t.workItemId, t.lifecycleStep),
  ],
)

/**
 * Shared Provider Recovery Cooldown for one constrained provider scope.
 * Waiting Work Items have no Step Run. Probe ownership is the single
 * in-flight recovery attempt for that scope.
 * See xplain: type provider recovery cooldown "prcd"
 */
export const providerRecoveryCooldown = snakeCase.table(
  "provider_recovery_cooldown",
  {
    id: text()
      .primaryKey()
      .$defaultFn(() => `prcd-${ulid()}`),
    scopeKey: text().notNull(),
    scopeKind: text({ enum: ["model", "provider"] }).notNull(),
    backend: text().notNull(),
    providerId: text(),
    /** Non-credential account identity. Null when none is safely available. */
    accountId: text(),
    /** Null for an explicit provider-wide rate limit. */
    model: text(),
    nextAttemptAt: integer({ mode: "number" }),
    probeWorkItemId: text().references(() => workItem.id, {
      onDelete: "set null",
    }),
    probeClaimedAt: integer({ mode: "number" }),
    generation: integer({ mode: "number" }).notNull(),
    createdAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
    updatedAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (t) => [
    uniqueIndex("provider_recovery_cooldown_scope_key_uidx").on(t.scopeKey),
  ],
)

/**
 * One Provider Recovery Episode per Work Item. Open statuses are `scheduled`
 * and `in_attempt`; terminal statuses retain the last outage for the UI.
 * See xplain: type provider recovery episode "prev"
 */
export const providerRecoveryEpisode = snakeCase.table(
  "provider_recovery_episode",
  {
    id: text()
      .primaryKey()
      .$defaultFn(() => `prev-${ulid()}`),
    workItemId: text()
      .notNull()
      .references(() => workItem.id, { onDelete: "cascade" }),
    lifecycleStep: text({ enum: OPERATIONAL_LIFECYCLE_STEPS }).notNull(),
    status: text({
      enum: [
        "scheduled",
        "in_attempt",
        "recovered",
        "exited",
        "exhausted",
        "cancelled",
      ],
    }).notNull(),
    providerId: text(),
    providerLabel: text(),
    model: text(),
    providerCode: text(),
    reasonMessage: text(),
    episodeStartedAt: integer({ mode: "number" }).notNull(),
    attemptCount: integer({ mode: "number" }).notNull(),
    nextAttemptAt: integer({ mode: "number" }),
    generation: integer({ mode: "number" }).notNull(),
    escalated: integer({ mode: "boolean" }).notNull().default(false),
    exhaustedAt: integer({ mode: "number" }),
    cooldownId: text().references(() => providerRecoveryCooldown.id, {
      onDelete: "set null",
    }),
    createdAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
    updatedAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (t) => [
    uniqueIndex("provider_recovery_episode_work_item_uidx").on(t.workItemId),
    index("provider_recovery_episode_cooldown_id_idx").on(t.cooldownId),
  ],
)

/**
 * Repository-owned CI Gate Definition selection. Empty means the Repository
 * CI Gate is disabled. Identity is Forge-native and unique per Repository.
 * See xplain: type ci gate definition "cgd"
 */
export const ciGateDefinition = snakeCase.table(
  "ci_gate_definition",
  {
    id: text()
      .primaryKey()
      .$defaultFn(() => `cgd-${ulid()}`),
    repositoryId: text()
      .notNull()
      .references(() => repository.id, { onDelete: "cascade" }),
    identity: text().notNull(),
    displayLabel: text().notNull(),
    kind: text().notNull(),
    diagnosticMetadata: text(),
    createdAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
    updatedAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (t) => [
    uniqueIndex("ci_gate_definition_repository_id_identity_uidx").on(
      t.repositoryId,
      t.identity,
    ),
    index("ci_gate_definition_repository_id_idx").on(t.repositoryId),
  ],
)

/**
 * Last observed default branch and observation time for a Repository CI Gate.
 * See xplain: type ci gate state "cgs"
 */
export const ciGateState = snakeCase.table("ci_gate_state", {
  repositoryId: text()
    .primaryKey()
    .references(() => repository.id, { onDelete: "cascade" }),
  defaultBranch: text(),
  lastObservedAt: integer({ mode: "number" }),
  createdAt: integer({ mode: "number" })
    .notNull()
    .$defaultFn(() => Date.now()),
  updatedAt: integer({ mode: "number" })
    .notNull()
    .$defaultFn(() => Date.now()),
})

/**
 * Latest observed result and failure latch for one selected CI Gate Definition.
 * See xplain: type ci gate definition observation "cgo"
 */
export const ciGateDefinitionObservation = snakeCase.table(
  "ci_gate_definition_observation",
  {
    id: text()
      .primaryKey()
      .$defaultFn(() => `cgo-${ulid()}`),
    repositoryId: text()
      .notNull()
      .references(() => repository.id, { onDelete: "cascade" }),
    definitionIdentity: text().notNull(),
    lastObservedAt: integer({ mode: "number" }),
    lastRunIdentity: text(),
    lastRunHtmlUrl: text(),
    lastHeadSha: text(),
    lastHeadRef: text(),
    lastEvent: text(),
    lastRawStatus: text(),
    lastRawConclusion: text(),
    lastRunCreatedAt: integer({ mode: "number" }),
    lastRunUpdatedAt: integer({ mode: "number" }),
    failureLatched: integer({ mode: "boolean" }).notNull().default(false),
    latchedRunIdentity: text(),
    latchedRunHtmlUrl: text(),
    lastRunOrderKey: text(),
    latchedRunOrderKey: text(),
    lastEarlyJobFailure: integer({ mode: "boolean" }).notNull().default(false),
    observationError: text(),
    observationErrorKind: text({
      enum: ["permission", "not_found", "error"],
    }),
    // Legacy columns retained for existing databases. Gate observations no longer use them.
    coverageState: text({
      enum: ["complete", "gap", "truncated"],
    })
      .notNull()
      .default("complete"),
    coverageBranch: text(),
    coverageCheckpointRunIdentity: text(),
    coverageCheckpointOrderKey: text(),
    coverageCheckpointCreatedAt: integer({ mode: "number" }),
    coverageGapUpperRunIdentity: text(),
    coverageGapUpperOrderKey: text(),
    coverageGapUpperCreatedAt: integer({ mode: "number" }),
    coverageProgressRunIdentity: text(),
    coverageProgressOrderKey: text(),
    coverageProgressCreatedAt: integer({ mode: "number" }),
    coverageStopRunIdentity: text(),
    coverageStopOrderKey: text(),
    coverageStopCreatedAt: integer({ mode: "number" }),
    coverageHeadFloorRunIdentity: text(),
    coverageHeadFloorOrderKey: text(),
    coverageHeadFloorCreatedAt: integer({ mode: "number" }),
    coveragePagesProcessed: integer({ mode: "number" }).notNull().default(0),
    coverageDiagnostic: text(),
    coveragePendingRuns: text(),
    createdAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
    updatedAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (t) => [
    uniqueIndex(
      "ci_gate_definition_observation_repository_id_identity_uidx",
    ).on(t.repositoryId, t.definitionIdentity),
    index("ci_gate_definition_observation_repository_id_idx").on(
      t.repositoryId,
    ),
  ],
)

/**
 * Per-definition CI Repair Baseline. Failures older than this run no longer
 * start automatic repair. Abandon or Reset does not move the run; it records
 * a suppress-through run so the same failure does not loop.
 * See xplain: type ci repair baseline "crb"
 */
export const ciRepairBaseline = snakeCase.table(
  "ci_repair_baseline",
  {
    repositoryId: text()
      .notNull()
      .references(() => repository.id, { onDelete: "cascade" }),
    definitionIdentity: text().notNull(),
    runIdentity: text(),
    orderKey: text(),
    headSha: text(),
    inclusive: integer({ mode: "boolean" }).notNull().default(false),
    floorOrderKey: text(),
    suppressThroughRunIdentity: text(),
    suppressThroughOrderKey: text(),
    updatedAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (t) => [
    uniqueIndex("ci_repair_baseline_repository_id_identity_uidx").on(
      t.repositoryId,
      t.definitionIdentity,
    ),
  ],
)

/**
 * Durable CI Failure Incident for one Repository CI Gate closure episode.
 * See xplain: type ci failure incident "cfi"
 */
export const ciFailureIncident = snakeCase.table(
  "ci_failure_incident",
  {
    id: text()
      .primaryKey()
      .$defaultFn(() => `cfi-${ulid()}`),
    repositoryId: text()
      .notNull()
      .references(() => repository.id, { onDelete: "cascade" }),
    status: text({ enum: ["open", "resolved"] }).notNull(),
    openedAt: integer({ mode: "number" }).notNull(),
    resolvedAt: integer({ mode: "number" }),
    recoveryReason: text({
      enum: [
        "newer_success",
        "definition_removed",
        "empty_selection",
        "default_branch_changed",
      ],
    }),
    summary: text().notNull(),
    createdAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
    updatedAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (t) => [
    index("ci_failure_incident_repository_id_status_idx").on(
      t.repositoryId,
      t.status,
    ),
    index("ci_failure_incident_repository_id_opened_at_idx").on(
      t.repositoryId,
      t.openedAt,
    ),
  ],
)

/**
 * Selected CI Gate Definitions that joined one CI Failure Incident.
 * See xplain: type ci failure incident definition "cfid"
 */
export const ciFailureIncidentDefinition = snakeCase.table(
  "ci_failure_incident_definition",
  {
    incidentId: text()
      .notNull()
      .references(() => ciFailureIncident.id, { onDelete: "cascade" }),
    definitionIdentity: text().notNull(),
    displayLabel: text().notNull(),
    firstFailedRunIdentity: text(),
    firstFailedRunHtmlUrl: text(),
    firstFailedJobName: text(),
    firstFailedJobHtmlUrl: text(),
    joinedAt: integer({ mode: "number" }).notNull(),
  },
  (t) => [
    uniqueIndex("ci_failure_incident_definition_incident_id_identity_uidx").on(
      t.incidentId,
      t.definitionIdentity,
    ),
    index("ci_failure_incident_definition_incident_id_idx").on(t.incidentId),
  ],
)

/**
 * Append-only CI Repair authorization provenance for one Work Item and one
 * CI Failure Incident. Effectiveness is derived from the currently open
 * incident; resolved rows remain historical. No operator identity is stored.
 * See xplain: type ci repair authorization "cra"
 */
export const ciRepairAuthorization = snakeCase.table(
  "ci_repair_authorization",
  {
    id: text()
      .primaryKey()
      .$defaultFn(() => `cra-${ulid()}`),
    repositoryId: text()
      .notNull()
      .references(() => repository.id, { onDelete: "cascade" }),
    workItemId: text()
      .notNull()
      .references(() => workItem.id, { onDelete: "cascade" }),
    incidentId: text()
      .notNull()
      .references(() => ciFailureIncident.id, { onDelete: "cascade" }),
    sourceAction: text({
      enum: ["implement_ci_repair", "authorize_as_ci_repair"],
    }).notNull(),
    authorizedAt: integer({ mode: "number" }).notNull(),
    createdAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (t) => [
    uniqueIndex("ci_repair_authorization_work_item_id_incident_id_uidx").on(
      t.workItemId,
      t.incidentId,
    ),
    index("ci_repair_authorization_repository_id_idx").on(t.repositoryId),
    index("ci_repair_authorization_incident_id_idx").on(t.incidentId),
    index("ci_repair_authorization_work_item_id_idx").on(t.workItemId),
  ],
)

/**
 * Durable autonomous whole-review workflow rerun permits for a Work Item.
 * Scoped by PR head SHA and workflow run identity; initial execution is free.
 * See xplain: type automated review rerun "arr"
 */
export const automatedReviewRerun = snakeCase.table(
  "automated_review_rerun",
  {
    id: text()
      .primaryKey()
      .$defaultFn(() => `arr-${ulid()}`),
    workItemId: text()
      .notNull()
      .references(() => workItem.id, { onDelete: "cascade" }),
    headSha: text().notNull(),
    workflowRunId: text().notNull(),
    workflowName: text(),
    /**
     * Optional incomplete-signature id (ADR 0027 / #971). Null means a general
     * agent-reported RERUN_REVIEW permit. Incomplete and general budgets are
     * counted separately so the one-retry incomplete circuit breaker does not
     * consume the three-rerun agent budget.
     */
    signature: text(),
    /**
     * `reserved` counts against the budget before/without a confirmed GitHub
     * response; `completed` means the harness observed a successful rerun call.
     */
    status: text({ enum: ["reserved", "completed"] }).notNull(),
    createdAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
    updatedAt: integer({ mode: "number" })
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (t) => [
    index("automated_review_rerun_budget_idx").on(
      t.workItemId,
      t.headSha,
      t.workflowRunId,
    ),
  ],
)

export const repositorySubscription = snakeCase.table(
  "repository_subscription",
  {
    id: text().primaryKey().notNull(),
    repositoryId: text()
      .notNull()
      .references(() => repository.id, { onDelete: "cascade" }),
    destination: text().notNull(),
    eventType: text().notNull(),
    observed: text().notNull().default("[]"),
  },
  (t) => [
    uniqueIndex("repository_subscription_filter").on(
      t.repositoryId,
      t.destination,
      t.eventType,
    ),
  ],
)

export const confirmedWorkItemMerge = snakeCase.table(
  "confirmed_work_item_merge",
  {
    id: integer().primaryKey(),
    repositoryId: text()
      .notNull()
      .references(() => repository.id, { onDelete: "cascade" }),
    workItemId: text().notNull(),
    issueNativeId: text(),
    pullRequestNumber: integer().notNull(),
  },
  (t) => [
    uniqueIndex("confirmed_work_item_merge_identity").on(
      t.repositoryId,
      t.workItemId,
      t.pullRequestNumber,
    ),
  ],
)

export const webhookDelivery = snakeCase.table(
  "webhook_delivery",
  {
    id: text().primaryKey().notNull(),
    subscriptionId: text()
      .notNull()
      .references(() => repositorySubscription.id, { onDelete: "cascade" }),
    payload: text().notNull(),
    attempts: integer().notNull().default(0),
    availableAt: integer().notNull().default(0),
  },
  (t) => [index("webhook_delivery_due").on(t.availableAt)],
)

export const webhookIntakeProjection = snakeCase.table(
  "webhook_intake_projection",
  {
    repositoryId: text()
      .primaryKey()
      .notNull()
      .references(() => repository.id, { onDelete: "cascade" }),
    issues: text().notNull(),
  },
)

/**
 * GitHub credentials whose latest completed operation failed authentication.
 * No row means healthy. `credential` is `ambient` for the GitHub CLI login, or
 * the Project Path naming a Keymaxxer account. Never holds a token.
 */
export const githubAuthenticationFailure = snakeCase.table(
  "github_authentication_failure",
  { credential: text().primaryKey().notNull() },
)

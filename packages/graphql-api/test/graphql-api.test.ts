import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Duration, Effect, Layer, ManagedRuntime, Stream } from "effect"
import {
  AGENT_MODEL_CATALOG_FRESHNESS_MS,
  ActiveAgentBackend,
  type ActiveAgentBackendShape,
  type AgentBackendId,
  type AgentBackendRuntimeStatus,
  type AgentBackendStatus,
  type SessionTelemetry,
  missingSessionTelemetry,
  toAgentBackendPreview,
  toAgentBackendStatus,
} from "@ready-for-agent/agent-backend"
import {
  AzureDevOpsRequestError,
  AzureDevOpsService,
  type AzureDevOpsServiceShape,
} from "@ready-for-agent/azure-devops-service"
import {
  AgentBackendChangeBlockedError,
  DbService,
  type DbServiceShape,
} from "@ready-for-agent/db-service"
import {
  makeRepositoryRecord,
  stubDbService,
} from "@ready-for-agent/db-service/test"
import {
  GitHubRepositoryUnavailableError,
  GitHubRequestError,
  GitHubService,
  type GitHubServiceShape,
  GitHubThrottledError,
} from "@ready-for-agent/github-service"
import {
  GitLabProjectUnavailableError,
  GitLabRequestError,
  GitLabService,
  type GitLabServiceShape,
} from "@ready-for-agent/gitlab-service"
import {
  KeymaxxerService,
  type KeymaxxerServiceShape,
} from "@ready-for-agent/keymaxxer-service"
import { evaluateUnfinishedWorkItem } from "@ready-for-agent/lifecycle-model"
import {
  LINEAR_API_KEY_CREATION_URL,
  LINEAR_API_KEY_SECRET_NAME,
  LINEAR_VAULT_ACCOUNT,
  LINEAR_VAULT_PROVIDER,
  LinearService,
  type LinearServiceShape,
  defaultLinearServiceShape,
} from "@ready-for-agent/linear-service"
import {
  DirectoryPicker,
  LocalGit,
  type LocalRepository,
  NotAGitRepository,
} from "@ready-for-agent/local-git"
import {
  EnqueueError,
  QueueService,
  type QueueServiceShape,
  makeJobId,
} from "@ready-for-agent/queue-service"
import { stubQueueService } from "@ready-for-agent/queue-service/test"
import {
  ActiveStepRunExistsError,
  AutonomousRetryDeferredError,
  AutonomousRetryLimitReachedError,
  InvalidExecutionProfileError,
  IssueNotFoundError,
  ParentImplementWithPauseNotAllowedError,
  RetryNotEligibleError,
  STEP_RUN_REASON,
  SessionIdAmbiguousError,
  SessionIdNotFoundError,
  UnfinishedWorkItemExistsError,
  WAITING_FOR_AGENT_TURN_MESSAGE,
  WorkItemLifecycle,
  type WorkItemLifecycleShape,
  WorkItemNotFoundError,
  type WorkItemRecord,
  makeWorkItemId,
} from "@ready-for-agent/work-item-lifecycle"
import { createGraphqlApi } from "../src/index.js"
import { workItemCanRetry } from "../src/lib/work-item-projection.js"
import { afterEach, describe, expect, test } from "bun:test"

const unused = () => Effect.die("not used")

const repository = makeRepositoryRecord({
  id: "repo-01J00000000000000000000000",
  localPath: "/repos/acme/widgets.git",
  paused: true,
})

const config = {
  selectedAgentBackend: "opencode",
  defaultModel: "opencode/deepseek-v4-flash-free",
  defaultThinkingLevel: "high",
  reviewModel: null as string | null,
  reviewThinkingLevel: null as string | null,
  maxConcurrentAgentTurns: 2,
  maxConcurrentWorkItems: 5,
}

const defaultModels = [
  {
    id: "opencode/deepseek-v4-flash-free",
    thinkingLevels: ["high", "max"],
  },
  {
    id: "anthropic/claude-sonnet-4-5",
    thinkingLevels: ["low", "medium", "high", "max"],
  },
] as const

const readyRuntimeStatus = (
  models: AgentBackendRuntimeStatus["models"] = defaultModels,
  backendId: AgentBackendId = "opencode",
  provider: AgentBackendRuntimeStatus["provider"] = null,
  warnings: AgentBackendRuntimeStatus["warnings"] = [],
): AgentBackendRuntimeStatus => ({
  backend: {
    id: backendId,
    label: backendId === "opencode" ? "OpenCode" : backendId,
  },
  kind: "ready",
  reason: null,
  models,
  provider,
  warnings,
})

const readyStatus = (
  models: AgentBackendStatus["models"] = defaultModels,
): AgentBackendStatus => toAgentBackendStatus(readyRuntimeStatus(models))

const issue = {
  id: "issue-test",
  repositoryId: repository.id,
  issueNumber: 42,
  issueTracker: "github" as const,
  nativeId: "42",
  displayId: "42",
  title: "Make repository cards useful",
  body: "Show the Ready-labeled issues.",
  url: "https://github.com/acme/widgets/issues/42",
  state: "OPEN" as const,
  githubCreatedAt: new Date("2026-07-12T10:30:00.000Z"),
  issueAuthor: "octocat",
  parent: null,
  parentPosition: null,
  hasChildren: false,
  blockedBy: [
    {
      issueNumber: 17,
      issueUrl: "https://github.com/acme/widgets/issues/17",
      nativeId: "17",
      displayId: "17",
    },
  ],
}

const openIssue = (issueNumber: number) => ({
  ...issue,
  id: `issue-${String(issueNumber)}`,
  issueNumber,
  nativeId: String(issueNumber),
  displayId: String(issueNumber),
})

const workItem = {
  id: "wi-01J00000000000000000000000",
  repositoryId: repository.id,
  origin: "issue" as const,
  ciRepairDefaultBranch: null,
  ciRepairHeadSha: null,
  ciRepairFailingRuns: [],
  issueNumber: issue.issueNumber,
  issueSource: {
    tracker: "github",
    nativeId: String(issue.issueNumber),
    displayId: String(issue.issueNumber),
    url: issue.url,
  },
  issueTitle: issue.title,
  agentBackend: "opencode",
  state: "create_worktree",
  stateReadyAt: new Date("2026-07-14T08:00:00.000Z"),
  paused: false,
  waitingSince: null,
  waitingForBlockers: false,
  waitingForCiRepair: false,
  mergeMode: "ordinary",
  autoMergeOverride: null,
  holdsWorkerSlot: true,
  pauseBeforeStep: null,
  worktreePath: null,
  startingCommitOid: null,
  completionSummary: null,
  publicationTitle: null,
  publicationBody: null,
  sessionId: null,
  pullRequestNumber: null,
  failureCode: null,
  failureMessage: null,
  createdAt: new Date("2026-07-14T08:00:00.000Z"),
  updatedAt: new Date("2026-07-14T08:00:01.000Z"),
  stateResidenceMs: 1_000,
  stepRuns: [
    {
      id: "srun-01J00000000000000000000000",
      workItemId: "wi-01J00000000000000000000000",
      step: "create_worktree",
      status: "running",
      queueJobId: "qjob-01J00000000000000000000000",
      queuedAt: new Date("2026-07-14T08:00:00.000Z"),
      startedAt: new Date("2026-07-14T08:00:01.000Z"),
      finishedAt: null,
      reasonCode: null,
      reasonMessage: null,
      queueWaitMs: 1_000,
      executionDurationMs: 250,
    },
  ],
} as WorkItemRecord

const defaultGithub: GitHubServiceShape = {
  observeSpecs: () => Effect.succeed([]),
  publishSpecFollowUps: () => Effect.die("not used"),
  getAuthenticatedUserLogin: () => Effect.succeed("test-operator"),
  getOpenPullRequestNumber: () => Effect.succeed(1),
  findOpenPullRequestNumber: () => Effect.succeed(1),
  closeOpenPullRequestsAndDeleteBranch: () => Effect.void,
  createDraftPullRequest: () => Effect.succeed(1),
  updateOpenDraftPullRequestCopy: () => Effect.succeed(1),
  countOpenNonDraftPullRequests: () => Effect.succeed(0),
  getPullRequestCheckStatus: () =>
    Effect.succeed({
      _tag: "succeeded",
      terminalChecks: [],
      mergeability: "mergeable",
      baseRefName: "main",
      headPushedAt: null,
      headSha: null,
      createdAt: null,
      isDraft: null,
    }),
  getPrStatusCheckDiagnostics: () => Effect.succeed([]),
  observeAutomatedReviewEvidence: () =>
    Effect.succeed({
      _tag: "ambiguous" as const,
      reason: "Automated review evidence observation is not configured",
    }),
  getPullRequestLifecycleStatus: () => Effect.succeed({ _tag: "open" }),
  markPullRequestReadyForReview: () => Effect.void,
  mergePullRequest: () => Effect.succeed({ _tag: "merged" }),
  rerunWorkflowRun: () => Effect.void,
  uploadUserAttachment: () =>
    Effect.succeed(
      "https://github.com/user-attachments/assets/00000000-0000-0000-0000-000000000001",
    ),
  ensureIssueCompletedWithSummary: () => Effect.void,
  listCiGateCatalog: () => Effect.succeed([]),
  observeCiGate: () =>
    Effect.succeed({ defaultBranch: "main", observations: [] }),
  listReadyIssues: () => Effect.succeed([]),
}

const defaultGitlab: GitLabServiceShape = {
  verifyProject: (repository) => Effect.succeed(repository),
  getAuthenticatedUserLogin: () => Effect.succeed("test-operator"),
  listReadyIssues: () => Effect.succeed([]),
  hasCredentials: () => Effect.succeed(true),
  hasAmbientCredentials: () => Effect.succeed(true),
  getOpenPullRequestNumber: () => Effect.succeed(1),
  findOpenPullRequestNumber: () => Effect.succeed(null),
  createDraftPullRequest: () => Effect.succeed(1),
  updateOpenDraftPullRequestCopy: () => Effect.succeed(null),
  countOpenNonDraftPullRequests: () => Effect.succeed(0),
  getPullRequestCheckStatus: () =>
    Effect.succeed({
      _tag: "succeeded",
      terminalChecks: [],
      mergeability: "mergeable",
      baseRefName: "main",
      headPushedAt: null,
      headSha: null,
      createdAt: null,
      isDraft: null,
    }),
  getPrStatusCheckDiagnostics: () => Effect.succeed([]),
  markPullRequestReadyForReview: () => Effect.void,
  getPullRequestLifecycleStatus: () =>
    Effect.succeed({ _tag: "open" as const }),
  mergePullRequest: () => Effect.succeed({ _tag: "merged" as const }),
  ensureIssueCompletedWithSummary: () => Effect.void,
  closeOpenPullRequestsForBranch: () => Effect.void,
  deleteBranch: () => Effect.void,
  listCiGateCatalog: () => Effect.succeed([]),
  observeCiGate: () =>
    Effect.succeed({ defaultBranch: "main", observations: [] }),
}

const defaultAzureDevOps: AzureDevOpsServiceShape = {
  verifyProject: (repository) => Effect.succeed(repository),
  getAuthenticatedUserLogin: () => Effect.succeed("test-operator"),
  listReadyIssues: () => Effect.succeed([]),
  listCiGateCatalog: () => Effect.succeed([]),
  observeCiGate: () =>
    Effect.succeed({ defaultBranch: "refs/heads/main", observations: [] }),
  hasCredentials: () => Effect.succeed(true),
  hasAmbientCredentials: () => Effect.succeed(true),
  getOpenPullRequestNumber: () => Effect.succeed(1),
  findOpenPullRequestNumber: () => Effect.succeed(null),
  createDraftPullRequest: () => Effect.succeed(1),
  ensurePullRequestLinkedToIssue: () => Effect.void,
  updateOpenDraftPullRequestCopy: () => Effect.succeed(null),
  countOpenNonDraftPullRequests: () => Effect.succeed(0),
  getPullRequestCheckStatus: () =>
    Effect.succeed({
      _tag: "succeeded",
      terminalChecks: [],
      mergeability: "mergeable",
      baseRefName: "main",
      headPushedAt: null,
      headSha: null,
      createdAt: null,
      isDraft: null,
    }),
  getPrStatusCheckDiagnostics: () => Effect.succeed([]),
  markPullRequestReadyForReview: () => Effect.void,
  getPullRequestLifecycleStatus: () =>
    Effect.succeed({ _tag: "open" as const }),
  mergePullRequest: () => Effect.succeed({ _tag: "merged" as const }),
  ensureIssueCompletedWithSummary: () => Effect.void,
  closeOpenPullRequestsForBranch: () => Effect.void,
  deleteBranch: () => Effect.void,
}

const makeRuntime = (
  dbOverrides: Partial<DbServiceShape> = {},
  keymaxxerOverrides: Partial<KeymaxxerServiceShape> = {},
  queueOverrides: Partial<QueueServiceShape> = {},
  lifecycleOverrides: Partial<WorkItemLifecycleShape> = {},
  activeBackendOverrides: Partial<ActiveAgentBackendShape> = {},
  localGitOverrides: Partial<{
    readonly inspect: (path: string) => Effect.Effect<LocalRepository, unknown>
  }> = {},
  githubOverrides: Partial<GitHubServiceShape> = {},
  gitlabOverrides: Partial<GitLabServiceShape> = {},
  azureDevOpsOverrides: Partial<AzureDevOpsServiceShape> = {},
  linearOverrides: Partial<LinearServiceShape> = {},
) => {
  const db = stubDbService({
    getConfig: Effect.succeed(config),
    updateConfig: (input) =>
      Effect.succeed({
        selectedAgentBackend: input.selectedAgentBackend,
        defaultModel: input.defaultModel,
        defaultThinkingLevel: input.defaultThinkingLevel,
        reviewModel: input.reviewModel,
        reviewThinkingLevel: input.reviewThinkingLevel,
        maxConcurrentAgentTurns: input.maxConcurrentAgentTurns,
        maxConcurrentWorkItems: input.maxConcurrentWorkItems,
      }),
    addRepository: () => Effect.succeed(repository),
    updateRepositorySettings: (input) =>
      Effect.succeed({
        ...repository,
        paused: input.paused,
        selectedAgentBackend:
          input.selectedAgentBackend === undefined
            ? repository.selectedAgentBackend
            : input.selectedAgentBackend,
        defaultModel: input.defaultModel,
        defaultThinkingLevel: input.defaultThinkingLevel,
        reviewModel: input.reviewModel,
        reviewThinkingLevel: input.reviewThinkingLevel,
        mergePolicy: input.mergePolicy,
        includeAllIssueAuthors: input.includeAllIssueAuthors,
        waitForReadyForReviewChecks: input.waitForReadyForReviewChecks,
        issueTracker: input.issueTracker ?? repository.issueTracker,
        linearProjectId:
          input.linearProjectId === undefined
            ? repository.linearProjectId
            : input.linearProjectId,
        linearProjectName:
          input.linearProjectName === undefined
            ? repository.linearProjectName
            : input.linearProjectName,
        linearWorkflowStatuses:
          input.linearWorkflowStatuses === undefined
            ? repository.linearWorkflowStatuses
            : [...input.linearWorkflowStatuses],
      }),
    listRepositories: Effect.succeed([repository]),
    listSelectedOrInUseBackendIds: Effect.succeed([
      config.selectedAgentBackend,
    ]),
    listIssues: () => Effect.succeed([issue]),
    ...dbOverrides,
  })
  const keymaxxer: KeymaxxerServiceShape = {
    initialize: Effect.void,
    findSecret: () => Effect.succeed(null),
    findSecrets: (inputs) => Effect.succeed(inputs.map(() => null)),
    hasSecret: () => Effect.succeed(false),
    addSecret: () => Effect.succeed(true),
    runWithSecrets: () => Effect.die("not used"),
    ...keymaxxerOverrides,
  }
  const queue = stubQueueService({
    enqueue: () => Effect.succeed(makeJobId()),
    requeueByPayloadTag: () => Effect.succeed(0),
    ...queueOverrides,
  })
  const lifecycle: WorkItemLifecycleShape = {
    maxDurations: {
      create_worktree: Duration.minutes(5),
      install_dependencies: Duration.minutes(15),
      validate_spec: Duration.hours(2),
      implement: Duration.hours(2),
      assess_changes: Duration.minutes(5),
      pre_commit: Duration.hours(2),
      review: Duration.hours(1),
      commit: Duration.minutes(5),
      create_pr: Duration.minutes(10),
      watch_pr_status_checks: Duration.minutes(5),
      resolve_pr_merge_conflict: Duration.hours(2),
      investigate_pr_status_checks: Duration.hours(2),
      mark_pr_ready_for_review: Duration.minutes(5),
      decide_pr_merge: Duration.minutes(15),
      merge_pr: Duration.minutes(5),
      close_issue: Duration.minutes(5),
      local_cleanup: Duration.minutes(5),
    },
    implementNow: unused,
    implementCiRepair: unused,
    unfinishedCiRepairWorkItem: () => Effect.succeed(null),
    startCiRepair: unused,
    considerAutomaticCiRepair: () => Effect.succeed(null),
    considerSpecValidation: () => Effect.void,
    authorizeAsCiRepair: unused,
    implementWith: unused,
    updateWorkItemExecutionProfile: unused,
    implementLocally: unused,
    implementAllWithAutoMerge: unused,
    queue: unused,
    recoverOrphanedStepRuns: Effect.succeed(0),
    interruptRunningStepRunsFromPriorWorker: Effect.succeed(0),
    runStep: unused,
    wakePostponedStep: unused,
    wakeProviderRecovery: unused,
    retry: unused,
    resume: unused,
    pause: unused,
    interrupt: unused,
    start: unused,
    abandon: unused,
    reset: unused,
    getWorkItem: unused,
    listWorkItemsForIssue: unused,
    listWorkItemsForRepository: unused,
    listCompletedWorkItems: unused,
    ownsSessionId: () => Effect.succeed(false),
    findWorkItemBySessionId: unused,
    countCommittedPullRequests: unused,
    timingHistory: unused,
    continueAfterHumanPrOutcome: unused,
    stopForCompetingIssueClosingPullRequests: () => Effect.succeed(0),
    admitWaitingWorkItems: Effect.succeed(0),
    releaseWaitingForBlockers: () => Effect.succeed(0),
    releaseWaitingForCiRepair: () => Effect.succeed(0),
    completeParkedAttentionWhenIssueNoLongerRelevant: () => Effect.succeed(0),
    ...lifecycleOverrides,
  }
  const readyRuntime = readyRuntimeStatus()
  const activeBackend: ActiveAgentBackendShape = {
    listStatuses: Effect.succeed([readyRuntime]),
    getBackendStatus: (backendId) =>
      Effect.succeed(
        backendId === readyRuntime.backend.id ? readyRuntime : null,
      ),
    getStatus: Effect.succeed(readyStatus()),
    setSelectedOrInUse: () => Effect.succeed([readyRuntime]),
    recheck: () => Effect.succeed(readyRuntime),
    inspectStartupBackend: () => Effect.succeed(readyRuntime),
    requireAgentTurnsAllowed: () => Effect.void,
    activate: () => Effect.succeed(readyRuntime),
    drop: () => Effect.void,
    preview: () =>
      Effect.succeed({
        backend: { id: "opencode", label: "OpenCode" },
        kind: "ready" as const,
        reason: null,
        models: readyStatus().models,
        provider: null,
        warnings: [],
      }),
    refreshCatalog: (backendId, _input) =>
      Effect.succeed({
        backend: { id: backendId, label: backendId },
        kind: "ready" as const,
        reason: null,
        models: readyStatus().models,
        provider: null,
        warnings: [],
      }),
    withConfigCoordination: (effect) => effect,
    getRegistration: () =>
      Effect.succeed({
        descriptor: { id: "opencode", label: "OpenCode" },
        capabilities: [
          { _tag: "SessionTelemetry", supported: true },
          { _tag: "KeymaxxerMcp", supported: true },
        ],
      }),
    getActiveRegistration: Effect.succeed({
      descriptor: { id: "opencode", label: "OpenCode" },
      capabilities: [
        { _tag: "SessionTelemetry", supported: true },
        { _tag: "KeymaxxerMcp", supported: true },
      ],
    }),
    startTurn: () => Effect.die("unused"),
    continueTurn: () => Effect.die("unused"),
    inspectBackend: () => Effect.die("unused"),
    getSessionTelemetry: (input) =>
      Effect.succeed(
        missingSessionTelemetry(input.sessionId ?? "", {
          id: "opencode",
          label: "OpenCode",
        }) satisfies SessionTelemetry,
      ),
    getAgentTurnTail: () =>
      Effect.succeed({
        availability: "unsupported" as const,
        backend: { id: "opencode", label: "OpenCode" },
        items: [],
        jumpHint: false,
      }),
    ...activeBackendOverrides,
  }
  if (activeBackendOverrides.refreshCatalog === undefined) {
    const getBackendStatus = activeBackend.getBackendStatus
    const preview = activeBackend.preview
    activeBackend.refreshCatalog = (backendId, input) =>
      getBackendStatus(backendId).pipe(
        Effect.flatMap((status) =>
          status === null
            ? preview(backendId, input)
            : Effect.succeed(toAgentBackendPreview(status)),
        ),
      )
  }
  const localGit = Layer.succeed(LocalGit, {
    inspect: (path) =>
      Effect.succeed({
        forge: repository.forge,
        forgeHost: repository.forgeHost,
        projectPath: repository.projectPath,
        localPath: path,
        isBare: repository.isBare,
        paused: true as const,
      } satisfies LocalRepository),
    ...localGitOverrides,
  })
  const directoryPicker = Layer.succeed(DirectoryPicker, {
    available: Effect.succeed(false),
    pick: Effect.succeed(null),
  })
  return ManagedRuntime.make(
    Layer.mergeAll(
      Layer.succeed(DbService, db),
      Layer.succeed(KeymaxxerService, keymaxxer),
      Layer.succeed(ActiveAgentBackend, activeBackend),
      Layer.succeed(QueueService, queue),
      Layer.succeed(WorkItemLifecycle, lifecycle),
      Layer.succeed(GitHubService, {
        ...defaultGithub,
        ...githubOverrides,
      }),
      Layer.succeed(GitLabService, {
        ...defaultGitlab,
        ...gitlabOverrides,
      }),
      Layer.succeed(AzureDevOpsService, {
        ...defaultAzureDevOps,
        ...azureDevOpsOverrides,
      }),
      Layer.succeed(LinearService, {
        ...defaultLinearServiceShape,
        ...linearOverrides,
      }),
      localGit,
      directoryPicker,
    ),
  )
}

const graphqlRequest = (body: unknown, origin?: string, signal?: AbortSignal) =>
  new Request("http://127.0.0.1:6056/graphql", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(origin === undefined ? {} : { origin }),
    },
    body: JSON.stringify(body),
    ...(signal === undefined ? {} : { signal }),
  })

const waitUntil = async (
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
    }
    await Bun.sleep(5)
  }
}

const addRepositoryRequest = (origin?: string) =>
  graphqlRequest(
    {
      query: `mutation AddRepository($input: AddRepositoryInput!) {
        addRepository(input: $input) { id forge forgeHost projectPath }
      }`,
      variables: {
        input: {
          forge: repository.forge,
          forgeHost: repository.forgeHost,
          projectPath: repository.projectPath,
          localPath: repository.localPath,
          isBare: repository.isBare,
        },
      },
    },
    origin,
  )

describe("GraphQL API", () => {
  let runtime = makeRuntime()

  afterEach(async () => {
    await runtime.dispose()
    runtime = makeRuntime()
  })

  test("reports the injected product version on Query.version", async () => {
    const response = await createGraphqlApi(runtime, {
      version: "0.18.0",
    }).fetch(
      graphqlRequest({
        query: "{ version }",
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: { version: "0.18.0" },
    })
  })

  test("defaults Query.version to the placeholder product version", async () => {
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: "{ version }",
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: { version: "0.0.0" },
    })
  })

  test("serves GraphQL through the supplied runtime", async () => {
    const response = await createGraphqlApi(runtime).fetch(
      addRepositoryRequest(),
    )

    expect(response).toBeInstanceOf(Response)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: {
        addRepository: {
          id: repository.id,
          forge: repository.forge,
          forgeHost: repository.forgeHost,
          projectPath: repository.projectPath,
        },
      },
    })
  })

  test("verifies a GitLab project before adding the repository", async () => {
    const actions: string[] = []
    await runtime.dispose()
    runtime = makeRuntime(
      {
        addRepository: (input) => {
          actions.push(`add:${input.forgeHost}/${input.projectPath}`)
          return Effect.succeed({ ...repository, ...input })
        },
      },
      {},
      {},
      {},
      {},
      {},
      {},
      {
        verifyProject: (identity) =>
          Effect.sync(() => {
            actions.push(`verify:${identity.forgeHost}/${identity.projectPath}`)
            return identity
          }),
        hasCredentials: () => Effect.succeed(false),
        hasAmbientCredentials: () => Effect.succeed(false),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation AddRepository($input: AddRepositoryInput!) {
          addRepository(input: $input) { id }
        }`,
        variables: {
          input: {
            forge: "gitlab",
            forgeHost: "gitlab.com",
            projectPath: "acme/widgets",
            localPath: "/tmp/acme-widgets",
            isBare: false,
          },
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        addRepository: {
          id: repository.id,
        },
      },
    })
    expect(actions).toEqual([
      "verify:gitlab.com/acme/widgets",
      "add:gitlab.com/acme/widgets",
    ])
  })

  test("persists the canonical GitLab API host when verify resolves a different host", async () => {
    let addedInput: {
      forge: "github" | "gitlab"
      forgeHost: string
      projectPath: string
      localPath: string
      isBare: boolean
    } | null = null
    await runtime.dispose()
    runtime = makeRuntime(
      {
        addRepository: (input) => {
          addedInput = input
          return Effect.succeed({
            ...repository,
            forge: input.forge,
            forgeHost: input.forgeHost,
            projectPath: input.projectPath,
            localPath: input.localPath,
            isBare: input.isBare,
          })
        },
      },
      {},
      {},
      {},
      {},
      {
        inspect: (path) =>
          Effect.succeed({
            forge: "gitlab" as const,
            forgeHost: "git.drupal.org",
            projectPath: "project/oauth_client",
            localPath: path,
            isBare: false,
            paused: true as const,
          }),
      },
      {},
      {
        verifyProject: (identity) =>
          Effect.succeed({
            forge: identity.forge,
            forgeHost: "git.drupalcode.org",
            projectPath: identity.projectPath,
          }),
        hasCredentials: () => Effect.succeed(false),
        hasAmbientCredentials: () => Effect.succeed(false),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation AddLocal($path: String!) {
          addLocalRepository(path: $path) {
            forge
            forgeHost
            projectPath
          }
        }`,
        variables: { path: "/tmp/oauth_client" },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        addLocalRepository: {
          forge: "gitlab",
          forgeHost: "git.drupalcode.org",
          projectPath: "project/oauth_client",
        },
      },
    })
    expect(addedInput).toEqual({
      forge: "gitlab",
      forgeHost: "git.drupalcode.org",
      projectPath: "project/oauth_client",
      localPath: "/tmp/oauth_client",
      isBare: false,
    })
  })

  test("rejects an unknown GitLab project before saving", async () => {
    let addRepositoryCalled = false
    await runtime.dispose()
    runtime = makeRuntime(
      {
        addRepository: () => {
          addRepositoryCalled = true
          return Effect.succeed(repository)
        },
      },
      {},
      {},
      {},
      {},
      {},
      {},
      {
        verifyProject: (identity) =>
          Effect.fail(new GitLabProjectUnavailableError(identity)),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation AddRepository($input: AddRepositoryInput!) {
          addRepository(input: $input) { id }
        }`,
        variables: {
          input: {
            forge: "gitlab",
            forgeHost: "gitlab.example",
            projectPath: "missing/project",
            localPath: "/tmp/missing-project",
            isBare: false,
          },
        },
      }),
    )

    expect(await response.json()).toMatchObject({
      errors: [
        {
          extensions: { code: "GITLAB_PROJECT_UNAVAILABLE" },
        },
      ],
    })
    expect(addRepositoryCalled).toBe(false)
  })

  test("verifies an Azure DevOps project before adding the repository", async () => {
    const actions: string[] = []
    await runtime.dispose()
    runtime = makeRuntime(
      {
        addRepository: (input) => {
          actions.push(`add:${input.forgeHost}/${input.projectPath}`)
          return Effect.succeed({ ...repository, ...input })
        },
      },
      {},
      {},
      {},
      {},
      {},
      {},
      {},
      {
        verifyProject: (identity) =>
          Effect.sync(() => {
            actions.push(`verify:${identity.forgeHost}/${identity.projectPath}`)
            return identity
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation AddRepository($input: AddRepositoryInput!) {
          addRepository(input: $input) { id }
        }`,
        variables: {
          input: {
            forge: "azure-devops",
            forgeHost: "dev.azure.com",
            projectPath: "acme/widgets",
            localPath: "/tmp/acme-widgets",
            isBare: false,
          },
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        addRepository: {
          id: repository.id,
        },
      },
    })
    expect(actions).toEqual([
      "verify:dev.azure.com/acme/widgets",
      "add:dev.azure.com/acme/widgets",
    ])
  })

  test("rejects an Azure DevOps repository with no default branch before saving", async () => {
    let addRepositoryCalled = false
    await runtime.dispose()
    runtime = makeRuntime(
      {
        addRepository: () => {
          addRepositoryCalled = true
          return Effect.succeed(repository)
        },
      },
      {},
      {},
      {},
      {},
      {},
      {},
      {},
      {
        verifyProject: (identity) =>
          Effect.fail(
            new AzureDevOpsRequestError({
              message: `Repository ${identity.projectPath} has no default branch; push an initial commit first`,
            }),
          ),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation AddRepository($input: AddRepositoryInput!) {
          addRepository(input: $input) { id }
        }`,
        variables: {
          input: {
            forge: "azure-devops",
            forgeHost: "dev.azure.com",
            projectPath: "acme/widgets",
            localPath: "/tmp/acme-widgets",
            isBare: false,
          },
        },
      }),
    )

    expect(await response.json()).toMatchObject({
      errors: [
        {
          message:
            "Repository acme/widgets has no default branch; push an initial commit first",
          extensions: { code: "AZURE_DEVOPS_REQUEST_FAILED" },
        },
      ],
    })
    expect(addRepositoryCalled).toBe(false)
  })

  test("accepts an Azure DevOps repository whose Git name differs from the project when it has a default branch", async () => {
    let addedPath: string | null = null
    await runtime.dispose()
    runtime = makeRuntime(
      {
        addRepository: (input) => {
          addedPath = input.projectPath
          return Effect.succeed({ ...repository, ...input })
        },
      },
      {},
      {},
      {},
      {},
      {},
      {},
      {},
      {
        verifyProject: (identity) => Effect.succeed(identity),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation AddRepository($input: AddRepositoryInput!) {
          addRepository(input: $input) { projectPath }
        }`,
        variables: {
          input: {
            forge: "azure-devops",
            forgeHost: "dev.azure.com",
            projectPath: "acme/Default/gantry",
            localPath: "/tmp/gantry",
            isBare: false,
          },
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        addRepository: {
          projectPath: "acme/Default/gantry",
        },
      },
    })
    expect(addedPath).toBe("acme/Default/gantry")
  })

  test("suggests add repository command with npx when operator binary is not on PATH", async () => {
    const response = await createGraphqlApi(runtime, {
      commandExists: () => false,
    }).fetch(
      graphqlRequest({
        query: `query { addRepositoryCommand }`,
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        addRepositoryCommand: "npx ready-for-agent add /path/to/local/repo",
      },
    })
  })

  test("suggests add repository command without npx when operator binary is on PATH", async () => {
    const response = await createGraphqlApi(runtime, {
      commandExists: (command) => command === "ready-for-agent",
    }).fetch(
      graphqlRequest({
        query: `query { addRepositoryCommand }`,
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        addRepositoryCommand: "ready-for-agent add /path/to/local/repo",
      },
    })
  })

  test("reports directory picker availability from DirectoryPicker service", async () => {
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query { directoryPickerAvailable }`,
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        directoryPickerAvailable: false,
      },
    })
  })

  test("addLocalRepository inspects then adds via DbService", async () => {
    let addedInput: {
      forge: "github" | "gitlab"
      forgeHost: string
      projectPath: string
      localPath: string
      isBare: boolean
    } | null = null
    const addRuntime = makeRuntime({
      addRepository: (input) => {
        addedInput = input
        return Effect.succeed({
          ...repository,
          forge: input.forge,
          forgeHost: input.forgeHost,
          projectPath: input.projectPath,
          localPath: input.localPath,
          isBare: input.isBare,
        })
      },
    })

    try {
      const response = await createGraphqlApi(addRuntime).fetch(
        graphqlRequest({
          query: `mutation AddLocal($path: String!) {
            addLocalRepository(path: $path) {
              id
              forge
              forgeHost
              projectPath
              localPath
              isBare
            }
          }`,
          variables: { path: "/tmp/fixture-repo" },
        }),
      )

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        data: {
          addLocalRepository: {
            id: repository.id,
            forge: repository.forge,
            forgeHost: repository.forgeHost,
            projectPath: repository.projectPath,
            localPath: "/tmp/fixture-repo",
            isBare: repository.isBare,
          },
        },
      })
      expect(addedInput).toEqual({
        forge: repository.forge,
        forgeHost: repository.forgeHost,
        projectPath: repository.projectPath,
        localPath: "/tmp/fixture-repo",
        isBare: repository.isBare,
      })
    } finally {
      await addRuntime.dispose()
    }
  })

  test("inspectLocalRepository returns the guessed identity without saving", async () => {
    let addRepositoryCalled = false
    const inspectRuntime = makeRuntime({
      addRepository: () => {
        addRepositoryCalled = true
        return Effect.succeed(repository)
      },
    })

    try {
      const response = await createGraphqlApi(inspectRuntime).fetch(
        graphqlRequest({
          query: `mutation {
            inspectLocalRepository(path: "/tmp/fixture-repo") {
              forge
              forgeHost
              projectPath
              localPath
              isBare
            }
          }`,
        }),
      )

      expect(await response.json()).toEqual({
        data: {
          inspectLocalRepository: {
            forge: repository.forge,
            forgeHost: repository.forgeHost,
            projectPath: repository.projectPath,
            localPath: "/tmp/fixture-repo",
            isBare: repository.isBare,
          },
        },
      })
      expect(addRepositoryCalled).toBe(false)
    } finally {
      await inspectRuntime.dispose()
    }
  })

  test("inspectLocalRepository returns Azure DevOps identity without Forge verification", async () => {
    let verifyCalled = false
    const inspectRuntime = makeRuntime(
      {},
      {},
      {},
      {},
      {},
      {
        inspect: (path) =>
          Effect.succeed({
            forge: "azure-devops" as const,
            forgeHost: "dev.azure.com",
            projectPath: "acme/widgets",
            localPath: path,
            isBare: false,
            paused: true as const,
          }),
      },
      {},
      {},
      {
        verifyProject: (identity) => {
          verifyCalled = true
          return Effect.fail(
            new AzureDevOpsRequestError({
              message: `Repository ${identity.projectPath} has no default branch; push an initial commit first`,
            }),
          )
        },
      },
    )

    try {
      const response = await createGraphqlApi(inspectRuntime).fetch(
        graphqlRequest({
          query: `mutation {
            inspectLocalRepository(path: "/tmp/empty-azure-repo") {
              forge
              forgeHost
              projectPath
            }
          }`,
        }),
      )

      expect(await response.json()).toEqual({
        data: {
          inspectLocalRepository: {
            forge: "azure-devops",
            forgeHost: "dev.azure.com",
            projectPath: "acme/widgets",
          },
        },
      })
      expect(verifyCalled).toBe(false)
    } finally {
      await inspectRuntime.dispose()
    }
  })

  test("addLocalRepository rejects an empty path", async () => {
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation {
          addLocalRepository(path: "   ") { id }
        }`,
      }),
    )

    const body = (await response.json()) as {
      errors?: ReadonlyArray<{
        message: string
        extensions?: { code?: string }
      }>
    }
    expect(body.errors?.[0]?.message).toContain("Path is required")
    expect(body.errors?.[0]?.extensions?.code).toBe("BAD_USER_INPUT")
  })

  test("addLocalRepository maps LocalGit inspect failures to GraphQL errors", async () => {
    const failRuntime = makeRuntime(
      {},
      {},
      {},
      {},
      {},
      {
        inspect: (path) => Effect.fail(new NotAGitRepository({ path })),
      },
    )
    try {
      const response = await createGraphqlApi(failRuntime).fetch(
        graphqlRequest({
          query: `mutation {
            addLocalRepository(path: "/tmp/not-a-repo") { id }
          }`,
        }),
      )
      const body = (await response.json()) as {
        errors?: ReadonlyArray<{
          message: string
          extensions?: { code?: string }
        }>
      }
      expect(body.errors?.[0]?.message).toContain("Not a git repository")
      expect(body.errors?.[0]?.extensions?.code).toBe("NOT_A_GIT_REPOSITORY")
    } finally {
      await failRuntime.dispose()
    }
  })

  test("pickLocalDirectory returns null when picker yields no path", async () => {
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation { pickLocalDirectory }`,
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        pickLocalDirectory: null,
      },
    })
  })

  test("activates Issue Polling when adding a repository that already has a GitHub token", async () => {
    const ensured: Array<{
      queue: string
      key: string
      payload: Record<string, unknown>
      delayMs: number
    }> = []
    const enqueued: Array<{
      queue: string
      payload: Record<string, unknown>
      retryLimit: number | undefined
    }> = []
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {
        findSecret: ({ account, provider }) =>
          Effect.succeed(
            provider === "github" && account === `${repository.projectPath}`
              ? "GITHUB_TOKEN_ACME_WIDGETS"
              : null,
          ),
      },
      {
        ensureKeyed: (queueName, key, payload, delay) =>
          Effect.sync(() => {
            ensured.push({
              queue: queueName,
              key,
              payload,
              delayMs: Duration.toMillis(delay),
            })
            return { jobId: makeJobId(), created: true }
          }),
        enqueue: (queueName, payload, options) =>
          Effect.sync(() => {
            enqueued.push({
              queue: queueName,
              payload,
              retryLimit: options?.retryLimit,
            })
            return makeJobId()
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      addRepositoryRequest(),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: {
        addRepository: {
          id: repository.id,
          forge: repository.forge,
          forgeHost: repository.forgeHost,
          projectPath: repository.projectPath,
        },
      },
    })
    expect(ensured).toHaveLength(1)
    expect(ensured[0]?.queue).toBe("issue-poll")
    expect(ensured[0]?.key).toBe(repository.id)
    expect(ensured[0]?.payload).toEqual({
      _tag: "refresh-repository",
      repositoryId: repository.id,
    })
    expect(ensured[0]?.delayMs).toBeGreaterThanOrEqual(30_000)
    expect(ensured[0]?.delayMs).toBeLessThanOrEqual(45_000)
    expect(enqueued).toEqual([
      {
        queue: "issue-refresh",
        payload: {
          _tag: "refresh-repository",
          repositoryId: repository.id,
        },
        retryLimit: 1,
      },
    ])
  })

  test("activates Issue Polling with ambient GitHub authentication", async () => {
    let ensured = false
    let enqueued = false
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {
        enabled: false,
        findSecret: () => Effect.die("must not inspect the vault"),
      },
      {
        ensureKeyed: () => {
          ensured = true
          return Effect.succeed({ jobId: makeJobId(), created: true })
        },
        enqueue: () => {
          enqueued = true
          return Effect.succeed(makeJobId())
        },
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      addRepositoryRequest(),
    )

    expect(response.status).toBe(200)
    expect((await response.json()).data.addRepository.id).toBe(repository.id)
    expect(ensured).toBe(true)
    expect(enqueued).toBe(true)
  })

  test("activates Issue Polling when ambient GitLab authentication resolves", async () => {
    let ensured = false
    let enqueued = false
    await runtime.dispose()
    runtime = makeRuntime(
      {
        addRepository: (input) =>
          Effect.succeed({ ...repository, ...input, paused: true }),
      },
      {
        // Vault-first: look up the GitLab secret (miss), then fall back to ambient.
        findSecret: ({ provider }) =>
          provider === "github"
            ? Effect.die("must not inspect GitHub credentials")
            : Effect.succeed(null),
      },
      {
        ensureKeyed: () => {
          ensured = true
          return Effect.succeed({ jobId: makeJobId(), created: true })
        },
        enqueue: () => {
          enqueued = true
          return Effect.succeed(makeJobId())
        },
      },
      {},
      {},
      {},
      {},
      {
        hasCredentials: () => Effect.succeed(true),
        hasAmbientCredentials: () => Effect.succeed(true),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation AddRepository($input: AddRepositoryInput!) {
          addRepository(input: $input) { id paused }
        }`,
        variables: {
          input: {
            forge: "gitlab",
            forgeHost: "git.drupalcode.org",
            projectPath: "project/oauth_client",
            localPath: "/tmp/oauth_client",
            isBare: false,
          },
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        addRepository: {
          id: repository.id,
          paused: true,
        },
      },
    })
    expect(ensured).toBe(true)
    expect(enqueued).toBe(true)
  })

  test("does not activate Issue Polling when adding a repository without a GitHub token", async () => {
    let ensured = false
    let enqueued = false
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {
        findSecret: () => Effect.succeed(null),
      },
      {
        ensureKeyed: () => {
          ensured = true
          return Effect.succeed({ jobId: makeJobId(), created: true })
        },
        enqueue: () => {
          enqueued = true
          return Effect.succeed(makeJobId())
        },
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      addRepositoryRequest(),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: {
        addRepository: {
          id: repository.id,
          forge: repository.forge,
          forgeHost: repository.forgeHost,
          projectPath: repository.projectPath,
        },
      },
    })
    expect(ensured).toBe(false)
    expect(enqueued).toBe(false)
  })

  test("keeps the added repository when automatic Issue Polling activation fails", async () => {
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {
        findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
      },
      {
        ensureKeyed: () =>
          Effect.fail(
            new EnqueueError({
              queue: "issue-poll",
              message: "queue unavailable",
            }),
          ),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      addRepositoryRequest(),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: {
        addRepository: {
          id: repository.id,
          forge: repository.forge,
          forgeHost: repository.forgeHost,
          projectPath: repository.projectPath,
        },
      },
    })
  })

  test("streams repository membership changes", async () => {
    await runtime.dispose()
    runtime = makeRuntime({ repositoryChanges: Stream.make(undefined) })

    const response = await createGraphqlApi(runtime).fetch(
      new Request("http://127.0.0.1:6056/graphql", {
        method: "POST",
        headers: {
          accept: "text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          query: "subscription { repositoriesChanged }",
        }),
      }),
    )

    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    expect(await response.text()).toContain(
      '"data":{"repositoriesChanged":true}',
    )
  })

  test("lists repositories", async () => {
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query ListRepositories {
          repositories {
            id
            forge
            issueTracker
            forgeHost
            projectPath
            localPath
            isBare
            paused
            defaultModel
            defaultThinkingLevel
            mergePolicy
            includeAllIssueAuthors
            waitForReadyForReviewChecks
            issuesReconciledAt
          }
        }`,
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: {
        repositories: [
          {
            id: repository.id,
            forge: repository.forge,
            issueTracker: repository.issueTracker,
            forgeHost: repository.forgeHost,
            projectPath: repository.projectPath,
            localPath: repository.localPath,
            isBare: repository.isBare,
            paused: repository.paused,
            defaultModel: null,
            defaultThinkingLevel: null,
            mergePolicy: "OFF",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
            issuesReconciledAt: null,
          },
        ],
      },
    })
  })

  test("exposes Work Item Original Issue Source alongside issueNumber", async () => {
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([workItem]),
      },
    )
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItemSource($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            issueNumber
            issueSource {
              tracker
              nativeId
              displayId
              url
            }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            issueNumber: 42,
            issueSource: {
              tracker: "github",
              nativeId: "42",
              displayId: "42",
              url: issue.url,
            },
          },
        ],
      },
    })
  })

  test("updateRepositorySettings persists Merge Policy always and no longer exposes autoMerge", async () => {
    await runtime.dispose()
    let savedPolicy: string | undefined
    runtime = makeRuntime({
      updateRepositorySettings: (input) => {
        savedPolicy = input.mergePolicy
        return Effect.succeed({
          ...repository,
          mergePolicy: input.mergePolicy,
        })
      },
    })

    const unknownField = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query ListRepositories { repositories { autoMerge } }`,
      }),
    )
    const unknownPayload = (await unknownField.json()) as {
      errors?: ReadonlyArray<{ message?: string }>
    }
    expect(unknownPayload.errors?.[0]?.message).toMatch(/autoMerge/)

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation UpdateRepositorySettings($input: UpdateRepositorySettingsInput!) {
          updateRepositorySettings(input: $input) { mergePolicy }
        }`,
        variables: {
          input: {
            repositoryId: repository.id,
            paused: true,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "ALWAYS",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          },
        },
      }),
    )
    expect(await response.json()).toEqual({
      data: { updateRepositorySettings: { mergePolicy: "ALWAYS" } },
    })
    expect(savedPolicy).toBe("always")
  })

  test("defaults Issue Tracker to GitHub on add and configures Linear in settings", async () => {
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `{ repositories { forge issueTracker linearProjectId linearWorkflowStatuses { teamId } } }`,
      }),
    )
    expect(await response.json()).toEqual({
      data: {
        repositories: [
          {
            forge: "github",
            issueTracker: "github",
            linearProjectId: null,
            linearWorkflowStatuses: [],
          },
        ],
      },
    })

    const saved = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation UpdateRepositorySettings($input: UpdateRepositorySettingsInput!) {
          updateRepositorySettings(input: $input) {
            issueTracker
            linearProjectId
            linearProjectName
            linearWorkflowStatuses {
              teamId
              teamKey
              inProgressStateId
              doneStateId
            }
          }
        }`,
        variables: {
          input: {
            repositoryId: repository.id,
            paused: true,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "OFF",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
            issueTracker: "linear",
            linearProjectId: "proj-1",
            linearProjectName: "Widgets",
            linearWorkflowStatuses: [
              {
                teamId: "team-eng",
                teamKey: "ENG",
                teamName: "Engineering",
                inProgressStateId: "progress",
                inProgressStateName: "In Progress",
                doneStateId: "done",
                doneStateName: "Done",
              },
            ],
          },
        },
      }),
    )
    expect(await saved.json()).toEqual({
      data: {
        updateRepositorySettings: {
          issueTracker: "linear",
          linearProjectId: "proj-1",
          linearProjectName: "Widgets",
          linearWorkflowStatuses: [
            {
              teamId: "team-eng",
              teamKey: "ENG",
              inProgressStateId: "progress",
              doneStateId: "done",
            },
          ],
        },
      },
    })
  })

  test("starts a Linear leaf Issue through Implement Now using Original Issue Source", async () => {
    await runtime.dispose()
    const linearIssue = {
      ...issue,
      issueNumber: 123,
      issueTracker: "linear" as const,
      nativeId: "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
      displayId: "ENG-123",
      url: "https://linear.app/acme/issue/ENG-123",
      title: "Ship Linear execution",
    }
    const created = {
      ...workItem,
      issueNumber: 123,
      issueSource: {
        tracker: "linear" as const,
        nativeId: linearIssue.nativeId,
        displayId: linearIssue.displayId,
        url: linearIssue.url,
      },
      issueTitle: linearIssue.title,
    }
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([
          makeRepositoryRecord({
            ...repository,
            issueTracker: "linear",
            linearProjectId: "proj-1",
          }),
        ]),
        listIssues: () => Effect.succeed([linearIssue]),
      },
      {},
      {},
      {
        implementNow: () => Effect.succeed(created),
      },
    )
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation {
          implementNow(repositoryId: "${repository.id}", nativeId: "${linearIssue.nativeId}") {
            id
            issueNumber
            issueSource { tracker nativeId displayId url }
          }
        }`,
      }),
    )
    const payload = (await response.json()) as {
      data?: {
        implementNow?: {
          id: string
          issueNumber: number
          issueSource: {
            tracker: string
            nativeId: string
            displayId: string
            url: string
          }
        }
      }
      errors?: ReadonlyArray<{ extensions?: { code?: string } }>
    }
    expect(payload.errors).toBeUndefined()
    expect(payload.data?.implementNow).toEqual({
      id: created.id,
      issueNumber: 123,
      issueSource: {
        tracker: "linear",
        nativeId: linearIssue.nativeId,
        displayId: "ENG-123",
        url: linearIssue.url,
      },
    })
  })

  test("forwards a Linear parent native ID to Implement All", async () => {
    const parentNativeId = "a1b2c3d4-e5f6-7890-abcd-ef1234567890"
    let receivedArgs: readonly [string, string] | undefined
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([
          makeRepositoryRecord({
            ...repository,
            issueTracker: "linear",
            linearProjectId: "proj-1",
          }),
        ]),
      },
      {},
      {},
      {
        implementAllWithAutoMerge: (repositoryId, nativeId) => {
          receivedArgs = [repositoryId, nativeId]
          return Effect.succeed([workItem])
        },
      },
    )
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation {
          implementAllWithAutoMerge(repositoryId: "${repository.id}", nativeId: "${parentNativeId}") { id }
        }`,
      }),
    )
    expect(await response.json()).toEqual({
      data: { implementAllWithAutoMerge: [{ id: workItem.id }] },
    })
    expect(receivedArgs).toEqual([repository.id, parentNativeId])
  })

  test("reports Linear credential independently of GitHub", async () => {
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {
        findSecret: (input) =>
          Effect.succeed(
            input.provider === LINEAR_VAULT_PROVIDER &&
              input.account === LINEAR_VAULT_ACCOUNT
              ? LINEAR_API_KEY_SECRET_NAME
              : null,
          ),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `{ linearCredential { configured secretName creationUrl } }`,
      }),
    )
    expect(await response.json()).toEqual({
      data: {
        linearCredential: {
          configured: true,
          secretName: LINEAR_API_KEY_SECRET_NAME,
          creationUrl: LINEAR_API_KEY_CREATION_URL,
        },
      },
    })
  })

  test("lists Linear projects and suggested team workflow statuses", async () => {
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {},
      {},
      {},
      {},
      {},
      {},
      {
        listProjects: () =>
          Effect.succeed([
            {
              id: "proj-1",
              name: "Widgets",
              url: "https://linear.app/acme/project/widgets",
            },
          ]),
        listProjectWorkflow: (projectId) =>
          Effect.succeed(
            projectId === "proj-1"
              ? [
                  {
                    teamId: "team-eng",
                    teamKey: "ENG",
                    teamName: "Engineering",
                    states: [
                      {
                        id: "progress",
                        name: "In Progress",
                        type: "started",
                        position: 1,
                      },
                      {
                        id: "done",
                        name: "Done",
                        type: "completed",
                        position: 2,
                      },
                    ],
                    suggestedInProgressStateId: "progress",
                    suggestedDoneStateId: "done",
                  },
                ]
              : [],
          ),
      },
    )

    const projects = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `{ linearProjects { id name url } }`,
      }),
    )
    expect(await projects.json()).toEqual({
      data: {
        linearProjects: [
          {
            id: "proj-1",
            name: "Widgets",
            url: "https://linear.app/acme/project/widgets",
          },
        ],
      },
    })

    const workflow = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `{
          linearProjectWorkflow(projectId: "proj-1") {
            teamId
            teamKey
            suggestedInProgressStateId
            suggestedDoneStateId
          }
        }`,
      }),
    )
    expect(await workflow.json()).toEqual({
      data: {
        linearProjectWorkflow: [
          {
            teamId: "team-eng",
            teamKey: "ENG",
            suggestedInProgressStateId: "progress",
            suggestedDoneStateId: "done",
          },
        ],
      },
    })
  })

  test("opens Keymaxxer setup for a missing Linear API key", async () => {
    let tokenName: string | null = null
    let addCalls = 0
    let addedInput: Parameters<KeymaxxerServiceShape["addSecret"]>[0] | null =
      null
    const ensured: string[] = []
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([
          makeRepositoryRecord({
            ...repository,
            issueTracker: "linear",
            linearProjectId: "proj-1",
          }),
        ]),
      },
      {
        findSecret: () => Effect.succeed(tokenName),
        addSecret: (input) =>
          Effect.sync(() => {
            addCalls += 1
            addedInput = input
            tokenName = LINEAR_API_KEY_SECRET_NAME
            return true
          }),
      },
      {
        ensureKeyed: (_queue, key) =>
          Effect.sync(() => {
            ensured.push(key)
            return { jobId: makeJobId(), created: true }
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation {
          addLinearApiKey { configured secretName creationUrl }
        }`,
      }),
    )
    expect(await response.json()).toEqual({
      data: {
        addLinearApiKey: {
          configured: true,
          secretName: LINEAR_API_KEY_SECRET_NAME,
          creationUrl: LINEAR_API_KEY_CREATION_URL,
        },
      },
    })
    expect(addCalls).toBe(1)
    expect(addedInput).toEqual({
      name: LINEAR_API_KEY_SECRET_NAME,
      provider: LINEAR_VAULT_PROVIDER,
      account: LINEAR_VAULT_ACCOUNT,
      environment: "prod",
      access: "read-write",
      description: "Linear personal API key for Ready for Agent",
      tags: "ready-for-agent,harness,linear",
    })
    expect(ensured).toEqual([repository.id])
  })

  test("reports repository GitHub credential status", async () => {
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {
        findSecrets: (inputs) =>
          Effect.succeed(
            inputs.map(({ account, provider }) =>
              provider === "github" && account === "acme/widgets"
                ? "MY_GITHUB_TOKEN"
                : null,
            ),
          ),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          repositoryCredentials {
            repositoryId configured githubTokenSecretName githubTokenCreationUrl
          }
        }`,
      }),
    )
    const body = (await response.json()) as {
      data: { repositoryCredentials: Array<Record<string, unknown>> }
    }

    expect(body.data.repositoryCredentials).toEqual([
      {
        repositoryId: repository.id,
        configured: true,
        githubTokenSecretName: "MY_GITHUB_TOKEN",
        githubTokenCreationUrl: expect.stringContaining(
          "github.com/settings/personal-access-tokens/new",
        ),
      },
    ])
    const creationUrl = new URL(
      body.data.repositoryCredentials[0]!.githubTokenCreationUrl as string,
    )
    expect(creationUrl.searchParams.get("name")).toBe("rfa - widgets")
    expect(creationUrl.searchParams.get("issues")).toBe("write")
    expect(creationUrl.searchParams.get("contents")).toBe("write")
    expect(creationUrl.searchParams.get("pull_requests")).toBe("write")
    expect(creationUrl.searchParams.get("actions")).toBe("write")
    expect(creationUrl.searchParams.get("workflows")).toBe("write")
    expect(creationUrl.searchParams.get("statuses")).toBe("read")
    expect(creationUrl.searchParams.get("checks")).toBeNull()
    expect(creationUrl.searchParams.get("description")).toContain(
      "docs/forge-token-scopes.md",
    )
  })

  test("reports ambient GitHub authentication as configured", async () => {
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {
        enabled: false,
        findSecrets: () => Effect.die("must not inspect the vault"),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          repositoryCredentials { repositoryId configured }
        }`,
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        repositoryCredentials: [
          { repositoryId: repository.id, configured: true },
        ],
      },
    })
  })

  test("keeps GitHub token attribution correct when a non-github/gitlab Repository sits between two GitHub Repositories", async () => {
    // Regression test: repositoryCredentials must key vault batch results by
    // Repository id, not by a running index over the unfiltered Repository
    // list — a third Forge (Azure DevOps) between two GitHub Repositories
    // must not shift which vault token each GitHub Repository is shown with.
    const githubRepositoryA = repository
    const azureDevOpsRepository = makeRepositoryRecord({
      id: "repo-01J00000000000000000000002",
      forge: "azure-devops",
      forgeHost: "dev.azure.com",
      projectPath: "acme/other",
    })
    const githubRepositoryB = makeRepositoryRecord({
      id: "repo-01J00000000000000000000003",
      projectPath: "acme/second",
    })
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([
          githubRepositoryA,
          azureDevOpsRepository,
          githubRepositoryB,
        ]),
      },
      {
        findSecrets: (inputs) =>
          Effect.succeed(
            inputs.map(({ provider, account }) => {
              if (provider === "azure-devops") return null
              if (provider !== "github") {
                throw new Error(`Unexpected vault probe for ${provider}`)
              }
              if (account === "acme/widgets") return "TOKEN_A"
              if (account === "acme/second") return "TOKEN_B"
              return null
            }),
          ),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          repositoryCredentials {
            repositoryId configured githubTokenSecretName
          }
        }`,
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        repositoryCredentials: [
          {
            repositoryId: githubRepositoryA.id,
            configured: true,
            githubTokenSecretName: "TOKEN_A",
          },
          {
            repositoryId: azureDevOpsRepository.id,
            configured: false,
            githubTokenSecretName: "AZURE_DEVOPS_TOKEN_ACME_OTHER",
          },
          {
            repositoryId: githubRepositoryB.id,
            configured: true,
            githubTokenSecretName: "TOKEN_B",
          },
        ],
      },
    })
  })

  test("opens Keymaxxer setup for a missing repository token", async () => {
    let tokenName: string | null = null
    let addCalls = 0
    let addedInput: Parameters<KeymaxxerServiceShape["addSecret"]>[0] | null =
      null
    const ensured: string[] = []
    const enqueued: string[] = []
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {
        findSecret: () => Effect.succeed(tokenName),
        addSecret: (input) =>
          Effect.sleep("10 millis").pipe(
            Effect.map(() => {
              addCalls += 1
              addedInput = input
              tokenName = "RENAMED_GITHUB_TOKEN"
              return true
            }),
          ),
      },
      {
        ensureKeyed: (_queue, key) =>
          Effect.sync(() => {
            ensured.push(key)
            return { jobId: makeJobId(), created: true }
          }),
        enqueue: (_queue) =>
          Effect.sync(() => {
            enqueued.push("refresh")
            return makeJobId()
          }),
      },
    )

    const api = createGraphqlApi(runtime)
    const request = () =>
      api.fetch(
        graphqlRequest({
          query: `mutation AddToken($repositoryId: ID!) {
          addRepositoryGitHubToken(repositoryId: $repositoryId) {
            repositoryId configured githubTokenSecretName
          }
        }`,
          variables: { repositoryId: repository.id },
        }),
      )
    const [response, concurrentResponse] = await Promise.all([
      request(),
      request(),
    ])

    const expectedResponse = {
      data: {
        addRepositoryGitHubToken: {
          repositoryId: repository.id,
          configured: true,
          githubTokenSecretName: "RENAMED_GITHUB_TOKEN",
        },
      },
    }
    expect(await response.json()).toEqual(expectedResponse)
    expect(await concurrentResponse.json()).toEqual(expectedResponse)
    expect(addCalls).toBe(1)
    expect(addedInput).toEqual({
      name: "GITHUB_TOKEN_ACME_WIDGETS",
      provider: "github",
      account: "acme/widgets",
      environment: "prod",
      access: "read-write",
      description:
        "Fine-grained GitHub token for Ready for Agent on acme/widgets",
      tags: "ready-for-agent,harness,github",
    })
    // Concurrent requests share token provisioning; both may activate polling.
    expect(ensured.every((id) => id === repository.id)).toBe(true)
    expect(ensured.length).toBeGreaterThanOrEqual(1)
    expect(enqueued.length).toBeGreaterThanOrEqual(1)
  })

  test("rejects a saved token whose metadata no longer matches", async () => {
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {
        findSecret: () => Effect.succeed(null),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation {
          addRepositoryGitHubToken(repositoryId: "${repository.id}") {
            configured
          }
        }`,
      }),
    )

    expect(await response.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          message:
            "The saved Keymaxxer secret does not match this GitHub repository",
          extensions: { code: "REPOSITORY_CREDENTIAL_ERROR" },
        }),
      ],
    })
  })

  test("removes a repository and suspends Issue Polling", async () => {
    let removedRepositoryId: string | undefined
    let removeKeyedCalls = 0
    await runtime.dispose()
    runtime = makeRuntime(
      {
        removeRepository: (repositoryId) => {
          removedRepositoryId = repositoryId
          return Effect.void
        },
      },
      {},
      {
        removeKeyed: () =>
          Effect.sync(() => {
            removeKeyedCalls += 1
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation RemoveRepository($repositoryId: ID!) {
          removeRepository(repositoryId: $repositoryId)
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(await response.json()).toEqual({
      data: { removeRepository: repository.id },
    })
    expect(removedRepositoryId).toBe(repository.id)
    expect(removeKeyedCalls).toBe(1)
  })

  test("resets a Work Item", async () => {
    const workItemId = makeWorkItemId()
    let resetWorkItemId: string | undefined
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        reset: (id) => {
          resetWorkItemId = id
          return Effect.succeed(workItemId)
        },
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation ResetWorkItem($workItemId: ID!) {
          resetWorkItem(workItemId: $workItemId)
        }`,
        variables: { workItemId },
      }),
    )

    expect(await response.json()).toEqual({
      data: { resetWorkItem: workItemId },
    })
    expect(resetWorkItemId).toBe(workItemId)
  })

  test("maps missing Work Item reset to WORK_ITEM_NOT_FOUND", async () => {
    const workItemId = "wi-01AAAAAAAAAAAAAAAAAAAAAAAA"
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        reset: (id) =>
          Effect.fail(new WorkItemNotFoundError({ workItemId: id })),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation ResetWorkItem($workItemId: ID!) {
          resetWorkItem(workItemId: $workItemId)
        }`,
        variables: { workItemId },
      }),
    )

    expect(await response.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          message: `Work Item not found: ${workItemId}`,
          extensions: { code: "WORK_ITEM_NOT_FOUND" },
        }),
      ],
    })
  })

  test("remote execution requires a local profile and valid MicroVM settings before writing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "remote-settings-"))
    try {
      const environment = {
        AWS_CONFIG_FILE: join(dir, "config"),
        AWS_SHARED_CREDENTIALS_FILE: join(dir, "credentials"),
      }
      writeFileSync(
        environment.AWS_CONFIG_FILE,
        [
          "[profile dev]",
          "region = us-east-1",
          "[profile services.production]",
          "region = eu-west-2",
          "[profile sso-session.dev]",
          "region = us-east-2",
          "[sso-session company]",
          "sso_region = us-east-1",
          "[services internal]",
          "s3 =",
          "  endpoint_url = https://example.org",
        ].join("\n"),
      )
      writeFileSync(
        environment.AWS_SHARED_CREDENTIALS_FILE,
        "[build]\naws_secret_access_key = synthetic-secret\n",
      )
      const writes: unknown[] = []
      const api = createGraphqlApi(
        makeRuntime({
          updateConfig: (input) => {
            writes.push(input.remoteExecution)
            return Effect.succeed({
              ...config,
              remoteExecution: input.remoteExecution ?? undefined,
            })
          },
        }),
        { environment },
      )
      const fields =
        "remoteExecution { profile region architecture memoryMiB lifetimeSeconds }"
      const read = await api.fetch(
        graphqlRequest({
          query: `query { config { ${fields} } remoteExecutionOptions { profiles sizesMiB } }`,
        }),
      )
      expect(await read.json()).toEqual({
        data: {
          config: { remoteExecution: null },
          remoteExecutionOptions: {
            profiles: [
              "build",
              "dev",
              "services.production",
              "sso-session.dev",
            ],
            sizesMiB: [512, 1024, 2048, 4096, 8192],
          },
        },
      })
      const save = async (remoteExecution: unknown) => {
        const response = await api.fetch(
          graphqlRequest({
            query: `mutation Save($input: UpdateConfigInput!) { updateConfig(input: $input) { ${fields} } }`,
            variables: {
              input: {
                selectedAgentBackend: "opencode",
                maxConcurrentAgentTurns: 2,
                maxConcurrentWorkItems: 5,
                remoteExecution,
              },
            },
          }),
        )
        return response.json()
      }
      const valid = {
        profile: "services.production",
        region: "ap-southeast-1",
        architecture: "ARM_64",
        memoryMiB: 4096,
        lifetimeSeconds: 28800,
      }
      for (const patch of [
        { profile: "" },
        { profile: "missing" },
        { profile: "services.internal" },
        { profile: "sso-session.company" },
        { region: "unknown" },
        { architecture: "arm" },
        { memoryMiB: 3072 },
        { lifetimeSeconds: 0 },
        { lifetimeSeconds: 28801 },
        { profile: undefined },
        { secretAccessKey: "synthetic-secret" },
      ]) {
        expect((await save({ ...valid, ...patch })).errors).toBeDefined()
      }
      expect(writes).toEqual([])
      expect(await save(valid)).toEqual({
        data: { updateConfig: { remoteExecution: valid } },
      })
      expect(await save(null)).toEqual({
        data: { updateConfig: { remoteExecution: null } },
      })
      // Missing or malformed config must not break discovery or expose raw errors.
      for (const contents of [
        null,
        "[profile __proto__]\nregion = us-east-1\n",
      ]) {
        if (contents === null) rmSync(environment.AWS_CONFIG_FILE)
        else writeFileSync(environment.AWS_CONFIG_FILE, contents)
        const options = await api.fetch(
          graphqlRequest({
            query: "query { remoteExecutionOptions { profiles } }",
          }),
        )
        expect(await options.json()).toEqual({
          data: { remoteExecutionOptions: { profiles: ["build"] } },
        })
        expect((await save(valid)).errors[0].extensions.field).toBe(
          "remoteExecution",
        )
      }
      expect(writes).toEqual([valid, null])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("reads and updates config", async () => {
    const queryResponse = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query { config { selectedAgentBackend defaultModel defaultThinkingLevel reviewModel reviewThinkingLevel maxConcurrentAgentTurns maxConcurrentWorkItems } }`,
      }),
    )
    expect(await queryResponse.json()).toEqual({ data: { config } })

    const mutationResponse = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) {
            selectedAgentBackend defaultModel defaultThinkingLevel reviewModel reviewThinkingLevel maxConcurrentAgentTurns maxConcurrentWorkItems
          }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "opencode",
            defaultModel: "anthropic/claude-sonnet-4-5",
            defaultThinkingLevel: "high",
            reviewModel: "opencode/deepseek-v4-flash-free",
            reviewThinkingLevel: "max",
            maxConcurrentAgentTurns: 3,
            maxConcurrentWorkItems: 7,
          },
        },
      }),
    )
    expect(await mutationResponse.json()).toEqual({
      data: {
        updateConfig: {
          selectedAgentBackend: "opencode",
          defaultModel: "anthropic/claude-sonnet-4-5",
          defaultThinkingLevel: "high",
          reviewModel: "opencode/deepseek-v4-flash-free",
          reviewThinkingLevel: "max",
          maxConcurrentAgentTurns: 3,
          maxConcurrentWorkItems: 7,
        },
      },
    })
  })

  test("validates provider recovery maximum wait and keeps omit unchanged", async () => {
    const writes: Array<number | null> = []
    const configWrites: string[] = []
    const runtime = makeRuntime({
      getProviderRecoveryMaxWaitMs: Effect.succeed(90 * 60_000),
      updateConfig: (input) => {
        configWrites.push(input.selectedAgentBackend)
        return Effect.succeed({
          selectedAgentBackend: input.selectedAgentBackend,
          defaultModel: input.defaultModel,
          defaultThinkingLevel: input.defaultThinkingLevel,
          reviewModel: input.reviewModel,
          reviewThinkingLevel: input.reviewThinkingLevel,
          maxConcurrentAgentTurns: input.maxConcurrentAgentTurns,
          maxConcurrentWorkItems: input.maxConcurrentWorkItems,
        })
      },
      setProviderRecoveryMaxWaitMs: (value) => {
        writes.push(value)
        return Effect.succeed(value)
      },
    })
    const read = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query { config { providerRecoveryMaxWaitMs } }`,
      }),
    )
    expect(await read.json()).toEqual({
      data: { config: { providerRecoveryMaxWaitMs: 90 * 60_000 } },
    })

    const kept = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) { maxConcurrentWorkItems }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "opencode",
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          },
        },
      }),
    )
    expect((await kept.json()).errors).toBeUndefined()
    expect(writes).toEqual([])

    const rejected = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) { providerRecoveryMaxWaitMs }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "opencode",
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
            providerRecoveryMaxWaitMs: 0,
          },
        },
      }),
    )
    expect(await rejected.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          message:
            "providerRecoveryMaxWaitMs must be a positive integer or null",
          extensions: expect.objectContaining({
            code: "INVALID_CONFIG_INPUT",
            field: "providerRecoveryMaxWaitMs",
          }),
        }),
      ],
    })
    expect(writes).toEqual([])
    expect(configWrites).toEqual(["opencode"])

    const cleared = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) { providerRecoveryMaxWaitMs }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "opencode",
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
            providerRecoveryMaxWaitMs: null,
          },
        },
      }),
    )
    expect(
      (await cleared.json()).data.updateConfig.providerRecoveryMaxWaitMs,
    ).toBe(90 * 60_000)
    expect(writes).toEqual([null])
  })

  test("exposes scheduled provider recovery as waiting rather than a manual failure", async () => {
    const waiting = {
      ...workItem,
      state: "investigate_pr_status_checks",
      holdsWorkerSlot: false,
      stepRuns: [
        {
          ...workItem.stepRuns[0],
          step: "investigate_pr_status_checks",
          status: "failed" as const,
          reasonCode: "transient_provider_error",
          reasonMessage:
            "Selected model is at capacity. Please try a different model.",
          finishedAt: new Date("2026-10-19T12:00:00.000Z"),
          postponedUntil: null,
          reasonDetail: null,
        },
      ],
    } as WorkItemRecord
    const runtime = makeRuntime(
      {
        listProviderRecoveryEpisodes: Effect.succeed([
          {
            workItemId: waiting.id,
            lifecycleStep: "investigate_pr_status_checks",
            status: "scheduled" as const,
            providerId: "openai",
            providerLabel: "OpenAI",
            model: "gpt-5.5",
            providerCode: "server_overloaded",
            reasonMessage:
              "Selected model is at capacity. Please try a different model.",
            episodeStartedAt: Date.parse("2026-10-19T11:48:00.000Z"),
            attemptCount: 3,
            nextAttemptAt: Date.parse("2026-10-19T12:04:00.000Z"),
            escalated: true,
            exhaustedAt: null,
          },
        ]),
      },
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([waiting]),
      },
    )
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            status
            statusLabel
            statusMessage
            canRetry
            providerRecovery {
              status
              providerLabel
              model
              attemptCount
              escalated
              nextAttemptAt
            }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: waiting.issueSource.nativeId,
        },
      }),
    )
    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            status: "WAITING_FOR_PROVIDER",
            statusLabel: "Waiting for provider",
            statusMessage:
              "Model at capacity — next attempt at 2026-10-19T12:04:00.000Z. OpenAI · gpt-5.5. 3 failed attempts.",
            canRetry: true,
            providerRecovery: {
              status: "SCHEDULED",
              providerLabel: "OpenAI",
              model: "gpt-5.5",
              attemptCount: 3,
              escalated: true,
              nextAttemptAt: "2026-10-19T12:04:00.000Z",
            },
          },
        ],
      },
    })
  })

  test("updateConfig rejects an Agent Model outside the current catalog", async () => {
    // Issue #838: Settings is catalog-only, and a direct GraphQL request must
    // not be able to store a model the Agent Backend does not offer.
    const updateCalls: string[] = []
    const strictRuntime = makeRuntime({
      updateConfig: (input) => {
        updateCalls.push(input.selectedAgentBackend)
        return Effect.succeed({
          selectedAgentBackend: input.selectedAgentBackend,
          defaultModel: input.defaultModel,
          defaultThinkingLevel: input.defaultThinkingLevel,
          reviewModel: input.reviewModel,
          reviewThinkingLevel: input.reviewThinkingLevel,
          maxConcurrentAgentTurns: input.maxConcurrentAgentTurns,
          maxConcurrentWorkItems: input.maxConcurrentWorkItems,
        })
      },
    })

    const response = await createGraphqlApi(strictRuntime).fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) { defaultModel }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "opencode",
            // Legacy Bedrock profile left over under another provider mode.
            defaultModel: "us.anthropic.claude-sonnet-4-6",
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          },
        },
      }),
    )
    const payload = (await response.json()) as {
      data?: { updateConfig: unknown } | null
      errors?: ReadonlyArray<{
        message: string
        extensions?: { code?: string; field?: string }
      }>
    }
    expect(payload.errors?.[0]?.extensions).toEqual({
      code: "INVALID_CONFIG_INPUT",
      field: "defaultModel",
    })
    expect(payload.errors?.[0]?.message).toContain(
      "us.anthropic.claude-sonnet-4-6",
    )
    // Nothing was persisted.
    expect(updateCalls).toEqual([])
    await strictRuntime.dispose()
  })

  test("updateConfig identifies the review model field when only it is invalid", async () => {
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) { defaultModel }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "opencode",
            defaultModel: "anthropic/claude-sonnet-4-5",
            defaultThinkingLevel: null,
            reviewModel: "sonnet",
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          },
        },
      }),
    )
    const payload = (await response.json()) as {
      errors?: ReadonlyArray<{ extensions?: { code?: string; field?: string } }>
    }
    expect(payload.errors?.[0]?.extensions).toEqual({
      code: "INVALID_CONFIG_INPUT",
      field: "reviewModel",
    })
  })

  test("updateConfig validates against the next backend, not the current one", async () => {
    // Switching backends must be judged by what the *next* backend offers.
    // grok is not Active here, so validation goes through the Preview path.
    const previewCalls: string[] = []
    const switchRuntime = makeRuntime(
      {},
      {},
      {},
      {},
      {
        getBackendStatus: (backendId) =>
          Effect.succeed(
            backendId === "opencode" ? readyRuntimeStatus() : null,
          ),
        preview: (backendId) => {
          previewCalls.push(backendId)
          return Effect.succeed({
            backend: { id: backendId, label: backendId },
            kind: "ready" as const,
            reason: null,
            models: [{ id: "grok-code-fast-1", thinkingLevels: [] }],
            provider: null,
            warnings: [],
          })
        },
      },
    )

    const rejected = await createGraphqlApi(switchRuntime).fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) { defaultModel }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "grok",
            // In the *current* backend's catalog, absent from grok's.
            defaultModel: "anthropic/claude-sonnet-4-5",
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          },
        },
      }),
    )
    const rejectedPayload = (await rejected.json()) as {
      errors?: ReadonlyArray<{ extensions?: { code?: string; field?: string } }>
    }
    expect(rejectedPayload.errors?.[0]?.extensions).toEqual({
      code: "INVALID_CONFIG_INPUT",
      field: "defaultModel",
    })
    expect(previewCalls).toEqual(["grok"])

    const accepted = await createGraphqlApi(switchRuntime).fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) { defaultModel }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "grok",
            defaultModel: "grok-code-fast-1",
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          },
        },
      }),
    )
    expect(await accepted.json()).toEqual({
      data: { updateConfig: { defaultModel: "grok-code-fast-1" } },
    })
    await switchRuntime.dispose()
  })

  test("updateConfig cannot validate an explicit model without a catalog", async () => {
    const unavailableRuntime = makeRuntime(
      {},
      {},
      {},
      {},
      {
        getBackendStatus: () =>
          Effect.succeed({
            ...readyRuntimeStatus(),
            kind: "unavailable" as const,
            reason: "opencode CLI is not installed",
            models: [],
          }),
      },
    )

    const response = await createGraphqlApi(unavailableRuntime).fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) { defaultModel }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "opencode",
            defaultModel: "opencode/deepseek-v4-flash-free",
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          },
        },
      }),
    )
    const payload = (await response.json()) as {
      errors?: ReadonlyArray<{
        message: string
        extensions?: { code?: string; field?: string }
      }>
    }
    expect(payload.errors?.[0]?.extensions).toEqual({
      code: "INVALID_CONFIG_INPUT",
      field: "defaultModel",
    })
    expect(payload.errors?.[0]?.message).toContain("catalog is unavailable")
    expect(payload.errors?.[0]?.message).toContain(
      "opencode CLI is not installed",
    )
    await unavailableRuntime.dispose()
  })

  test("updateConfig clears models without consulting a catalog", async () => {
    // Clearing on a backend change must keep working even when no catalog can
    // be produced — an empty model asserts nothing about membership.
    const previewCalls: string[] = []
    const clearingRuntime = makeRuntime(
      {},
      {},
      {},
      {},
      {
        getBackendStatus: () => Effect.succeed(null),
        preview: (backendId) => {
          previewCalls.push(backendId)
          return Effect.die("preview must not run for empty models")
        },
      },
    )

    const response = await createGraphqlApi(clearingRuntime).fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) { defaultModel }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "grok",
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          },
        },
      }),
    )
    expect(await response.json()).toEqual({
      data: { updateConfig: { defaultModel: null } },
    })
    expect(previewCalls).toEqual([])
    await clearingRuntime.dispose()
  })

  test("updateConfig rejects a Thinking Level the build model does not advertise", async () => {
    const updateCalls: unknown[] = []
    const syncCalls: string[][] = []
    const strictRuntime = makeRuntime(
      {
        updateConfig: (input) => {
          updateCalls.push(input)
          return Effect.succeed({
            selectedAgentBackend: input.selectedAgentBackend,
            defaultModel: input.defaultModel,
            defaultThinkingLevel: input.defaultThinkingLevel,
            reviewModel: input.reviewModel,
            reviewThinkingLevel: input.reviewThinkingLevel,
            maxConcurrentAgentTurns: input.maxConcurrentAgentTurns,
            maxConcurrentWorkItems: input.maxConcurrentWorkItems,
          })
        },
      },
      {},
      {},
      {},
      {
        setSelectedOrInUse: (backendIds) => {
          syncCalls.push([...backendIds])
          return Effect.succeed(
            backendIds.map((id) => readyRuntimeStatus(defaultModels, id)),
          )
        },
      },
    )

    const response = await createGraphqlApi(strictRuntime).fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) { defaultThinkingLevel }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "opencode",
            defaultModel: "opencode/deepseek-v4-flash-free",
            defaultThinkingLevel: "medium",
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          },
        },
      }),
    )
    const payload = (await response.json()) as {
      errors?: ReadonlyArray<{
        message: string
        extensions?: { code?: string; field?: string }
      }>
    }
    expect(payload.errors?.[0]?.extensions).toEqual({
      code: "INVALID_CONFIG_INPUT",
      field: "defaultThinkingLevel",
    })
    expect(payload.errors?.[0]?.message).toContain("medium")
    expect(payload.errors?.[0]?.message).toContain(
      "opencode/deepseek-v4-flash-free",
    )
    expect(payload.errors?.[0]?.message).toContain("OpenCode")
    expect(payload.errors?.[0]?.message).toContain("high, max")
    expect(payload.errors?.[0]?.message).toContain("clear the field")
    expect(updateCalls).toEqual([])
    expect(syncCalls).toEqual([])
    await strictRuntime.dispose()
  })

  test("updateConfig rejects a review Thinking Level for an explicit review model", async () => {
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) { reviewThinkingLevel }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "opencode",
            defaultModel: "anthropic/claude-sonnet-4-5",
            defaultThinkingLevel: "high",
            reviewModel: "opencode/deepseek-v4-flash-free",
            reviewThinkingLevel: "low",
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          },
        },
      }),
    )
    const payload = (await response.json()) as {
      errors?: ReadonlyArray<{ extensions?: { code?: string; field?: string } }>
    }
    expect(payload.errors?.[0]?.extensions).toEqual({
      code: "INVALID_CONFIG_INPUT",
      field: "reviewThinkingLevel",
    })
  })

  test("updateConfig validates review Thinking Level against the build model when review has no distinct model", async () => {
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) { reviewThinkingLevel }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "opencode",
            defaultModel: "opencode/deepseek-v4-flash-free",
            defaultThinkingLevel: "high",
            reviewModel: null,
            reviewThinkingLevel: "medium",
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          },
        },
      }),
    )
    const payload = (await response.json()) as {
      errors?: ReadonlyArray<{
        message: string
        extensions?: { code?: string; field?: string }
      }>
    }
    expect(payload.errors?.[0]?.extensions).toEqual({
      code: "INVALID_CONFIG_INPUT",
      field: "reviewThinkingLevel",
    })
    expect(payload.errors?.[0]?.message).toContain(
      "opencode/deepseek-v4-flash-free",
    )
  })

  test("updateConfig accepts an advertised Thinking Level, null, and whitespace", async () => {
    const accepted = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) { defaultThinkingLevel reviewThinkingLevel }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "opencode",
            defaultModel: "opencode/deepseek-v4-flash-free",
            defaultThinkingLevel: "high",
            reviewModel: null,
            reviewThinkingLevel: "   ",
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          },
        },
      }),
    )
    expect(await accepted.json()).toEqual({
      data: {
        updateConfig: {
          defaultThinkingLevel: "high",
          reviewThinkingLevel: "   ",
        },
      },
    })
  })

  test("updateConfig rejects every non-null Thinking Level when the model offers none", async () => {
    const emptyLevelsRuntime = makeRuntime(
      {},
      {},
      {},
      {},
      {
        getBackendStatus: () =>
          Effect.succeed(
            readyRuntimeStatus([
              { id: "opencode/gpt-5", thinkingLevels: [] },
              {
                id: "opencode/deepseek-v4-flash-free",
                thinkingLevels: ["high", "max"],
              },
            ]),
          ),
      },
    )
    const rejected = await createGraphqlApi(emptyLevelsRuntime).fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) { defaultThinkingLevel }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "opencode",
            defaultModel: "opencode/gpt-5",
            defaultThinkingLevel: "high",
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          },
        },
      }),
    )
    const rejectedPayload = (await rejected.json()) as {
      errors?: ReadonlyArray<{
        message: string
        extensions?: { code?: string; field?: string }
      }>
    }
    expect(rejectedPayload.errors?.[0]?.extensions).toEqual({
      code: "INVALID_CONFIG_INPUT",
      field: "defaultThinkingLevel",
    })
    expect(rejectedPayload.errors?.[0]?.message).toContain(
      "offers no Thinking Levels",
    )

    const accepted = await createGraphqlApi(emptyLevelsRuntime).fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) { defaultThinkingLevel }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "opencode",
            defaultModel: "opencode/gpt-5",
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          },
        },
      }),
    )
    expect(await accepted.json()).toEqual({
      data: { updateConfig: { defaultThinkingLevel: null } },
    })
    await emptyLevelsRuntime.dispose()
  })

  test("updateConfig validates Thinking Levels through Agent Backend Preview", async () => {
    const previewCalls: string[] = []
    const previewRuntime = makeRuntime(
      {},
      {},
      {},
      {},
      {
        getBackendStatus: () => Effect.succeed(null),
        preview: (backendId) => {
          previewCalls.push(backendId)
          return Effect.succeed({
            backend: { id: backendId, label: "Grok" },
            kind: "ready" as const,
            reason: null,
            models: [
              { id: "grok-code-fast-1", thinkingLevels: ["low", "high"] },
            ],
            provider: null,
            warnings: [],
          })
        },
      },
    )
    const rejected = await createGraphqlApi(previewRuntime).fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) { defaultThinkingLevel }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "grok",
            defaultModel: "grok-code-fast-1",
            defaultThinkingLevel: "max",
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          },
        },
      }),
    )
    const payload = (await rejected.json()) as {
      errors?: ReadonlyArray<{ extensions?: { code?: string; field?: string } }>
    }
    expect(payload.errors?.[0]?.extensions).toEqual({
      code: "INVALID_CONFIG_INPUT",
      field: "defaultThinkingLevel",
    })
    expect(previewCalls).toEqual(["grok"])
    await previewRuntime.dispose()
  })

  test("updateConfig accepts a model Settings just refreshed and does not inspect again", async () => {
    const astra = {
      id: "azure/gpt-6-astra",
      thinkingLevels: ["low", "high"],
    }
    let catalog: AgentBackendRuntimeStatus["models"] = [...defaultModels]
    let inspectCount = 0
    const now = 0
    let inspectedAt = 0
    const snapshot = () => readyRuntimeStatus(catalog)
    const inspect = () => {
      inspectCount += 1
      catalog = [...defaultModels, astra]
      inspectedAt = now
      return toAgentBackendPreview(snapshot())
    }
    const updateCalls: string[] = []
    const freshnessRuntime = makeRuntime(
      {
        updateConfig: (input) => {
          updateCalls.push(input.defaultModel ?? "")
          return Effect.succeed({
            selectedAgentBackend: input.selectedAgentBackend,
            defaultModel: input.defaultModel,
            defaultThinkingLevel: input.defaultThinkingLevel,
            reviewModel: input.reviewModel,
            reviewThinkingLevel: input.reviewThinkingLevel,
            maxConcurrentAgentTurns: input.maxConcurrentAgentTurns,
            maxConcurrentWorkItems: input.maxConcurrentWorkItems,
          })
        },
      },
      {},
      {},
      {},
      {
        getBackendStatus: () => Effect.succeed(snapshot()),
        preview: () => Effect.succeed(inspect()),
        refreshCatalog: (_backendId, _input, options) => {
          const fresh =
            inspectedAt !== null &&
            now - inspectedAt < AGENT_MODEL_CATALOG_FRESHNESS_MS
          if (options?.force !== true && fresh) {
            return Effect.succeed(toAgentBackendPreview(snapshot()))
          }
          return Effect.succeed(inspect())
        },
      },
    )
    const api = createGraphqlApi(freshnessRuntime)
    const previewed = await api.fetch(
      graphqlRequest({
        query: `query { previewAgentBackend(backendId: "opencode") { models { id } } }`,
      }),
    )
    expect(await previewed.json()).toEqual({
      data: {
        previewAgentBackend: {
          models: [...defaultModels, astra].map((model) => ({ id: model.id })),
        },
      },
    })
    expect(inspectCount).toBe(1)

    const saved = await api.fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) { defaultModel defaultThinkingLevel }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "opencode",
            defaultModel: "azure/gpt-6-astra",
            defaultThinkingLevel: "high",
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          },
        },
      }),
    )
    expect(await saved.json()).toEqual({
      data: {
        updateConfig: {
          defaultModel: "azure/gpt-6-astra",
          defaultThinkingLevel: "high",
        },
      },
    })
    expect(inspectCount).toBe(1)
    expect(updateCalls).toEqual(["azure/gpt-6-astra"])
    await freshnessRuntime.dispose()
  })

  test("updateConfig refreshes an expired catalog before persisting", async () => {
    const astra = {
      id: "azure/gpt-6-astra",
      thinkingLevels: ["low", "high"],
    }
    let catalog: AgentBackendRuntimeStatus["models"] = [...defaultModels]
    let inspectCount = 0
    let now = 0
    let inspectedAt = 0
    const snapshot = () => readyRuntimeStatus(catalog)
    const inspect = () => {
      inspectCount += 1
      catalog = [...defaultModels, astra]
      inspectedAt = now
      return toAgentBackendPreview(snapshot())
    }
    const freshnessRuntime = makeRuntime(
      {},
      {},
      {},
      {},
      {
        getBackendStatus: () => Effect.succeed(snapshot()),
        preview: () => Effect.succeed(inspect()),
        refreshCatalog: (_backendId, _input, options) => {
          const fresh =
            inspectedAt !== null &&
            now - inspectedAt < AGENT_MODEL_CATALOG_FRESHNESS_MS
          if (options?.force !== true && fresh) {
            return Effect.succeed(toAgentBackendPreview(snapshot()))
          }
          return Effect.succeed(inspect())
        },
      },
    )
    const api = createGraphqlApi(freshnessRuntime)
    await api.fetch(
      graphqlRequest({
        query: `query { previewAgentBackend(backendId: "opencode") { models { id } } }`,
      }),
    )
    expect(inspectCount).toBe(1)
    now = AGENT_MODEL_CATALOG_FRESHNESS_MS
    const saved = await api.fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) { defaultModel }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "opencode",
            defaultModel: "azure/gpt-6-astra",
            defaultThinkingLevel: "high",
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          },
        },
      }),
    )
    expect(await saved.json()).toEqual({
      data: { updateConfig: { defaultModel: "azure/gpt-6-astra" } },
    })
    expect(inspectCount).toBe(2)
    await freshnessRuntime.dispose()
  })

  test("updateConfig does not persist when a required catalog refresh fails", async () => {
    const updateCalls: string[] = []
    const failedRuntime = makeRuntime(
      {
        updateConfig: (input) => {
          updateCalls.push(input.defaultModel ?? "")
          return Effect.succeed({
            selectedAgentBackend: input.selectedAgentBackend,
            defaultModel: input.defaultModel,
            defaultThinkingLevel: input.defaultThinkingLevel,
            reviewModel: input.reviewModel,
            reviewThinkingLevel: input.reviewThinkingLevel,
            maxConcurrentAgentTurns: input.maxConcurrentAgentTurns,
            maxConcurrentWorkItems: input.maxConcurrentWorkItems,
          })
        },
      },
      {},
      {},
      {},
      {
        refreshCatalog: () =>
          Effect.succeed({
            backend: { id: "opencode", label: "OpenCode" },
            kind: "unavailable" as const,
            reason: "OpenCode catalog inspection timed out",
            models: [],
            provider: null,
            warnings: [],
          }),
      },
    )
    const response = await createGraphqlApi(failedRuntime).fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) { defaultModel }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "opencode",
            defaultModel: "azure/gpt-6-astra",
            defaultThinkingLevel: "high",
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          },
        },
      }),
    )
    const payload = (await response.json()) as {
      errors?: ReadonlyArray<{
        message: string
        extensions?: { code?: string; field?: string }
      }>
    }
    expect(payload.errors?.[0]?.extensions).toEqual({
      code: "INVALID_CONFIG_INPUT",
      field: "defaultModel",
    })
    expect(payload.errors?.[0]?.message).toContain("catalog is unavailable")
    expect(updateCalls).toEqual([])
    await failedRuntime.dispose()
  })

  test("updateRepositorySettings accepts a model Settings just refreshed", async () => {
    const astra = {
      id: "azure/gpt-6-astra",
      thinkingLevels: ["low", "high"],
    }
    let catalog: AgentBackendRuntimeStatus["models"] = [...defaultModels]
    let inspectCount = 0
    const snapshot = () => readyRuntimeStatus(catalog)
    const inspect = () => {
      inspectCount += 1
      catalog = [...defaultModels, astra]
      return toAgentBackendPreview(snapshot())
    }
    const settingsCalls: string[] = []
    const repoRuntime = makeRuntime(
      {
        updateRepositorySettings: (input) => {
          settingsCalls.push(input.defaultModel ?? "")
          return Effect.succeed({
            ...repository,
            paused: input.paused,
            selectedAgentBackend: "opencode",
            defaultModel: input.defaultModel,
            defaultThinkingLevel: input.defaultThinkingLevel,
            reviewModel: input.reviewModel,
            reviewThinkingLevel: input.reviewThinkingLevel,
            mergePolicy: input.mergePolicy,
            includeAllIssueAuthors: input.includeAllIssueAuthors,
            waitForReadyForReviewChecks: input.waitForReadyForReviewChecks,
          })
        },
      },
      {},
      {},
      {},
      {
        getBackendStatus: () => Effect.succeed(snapshot()),
        preview: () => Effect.succeed(inspect()),
        refreshCatalog: (_backendId, _input, options) => {
          if (options?.force !== true) {
            return Effect.succeed(toAgentBackendPreview(snapshot()))
          }
          return Effect.succeed(inspect())
        },
      },
    )
    const api = createGraphqlApi(repoRuntime)
    await api.fetch(
      graphqlRequest({
        query: `query { previewAgentBackend(backendId: "opencode") { models { id } } }`,
      }),
    )
    expect(inspectCount).toBe(1)
    const saved = await api.fetch(
      graphqlRequest({
        query: `mutation UpdateRepositorySettings($input: UpdateRepositorySettingsInput!) {
          updateRepositorySettings(input: $input) { defaultModel defaultThinkingLevel }
        }`,
        variables: {
          input: {
            repositoryId: repository.id,
            paused: false,
            selectedAgentBackend: "opencode",
            defaultModel: "azure/gpt-6-astra",
            defaultThinkingLevel: "high",
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "OFF",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          },
        },
      }),
    )
    expect(await saved.json()).toEqual({
      data: {
        updateRepositorySettings: {
          defaultModel: "azure/gpt-6-astra",
          defaultThinkingLevel: "high",
        },
      },
    })
    expect(inspectCount).toBe(1)
    expect(settingsCalls).toEqual(["azure/gpt-6-astra"])
    await repoRuntime.dispose()
  })

  test("updateRepositorySettings rejects an applicable Thinking Level and preserves a dormant one", async () => {
    const settingsCalls: unknown[] = []
    const repoRuntime = makeRuntime({
      getBackendModelPrefs: () =>
        Effect.succeed({
          defaultModel: "anthropic/claude-sonnet-4-5",
          defaultThinkingLevel: "high",
          reviewModel: "anthropic/claude-sonnet-4-5",
          reviewThinkingLevel: "high",
        }),
      updateRepositorySettings: (input) => {
        settingsCalls.push(input)
        return Effect.succeed({
          ...repository,
          paused: input.paused,
          selectedAgentBackend:
            input.selectedAgentBackend === undefined
              ? repository.selectedAgentBackend
              : input.selectedAgentBackend,
          defaultModel: input.defaultModel,
          defaultThinkingLevel: input.defaultThinkingLevel,
          reviewModel: input.reviewModel,
          reviewThinkingLevel: input.reviewThinkingLevel,
          mergePolicy: input.mergePolicy,
          includeAllIssueAuthors: input.includeAllIssueAuthors,
          waitForReadyForReviewChecks: input.waitForReadyForReviewChecks,
        })
      },
    })
    const save = (input: {
      defaultModel: string | null
      defaultThinkingLevel: string | null
      reviewModel: string | null
      reviewThinkingLevel: string | null
    }) =>
      createGraphqlApi(repoRuntime).fetch(
        graphqlRequest({
          query: `mutation UpdateRepositorySettings($input: UpdateRepositorySettingsInput!) {
            updateRepositorySettings(input: $input) {
              defaultThinkingLevel
              reviewThinkingLevel
            }
          }`,
          variables: {
            input: {
              repositoryId: repository.id,
              paused: false,
              selectedAgentBackend: null,
              mergePolicy: "CLASSIFY",
              includeAllIssueAuthors: false,
              waitForReadyForReviewChecks: false,
              ...input,
            },
          },
        }),
      )

    const rejected = (await (
      await save({
        defaultModel: "opencode/deepseek-v4-flash-free",
        defaultThinkingLevel: "medium",
        reviewModel: null,
        reviewThinkingLevel: "medium",
      })
    ).json()) as {
      errors?: ReadonlyArray<{ extensions?: { code?: string; field?: string } }>
    }
    expect(rejected.errors?.[0]?.extensions).toEqual({
      code: "INVALID_REPOSITORY_SETTINGS",
      field: "defaultThinkingLevel",
    })
    expect(settingsCalls).toEqual([])

    const dormant = await save({
      defaultModel: null,
      defaultThinkingLevel: "medium",
      reviewModel: null,
      reviewThinkingLevel: "medium",
    })
    expect(await dormant.json()).toEqual({
      data: {
        updateRepositorySettings: {
          defaultThinkingLevel: "medium",
          reviewThinkingLevel: "medium",
        },
      },
    })
    expect(settingsCalls).toHaveLength(1)
    await repoRuntime.dispose()
  })

  test("updateRepositorySettings validates review Thinking Level against harness review then resolved build", async () => {
    const harnessReviewRuntime = makeRuntime({
      getBackendModelPrefs: () =>
        Effect.succeed({
          defaultModel: "anthropic/claude-sonnet-4-5",
          defaultThinkingLevel: "high",
          reviewModel: "opencode/deepseek-v4-flash-free",
          reviewThinkingLevel: "high",
        }),
    })
    const inheritedReviewRejected = await createGraphqlApi(
      harnessReviewRuntime,
    ).fetch(
      graphqlRequest({
        query: `mutation UpdateRepositorySettings($input: UpdateRepositorySettingsInput!) {
          updateRepositorySettings(input: $input) { reviewThinkingLevel }
        }`,
        variables: {
          input: {
            repositoryId: repository.id,
            paused: false,
            selectedAgentBackend: null,
            defaultModel: "anthropic/claude-sonnet-4-5",
            defaultThinkingLevel: "high",
            reviewModel: null,
            reviewThinkingLevel: "medium",
            mergePolicy: "CLASSIFY",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: false,
          },
        },
      }),
    )
    expect(await inheritedReviewRejected.json()).toEqual({
      data: { updateRepositorySettings: { reviewThinkingLevel: "medium" } },
    })
    await harnessReviewRuntime.dispose()

    const buildFallbackRuntime = makeRuntime({
      getBackendModelPrefs: () =>
        Effect.succeed({
          defaultModel: "opencode/deepseek-v4-flash-free",
          defaultThinkingLevel: "high",
          reviewModel: null,
          reviewThinkingLevel: null,
        }),
    })
    const buildFallback = await createGraphqlApi(buildFallbackRuntime).fetch(
      graphqlRequest({
        query: `mutation UpdateRepositorySettings($input: UpdateRepositorySettingsInput!) {
          updateRepositorySettings(input: $input) { reviewThinkingLevel }
        }`,
        variables: {
          input: {
            repositoryId: repository.id,
            paused: false,
            selectedAgentBackend: null,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: "medium",
            mergePolicy: "CLASSIFY",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: false,
          },
        },
      }),
    )
    const buildFallbackPayload = (await buildFallback.json()) as {
      errors?: ReadonlyArray<{
        message: string
        extensions?: { code?: string; field?: string }
      }>
    }
    expect(buildFallbackPayload.errors?.[0]?.extensions).toEqual({
      code: "INVALID_REPOSITORY_SETTINGS",
      field: "reviewThinkingLevel",
    })
    expect(buildFallbackPayload.errors?.[0]?.message).toContain(
      "opencode/deepseek-v4-flash-free",
    )
    await buildFallbackRuntime.dispose()
  })

  test("updateRepositorySettings rejects applicable review Thinking Level when the inherited build model is absent from the catalog", async () => {
    const settingsCalls: unknown[] = []
    const missingGovernorRuntime = makeRuntime({
      getBackendModelPrefs: () =>
        Effect.succeed({
          defaultModel: "us.anthropic.claude-sonnet-4-6",
          defaultThinkingLevel: "high",
          reviewModel: null,
          reviewThinkingLevel: null,
        }),
      updateRepositorySettings: (input) => {
        settingsCalls.push(input)
        return Effect.succeed({
          ...repository,
          paused: input.paused,
          selectedAgentBackend:
            input.selectedAgentBackend === undefined
              ? repository.selectedAgentBackend
              : input.selectedAgentBackend,
          defaultModel: input.defaultModel,
          defaultThinkingLevel: input.defaultThinkingLevel,
          reviewModel: input.reviewModel,
          reviewThinkingLevel: input.reviewThinkingLevel,
          mergePolicy: input.mergePolicy,
          includeAllIssueAuthors: input.includeAllIssueAuthors,
          waitForReadyForReviewChecks: input.waitForReadyForReviewChecks,
        })
      },
    })
    const response = await createGraphqlApi(missingGovernorRuntime).fetch(
      graphqlRequest({
        query: `mutation UpdateRepositorySettings($input: UpdateRepositorySettingsInput!) {
          updateRepositorySettings(input: $input) { reviewThinkingLevel }
        }`,
        variables: {
          input: {
            repositoryId: repository.id,
            paused: false,
            selectedAgentBackend: null,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: "medium",
            mergePolicy: "CLASSIFY",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: false,
          },
        },
      }),
    )
    const payload = (await response.json()) as {
      errors?: ReadonlyArray<{
        message: string
        extensions?: { code?: string; field?: string }
      }>
    }
    expect(payload.errors?.[0]?.extensions).toEqual({
      code: "INVALID_REPOSITORY_SETTINGS",
      field: "reviewThinkingLevel",
    })
    expect(payload.errors?.[0]?.message).toContain(
      "us.anthropic.claude-sonnet-4-6",
    )
    expect(settingsCalls).toEqual([])
    await missingGovernorRuntime.dispose()
  })

  test("updateRepositorySettings rejects applicable review Thinking Level when the Ready catalog is empty", async () => {
    const settingsCalls: unknown[] = []
    const emptyCatalogRuntime = makeRuntime(
      {
        getBackendModelPrefs: () =>
          Effect.succeed({
            defaultModel: "opencode/deepseek-v4-flash-free",
            defaultThinkingLevel: "high",
            reviewModel: null,
            reviewThinkingLevel: null,
          }),
        updateRepositorySettings: (input) => {
          settingsCalls.push(input)
          return Effect.succeed({
            ...repository,
            paused: input.paused,
            selectedAgentBackend:
              input.selectedAgentBackend === undefined
                ? repository.selectedAgentBackend
                : input.selectedAgentBackend,
            defaultModel: input.defaultModel,
            defaultThinkingLevel: input.defaultThinkingLevel,
            reviewModel: input.reviewModel,
            reviewThinkingLevel: input.reviewThinkingLevel,
            mergePolicy: input.mergePolicy,
            includeAllIssueAuthors: input.includeAllIssueAuthors,
            waitForReadyForReviewChecks: input.waitForReadyForReviewChecks,
          })
        },
      },
      {},
      {},
      {},
      {
        getBackendStatus: () => Effect.succeed(readyRuntimeStatus([])),
      },
    )
    const response = await createGraphqlApi(emptyCatalogRuntime).fetch(
      graphqlRequest({
        query: `mutation UpdateRepositorySettings($input: UpdateRepositorySettingsInput!) {
          updateRepositorySettings(input: $input) { reviewThinkingLevel }
        }`,
        variables: {
          input: {
            repositoryId: repository.id,
            paused: false,
            selectedAgentBackend: null,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: "medium",
            mergePolicy: "CLASSIFY",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: false,
          },
        },
      }),
    )
    const payload = (await response.json()) as {
      errors?: ReadonlyArray<{ extensions?: { code?: string; field?: string } }>
    }
    expect(payload.errors?.[0]?.extensions).toEqual({
      code: "INVALID_REPOSITORY_SETTINGS",
      field: "reviewThinkingLevel",
    })
    expect(settingsCalls).toEqual([])
    await emptyCatalogRuntime.dispose()
  })

  test("updateRepositorySettings cannot persist an applicable Thinking Level when the catalog is unavailable", async () => {
    const unavailableRuntime = makeRuntime(
      {},
      {},
      {},
      {},
      {
        getBackendStatus: () =>
          Effect.succeed({
            ...readyRuntimeStatus(),
            kind: "unavailable" as const,
            reason: "opencode CLI is not installed",
            models: [],
          }),
      },
    )
    const response = await createGraphqlApi(unavailableRuntime).fetch(
      graphqlRequest({
        query: `mutation UpdateRepositorySettings($input: UpdateRepositorySettingsInput!) {
          updateRepositorySettings(input: $input) { defaultThinkingLevel }
        }`,
        variables: {
          input: {
            repositoryId: repository.id,
            paused: false,
            selectedAgentBackend: null,
            defaultModel: "opencode/deepseek-v4-flash-free",
            defaultThinkingLevel: "high",
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "CLASSIFY",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: false,
          },
        },
      }),
    )
    const payload = (await response.json()) as {
      errors?: ReadonlyArray<{
        message: string
        extensions?: { code?: string; field?: string }
      }>
    }
    expect(payload.errors?.[0]?.extensions).toEqual({
      code: "INVALID_REPOSITORY_SETTINGS",
      field: "defaultModel",
    })
    expect(payload.errors?.[0]?.message).toContain("catalog is unavailable")
    await unavailableRuntime.dispose()
  })

  test("updateRepositorySettings enforces the next Effective backend catalog", async () => {
    const settingsCalls: unknown[] = []
    const repoRuntime = makeRuntime({
      updateRepositorySettings: (input) => {
        settingsCalls.push(input)
        return Effect.succeed({
          ...repository,
          paused: input.paused,
          selectedAgentBackend:
            input.selectedAgentBackend === undefined
              ? repository.selectedAgentBackend
              : input.selectedAgentBackend,
          defaultModel: input.defaultModel,
          defaultThinkingLevel: input.defaultThinkingLevel,
          reviewModel: input.reviewModel,
          reviewThinkingLevel: input.reviewThinkingLevel,
          mergePolicy: input.mergePolicy,
          includeAllIssueAuthors: input.includeAllIssueAuthors,
          waitForReadyForReviewChecks: input.waitForReadyForReviewChecks,
        })
      },
    })
    const overrideInput = (defaultModel: string | null) => ({
      repositoryId: repository.id,
      paused: false,
      selectedAgentBackend: null,
      defaultModel,
      defaultThinkingLevel: null,
      reviewModel: null,
      reviewThinkingLevel: null,
      mergePolicy: "CLASSIFY",
      includeAllIssueAuthors: false,
      waitForReadyForReviewChecks: false,
    })
    const save = (defaultModel: string | null) =>
      createGraphqlApi(repoRuntime).fetch(
        graphqlRequest({
          query: `mutation UpdateRepositorySettings($input: UpdateRepositorySettingsInput!) {
            updateRepositorySettings(input: $input) { defaultModel }
          }`,
          variables: { input: overrideInput(defaultModel) },
        }),
      )

    const rejected = (await (
      await save("us.anthropic.claude-sonnet-4-6")
    ).json()) as {
      errors?: ReadonlyArray<{ extensions?: { code?: string; field?: string } }>
    }
    expect(rejected.errors?.[0]?.extensions).toEqual({
      code: "INVALID_REPOSITORY_SETTINGS",
      field: "defaultModel",
    })
    expect(settingsCalls).toEqual([])

    // Clearing the override back to inheritance is always allowed.
    expect(await (await save(null)).json()).toEqual({
      data: { updateRepositorySettings: { defaultModel: null } },
    })
    expect(settingsCalls).toHaveLength(1)
    await repoRuntime.dispose()
  })

  test("updateConfig syncs selected-or-in-use and moves proxy when default changes", async () => {
    const setSelectedCalls: string[][] = []
    const activated: string[] = []
    let proxyBackendId: AgentBackendId = "opencode"
    let selectedIds: AgentBackendId[] = ["opencode"]
    const activeIds = new Set<AgentBackendId>(["opencode"])

    const activateRuntime = makeRuntime(
      {
        updateConfig: (input) =>
          Effect.succeed({
            selectedAgentBackend: input.selectedAgentBackend,
            defaultModel: input.defaultModel,
            defaultThinkingLevel: input.defaultThinkingLevel,
            reviewModel: input.reviewModel,
            reviewThinkingLevel: input.reviewThinkingLevel,
            maxConcurrentAgentTurns: input.maxConcurrentAgentTurns,
            maxConcurrentWorkItems: input.maxConcurrentWorkItems,
          }),
        listSelectedOrInUseBackendIds: Effect.sync(() => selectedIds),
      },
      {},
      {},
      {},
      {
        getBackendStatus: (backendId) =>
          Effect.succeed(
            activeIds.has(backendId)
              ? readyRuntimeStatus(defaultModels, backendId)
              : null,
          ),
        getStatus: Effect.sync(() =>
          toAgentBackendStatus(
            readyRuntimeStatus(defaultModels, proxyBackendId),
          ),
        ),
        setSelectedOrInUse: (backendIds) => {
          setSelectedCalls.push([...backendIds])
          for (const id of backendIds) {
            activeIds.add(id)
          }
          for (const id of [...activeIds]) {
            if (!backendIds.includes(id)) {
              activeIds.delete(id)
            }
          }
          return Effect.succeed(
            backendIds.map((id) => readyRuntimeStatus(defaultModels, id)),
          )
        },
        activate: (backendId) => {
          activated.push(backendId)
          activeIds.add(backendId)
          proxyBackendId = backendId
          return Effect.succeed(readyRuntimeStatus(defaultModels, backendId))
        },
      },
    )

    selectedIds = ["grok"]
    const switchResponse = await createGraphqlApi(activateRuntime).fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) { selectedAgentBackend }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "grok",
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          },
        },
      }),
    )
    expect(await switchResponse.json()).toEqual({
      data: { updateConfig: { selectedAgentBackend: "grok" } },
    })
    expect(setSelectedCalls).toEqual([["grok"]])
    expect(activated).toEqual(["grok"])

    // Switch back to still-Active prior backend must activate to move proxy.
    setSelectedCalls.length = 0
    activated.length = 0
    selectedIds = ["opencode", "grok"]
    const switchBack = await createGraphqlApi(activateRuntime).fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) { selectedAgentBackend }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "opencode",
            defaultModel: "anthropic/claude-sonnet-4-5",
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          },
        },
      }),
    )
    expect(await switchBack.json()).toEqual({
      data: { updateConfig: { selectedAgentBackend: "opencode" } },
    })
    expect(setSelectedCalls).toEqual([["opencode", "grok"]])
    expect(activated).toEqual(["opencode"])

    // Same-backend save with proxy already correct skips activate (setSelected
    // still runs; registry same-backend members skip re-inspect).
    setSelectedCalls.length = 0
    activated.length = 0
    selectedIds = ["opencode", "grok"]
    const sameBackend = await createGraphqlApi(activateRuntime).fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) { selectedAgentBackend }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "opencode",
            defaultModel: "anthropic/claude-sonnet-4-5",
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          },
        },
      }),
    )
    expect(await sameBackend.json()).toEqual({
      data: { updateConfig: { selectedAgentBackend: "opencode" } },
    })
    expect(setSelectedCalls).toEqual([["opencode", "grok"]])
    expect(activated).toEqual([])
  })

  test("updates repository settings including backend override set and clear", async () => {
    const settingsCalls: Array<{
      selectedAgentBackend?: string | null
    }> = []
    const setSelectedCalls: string[][] = []
    await runtime.dispose()
    runtime = makeRuntime(
      {
        updateRepositorySettings: (input) => {
          settingsCalls.push({
            selectedAgentBackend: input.selectedAgentBackend,
          })
          return Effect.succeed({
            ...repository,
            paused: input.paused,
            selectedAgentBackend:
              input.selectedAgentBackend === undefined
                ? repository.selectedAgentBackend
                : input.selectedAgentBackend,
            defaultModel: input.defaultModel,
            defaultThinkingLevel: input.defaultThinkingLevel,
            reviewModel: input.reviewModel,
            reviewThinkingLevel: input.reviewThinkingLevel,
            mergePolicy: input.mergePolicy,
            includeAllIssueAuthors: input.includeAllIssueAuthors,
            waitForReadyForReviewChecks: input.waitForReadyForReviewChecks,
          })
        },
        listSelectedOrInUseBackendIds: Effect.succeed(["opencode", "grok"]),
      },
      {},
      {},
      {},
      {
        setSelectedOrInUse: (backendIds) => {
          setSelectedCalls.push([...backendIds])
          return Effect.succeed(
            backendIds.map((id) => readyRuntimeStatus(defaultModels, id)),
          )
        },
      },
    )

    const setOverride = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation UpdateRepositorySettings($input: UpdateRepositorySettingsInput!) {
          updateRepositorySettings(input: $input) {
            id
            paused
            selectedAgentBackend
            defaultModel
            defaultThinkingLevel
            reviewModel
            reviewThinkingLevel
            mergePolicy
            includeAllIssueAuthors
            waitForReadyForReviewChecks
          }
        }`,
        variables: {
          input: {
            repositoryId: repository.id,
            paused: false,
            selectedAgentBackend: "grok",
            defaultModel: "anthropic/claude-sonnet-4-5",
            defaultThinkingLevel: "high",
            reviewModel: "opencode/deepseek-v4-flash-free",
            reviewThinkingLevel: "max",
            mergePolicy: "CLASSIFY",
            includeAllIssueAuthors: true,
            waitForReadyForReviewChecks: false,
          },
        },
      }),
    )
    expect(await setOverride.json()).toEqual({
      data: {
        updateRepositorySettings: {
          id: repository.id,
          paused: false,
          selectedAgentBackend: "grok",
          defaultModel: "anthropic/claude-sonnet-4-5",
          defaultThinkingLevel: "high",
          reviewModel: "opencode/deepseek-v4-flash-free",
          reviewThinkingLevel: "max",
          mergePolicy: "CLASSIFY",
          includeAllIssueAuthors: true,
          waitForReadyForReviewChecks: false,
        },
      },
    })
    expect(settingsCalls[0]).toEqual({ selectedAgentBackend: "grok" })
    expect(setSelectedCalls).toEqual([["opencode", "grok"]])

    // Clear override (null) inherits harness default.
    settingsCalls.length = 0
    setSelectedCalls.length = 0
    const clearOverride = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation UpdateRepositorySettings($input: UpdateRepositorySettingsInput!) {
          updateRepositorySettings(input: $input) {
            selectedAgentBackend
          }
        }`,
        variables: {
          input: {
            repositoryId: repository.id,
            paused: false,
            selectedAgentBackend: null,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "OFF",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          },
        },
      }),
    )
    expect(await clearOverride.json()).toEqual({
      data: {
        updateRepositorySettings: {
          selectedAgentBackend: null,
        },
      },
    })
    expect(settingsCalls[0]).toEqual({ selectedAgentBackend: null })

    // Omit selectedAgentBackend leaves override unchanged (undefined to DbService).
    settingsCalls.length = 0
    const omitOverride = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation UpdateRepositorySettings($input: UpdateRepositorySettingsInput!) {
          updateRepositorySettings(input: $input) {
            selectedAgentBackend
          }
        }`,
        variables: {
          input: {
            repositoryId: repository.id,
            paused: false,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "OFF",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          },
        },
      }),
    )
    expect(await omitOverride.json()).toEqual({
      data: {
        updateRepositorySettings: {
          selectedAgentBackend: null,
        },
      },
    })
    expect(settingsCalls[0]).toEqual({ selectedAgentBackend: undefined })
  })

  test("updates Project Path display casing without re-verifying Forge identity", async () => {
    const gitlabRepository = makeRepositoryRecord({
      id: repository.id,
      forge: "gitlab",
      forgeHost: "gitlab.example",
      projectPath: "Group/Widgets",
    })
    let verifications = 0
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([gitlabRepository]),
        updateRepositorySettings: (input) =>
          Effect.succeed({
            ...gitlabRepository,
            projectPath: input.projectPath ?? gitlabRepository.projectPath,
          }),
      },
      {},
      {},
      {},
      {},
      {},
      {},
      {
        verifyProject: (identity) => {
          verifications += 1
          return Effect.succeed(identity)
        },
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation UpdateRepositorySettings($input: UpdateRepositorySettingsInput!) {
          updateRepositorySettings(input: $input) { projectPath }
        }`,
        variables: {
          input: {
            repositoryId: gitlabRepository.id,
            forge: "gitlab",
            forgeHost: "gitlab.example",
            projectPath: "group/widgets",
            paused: true,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "OFF",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          },
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        updateRepositorySettings: {
          projectPath: "group/widgets",
        },
      },
    })
    expect(verifications).toBe(0)
  })

  test.each(["gitlab", "github"] as const)(
    "persists canonical Forge Host and retires the previous %s identity",
    async (previous) => {
      const retired: string[] = []
      const original =
        previous === "github"
          ? repository
          : makeRepositoryRecord({
              id: repository.id,
              forge: "gitlab",
              forgeHost: "git.drupal.org",
              projectPath: "project/oauth_client",
            })
      let settingsInput: {
        forgeHost?: string
        projectPath?: string
      } | null = null
      await runtime.dispose()
      runtime = makeRuntime(
        {
          listRepositories: Effect.succeed([original]),
          updateRepositorySettings: (input) => {
            settingsInput = {
              forgeHost: input.forgeHost,
              projectPath: input.projectPath,
            }
            return Effect.succeed({
              ...original,
              forge: input.forge ?? original.forge,
              forgeHost: input.forgeHost ?? original.forgeHost,
              projectPath: input.projectPath ?? original.projectPath,
            })
          },
        },
        {},
        {
          // Identity correction suspends then re-activates Issue Polling.
          removeKeyed: () => Effect.succeed(0),
          ensureKeyed: () => Effect.succeed(makeJobId()),
        },
        {},
        {},
        {},
        { resetPullRequestCount: (repo) => retired.push(repo.projectPath) },
        {
          verifyProject: (identity) =>
            Effect.succeed({
              forge: identity.forge,
              forgeHost: "git.drupalcode.org",
              projectPath: identity.projectPath,
            }),
          hasCredentials: () => Effect.succeed(false),
          hasAmbientCredentials: () => Effect.succeed(false),
        },
      )

      const response = await createGraphqlApi(runtime).fetch(
        graphqlRequest({
          query: `mutation UpdateRepositorySettings($input: UpdateRepositorySettingsInput!) {
          updateRepositorySettings(input: $input) {
            forgeHost
            projectPath
          }
        }`,
          variables: {
            input: {
              repositoryId: original.id,
              forge: "gitlab",
              forgeHost: "git.drupal.org",
              projectPath: "project/other_client",
              paused: true,
              defaultModel: null,
              defaultThinkingLevel: null,
              reviewModel: null,
              reviewThinkingLevel: null,
              mergePolicy: "OFF",
              includeAllIssueAuthors: false,
              waitForReadyForReviewChecks: true,
            },
          },
        }),
      )

      expect(await response.json()).toEqual({
        data: {
          updateRepositorySettings: {
            forgeHost: "git.drupalcode.org",
            projectPath: "project/other_client",
          },
        },
      })
      expect(retired).toEqual(
        previous === "github" ? [repository.projectPath] : [],
      )
      expect(settingsInput).toEqual({
        forgeHost: "git.drupalcode.org",
        projectPath: "project/other_client",
      })
    },
  )

  test("exposes scoped gate counts on Config and Repository", async () => {
    await runtime.dispose()
    const counted: Array<{
      forge: "github" | "gitlab"
      forgeHost: string
      projectPath: string
    }> = []
    runtime = makeRuntime(
      {
        countUnfinishedWorkItems: Effect.succeed(3),
        countBlockingUnfinishedForGlobalDefault: Effect.succeed(1),
        countBlockingUnfinishedForRepository: (repositoryId) =>
          Effect.succeed(repositoryId === repository.id ? 2 : 0),
        listRepositories: Effect.succeed([
          makeRepositoryRecord({
            id: repository.id,
            selectedAgentBackend: "grok",
          }),
        ]),
      },
      {},
      {},
      {},
      {},
      {},
      {
        countOpenNonDraftPullRequests: (repo) => {
          counted.push(repo)
          return Effect.succeed(7)
        },
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query GateCounts {
          config {
            unfinishedWorkItemCount
            blockingUnfinishedWorkItemCount
          }
          repositories {
            id
            selectedAgentBackend
            effectiveAgentBackend
            blockingUnfinishedWorkItemCount
            pullRequestCount
          }
        }`,
      }),
    )
    expect(await response.json()).toEqual({
      data: {
        config: {
          unfinishedWorkItemCount: 3,
          blockingUnfinishedWorkItemCount: 1,
        },
        repositories: [
          {
            id: repository.id,
            selectedAgentBackend: "grok",
            effectiveAgentBackend: "grok",
            blockingUnfinishedWorkItemCount: 2,
            pullRequestCount: 7,
          },
        ],
      },
    })
    expect(counted).toEqual([
      {
        forge: repository.forge,
        forgeHost: repository.forgeHost,
        projectPath: repository.projectPath,
      },
    ])
  })

  test("updateConfig returns a zero blocking count while unfinished Work Items remain", async () => {
    await runtime.dispose()
    runtime = makeRuntime({
      countUnfinishedWorkItems: Effect.succeed(2),
      countBlockingUnfinishedForGlobalDefault: Effect.succeed(0),
    })

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) {
            selectedAgentBackend
            unfinishedWorkItemCount
            blockingUnfinishedWorkItemCount
          }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "grok",
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          },
        },
      }),
    )
    expect(await response.json()).toEqual({
      data: {
        updateConfig: {
          selectedAgentBackend: "grok",
          unfinishedWorkItemCount: 2,
          blockingUnfinishedWorkItemCount: 0,
        },
      },
    })
  })

  test("updateConfig maps AgentBackendChangeBlockedError for a global ordinary gate", async () => {
    await runtime.dispose()
    runtime = makeRuntime({
      updateConfig: () =>
        Effect.fail(
          new AgentBackendChangeBlockedError({
            message:
              "Cannot change default Agent Backend while 1 Work Item(s) are unfinished on Repositories that inherit the default",
            unfinishedWorkItemCount: 1,
            scope: "global",
          }),
        ),
    })

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation UpdateConfig($input: UpdateConfigInput!) {
          updateConfig(input: $input) { selectedAgentBackend }
        }`,
        variables: {
          input: {
            selectedAgentBackend: "grok",
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            maxConcurrentAgentTurns: 2,
            maxConcurrentWorkItems: 5,
          },
        },
      }),
    )
    expect(await response.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          message:
            "Cannot change default Agent Backend while 1 Work Item(s) are unfinished on Repositories that inherit the default",
          extensions: {
            code: "AGENT_BACKEND_CHANGE_BLOCKED",
            unfinishedWorkItemCount: 1,
            scope: "global",
          },
        }),
      ],
    })
  })

  test("updateRepositorySettings persists an override when the repository blocking count is zero", async () => {
    await runtime.dispose()
    let savedBackend: string | null | undefined
    runtime = makeRuntime({
      countBlockingUnfinishedForRepository: () => Effect.succeed(0),
      updateRepositorySettings: (input) => {
        savedBackend = input.selectedAgentBackend
        return Effect.succeed({
          ...repository,
          paused: input.paused,
          selectedAgentBackend:
            input.selectedAgentBackend === undefined
              ? repository.selectedAgentBackend
              : input.selectedAgentBackend,
          defaultModel: input.defaultModel,
          defaultThinkingLevel: input.defaultThinkingLevel,
          reviewModel: input.reviewModel,
          reviewThinkingLevel: input.reviewThinkingLevel,
          mergePolicy: input.mergePolicy,
          includeAllIssueAuthors: input.includeAllIssueAuthors,
          waitForReadyForReviewChecks: input.waitForReadyForReviewChecks,
        })
      },
    })

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation UpdateRepositorySettings($input: UpdateRepositorySettingsInput!) {
          updateRepositorySettings(input: $input) {
            selectedAgentBackend
            blockingUnfinishedWorkItemCount
          }
        }`,
        variables: {
          input: {
            repositoryId: repository.id,
            paused: true,
            selectedAgentBackend: "grok",
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "OFF",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          },
        },
      }),
    )
    expect(await response.json()).toEqual({
      data: {
        updateRepositorySettings: {
          selectedAgentBackend: "grok",
          blockingUnfinishedWorkItemCount: 0,
        },
      },
    })
    expect(savedBackend).toBe("grok")
  })

  test("updateRepositorySettings maps AgentBackendChangeBlockedError for a repository ordinary gate", async () => {
    await runtime.dispose()
    runtime = makeRuntime({
      updateRepositorySettings: () =>
        Effect.fail(
          new AgentBackendChangeBlockedError({
            message:
              "Cannot change Repository Agent Backend while 1 Work Item(s) are unfinished on this Repository",
            unfinishedWorkItemCount: 1,
            scope: "repository",
            repositoryId: repository.id,
          }),
        ),
    })

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation UpdateRepositorySettings($input: UpdateRepositorySettingsInput!) {
          updateRepositorySettings(input: $input) { selectedAgentBackend }
        }`,
        variables: {
          input: {
            repositoryId: repository.id,
            paused: true,
            selectedAgentBackend: "grok",
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "OFF",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          },
        },
      }),
    )
    expect(await response.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          message:
            "Cannot change Repository Agent Backend while 1 Work Item(s) are unfinished on this Repository",
          extensions: {
            code: "AGENT_BACKEND_CHANGE_BLOCKED",
            unfinishedWorkItemCount: 1,
            scope: "repository",
            repositoryId: repository.id,
          },
        }),
      ],
    })
  })

  test("reports ambient GitLab credential status when no vault secret exists", async () => {
    const gitlabRepository = {
      ...repository,
      forge: "gitlab" as const,
      forgeHost: "git.drupalcode.org",
      projectPath: "project/oauth_client",
    }
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([gitlabRepository]),
      },
      {
        findSecrets: (inputs) =>
          Effect.succeed(
            inputs.map(({ provider }) => {
              if (provider === "github") {
                throw new Error(
                  "must not inspect GitHub credentials for GitLab",
                )
              }
              return null
            }),
          ),
      },
      {},
      {},
      {},
      {},
      {},
      {
        hasCredentials: () => Effect.succeed(true),
        hasAmbientCredentials: () => Effect.succeed(true),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          repositoryCredentials {
            repositoryId configured githubTokenSecretName githubTokenCreationUrl
          }
        }`,
      }),
    )
    const body = (await response.json()) as {
      data: { repositoryCredentials: Array<Record<string, unknown>> }
    }

    expect(body.data.repositoryCredentials).toEqual([
      {
        repositoryId: repository.id,
        configured: true,
        githubTokenSecretName:
          "GITLAB_TOKEN_GIT_DRUPALCODE_ORG_PROJECT_OAUTH_CLIENT",
        githubTokenCreationUrl: expect.stringContaining(
          "https://git.drupalcode.org/-/user_settings/personal_access_tokens",
        ),
      },
    ])
  })

  test("reports vault-backed GitLab credential status", async () => {
    const gitlabRepository = {
      ...repository,
      forge: "gitlab" as const,
      forgeHost: "git.drupalcode.org",
      projectPath: "project/oauth_client",
    }
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([gitlabRepository]),
      },
      {
        findSecrets: (inputs) =>
          Effect.succeed(
            inputs.map(({ provider, account }) =>
              provider === "gitlab" &&
              account === "git.drupalcode.org/project/oauth_client"
                ? "GITLAB_TOKEN_CUSTOM"
                : null,
            ),
          ),
      },
      {},
      {},
      {},
      {},
      {},
      {
        hasCredentials: () =>
          Effect.die("must not consult ambient when vault has the secret"),
        hasAmbientCredentials: () =>
          Effect.die("must not consult ambient when vault has the secret"),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          repositoryCredentials {
            repositoryId configured githubTokenSecretName githubTokenCreationUrl
          }
        }`,
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        repositoryCredentials: [
          {
            repositoryId: repository.id,
            configured: true,
            githubTokenSecretName: "GITLAB_TOKEN_CUSTOM",
            githubTokenCreationUrl: expect.stringContaining(
              "https://git.drupalcode.org/-/user_settings/personal_access_tokens",
            ),
          },
        ],
      },
    })
  })

  test("opens Keymaxxer setup for a missing GitLab repository token", async () => {
    const gitlabRepository = {
      ...repository,
      forge: "gitlab" as const,
      forgeHost: "git.drupalcode.org",
      projectPath: "project/oauth_client",
    }
    let tokenName: string | null = null
    let addCalls = 0
    let addedInput: Parameters<KeymaxxerServiceShape["addSecret"]>[0] | null =
      null
    const ensured: string[] = []
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([gitlabRepository]),
      },
      {
        findSecret: () => Effect.succeed(tokenName),
        addSecret: (input) =>
          Effect.sleep("10 millis").pipe(
            Effect.map(() => {
              addCalls += 1
              addedInput = input
              tokenName = "RENAMED_GITLAB_TOKEN"
              return true
            }),
          ),
      },
      {
        ensureKeyed: (_queue, key) =>
          Effect.sync(() => {
            ensured.push(key)
            return { jobId: makeJobId(), created: true }
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation AddToken($repositoryId: ID!) {
          addRepositoryGitLabToken(repositoryId: $repositoryId) {
            repositoryId configured githubTokenSecretName
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        addRepositoryGitLabToken: {
          repositoryId: repository.id,
          configured: true,
          githubTokenSecretName: "RENAMED_GITLAB_TOKEN",
        },
      },
    })
    expect(addCalls).toBe(1)
    expect(addedInput).toEqual({
      name: "GITLAB_TOKEN_GIT_DRUPALCODE_ORG_PROJECT_OAUTH_CLIENT",
      provider: "gitlab",
      account: "git.drupalcode.org/project/oauth_client",
      environment: "prod",
      access: "read-write",
      description:
        "GitLab personal access token for Ready for Agent on git.drupalcode.org/project/oauth_client",
      tags: "ready-for-agent,harness,gitlab",
    })
    expect(ensured).toEqual([repository.id])
  })

  test("reports ambient Azure DevOps credential status when no vault secret exists", async () => {
    const previous = process.env.AZURE_DEVOPS_EXT_PAT
    process.env.AZURE_DEVOPS_EXT_PAT = "pat-value"
    const azureDevOpsRepository = {
      ...repository,
      forge: "azure-devops" as const,
      forgeHost: "dev.azure.com",
      projectPath: "acme/widgets",
    }
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([azureDevOpsRepository]),
      },
      {
        findSecrets: (inputs) =>
          Effect.succeed(
            inputs.map(({ provider }) => {
              if (provider === "github") {
                throw new Error(
                  "must not inspect GitHub credentials for Azure DevOps",
                )
              }
              return null
            }),
          ),
      },
    )

    try {
      const response = await createGraphqlApi(runtime).fetch(
        graphqlRequest({
          query: `query {
            repositoryCredentials {
              repositoryId configured githubTokenSecretName githubTokenCreationUrl
            }
          }`,
        }),
      )
      const body = (await response.json()) as {
        data: { repositoryCredentials: Array<Record<string, unknown>> }
      }

      expect(body.data.repositoryCredentials).toEqual([
        {
          repositoryId: repository.id,
          configured: true,
          githubTokenSecretName: "AZURE_DEVOPS_TOKEN_ACME_WIDGETS",
          githubTokenCreationUrl:
            "https://dev.azure.com/acme/_usersSettings/tokens",
        },
      ])
    } finally {
      if (previous === undefined) delete process.env.AZURE_DEVOPS_EXT_PAT
      else process.env.AZURE_DEVOPS_EXT_PAT = previous
    }
  })

  test("reports unconfigured Azure DevOps when neither vault nor ambient PAT is usable", async () => {
    const previous = process.env.AZURE_DEVOPS_EXT_PAT
    delete process.env.AZURE_DEVOPS_EXT_PAT
    const azureDevOpsRepository = {
      ...repository,
      forge: "azure-devops" as const,
      forgeHost: "dev.azure.com",
      projectPath: "acme/widgets",
    }
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([azureDevOpsRepository]),
      },
      {
        findSecrets: () => Effect.succeed([null]),
      },
    )

    try {
      const response = await createGraphqlApi(runtime).fetch(
        graphqlRequest({
          query: `query {
            repositoryCredentials { repositoryId configured }
          }`,
        }),
      )

      expect(await response.json()).toEqual({
        data: {
          repositoryCredentials: [
            { repositoryId: repository.id, configured: false },
          ],
        },
      })
    } finally {
      if (previous === undefined) delete process.env.AZURE_DEVOPS_EXT_PAT
      else process.env.AZURE_DEVOPS_EXT_PAT = previous
    }
  })

  test("reports vault-backed Azure DevOps credential status", async () => {
    const previous = process.env.AZURE_DEVOPS_EXT_PAT
    delete process.env.AZURE_DEVOPS_EXT_PAT
    const azureDevOpsRepository = {
      ...repository,
      forge: "azure-devops" as const,
      forgeHost: "dev.azure.com",
      projectPath: "acme/widgets",
    }
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([azureDevOpsRepository]),
      },
      {
        findSecrets: (inputs) =>
          Effect.succeed(
            inputs.map(({ provider, account }) =>
              provider === "azure-devops" && account === "acme/widgets"
                ? "AZURE_DEVOPS_TOKEN_CUSTOM"
                : null,
            ),
          ),
      },
    )

    try {
      const response = await createGraphqlApi(runtime).fetch(
        graphqlRequest({
          query: `query {
            repositoryCredentials {
              repositoryId configured githubTokenSecretName githubTokenCreationUrl
            }
          }`,
        }),
      )

      expect(await response.json()).toEqual({
        data: {
          repositoryCredentials: [
            {
              repositoryId: repository.id,
              configured: true,
              githubTokenSecretName: "AZURE_DEVOPS_TOKEN_CUSTOM",
              githubTokenCreationUrl:
                "https://dev.azure.com/acme/_usersSettings/tokens",
            },
          ],
        },
      })
    } finally {
      if (previous === undefined) delete process.env.AZURE_DEVOPS_EXT_PAT
      else process.env.AZURE_DEVOPS_EXT_PAT = previous
    }
  })

  test("opens Keymaxxer setup for a missing Azure DevOps repository token", async () => {
    const azureDevOpsRepository = {
      ...repository,
      forge: "azure-devops" as const,
      forgeHost: "dev.azure.com",
      projectPath: "acme/widgets",
    }
    let tokenName: string | null = null
    let addCalls = 0
    let addedInput: Parameters<KeymaxxerServiceShape["addSecret"]>[0] | null =
      null
    const ensured: string[] = []
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([azureDevOpsRepository]),
      },
      {
        findSecret: () => Effect.succeed(tokenName),
        addSecret: (input) =>
          Effect.sleep("10 millis").pipe(
            Effect.map(() => {
              addCalls += 1
              addedInput = input
              tokenName = "RENAMED_AZURE_DEVOPS_TOKEN"
              return true
            }),
          ),
      },
      {
        ensureKeyed: (_queue, key) =>
          Effect.sync(() => {
            ensured.push(key)
            return { jobId: makeJobId(), created: true }
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation AddToken($repositoryId: ID!) {
          addRepositoryAzureDevOpsToken(repositoryId: $repositoryId) {
            repositoryId configured githubTokenSecretName
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        addRepositoryAzureDevOpsToken: {
          repositoryId: repository.id,
          configured: true,
          githubTokenSecretName: "RENAMED_AZURE_DEVOPS_TOKEN",
        },
      },
    })
    expect(addCalls).toBe(1)
    expect(addedInput).toEqual({
      name: "AZURE_DEVOPS_TOKEN_ACME_WIDGETS",
      provider: "azure-devops",
      account: "acme/widgets",
      environment: "prod",
      access: "read-write",
      description:
        "Azure DevOps personal access token for Ready for Agent on acme/widgets",
      tags: "ready-for-agent,harness,azure-devops",
    })
    expect(ensured).toEqual([repository.id])
  })

  test("Azure DevOps repositoryCredentials falls through to ambient when vault never resolves", async () => {
    const previous = process.env.AZURE_DEVOPS_EXT_PAT
    process.env.AZURE_DEVOPS_EXT_PAT = "pat-value"
    const azureDevOpsRepository = {
      ...repository,
      forge: "azure-devops" as const,
      forgeHost: "dev.azure.com",
      projectPath: "acme/widgets",
    }
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([azureDevOpsRepository]),
      },
      {
        findSecrets: () => Effect.never,
      },
    )

    try {
      const started = Date.now()
      const response = await createGraphqlApi(runtime, {
        keymaxxerMetadataTimeout: Duration.millis(50),
      }).fetch(
        graphqlRequest({
          query: `query {
            repositoryCredentials { repositoryId configured }
          }`,
        }),
      )
      const elapsedMs = Date.now() - started

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        data: {
          repositoryCredentials: [
            { repositoryId: repository.id, configured: true },
          ],
        },
      })
      expect(elapsedMs).toBeLessThan(2_000)
    } finally {
      if (previous === undefined) delete process.env.AZURE_DEVOPS_EXT_PAT
      else process.env.AZURE_DEVOPS_EXT_PAT = previous
    }
  })

  test("pullRequestCount uses GitHub open non-draft PRs including external ones", async () => {
    await runtime.dispose()
    let openNonDraft = 1
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([repository]),
      },
      {},
      {},
      {},
      {},
      {},
      {
        countOpenNonDraftPullRequests: () => Effect.succeed(openNonDraft),
      },
    )

    const query = {
      query: `query {
        repositories { id pullRequestCount }
      }`,
    }

    const first = await createGraphqlApi(runtime).fetch(graphqlRequest(query))
    expect(await first.json()).toEqual({
      data: { repositories: [{ id: repository.id, pullRequestCount: 1 }] },
    })

    // Draft → ready and external open PRs are reflected via GitHub count.
    openNonDraft = 3
    const second = await createGraphqlApi(runtime).fetch(graphqlRequest(query))
    expect(await second.json()).toEqual({
      data: { repositories: [{ id: repository.id, pullRequestCount: 3 }] },
    })

    openNonDraft = 0
    const third = await createGraphqlApi(runtime).fetch(graphqlRequest(query))
    expect(await third.json()).toEqual({
      data: { repositories: [{ id: repository.id, pullRequestCount: 0 }] },
    })
  })

  test("pullRequestCount uses GitLab open non-draft MRs for GitLab Repositories", async () => {
    await runtime.dispose()
    const gitlabRepository = makeRepositoryRecord({
      forge: "gitlab",
      forgeHost: "git.drupalcode.org",
      projectPath: "project/oauth_client",
      localPath: "/repos/oauth-client",
    })
    let openNonDraft = 2
    let gitlabCalls = 0
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([gitlabRepository]),
      },
      {},
      {},
      {},
      {},
      {},
      {},
      {
        countOpenNonDraftPullRequests: () =>
          Effect.sync(() => {
            gitlabCalls++
            return openNonDraft
          }),
      },
    )

    const snapshot = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `{ repositories {
        normal: pullRequestCountObservation { count refreshing }
        poll: pullRequestCountObservation(github: true) { count }
      } }`,
      }),
    )
    expect(await snapshot.json()).toEqual({
      data: {
        repositories: [{ normal: { count: 2, refreshing: false }, poll: null }],
      },
    })
    expect(gitlabCalls).toBe(1)
    const query = {
      query: `query {
        repositories { id pullRequestCount }
      }`,
    }

    const first = await createGraphqlApi(runtime).fetch(graphqlRequest(query))
    expect(await first.json()).toEqual({
      data: {
        repositories: [{ id: gitlabRepository.id, pullRequestCount: 2 }],
      },
    })

    openNonDraft = 5
    const second = await createGraphqlApi(runtime).fetch(graphqlRequest(query))
    expect(await second.json()).toEqual({
      data: {
        repositories: [{ id: gitlabRepository.id, pullRequestCount: 5 }],
      },
    })
  })

  test("repositories without pullRequestCount does not invoke GitHub counting", async () => {
    await runtime.dispose()
    let countCalls = 0
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([repository]),
      },
      {},
      {},
      {},
      {},
      {},
      {
        countOpenNonDraftPullRequests: () => {
          countCalls += 1
          return Effect.succeed(9)
        },
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          repositories {
            id
            projectPath
            paused
            blockingUnfinishedWorkItemCount
          }
        }`,
      }),
    )
    expect(await response.json()).toEqual({
      data: {
        repositories: [
          {
            id: repository.id,
            projectPath: repository.projectPath,
            paused: repository.paused,
            blockingUnfinishedWorkItemCount: 0,
          },
        ],
      },
    })
    expect(countCalls).toBe(0)
  })

  test("base repositories query completes while pullRequestCount is held pending", async () => {
    await runtime.dispose()
    let releaseCount: (() => void) | undefined
    const countHeld = new Promise<void>((resolve) => {
      releaseCount = resolve
    })
    let countStarted = false
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([repository]),
      },
      {},
      {},
      {},
      {},
      {},
      {
        countOpenNonDraftPullRequests: () =>
          Effect.gen(function* () {
            countStarted = true
            yield* Effect.promise(() => countHeld)
            return 4
          }),
      },
    )

    const api = createGraphqlApi(runtime)

    const baseResponsePromise = api.fetch(
      graphqlRequest({
        query: `query {
          repositories {
            id
            projectPath
            blockingUnfinishedWorkItemCount
          }
        }`,
      }),
    )

    const countResponsePromise = api.fetch(
      graphqlRequest({
        query: `query {
          repositories { id pullRequestCount }
        }`,
      }),
    )

    // Base Configured Repositories selection must finish without awaiting count.
    const baseResponse = await baseResponsePromise
    expect(await baseResponse.json()).toEqual({
      data: {
        repositories: [
          {
            id: repository.id,
            projectPath: repository.projectPath,
            blockingUnfinishedWorkItemCount: 0,
          },
        ],
      },
    })

    // Allow the held count request a brief moment to start, then release it.
    await Bun.sleep(20)
    expect(countStarted).toBe(true)
    releaseCount?.()
    const countResponse = await countResponsePromise
    expect(await countResponse.json()).toEqual({
      data: {
        repositories: [{ id: repository.id, pullRequestCount: 4 }],
      },
    })
  })

  test("GitHub refresh deadlines and authentication recovery are delivered while GitLab is pending", async () => {
    await runtime.dispose()
    const gitlab = makeRepositoryRecord({
      forge: "gitlab",
      forgeHost: "gitlab.example",
      projectPath: "team/api",
      localPath: "/gitlab/api",
    })
    const held = Promise.withResolvers<number>()
    const started = Promise.withResolvers<void>()
    let now = 0
    let calls = 0
    const first = Promise.withResolvers<number>()
    runtime = makeRuntime(
      { listRepositories: Effect.succeed([repository, gitlab]) },
      {},
      {},
      {},
      {},
      {},
      {
        countOpenNonDraftPullRequests: () => {
          calls++
          if (calls === 1) return Effect.promise(() => first.promise)
          if (calls === 2)
            return Effect.fail(
              new GitHubRequestError({
                statusCode: 401,
                authenticationSource: "keymaxxer",
                message: "Unauthorized",
              }),
            )
          return Effect.succeed(7)
        },
      },
      {
        countOpenNonDraftPullRequests: () =>
          Effect.promise(() => {
            started.resolve()
            return held.promise
          }),
      },
    )
    const api = createGraphqlApi(runtime, {
      countClock: Effect.sync(() => now),
    })
    const read = async (github: boolean) =>
      (
        await api.fetch(
          graphqlRequest({
            query: `{ repositories { snapshot: pullRequestCountObservation(github: ${github}) {
        count refreshAfterMs authenticationError successfulLookupStartedAtMs
      } } }`,
          }),
        )
      ).json()
    const expected = (
      count: number | null,
      refreshAfterMs: number,
      successfulLookupStartedAtMs: number | null,
      authenticationError: string | null = null,
    ) => ({
      data: {
        repositories: [
          {
            snapshot: {
              count,
              refreshAfterMs,
              authenticationError,
              successfulLookupStartedAtMs,
            },
          },
          { snapshot: null },
        ],
      },
    })
    const other = read(false)
    await started.promise
    expect(calls).toBe(0)
    expect(await read(true)).toEqual(expected(null, 2_000, null))
    now = 40_000
    first.resolve(4)
    await Bun.sleep(0)
    expect(await read(true)).toEqual(expected(4, 90_000, 0))
    now = 120_000
    expect(await read(true)).toEqual(expected(4, 10_000, 0))
    now = 130_000
    await read(true)
    await Bun.sleep(0)
    expect(await read(true)).toEqual(
      expected(
        4,
        10_000,
        0,
        "GitHub authentication failed — rotate the GitHub secret in Keymaxxer.",
      ),
    )
    now += 10_000
    await read(true)
    await Bun.sleep(0)
    expect(await read(true)).toEqual(expected(7, 90_000, 140_000))
    held.resolve(2)
    expect(await other).toEqual({
      data: {
        repositories: [
          { snapshot: null },
          {
            snapshot: {
              count: 2,
              refreshAfterMs: null,
              successfulLookupStartedAtMs: null,
              authenticationError: null,
            },
          },
        ],
      },
    })
  })

  test("count observations coalesce without holding local HTTP reads or actions, retain successes and recover", async () => {
    await runtime.dispose()
    let now = 0
    let calls = 0
    let pending = Promise.withResolvers<number>()
    const started = Promise.withResolvers<void>()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForRepository: () => Effect.succeed([]),
        implementNow: () => Effect.succeed(workItem),
        queue: () => Effect.succeed(workItem),
      },
      {},
      {},
      {
        countOpenNonDraftPullRequests: (repo) =>
          Effect.gen(function* () {
            calls++
            started.resolve()
            const value = yield* Effect.promise(() => pending.promise)
            if (value < 0)
              return yield* new GitHubRepositoryUnavailableError(repo)
            return value
          }),
      },
    )
    const api = createGraphqlApi(runtime, {
      countClock: Effect.sync(() => now),
    })
    const request = async (query: string) =>
      (await api.fetch(graphqlRequest({ query }))).json()
    const read = () =>
      request(
        "{ repositories { pullRequestCountObservation { count refreshing } } }",
      )
    const observation = (count: number | null, refreshing: boolean) => ({
      data: {
        repositories: [{ pullRequestCountObservation: { count, refreshing } }],
      },
    })
    const finish = async (value: number) => {
      pending.resolve(value)
      await Bun.sleep(0)
      pending = Promise.withResolvers<number>()
    }
    const cold = await Promise.all([read(), read(), read()])
    expect(cold).toEqual(Array(3).fill(observation(null, true)))
    await started.promise
    const args = `repositoryId: "${repository.id}", nativeId: "${issue.nativeId}"`
    expect(
      await request(`{
      repositories { id }
      issues(repositoryId: "${repository.id}") { nativeId }
      kanbanStatus { lanes { id } }
    }`),
    ).toMatchObject({
      data: {
        repositories: [{ id: repository.id }],
        issues: [{ nativeId: issue.nativeId }],
        kanbanStatus: { lanes: expect.any(Array) },
      },
    })
    for (const action of ["implementNow", "queue"]) {
      expect(await request(`mutation { ${action}(${args}) { id } }`)).toEqual({
        data: { [action]: { id: workItem.id } },
      })
    }
    now = 120_000
    expect(await read()).toEqual(observation(null, true))
    expect(calls).toBe(1)
    await finish(-1)
    expect(await read()).toEqual(observation(null, false))
    now += 10_000
    expect(await read()).toEqual(observation(null, true))
    await finish(4)
    now += 89_999
    expect(await read()).toEqual(observation(4, false))
    expect(calls).toBe(2)
    now++
    expect(await read()).toEqual(observation(4, true))
    expect(await read()).toEqual(observation(4, true))
    await finish(-1)
    expect(await read()).toEqual(observation(4, false))
    now += 10_000
    expect(await read()).toEqual(observation(4, true))
    await finish(0)
    expect(await read()).toEqual(observation(0, false))
    expect(calls).toBe(4)
  })

  test.each(["absent", "retargeted"])(
    "removal retires an authoritative count when the UI observation is %s",
    async (prior) => {
      await runtime.dispose()
      let current = 4
      let cached: number | undefined
      let listed = repository
      let present = true
      runtime = makeRuntime(
        {
          listRepositories: Effect.sync(() => (present ? [listed] : [])),
          removeRepository: () =>
            Effect.sync(() => {
              present = false
            }),
        },
        {},
        { removeKeyed: () => Effect.succeed(0) },
        {},
        {},
        {},
        {
          countOpenNonDraftPullRequests: () =>
            Effect.sync(() => (cached ??= current)),
          resetPullRequestCount: (repo) => {
            expect(present).toBe(false)
            expect(repo.projectPath).toBe(repository.projectPath)
            expect(repo.forgeHost).toBe(repository.forgeHost)
            cached = undefined
          },
        },
      )
      const api = createGraphqlApi(runtime)
      const request = async (query: string) =>
        (await api.fetch(graphqlRequest({ query }))).json()
      if (prior === "retargeted") {
        listed = { ...repository, projectPath: "previous/project" }
        await request(
          "{ repositories { pullRequestCountObservation { count } } }",
        )
        await Bun.sleep(0)
        listed = repository
        cached = undefined
      }
      const count = () => request("{ repositories { pullRequestCount } }")
      expect(await count()).toEqual({
        data: { repositories: [{ pullRequestCount: 4 }] },
      })
      expect(
        await request(
          `mutation { removeRepository(repositoryId: "${repository.id}") }`,
        ),
      ).toEqual({
        data: { removeRepository: repository.id },
      })
      // Re-add the same Forge path before the adapter's success TTL expires.
      current = 7
      present = true
      expect(await count()).toEqual({
        data: { repositories: [{ pullRequestCount: 7 }] },
      })
    },
  )

  test("credential changes and removal detach pending counts even when the id is reused", async () => {
    await runtime.dispose()
    let generation = 0
    const pending = Array.from({ length: 3 }, () =>
      Promise.withResolvers<number>(),
    )
    let calls = 0
    runtime = makeRuntime(
      { removeRepository: () => Effect.void },
      {},
      { removeKeyed: () => Effect.succeed(0) },
      {},
      {},
      {},
      {
        pullRequestCountGeneration: () => generation,
        countOpenNonDraftPullRequests: () =>
          Effect.promise(() => pending[calls++]!.promise),
      },
    )
    const api = createGraphqlApi(runtime)
    const read = async () =>
      (
        await api.fetch(
          graphqlRequest({
            query: "{ repositories { pullRequestCountObservation { count } } }",
          }),
        )
      ).json()
    const empty = {
      data: {
        repositories: [{ pullRequestCountObservation: { count: null } }],
      },
    }
    expect(await read()).toEqual(empty)
    generation++
    expect(await read()).toEqual(empty)
    const removed = await api.fetch(
      graphqlRequest({
        query: `mutation { removeRepository(repositoryId: "${repository.id}") }`,
      }),
    )
    expect(await removed.json()).toEqual({
      data: { removeRepository: repository.id },
    })
    expect(await read()).toEqual(empty)
    pending[2]!.resolve(3)
    await Bun.sleep(0)
    pending[0]!.resolve(1)
    pending[1]!.resolve(2)
    await Bun.sleep(0)
    expect(await read()).toEqual({
      data: { repositories: [{ pullRequestCountObservation: { count: 3 } }] },
    })
    expect(calls).toBe(3)
  })

  test("pullRequestCount leaves a GitHub-unavailable observation unavailable", async () => {
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([repository]),
      },
      {},
      {},
      {},
      {},
      {},
      {
        countOpenNonDraftPullRequests: (repo) =>
          Effect.fail(new GitHubRepositoryUnavailableError(repo)),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query { repositories { pullRequestCount } }`,
      }),
    )
    expect(await response.json()).toMatchObject({
      data: null,
      errors: [{}],
    })
  })

  test("pullRequestCount reports GitHub throttling instead of a successful zero", async () => {
    const retryAt = Date.parse("2026-08-07T12:00:00.000Z")
    await runtime.dispose()
    runtime = makeRuntime(
      { listRepositories: Effect.succeed([repository]) },
      {},
      {},
      {},
      {},
      {},
      {
        countOpenNonDraftPullRequests: () =>
          Effect.fail(
            new GitHubThrottledError({ retryAt, usedFallback: false }),
          ),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query { repositories { pullRequestCount } }`,
      }),
    )
    expect(await response.json()).toMatchObject({
      data: null,
      errors: [
        {
          extensions: { code: "GITHUB_THROTTLED", retryAt },
        },
      ],
    })
    const api = createGraphqlApi(runtime, {
      countClock: Effect.succeed(retryAt - 300_000),
    })
    const read = async () =>
      (
        await api.fetch(
          graphqlRequest({
            query:
              "{repositories{pullRequestCountObservation{count refreshAfterMs throttleRetryAtMs}}}",
          }),
        )
      ).json()
    await read()
    await Bun.sleep(0)
    expect(await read()).toMatchObject({
      data: {
        repositories: [
          {
            pullRequestCountObservation: {
              count: null,
              refreshAfterMs: 120_000,
              throttleRetryAtMs: retryAt,
            },
          },
        ],
      },
    })
  })

  test.each([
    {
      options: { message: "Unauthorized", statusCode: 401 },
      fix: "run gh auth login.",
    },
    {
      options: { message: "Failed to resolve GitHub CLI authentication" },
      fix: "run gh auth login.",
    },
    {
      options: {
        message: "Unauthorized",
        statusCode: 401,
        authenticationSource: "keymaxxer" as const,
      },
      fix: "rotate the GitHub secret in Keymaxxer.",
    },
  ])(
    "pullRequestCount and ciGateCatalog report GitHub authentication failures with recovery instructions ($options)",
    async ({ options, fix }) => {
      await runtime.dispose()
      runtime = makeRuntime(
        { listRepositories: Effect.succeed([repository]) },
        {},
        {},
        {},
        {},
        {},
        {
          listCiGateCatalog: () => Effect.fail(new GitHubRequestError(options)),
          countOpenNonDraftPullRequests: () =>
            Effect.fail(new GitHubRequestError(options)),
        },
      )
      const api = createGraphqlApi(runtime)
      for (const query of [
        `query { repositories { pullRequestCount } }`,
        `query { ciGateCatalog(repositoryId: "${repository.id}") { error } }`,
      ]) {
        const response = await api.fetch(graphqlRequest({ query }))
        expect(await response.json()).toMatchObject({
          data: null,
          errors: [
            {
              message: `GitHub authentication failed — ${fix}`,
              extensions: {
                code: "GITHUB_AUTH_FAILED",
                authenticationSource: options.authenticationSource ?? "ambient",
                failedAtMs: expect.any(Number),
              },
            },
          ],
        })
      }
    },
  )

  test("lists multi-backend status and rechecks by backend id", async () => {
    const rechecked: string[] = []
    const opencodeStatus = readyRuntimeStatus(defaultModels, "opencode")
    const grokStatus = readyRuntimeStatus(
      [{ id: "grok-code", thinkingLevels: [] }],
      "grok",
    )
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {},
      {
        listStatuses: Effect.succeed([opencodeStatus, grokStatus]),
        recheck: (backendId) => {
          rechecked.push(backendId)
          return Effect.succeed(
            backendId === "grok" ? grokStatus : opencodeStatus,
          )
        },
      },
    )

    const listResponse = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          agentBackendStatuses {
            backend { id label }
            kind
            reason
            models { id }
            provider { id label }
          }
        }`,
      }),
    )
    expect(await listResponse.json()).toEqual({
      data: {
        agentBackendStatuses: [
          {
            backend: { id: "opencode", label: "OpenCode" },
            kind: "READY",
            reason: null,
            models: defaultModels.map((m) => ({ id: m.id })),
            provider: null,
          },
          {
            backend: { id: "grok", label: "grok" },
            kind: "READY",
            reason: null,
            models: [{ id: "grok-code" }],
            provider: null,
          },
        ],
      },
    })

    const recheckResponse = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation {
          recheckAgentBackend(backendId: "grok") {
            backend { id }
            kind
            models { id }
            provider { id label }
          }
        }`,
      }),
    )
    expect(await recheckResponse.json()).toEqual({
      data: {
        recheckAgentBackend: {
          backend: { id: "grok" },
          kind: "READY",
          models: [{ id: "grok-code" }],
          provider: null,
        },
      },
    })
    expect(rechecked).toEqual(["grok"])
  })

  test("propagates optional Agent Backend provider on status, preview, and recheck", async () => {
    // Issue #819: GraphQL exposes Claude provider identity without inventing it.
    const bedrockProvider = { id: "bedrock", label: "Amazon Bedrock" }
    const claudeStatus = readyRuntimeStatus(
      [{ id: "sonnet", thinkingLevels: ["low", "medium", "high"] }],
      "claude",
      bedrockProvider,
    )
    const previewed: string[] = []
    const rechecked: string[] = []
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {},
      {
        listStatuses: Effect.succeed([claudeStatus]),
        getBackendStatus: (backendId) =>
          Effect.succeed(backendId === "claude" ? claudeStatus : null),
        getStatus: Effect.succeed(toAgentBackendStatus(claudeStatus)),
        recheck: (backendId) => {
          rechecked.push(backendId)
          return Effect.succeed(
            backendId === "claude" ? claudeStatus : readyRuntimeStatus(),
          )
        },
        preview: (backendId) => {
          previewed.push(backendId)
          if (backendId === "claude") {
            return Effect.succeed({
              backend: claudeStatus.backend,
              kind: "ready" as const,
              reason: null,
              models: claudeStatus.models,
              provider: bedrockProvider,
              warnings: claudeStatus.warnings,
            })
          }
          return Effect.succeed({
            backend: { id: "opencode", label: "OpenCode" },
            kind: "ready" as const,
            reason: null,
            models: defaultModels,
            provider: null,
            warnings: [],
          })
        },
      },
    )

    const statusResponse = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          agentBackendStatuses {
            backend { id label }
            kind
            provider { id label }
          }
          agentBackendStatus {
            backend { id }
            provider { id label }
          }
        }`,
      }),
    )
    expect(await statusResponse.json()).toEqual({
      data: {
        agentBackendStatuses: [
          {
            backend: { id: "claude", label: "claude" },
            kind: "READY",
            provider: bedrockProvider,
          },
        ],
        agentBackendStatus: {
          backend: { id: "claude" },
          provider: bedrockProvider,
        },
      },
    })

    const previewResponse = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          previewAgentBackend(backendId: "claude") {
            backend { id label }
            kind
            provider { id label }
          }
          openCode: previewAgentBackend(backendId: "opencode") {
            backend { id }
            provider { id label }
          }
        }`,
      }),
    )
    expect(await previewResponse.json()).toEqual({
      data: {
        previewAgentBackend: {
          backend: { id: "claude", label: "claude" },
          kind: "READY",
          provider: bedrockProvider,
        },
        openCode: {
          backend: { id: "opencode" },
          provider: null,
        },
      },
    })
    expect(previewed).toEqual(["claude", "opencode"])

    const recheckResponse = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation {
          recheckAgentBackend(backendId: "claude") {
            backend { id }
            kind
            provider { id label }
          }
        }`,
      }),
    )
    expect(await recheckResponse.json()).toEqual({
      data: {
        recheckAgentBackend: {
          backend: { id: "claude" },
          kind: "READY",
          provider: bedrockProvider,
        },
      },
    })
    expect(rechecked).toEqual(["claude"])
  })

  test("exposes Claude Code Bedrock configuration mode on agentBackends without process env", async () => {
    // Issue #828: CLAUDE_CODE_USE_BEDROCK=1 renames the selectable Claude option
    // and sets configurationMode; browser never sees raw env or secrets.
    const firstParty = await createGraphqlApi(runtime, {
      environment: {},
    }).fetch(
      graphqlRequest({
        query: `query {
          agentBackends { id label configurationMode }
        }`,
      }),
    )
    const firstPartyJson = (await firstParty.json()) as {
      data: {
        agentBackends: ReadonlyArray<{
          id: string
          label: string
          configurationMode: string | null
        }>
      }
    }
    expect(
      firstPartyJson.data.agentBackends.find((entry) => entry.id === "claude"),
    ).toEqual({
      id: "claude",
      label: "Claude Code",
      configurationMode: null,
    })
    expect(
      firstPartyJson.data.agentBackends.find(
        (entry) => entry.id === "opencode",
      ),
    ).toEqual({
      id: "opencode",
      label: "OpenCode",
      configurationMode: null,
    })
    // Response must not echo process environment keys or secret material.
    expect(JSON.stringify(firstPartyJson)).not.toContain(
      "CLAUDE_CODE_USE_BEDROCK",
    )
    expect(JSON.stringify(firstPartyJson)).not.toContain("AWS_SECRET")

    const bedrock = await createGraphqlApi(runtime, {
      environment: {
        CLAUDE_CODE_USE_BEDROCK: "1",
        AWS_SECRET_ACCESS_KEY: "must-not-leak",
      },
    }).fetch(
      graphqlRequest({
        query: `query {
          agentBackends { id label configurationMode }
        }`,
      }),
    )
    const bedrockJson = (await bedrock.json()) as {
      data: {
        agentBackends: ReadonlyArray<{
          id: string
          label: string
          configurationMode: string | null
        }>
      }
    }
    expect(
      bedrockJson.data.agentBackends.find((entry) => entry.id === "claude"),
    ).toEqual({
      id: "claude",
      label: "Claude Code Bedrock",
      configurationMode: "bedrock",
    })
    expect(JSON.stringify(bedrockJson)).not.toContain("CLAUDE_CODE_USE_BEDROCK")
    expect(JSON.stringify(bedrockJson)).not.toContain("must-not-leak")
    expect(JSON.stringify(bedrockJson)).not.toContain("AWS_SECRET")
  })

  test("propagates Bedrock profile catalog and discovery warnings on status, preview, and recheck", async () => {
    // Issues #820 / #821: profile IDs/ARNs, friendly names, kinds, and non-fatal
    // warnings pass through without reinterpretation.
    const bedrockProvider = { id: "bedrock", label: "Amazon Bedrock" }
    const warning =
      "Could not list Amazon Bedrock inference profiles: access denied. Fix AWS configuration (credentials, region, bedrock:ListInferenceProfiles), then Recheck Agent Backend."
    const applicationArn =
      "arn:aws:bedrock:us-west-2:123456789012:application-inference-profile/my-org-sonnet"
    const profileModels = [
      {
        id: "us.anthropic.claude-sonnet-4-6",
        thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
        name: "US Anthropic Claude Sonnet 4.6",
        kind: "SYSTEM_DEFINED",
      },
      {
        id: applicationArn,
        thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
        name: "My Org Sonnet",
        kind: "APPLICATION",
      },
    ]
    const claudeStatus = readyRuntimeStatus(
      profileModels,
      "claude",
      bedrockProvider,
      [warning],
    )
    const rechecked: string[] = []
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {},
      {
        listStatuses: Effect.succeed([claudeStatus]),
        getBackendStatus: (backendId) =>
          Effect.succeed(backendId === "claude" ? claudeStatus : null),
        getStatus: Effect.succeed(toAgentBackendStatus(claudeStatus)),
        recheck: (backendId) => {
          rechecked.push(backendId)
          return Effect.succeed(
            backendId === "claude" ? claudeStatus : readyRuntimeStatus(),
          )
        },
        preview: (backendId) => {
          if (backendId === "claude") {
            return Effect.succeed({
              backend: claudeStatus.backend,
              kind: "ready" as const,
              reason: null,
              models: claudeStatus.models,
              provider: bedrockProvider,
              warnings: claudeStatus.warnings,
            })
          }
          return Effect.succeed({
            backend: { id: "opencode", label: "OpenCode" },
            kind: "ready" as const,
            reason: null,
            models: defaultModels,
            provider: null,
            warnings: [],
          })
        },
      },
    )

    const statusResponse = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          agentBackendStatuses {
            backend { id }
            kind
            models { id thinkingLevels name kind }
            warnings
            provider { id label }
          }
        }`,
      }),
    )
    expect(await statusResponse.json()).toEqual({
      data: {
        agentBackendStatuses: [
          {
            backend: { id: "claude" },
            kind: "READY",
            models: profileModels,
            warnings: [warning],
            provider: bedrockProvider,
          },
        ],
      },
    })

    const previewResponse = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          previewAgentBackend(backendId: "claude") {
            kind
            models { id name kind }
            warnings
          }
        }`,
      }),
    )
    expect(await previewResponse.json()).toEqual({
      data: {
        previewAgentBackend: {
          kind: "READY",
          models: [
            {
              id: "us.anthropic.claude-sonnet-4-6",
              name: "US Anthropic Claude Sonnet 4.6",
              kind: "SYSTEM_DEFINED",
            },
            {
              id: applicationArn,
              name: "My Org Sonnet",
              kind: "APPLICATION",
            },
          ],
          warnings: [warning],
        },
      },
    })

    const recheckResponse = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation {
          recheckAgentBackend(backendId: "claude") {
            kind
            models { id name kind }
            warnings
          }
        }`,
      }),
    )
    expect(await recheckResponse.json()).toEqual({
      data: {
        recheckAgentBackend: {
          kind: "READY",
          models: [
            {
              id: "us.anthropic.claude-sonnet-4-6",
              name: "US Anthropic Claude Sonnet 4.6",
              kind: "SYSTEM_DEFINED",
            },
            {
              id: applicationArn,
              name: "My Org Sonnet",
              kind: "APPLICATION",
            },
          ],
          warnings: [warning],
        },
      },
    })
    expect(rechecked).toEqual(["claude"])
  })

  test("models query exposes executable id separately from friendly name metadata (issue #821)", async () => {
    const applicationArn =
      "arn:aws:bedrock:us-west-2:123456789012:application-inference-profile/my-org-sonnet"
    const profileModels = [
      {
        id: "us.anthropic.claude-sonnet-4-6",
        thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
        name: "US Anthropic Claude Sonnet 4.6",
        kind: "SYSTEM_DEFINED",
      },
      {
        id: applicationArn,
        thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
        name: "My Org Sonnet",
        kind: "APPLICATION",
      },
    ]
    const claudeStatus = readyRuntimeStatus(profileModels, "claude", {
      id: "bedrock",
      label: "Amazon Bedrock",
    })
    await runtime.dispose()
    runtime = makeRuntime(
      {
        getConfig: Effect.succeed({
          ...config,
          selectedAgentBackend: "claude",
          defaultModel: "us.anthropic.claude-sonnet-4-6",
        }),
      },
      {},
      {},
      {},
      {
        listStatuses: Effect.succeed([claudeStatus]),
        getBackendStatus: (backendId) =>
          Effect.succeed(backendId === "claude" ? claudeStatus : null),
        getStatus: Effect.succeed(toAgentBackendStatus(claudeStatus)),
      },
    )

    const modelsResponse = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query { models { id name kind thinkingLevels } }`,
      }),
    )
    const body = await modelsResponse.json()
    // Executable values stay on id; name/kind are presentation-only.
    expect(body).toEqual({
      data: {
        models: profileModels,
      },
    })
    expect(body.data.models[0].id).toBe("us.anthropic.claude-sonnet-4-6")
    expect(body.data.models[0].name).not.toBe(body.data.models[0].id)
    expect(body.data.models[1].id).toBe(applicationArn)
    expect(body.data.models[1].kind).toBe("APPLICATION")
  })

  test("rejects invalid backend id on recheck and surfaces repository settings rejection", async () => {
    const { InvalidRepositorySettingsError } = await import(
      "@ready-for-agent/db-service"
    )
    await runtime.dispose()
    runtime = makeRuntime({
      updateRepositorySettings: () =>
        Effect.fail(
          new InvalidRepositorySettingsError({
            field: "selectedAgentBackend",
            message: "Unknown Agent Backend: not-a-backend",
          }),
        ),
    })

    const invalidRecheck = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation {
          recheckAgentBackend(backendId: "not-a-backend") {
            backend { id }
            kind
            reason
            models { id }
          }
        }`,
      }),
    )
    expect(await invalidRecheck.json()).toEqual({
      data: {
        recheckAgentBackend: {
          backend: { id: "not-a-backend" },
          kind: "UNAVAILABLE",
          reason: "Unknown Agent Backend: not-a-backend",
          models: [],
        },
      },
    })

    const whitespaceRecheck = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation {
          recheckAgentBackend(backendId: "   ") {
            backend { id }
            kind
            reason
            models { id }
          }
        }`,
      }),
    )
    expect(await whitespaceRecheck.json()).toEqual({
      data: {
        recheckAgentBackend: {
          backend: { id: "   " },
          kind: "UNAVAILABLE",
          reason: "Unknown Agent Backend:    ",
          models: [],
        },
      },
    })

    const invalidSettings = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation UpdateRepositorySettings($input: UpdateRepositorySettingsInput!) {
          updateRepositorySettings(input: $input) { id }
        }`,
        variables: {
          input: {
            repositoryId: repository.id,
            paused: false,
            selectedAgentBackend: "not-a-backend",
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "OFF",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
          },
        },
      }),
    )
    expect(await invalidSettings.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          message: "Unknown Agent Backend: not-a-backend",
          extensions: expect.objectContaining({
            code: "INVALID_REPOSITORY_SETTINGS",
            field: "selectedAgentBackend",
          }),
        }),
      ],
    })
  })

  test("surfaces Implement Now errors for unavailable backend and missing build model", async () => {
    const { AgentBackendUnavailableError, BuildModelNotConfiguredError } =
      await import("@ready-for-agent/work-item-lifecycle")

    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        implementNow: () =>
          Effect.fail(
            new AgentBackendUnavailableError({
              message: "Agent Backend is unavailable",
              reason: "CLI missing",
            }),
          ),
      },
    )
    const unavailable = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation ImplementNow($repositoryId: ID!, $nativeId: String!) {
          implementNow(repositoryId: $repositoryId, nativeId: $nativeId) {
            id
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )
    expect(await unavailable.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          message: "Agent Backend is unavailable",
          extensions: expect.objectContaining({
            code: "AGENT_BACKEND_UNAVAILABLE",
            reason: "CLI missing",
          }),
        }),
      ],
    })

    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        implementNow: () =>
          Effect.fail(
            new BuildModelNotConfiguredError({
              message:
                "No build model set for acme/widgets on Agent Backend 'Claude Code'. Available: haiku, sonnet. Set one in Settings, or per repository.",
            }),
          ),
      },
    )
    const missingModel = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation ImplementNow($repositoryId: ID!, $nativeId: String!) {
          implementNow(repositoryId: $repositoryId, nativeId: $nativeId) {
            id
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )
    expect(await missingModel.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          message:
            "No build model set for acme/widgets on Agent Backend 'Claude Code'. Available: haiku, sonnet. Set one in Settings, or per repository.",
          extensions: expect.objectContaining({
            code: "BUILD_MODEL_NOT_CONFIGURED",
          }),
        }),
      ],
    })
  })

  test("implementWith projects an explicit profile and Same as build intent", async () => {
    const profiled = {
      ...workItem,
      executionProfile: {
        agentBackend: "opencode",
        build: { model: "build-model", thinkingLevel: "high" },
        review: { kind: "same_as_build" as const },
      },
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        implementWith: (repositoryId, issueNumber, profile, options) => {
          expect(repositoryId).toBe(repository.id)
          expect(issueNumber).toBe(issue.nativeId)
          expect(profile).toEqual({
            agentBackendId: "opencode",
            buildModel: "build-model",
            buildThinkingLevel: "high",
            reviewSameAsBuild: true,
            reviewModel: null,
            reviewThinkingLevel: null,
          })
          expect(options).toBeUndefined()
          return Effect.succeed([
            {
              ...profiled,
              mergeMode: "ordinary" as const,
              autoMergeOverride: null,
              pauseBeforeStep: null,
            },
          ])
        },
      },
    )
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation ImplementWith(
          $repositoryId: ID!
          $nativeId: String!
          $profile: ExplicitWorkItemExecutionProfileInput!
        ) {
          implementWith(
            repositoryId: $repositoryId
            nativeId: $nativeId
            profile: $profile
          ) {
            id
            executionProfile {
              backend { id label }
              buildModel
              buildThinkingLevel
              reviewSameAsBuild
              reviewModel
              reviewThinkingLevel
            }
            mergePolicy
            mergeMode
            pauseBeforeStep
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
          profile: {
            agentBackendId: "opencode",
            buildModel: "build-model",
            buildThinkingLevel: "high",
            reviewSameAsBuild: true,
          },
        },
      }),
    )
    expect(await response.json()).toEqual({
      data: {
        implementWith: [
          {
            id: workItem.id,
            executionProfile: {
              backend: { id: "opencode", label: "OpenCode" },
              buildModel: "build-model",
              buildThinkingLevel: "high",
              reviewSameAsBuild: true,
              reviewModel: "build-model",
              reviewThinkingLevel: "high",
            },
            mergePolicy: null,
            mergeMode: "ORDINARY",
            pauseBeforeStep: null,
          },
        ],
      },
    })
  })

  test("updateWorkItemExecutionProfile forwards a partial pin and repository check", async () => {
    const profiled = {
      ...workItem,
      paused: true,
      executionProfile: {
        agentBackend: "opencode",
        build: { model: "provider/build", thinkingLevel: "high" },
        review: {
          kind: "explicit" as const,
          model: "provider/review-b",
          thinkingLevel: "high",
        },
      },
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        getWorkItem: () =>
          Effect.succeed({
            ...workItem,
            repositoryId: repository.id,
          } as WorkItemRecord),
        updateWorkItemExecutionProfile: (workItemId, patch) => {
          expect(workItemId).toBe(workItem.id)
          expect(patch).toEqual({
            reviewModel: "provider/review-b",
            reviewThinkingLevel: "high",
          })
          return Effect.succeed(profiled)
        },
      },
    )
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation UpdateProfile(
          $workItemId: ID!
          $repositoryId: ID!
          $profile: UpdateWorkItemExecutionProfileInput!
        ) {
          updateWorkItemExecutionProfile(
            workItemId: $workItemId
            repositoryId: $repositoryId
            profile: $profile
          ) {
            id
            paused
            executionProfile {
              buildModel
              buildThinkingLevel
              reviewSameAsBuild
              reviewModel
              reviewThinkingLevel
            }
          }
        }`,
        variables: {
          workItemId: workItem.id,
          repositoryId: repository.id,
          profile: {
            reviewModel: "provider/review-b",
            reviewThinkingLevel: "high",
          },
        },
      }),
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: {
        updateWorkItemExecutionProfile: {
          id: workItem.id,
          paused: true,
          executionProfile: {
            buildModel: "provider/build",
            buildThinkingLevel: "high",
            reviewSameAsBuild: false,
            reviewModel: "provider/review-b",
            reviewThinkingLevel: "high",
          },
        },
      },
    })
  })

  test("implementWith returns a one-element Work Item list", async () => {
    const profiled = {
      ...workItem,
      executionProfile: {
        agentBackend: "opencode",
        build: { model: "build-model", thinkingLevel: "high" },
        review: { kind: "same_as_build" as const },
      },
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        implementWith: () => Effect.succeed([profiled]),
      },
    )
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation ImplementWith(
          $repositoryId: ID!
          $nativeId: String!
          $profile: ExplicitWorkItemExecutionProfileInput!
        ) {
          implementWith(
            repositoryId: $repositoryId
            nativeId: $nativeId
            profile: $profile
          ) {
            id
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
          profile: {
            agentBackendId: "opencode",
            buildModel: "build-model",
            reviewSameAsBuild: true,
          },
        },
      }),
    )
    expect(await response.json()).toEqual({
      data: {
        implementWith: [{ id: workItem.id }],
      },
    })
  })

  test("implementWith on a Parent Issue returns the covered child Work Items", async () => {
    const childA = {
      ...workItem,
      id: makeWorkItemId(),
      issueNumber: 43,
      executionProfile: {
        agentBackend: "opencode",
        build: { model: "build-model", thinkingLevel: "high" },
        review: { kind: "same_as_build" as const },
      },
      mergeMode: "ordinary" as const,
      autoMergeOverride: true,
    } as WorkItemRecord
    const childB = {
      ...workItem,
      id: makeWorkItemId(),
      issueNumber: 44,
      executionProfile: {
        agentBackend: "opencode",
        build: { model: "build-model", thinkingLevel: "high" },
        review: { kind: "same_as_build" as const },
      },
      mergeMode: "ordinary" as const,
      autoMergeOverride: true,
      waitingForBlockers: true,
      holdsWorkerSlot: false,
      stepRuns: [],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        implementWith: (repositoryId, nativeId, profile, options) => {
          expect(repositoryId).toBe(repository.id)
          expect(nativeId).toBe("10")
          expect(profile.agentBackendId).toBe("opencode")
          expect(options).toEqual({
            mergePolicy: "classify",
            implementLocally: false,
          })
          return Effect.succeed([childA, childB])
        },
      },
    )
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation ImplementWith(
          $repositoryId: ID!
          $nativeId: String!
          $profile: ExplicitWorkItemExecutionProfileInput!
          $options: ImplementWithOptionsInput
        ) {
          implementWith(
            repositoryId: $repositoryId
            nativeId: $nativeId
            profile: $profile
            options: $options
          ) {
            id
            issueNumber
            mergePolicy
            mergeMode
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: "10",
          profile: {
            agentBackendId: "opencode",
            buildModel: "build-model",
            buildThinkingLevel: "high",
            reviewSameAsBuild: true,
          },
          options: { mergePolicy: "CLASSIFY", implementLocally: false },
        },
      }),
    )
    expect(await response.json()).toEqual({
      data: {
        implementWith: [
          {
            id: childA.id,
            issueNumber: 43,
            mergePolicy: "CLASSIFY",
            mergeMode: "ORDINARY",
          },
          {
            id: childB.id,
            issueNumber: 44,
            mergePolicy: "CLASSIFY",
            mergeMode: "ORDINARY",
          },
        ],
      },
    })
  })

  test("implementWith pause on a Parent Issue maps to a domain failure", async () => {
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        implementWith: () =>
          Effect.fail(
            new ParentImplementWithPauseNotAllowedError({
              repositoryId: repository.id,
              issueNumber: 10,
            }),
          ),
      },
    )
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation ImplementWith(
          $repositoryId: ID!
          $nativeId: String!
          $profile: ExplicitWorkItemExecutionProfileInput!
          $options: ImplementWithOptionsInput
        ) {
          implementWith(
            repositoryId: $repositoryId
            nativeId: $nativeId
            profile: $profile
            options: $options
          ) {
            id
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: "10",
          profile: {
            agentBackendId: "opencode",
            buildModel: "build-model",
            reviewSameAsBuild: true,
          },
          options: { mergePolicy: "CLASSIFY", implementLocally: true },
        },
      }),
    )
    expect(await response.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          message: "Implement With cannot pause on Parent Issue #10",
          extensions: expect.objectContaining({
            code: "PARENT_IMPLEMENT_WITH_PAUSE_NOT_ALLOWED",
          }),
        }),
      ],
    })
  })

  test("implementWith no longer exposes autoMerge or autoMergeOverride", async () => {
    const unknownOptions = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation ImplementWith(
          $repositoryId: ID!
          $nativeId: String!
          $profile: ExplicitWorkItemExecutionProfileInput!
          $options: ImplementWithOptionsInput
        ) {
          implementWith(
            repositoryId: $repositoryId
            nativeId: $nativeId
            profile: $profile
            options: $options
          ) { id }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
          profile: {
            agentBackendId: "opencode",
            buildModel: "build-model",
            reviewSameAsBuild: true,
          },
          options: { autoMerge: true, implementLocally: false },
        },
      }),
    )
    const unknownOptionsPayload = (await unknownOptions.json()) as {
      errors?: ReadonlyArray<{ message: string }>
    }
    expect(unknownOptionsPayload.errors?.[0]?.message).toMatch(/autoMerge/)

    const unknownField = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!) {
          workItems(repositoryId: $repositoryId) { autoMergeOverride }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )
    const unknownFieldPayload = (await unknownField.json()) as {
      errors?: ReadonlyArray<{ message: string }>
    }
    expect(unknownFieldPayload.errors?.[0]?.message).toMatch(
      /autoMergeOverride/,
    )
  })

  test("implementWith forwards a concrete Merge Policy pin", async () => {
    const profiled = {
      ...workItem,
      executionProfile: {
        agentBackend: "opencode",
        build: { model: "build-model", thinkingLevel: null },
        review: { kind: "same_as_build" as const },
      },
      mergeMode: "ordinary" as const,
      autoMergeOverride: true,
      pauseBeforeStep: "commit",
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        implementWith: (_repositoryId, _issueNumber, _profile, options) => {
          expect(options).toEqual({
            mergePolicy: "classify",
            implementLocally: true,
          })
          return Effect.succeed([profiled])
        },
      },
    )
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation ImplementWith(
          $repositoryId: ID!
          $nativeId: String!
          $profile: ExplicitWorkItemExecutionProfileInput!
          $options: ImplementWithOptionsInput
        ) {
          implementWith(
            repositoryId: $repositoryId
            nativeId: $nativeId
            profile: $profile
            options: $options
          ) {
            mergePolicy
            mergeMode
            pauseBeforeStep
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
          profile: {
            agentBackendId: "opencode",
            buildModel: "build-model",
            reviewSameAsBuild: true,
          },
          options: { mergePolicy: "CLASSIFY", implementLocally: true },
        },
      }),
    )
    expect(await response.json()).toEqual({
      data: {
        implementWith: [
          {
            mergePolicy: "CLASSIFY",
            mergeMode: "ORDINARY",
            pauseBeforeStep: "COMMIT",
          },
        ],
      },
    })
  })

  test("implementWith projects an always pin as Merge Mode Always", async () => {
    const profiled = {
      ...workItem,
      executionProfile: {
        agentBackend: "opencode",
        build: { model: "build-model", thinkingLevel: null },
        review: { kind: "same_as_build" as const },
      },
      mergeMode: "always" as const,
      autoMergeOverride: null,
      pauseBeforeStep: null,
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        implementWith: (_repositoryId, _issueNumber, _profile, options) => {
          expect(options).toEqual({
            mergePolicy: "always",
            implementLocally: false,
          })
          return Effect.succeed([profiled])
        },
      },
    )
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation ImplementWith(
          $repositoryId: ID!
          $nativeId: String!
          $profile: ExplicitWorkItemExecutionProfileInput!
          $options: ImplementWithOptionsInput
        ) {
          implementWith(
            repositoryId: $repositoryId
            nativeId: $nativeId
            profile: $profile
            options: $options
          ) {
            mergePolicy
            mergeMode
            pauseBeforeStep
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
          profile: {
            agentBackendId: "opencode",
            buildModel: "build-model",
            reviewSameAsBuild: true,
          },
          options: { mergePolicy: "ALWAYS", implementLocally: false },
        },
      }),
    )
    expect(await response.json()).toEqual({
      data: {
        implementWith: [
          {
            mergePolicy: "ALWAYS",
            mergeMode: "ALWAYS",
            pauseBeforeStep: null,
          },
        ],
      },
    })
  })

  test("implementWith projects an off pin without a pause target", async () => {
    const profiled = {
      ...workItem,
      executionProfile: {
        agentBackend: "opencode",
        build: { model: "build-model", thinkingLevel: null },
        review: { kind: "same_as_build" as const },
      },
      mergeMode: "ordinary" as const,
      autoMergeOverride: false,
      pauseBeforeStep: null,
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        implementWith: (_repositoryId, _issueNumber, _profile, options) => {
          expect(options).toEqual({
            mergePolicy: "off",
            implementLocally: false,
          })
          return Effect.succeed([profiled])
        },
      },
    )
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation ImplementWith(
          $repositoryId: ID!
          $nativeId: String!
          $profile: ExplicitWorkItemExecutionProfileInput!
          $options: ImplementWithOptionsInput
        ) {
          implementWith(
            repositoryId: $repositoryId
            nativeId: $nativeId
            profile: $profile
            options: $options
          ) {
            mergePolicy
            mergeMode
            pauseBeforeStep
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
          profile: {
            agentBackendId: "opencode",
            buildModel: "build-model",
            reviewSameAsBuild: true,
          },
          options: { mergePolicy: "OFF", implementLocally: false },
        },
      }),
    )
    expect(await response.json()).toEqual({
      data: {
        implementWith: [
          {
            mergePolicy: "OFF",
            mergeMode: "ORDINARY",
            pauseBeforeStep: null,
          },
        ],
      },
    })
  })

  test("implementNow still omits an execution profile", async () => {
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        implementNow: () =>
          Effect.succeed({ ...workItem, executionProfile: null }),
      },
    )
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation ImplementNow($repositoryId: ID!, $nativeId: String!) {
          implementNow(repositoryId: $repositoryId, nativeId: $nativeId) {
            id
            executionProfile { buildModel }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )
    expect(await response.json()).toEqual({
      data: {
        implementNow: {
          id: workItem.id,
          executionProfile: null,
        },
      },
    })
  })

  test("surfaces Implement With validation errors", async () => {
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        implementWith: () =>
          Effect.fail(
            new InvalidExecutionProfileError({
              message:
                "Implement With requires a review Agent Model unless Same as build is selected",
              field: "reviewModel",
            }),
          ),
      },
    )
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation ImplementWith(
          $repositoryId: ID!
          $nativeId: String!
          $profile: ExplicitWorkItemExecutionProfileInput!
        ) {
          implementWith(
            repositoryId: $repositoryId
            nativeId: $nativeId
            profile: $profile
          ) {
            id
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
          profile: {
            agentBackendId: "opencode",
            buildModel: "build-model",
            reviewSameAsBuild: false,
          },
        },
      }),
    )
    expect(await response.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          message:
            "Implement With requires a review Agent Model unless Same as build is selected",
          extensions: expect.objectContaining({
            code: "INVALID_EXECUTION_PROFILE",
            field: "reviewModel",
          }),
        }),
      ],
    })
  })

  test("repositoryModelPrefs returns backend-scoped Repository prefs without mutating settings", async () => {
    const prefsCalls: Array<{ repositoryId: string; backendId: string }> = []
    await runtime.dispose()
    runtime = makeRuntime({
      getRepositoryBackendModelPrefs: (repositoryId, backendId) => {
        prefsCalls.push({ repositoryId, backendId })
        return Effect.succeed({
          defaultModel: "grok-code",
          defaultThinkingLevel: "high",
          reviewModel: null,
          reviewThinkingLevel: null,
        })
      },
    })
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query RepositoryModelPrefs($repositoryId: ID!, $backendId: String!) {
          repositoryModelPrefs(repositoryId: $repositoryId, backendId: $backendId) {
            defaultModel
            defaultThinkingLevel
            reviewModel
            reviewThinkingLevel
          }
        }`,
        variables: {
          repositoryId: repository.id,
          backendId: "grok",
        },
      }),
    )
    expect(await response.json()).toEqual({
      data: {
        repositoryModelPrefs: {
          defaultModel: "grok-code",
          defaultThinkingLevel: "high",
          reviewModel: null,
          reviewThinkingLevel: null,
        },
      },
    })
    expect(prefsCalls).toEqual([
      { repositoryId: repository.id, backendId: "grok" },
    ])
  })

  test("pauses and unpauses a repository", async () => {
    await runtime.dispose()
    runtime = makeRuntime({
      pauseRepository: (repositoryId) =>
        Effect.succeed({
          ...repository,
          id: repositoryId,
          paused: true,
        }),
      unpauseRepository: (repositoryId) =>
        Effect.succeed({
          ...repository,
          id: repositoryId,
          paused: false,
        }),
    })

    const api = createGraphqlApi(runtime)
    const paused = await api.fetch(
      graphqlRequest({
        query: `mutation PauseRepository($repositoryId: ID!) {
          pauseRepository(repositoryId: $repositoryId) {
            id
            paused
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )
    expect(await paused.json()).toEqual({
      data: {
        pauseRepository: {
          id: repository.id,
          paused: true,
        },
      },
    })

    const unpaused = await api.fetch(
      graphqlRequest({
        query: `mutation UnpauseRepository($repositoryId: ID!) {
          unpauseRepository(repositoryId: $repositoryId) {
            id
            paused
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )
    expect(await unpaused.json()).toEqual({
      data: {
        unpauseRepository: {
          id: repository.id,
          paused: false,
        },
      },
    })
  })

  test("lists models from Active Agent Backend status", async () => {
    let statusCount = 0
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {},
      {
        getBackendStatus: () =>
          Effect.sync(() => {
            statusCount += 1
            return readyRuntimeStatus()
          }),
      },
    )

    const api = createGraphqlApi(runtime)
    const first = await api.fetch(
      graphqlRequest({
        query: `query { models { id thinkingLevels } }`,
      }),
    )
    const second = await api.fetch(
      graphqlRequest({
        query: `query { models { id thinkingLevels } }`,
      }),
    )

    expect(await first.json()).toEqual({
      data: {
        models: [
          {
            id: "opencode/deepseek-v4-flash-free",
            thinkingLevels: ["high", "max"],
          },
          {
            id: "anthropic/claude-sonnet-4-5",
            thinkingLevels: ["low", "medium", "high", "max"],
          },
        ],
      },
    })
    expect(await second.json()).toEqual({
      data: {
        models: [
          {
            id: "opencode/deepseek-v4-flash-free",
            thinkingLevels: ["high", "max"],
          },
          {
            id: "anthropic/claude-sonnet-4-5",
            thinkingLevels: ["low", "medium", "high", "max"],
          },
        ],
      },
    })
    expect(statusCount).toBe(2)
  })

  test("lists issues for a repository", async () => {
    let requestedRepositoryId: string | undefined
    await runtime.dispose()
    runtime = makeRuntime({
      listIssues: (repositoryId) => {
        requestedRepositoryId = repositoryId
        return Effect.succeed([issue])
      },
    })

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query ListIssues($repositoryId: ID!) {
          issues(repositoryId: $repositoryId) {
            id repositoryId issueNumber issueTracker nativeId displayId
            title body url state githubCreatedAt
            issueAuthor
            parent { issueNumber issueUrl nativeId displayId }
            hasChildren
            blockedBy { issueNumber issueUrl nativeId displayId }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: {
        issues: [
          {
            id: issue.id,
            repositoryId: issue.repositoryId,
            issueNumber: issue.issueNumber,
            issueTracker: issue.issueTracker,
            nativeId: issue.nativeId,
            displayId: issue.displayId,
            title: issue.title,
            body: issue.body,
            url: issue.url,
            state: issue.state,
            githubCreatedAt: issue.githubCreatedAt.toISOString(),
            issueAuthor: issue.issueAuthor,
            parent: issue.parent,
            hasChildren: issue.hasChildren,
            blockedBy: issue.blockedBy,
          },
        ],
      },
    })
    expect(requestedRepositoryId).toBe(repository.id)
  })

  test("exposes source-scoped Issue identity distinct from issueNumber", async () => {
    const linearShaped = {
      ...issue,
      issueTracker: "github" as const,
      nativeId: "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
      displayId: "ENG-123",
    }
    await runtime.dispose()
    runtime = makeRuntime({
      listIssues: () => Effect.succeed([linearShaped]),
    })

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query ListIssues($repositoryId: ID!) {
          issues(repositoryId: $repositoryId) {
            issueNumber issueTracker nativeId displayId
            blockedBy { issueNumber nativeId displayId }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        issues: [
          {
            issueNumber: 42,
            issueTracker: "github",
            nativeId: "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
            displayId: "ENG-123",
            blockedBy: [
              {
                issueNumber: 17,
                nativeId: "17",
                displayId: "17",
              },
            ],
          },
        ],
      },
    })
  })

  test("groups child work by actionability and preserves GitHub order", async () => {
    const makeIssue = (
      issueNumber: number,
      overrides: Partial<typeof issue> = {},
    ) => ({
      ...issue,
      id: `issue-${issueNumber}`,
      issueNumber,
      nativeId: String(issueNumber),
      displayId: String(issueNumber),
      title: `Issue ${issueNumber}`,
      url: `https://github.com/acme/widgets/issues/${issueNumber}`,
      blockedBy: [],
      ...overrides,
    })
    const parent = makeIssue(10, { hasChildren: true })
    const backlogParent = {
      ...makeIssue(5, { hasChildren: true }),
      isBacklog: true as const,
    }
    const parentWithOnlyBacklogChild = makeIssue(7, { hasChildren: true })
    const parentReference = {
      issueNumber: 10,
      issueUrl: parent.url,
      nativeId: "10",
      displayId: "10",
    }
    await runtime.dispose()
    runtime = makeRuntime({
      listIssues: () =>
        Effect.succeed([
          makeIssue(20, { hasChildren: true }),
          makeIssue(12, {
            parent: parentReference,
            parentPosition: 0,
            state: "CLOSED",
          }),
          makeIssue(3),
          backlogParent,
          makeIssue(6, {
            parent: {
              issueNumber: backlogParent.issueNumber,
              issueUrl: backlogParent.url,
              nativeId: backlogParent.nativeId,
              displayId: backlogParent.displayId,
            },
          }),
          parentWithOnlyBacklogChild,
          {
            ...makeIssue(8, {
              parent: {
                issueNumber: parentWithOnlyBacklogChild.issueNumber,
                issueUrl: parentWithOnlyBacklogChild.url,
                nativeId: parentWithOnlyBacklogChild.nativeId,
                displayId: parentWithOnlyBacklogChild.displayId,
              },
            }),
            isBacklog: true,
          },
          parent,
          makeIssue(11, { parent: parentReference, parentPosition: 3 }),
          {
            ...makeIssue(15, { parent: parentReference, parentPosition: 4 }),
            isBacklog: true,
          },
          makeIssue(13, {
            parent: parentReference,
            parentPosition: 1,
            blockedBy: issue.blockedBy,
          }),
          makeIssue(14, { parent: parentReference, parentPosition: 2 }),
        ]),
    })

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query ListIssues($repositoryId: ID!) {
          issues(repositoryId: $repositoryId) {
            issueNumber hasChildren
            parent { issueNumber }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        issues: [
          { issueNumber: 10, hasChildren: true, parent: null },
          {
            issueNumber: 14,
            hasChildren: false,
            parent: { issueNumber: 10 },
          },
          {
            issueNumber: 11,
            hasChildren: false,
            parent: { issueNumber: 10 },
          },
          {
            issueNumber: 13,
            hasChildren: false,
            parent: { issueNumber: 10 },
          },
          {
            issueNumber: 12,
            hasChildren: false,
            parent: { issueNumber: 10 },
          },
          { issueNumber: 7, hasChildren: true, parent: null },
          { issueNumber: 6, hasChildren: false, parent: { issueNumber: 5 } },
          { issueNumber: 3, hasChildren: false, parent: null },
        ],
      },
    })
  })

  test("projects a Linear parent with only closed children but offers no intake candidates", async () => {
    const parent = {
      ...issue,
      issueNumber: 1,
      issueTracker: "linear" as const,
      nativeId: "parent-id",
      displayId: "ENG-1",
      url: "https://linear.app/acme/issue/ENG-1",
      state: "OPEN" as const,
      hasChildren: true,
      parent: null,
    }
    const child = {
      ...parent,
      id: "issue-2",
      issueNumber: 2,
      nativeId: "child-id",
      displayId: "ENG-2",
      url: "https://linear.app/acme/issue/ENG-2",
      state: "CLOSED" as const,
      hasChildren: false,
      parent: {
        issueNumber: parent.issueNumber,
        issueUrl: parent.url,
        nativeId: parent.nativeId,
        displayId: parent.displayId,
      },
    }
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([
          makeRepositoryRecord({
            ...repository,
            issueTracker: "linear",
            linearProjectId: "proj-1",
          }),
        ]),
        listIssues: () => Effect.succeed([child, parent]),
      },
      {},
      {},
      { listWorkItemsForRepository: () => Effect.succeed([]) },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query($id: ID!) {
          issues(repositoryId: $id) {
            displayId state hasChildren parent { displayId }
          }
          intakeCandidates(repositoryId: $id) { candidates { nativeId } }
        }`,
        variables: { id: repository.id },
      }),
    )
    expect(await response.json()).toEqual({
      data: {
        issues: [
          {
            displayId: "ENG-1",
            state: "OPEN",
            hasChildren: true,
            parent: null,
          },
          {
            displayId: "ENG-2",
            state: "CLOSED",
            hasChildren: false,
            parent: { displayId: "ENG-1" },
          },
        ],
        intakeCandidates: { candidates: [] },
      },
    })
  })

  test("accepts batched issue queries", async () => {
    await runtime.dispose()
    runtime = makeRuntime({ listIssues: () => Effect.succeed([issue]) })

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest([
        {
          query: `query First($repositoryId: ID!) {
            issues(repositoryId: $repositoryId) { id }
          }`,
          variables: { repositoryId: repository.id },
        },
        {
          query: `query Second($repositoryId: ID!) {
            issues(repositoryId: $repositoryId) { issueNumber }
          }`,
          variables: { repositoryId: repository.id },
        },
      ]),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual([
      { data: { issues: [{ id: issue.id }] } },
      {
        data: {
          issues: [{ issueNumber: issue.issueNumber }],
        },
      },
    ])
  })

  test("lists Work Items with serialized lifecycle progress", async () => {
    let receivedArgs: readonly [string, string] | undefined
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: (repositoryId, issueNumber) => {
          receivedArgs = [repositoryId, issueNumber]
          return Effect.succeed([workItem])
        },
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            id state stateLabel status statusLabel statusMessage paused canRetry isTerminal
            stateReadyAt createdAt updatedAt
            lifecycleLabels { phase label status durationMs }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            id: workItem.id,
            state: "CREATE_WORKTREE",
            stateLabel: "Create worktree",
            status: "RUNNING",
            statusLabel: "Running",
            statusMessage: null,
            paused: false,
            canRetry: false,
            isTerminal: false,
            stateReadyAt: "2026-07-14T08:00:00.000Z",
            createdAt: "2026-07-14T08:00:00.000Z",
            updatedAt: "2026-07-14T08:00:01.000Z",
            lifecycleLabels: [
              {
                phase: "CREATE_WORKTREE",
                label: "Create worktree: Running",
                status: "RUNNING",
                durationMs: 250,
              },
            ],
          },
        ],
      },
    })
    expect(receivedArgs).toEqual([repository.id, issue.nativeId])
  })

  test("serializes local_cleanup as a lifecycle phase", async () => {
    const baseRun = workItem.stepRuns[0]!
    const cleanedUp = {
      ...workItem,
      state: "complete",
      stepRuns: [
        { ...baseRun, step: "merge_pr", status: "succeeded" },
        { ...baseRun, step: "local_cleanup", status: "succeeded" },
      ],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([cleanedUp]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            state lifecycleLabels { phase label status }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            state: "COMPLETE",
            lifecycleLabels: [
              {
                phase: "MERGE_PR",
                label: "Merge PR: Merged",
                status: "SUCCEEDED",
              },
              {
                phase: "LOCAL_CLEANUP",
                label: "Local cleanup: Succeeded",
                status: "SUCCEEDED",
              },
            ],
          },
        ],
      },
    })
  })

  test("projects repeated status-check runs as one lifecycle phase", async () => {
    const baseRun = workItem.stepRuns[0]!
    const polling = {
      ...workItem,
      state: "watch_pr_status_checks",
      stepRuns: [
        { ...baseRun, step: "implement", status: "succeeded" },
        { ...baseRun, step: "review", status: "failed" },
        { ...baseRun, step: "review", status: "succeeded" },
        {
          ...baseRun,
          step: "resolve_pr_merge_conflict",
          status: "succeeded",
        },
        { ...baseRun, step: "watch_pr_status_checks", status: "succeeded" },
        {
          ...baseRun,
          step: "investigate_pr_status_checks",
          status: "succeeded",
        },
        { ...baseRun, step: "watch_pr_status_checks", status: "queued" },
      ],
    } as WorkItemRecord
    const needsHuman = {
      ...polling,
      id: makeWorkItemId(),
      state: "needs_human",
      failureMessage: "The pull request was closed",
      stepRuns: [
        {
          ...baseRun,
          step: "investigate_pr_status_checks",
          status: "succeeded",
        },
      ],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([polling, needsHuman]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            stateLabel status statusLabel statusMessage canRetry isTerminal
            lifecycleLabels { phase label status }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            stateLabel: "Status checks",
            status: "QUEUED",
            statusLabel: "Queued",
            statusMessage: null,
            canRetry: false,
            isTerminal: false,
            lifecycleLabels: [
              {
                phase: "IMPLEMENT",
                label: "Build: Succeeded",
                status: "SUCCEEDED",
              },
              {
                phase: "REVIEW",
                label: "Review: Succeeded",
                status: "SUCCEEDED",
              },
              {
                phase: "RESOLVE_PR_MERGE_CONFLICT",
                label: "Resolve PR merge conflict: Succeeded",
                status: "SUCCEEDED",
              },
              {
                phase: "GITHUB_STATUS_CHECKS",
                label: "Status checks: Queued",
                status: "QUEUED",
              },
            ],
          },
          {
            stateLabel: "Needs human",
            status: "NEEDS_HUMAN",
            statusLabel: "Needs human",
            statusMessage: "The pull request was closed",
            canRetry: true,
            isTerminal: true,
            lifecycleLabels: [
              {
                phase: "GITHUB_STATUS_CHECKS",
                label: "Addressing status check findings: Needs human",
                status: "NEEDS_HUMAN",
              },
            ],
          },
        ],
      },
    })
  })

  test("labels investigating status-check activity Addressing status check findings", async () => {
    const baseRun = workItem.stepRuns[0]!
    const investigating = {
      ...workItem,
      state: "investigate_pr_status_checks",
      stepRuns: [
        { ...baseRun, step: "implement", status: "succeeded" },
        { ...baseRun, step: "review", status: "succeeded" },
        {
          ...baseRun,
          step: "watch_pr_status_checks",
          status: "succeeded",
        },
        {
          ...baseRun,
          step: "investigate_pr_status_checks",
          status: "running",
          finishedAt: null,
        },
      ],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([investigating]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            state stateLabel status statusLabel
            lifecycleLabels { phase label status }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            state: "INVESTIGATE_PR_STATUS_CHECKS",
            stateLabel: "Addressing status check findings",
            status: "RUNNING",
            statusLabel: "Running",
            lifecycleLabels: [
              {
                phase: "IMPLEMENT",
                label: "Build: Succeeded",
                status: "SUCCEEDED",
              },
              {
                phase: "REVIEW",
                label: "Review: Succeeded",
                status: "SUCCEEDED",
              },
              {
                phase: "GITHUB_STATUS_CHECKS",
                label: "Addressing status check findings: Running",
                status: "RUNNING",
              },
            ],
          },
        ],
      },
    })
  })

  test("projects paused Implement Locally work item as Needs human review", async () => {
    const baseRun = workItem.stepRuns[0]!
    const pausedAtCommit = {
      ...workItem,
      state: "commit",
      paused: true,
      pauseBeforeStep: "commit",
      stepRuns: [
        { ...baseRun, step: "create_worktree", status: "succeeded" },
        { ...baseRun, step: "install_dependencies", status: "succeeded" },
        { ...baseRun, step: "implement", status: "succeeded" },
        { ...baseRun, step: "pre_commit", status: "succeeded" },
        { ...baseRun, step: "review", status: "succeeded" },
      ],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([pausedAtCommit]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            state stateLabel status statusLabel paused isTerminal
            lifecycleLabels { phase label status }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            state: "COMMIT",
            stateLabel: "Commit",
            status: "NEEDS_HUMAN_REVIEW",
            statusLabel: "Needs human review",
            paused: true,
            isTerminal: false,
            lifecycleLabels: [
              {
                phase: "CREATE_WORKTREE",
                label: "Create worktree: Succeeded",
                status: "SUCCEEDED",
              },
              {
                phase: "INSTALL_DEPENDENCIES",
                label: "Install dependencies: Succeeded",
                status: "SUCCEEDED",
              },
              {
                phase: "IMPLEMENT",
                label: "Build: Succeeded",
                status: "SUCCEEDED",
              },
              {
                phase: "PRE_COMMIT",
                label: "Pre commit: Succeeded",
                status: "SUCCEEDED",
              },
              {
                phase: "REVIEW",
                label: "Review: Succeeded",
                status: "SUCCEEDED",
              },
            ],
          },
        ],
      },
    })
  })

  test("projects operator-paused unfinished work item as Needs human review", async () => {
    const baseRun = workItem.stepRuns[0]!
    const operatorPaused = {
      ...workItem,
      state: "implement",
      paused: true,
      pauseBeforeStep: null,
      stepRuns: [
        { ...baseRun, step: "create_worktree", status: "succeeded" },
        { ...baseRun, step: "install_dependencies", status: "succeeded" },
        { ...baseRun, step: "implement", status: "succeeded" },
      ],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([operatorPaused]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            state status statusLabel paused isTerminal
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            state: "IMPLEMENT",
            status: "NEEDS_HUMAN_REVIEW",
            statusLabel: "Needs human review",
            paused: true,
            isTerminal: false,
          },
        ],
      },
    })
  })

  test("projects paused unfinished work item with a running Step Run as Draining", async () => {
    const baseRun = workItem.stepRuns[0]!
    const draining = {
      ...workItem,
      state: "implement",
      paused: true,
      pauseBeforeStep: null,
      stepRuns: [
        { ...baseRun, step: "create_worktree", status: "succeeded" },
        { ...baseRun, step: "install_dependencies", status: "succeeded" },
        {
          ...baseRun,
          step: "implement",
          status: "running",
          finishedAt: null,
        },
      ],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([draining]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            state status statusLabel paused isTerminal canRetry hasActiveStepRun
            lifecycleLabels { phase label status }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            state: "IMPLEMENT",
            status: "NEEDS_HUMAN_REVIEW",
            statusLabel: "Draining",
            paused: true,
            isTerminal: false,
            canRetry: false,
            hasActiveStepRun: true,
            lifecycleLabels: [
              {
                phase: "CREATE_WORKTREE",
                label: "Create worktree: Succeeded",
                status: "SUCCEEDED",
              },
              {
                phase: "INSTALL_DEPENDENCIES",
                label: "Install dependencies: Succeeded",
                status: "SUCCEEDED",
              },
              {
                phase: "IMPLEMENT",
                label: "Build: Running",
                status: "RUNNING",
              },
            ],
          },
        ],
      },
    })
  })

  test("projects paused Implement Locally work item with a running Step Run as Draining", async () => {
    const baseRun = workItem.stepRuns[0]!
    const drainingLocally = {
      ...workItem,
      state: "review",
      paused: true,
      pauseBeforeStep: "commit",
      stepRuns: [
        { ...baseRun, step: "create_worktree", status: "succeeded" },
        { ...baseRun, step: "install_dependencies", status: "succeeded" },
        { ...baseRun, step: "implement", status: "succeeded" },
        { ...baseRun, step: "pre_commit", status: "succeeded" },
        {
          ...baseRun,
          step: "review",
          status: "running",
          finishedAt: null,
        },
      ],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([drainingLocally]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            state status statusLabel paused isTerminal
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            state: "REVIEW",
            status: "NEEDS_HUMAN_REVIEW",
            statusLabel: "Draining",
            paused: true,
            isTerminal: false,
          },
        ],
      },
    })
  })

  test("projects paused closed-Issue stop with a running Step Run as Draining", async () => {
    const baseRun = workItem.stepRuns[0]!
    const reason =
      "Issue #42 is closed or no longer present while pull request #101 is still open. Reopen the issue if you want to continue, then Start job."
    const drainingClosedIssue = {
      ...workItem,
      state: "watch_pr_status_checks",
      paused: true,
      pauseBeforeStep: null,
      pullRequestNumber: 101,
      failureCode: null,
      failureMessage: reason,
      holdsWorkerSlot: true,
      stepRuns: [
        { ...baseRun, step: "create_worktree", status: "succeeded" },
        {
          ...baseRun,
          step: "watch_pr_status_checks",
          status: "running",
          finishedAt: null,
          reasonCode: "issue_closed_while_pr_open",
          reasonMessage: reason,
        },
      ],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([drainingClosedIssue]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            state status statusLabel statusMessage paused isTerminal canRetry
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            state: "WATCH_PR_STATUS_CHECKS",
            status: "NEEDS_HUMAN_REVIEW",
            statusLabel: "Draining",
            statusMessage: reason,
            paused: true,
            isTerminal: false,
            canRetry: false,
          },
        ],
      },
    })
  })

  test("projects paused closed-Issue + open-PR stop as Needs human review with reason, not Succeeded", async () => {
    const baseRun = workItem.stepRuns[0]!
    const reason =
      "Issue #42 is closed or no longer present while pull request #101 is still open. Reopen the issue if you want to continue, then Start job."
    const pausedClosedIssue = {
      ...workItem,
      state: "watch_pr_status_checks",
      paused: true,
      pauseBeforeStep: null,
      pullRequestNumber: 101,
      failureCode: null,
      failureMessage: reason,
      holdsWorkerSlot: false,
      stepRuns: [
        { ...baseRun, step: "create_worktree", status: "succeeded" },
        {
          ...baseRun,
          step: "watch_pr_status_checks",
          status: "succeeded",
          reasonCode: "issue_closed_while_pr_open",
          reasonMessage: reason,
        },
      ],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([pausedClosedIssue]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            state stateLabel status statusLabel statusMessage paused isTerminal canRetry
            lifecycleLabels { phase label status }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            state: "WATCH_PR_STATUS_CHECKS",
            stateLabel: "Status checks",
            status: "NEEDS_HUMAN_REVIEW",
            statusLabel: "Needs human review",
            statusMessage: reason,
            paused: true,
            isTerminal: false,
            canRetry: false,
            lifecycleLabels: [
              {
                phase: "CREATE_WORKTREE",
                label: "Create worktree: Succeeded",
                status: "SUCCEEDED",
              },
              {
                phase: "GITHUB_STATUS_CHECKS",
                label: "Status checks: Succeeded",
                status: "SUCCEEDED",
              },
            ],
          },
        ],
      },
    })
  })

  test("projects paused closed-Issue + closed-unmerged PR stop as Needs human review with reason, not Succeeded", async () => {
    const baseRun = workItem.stepRuns[0]!
    const reason =
      "Issue #42 is closed or no longer present and pull request #101 was closed without merge. Start job after reopening if you want to continue, or Abandon or Reset."
    const pausedClosedUnmerged = {
      ...workItem,
      state: "investigate_pr_status_checks",
      paused: true,
      pauseBeforeStep: null,
      pullRequestNumber: 101,
      failureCode: null,
      failureMessage: reason,
      holdsWorkerSlot: false,
      stepRuns: [
        { ...baseRun, step: "create_worktree", status: "succeeded" },
        {
          ...baseRun,
          step: "investigate_pr_status_checks",
          status: "succeeded",
          reasonCode: "issue_closed_pr_closed_unmerged",
          reasonMessage: reason,
        },
      ],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([pausedClosedUnmerged]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            state stateLabel status statusLabel statusMessage paused isTerminal canRetry
            lifecycleLabels { phase label status }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            state: "INVESTIGATE_PR_STATUS_CHECKS",
            stateLabel: "Addressing status check findings",
            status: "NEEDS_HUMAN_REVIEW",
            statusLabel: "Needs human review",
            statusMessage: reason,
            paused: true,
            isTerminal: false,
            canRetry: false,
            lifecycleLabels: [
              {
                phase: "CREATE_WORKTREE",
                label: "Create worktree: Succeeded",
                status: "SUCCEEDED",
              },
              {
                phase: "GITHUB_STATUS_CHECKS",
                label: "Addressing status check findings: Succeeded",
                status: "SUCCEEDED",
              },
            ],
          },
        ],
      },
    })
  })

  test("keeps terminal Needs human distinct from paused Needs human review", async () => {
    const baseRun = workItem.stepRuns[0]!
    const needsHuman = {
      ...workItem,
      state: "needs_human",
      paused: false,
      failureMessage: "Human must approve merge",
      stepRuns: [
        {
          ...baseRun,
          step: "decide_pr_merge",
          status: "succeeded",
        },
      ],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([needsHuman]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            state status statusLabel statusMessage paused isTerminal canResume canRetry
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            state: "NEEDS_HUMAN",
            status: "NEEDS_HUMAN",
            statusLabel: "Needs human",
            statusMessage: "Human must approve merge",
            paused: false,
            isTerminal: true,
            canResume: true,
            canRetry: false,
          },
        ],
      },
    })
  })

  test("projects running Step Run waiting for OpenCode session as Queued", async () => {
    const baseRun = workItem.stepRuns[0]!
    const waiting = {
      ...workItem,
      state: "implement",
      stepRuns: [
        {
          ...baseRun,
          step: "implement",
          status: "running",
          reasonCode: STEP_RUN_REASON.waitingForAgentTurn,
          reasonMessage: WAITING_FOR_AGENT_TURN_MESSAGE,
        },
      ],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([waiting]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            stateLabel status statusLabel statusMessage
            lifecycleLabels { phase label status }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            stateLabel: "Build",
            status: "QUEUED",
            statusLabel: "Queued",
            statusMessage: WAITING_FOR_AGENT_TURN_MESSAGE,
            lifecycleLabels: [
              {
                phase: "IMPLEMENT",
                label: "Build: Queued",
                status: "QUEUED",
              },
            ],
          },
        ],
      },
    })
  })

  test("projects running Review Step Run as Review: reviewing", async () => {
    const baseRun = workItem.stepRuns[0]!
    const reviewing = {
      ...workItem,
      state: "review",
      stepRuns: [
        {
          ...baseRun,
          step: "review",
          status: "running",
          reasonCode: STEP_RUN_REASON.reviewReviewing,
          reasonMessage: "reviewing",
        },
      ],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([reviewing]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            stateLabel status statusLabel statusMessage
            lifecycleLabels { phase label status }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            stateLabel: "Review",
            status: "RUNNING",
            statusLabel: "Running",
            statusMessage: null,
            lifecycleLabels: [
              {
                phase: "REVIEW",
                label: "Review: reviewing",
                status: "RUNNING",
              },
            ],
          },
        ],
      },
    })
  })

  test("projects running Review Step Run as Review: applying findings", async () => {
    const baseRun = workItem.stepRuns[0]!
    const applying = {
      ...workItem,
      state: "review",
      stepRuns: [
        {
          ...baseRun,
          step: "review",
          status: "running",
          reasonCode: STEP_RUN_REASON.reviewApplyingFindings,
          reasonMessage: "applying findings",
        },
      ],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([applying]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            stateLabel status statusLabel statusMessage
            lifecycleLabels { phase label status }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            stateLabel: "Review",
            status: "RUNNING",
            statusLabel: "Running",
            statusMessage: null,
            lifecycleLabels: [
              {
                phase: "REVIEW",
                label: "Review: applying findings",
                status: "RUNNING",
              },
            ],
          },
        ],
      },
    })
  })

  test("projects running Review Step Run as Review: pre-commit", async () => {
    const baseRun = workItem.stepRuns[0]!
    const preCommitPhase = {
      ...workItem,
      state: "review",
      stepRuns: [
        {
          ...baseRun,
          step: "review",
          status: "running",
          reasonCode: STEP_RUN_REASON.reviewPreCommit,
          reasonMessage: "pre-commit",
        },
      ],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([preCommitPhase]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            stateLabel status statusLabel statusMessage
            lifecycleLabels { phase label status }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            stateLabel: "Review",
            status: "RUNNING",
            statusLabel: "Running",
            statusMessage: null,
            lifecycleLabels: [
              {
                phase: "REVIEW",
                label: "Review: pre-commit",
                status: "RUNNING",
              },
            ],
          },
        ],
      },
    })
  })

  test("projects running Review Step Run as Review: assessing rerun", async () => {
    const baseRun = workItem.stepRuns[0]!
    const assessing = {
      ...workItem,
      state: "review",
      stepRuns: [
        {
          ...baseRun,
          step: "review",
          status: "running",
          reasonCode: STEP_RUN_REASON.reviewAssessingRerun,
          reasonMessage: "assessing rerun",
        },
      ],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([assessing]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            stateLabel status statusLabel statusMessage
            lifecycleLabels { phase label status }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            stateLabel: "Review",
            status: "RUNNING",
            statusLabel: "Running",
            statusMessage: null,
            lifecycleLabels: [
              {
                phase: "REVIEW",
                label: "Review: assessing rerun",
                status: "RUNNING",
              },
            ],
          },
        ],
      },
    })
  })

  test("keeps non-echo Review statusMessage while Review phase reasonCode is set", async () => {
    const baseRun = workItem.stepRuns[0]!
    const operational = {
      ...workItem,
      state: "review",
      stepRuns: [
        {
          ...baseRun,
          step: "review",
          status: "running",
          reasonCode: STEP_RUN_REASON.reviewReviewing,
          reasonMessage: "waiting on model response",
        },
      ],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([operational]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            status statusMessage
            lifecycleLabels { phase label status }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            status: "RUNNING",
            statusMessage: "waiting on model response",
            lifecycleLabels: [
              {
                phase: "REVIEW",
                label: "Review: reviewing",
                status: "RUNNING",
              },
            ],
          },
        ],
      },
    })
  })

  test("exposes the latest Step Run cause chain as latestStepRunDetail", async () => {
    const baseRun = workItem.stepRuns[0]!
    const failedReview = {
      ...workItem,
      state: "review",
      stepRuns: [
        {
          ...baseRun,
          step: "review",
          status: "failed",
          reasonCode: STEP_RUN_REASON.handlerFailed,
          reasonMessage: "OpenCode failed to review the Work Item",
          reasonDetail: JSON.stringify({
            causeChain: [
              {
                name: "Error",
                code: "ENOENT",
                message: 'ENOENT: Executable not found in $PATH: "claude"',
              },
            ],
            code: "ENOENT",
          }),
        },
      ],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([failedReview]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            status
            statusMessage
            latestStepRunDetail {
              code
              causeChain { name code message }
            }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            status: "FAILED",
            statusMessage: "OpenCode failed to review the Work Item",
            latestStepRunDetail: {
              code: "ENOENT",
              causeChain: [
                {
                  name: "Error",
                  code: "ENOENT",
                  message: 'ENOENT: Executable not found in $PATH: "claude"',
                },
              ],
            },
          },
        ],
      },
    })
  })

  test("projects canRetry and latestStepRunReason for retryable, terminal, Needs Human, and missing detail", async () => {
    const retryableFailed = {
      ...workItem,
      id: "wi-retryable-failed",
      state: "implement",
      stepRuns: [
        {
          ...workItem.stepRuns[0]!,
          id: "srun-retryable-failed",
          workItemId: "wi-retryable-failed",
          step: "implement",
          status: "failed",
          finishedAt: new Date("2026-07-14T08:05:00.000Z"),
          reasonCode: STEP_RUN_REASON.handlerFailed,
          reasonMessage: "OpenCode failed to implement the Work Item issue",
          reasonDetail: JSON.stringify({
            causeChain: [
              {
                name: "Error",
                code: "ENOENT",
                message: 'ENOENT: Executable not found in $PATH: "claude"',
              },
            ],
            code: "ENOENT",
          }),
        },
      ],
    } as WorkItemRecord
    const terminalFailed = {
      ...workItem,
      id: "wi-terminal-failed",
      state: "failed",
      failureCode: "issue_not_open",
      failureMessage: "Issue is not open",
      stepRuns: [
        {
          ...workItem.stepRuns[0]!,
          id: "srun-terminal-failed",
          workItemId: "wi-terminal-failed",
          step: "close_issue",
          status: "failed",
          finishedAt: new Date("2026-07-14T08:05:00.000Z"),
          reasonCode: "issue_not_open",
          reasonMessage: "Issue is not open",
          reasonDetail: null,
        },
      ],
    } as WorkItemRecord
    const retryableNeedsHuman = {
      ...workItem,
      id: "wi-retryable-needs-human",
      state: "needs_human",
      failureCode: "needs_human",
      failureMessage: "Human must review findings",
      stepRuns: [
        {
          ...workItem.stepRuns[0]!,
          id: "srun-retryable-needs-human",
          workItemId: "wi-retryable-needs-human",
          step: "review",
          status: "succeeded",
          finishedAt: new Date("2026-07-14T08:05:00.000Z"),
          reasonCode: STEP_RUN_REASON.reviewAccepted,
          reasonMessage: "Human must review findings",
          reasonDetail: null,
        },
      ],
    } as WorkItemRecord
    const unavailableDetail = {
      ...workItem,
      id: "wi-unavailable-detail",
      state: "implement",
      stepRuns: [
        {
          ...workItem.stepRuns[0]!,
          id: "srun-unavailable-detail",
          workItemId: "wi-unavailable-detail",
          step: "implement",
          status: "interrupted",
          finishedAt: new Date("2026-07-14T08:05:00.000Z"),
          reasonCode: STEP_RUN_REASON.interrupted,
          reasonMessage:
            "Lifecycle Step was interrupted before an outcome could be established",
          reasonDetail: null,
        },
      ],
    } as WorkItemRecord

    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () =>
          Effect.succeed([
            retryableFailed,
            terminalFailed,
            retryableNeedsHuman,
            unavailableDetail,
          ]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            id
            state
            status
            canRetry
            isTerminal
            latestStepRunReason {
              code
              message
              detail {
                code
                causeChain { name code message }
              }
            }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            id: "wi-retryable-failed",
            state: "IMPLEMENT",
            status: "FAILED",
            canRetry: true,
            isTerminal: false,
            latestStepRunReason: {
              code: "handler_failed",
              message: "OpenCode failed to implement the Work Item issue",
              detail: {
                code: "ENOENT",
                causeChain: [
                  {
                    name: "Error",
                    code: "ENOENT",
                    message: 'ENOENT: Executable not found in $PATH: "claude"',
                  },
                ],
              },
            },
          },
          {
            id: "wi-terminal-failed",
            state: "FAILED",
            status: "FAILED",
            canRetry: false,
            isTerminal: true,
            latestStepRunReason: {
              code: "issue_not_open",
              message: "Issue is not open",
              detail: null,
            },
          },
          {
            id: "wi-retryable-needs-human",
            state: "NEEDS_HUMAN",
            status: "NEEDS_HUMAN",
            canRetry: true,
            isTerminal: true,
            latestStepRunReason: {
              code: "review_accepted",
              message: "Human must review findings",
              detail: null,
            },
          },
          {
            id: "wi-unavailable-detail",
            state: "IMPLEMENT",
            status: "INTERRUPTED",
            canRetry: true,
            isTerminal: false,
            latestStepRunReason: {
              code: "interrupted",
              message:
                "Lifecycle Step was interrupted before an outcome could be established",
              detail: null,
            },
          },
        ],
      },
    })
  })

  test("paused idle retryable Needs Human exposes canRetry for explicit Retry", async () => {
    const pausedRetryableNeedsHuman = {
      ...workItem,
      id: "wi-paused-retryable-needs-human",
      state: "needs_human",
      paused: true,
      holdsWorkerSlot: false,
      failureCode: "needs_human",
      failureMessage: "Human must review findings",
      stepRuns: [
        {
          ...workItem.stepRuns[0]!,
          id: "srun-paused-retryable-needs-human",
          workItemId: "wi-paused-retryable-needs-human",
          step: "review",
          status: "succeeded",
          finishedAt: new Date("2026-07-14T08:05:00.000Z"),
          reasonCode: STEP_RUN_REASON.reviewAccepted,
          reasonMessage: "Human must review findings",
          reasonDetail: null,
        },
      ],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () =>
          Effect.succeed([pausedRetryableNeedsHuman]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            id
            state
            status
            paused
            canRetry
            isTerminal
            hasActiveStepRun
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            id: "wi-paused-retryable-needs-human",
            state: "NEEDS_HUMAN",
            status: "NEEDS_HUMAN",
            paused: true,
            canRetry: true,
            isTerminal: true,
            hasActiveStepRun: false,
          },
        ],
      },
    })
  })

  test("keeps failed Review reasonMessage as statusMessage", async () => {
    const baseRun = workItem.stepRuns[0]!
    const failedReview = {
      ...workItem,
      state: "review",
      stepRuns: [
        {
          ...baseRun,
          step: "review",
          status: "failed",
          reasonCode: STEP_RUN_REASON.handlerFailed,
          reasonMessage: "OpenCode failed to review the Work Item",
        },
      ],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([failedReview]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            status statusMessage
            lifecycleLabels { phase label status }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            status: "FAILED",
            statusMessage: "OpenCode failed to review the Work Item",
            lifecycleLabels: [
              {
                phase: "REVIEW",
                label: "Review: Failed",
                status: "FAILED",
              },
            ],
          },
        ],
      },
    })
  })

  test("lists all Work Items for a repository", async () => {
    let receivedRepositoryId: string | undefined
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () => Effect.succeed([issue]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: (repositoryId) => {
          receivedRepositoryId = repositoryId
          return Effect.succeed([workItem])
        },
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!) {
          workItems(repositoryId: $repositoryId) {
            id issueNumber state
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            id: workItem.id,
            issueNumber: issue.issueNumber,
            state: "CREATE_WORKTREE",
          },
        ],
      },
    })
    expect(receivedRepositoryId).toBe(repository.id)
  })

  test("exposes Work Item PR number when recorded", async () => {
    const withPr = {
      ...workItem,
      pullRequestNumber: 212,
    } as WorkItemRecord
    const withoutPr = {
      ...workItem,
      id: makeWorkItemId(),
      pullRequestNumber: null,
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () => Effect.succeed([issue]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () => Effect.succeed([withPr, withoutPr]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!) {
          workItems(repositoryId: $repositoryId) {
            id pullRequestNumber
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            id: withPr.id,
            pullRequestNumber: 212,
          },
          {
            id: withoutPr.id,
            pullRequestNumber: null,
          },
        ],
      },
    })
  })

  test("shows Working Work Items after their Issues leave the Issue store", async () => {
    const needsHuman = {
      ...workItem,
      id: makeWorkItemId(),
      state: "needs_human" as const,
      stepRuns: [],
    }
    const retryableNeedsHuman = {
      ...needsHuman,
      id: makeWorkItemId(),
      stepRuns: [
        {
          ...workItem.stepRuns[0]!,
          step: "investigate_pr_status_checks" as const,
          status: "succeeded" as const,
          finishedAt: new Date("2026-07-14T08:00:02.000Z"),
        },
      ],
    }
    const retryableReviewNeedsHuman = {
      ...needsHuman,
      id: makeWorkItemId(),
      stepRuns: [
        {
          ...workItem.stepRuns[0]!,
          step: "review" as const,
          status: "succeeded" as const,
          finishedAt: new Date("2026-07-14T08:00:03.000Z"),
        },
      ],
    }
    const complete = {
      ...workItem,
      id: makeWorkItemId(),
      state: "complete" as const,
      stepRuns: [],
    }
    const implementing = {
      ...workItem,
      id: makeWorkItemId(),
      state: "implement" as const,
      stepRuns: [],
    }
    const retriableFailed = {
      ...workItem,
      id: makeWorkItemId(),
      state: "implement" as const,
      stepRuns: [
        {
          ...workItem.stepRuns[0]!,
          status: "failed" as const,
          finishedAt: new Date("2026-07-14T08:00:02.000Z"),
          reasonCode: "handler_failed",
          reasonMessage: "boom",
        },
      ],
    }
    const terminalFailed = {
      ...workItem,
      id: makeWorkItemId(),
      state: "failed" as const,
      stepRuns: [],
    }
    const recoverableTerminalFailed = {
      ...terminalFailed,
      id: makeWorkItemId(),
      failureCode: "pr_status_checks_unresolved",
    }
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () => Effect.succeed([]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () =>
          Effect.succeed([
            needsHuman,
            retryableNeedsHuman,
            retryableReviewNeedsHuman,
            complete,
            implementing,
            retriableFailed,
            terminalFailed,
            recoverableTerminalFailed,
          ]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $listKind: WorkItemsListKind) {
          workItems(repositoryId: $repositoryId, listKind: $listKind) {
            id state canRetry isTerminal
          }
        }`,
        variables: { repositoryId: repository.id, listKind: "WORKING" },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            id: needsHuman.id,
            state: "NEEDS_HUMAN",
            canRetry: false,
            isTerminal: true,
          },
          {
            id: retryableNeedsHuman.id,
            state: "NEEDS_HUMAN",
            canRetry: true,
            isTerminal: true,
          },
          {
            id: retryableReviewNeedsHuman.id,
            state: "NEEDS_HUMAN",
            canRetry: true,
            isTerminal: true,
          },
          {
            id: implementing.id,
            state: "IMPLEMENT",
            canRetry: false,
            isTerminal: false,
          },
          {
            id: retriableFailed.id,
            state: "IMPLEMENT",
            canRetry: true,
            isTerminal: false,
          },
          {
            id: recoverableTerminalFailed.id,
            state: "FAILED",
            canRetry: true,
            isTerminal: true,
          },
        ],
      },
    })
  })

  test("filters Completed Work Items to rolling last 24 hours without a fixed limit", async () => {
    const nowMs = Date.now()
    const hourMs = 60 * 60 * 1000
    const completedRecent = Array.from({ length: 18 }, (_, index) => {
      const readyAt = nowMs - index * 10 * 60 * 1000
      return {
        ...workItem,
        id: makeWorkItemId(),
        state: (index % 2 === 0 ? "complete" : "abandoned") as
          | "complete"
          | "abandoned",
        createdAt: new Date(readyAt - hourMs),
        updatedAt: new Date(readyAt),
        stateReadyAt: new Date(readyAt),
        stepRuns: [],
      }
    })
    const completedTooOld = {
      ...workItem,
      id: makeWorkItemId(),
      state: "complete" as const,
      createdAt: new Date(nowMs - 48 * hourMs),
      updatedAt: new Date(nowMs - 25 * hourMs),
      stateReadyAt: new Date(nowMs - 25 * hourMs),
      stepRuns: [],
    }
    const needsHuman = {
      ...workItem,
      id: makeWorkItemId(),
      state: "needs_human" as const,
      createdAt: new Date(nowMs - 1000),
      updatedAt: new Date(nowMs - 1000),
      stateReadyAt: new Date(nowMs - 1000),
      stepRuns: [],
    }
    const terminalFailed = {
      ...workItem,
      id: makeWorkItemId(),
      state: "failed" as const,
      createdAt: new Date(nowMs - 2000),
      updatedAt: new Date(nowMs - 2000),
      stateReadyAt: new Date(nowMs - 2000),
      stepRuns: [],
    }
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () => Effect.succeed([issue]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () =>
          Effect.succeed([
            ...completedRecent,
            completedTooOld,
            needsHuman,
            terminalFailed,
          ]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $listKind: WorkItemsListKind) {
          workItems(repositoryId: $repositoryId, listKind: $listKind) {
            id state
          }
        }`,
        variables: {
          repositoryId: repository.id,
          listKind: "COMPLETED",
        },
      }),
    )

    const body = (await response.json()) as {
      data: { workItems: readonly { id: string; state: string }[] }
    }
    expect(body.data.workItems).toHaveLength(18)
    expect(body.data.workItems.map((item) => item.id)).not.toContain(
      completedTooOld.id,
    )
    expect(
      body.data.workItems.every(
        (item) => item.state !== "NEEDS_HUMAN" && item.state !== "FAILED",
      ),
    ).toBe(true)
    expect(body.data.workItems.map((item) => item.id)).toEqual(
      completedRecent
        .slice()
        .sort(
          (left, right) =>
            right.stateReadyAt.getTime() - left.stateReadyAt.getTime(),
        )
        .map((item) => item.id),
    )
  })

  test("paginates historical completedWorkItems across repositories without the 24h window", async () => {
    const nowMs = Date.now()
    const hourMs = 60 * 60 * 1000
    const completed = Array.from({ length: 25 }, (_, index) => {
      const readyAt = nowMs - index * hourMs
      return {
        ...workItem,
        id: makeWorkItemId(),
        repositoryId: index % 2 === 0 ? repository.id : "repo-other",
        issueNumber: index + 1,
        state: (index % 2 === 0 ? "complete" : "abandoned") as
          | "complete"
          | "abandoned",
        createdAt: new Date(readyAt - hourMs),
        updatedAt: new Date(readyAt),
        stateReadyAt: new Date(readyAt),
        stepRuns: [],
      }
    })
    // Older than 24 h — still in historical list (index 24 => 24 h ago is
    // boundary; add an explicit 48 h item).
    const completedTooOldForJobsTab = {
      ...workItem,
      id: makeWorkItemId(),
      repositoryId: "repo-other",
      issueNumber: 99,
      state: "complete" as const,
      createdAt: new Date(nowMs - 72 * hourMs),
      updatedAt: new Date(nowMs - 48 * hourMs),
      stateReadyAt: new Date(nowMs - 48 * hourMs),
      stepRuns: [],
    }
    const implementing = {
      ...workItem,
      id: makeWorkItemId(),
      state: "implement" as const,
      createdAt: new Date(nowMs),
      updatedAt: new Date(nowMs),
      stateReadyAt: new Date(nowMs),
      stepRuns: [],
    }

    let lastListArgs: { page: number; pageSize: number } | undefined
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listCompletedWorkItems: (options) => {
          lastListArgs = options
          const all = [...completed, completedTooOldForJobsTab, implementing]
            .filter(
              (item) => item.state === "complete" || item.state === "abandoned",
            )
            .sort(
              (left, right) =>
                right.stateReadyAt.getTime() - left.stateReadyAt.getTime(),
            )
          const offset = (options.page - 1) * options.pageSize
          return Effect.succeed({
            items: all.slice(offset, offset + options.pageSize),
            page: options.page,
            pageSize: options.pageSize,
            totalCount: all.length,
          })
        },
      },
    )

    const firstResponse = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query Completed($page: Int, $pageSize: Int) {
          completedWorkItems(page: $page, pageSize: $pageSize) {
            items { id state repositoryId }
            page
            pageSize
            totalCount
            hasNextPage
            hasPreviousPage
          }
        }`,
        variables: { page: 1, pageSize: 20 },
      }),
    )
    const firstBody = (await firstResponse.json()) as {
      data: {
        completedWorkItems: {
          items: readonly {
            id: string
            state: string
            repositoryId: string
          }[]
          page: number
          pageSize: number
          totalCount: number
          hasNextPage: boolean
          hasPreviousPage: boolean
        }
      }
    }

    expect(lastListArgs).toEqual({ page: 1, pageSize: 20 })
    expect(firstBody.data.completedWorkItems.page).toBe(1)
    expect(firstBody.data.completedWorkItems.pageSize).toBe(20)
    expect(firstBody.data.completedWorkItems.totalCount).toBe(26)
    expect(firstBody.data.completedWorkItems.items).toHaveLength(20)
    expect(firstBody.data.completedWorkItems.hasNextPage).toBe(true)
    expect(firstBody.data.completedWorkItems.hasPreviousPage).toBe(false)
    expect(
      firstBody.data.completedWorkItems.items.some(
        (item) => item.id === completedTooOldForJobsTab.id,
      ),
    ).toBe(false) // oldest is on a later page
    expect(
      firstBody.data.completedWorkItems.items.every(
        (item) => item.state === "COMPLETE" || item.state === "ABANDONED",
      ),
    ).toBe(true)

    const secondResponse = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query Completed($page: Int, $pageSize: Int) {
          completedWorkItems(page: $page, pageSize: $pageSize) {
            items { id }
            page
            totalCount
            hasNextPage
            hasPreviousPage
          }
        }`,
        variables: { page: 2, pageSize: 20 },
      }),
    )
    const secondBody = (await secondResponse.json()) as {
      data: {
        completedWorkItems: {
          items: readonly { id: string }[]
          page: number
          totalCount: number
          hasNextPage: boolean
          hasPreviousPage: boolean
        }
      }
    }
    expect(lastListArgs).toEqual({ page: 2, pageSize: 20 })
    expect(secondBody.data.completedWorkItems.items).toHaveLength(6)
    expect(secondBody.data.completedWorkItems.hasNextPage).toBe(false)
    expect(secondBody.data.completedWorkItems.hasPreviousPage).toBe(true)
    expect(
      secondBody.data.completedWorkItems.items.map((item) => item.id),
    ).toContain(completedTooOldForJobsTab.id)

    // Defaults: page 1, pageSize 21 (fills 3-column completed grid)
    const defaultResponse = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          completedWorkItems {
            page
            pageSize
            totalCount
          }
        }`,
      }),
    )
    const defaultBody = (await defaultResponse.json()) as {
      data: {
        completedWorkItems: {
          page: number
          pageSize: number
          totalCount: number
        }
      }
    }
    expect(lastListArgs).toEqual({ page: 1, pageSize: 21 })
    expect(defaultBody.data.completedWorkItems.page).toBe(1)
    expect(defaultBody.data.completedWorkItems.pageSize).toBe(21)
  })

  test("normalizes completedWorkItems page and pageSize edge cases", async () => {
    let lastListArgs: { page: number; pageSize: number } | undefined
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listCompletedWorkItems: (options) => {
          lastListArgs = options
          return Effect.succeed({
            items: [],
            page: options.page,
            pageSize: options.pageSize,
            totalCount: 0,
          })
        },
      },
    )

    const cases: readonly {
      readonly variables: { page?: number; pageSize?: number }
      readonly expected: { page: number; pageSize: number }
    }[] = [
      {
        variables: { page: 0, pageSize: 20 },
        expected: { page: 1, pageSize: 20 },
      },
      {
        variables: { page: -2, pageSize: 20 },
        expected: { page: 1, pageSize: 20 },
      },
      // GraphQL Int variables only — fractional values are not part of the contract.
      {
        variables: { page: 2, pageSize: 0 },
        expected: { page: 2, pageSize: 21 },
      },
      {
        variables: { page: 3, pageSize: -5 },
        expected: { page: 3, pageSize: 21 },
      },
      {
        variables: { page: 1, pageSize: 500 },
        expected: { page: 1, pageSize: 100 },
      },
    ]

    for (const { variables, expected } of cases) {
      const response = await createGraphqlApi(runtime).fetch(
        graphqlRequest({
          query: `query Completed($page: Int, $pageSize: Int) {
            completedWorkItems(page: $page, pageSize: $pageSize) {
              page
              pageSize
            }
          }`,
          variables,
        }),
      )
      const body = (await response.json()) as {
        data: {
          completedWorkItems: { page: number; pageSize: number }
        }
      }
      expect(lastListArgs).toEqual(expected)
      expect(body.data.completedWorkItems).toEqual(expected)
    }
  })

  test("filters Failed Work Items to non-retryable terminal failures", async () => {
    const baseTime = Date.parse("2026-01-01T00:00:00.000Z")
    const retriableId = makeWorkItemId()
    const terminalFailedId = makeWorkItemId()
    const failedStep = {
      id: "srun-01J00000000000000000000FAIL",
      workItemId: retriableId,
      step: "implement" as const,
      status: "failed" as const,
      queueJobId: null,
      queuedAt: new Date(baseTime),
      startedAt: new Date(baseTime + 1),
      finishedAt: new Date(baseTime + 2),
      reasonCode: "handler_failed",
      reasonMessage: "boom",
      queueWaitMs: 1,
      executionDurationMs: 1,
    }
    const retriable = {
      ...workItem,
      id: retriableId,
      state: "implement" as const,
      createdAt: new Date(baseTime + 1000),
      stepRuns: [failedStep],
    }
    const terminalFailed = {
      ...workItem,
      id: terminalFailedId,
      state: "failed" as const,
      failureCode: "issue_not_open",
      failureMessage: "Issue is no longer open",
      createdAt: new Date(baseTime + 2000),
      stepRuns: [
        {
          ...failedStep,
          id: "srun-01J0000000000000000000TERM",
          workItemId: terminalFailedId,
          status: "succeeded" as const,
          reasonCode: null,
          reasonMessage: null,
        },
      ],
    }
    const complete = {
      ...workItem,
      id: makeWorkItemId(),
      state: "complete" as const,
      createdAt: new Date(baseTime + 3000),
      stepRuns: [],
    }
    const runningId = makeWorkItemId()
    const running = {
      ...workItem,
      id: runningId,
      state: "implement" as const,
      createdAt: new Date(baseTime + 4000),
      stepRuns: [
        {
          ...failedStep,
          id: "srun-01J0000000000000000000RUNN",
          workItemId: runningId,
          status: "running" as const,
          finishedAt: null,
          reasonCode: null,
          reasonMessage: null,
        },
      ],
    }
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () => Effect.succeed([issue]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () =>
          Effect.succeed([retriable, terminalFailed, complete, running]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $listKind: WorkItemsListKind) {
          workItems(repositoryId: $repositoryId, listKind: $listKind) {
            id state canRetry isTerminal
          }
        }`,
        variables: { repositoryId: repository.id, listKind: "FAILED" },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            id: terminalFailed.id,
            state: "FAILED",
            canRetry: false,
            isTerminal: true,
          },
        ],
      },
    })
  })

  test("keeps Working Work Items whose Issue is no longer Relevant", async () => {
    const orphanSource = (issueNumber: number) => ({
      tracker: "github" as const,
      nativeId: String(issueNumber),
      displayId: String(issueNumber),
      url: `https://github.com/acme/widgets/issues/${issueNumber}`,
    })
    const needsHumanOrphan = {
      ...workItem,
      id: makeWorkItemId(),
      issueNumber: 120,
      issueSource: orphanSource(120),
      state: "needs_human" as const,
      stepRuns: [],
    }
    const failedOrphan = {
      ...workItem,
      id: makeWorkItemId(),
      issueNumber: 122,
      issueSource: orphanSource(122),
      state: "failed" as const,
      stepRuns: [],
    }
    const unfinishedOrphan = {
      ...workItem,
      id: makeWorkItemId(),
      issueNumber: 121,
      issueSource: orphanSource(121),
      state: "implement" as const,
      stepRuns: [],
    }
    const completeOrphan = {
      ...workItem,
      id: makeWorkItemId(),
      issueNumber: 123,
      issueSource: orphanSource(123),
      state: "complete" as const,
      stepRuns: [],
    }
    const abandonedOrphan = {
      ...workItem,
      id: makeWorkItemId(),
      issueNumber: 124,
      issueSource: orphanSource(124),
      state: "abandoned" as const,
      stepRuns: [],
    }
    const terminalRelevant = {
      ...workItem,
      id: makeWorkItemId(),
      issueNumber: issue.issueNumber,
      state: "complete" as const,
      stepRuns: [],
    }
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () => Effect.succeed([issue]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () =>
          Effect.succeed([
            needsHumanOrphan,
            failedOrphan,
            unfinishedOrphan,
            completeOrphan,
            abandonedOrphan,
            terminalRelevant,
          ]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!) {
          workItems(repositoryId: $repositoryId) {
            id issueNumber state
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            id: needsHumanOrphan.id,
            issueNumber: 120,
            state: "NEEDS_HUMAN",
          },
          {
            id: unfinishedOrphan.id,
            issueNumber: 121,
            state: "IMPLEMENT",
          },
          {
            id: completeOrphan.id,
            issueNumber: 123,
            state: "COMPLETE",
          },
          {
            id: abandonedOrphan.id,
            issueNumber: 124,
            state: "ABANDONED",
          },
          {
            id: terminalRelevant.id,
            issueNumber: issue.issueNumber,
            state: "COMPLETE",
          },
        ],
      },
    })
  })

  test("keeps complete and abandoned Work Items in COMPLETED when Issue is absent", async () => {
    const nowMs = Date.now()
    const completeOrphan = {
      ...workItem,
      id: makeWorkItemId(),
      issueNumber: 201,
      issueTitle: "Completed issue title",
      state: "complete" as const,
      createdAt: new Date(nowMs - 3_600_000),
      updatedAt: new Date(nowMs - 2_000_000),
      stateReadyAt: new Date(nowMs - 2_000_000),
      stepRuns: [],
    }
    const abandonedOrphan = {
      ...workItem,
      id: makeWorkItemId(),
      issueNumber: 202,
      issueTitle: null,
      state: "abandoned" as const,
      createdAt: new Date(nowMs - 1_800_000),
      updatedAt: new Date(nowMs - 1_000_000),
      stateReadyAt: new Date(nowMs - 1_000_000),
      stepRuns: [],
    }
    const failedOrphan = {
      ...workItem,
      id: makeWorkItemId(),
      issueNumber: 203,
      state: "failed" as const,
      createdAt: new Date(nowMs - 500_000),
      updatedAt: new Date(nowMs - 500_000),
      stateReadyAt: new Date(nowMs - 500_000),
      stepRuns: [],
    }
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () => Effect.succeed([]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () =>
          Effect.succeed([completeOrphan, abandonedOrphan, failedOrphan]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $listKind: WorkItemsListKind) {
          workItems(repositoryId: $repositoryId, listKind: $listKind) {
            id issueNumber issueTitle state
          }
        }`,
        variables: { repositoryId: repository.id, listKind: "COMPLETED" },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            id: abandonedOrphan.id,
            issueNumber: 202,
            issueTitle: null,
            state: "ABANDONED",
          },
          {
            id: completeOrphan.id,
            issueNumber: 201,
            issueTitle: "Completed issue title",
            state: "COMPLETE",
          },
        ],
      },
    })
  })

  test("starts a Work Item for Implement Now", async () => {
    let receivedArgs: readonly [string, string] | undefined
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        implementNow: (repositoryId, issueNumber) => {
          receivedArgs = [repositoryId, issueNumber]
          return Effect.succeed(workItem)
        },
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation ImplementNow($repositoryId: ID!, $nativeId: String!) {
          implementNow(repositoryId: $repositoryId, nativeId: $nativeId) {
            id state
            lifecycleLabels { phase label status }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        implementNow: {
          id: workItem.id,
          state: "CREATE_WORKTREE",
          lifecycleLabels: [
            {
              phase: "CREATE_WORKTREE",
              label: "Create worktree: Running",
              status: "RUNNING",
            },
          ],
        },
      },
    })
    expect(receivedArgs).toEqual([repository.id, issue.nativeId])
  })

  test("starts a Work Item for Implement Locally", async () => {
    let receivedArgs: readonly [string, string] | undefined
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        implementLocally: (repositoryId, issueNumber) => {
          receivedArgs = [repositoryId, issueNumber]
          return Effect.succeed(workItem)
        },
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation ImplementLocally($repositoryId: ID!, $nativeId: String!) {
          implementLocally(repositoryId: $repositoryId, nativeId: $nativeId) {
            id state
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        implementLocally: {
          id: workItem.id,
          state: "CREATE_WORKTREE",
        },
      },
    })
    expect(receivedArgs).toEqual([repository.id, issue.nativeId])
  })

  test("implements all with auto-merge for a Parent Issue's covered children", async () => {
    let receivedArgs: readonly [string, string] | undefined
    const actionableChild = {
      ...workItem,
      id: makeWorkItemId(),
      mergeMode: "always" as const,
      issueNumber: 43,
    }
    const blockedChild = {
      ...workItem,
      id: makeWorkItemId(),
      mergeMode: "always" as const,
      issueNumber: 44,
      waitingForBlockers: true,
      holdsWorkerSlot: false,
      stepRuns: [],
    }
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        implementAllWithAutoMerge: (repositoryId, issueNumber) => {
          receivedArgs = [repositoryId, issueNumber]
          return Effect.succeed([actionableChild, blockedChild])
        },
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation ImplementAllWithAutoMerge($repositoryId: ID!, $nativeId: String!) {
          implementAllWithAutoMerge(repositoryId: $repositoryId, nativeId: $nativeId) {
            id issueNumber mergeMode mergePolicy state status statusLabel
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: "10",
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        implementAllWithAutoMerge: [
          {
            id: actionableChild.id,
            issueNumber: 43,
            mergeMode: "ALWAYS",
            mergePolicy: "ALWAYS",
            state: "CREATE_WORKTREE",
            status: "RUNNING",
            statusLabel: "Running",
          },
          {
            id: blockedChild.id,
            issueNumber: 44,
            mergeMode: "ALWAYS",
            mergePolicy: "ALWAYS",
            state: "CREATE_WORKTREE",
            status: "WAITING_FOR_BLOCKERS",
            statusLabel: "Waiting for blockers",
          },
        ],
      },
    })
    expect(receivedArgs).toEqual([repository.id, "10"])
  })

  test("maps Implement all with auto-merge domain failures", async () => {
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        implementAllWithAutoMerge: () =>
          Effect.fail({
            _tag: "ImplementAllWithAutoMergeNotEligibleError",
            repositoryId: repository.id,
            issueNumber: 10,
            reason: "Parent Issue #10 has no open Child Issues",
          } as never),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation ImplementAllWithAutoMerge($repositoryId: ID!, $nativeId: String!) {
          implementAllWithAutoMerge(repositoryId: $repositoryId, nativeId: $nativeId) {
            id
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: "10",
        },
      }),
    )

    const body = (await response.json()) as {
      errors: Array<{ message: string; extensions: { code: string } }>
    }
    expect(body.errors).toHaveLength(1)
    expect(body.errors[0]?.extensions.code).toBe(
      "IMPLEMENT_ALL_WITH_AUTO_MERGE_NOT_ELIGIBLE",
    )
    expect(body.errors[0]?.message).toContain("no open Child Issues")
  })

  test("queues a blocked Issue Work Item", async () => {
    let receivedArgs: readonly [string, string] | undefined
    const held = {
      ...workItem,
      waitingForBlockers: true,
      holdsWorkerSlot: false,
      waitingSince: null,
      stepRuns: [],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () => Effect.succeed([issue]),
      },
      {},
      {},
      {
        queue: (repositoryId, issueNumber) => {
          receivedArgs = [repositoryId, issueNumber]
          return Effect.succeed(held)
        },
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation Queue($repositoryId: ID!, $nativeId: String!) {
          queue(repositoryId: $repositoryId, nativeId: $nativeId) {
            id state status statusLabel statusMessage canRetry isTerminal
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        queue: {
          id: workItem.id,
          state: "CREATE_WORKTREE",
          status: "WAITING_FOR_BLOCKERS",
          statusLabel: "Waiting for blockers",
          statusMessage: "Queued — waiting for #17",
          canRetry: false,
          isTerminal: false,
        },
      },
    })
    expect(receivedArgs).toEqual([repository.id, issue.nativeId])
  })

  test("surfaces Queue errors for unblocked Issues and unfinished Work Items", async () => {
    const { IssueNotBlockedError, UnfinishedWorkItemExistsError } =
      await import("@ready-for-agent/work-item-lifecycle")

    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        queue: () =>
          Effect.fail(
            new IssueNotBlockedError({
              repositoryId: repository.id,
              issueNumber: issue.issueNumber,
            }),
          ),
      },
    )
    const notBlocked = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation Queue($repositoryId: ID!, $nativeId: String!) {
          queue(repositoryId: $repositoryId, nativeId: $nativeId) {
            id
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )
    expect(await notBlocked.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          extensions: expect.objectContaining({
            code: "ISSUE_NOT_BLOCKED",
          }),
        }),
      ],
    })

    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        queue: () =>
          Effect.fail(
            new UnfinishedWorkItemExistsError({
              repositoryId: repository.id,
              issueNumber: issue.issueNumber,
              workItemId: workItem.id,
            }),
          ),
      },
    )
    const unfinished = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation Queue($repositoryId: ID!, $nativeId: String!) {
          queue(repositoryId: $repositoryId, nativeId: $nativeId) {
            id
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )
    expect(await unfinished.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          extensions: expect.objectContaining({
            code: "UNFINISHED_WORK_ITEM_EXISTS",
            workItemId: workItem.id,
          }),
        }),
      ],
    })
  })

  test("lists Intake Candidates ordered with IMPLEMENT_NOW then QUEUE", async () => {
    const actionable = {
      ...issue,
      id: "issue-actionable",
      issueNumber: 12,
      nativeId: "12",
      displayId: "12",
      title: "Actionable leaf",
      url: "https://github.com/acme/widgets/issues/12",
      blockedBy: [],
    }
    const blocked = {
      ...issue,
      id: "issue-blocked",
      issueNumber: 5,
      nativeId: "5",
      displayId: "5",
      title: "Blocked leaf",
      url: "https://github.com/acme/widgets/issues/5",
      blockedBy: [
        {
          issueNumber: 1,
          issueUrl: "https://github.com/acme/widgets/issues/1",
        },
      ],
    }
    const parent = {
      ...issue,
      id: "issue-parent",
      issueNumber: 3,
      title: "Parent",
      url: "https://github.com/acme/widgets/issues/3",
      hasChildren: true,
      blockedBy: [],
    }
    const unfinishedIssue = {
      ...issue,
      id: "issue-unfinished",
      issueNumber: 20,
      title: "Has unfinished Work Item",
      url: "https://github.com/acme/widgets/issues/20",
      blockedBy: [],
    }
    const reconciledAt = new Date("2026-08-12T10:00:00.000Z")
    let requireAgentTurnsCalls = 0
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([
          {
            ...repository,
            issuesReconciledAt: reconciledAt,
          },
        ]),
        listIssues: () =>
          Effect.succeed([actionable, blocked, parent, unfinishedIssue]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () =>
          Effect.succeed([
            {
              ...workItem,
              issueNumber: unfinishedIssue.issueNumber,
            },
          ]),
      },
      {
        requireAgentTurnsAllowed: () =>
          Effect.sync(() => {
            requireAgentTurnsCalls += 1
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query IntakeCandidates($repositoryId: ID!) {
          intakeCandidates(repositoryId: $repositoryId) {
            repository {
              id
              projectPath
              issuesReconciledAt
            }
            candidates {
              issueNumber
              nativeId
              displayId
              title
              url
              action
            }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        intakeCandidates: {
          repository: {
            id: repository.id,
            projectPath: repository.projectPath,
            issuesReconciledAt: "2026-08-12T10:00:00.000Z",
          },
          candidates: [
            {
              issueNumber: 12,
              nativeId: "12",
              displayId: "12",
              title: "Actionable leaf",
              url: "https://github.com/acme/widgets/issues/12",
              action: "IMPLEMENT_NOW",
            },
            {
              issueNumber: 5,
              nativeId: "5",
              displayId: "5",
              title: "Blocked leaf",
              url: "https://github.com/acme/widgets/issues/5",
              action: "QUEUE",
            },
          ],
        },
      },
    })
    expect(requireAgentTurnsCalls).toBe(1)
  })

  test("intakeCandidates omits Complete-and-still-tagged Issues and keeps no-Work-Item and Failed", async () => {
    const completeIssue = {
      ...issue,
      id: "issue-complete",
      issueNumber: 8,
      title: "Shipped but still tagged",
      url: "https://github.com/acme/widgets/issues/8",
      blockedBy: [],
    }
    const noWorkItemIssue = {
      ...issue,
      id: "issue-fresh",
      issueNumber: 9,
      nativeId: "9",
      displayId: "9",
      title: "No Work Item yet",
      url: "https://github.com/acme/widgets/issues/9",
      blockedBy: [],
    }
    const failedIssue = {
      ...issue,
      id: "issue-failed",
      issueNumber: 10,
      nativeId: "10",
      displayId: "10",
      title: "Failed with Issue still Ready",
      url: "https://gitlab.example.com/acme/widgets/-/issues/10",
      blockedBy: [],
    }
    const abandonedIssue = {
      ...issue,
      id: "issue-abandoned",
      issueNumber: 15,
      nativeId: "15",
      displayId: "15",
      title: "Abandoned with Issue still Ready",
      url: "https://github.com/acme/widgets/issues/15",
      blockedBy: [],
    }
    const needsHumanIssue = {
      ...issue,
      id: "issue-needs-human",
      issueNumber: 11,
      title: "Needs Human",
      url: "https://github.com/acme/widgets/issues/11",
      blockedBy: [],
    }
    const gitlabCompleteIssue = {
      ...issue,
      id: "issue-gitlab-complete",
      issueNumber: 12,
      title: "GitLab shipped but still tagged",
      url: "https://gitlab.example.com/acme/widgets/-/issues/12",
      blockedBy: [],
    }
    const terminal = (
      issueNumber: number,
      state: WorkItemRecord["state"],
    ): WorkItemRecord =>
      ({
        ...workItem,
        id: `wi-${state}-${String(issueNumber)}`,
        issueNumber,
        issueTitle: `Issue ${String(issueNumber)}`,
        state,
        holdsWorkerSlot: false,
        waitingForBlockers: false,
        waitingForCiRepair: false,
        waitingSince: null,
        stepRuns: [],
      }) as WorkItemRecord

    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () =>
          Effect.succeed([
            completeIssue,
            noWorkItemIssue,
            failedIssue,
            abandonedIssue,
            needsHumanIssue,
            gitlabCompleteIssue,
          ]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () =>
          Effect.succeed([
            terminal(completeIssue.issueNumber, "complete"),
            terminal(failedIssue.issueNumber, "failed"),
            terminal(abandonedIssue.issueNumber, "abandoned"),
            terminal(needsHumanIssue.issueNumber, "needs_human"),
            terminal(gitlabCompleteIssue.issueNumber, "complete"),
          ]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query IntakeCandidates($repositoryId: ID!) {
          intakeCandidates(repositoryId: $repositoryId) {
            candidates {
              issueNumber
              nativeId
              displayId
              title
              url
              action
            }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        intakeCandidates: {
          candidates: [
            {
              issueNumber: 9,
              nativeId: "9",
              displayId: "9",
              title: "No Work Item yet",
              url: "https://github.com/acme/widgets/issues/9",
              action: "IMPLEMENT_NOW",
            },
            {
              issueNumber: 10,
              nativeId: "10",
              displayId: "10",
              title: "Failed with Issue still Ready",
              url: "https://gitlab.example.com/acme/widgets/-/issues/10",
              action: "IMPLEMENT_NOW",
            },
            {
              issueNumber: 15,
              nativeId: "15",
              displayId: "15",
              title: "Abandoned with Issue still Ready",
              url: "https://github.com/acme/widgets/issues/15",
              action: "IMPLEMENT_NOW",
            },
          ],
        },
      },
    })
  })

  test("intakeCandidates restores IMPLEMENT_NOW after the Complete Work Item is erased", async () => {
    const stillReady = {
      ...issue,
      issueNumber: 14,
      title: "Ready after Reset",
      url: "https://github.com/acme/widgets/issues/14",
      blockedBy: [],
    }
    const complete = {
      ...workItem,
      id: "wi-complete-14",
      issueNumber: 14,
      issueTitle: stillReady.title,
      state: "complete",
      holdsWorkerSlot: false,
      waitingForBlockers: false,
      waitingForCiRepair: false,
      waitingSince: null,
      stepRuns: [],
    } as WorkItemRecord

    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () => Effect.succeed([stillReady]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () => Effect.succeed([complete]),
      },
    )

    const beforeReset = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query IntakeCandidates($repositoryId: ID!) {
          intakeCandidates(repositoryId: $repositoryId) {
            candidates { issueNumber action }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )
    expect(await beforeReset.json()).toEqual({
      data: {
        intakeCandidates: {
          candidates: [],
        },
      },
    })

    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () => Effect.succeed([stillReady]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () => Effect.succeed([]),
      },
    )

    const afterReset = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query IntakeCandidates($repositoryId: ID!) {
          intakeCandidates(repositoryId: $repositoryId) {
            candidates { issueNumber action }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )
    expect(await afterReset.json()).toEqual({
      data: {
        intakeCandidates: {
          candidates: [{ issueNumber: 14, action: "IMPLEMENT_NOW" }],
        },
      },
    })
  })

  test("empty Intake Candidates skip Agent Backend preflight", async () => {
    let requireAgentTurnsCalls = 0
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () => Effect.succeed([]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () => Effect.succeed([]),
      },
      {
        requireAgentTurnsAllowed: () =>
          Effect.sync(() => {
            requireAgentTurnsCalls += 1
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query IntakeCandidates($repositoryId: ID!) {
          intakeCandidates(repositoryId: $repositoryId) {
            repository { id issuesReconciledAt }
            candidates { issueNumber action }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        intakeCandidates: {
          repository: {
            id: repository.id,
            issuesReconciledAt: null,
          },
          candidates: [],
        },
      },
    })
    expect(requireAgentTurnsCalls).toBe(0)
  })

  test("nonempty Intake Candidates surface shared preflight failures", async () => {
    const { AgentBackendUnavailableError } = await import(
      "@ready-for-agent/agent-backend"
    )
    const actionable = {
      ...issue,
      issueNumber: 99,
      blockedBy: [],
    }
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () => Effect.succeed([actionable]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () => Effect.succeed([]),
      },
      {
        requireAgentTurnsAllowed: () =>
          Effect.fail(
            new AgentBackendUnavailableError({
              message: "Agent Backend is unavailable",
              reason: "CLI missing",
            }),
          ),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query IntakeCandidates($repositoryId: ID!) {
          intakeCandidates(repositoryId: $repositoryId) {
            candidates { issueNumber }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(await response.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          message: "Agent Backend is unavailable",
          extensions: expect.objectContaining({
            code: "AGENT_BACKEND_UNAVAILABLE",
            reason: "CLI missing",
          }),
        }),
      ],
    })
  })

  test("Intake Candidates reject unknown repository without Refresh", async () => {
    let listIssuesCalls = 0
    await runtime.dispose()
    runtime = makeRuntime({
      listIssues: () =>
        Effect.sync(() => {
          listIssuesCalls += 1
          return []
        }),
    })

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query IntakeCandidates($repositoryId: ID!) {
          intakeCandidates(repositoryId: $repositoryId) {
            candidates { issueNumber }
          }
        }`,
        variables: { repositoryId: "repo-01DOESNOTEXIST00000000000" },
      }),
    )

    expect(await response.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          extensions: expect.objectContaining({
            code: "REPOSITORY_NOT_FOUND",
          }),
        }),
      ],
    })
    expect(listIssuesCalls).toBe(0)
  })

  test("nonempty Intake Candidates reject resolved models missing from catalog", async () => {
    const actionable = {
      ...issue,
      issueNumber: 88,
      blockedBy: [],
    }
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([
          {
            ...repository,
            defaultModel: "stale/model-not-in-catalog",
          },
        ]),
        getBackendModelPrefs: () =>
          Effect.succeed({
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
          }),
        listIssues: () => Effect.succeed([actionable]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () => Effect.succeed([]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query IntakeCandidates($repositoryId: ID!) {
          intakeCandidates(repositoryId: $repositoryId) {
            candidates { issueNumber }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    const body = (await response.json()) as {
      errors: Array<{ message: string; extensions: { code: string } }>
    }
    expect(body.errors).toHaveLength(1)
    expect(body.errors[0]?.extensions.code).toBe("BUILD_MODEL_NOT_CONFIGURED")
    expect(body.errors[0]?.message).toContain("stale/model-not-in-catalog")
  })

  test("startRepositoryIntake empty candidates succeeds without preflight", async () => {
    let requireAgentTurnsCalls = 0
    let implementCalls = 0
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () => Effect.succeed([]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () => Effect.succeed([]),
        implementNow: () =>
          Effect.sync(() => {
            implementCalls += 1
            return workItem
          }),
        queue: () =>
          Effect.sync(() => {
            implementCalls += 1
            return workItem
          }),
      },
      {
        requireAgentTurnsAllowed: () =>
          Effect.sync(() => {
            requireAgentTurnsCalls += 1
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation StartIntake($repositoryId: ID!) {
          startRepositoryIntake(repositoryId: $repositoryId) {
            repository { id }
            results {
              __typename
              ... on RepositoryIntakeCreated { issueNumber }
              ... on RepositoryIntakeFailed { issueNumber }
            }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        startRepositoryIntake: {
          repository: { id: repository.id },
          results: [],
        },
      },
    })
    expect(requireAgentTurnsCalls).toBe(0)
    expect(implementCalls).toBe(0)
  })

  test("startRepositoryIntake does not Implement Now a Complete-and-still-tagged Issue", async () => {
    const shipped = {
      ...issue,
      id: "issue-shipped",
      issueNumber: 8,
      nativeId: "8",
      displayId: "8",
      title: "Shipped but still tagged",
      url: "https://github.com/acme/widgets/issues/8",
      blockedBy: [],
    }
    const fresh = {
      ...issue,
      id: "issue-fresh-intake",
      issueNumber: 9,
      nativeId: "9",
      displayId: "9",
      title: "No Work Item yet",
      url: "https://gitlab.example.com/acme/widgets/-/issues/9",
      blockedBy: [],
    }
    const createdFresh = {
      ...workItem,
      id: "wi-fresh-9",
      issueNumber: 9,
      issueTitle: fresh.title,
      issueSource: {
        ...workItem.issueSource,
        nativeId: "9",
        displayId: "9",
        url: fresh.url,
      },
    } as WorkItemRecord
    const complete = {
      ...workItem,
      id: "wi-complete-8",
      issueNumber: 8,
      issueTitle: shipped.title,
      issueSource: {
        ...workItem.issueSource,
        nativeId: "8",
        displayId: "8",
        url: shipped.url,
      },
      state: "complete",
      holdsWorkerSlot: false,
      waitingForBlockers: false,
      waitingForCiRepair: false,
      waitingSince: null,
      stepRuns: [],
    } as WorkItemRecord
    const implementCalls: number[] = []

    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () => Effect.succeed([shipped, fresh]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () => Effect.succeed([complete]),
        implementNow: (_repositoryId, nativeId) =>
          Effect.sync(() => {
            implementCalls.push(Number(nativeId))
            return createdFresh
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation StartIntake($repositoryId: ID!) {
          startRepositoryIntake(repositoryId: $repositoryId) {
            results {
              __typename
              ... on RepositoryIntakeCreated {
                issueNumber
                action
                workItem { id }
              }
              ... on RepositoryIntakeFailed { issueNumber }
            }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(implementCalls).toEqual([9])
    expect(await response.json()).toEqual({
      data: {
        startRepositoryIntake: {
          results: [
            {
              __typename: "RepositoryIntakeCreated",
              issueNumber: 9,
              action: "IMPLEMENT_NOW",
              workItem: { id: createdFresh.id },
            },
          ],
        },
      },
    })
  })

  test("startRepositoryIntake processes candidates sequentially and routes Queue", async () => {
    const actionable = {
      ...issue,
      id: "issue-actionable",
      issueNumber: 12,
      nativeId: "12",
      displayId: "12",
      title: "Actionable leaf",
      url: "https://github.com/acme/widgets/issues/12",
      blockedBy: [],
    }
    const blocked = {
      ...issue,
      id: "issue-blocked",
      issueNumber: 5,
      nativeId: "5",
      displayId: "5",
      title: "Blocked leaf",
      url: "https://github.com/acme/widgets/issues/5",
      blockedBy: [
        {
          issueNumber: 1,
          issueUrl: "https://github.com/acme/widgets/issues/1",
          nativeId: "1",
          displayId: "1",
        },
      ],
    }
    const callOrder: string[] = []
    const createdNow = {
      ...workItem,
      id: "wi-implement-12",
      issueNumber: 12,
      issueTitle: actionable.title,
      waitingForBlockers: false,
      waitingForCiRepair: false,
      holdsWorkerSlot: true,
    } as WorkItemRecord
    const createdQueue = {
      ...workItem,
      id: "wi-queue-5",
      issueNumber: 5,
      issueTitle: blocked.title,
      waitingForBlockers: true,
      holdsWorkerSlot: false,
      waitingSince: null,
      stepRuns: [],
    } as WorkItemRecord

    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () => Effect.succeed([actionable, blocked]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () => Effect.succeed([]),
        implementNow: (repositoryId, issueNumber) =>
          Effect.sync(() => {
            callOrder.push(`implementNow:${repositoryId}:${issueNumber}`)
            return createdNow
          }),
        queue: (repositoryId, issueNumber) =>
          Effect.sync(() => {
            callOrder.push(`queue:${repositoryId}:${issueNumber}`)
            return createdQueue
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation StartIntake($repositoryId: ID!) {
          startRepositoryIntake(repositoryId: $repositoryId) {
            repository { id projectPath }
            results {
              __typename
              ... on RepositoryIntakeCreated {
                issueNumber
                title
                url
                action
                workItem { id state status }
              }
              ... on RepositoryIntakeFailed {
                issueNumber
                error { code message }
              }
            }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    // IMPLEMENT_NOW candidates first (issue 12), then QUEUE (issue 5).
    expect(callOrder).toEqual([
      `implementNow:${repository.id}:12`,
      `queue:${repository.id}:5`,
    ])
    expect(await response.json()).toEqual({
      data: {
        startRepositoryIntake: {
          repository: {
            id: repository.id,
            projectPath: repository.projectPath,
          },
          results: [
            {
              __typename: "RepositoryIntakeCreated",
              issueNumber: 12,
              title: "Actionable leaf",
              url: "https://github.com/acme/widgets/issues/12",
              action: "IMPLEMENT_NOW",
              workItem: {
                id: createdNow.id,
                state: "CREATE_WORKTREE",
                status: "RUNNING",
              },
            },
            {
              __typename: "RepositoryIntakeCreated",
              issueNumber: 5,
              title: "Blocked leaf",
              url: "https://github.com/acme/widgets/issues/5",
              action: "QUEUE",
              workItem: {
                id: createdQueue.id,
                state: "CREATE_WORKTREE",
                status: "WAITING_FOR_BLOCKERS",
              },
            },
          ],
        },
      },
    })
  })

  test("startRepositoryIntake continues after candidate-local failure", async () => {
    const first = {
      ...issue,
      id: "issue-first",
      issueNumber: 10,
      nativeId: "10",
      displayId: "10",
      title: "First actionable",
      url: "https://github.com/acme/widgets/issues/10",
      blockedBy: [],
    }
    const second = {
      ...issue,
      id: "issue-second",
      issueNumber: 11,
      nativeId: "11",
      displayId: "11",
      title: "Second actionable",
      url: "https://github.com/acme/widgets/issues/11",
      blockedBy: [],
    }
    const createdSecond = {
      ...workItem,
      id: "wi-second",
      issueNumber: 11,
      issueTitle: second.title,
    } as WorkItemRecord
    const callOrder: number[] = []

    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () => Effect.succeed([first, second]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () => Effect.succeed([]),
        implementNow: (_repositoryId, nativeId) =>
          Effect.gen(function* () {
            callOrder.push(Number(nativeId))
            if (nativeId === "10") {
              return yield* new UnfinishedWorkItemExistsError({
                repositoryId: repository.id,
                issueNumber: 10,
                workItemId: "wi-existing",
              })
            }
            return createdSecond
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation StartIntake($repositoryId: ID!) {
          startRepositoryIntake(repositoryId: $repositoryId) {
            results {
              __typename
              ... on RepositoryIntakeCreated {
                issueNumber
                workItem { id }
              }
              ... on RepositoryIntakeFailed {
                issueNumber
                error { code message }
              }
            }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(callOrder).toEqual([10, 11])
    expect(await response.json()).toEqual({
      data: {
        startRepositoryIntake: {
          results: [
            {
              __typename: "RepositoryIntakeFailed",
              issueNumber: 10,
              error: {
                code: "UNFINISHED_WORK_ITEM_EXISTS",
                message: `Issue #10 already has an unfinished Work Item`,
              },
            },
            {
              __typename: "RepositoryIntakeCreated",
              issueNumber: 11,
              workItem: { id: createdSecond.id },
            },
          ],
        },
      },
    })
  })

  test("startRepositoryIntake stops on operation-level failure after earlier success", async () => {
    const first = {
      ...issue,
      id: "issue-first",
      issueNumber: 20,
      nativeId: "20",
      displayId: "20",
      title: "First",
      url: "https://github.com/acme/widgets/issues/20",
      blockedBy: [],
    }
    const second = {
      ...issue,
      id: "issue-second",
      issueNumber: 21,
      nativeId: "21",
      displayId: "21",
      title: "Second",
      url: "https://github.com/acme/widgets/issues/21",
      blockedBy: [],
    }
    const createdFirst = {
      ...workItem,
      id: "wi-first",
      issueNumber: 20,
      issueTitle: first.title,
    } as WorkItemRecord
    const callOrder: number[] = []

    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () => Effect.succeed([first, second]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () => Effect.succeed([]),
        implementNow: (_repositoryId, nativeId) =>
          Effect.gen(function* () {
            callOrder.push(Number(nativeId))
            if (nativeId === "20") {
              return createdFirst
            }
            return yield* new EnqueueError({
              queue: "work-item-steps",
              message: "queue infrastructure failed",
            })
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation StartIntake($repositoryId: ID!) {
          startRepositoryIntake(repositoryId: $repositoryId) {
            results {
              __typename
              ... on RepositoryIntakeCreated { issueNumber workItem { id } }
              ... on RepositoryIntakeFailed { issueNumber }
            }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    // Second candidate never completed as result data — operation failed.
    expect(callOrder).toEqual([20, 21])
    expect(await response.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          message: "queue infrastructure failed",
          extensions: expect.objectContaining({
            code: "ENQUEUE_ERROR",
          }),
        }),
      ],
    })
  })

  test("startRepositoryIntake runs one preflight before creating Work Items", async () => {
    const actionable = {
      ...issue,
      issueNumber: 30,
      nativeId: "30",
      displayId: "30",
      blockedBy: [],
    }
    let requireAgentTurnsCalls = 0
    let implementCalls = 0
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () => Effect.succeed([actionable]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () => Effect.succeed([]),
        implementNow: () =>
          Effect.sync(() => {
            implementCalls += 1
            return workItem
          }),
      },
      {
        requireAgentTurnsAllowed: () =>
          Effect.sync(() => {
            requireAgentTurnsCalls += 1
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation StartIntake($repositoryId: ID!) {
          startRepositoryIntake(repositoryId: $repositoryId) {
            results {
              __typename
              ... on RepositoryIntakeCreated { issueNumber }
            }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(requireAgentTurnsCalls).toBe(1)
    expect(implementCalls).toBe(1)
    expect(await response.json()).toEqual({
      data: {
        startRepositoryIntake: {
          results: [
            {
              __typename: "RepositoryIntakeCreated",
              issueNumber: 30,
            },
          ],
        },
      },
    })
  })

  test("startRepositoryIntake works when Repository is Paused", async () => {
    const actionable = {
      ...issue,
      issueNumber: 31,
      nativeId: "31",
      displayId: "31",
      blockedBy: [],
    }
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([
          {
            ...repository,
            paused: true,
          },
        ]),
        listIssues: () => Effect.succeed([actionable]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () => Effect.succeed([]),
        implementNow: () => Effect.succeed(workItem),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation StartIntake($repositoryId: ID!) {
          startRepositoryIntake(repositoryId: $repositoryId) {
            repository { id paused }
            results {
              __typename
              ... on RepositoryIntakeCreated { issueNumber }
            }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        startRepositoryIntake: {
          repository: { id: repository.id, paused: true },
          results: [
            {
              __typename: "RepositoryIntakeCreated",
              issueNumber: 31,
            },
          ],
        },
      },
    })
  })

  test("startRepositoryIntake aborts mid-sequence and preserves earlier Work Items", async () => {
    const first = {
      ...issue,
      id: "issue-abort-1",
      issueNumber: 40,
      nativeId: "40",
      displayId: "40",
      title: "First",
      url: "https://github.com/acme/widgets/issues/40",
      blockedBy: [],
    }
    const second = {
      ...issue,
      id: "issue-abort-2",
      issueNumber: 41,
      nativeId: "41",
      displayId: "41",
      title: "Second",
      url: "https://github.com/acme/widgets/issues/41",
      blockedBy: [],
    }
    const createdFirst = {
      ...workItem,
      id: "wi-abort-first",
      issueNumber: 40,
    } as WorkItemRecord
    let secondStarted = false
    let secondCompleted = false
    let implementCalls = 0

    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () => Effect.succeed([first, second]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () => Effect.succeed([]),
        implementNow: (_repositoryId, nativeId) =>
          Effect.gen(function* () {
            implementCalls += 1
            if (nativeId === "40") {
              return createdFirst
            }
            secondStarted = true
            yield* Effect.sleep("30 seconds")
            secondCompleted = true
            return workItem
          }),
      },
    )

    const controller = new AbortController()
    const fetchPromise = createGraphqlApi(runtime).fetch(
      graphqlRequest(
        {
          query: `mutation StartIntake($repositoryId: ID!) {
            startRepositoryIntake(repositoryId: $repositoryId) {
              results {
                __typename
                ... on RepositoryIntakeCreated { issueNumber workItem { id } }
              }
            }
          }`,
          variables: { repositoryId: repository.id },
        },
        undefined,
        controller.signal,
      ),
    )

    await waitUntil(() => secondStarted)
    // First Work Item already created before the second candidate blocks.
    expect(implementCalls).toBe(2)
    controller.abort()

    await expect(fetchPromise).rejects.toMatchObject({
      name: "AbortError",
    })
    await Bun.sleep(50)
    expect(secondCompleted).toBe(false)
  })

  test("startRepositoryIntake rejects unknown repository", async () => {
    let listIssuesCalls = 0
    await runtime.dispose()
    runtime = makeRuntime({
      listIssues: () =>
        Effect.sync(() => {
          listIssuesCalls += 1
          return []
        }),
    })

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation StartIntake($repositoryId: ID!) {
          startRepositoryIntake(repositoryId: $repositoryId) {
            results { __typename }
          }
        }`,
        variables: { repositoryId: "repo-01DOESNOTEXIST00000000000" },
      }),
    )

    expect(await response.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          extensions: expect.objectContaining({
            code: "REPOSITORY_NOT_FOUND",
          }),
        }),
      ],
    })
    expect(listIssuesCalls).toBe(0)
  })

  test("projects Waiting for blockers status and blocker copy", async () => {
    const held = {
      ...workItem,
      waitingForBlockers: true,
      holdsWorkerSlot: false,
      waitingSince: null,
      stepRuns: [],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () => Effect.succeed([issue]),
      },
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([held]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            status statusLabel statusMessage canRetry isTerminal paused
            lifecycleLabels { phase label status }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            status: "WAITING_FOR_BLOCKERS",
            statusLabel: "Waiting for blockers",
            statusMessage: "Queued — waiting for #17",
            canRetry: false,
            isTerminal: false,
            paused: false,
            lifecycleLabels: [],
          },
        ],
      },
    })
  })

  test("keeps status and eligibility fields in parity with shared Work Item predicates", async () => {
    const needsHuman = {
      ...workItem,
      id: makeWorkItemId(),
      state: "needs_human",
      paused: true,
      waitingSince: new Date("2026-07-14T08:05:00.000Z"),
      waitingForBlockers: true,
      stepRuns: [],
    } as WorkItemRecord
    const paused = {
      ...workItem,
      id: makeWorkItemId(),
      state: "implement",
      paused: true,
      stepRuns: [],
    } as WorkItemRecord
    const waitingForBlockers = {
      ...workItem,
      id: makeWorkItemId(),
      waitingForBlockers: true,
      waitingSince: new Date("2026-07-14T08:05:00.000Z"),
      paused: true,
      stepRuns: [],
    } as WorkItemRecord
    const waitingForWorkerSlot = {
      ...workItem,
      id: makeWorkItemId(),
      waitingSince: new Date("2026-07-14T08:05:00.000Z"),
      paused: true,
      stepRuns: [],
    } as WorkItemRecord
    const retryable = {
      ...workItem,
      id: makeWorkItemId(),
      state: "implement",
      stepRuns: [
        {
          ...workItem.stepRuns[0]!,
          id: "srun-retryable-parity",
          workItemId: "wi-retryable-parity",
          step: "implement",
          status: "failed",
          finishedAt: new Date("2026-07-14T08:05:00.000Z"),
        },
      ],
    } as WorkItemRecord
    const complete = {
      ...workItem,
      id: makeWorkItemId(),
      state: "complete",
      paused: true,
      waitingSince: new Date("2026-07-14T08:05:00.000Z"),
      waitingForBlockers: true,
      stepRuns: [],
    } as WorkItemRecord
    const projected = [
      needsHuman,
      paused,
      waitingForBlockers,
      waitingForWorkerSlot,
      retryable,
      complete,
    ]

    expect(
      projected.map(
        (candidate) =>
          evaluateUnfinishedWorkItem({
            ...candidate,
            canRetry: workItemCanRetry(candidate),
          })._tag,
      ),
    ).toEqual([
      "match",
      "match",
      "match",
      "match",
      "match",
      "work_item_finished",
    ])

    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed(projected),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            id status canRetry isTerminal
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            id: needsHuman.id,
            status: "NEEDS_HUMAN",
            canRetry: false,
            isTerminal: true,
          },
          {
            id: paused.id,
            status: "NEEDS_HUMAN_REVIEW",
            canRetry: false,
            isTerminal: false,
          },
          {
            id: waitingForBlockers.id,
            status: "WAITING_FOR_BLOCKERS",
            canRetry: false,
            isTerminal: false,
          },
          {
            id: waitingForWorkerSlot.id,
            status: "WAITING_FOR_WORKER_SLOT",
            canRetry: false,
            isTerminal: false,
          },
          {
            id: retryable.id,
            status: "FAILED",
            canRetry: true,
            isTerminal: false,
          },
          {
            id: complete.id,
            status: "COMPLETE",
            canRetry: false,
            isTerminal: true,
          },
        ],
      },
    })
  })

  test("prefers terminal state over a stale waitingForBlockers flag", async () => {
    const abandonedHeld = {
      ...workItem,
      state: "abandoned",
      waitingForBlockers: true,
      holdsWorkerSlot: false,
      waitingSince: null,
      failureMessage: null,
      stepRuns: [],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([abandonedHeld]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItems($repositoryId: ID!, $nativeId: String!) {
          workItems(repositoryId: $repositoryId, nativeId: $nativeId) {
            state status statusLabel statusMessage isTerminal
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        workItems: [
          {
            state: "ABANDONED",
            status: "ABANDONED",
            statusLabel: "Abandoned",
            statusMessage: null,
            isTerminal: true,
          },
        ],
      },
    })
  })

  test("retries a failed Work Item", async () => {
    let receivedWorkItemId: string | undefined
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        retry: (workItemId) => {
          receivedWorkItemId = workItemId
          return Effect.succeed(workItem)
        },
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation RetryWorkItem($workItemId: ID!) {
          retryWorkItem(workItemId: $workItemId) { id state }
        }`,
        variables: { workItemId: workItem.id },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        retryWorkItem: {
          id: workItem.id,
          state: "CREATE_WORKTREE",
        },
      },
    })
    expect(receivedWorkItemId).toBe(workItem.id)
  })

  test.each([undefined, "Keep the existing behaviour.\n  Update the tests."])(
    "resumes a Work Item with answer %j",
    async (answer) => {
      await runtime.dispose()
      runtime = makeRuntime(
        {},
        {},
        {},
        {
          resume: (workItemId, specWaiver, receivedAnswer) => {
            expect(workItemId).toBe(workItem.id)
            expect(specWaiver).toBeUndefined()
            expect(receivedAnswer).toBe(answer)
            return Effect.succeed({ ...workItem, state: "implement" })
          },
        },
      )
      const response = await createGraphqlApi(runtime).fetch(
        graphqlRequest({
          query: `mutation ($id: ID!, $answer: String) {
            resumeWorkItem(workItemId: $id, answer: $answer) { id state }
          }`,
          variables: { id: workItem.id, answer },
        }),
      )
      expect(await response.json()).toEqual({
        data: { resumeWorkItem: { id: workItem.id, state: "IMPLEMENT" } },
      })
    },
  )

  test("Resume exposes and submits requirement-scoped waiver confirmations alongside an answer", async () => {
    const answer = "Keep the local requirements."
    const confirmation = {
      stepRunId: "srun-decision",
      requirementIds: ["hosted"],
    }
    const decision = {
      ...workItem,
      origin: "spec_validation" as const,
      state: "needs_human" as const,
      failureCode: "decision_needed",
      stepRuns: [
        {
          ...workItem.stepRuns[0]!,
          id: confirmation.stepRunId,
          step: "validate_spec" as const,
          status: "succeeded" as const,
          reasonCode: "decision_needed" as const,
          reasonDetail: JSON.stringify({
            specWaiverOptions: [
              {
                requirementId: "hosted",
                requirement: "Hosted MCP accepts initialize",
                baselineUrl: "https://example.test/spec#baseline",
                trackerComment: {
                  url: "https://example.test/spec#comment",
                  quote: "Drop hosted support.",
                },
              },
            ],
          }),
        },
      ],
    }
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        resume: (workItemId, specWaiver, receivedAnswer) => {
          expect(workItemId).toBe(workItem.id)
          expect(specWaiver).toEqual(confirmation)
          expect(receivedAnswer).toBe(answer)
          return Effect.succeed(decision)
        },
      },
    )
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation ($id: ID!, $waiver: SpecWaiverConfirmationInput!, $answer: String!) {
          resumeWorkItem(workItemId: $id, specWaiver: $waiver, answer: $answer) {
            specWaiverDecision { stepRunId requirements { requirementId requirement trackerQuote } }
          }
        }`,
        variables: { id: workItem.id, waiver: confirmation, answer },
      }),
    )
    expect(await response.json()).toEqual({
      data: {
        resumeWorkItem: {
          specWaiverDecision: {
            stepRunId: confirmation.stepRunId,
            requirements: [
              {
                requirementId: "hosted",
                requirement: "Hosted MCP accepts initialize",
                trackerQuote: "Drop hosted support.",
              },
            ],
          },
        },
      },
    })
  })

  test("pauseWorkItem and interruptWorkItem call distinct lifecycle requests", async () => {
    const seen: string[] = []
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        pause: (workItemId) => {
          seen.push(`pause:${workItemId}`)
          return Effect.succeed({ ...workItem, paused: true })
        },
        interrupt: (workItemId) => {
          seen.push(`interrupt:${workItemId}`)
          return Effect.succeed({
            ...workItem,
            paused: false,
            stepRuns: [
              {
                ...workItem.stepRuns[0]!,
                status: "interrupted",
                reasonCode: "paused",
              },
            ],
          })
        },
      },
    )

    const api = createGraphqlApi(runtime)
    const pauseResponse = await api.fetch(
      graphqlRequest({
        query: `mutation PauseWorkItem($workItemId: ID!) {
          pauseWorkItem(workItemId: $workItemId) { id paused hasActiveStepRun }
        }`,
        variables: { workItemId: workItem.id },
      }),
    )
    const interruptResponse = await api.fetch(
      graphqlRequest({
        query: `mutation InterruptWorkItem($workItemId: ID!) {
          interruptWorkItem(workItemId: $workItemId) { id paused canRetry }
        }`,
        variables: { workItemId: workItem.id },
      }),
    )

    expect(await pauseResponse.json()).toEqual({
      data: {
        pauseWorkItem: {
          id: workItem.id,
          paused: true,
          hasActiveStepRun: true,
        },
      },
    })
    expect(await interruptResponse.json()).toEqual({
      data: {
        interruptWorkItem: {
          id: workItem.id,
          paused: false,
          canRetry: true,
        },
      },
    })
    expect(seen).toEqual([`pause:${workItem.id}`, `interrupt:${workItem.id}`])
  })

  test("retryWorkItems rejects selector validation failures", async () => {
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation RetryWorkItems($repositoryId: ID!, $selector: RetryWorkItemsSelector!) {
          retryWorkItems(repositoryId: $repositoryId, selector: $selector) {
            results { __typename }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          selector: { nativeId: "7", allRetryable: true },
        },
      }),
    )

    const body = (await response.json()) as {
      errors: Array<{ message: string; extensions: { code: string } }>
    }
    expect(body.errors).toHaveLength(1)
    expect(body.errors[0]?.extensions.code).toBe("INVALID_RETRY_SELECTOR")
  })

  test("retryWorkItems empty all-retryable snapshot succeeds without calling retry", async () => {
    let retryCalls = 0
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForRepository: () =>
          Effect.succeed([
            {
              ...workItem,
              paused: true,
              stepRuns: [
                {
                  ...workItem.stepRuns[0]!,
                  status: "failed",
                  finishedAt: new Date("2026-07-14T08:05:00.000Z"),
                },
              ],
            } as WorkItemRecord,
          ]),
        retry: () =>
          Effect.sync(() => {
            retryCalls += 1
            return workItem
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation RetryAll($repositoryId: ID!) {
          retryWorkItems(repositoryId: $repositoryId, selector: { allRetryable: true }) {
            repository { id }
            results { __typename }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        retryWorkItems: {
          repository: { id: repository.id },
          results: [],
        },
      },
    })
    expect(retryCalls).toBe(0)
  })

  test("retryWorkItems retries failed and interrupted Step Runs and retryable Needs Human", async () => {
    const failed = {
      ...workItem,
      id: "wi-failed",
      issueNumber: 10,
      issueSource: {
        tracker: "github",
        nativeId: "10",
        displayId: "10",
        url: "https://github.com/acme/widgets/issues/10",
      },
      state: "implement",
      stepRuns: [
        {
          ...workItem.stepRuns[0]!,
          status: "failed",
          finishedAt: new Date("2026-07-14T08:05:00.000Z"),
        },
      ],
    } as WorkItemRecord
    const interrupted = {
      ...workItem,
      id: "wi-interrupted",
      issueNumber: 11,
      issueSource: {
        tracker: "github",
        nativeId: "11",
        displayId: "11",
        url: "https://github.com/acme/widgets/issues/11",
      },
      state: "commit",
      stepRuns: [
        {
          ...workItem.stepRuns[0]!,
          step: "commit",
          status: "interrupted",
          finishedAt: new Date("2026-07-14T08:06:00.000Z"),
        },
      ],
    } as WorkItemRecord
    const needsHuman = {
      ...workItem,
      id: "wi-nh",
      issueNumber: 12,
      issueSource: {
        tracker: "github",
        nativeId: "12",
        displayId: "12",
        url: "https://github.com/acme/widgets/issues/12",
      },
      state: "needs_human",
      stepRuns: [
        {
          ...workItem.stepRuns[0]!,
          step: "review",
          status: "succeeded",
          finishedAt: new Date("2026-07-14T08:07:00.000Z"),
        },
      ],
    } as WorkItemRecord
    const callOrder: string[] = []
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () =>
          Effect.succeed([openIssue(10), openIssue(11), openIssue(12)]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () =>
          Effect.succeed([needsHuman, interrupted, failed]),
        retry: (workItemId) =>
          Effect.sync(() => {
            callOrder.push(workItemId)
            const source =
              workItemId === failed.id
                ? failed
                : workItemId === interrupted.id
                  ? interrupted
                  : needsHuman
            return {
              ...source,
              state: source.state === "needs_human" ? "review" : source.state,
              stepRuns: [
                ...source.stepRuns,
                {
                  ...source.stepRuns[0]!,
                  id: `${workItemId}-retry`,
                  status: "queued",
                  finishedAt: null,
                },
              ],
            } as WorkItemRecord
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation RetryAll($repositoryId: ID!) {
          retryWorkItems(repositoryId: $repositoryId, selector: { allRetryable: true }) {
            results {
              __typename
              ... on RetryWorkItemsRetried {
                issueNumber
                workItem { id state status }
              }
            }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(callOrder).toEqual([failed.id, interrupted.id, needsHuman.id])
    expect(await response.json()).toEqual({
      data: {
        retryWorkItems: {
          results: [
            {
              __typename: "RetryWorkItemsRetried",
              issueNumber: 10,
              workItem: {
                id: failed.id,
                state: "IMPLEMENT",
                status: "QUEUED",
              },
            },
            {
              __typename: "RetryWorkItemsRetried",
              issueNumber: 11,
              workItem: {
                id: interrupted.id,
                state: "COMMIT",
                status: "QUEUED",
              },
            },
            {
              __typename: "RetryWorkItemsRetried",
              issueNumber: 12,
              workItem: {
                id: needsHuman.id,
                state: "REVIEW",
                status: "QUEUED",
              },
            },
          ],
        },
      },
    })
  })

  test("retryWorkItems treats Worker Slot exhaustion as a successful Retry", async () => {
    const waiting = {
      ...workItem,
      waitingSince: new Date("2026-07-14T08:05:00.000Z"),
      holdsWorkerSlot: false,
      stepRuns: [
        {
          ...workItem.stepRuns[0]!,
          status: "failed",
          finishedAt: new Date("2026-07-14T08:04:00.000Z"),
        },
      ],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () => Effect.succeed([waiting]),
        retry: () => Effect.succeed(waiting),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation RetryIssue($repositoryId: ID!) {
          retryWorkItems(repositoryId: $repositoryId, selector: { nativeId: "42" }) {
            results {
              __typename
              ... on RetryWorkItemsRetried {
                workItem { id status }
              }
            }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        retryWorkItems: {
          results: [
            {
              __typename: "RetryWorkItemsRetried",
              workItem: {
                id: waiting.id,
                status: "WAITING_FOR_WORKER_SLOT",
              },
            },
          ],
        },
      },
    })
  })

  test("retryWorkItems continues after ineligible races and concurrent Retry", async () => {
    const first = {
      ...workItem,
      id: "wi-first",
      issueNumber: 10,
      issueSource: {
        tracker: "github",
        nativeId: "10",
        displayId: "10",
        url: "https://github.com/acme/widgets/issues/10",
      },
      stepRuns: [
        {
          ...workItem.stepRuns[0]!,
          status: "failed",
          finishedAt: new Date("2026-07-14T08:05:00.000Z"),
        },
      ],
    } as WorkItemRecord
    const second = {
      ...first,
      id: "wi-second",
      issueNumber: 11,
      issueSource: {
        tracker: "github",
        nativeId: "11",
        displayId: "11",
        url: "https://github.com/acme/widgets/issues/11",
      },
    }
    const third = {
      ...first,
      id: "wi-third",
      issueNumber: 12,
      issueSource: {
        tracker: "github",
        nativeId: "12",
        displayId: "12",
        url: "https://github.com/acme/widgets/issues/12",
      },
    }
    const retried = {
      ...third,
      stepRuns: [
        ...third.stepRuns,
        {
          ...third.stepRuns[0]!,
          id: "srun-retried",
          status: "queued",
          finishedAt: null,
        },
      ],
    } as WorkItemRecord
    const callOrder: string[] = []
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () =>
          Effect.succeed([openIssue(10), openIssue(11), openIssue(12)]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () =>
          Effect.succeed([first, second, third]),
        retry: (workItemId) =>
          Effect.gen(function* () {
            callOrder.push(workItemId)
            if (workItemId === first.id) {
              return yield* new RetryNotEligibleError({
                workItemId,
                reason: "paused",
              })
            }
            if (workItemId === second.id) {
              return yield* new ActiveStepRunExistsError({
                workItemId,
                stepRunId: "srun-active",
                status: "running",
              })
            }
            return retried
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation RetryAll($repositoryId: ID!) {
          retryWorkItems(repositoryId: $repositoryId, selector: { allRetryable: true }) {
            results {
              __typename
              ... on RetryWorkItemsRetried {
                issueNumber
                workItem { id }
              }
              ... on RetryWorkItemsSkipped {
                issueNumber
                reason { code }
              }
              ... on RetryWorkItemsFailed {
                issueNumber
                error { code }
              }
            }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(callOrder).toEqual([first.id, second.id, third.id])
    expect(await response.json()).toEqual({
      data: {
        retryWorkItems: {
          results: [
            {
              __typename: "RetryWorkItemsSkipped",
              issueNumber: 10,
              reason: { code: "RETRY_NOT_ELIGIBLE" },
            },
            {
              __typename: "RetryWorkItemsFailed",
              issueNumber: 11,
              error: { code: "ACTIVE_STEP_RUN_EXISTS" },
            },
            {
              __typename: "RetryWorkItemsRetried",
              issueNumber: 12,
              workItem: { id: third.id },
            },
          ],
        },
      },
    })
  })

  test("retryWorkItems all-retryable reports LIMIT_REACHED and DEFERRED without retrying past policy", async () => {
    const limited = {
      ...workItem,
      id: "wi-limited",
      issueNumber: 10,
      issueSource: {
        tracker: "github",
        nativeId: "10",
        displayId: "10",
        url: "https://github.com/acme/widgets/issues/10",
      },
      stepRuns: [
        {
          ...workItem.stepRuns[0]!,
          status: "failed",
          finishedAt: new Date("2026-07-14T08:05:00.000Z"),
        },
      ],
    } as WorkItemRecord
    const deferred = {
      ...limited,
      id: "wi-deferred",
      issueNumber: 11,
      issueSource: {
        tracker: "github",
        nativeId: "11",
        displayId: "11",
        url: "https://github.com/acme/widgets/issues/11",
      },
    }
    const retryAt = Date.parse("2026-08-15T13:00:00.000Z")
    const seen: Array<{ id: string; autonomous?: number }> = []
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () => Effect.succeed([openIssue(10), openIssue(11)]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () => Effect.succeed([limited, deferred]),
        retry: (workItemId, options) =>
          Effect.gen(function* () {
            seen.push({
              id: workItemId,
              autonomous: options?.autonomous?.maxRetries,
            })
            if (workItemId === limited.id) {
              return yield* new AutonomousRetryLimitReachedError({
                workItemId,
                used: 3,
                max: 3,
              })
            }
            return yield* new AutonomousRetryDeferredError({
              workItemId,
              retryAt,
            })
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation RetryAll($repositoryId: ID!) {
          retryWorkItems(
            repositoryId: $repositoryId
            selector: { allRetryable: true }
            maxAutonomousRetries: 3
          ) {
            results {
              __typename
              ... on RetryWorkItemsLimitReached {
                issueNumber
                reason { code }
                workItem { canRetry }
              }
              ... on RetryWorkItemsDeferred {
                issueNumber
                retryAt
                reason { code }
              }
            }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(seen).toEqual([
      { id: limited.id, autonomous: 3 },
      { id: deferred.id, autonomous: 3 },
    ])
    expect(await response.json()).toEqual({
      data: {
        retryWorkItems: {
          results: [
            {
              __typename: "RetryWorkItemsLimitReached",
              issueNumber: 10,
              reason: { code: "LIMIT_REACHED" },
              workItem: { canRetry: true },
            },
            {
              __typename: "RetryWorkItemsDeferred",
              issueNumber: 11,
              retryAt: "2026-08-15T13:00:00.000Z",
              reason: { code: "DEFERRED" },
            },
          ],
        },
      },
    })
  })

  test("retryWorkItems verifies a Work Item belongs to the selected Repository", async () => {
    const foreign = {
      ...workItem,
      repositoryId: "repo-other",
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        getWorkItem: () => Effect.succeed(foreign),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation RetryOne($repositoryId: ID!, $workItemId: ID!) {
          retryWorkItems(
            repositoryId: $repositoryId
            selector: { workItemId: $workItemId }
          ) {
            results { __typename }
          }
        }`,
        variables: {
          repositoryId: repository.id,
          workItemId: foreign.id,
        },
      }),
    )

    const body = (await response.json()) as {
      errors: Array<{ extensions: { code: string } }>
    }
    expect(body.errors[0]?.extensions.code).toBe("WORK_ITEM_NOT_IN_REPOSITORY")
  })

  test("retryWorkItems rejects an Issue with no unfinished Work Item", async () => {
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        listWorkItemsForIssue: () =>
          Effect.succeed([
            {
              ...workItem,
              state: "complete",
              stepRuns: [
                {
                  ...workItem.stepRuns[0]!,
                  status: "succeeded",
                  finishedAt: new Date("2026-07-14T08:05:00.000Z"),
                },
              ],
            } as WorkItemRecord,
          ]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation RetryIssue($repositoryId: ID!) {
          retryWorkItems(repositoryId: $repositoryId, selector: { nativeId: "42" }) {
            results { __typename }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    const body = (await response.json()) as {
      errors: Array<{ extensions: { code: string } }>
    }
    expect(body.errors[0]?.extensions.code).toBe("NO_UNFINISHED_WORK_ITEM")
  })

  test("retryWorkItems stops on operation-level failure after earlier success", async () => {
    const first = {
      ...workItem,
      id: "wi-first",
      issueNumber: 10,
      issueSource: {
        tracker: "github",
        nativeId: "10",
        displayId: "10",
        url: "https://github.com/acme/widgets/issues/10",
      },
      stepRuns: [
        {
          ...workItem.stepRuns[0]!,
          status: "failed",
          finishedAt: new Date("2026-07-14T08:05:00.000Z"),
        },
      ],
    } as WorkItemRecord
    const second = {
      ...first,
      id: "wi-second",
      issueNumber: 11,
      issueSource: {
        tracker: "github",
        nativeId: "11",
        displayId: "11",
        url: "https://github.com/acme/widgets/issues/11",
      },
    }
    const retried = {
      ...first,
      stepRuns: [
        ...first.stepRuns,
        {
          ...first.stepRuns[0]!,
          id: "srun-retried",
          status: "queued",
          finishedAt: null,
        },
      ],
    } as WorkItemRecord
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listIssues: () => Effect.succeed([openIssue(10), openIssue(11)]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () => Effect.succeed([first, second]),
        retry: (workItemId) =>
          workItemId === first.id
            ? Effect.succeed(retried)
            : Effect.fail(
                new EnqueueError({
                  queue: "work-item-steps",
                  message: "queue infrastructure failed",
                }),
              ),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation RetryAll($repositoryId: ID!) {
          retryWorkItems(repositoryId: $repositoryId, selector: { allRetryable: true }) {
            results { __typename }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )

    expect(await response.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          message: "queue infrastructure failed",
          extensions: expect.objectContaining({
            code: "ENQUEUE_ERROR",
          }),
        }),
      ],
    })
  })

  test("accepts a Refresh Job for a Paused Repository without reconciling", async () => {
    const jobId = makeJobId()
    let enqueued:
      | {
          queue: string
          payload: Record<string, unknown>
          retryLimit: number | undefined
        }
      | undefined
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {
        findSecret: () => Effect.die("must not inspect the vault on accept"),
      },
      {
        enqueue: (queueName, payload, options) =>
          Effect.sync(() => {
            enqueued = {
              queue: queueName,
              payload,
              retryLimit: options?.retryLimit,
            }
            return jobId
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation RefreshRepository($repositoryId: ID!) {
          refreshRepository(repositoryId: $repositoryId) {
            id
            repositoryId
          }
        }`,
        variables: {
          repositoryId: repository.id,
        },
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: {
        refreshRepository: {
          id: jobId,
          repositoryId: repository.id,
        },
      },
    })
    expect(repository.paused).toBe(true)
    expect(enqueued).toEqual({
      queue: "issue-refresh",
      payload: {
        _tag: "refresh-repository",
        repositoryId: repository.id,
      },
      retryLimit: 1,
    })
  })

  test("accepts a Refresh Job with ambient GitHub authentication", async () => {
    const jobId = makeJobId()
    let enqueued = false
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {
        enabled: false,
        findSecret: () => Effect.die("must not inspect the vault"),
      },
      {
        enqueue: () => {
          enqueued = true
          return Effect.succeed(jobId)
        },
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation {
          refreshRepository(repositoryId: "${repository.id}") {
            id
            repositoryId
          }
        }`,
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        refreshRepository: {
          id: jobId,
          repositoryId: repository.id,
        },
      },
    })
    expect(enqueued).toBe(true)
  })

  test("bounds repositoryCredentials wait when Keymaxxer never resolves", async () => {
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {
        findSecrets: () => Effect.never,
      },
    )

    const started = Date.now()
    const response = await createGraphqlApi(runtime, {
      keymaxxerMetadataTimeout: Duration.millis(50),
    }).fetch(
      graphqlRequest({
        query: `query {
          repositoryCredentials {
            repositoryId
            configured
          }
        }`,
      }),
    )
    const elapsedMs = Date.now() - started

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          message: expect.stringMatching(
            /Keymaxxer did not respond in time|vault unlock|secret-use approval/i,
          ),
          extensions: { code: "KEYMAXXER_ERROR" },
        }),
      ],
    })
    expect(elapsedMs).toBeLessThan(2_000)
  })

  test("GitLab repositoryCredentials falls through to ambient when vault never resolves", async () => {
    const gitlabRepository = {
      ...repository,
      forge: "gitlab" as const,
      forgeHost: "git.drupalcode.org",
      projectPath: "project/oauth_client",
    }
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([gitlabRepository]),
      },
      {
        findSecrets: () => Effect.never,
      },
      {},
      {},
      {},
      {},
      {},
      {
        hasCredentials: () => Effect.succeed(true),
        hasAmbientCredentials: () => Effect.succeed(true),
      },
    )

    const started = Date.now()
    const response = await createGraphqlApi(runtime, {
      keymaxxerMetadataTimeout: Duration.millis(50),
    }).fetch(
      graphqlRequest({
        query: `query {
          repositoryCredentials { repositoryId configured }
        }`,
      }),
    )
    const elapsedMs = Date.now() - started

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: {
        repositoryCredentials: [
          { repositoryId: repository.id, configured: true },
        ],
      },
    })
    expect(elapsedMs).toBeLessThan(2_000)
  })

  test("activates GitLab polling via ambient after vault metadata timeout", async () => {
    let ensured = false
    await runtime.dispose()
    runtime = makeRuntime(
      {
        addRepository: (input) =>
          Effect.succeed({ ...repository, ...input, paused: true }),
      },
      {
        findSecret: ({ provider }) =>
          provider === "gitlab" ? Effect.never : Effect.succeed(null),
      },
      {
        ensureKeyed: () => {
          ensured = true
          return Effect.succeed({ jobId: makeJobId(), created: true })
        },
        enqueue: () => Effect.succeed(makeJobId()),
      },
      {},
      {},
      {},
      {},
      {
        hasCredentials: () => Effect.succeed(true),
        hasAmbientCredentials: () => Effect.succeed(true),
      },
    )

    const started = Date.now()
    const response = await createGraphqlApi(runtime, {
      keymaxxerMetadataTimeout: Duration.millis(50),
    }).fetch(
      graphqlRequest({
        query: `mutation AddRepository($input: AddRepositoryInput!) {
          addRepository(input: $input) { id }
        }`,
        variables: {
          input: {
            forge: "gitlab",
            forgeHost: "git.drupalcode.org",
            projectPath: "project/oauth_client",
            localPath: "/tmp/oauth_client",
            isBare: false,
          },
        },
      }),
    )
    const elapsedMs = Date.now() - started

    expect(await response.json()).toEqual({
      data: { addRepository: { id: repository.id } },
    })
    expect(ensured).toBe(true)
    expect(elapsedMs).toBeLessThan(2_000)
  })

  test("rejects refresh for an unknown repository without enqueueing", async () => {
    let enqueued = false
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {
        enqueue: () => {
          enqueued = true
          return Effect.succeed(makeJobId())
        },
      },
    )
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation {
          refreshRepository(repositoryId: "missing") { id repositoryId }
        }`,
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          message: "Repository not found: missing",
          extensions: { code: "REPOSITORY_NOT_FOUND" },
        }),
      ],
    })
    expect(enqueued).toBe(false)
  })

  test("accepts a Refresh Job without inspecting Keymaxxer credentials", async () => {
    const jobId = makeJobId()
    let enqueued = false
    let vaultInspected = false
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {
        findSecret: () =>
          Effect.sync(() => {
            vaultInspected = true
            return null
          }),
        findSecrets: () =>
          Effect.sync(() => {
            vaultInspected = true
            return []
          }),
      },
      {
        enqueue: () => {
          enqueued = true
          return Effect.succeed(jobId)
        },
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation {
          refreshRepository(repositoryId: "${repository.id}") {
            id
            repositoryId
          }
        }`,
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: {
        refreshRepository: {
          id: jobId,
          repositoryId: repository.id,
        },
      },
    })
    expect(enqueued).toBe(true)
    expect(vaultInspected).toBe(false)
  })

  test("reports enqueue failure without accepting a Refresh Job", async () => {
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {
        enqueue: () =>
          Effect.fail(
            new EnqueueError({
              queue: "issue-refresh",
              message: "queue unavailable",
            }),
          ),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation {
          refreshRepository(repositoryId: "${repository.id}") {
            id
            repositoryId
          }
        }`,
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          message: "queue unavailable",
          extensions: { code: "ENQUEUE_ERROR" },
        }),
      ],
    })
  })

  test("streams Repository-specific issue invalidations", async () => {
    await runtime.dispose()
    runtime = makeRuntime({
      issueChanges: Stream.make(
        repository.id,
        "repo-01J11111111111111111111111",
      ),
    })

    const response = await createGraphqlApi(runtime).fetch(
      new Request("http://127.0.0.1:6056/graphql", {
        method: "POST",
        headers: {
          accept: "text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          query: `subscription {
            issuesChanged(repositoryId: "${repository.id}")
          }`,
        }),
      }),
    )

    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    const body = await response.text()
    expect(body).toContain('"data":{"issuesChanged":true}')
    expect(body.match(/"data":\{"issuesChanged":true\}/g)?.length).toBe(1)
  })

  test("streams aggregate issue invalidations with Repository IDs", async () => {
    const otherRepositoryId = "repo-01J11111111111111111111111"
    await runtime.dispose()
    runtime = makeRuntime({
      issueChanges: Stream.make(repository.id, otherRepositoryId),
    })

    const response = await createGraphqlApi(runtime).fetch(
      new Request("http://127.0.0.1:6056/graphql", {
        method: "POST",
        headers: {
          accept: "text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          query: "subscription { repositoryIssuesChanged }",
        }),
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.text()).toContain(
      `"data":{"repositoryIssuesChanged":"${otherRepositoryId}"}`,
    )
  })

  test("streams aggregate Work Item invalidations with Repository IDs", async () => {
    const otherRepositoryId = "repo-01J11111111111111111111111"
    await runtime.dispose()
    runtime = makeRuntime({
      workItemChanges: Stream.make(repository.id, otherRepositoryId),
    })

    const response = await createGraphqlApi(runtime).fetch(
      new Request("http://127.0.0.1:6056/graphql", {
        method: "POST",
        headers: {
          accept: "text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          query: "subscription { repositoryWorkItemsChanged }",
        }),
      }),
    )

    expect(response.status).toBe(200)
    const body = await response.text()
    expect(body).toContain(
      `"data":{"repositoryWorkItemsChanged":"${repository.id}"}`,
    )
    expect(body).toContain(
      `"data":{"repositoryWorkItemsChanged":"${otherRepositoryId}"}`,
    )
  })

  test("accepts same-origin browser requests", async () => {
    const response = await createGraphqlApi(runtime).fetch(
      addRepositoryRequest("http://127.0.0.1:6056"),
    )

    expect(response.status).toBe(200)
  })

  test("rejects cross-origin browser requests", async () => {
    const response = await createGraphqlApi(runtime).fetch(
      addRepositoryRequest("https://malicious.example"),
    )

    expect(response.status).toBe(403)
  })

  test("committedPullRequestsCount aggregates via lifecycle with ISO bounds", async () => {
    const calls: Array<{ fromMs: number; toMs: number }> = []
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        countCommittedPullRequests: (fromMs, toMs) => {
          calls.push({ fromMs, toMs })
          return Effect.succeed(3)
        },
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query Count($from: String!, $to: String!) {
          committedPullRequestsCount(from: $from, to: $to)
        }`,
        variables: {
          from: "2026-07-18T00:00:00.000Z",
          to: "2026-07-19T00:00:00.000Z",
        },
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: { committedPullRequestsCount: 3 },
    })
    expect(calls).toEqual([
      {
        fromMs: Date.parse("2026-07-18T00:00:00.000Z"),
        toMs: Date.parse("2026-07-19T00:00:00.000Z"),
      },
    ])
  })

  test("committedPullRequestsCount rejects invalid ISO instants", async () => {
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query Count($from: String!, $to: String!) {
          committedPullRequestsCount(from: $from, to: $to)
        }`,
        variables: {
          from: "not-a-date",
          to: "2026-07-19T00:00:00.000Z",
        },
      }),
    )

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      errors?: ReadonlyArray<{ message: string }>
    }
    expect(body.errors?.[0]?.message).toContain("Invalid ISO instant for from")
  })

  test("timingHistory passes completion bounds and preserves millisecond timestamps", async () => {
    const calls: Array<{
      repositoryId: string | null
      fromMs: number | null
      toMs: number
      agentBackend: string | null
      model: string | null
      unknownModel: boolean
    }> = []
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        timingHistory: (filter) => {
          calls.push(filter)
          return Effect.succeed({
            items: [
              {
                id: "wi-timing",
                repositoryId: "repo",
                repository: "owner/repo",
                displayId: "RFA-1",
                title: "Pre-commit example",
                origin: "issue",
                agentBackend: "opencode",
                models: ["anthropic/claude-sonnet"],
                modelHistory: "partial" as const,
                createdAt: 1780000000000,
                completedAt: 1780000600000,
                attempts: [
                  {
                    id: "run",
                    step: "pre_commit",
                    status: "succeeded",
                    queuedAt: 1780000001000,
                    startedAt: 1780000002000,
                    finishedAt: 1780000600000,
                    sessionWaitMs: 1000,
                    reasonCode: null,
                  },
                ],
              },
            ],
            choices: {
              agentBackends: ["opencode"],
              models: [
                { agentBackend: "opencode", model: "anthropic/claude-sonnet" },
              ],
              hasUnknownModel: true,
            },
          })
        },
      },
    )
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
      timingHistory(repositoryId: "repo", to: "2026-07-19T00:00:00.000Z", agentBackend: " opencode ", model: " anthropic/claude-sonnet ") {
        items { id agentBackend models modelHistory createdAt completedAt attempts { step startedAt finishedAt sessionWaitMs } }
        choices { agentBackends models { agentBackend model } hasUnknownModel }
      }
    }`,
      }),
    )
    expect(await response.json()).toEqual({
      data: {
        timingHistory: {
          items: [
            {
              id: "wi-timing",
              agentBackend: "opencode",
              models: ["anthropic/claude-sonnet"],
              modelHistory: "PARTIAL",
              createdAt: 1780000000000,
              completedAt: 1780000600000,
              attempts: [
                {
                  step: "pre_commit",
                  startedAt: 1780000002000,
                  finishedAt: 1780000600000,
                  sessionWaitMs: 1000,
                },
              ],
            },
          ],
          choices: {
            agentBackends: ["opencode"],
            models: [
              { agentBackend: "opencode", model: "anthropic/claude-sonnet" },
            ],
            hasUnknownModel: true,
          },
        },
      },
    })
    expect(calls).toEqual([
      {
        repositoryId: "repo",
        fromMs: null,
        toMs: Date.parse("2026-07-19T00:00:00.000Z"),
        agentBackend: "opencode",
        model: "anthropic/claude-sonnet",
        unknownModel: false,
      },
    ])
  })

  test("timingHistory rejects invalid or reversed completion bounds", async () => {
    for (const from of ["not-a-date", "2026-07-20T00:00:00.000Z"]) {
      const response = await createGraphqlApi(runtime).fetch(
        graphqlRequest({
          query: `query($from: String!) { timingHistory(from: $from, to: "2026-07-19T00:00:00.000Z") { items { id } } }`,
          variables: { from },
        }),
      )
      const body = await response.json()
      expect(body).toMatchObject({
        errors: [{ extensions: { code: "BAD_USER_INPUT" } }],
      })
    }
  })

  test("timingHistory rejects oversized identities and contradictory model filters", async () => {
    for (const query of [
      `query { timingHistory(to: "2026-07-19T00:00:00.000Z", model: "${"m".repeat(2049)}") { items { id } } }`,
      `query { timingHistory(to: "2026-07-19T00:00:00.000Z", agentBackend: "${"b".repeat(65)}") { items { id } } }`,
      `query { timingHistory(to: "2026-07-19T00:00:00.000Z", model: "provider/model", unknownModel: true) { items { id } } }`,
    ]) {
      const response = await createGraphqlApi(runtime).fetch(
        graphqlRequest({ query }),
      )
      const body = await response.json()
      expect(body).toMatchObject({
        errors: [{ extensions: { code: "BAD_USER_INPUT" } }],
      })
    }
  })

  test("session returns null for unknown Work Item", async () => {
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        getWorkItem: () =>
          Effect.fail(new WorkItemNotFoundError({ workItemId: "wi-missing" })),
      },
      {
        getSessionTelemetry: () => Effect.die("telemetry must not run"),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query Session($workItemId: ID!) {
          session(workItemId: $workItemId) { id availability }
        }`,
        variables: { workItemId: "wi-missing" },
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: { session: null },
    })
  })

  test("session returns AVAILABLE usage for Work Item Session", async () => {
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        getWorkItem: () =>
          Effect.succeed({
            ...workItem,
            sessionId: "ses_owned",
          }),
      },
      {
        getSessionTelemetry: (input) =>
          Effect.succeed({
            id: input.sessionId ?? "",
            availability: "available",
            backend: { id: "opencode", label: "OpenCode" },
            model: {
              providerId: "openai",
              id: "gpt-5.5",
              thinkingLevel: "xhigh",
            },
            tokens: {
              input: 100,
              output: 20,
              reasoning: 5,
              cacheRead: 50,
              cacheWrite: 10,
            },
            cost: 1.25,
            createdAt: "2026-07-14T08:00:00.000Z",
            updatedAt: "2026-07-14T09:00:00.000Z",
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query Session($workItemId: ID!) {
          session(workItemId: $workItemId) {
            id
            availability
            backend { id label }
            model { providerId id thinkingLevel }
            tokens { input output reasoning cacheRead cacheWrite }
            cost
            createdAt
            updatedAt
          }
        }`,
        variables: { workItemId: workItem.id },
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: {
        session: {
          id: "ses_owned",
          availability: "AVAILABLE",
          backend: { id: "opencode", label: "OpenCode" },
          model: {
            providerId: "openai",
            id: "gpt-5.5",
            thinkingLevel: "xhigh",
          },
          tokens: {
            input: 100,
            output: 20,
            reasoning: 5,
            cacheRead: 50,
            cacheWrite: 10,
          },
          cost: 1.25,
          createdAt: "2026-07-14T08:00:00.000Z",
          updatedAt: "2026-07-14T09:00:00.000Z",
        },
      },
    })
  })

  test("session returns MISSING with null metrics when Session row is gone", async () => {
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        getWorkItem: () =>
          Effect.succeed({
            ...workItem,
            sessionId: "ses_missing",
          }),
      },
      {
        getSessionTelemetry: (input) =>
          Effect.succeed({
            id: input.sessionId ?? "",
            availability: "missing",
            backend: { id: "opencode", label: "OpenCode" },
            model: null,
            tokens: null,
            cost: null,
            createdAt: null,
            updatedAt: null,
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query Session($workItemId: ID!) {
          session(workItemId: $workItemId) {
            id
            availability
            backend { label }
            model { id }
            tokens { input }
            cost
            createdAt
            updatedAt
          }
        }`,
        variables: { workItemId: workItem.id },
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: {
        session: {
          id: "ses_missing",
          availability: "MISSING",
          backend: { label: "OpenCode" },
          model: null,
          tokens: null,
          cost: null,
          createdAt: null,
          updatedAt: null,
        },
      },
    })
  })

  test("session returns UNAVAILABLE with null metrics on lock/read failure", async () => {
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        getWorkItem: () =>
          Effect.succeed({
            ...workItem,
            sessionId: "ses_locked",
          }),
      },
      {
        getSessionTelemetry: (input) =>
          Effect.succeed({
            id: input.sessionId ?? "",
            availability: "unavailable",
            backend: { id: "opencode", label: "OpenCode" },
            model: null,
            tokens: null,
            cost: null,
            createdAt: null,
            updatedAt: null,
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query Session($workItemId: ID!) {
          session(workItemId: $workItemId) {
            id
            availability
            backend { label }
            model { id }
            tokens { input }
            cost
          }
        }`,
        variables: { workItemId: workItem.id },
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: {
        session: {
          id: "ses_locked",
          availability: "UNAVAILABLE",
          backend: { label: "OpenCode" },
          model: null,
          tokens: null,
          cost: null,
        },
      },
    })
  })

  test("session returns UNSUPPORTED when backend has no telemetry capability", async () => {
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        getWorkItem: () =>
          Effect.succeed({
            ...workItem,
            agentBackend: "opencode",
            sessionId: "ses_any",
          }),
      },
      {
        getSessionTelemetry: (input) =>
          Effect.succeed({
            id: input.sessionId ?? "",
            availability: "unsupported",
            backend: { id: "opencode", label: "OpenCode" },
            model: null,
            tokens: null,
            cost: null,
            createdAt: null,
            updatedAt: null,
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query Session($workItemId: ID!) {
          session(workItemId: $workItemId) {
            id
            availability
            backend { id label }
            model { id }
            cost
          }
        }`,
        variables: { workItemId: workItem.id },
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: {
        session: {
          id: "ses_any",
          availability: "UNSUPPORTED",
          backend: { id: "opencode", label: "OpenCode" },
          model: null,
          cost: null,
        },
      },
    })
  })

  test("session reports whether Agent Turn Tail is supported", async () => {
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        getWorkItem: () =>
          Effect.succeed({
            ...workItem,
            sessionId: "ses_owned",
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query Session($workItemId: ID!) {
          session(workItemId: $workItemId) { agentTurnTailSupported }
        }`,
        variables: { workItemId: workItem.id },
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: { session: { agentTurnTailSupported: true } },
    })
  })

  test("session reports Open in OpenCode only for a resolvable OpenCode session", async () => {
    const requested: string[] = []
    let paired = false
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        getWorkItem: () =>
          Effect.succeed({
            ...workItem,
            sessionId: "ses_owned",
          }),
      },
    )

    const api = createGraphqlApi(runtime, {
      resolveOpenCodeSessionUrl: async ({ sessionId }) => {
        requested.push(sessionId)
        return "http://127.0.0.1:1/server/x/session/ses_owned"
      },
      prepareOpenCodeSessionHandoff: async () => {
        paired = true
        return {
          connectUrl: "http://127.0.0.1:1/auth/connect/not-minted-here",
          sessionUrl: "http://127.0.0.1:1/server/x/session/ses_owned",
        }
      },
    })

    const usage = await api.fetch(
      graphqlRequest({
        query: `query Session($workItemId: ID!) {
          session(workItemId: $workItemId) { availability }
        }`,
        variables: { workItemId: workItem.id },
      }),
    )
    expect(await usage.json()).toMatchObject({
      data: { session: { availability: expect.any(String) } },
    })
    expect(requested).toEqual([])

    const opened = await api.fetch(
      graphqlRequest({
        query: `query Session($workItemId: ID!) {
          session(workItemId: $workItemId) { canOpenInOpenCode openCodeSessionUrl }
        }`,
        variables: { workItemId: workItem.id },
      }),
    )

    expect(opened.status).toBe(200)
    expect(await opened.json()).toEqual({
      data: {
        session: {
          canOpenInOpenCode: true,
          openCodeSessionUrl: "http://127.0.0.1:1/server/x/session/ses_owned",
        },
      },
    })
    expect(requested).toEqual(["ses_owned"])
    expect(paired).toBe(false)

    let grokRequested = false
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        getWorkItem: () =>
          Effect.succeed({
            ...workItem,
            agentBackend: "grok",
            sessionId: "ses_owned",
          }),
      },
    )
    const otherBackend = await createGraphqlApi(runtime, {
      resolveOpenCodeSessionUrl: async () => {
        grokRequested = true
        return "http://127.0.0.1:1/server/x/session/ses_owned"
      },
    }).fetch(
      graphqlRequest({
        query: `query Session($workItemId: ID!) {
          session(workItemId: $workItemId) { canOpenInOpenCode openCodeSessionUrl }
        }`,
        variables: { workItemId: workItem.id },
      }),
    )
    expect(otherBackend.status).toBe(200)
    expect(await otherBackend.json()).toEqual({
      data: { session: { canOpenInOpenCode: false, openCodeSessionUrl: null } },
    })
    expect(grokRequested).toBe(false)
  })

  test("session omits Open in OpenCode when the server cannot be resolved", async () => {
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        getWorkItem: () =>
          Effect.succeed({
            ...workItem,
            sessionId: "ses_owned",
          }),
      },
    )
    const response = await createGraphqlApi(runtime, {
      resolveOpenCodeSessionUrl: async () => null,
    }).fetch(
      graphqlRequest({
        query: `query Session($workItemId: ID!) {
          session(workItemId: $workItemId) { canOpenInOpenCode openCodeSessionUrl }
        }`,
        variables: { workItemId: workItem.id },
      }),
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: { session: { canOpenInOpenCode: false, openCodeSessionUrl: null } },
    })
  })

  test("Connect to OpenCode mints a handoff only from the click mutation", async () => {
    const password = "reusable-server-password"
    const capability = "http://127.0.0.1:9/mcp/secret"
    let pairCalls = 0
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        getWorkItem: () =>
          Effect.succeed({
            ...workItem,
            sessionId: "ses_owned",
          }),
      },
    )
    const api = createGraphqlApi(runtime, {
      prepareOpenCodeSessionHandoff: async ({ sessionId }) => {
        pairCalls += 1
        return {
          connectUrl: `http://127.0.0.1:49374/auth/connect/Ejv80WeudfkqaqHV2ZupcQ`,
          sessionUrl: `http://127.0.0.1:49374/server/aHR0cDovLzEyNy4wLjAuMTo0OTM3NA/session/${sessionId}`,
        }
      },
    })
    const listed = await api.fetch(
      graphqlRequest({
        query: `query Session($workItemId: ID!) {
          session(workItemId: $workItemId) { canOpenInOpenCode openCodeSessionUrl }
        }`,
        variables: { workItemId: workItem.id },
      }),
    )
    expect(listed.status).toBe(200)
    expect(pairCalls).toBe(0)

    const launched = await api.fetch(
      graphqlRequest({
        query: `mutation Open($workItemId: ID!) {
          openOpenCodeSession(workItemId: $workItemId) {
            connectUrl
            sessionUrl
            unavailableReason
          }
        }`,
        variables: { workItemId: workItem.id },
      }),
    )
    expect(launched.status).toBe(200)
    const body = await launched.json()
    expect(body).toEqual({
      data: {
        openOpenCodeSession: {
          connectUrl:
            "http://127.0.0.1:49374/auth/connect/Ejv80WeudfkqaqHV2ZupcQ",
          sessionUrl:
            "http://127.0.0.1:49374/server/aHR0cDovLzEyNy4wLjAuMTo0OTM3NA/session/ses_owned",
          unavailableReason: null,
        },
      },
    })
    expect(pairCalls).toBe(1)
    const serialized = JSON.stringify(body)
    expect(serialized).not.toContain(password)
    expect(serialized).not.toContain(capability)
  })

  test("a failed handoff returns a reason and no URL", async () => {
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        getWorkItem: () =>
          Effect.succeed({
            ...workItem,
            sessionId: "ses_owned",
          }),
      },
    )
    const response = await createGraphqlApi(runtime, {
      prepareOpenCodeSessionHandoff: async () => ({
        unavailableReason:
          "The harness-owned OpenCode server is unavailable. Keymaxxer is enabled, so this request was not sent to the shared OpenCode service. Restart the harness.",
      }),
    }).fetch(
      graphqlRequest({
        query: `mutation Open($workItemId: ID!) {
          openOpenCodeSession(workItemId: $workItemId) {
            connectUrl
            sessionUrl
            unavailableReason
          }
        }`,
        variables: { workItemId: workItem.id },
      }),
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: {
        openOpenCodeSession: {
          connectUrl: null,
          sessionUrl: null,
          unavailableReason:
            "The harness-owned OpenCode server is unavailable. Keymaxxer is enabled, so this request was not sent to the shared OpenCode service. Restart the harness.",
        },
      },
    })
  })

  test("session reports Agent Turn Tail supported for Grok Build", async () => {
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        getWorkItem: () =>
          Effect.succeed({
            ...workItem,
            agentBackend: "grok",
            sessionId: "ses_owned",
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query Session($workItemId: ID!) {
          session(workItemId: $workItemId) { agentTurnTailSupported }
        }`,
        variables: { workItemId: workItem.id },
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: { session: { agentTurnTailSupported: true } },
    })
  })

  test("session reports Agent Turn Tail supported for Codex Build", async () => {
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        getWorkItem: () =>
          Effect.succeed({
            ...workItem,
            agentBackend: "codex",
            sessionId: "019fab2c-9466-7432-ad16-9de23f94f2db",
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query Session($workItemId: ID!) {
          session(workItemId: $workItemId) { agentTurnTailSupported }
        }`,
        variables: { workItemId: workItem.id },
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: { session: { agentTurnTailSupported: true } },
    })
  })

  test("agentTurnTail returns null for unknown Work Item", async () => {
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        getWorkItem: () =>
          Effect.fail(new WorkItemNotFoundError({ workItemId: "wi-missing" })),
      },
      {
        getAgentTurnTail: () => Effect.die("tail must not run"),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query Tail($workItemId: ID!) {
          agentTurnTail(workItemId: $workItemId) { availability }
        }`,
        variables: { workItemId: "wi-missing" },
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: { agentTurnTail: null },
    })
  })

  test("agentTurnTail returns the latest turn activity", async () => {
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        getWorkItem: () =>
          Effect.succeed({
            ...workItem,
            sessionId: "ses_owned",
          }),
      },
      {
        getAgentTurnTail: () =>
          Effect.succeed({
            availability: "available",
            backend: { id: "opencode", label: "OpenCode" },
            jumpHint: false,
            items: [
              {
                kind: "tool",
                name: "bun test",
                status: "failed",
                at: "2026-08-18T12:00:05.000Z",
              },
              {
                kind: "assistant_text",
                text: "tests failed",
                truncated: false,
                at: "2026-08-18T12:00:06.000Z",
              },
            ],
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query Tail($workItemId: ID!) {
          agentTurnTail(workItemId: $workItemId) {
            availability
            backend { id label }
            jumpHint
            items {
              ... on AgentTurnTailAssistantText { at text truncated }
              ... on AgentTurnTailTool { at name status }
            }
          }
        }`,
        variables: { workItemId: workItem.id },
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: {
        agentTurnTail: {
          availability: "AVAILABLE",
          backend: { id: "opencode", label: "OpenCode" },
          jumpHint: false,
          items: [
            {
              at: "2026-08-18T12:00:05.000Z",
              name: "bun test",
              status: "failed",
            },
            {
              at: "2026-08-18T12:00:06.000Z",
              text: "tests failed",
              truncated: false,
            },
          ],
        },
      },
    })
  })

  test("workItemBySessionId returns backend, Session ID, worktree, and Agent Model for one match", async () => {
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        findWorkItemBySessionId: (sessionId) =>
          Effect.succeed({
            agentBackend: "grok",
            sessionId,
            worktreePath: "/tmp/worktrees/acme-widgets-7",
            agentModel: "amazon-bedrock/au.anthropic.claude-sonnet-5",
            thinkingLevel: "high",
          }),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItemBySessionId($sessionId: String!) {
          workItemBySessionId(sessionId: $sessionId) {
            agentBackend { id label }
            sessionId
            worktreePath
            agentModel
            thinkingLevel
          }
        }`,
        variables: { sessionId: "85312e9f-9c57-42ef-9757-b2512cee57cd" },
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: {
        workItemBySessionId: {
          agentBackend: { id: "grok", label: "Grok Build" },
          sessionId: "85312e9f-9c57-42ef-9757-b2512cee57cd",
          worktreePath: "/tmp/worktrees/acme-widgets-7",
          agentModel: "amazon-bedrock/au.anthropic.claude-sonnet-5",
          thinkingLevel: "high",
        },
      },
    })
  })

  test("workItemBySessionId fails as not found for zero matches", async () => {
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        findWorkItemBySessionId: (sessionId) =>
          Effect.fail(new SessionIdNotFoundError({ sessionId })),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItemBySessionId($sessionId: String!) {
          workItemBySessionId(sessionId: $sessionId) {
            sessionId
          }
        }`,
        variables: { sessionId: "missing-session" },
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          message: "No Work Item owns Session ID: missing-session",
          extensions: {
            code: "SESSION_NOT_FOUND",
            sessionId: "missing-session",
          },
        }),
      ],
    })
  })

  test("workItemBySessionId fails as ambiguous for multiple matches", async () => {
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        findWorkItemBySessionId: (sessionId) =>
          Effect.fail(new SessionIdAmbiguousError({ sessionId })),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query WorkItemBySessionId($sessionId: String!) {
          workItemBySessionId(sessionId: $sessionId) {
            sessionId
          }
        }`,
        variables: { sessionId: "shared-session" },
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          message: "Multiple Work Items own Session ID: shared-session",
          extensions: {
            code: "SESSION_AMBIGUOUS",
            sessionId: "shared-session",
          },
        }),
      ],
    })
  })

  test("HTTP abort interrupts the running resolver Effect and runs cleanup", async () => {
    // Issue #974: GraphQL request cancellation must interrupt Effect execution
    // rather than leaving the fiber detached after the client disconnects.
    let started = false
    let completed = false
    let cleanedUp = false
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        implementNow: () =>
          Effect.gen(function* () {
            started = true
            yield* Effect.sleep("30 seconds")
            completed = true
            return workItem
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                cleanedUp = true
              }),
            ),
          ),
      },
    )

    const controller = new AbortController()
    const fetchPromise = createGraphqlApi(runtime).fetch(
      graphqlRequest(
        {
          query: `mutation ImplementNow($repositoryId: ID!, $nativeId: String!) {
            implementNow(repositoryId: $repositoryId, nativeId: $nativeId) {
              id
            }
          }`,
          variables: {
            repositoryId: repository.id,
            nativeId: issue.nativeId,
          },
        },
        undefined,
        controller.signal,
      ),
    )

    await waitUntil(() => started)
    controller.abort()

    await expect(fetchPromise).rejects.toMatchObject({
      name: "AbortError",
    })
    await waitUntil(() => cleanedUp)
    expect(completed).toBe(false)
    // Detached continuation must not finish after the abort settles.
    await Bun.sleep(50)
    expect(completed).toBe(false)
    expect(cleanedUp).toBe(true)
  })

  test("HTTP abort is not domain result data and later requests keep normal behavior", async () => {
    let implementCalls = 0
    let firstStarted = false
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        implementNow: () =>
          Effect.gen(function* () {
            implementCalls += 1
            if (implementCalls === 1) {
              firstStarted = true
              yield* Effect.sleep("30 seconds")
            }
            return workItem
          }),
      },
    )

    const api = createGraphqlApi(runtime)
    const controller = new AbortController()
    const aborted = api.fetch(
      graphqlRequest(
        {
          query: `mutation ImplementNow($repositoryId: ID!, $nativeId: String!) {
            implementNow(repositoryId: $repositoryId, nativeId: $nativeId) {
              id state
            }
          }`,
          variables: {
            repositoryId: repository.id,
            nativeId: issue.nativeId,
          },
        },
        undefined,
        controller.signal,
      ),
    )
    await waitUntil(() => firstStarted)
    controller.abort()
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" })

    // Cancelled operation did not return a successful Implement Now payload.
    // A subsequent request without abort retains existing success behavior.
    const response = await api.fetch(
      graphqlRequest({
        query: `mutation ImplementNow($repositoryId: ID!, $nativeId: String!) {
          implementNow(repositoryId: $repositoryId, nativeId: $nativeId) {
            id state
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: {
        implementNow: {
          id: workItem.id,
          state: "CREATE_WORKTREE",
        },
      },
    })
    expect(implementCalls).toBe(2)
  })

  test("domain GraphQL errors still surface when the request is not aborted", async () => {
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {
        implementNow: () =>
          Effect.fail(
            new IssueNotFoundError({
              repositoryId: repository.id,
              issueNumber: issue.issueNumber,
            }),
          ),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation ImplementNow($repositoryId: ID!, $nativeId: String!) {
          implementNow(repositoryId: $repositoryId, nativeId: $nativeId) {
            id
          }
        }`,
        variables: {
          repositoryId: repository.id,
          nativeId: issue.nativeId,
        },
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          message: `Issue #${issue.issueNumber} was not found in repository ${repository.id}`,
          extensions: { code: "ISSUE_NOT_FOUND" },
        }),
      ],
    })
  })

  test("kanbanStatus returns six empty lanes for all repositories", async () => {
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([repository]),
        listIssues: () => Effect.succeed([]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () => Effect.succeed([]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          kanbanStatus {
            repository { id }
            lanes { id label count workItems { workItem { id } } }
          }
        }`,
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        kanbanStatus: {
          repository: null,
          lanes: [
            { id: "QUEUE", label: "Queue", count: 0, workItems: [] },
            { id: "BUILD", label: "Build", count: 0, workItems: [] },
            { id: "REVIEW", label: "Review", count: 0, workItems: [] },
            { id: "PR", label: "PR", count: 0, workItems: [] },
            { id: "ATTENTION", label: "Attention", count: 0, workItems: [] },
            { id: "MERGED", label: "Merged", count: 0, workItems: [] },
          ],
        },
      },
    })
  })

  test("kanbanStatus with zero configured Repositories is a successful empty board", async () => {
    await runtime.dispose()
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([]),
        listIssues: () => Effect.succeed([]),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () => Effect.succeed([]),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          kanbanStatus {
            repository { id }
            lanes { id count workItems { workItem { id } } }
          }
        }`,
      }),
    )

    expect(await response.json()).toEqual({
      data: {
        kanbanStatus: {
          repository: null,
          lanes: [
            { id: "QUEUE", count: 0, workItems: [] },
            { id: "BUILD", count: 0, workItems: [] },
            { id: "REVIEW", count: 0, workItems: [] },
            { id: "PR", count: 0, workItems: [] },
            { id: "ATTENTION", count: 0, workItems: [] },
            { id: "MERGED", count: 0, workItems: [] },
          ],
        },
      },
    })
  })

  test("kanbanStatus keeps only the globally newest 15 terminal failures", async () => {
    const now = Date.parse("2026-08-12T12:00:00.000Z")
    const failures = Array.from({ length: 18 }, (_, index) => {
      const issueNumber = 100 + index
      return {
        workItem: {
          ...workItem,
          id: `wi-failed-${index}`,
          repositoryId: repository.id,
          issueNumber,
          state: "failed" as const,
          createdAt: new Date(now - index * 1_000),
          stateReadyAt: new Date(now - index * 1_000),
          stepRuns: [],
        } as WorkItemRecord,
        issue: {
          ...issue,
          id: `issue-failed-${index}`,
          issueNumber,
          title: `Failure ${index}`,
          url: `https://github.com/acme/widgets/issues/${issueNumber}`,
        },
      }
    })

    await runtime.dispose()
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([repository]),
        listIssues: () => Effect.succeed(failures.map((entry) => entry.issue)),
      },
      {},
      {},
      {
        listWorkItemsForRepository: () =>
          Effect.succeed(failures.map((entry) => entry.workItem)),
      },
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          kanbanStatus {
            lanes {
              id
              count
              workItems { workItem { id } }
            }
          }
        }`,
      }),
    )
    const json = (await response.json()) as {
      data: {
        kanbanStatus: {
          lanes: readonly {
            id: string
            count: number
            workItems: readonly { workItem: { id: string } }[]
          }[]
        }
      }
    }
    const attention = json.data.kanbanStatus.lanes.find(
      (lane) => lane.id === "ATTENTION",
    )
    expect(attention?.count).toBe(15)
    expect(attention?.workItems.map((row) => row.workItem.id)).toEqual(
      Array.from({ length: 15 }, (_, index) => `wi-failed-${index}`),
    )
  })

  test("kanbanStatus classifies lanes, windows, ordering, and repository filter", async () => {
    const now = Date.now()
    const otherRepo = makeRepositoryRecord({
      id: "repo-01J00000000000000000000001",
      projectPath: "acme/other",
      localPath: "/repos/acme/other.git",
    })

    const queueItem = {
      ...workItem,
      id: "wi-queue",
      repositoryId: repository.id,
      issueNumber: 10,
      state: "create_worktree" as const,
      waitingForBlockers: true,
      holdsWorkerSlot: false,
      createdAt: new Date(now - 5_000),
      stateReadyAt: new Date(now - 5_000),
      stepRuns: [],
    } as WorkItemRecord
    const buildItem = {
      ...workItem,
      id: "wi-build",
      repositoryId: repository.id,
      issueNumber: 11,
      state: "implement" as const,
      createdAt: new Date(now - 4_000),
      stateReadyAt: new Date(now - 4_000),
      stepRuns: [
        {
          ...workItem.stepRuns[0]!,
          id: "srun-build",
          workItemId: "wi-build",
          step: "implement" as const,
          status: "running" as const,
        },
      ],
    } as WorkItemRecord
    const attentionWorking = {
      ...workItem,
      id: "wi-attention-working",
      repositoryId: repository.id,
      issueNumber: 12,
      state: "review" as const,
      createdAt: new Date(now - 3_000),
      stateReadyAt: new Date(now - 3_000),
      stepRuns: [
        {
          ...workItem.stepRuns[0]!,
          id: "srun-attention",
          workItemId: "wi-attention-working",
          step: "review" as const,
          status: "failed" as const,
          finishedAt: new Date(now - 2_900),
        },
      ],
    } as WorkItemRecord
    const terminalFailed = {
      ...workItem,
      id: "wi-failed",
      repositoryId: otherRepo.id,
      issueNumber: 20,
      state: "failed" as const,
      createdAt: new Date(now - 1_000),
      stateReadyAt: new Date(now - 1_000),
      stepRuns: [],
    } as WorkItemRecord
    const merged = {
      ...workItem,
      id: "wi-merged",
      repositoryId: repository.id,
      issueNumber: 13,
      state: "complete" as const,
      createdAt: new Date(now - 20_000),
      stateReadyAt: new Date(now - 2_000),
      stepRuns: [],
    } as WorkItemRecord
    const oldMerged = {
      ...workItem,
      id: "wi-old-merged",
      repositoryId: repository.id,
      issueNumber: 14,
      state: "complete" as const,
      createdAt: new Date(now - 100_000),
      // Far outside the rolling 24h window regardless of wall-clock skew in tests.
      stateReadyAt: new Date(now - 7 * 24 * 60 * 60 * 1000),
      stepRuns: [],
    } as WorkItemRecord
    const queuedStatusCheck = {
      ...workItem,
      id: "wi-pr-queued",
      repositoryId: repository.id,
      issueNumber: 15,
      state: "watch_pr_status_checks" as const,
      createdAt: new Date(now - 500),
      stateReadyAt: new Date(now - 500),
      pullRequestNumber: 99,
      stepRuns: [
        {
          ...workItem.stepRuns[0]!,
          id: "srun-watch",
          workItemId: "wi-pr-queued",
          step: "watch_pr_status_checks" as const,
          status: "queued" as const,
          startedAt: null,
          executionDurationMs: null,
        },
      ],
    } as WorkItemRecord

    const byRepo = new Map<string, WorkItemRecord[]>([
      [
        repository.id,
        [
          queueItem,
          buildItem,
          attentionWorking,
          merged,
          oldMerged,
          queuedStatusCheck,
        ],
      ],
      [otherRepo.id, [terminalFailed]],
    ])

    const otherIssue = {
      ...issue,
      id: "issue-other",
      repositoryId: otherRepo.id,
      issueNumber: terminalFailed.issueNumber,
      title: "Other repo failure",
      url: "https://github.com/acme/other/issues/20",
    }

    await runtime.dispose()
    runtime = makeRuntime(
      {
        listRepositories: Effect.succeed([repository, otherRepo]),
        listIssues: (repositoryId) =>
          Effect.succeed(
            repositoryId === otherRepo.id
              ? [otherIssue]
              : [
                  issue,
                  {
                    ...issue,
                    id: "issue-10",
                    issueNumber: 10,
                  },
                  {
                    ...issue,
                    id: "issue-11",
                    issueNumber: 11,
                  },
                  {
                    ...issue,
                    id: "issue-12",
                    issueNumber: 12,
                  },
                  {
                    ...issue,
                    id: "issue-13",
                    issueNumber: 13,
                  },
                  {
                    ...issue,
                    id: "issue-14",
                    issueNumber: 14,
                  },
                  {
                    ...issue,
                    id: "issue-15",
                    issueNumber: 15,
                  },
                ],
          ),
      },
      {},
      {},
      {
        listWorkItemsForRepository: (repositoryId) =>
          Effect.succeed(byRepo.get(repositoryId) ?? []),
      },
    )

    const allResponse = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          kanbanStatus {
            repository { id }
            lanes {
              id
              count
              workItems {
                repository { id projectPath }
                workItem {
                  id
                  issueNumber
                  state
                  status
                  pullRequestNumber
                }
              }
            }
          }
        }`,
      }),
    )
    const allJson = (await allResponse.json()) as {
      data: {
        kanbanStatus: {
          repository: null
          lanes: readonly {
            id: string
            count: number
            workItems: readonly {
              repository: { id: string; projectPath: string }
              workItem: {
                id: string
                issueNumber: number
                state: string
                status: string
                pullRequestNumber: number | null
              }
            }[]
          }[]
        }
      }
    }
    const lanesById = Object.fromEntries(
      allJson.data.kanbanStatus.lanes.map((lane) => [lane.id, lane]),
    )
    expect(allJson.data.kanbanStatus.repository).toBeNull()
    expect(lanesById.QUEUE?.workItems.map((row) => row.workItem.id)).toEqual([
      "wi-queue",
    ])
    expect(lanesById.BUILD?.workItems.map((row) => row.workItem.id)).toEqual([
      "wi-build",
    ])
    expect(lanesById.PR?.workItems.map((row) => row.workItem.id)).toEqual([
      "wi-pr-queued",
    ])
    expect(lanesById.PR?.workItems[0]?.workItem.pullRequestNumber).toBe(99)
    // Attention newest-first by createdAt: terminal failed (other repo) first.
    expect(
      lanesById.ATTENTION?.workItems.map((row) => row.workItem.id),
    ).toEqual(["wi-failed", "wi-attention-working"])
    expect(lanesById.MERGED?.workItems.map((row) => row.workItem.id)).toEqual([
      "wi-merged",
    ])
    expect(lanesById.REVIEW?.workItems).toEqual([])

    const filteredResponse = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query Kanban($repositoryId: ID) {
          kanbanStatus(repositoryId: $repositoryId) {
            repository { id projectPath }
            lanes {
              id
              workItems {
                repository { id }
                workItem { id }
              }
            }
          }
        }`,
        variables: { repositoryId: repository.id },
      }),
    )
    const filteredJson = (await filteredResponse.json()) as {
      data: {
        kanbanStatus: {
          repository: { id: string; projectPath: string }
          lanes: readonly {
            id: string
            workItems: readonly { workItem: { id: string } }[]
          }[]
        }
      }
    }
    expect(filteredJson.data.kanbanStatus.repository).toEqual({
      id: repository.id,
      projectPath: repository.projectPath,
    })
    const filteredById = Object.fromEntries(
      filteredJson.data.kanbanStatus.lanes.map((lane) => [lane.id, lane]),
    )
    // Global failed cap still includes other-repo failures in the source set,
    // but the repository filter drops them after that set is built.
    expect(
      filteredById.ATTENTION?.workItems.map((row) => row.workItem.id),
    ).toEqual(["wi-attention-working"])
    expect(
      filteredJson.data.kanbanStatus.lanes
        .flatMap((lane) => lane.workItems)
        .every((row) => row.workItem.id !== "wi-failed"),
    ).toBe(true)
  })

  test("kanbanStatus returns REPOSITORY_NOT_FOUND for unknown repositoryId", async () => {
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          kanbanStatus(repositoryId: "missing-repo") {
            repository { id }
            lanes { id }
          }
        }`,
      }),
    )
    expect(await response.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          extensions: { code: "REPOSITORY_NOT_FOUND" },
        }),
      ],
    })
  })

  test("ciGateCatalog returns live GitHub workflows without GitHub-specific types", async () => {
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {},
      {},
      {},
      {
        listCiGateCatalog: () =>
          Effect.succeed([
            {
              identity: "161335",
              displayLabel: "CI",
              kind: "workflow",
              diagnosticMetadata: ".github/workflows/ci.yml",
            },
          ]),
      },
    )
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          ciGateCatalog(repositoryId: "${repository.id}") {
            error
            definitions { identity displayLabel kind diagnosticMetadata }
          }
        }`,
      }),
    )
    expect(await response.json()).toEqual({
      data: {
        ciGateCatalog: {
          error: null,
          definitions: [
            {
              identity: "161335",
              displayLabel: "CI",
              kind: "workflow",
              diagnosticMetadata: ".github/workflows/ci.yml",
            },
          ],
        },
      },
    })
  })

  test("ciGateCatalog returns an actionable error instead of failing the query", async () => {
    await runtime.dispose()
    runtime = makeRuntime(
      {},
      {},
      {},
      {},
      {},
      {},
      {
        listCiGateCatalog: () =>
          Effect.fail(
            new GitHubRequestError({
              message:
                "Failed to list CI Gate Definitions for acme/widgets: Actions read required",
              statusCode: 403,
              retryable: false,
            }),
          ),
      },
    )
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          ciGateCatalog(repositoryId: "${repository.id}") {
            error
            definitions { identity }
          }
        }`,
      }),
    )
    const payload = (await response.json()) as {
      data: {
        ciGateCatalog: { error: string | null; definitions: unknown[] }
      }
    }
    expect(payload.data.ciGateCatalog.definitions).toEqual([])
    expect(payload.data.ciGateCatalog.error).toContain("Actions read required")
  })

  test("ciGateCatalog returns live Azure DevOps build pipelines without Azure-specific types", async () => {
    await runtime.dispose()
    const azureRepository = makeRepositoryRecord({
      id: repository.id,
      forge: "azure-devops",
      forgeHost: "dev.azure.com",
      projectPath: "acme/widgets",
      localPath: "/repos/acme/widgets.git",
      paused: true,
    })
    runtime = makeRuntime(
      { listRepositories: Effect.succeed([azureRepository]) },
      {},
      {},
      {},
      {},
      {},
      {},
      {},
      {
        listCiGateCatalog: () =>
          Effect.succeed([
            {
              identity: "12",
              displayLabel: "CI",
              kind: "build-pipeline",
              diagnosticMetadata:
                "\\CI · build · enabled · rev 3 · https://dev.azure.com/acme/widgets/_build?definitionId=12",
            },
          ]),
      },
    )
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          ciGateCatalog(repositoryId: "${azureRepository.id}") {
            error
            definitions { identity displayLabel kind diagnosticMetadata }
          }
        }`,
      }),
    )
    expect(await response.json()).toEqual({
      data: {
        ciGateCatalog: {
          error: null,
          definitions: [
            {
              identity: "12",
              displayLabel: "CI",
              kind: "build-pipeline",
              diagnosticMetadata:
                "\\CI · build · enabled · rev 3 · https://dev.azure.com/acme/widgets/_build?definitionId=12",
            },
          ],
        },
      },
    })
  })

  test("ciGateCatalog returns Azure Build-read guidance instead of failing the query", async () => {
    await runtime.dispose()
    const azureRepository = makeRepositoryRecord({
      id: repository.id,
      forge: "azure-devops",
      forgeHost: "dev.azure.com",
      projectPath: "acme/widgets",
      localPath: "/repos/acme/widgets.git",
      paused: true,
    })
    runtime = makeRuntime(
      { listRepositories: Effect.succeed([azureRepository]) },
      {},
      {},
      {},
      {},
      {},
      {},
      {},
      {
        listCiGateCatalog: () =>
          Effect.fail(
            new AzureDevOpsRequestError({
              message:
                "Failed to list CI Gate Definitions for acme/widgets: Build read required",
              statusCode: 403,
            }),
          ),
      },
    )
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          ciGateCatalog(repositoryId: "${azureRepository.id}") {
            error
            definitions { identity }
          }
        }`,
      }),
    )
    const payload = (await response.json()) as {
      data: {
        ciGateCatalog: { error: string | null; definitions: unknown[] }
      }
    }
    expect(payload.data.ciGateCatalog.definitions).toEqual([])
    expect(payload.data.ciGateCatalog.error).toContain("Build read required")
  })

  test("ciGateCatalog returns the synthesized GitLab Project pipeline", async () => {
    const gitlabRepository = makeRepositoryRecord({
      forge: "gitlab",
      forgeHost: "git.drupalcode.org",
      projectPath: "project/oauth_client",
    })
    await runtime.dispose()
    runtime = makeRuntime(
      { listRepositories: Effect.succeed([gitlabRepository]) },
      {},
      {},
      {},
      {},
      {},
      {},
      {
        listCiGateCatalog: () =>
          Effect.succeed([
            {
              identity: "42",
              displayLabel: "Project pipeline",
              kind: "project-pipeline",
              diagnosticMetadata: ".gitlab-ci.yml",
            },
          ]),
      },
    )
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          ciGateCatalog(repositoryId: "${gitlabRepository.id}") {
            error
            definitions { identity displayLabel kind diagnosticMetadata }
          }
        }`,
      }),
    )
    expect(await response.json()).toEqual({
      data: {
        ciGateCatalog: {
          error: null,
          definitions: [
            {
              identity: "42",
              displayLabel: "Project pipeline",
              kind: "project-pipeline",
              diagnosticMetadata: ".gitlab-ci.yml",
            },
          ],
        },
      },
    })
  })

  test("ciGateCatalog returns GitLab pipeline-read guidance instead of failing the query", async () => {
    const gitlabRepository = makeRepositoryRecord({
      forge: "gitlab",
      forgeHost: "git.drupalcode.org",
      projectPath: "project/oauth_client",
    })
    await runtime.dispose()
    runtime = makeRuntime(
      { listRepositories: Effect.succeed([gitlabRepository]) },
      {},
      {},
      {},
      {},
      {},
      {},
      {
        listCiGateCatalog: () =>
          Effect.fail(
            new GitLabRequestError({
              message:
                "Failed to list CI Gate Definitions for project/oauth_client: API/pipeline read required",
              statusCode: 403,
            }),
          ),
      },
    )
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          ciGateCatalog(repositoryId: "${gitlabRepository.id}") {
            error
            definitions { identity }
          }
        }`,
      }),
    )
    const payload = (await response.json()) as {
      data: {
        ciGateCatalog: { error: string | null; definitions: unknown[] }
      }
    }
    expect(payload.data.ciGateCatalog.definitions).toEqual([])
    expect(payload.data.ciGateCatalog.error).toContain(
      "API/pipeline read required",
    )
  })

  test("updateRepositorySettings saves catalog identities and rejects fabricated ones", async () => {
    await runtime.dispose()
    let persisted:
      | ReadonlyArray<{
          readonly identity: string
          readonly displayLabel: string
          readonly kind: string
          readonly diagnosticMetadata: string | null
        }>
      | undefined
    let stored: ReadonlyArray<{
      readonly identity: string
      readonly displayLabel: string
      readonly kind: string
      readonly diagnosticMetadata: string | null
    }> = []
    runtime = makeRuntime(
      {
        listCiGateDefinitions: () => Effect.succeed(stored),
        updateRepositorySettings: (input) => {
          if (input.selectedCiGateDefinitions !== undefined) {
            persisted = input.selectedCiGateDefinitions
            stored = [...input.selectedCiGateDefinitions]
          }
          return Effect.succeed({ ...repository, paused: input.paused })
        },
      },
      {},
      {},
      {},
      {},
      {},
      {
        listCiGateCatalog: () =>
          Effect.succeed([
            {
              identity: "161335",
              displayLabel: "CI",
              kind: "workflow",
              diagnosticMetadata: ".github/workflows/ci.yml",
            },
          ]),
      },
    )

    const settingsInput = {
      repositoryId: repository.id,
      paused: true,
      defaultModel: null,
      defaultThinkingLevel: null,
      reviewModel: null,
      reviewThinkingLevel: null,
      mergePolicy: "OFF",
      includeAllIssueAuthors: false,
      waitForReadyForReviewChecks: true,
    }

    const saved = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation UpdateRepositorySettings($input: UpdateRepositorySettingsInput!) {
          updateRepositorySettings(input: $input) {
            selectedCiGateDefinitions { identity displayLabel kind diagnosticMetadata }
          }
        }`,
        variables: {
          input: {
            ...settingsInput,
            selectedCiGateDefinitionIdentities: ["161335"],
          },
        },
      }),
    )
    expect(await saved.json()).toEqual({
      data: {
        updateRepositorySettings: {
          selectedCiGateDefinitions: [
            {
              identity: "161335",
              displayLabel: "CI",
              kind: "workflow",
              diagnosticMetadata: ".github/workflows/ci.yml",
            },
          ],
        },
      },
    })
    expect(persisted).toEqual([
      {
        identity: "161335",
        displayLabel: "CI",
        kind: "workflow",
        diagnosticMetadata: ".github/workflows/ci.yml",
      },
    ])

    const rejected = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation UpdateRepositorySettings($input: UpdateRepositorySettingsInput!) {
          updateRepositorySettings(input: $input) { id }
        }`,
        variables: {
          input: {
            ...settingsInput,
            selectedCiGateDefinitionIdentities: ["999"],
          },
        },
      }),
    )
    expect(await rejected.json()).toEqual({
      data: null,
      errors: [
        expect.objectContaining({
          message: expect.stringMatching(/not in the current catalog/),
          extensions: {
            code: "INVALID_REPOSITORY_SETTINGS",
            field: "selectedCiGateDefinitionIdentities",
          },
        }),
      ],
    })
  })

  test.each([401, 403])(
    "unavailable CI Gate Definitions preserve saved settings and report errors for new selections (HTTP %i)",
    async (statusCode) => {
      await runtime.dispose()
      let persistedPaused: boolean | undefined
      let persistedDefinitions:
        | ReadonlyArray<{ readonly identity: string }>
        | "unset" = "unset"
      runtime = makeRuntime(
        {
          listCiGateDefinitions: () =>
            Effect.succeed([
              {
                identity: "161335",
                displayLabel: "CI",
                kind: "workflow",
                diagnosticMetadata: ".github/workflows/ci.yml",
              },
            ]),
          updateRepositorySettings: (input) => {
            persistedPaused = input.paused
            persistedDefinitions =
              input.selectedCiGateDefinitions === undefined
                ? "unset"
                : input.selectedCiGateDefinitions.map(({ identity }) => ({
                    identity,
                  }))
            return Effect.succeed({ ...repository, paused: input.paused })
          },
        },
        {},
        {},
        {},
        {},
        {},
        {
          listCiGateCatalog: () =>
            Effect.fail(
              new GitHubRequestError({
                message: "Failed to list CI Gate Definitions for acme/widgets",
                statusCode,
                ...(statusCode === 401
                  ? { authenticationSource: "keymaxxer" }
                  : {}),
                retryable: false,
              }),
            ),
        },
      )

      const api = createGraphqlApi(runtime)
      const saveSettings = (
        selectedCiGateDefinitionIdentities: string[],
        paused: boolean,
      ) =>
        api.fetch(
          graphqlRequest({
            query: `mutation UpdateRepositorySettings($input: UpdateRepositorySettingsInput!) {
          updateRepositorySettings(input: $input) { paused }
        }`,
            variables: {
              input: {
                repositoryId: repository.id,
                paused,
                defaultModel: null,
                defaultThinkingLevel: null,
                reviewModel: null,
                reviewThinkingLevel: null,
                mergePolicy: "OFF",
                includeAllIssueAuthors: false,
                waitForReadyForReviewChecks: true,
                selectedCiGateDefinitionIdentities,
              },
            },
          }),
        )
      const saved = await saveSettings(["161335"], false)
      expect(await saved.json()).toEqual({
        data: { updateRepositorySettings: { paused: false } },
      })
      expect(persistedPaused).toBe(false)
      expect(persistedDefinitions).toBe("unset")

      const rejected = await saveSettings(["161335", "999"], true)
      expect(await rejected.json()).toMatchObject({
        data: null,
        errors: [
          statusCode === 401
            ? {
                message:
                  "GitHub authentication failed — rotate the GitHub secret in Keymaxxer.",
                extensions: {
                  code: "GITHUB_AUTH_FAILED",
                  authenticationSource: "keymaxxer",
                },
              }
            : {
                extensions: {
                  code: "INVALID_REPOSITORY_SETTINGS",
                  field: "selectedCiGateDefinitionIdentities",
                },
              },
        ],
      })
      expect(persistedPaused).toBe(false)
      expect(persistedDefinitions).toBe("unset")
    },
  )

  test("empty CI Gate selection disables the Repository CI Gate", async () => {
    await runtime.dispose()
    let persisted: ReadonlyArray<unknown> | undefined
    let stored: ReadonlyArray<{
      readonly identity: string
      readonly displayLabel: string
      readonly kind: string
      readonly diagnosticMetadata: string | null
    }> = [
      {
        identity: "161335",
        displayLabel: "CI",
        kind: "workflow",
        diagnosticMetadata: ".github/workflows/ci.yml",
      },
    ]
    runtime = makeRuntime({
      listCiGateDefinitions: () => Effect.succeed(stored),
      updateRepositorySettings: (input) => {
        persisted = input.selectedCiGateDefinitions
        if (input.selectedCiGateDefinitions !== undefined) {
          stored = [...input.selectedCiGateDefinitions]
        }
        return Effect.succeed(repository)
      },
    })
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `mutation UpdateRepositorySettings($input: UpdateRepositorySettingsInput!) {
          updateRepositorySettings(input: $input) {
            selectedCiGateDefinitions { identity }
          }
        }`,
        variables: {
          input: {
            repositoryId: repository.id,
            paused: true,
            defaultModel: null,
            defaultThinkingLevel: null,
            reviewModel: null,
            reviewThinkingLevel: null,
            mergePolicy: "OFF",
            includeAllIssueAuthors: false,
            waitForReadyForReviewChecks: true,
            selectedCiGateDefinitionIdentities: [],
          },
        },
      }),
    )
    expect(await response.json()).toEqual({
      data: {
        updateRepositorySettings: { selectedCiGateDefinitions: [] },
      },
    })
    expect(persisted).toEqual([])
  })
})

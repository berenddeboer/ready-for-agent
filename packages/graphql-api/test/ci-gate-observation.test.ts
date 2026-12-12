import { Duration, Effect, Layer, ManagedRuntime, Semaphore } from "effect"
import { SqlClient } from "effect/sql"
import {
  ActiveAgentBackend,
  type AgentBackendId,
  type AgentBackendRuntimeStatus,
  missingSessionTelemetry,
  toAgentBackendStatus,
} from "@ready-for-agent/agent-backend"
import { AzureDevOpsService } from "@ready-for-agent/azure-devops-service"
import { DatabaseTest } from "@ready-for-agent/db/test"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import type { CiGateObservation } from "@ready-for-agent/forge-contract"
import {
  GitHubRequestError,
  GitHubService,
  type GitHubServiceShape,
} from "@ready-for-agent/github-service"
import { GitLabService } from "@ready-for-agent/gitlab-service"
import { KeymaxxerService } from "@ready-for-agent/keymaxxer-service"
import {
  LinearService,
  defaultLinearServiceShape,
} from "@ready-for-agent/linear-service"
import { DirectoryPicker, LocalGit } from "@ready-for-agent/local-git"
import { QueueService, makeJobId } from "@ready-for-agent/queue-service"
import { stubQueueService } from "@ready-for-agent/queue-service/test"
import { WorkItemLifecycle } from "@ready-for-agent/work-item-lifecycle"
import {
  type GraphqlApi,
  createGraphqlApi,
  observeRepositoryCiGate,
} from "../src/index.js"
import { trackSettingsRefresh } from "./settings-refresh.js"
import { afterEach, describe, expect, test } from "bun:test"

const unused = () => Effect.die("not used")

const catalog = [
  {
    identity: "161335",
    displayLabel: "CI",
    kind: "workflow",
    diagnosticMetadata: ".github/workflows/ci.yml",
  },
  {
    identity: "269289",
    displayLabel: "Nightly",
    kind: "workflow",
    diagnosticMetadata: ".github/workflows/nightly.yml",
  },
] as const

const orderKeyFor = (id: number): string =>
  `${String(id).padStart(20, "0")}:000001`

const observedRun = (input: {
  readonly runIdentity: string
  readonly rawStatus: string
  readonly rawConclusion: string | null
  readonly event?: string
  readonly createdAt?: string
  readonly earlyJobFailure?: boolean
  readonly orderKey?: string
}): CiGateObservation["observations"][number] extends infer Observation
  ? Observation extends { readonly kind: "observed" }
    ? Observation["runs"][number]
    : never
  : never => ({
  runIdentity: input.runIdentity,
  htmlUrl: `https://github.com/acme/widgets/actions/runs/${input.runIdentity.split(":")[0] ?? input.runIdentity}`,
  headSha: `sha-${input.runIdentity}`,
  headRef: "main",
  event: input.event ?? "push",
  createdAt: new Date(input.createdAt ?? "2026-09-07T12:00:00.000Z"),
  updatedAt: new Date("2026-09-07T12:05:00.000Z"),
  startedAt: new Date("2026-09-07T12:00:01.000Z"),
  rawStatus: input.rawStatus,
  rawConclusion: input.rawConclusion,
  ...(input.earlyJobFailure === true ? { earlyJobFailure: true } : {}),
  ...(input.orderKey !== undefined ? { orderKey: input.orderKey } : {}),
})

const observedDefinition = (
  identity: string,
  runs: ReturnType<typeof observedRun>[],
): CiGateObservation["observations"][number] => ({
  identity,
  kind: "observed",
  runs,
})

const readyRuntime = (): AgentBackendRuntimeStatus => ({
  backend: { id: "opencode" as AgentBackendId, label: "OpenCode" },
  kind: "ready",
  reason: null,
  models: [{ id: "opencode/deepseek-v4-flash-free", thinkingLevels: ["high"] }],
  provider: null,
  warnings: [],
})

const settingsInput = (
  repositoryId: string,
  identities?: readonly string[] | null,
) => ({
  repositoryId,
  paused: true,
  defaultModel: null,
  defaultThinkingLevel: null,
  reviewModel: null,
  reviewThinkingLevel: null,
  mergePolicy: "OFF",
  includeAllIssueAuthors: false,
  waitForReadyForReviewChecks: true,
  selectedCiGateDefinitionIdentities: identities,
})

const ciGateQuery = (repositoryId: string) => ({
  query: `query {
    repositories {
      id
      ciGate {
        enabled
        status
        observedAt
        defaultBranch
        diagnostic
        definitions {
          identity
          displayLabel
          failureLatched
          diagnostic
          coverageDiagnostic
          latestRun {
            runIdentity
            htmlUrl
            rawStatus
            rawConclusion
            event
            headSha
            headRef
          }
          failingRun {
            runIdentity
            htmlUrl
            detectedAt
          }
        }
        activeIncident {
          status
          summary
          failedDefinitions { identity displayLabel }
          failedRuns { definitionIdentity displayLabel runIdentity htmlUrl failedJobName failedJobHtmlUrl }
        }
        latestResolvedIncident {
          status
          summary
          recoveryReason
          failedDefinitions { identity displayLabel }
        }
        incidentHistory {
          id
          status
          summary
          recoveryReason
          resolvedAt
        }
      }
    }
  }`,
  variables: { repositoryId },
})

const graphqlRequest = (body: unknown) =>
  new Request("http://127.0.0.1:6056/graphql", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })

describe("Repository CI Gate observation", () => {
  let observe: GitHubServiceShape["observeCiGate"] = () =>
    Effect.succeed({ defaultBranch: "main", observations: [] })
  const consideredRepositories: string[] = []
  const releasedRepositories: string[] = []
  const catalogRequests: string[] = []
  const observations: string[] = []
  const coordination = Effect.runSync(Semaphore.make(1))
  let listReadyIssues: GitHubServiceShape["listReadyIssues"] = () =>
    Effect.succeed([])

  const githubLayer = Layer.succeed(GitHubService, {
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
        reason: "unused",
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
    listCiGateCatalog: (repository) => {
      catalogRequests.push(repository.projectPath)
      return Effect.succeed([...catalog])
    },
    observeCiGate: (repository, input, options) => {
      observations.push(...input.definitionIdentities)
      return observe(repository, input, options)
    },
    observeSpecs: () => Effect.succeed([]),
    publishSpecFollowUps: () => Effect.die("not used"),
    listReadyIssues: (repository, options) =>
      listReadyIssues(repository, options),
  } satisfies GitHubServiceShape)

  const runtimeLayer = Layer.mergeAll(
    DbServiceLive.pipe(Layer.provideMerge(DatabaseTest)),
    githubLayer,
    Layer.succeed(GitLabService, {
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
      getPullRequestCheckStatus: unused,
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
    }),
    Layer.succeed(AzureDevOpsService, {
      verifyProject: (repository) => Effect.succeed(repository),
      getAuthenticatedUserLogin: () => Effect.succeed("test-operator"),
      listReadyIssues: () => Effect.succeed([]),
      listCiGateCatalog: () => Effect.succeed([]),
      observeCiGate: () =>
        Effect.succeed({
          defaultBranch: "refs/heads/main",
          observations: [],
        }),
      hasCredentials: () => Effect.succeed(true),
      hasAmbientCredentials: () => Effect.succeed(true),
      getOpenPullRequestNumber: () => Effect.succeed(1),
      findOpenPullRequestNumber: () => Effect.succeed(null),
      createDraftPullRequest: () => Effect.succeed(1),
      ensurePullRequestLinkedToIssue: () => Effect.void,
      updateOpenDraftPullRequestCopy: () => Effect.succeed(null),
      countOpenNonDraftPullRequests: () => Effect.succeed(0),
      getPullRequestCheckStatus: unused,
      getPrStatusCheckDiagnostics: () => Effect.succeed([]),
      markPullRequestReadyForReview: () => Effect.void,
      getPullRequestLifecycleStatus: () =>
        Effect.succeed({ _tag: "open" as const }),
      mergePullRequest: () => Effect.succeed({ _tag: "merged" as const }),
      ensureIssueCompletedWithSummary: () => Effect.void,
      closeOpenPullRequestsForBranch: () => Effect.void,
      deleteBranch: () => Effect.void,
    }),
    Layer.succeed(KeymaxxerService, {
      initialize: Effect.void,
      findSecret: () => Effect.succeed(null),
      findSecrets: (inputs) => Effect.succeed(inputs.map(() => null)),
      hasSecret: () => Effect.succeed(false),
      addSecret: () => Effect.succeed(true),
      runWithSecrets: () => Effect.die("not used"),
    }),
    Layer.succeed(
      QueueService,
      stubQueueService({
        enqueue: () => Effect.succeed(makeJobId()),
      }),
    ),
    Layer.succeed(WorkItemLifecycle, {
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
      considerSpecValidation: () => Effect.void,
      considerAutomaticCiRepair: (repositoryId: string) => {
        consideredRepositories.push(repositoryId)
        return Effect.succeed(null)
      },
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
      listWorkItemsForRepository: () => Effect.succeed([]),
      listCompletedWorkItems: unused,
      ownsSessionId: () => Effect.succeed(false),
      findWorkItemBySessionId: unused,
      countCommittedPullRequests: unused,
      timingHistory: unused,
      continueAfterHumanPrOutcome: unused,
      stopForCompetingIssueClosingPullRequests: () => Effect.succeed(0),
      admitWaitingWorkItems: Effect.succeed(0),
      releaseWaitingForBlockers: () => Effect.succeed(0),
      releaseWaitingForCiRepair: (id) => {
        releasedRepositories.push(id)
        return Effect.succeed(0)
      },
      completeParkedAttentionWhenIssueNoLongerRelevant: () => Effect.succeed(0),
    }),
    Layer.succeed(ActiveAgentBackend, {
      listStatuses: Effect.succeed([readyRuntime()]),
      getBackendStatus: () => Effect.succeed(readyRuntime()),
      getStatus: Effect.succeed(toAgentBackendStatus(readyRuntime())),
      setSelectedOrInUse: () => Effect.succeed([readyRuntime()]),
      recheck: () => Effect.succeed(readyRuntime()),
      requireAgentTurnsAllowed: () => Effect.void,
      activate: () => Effect.succeed(readyRuntime()),
      drop: () => Effect.void,
      preview: () => Effect.succeed(readyRuntime()),
      refreshCatalog: () => Effect.succeed(readyRuntime()),
      withConfigCoordination: coordination.withPermits(1),
      getRegistration: () =>
        Effect.succeed({
          descriptor: { id: "opencode", label: "OpenCode" },
          capabilities: [],
        }),
      getActiveRegistration: Effect.succeed({
        descriptor: { id: "opencode", label: "OpenCode" },
        capabilities: [],
      }),
      startTurn: unused,
      continueTurn: unused,
      inspectBackend: unused,
      getSessionTelemetry: (input) =>
        Effect.succeed(
          missingSessionTelemetry(input.sessionId ?? "", {
            id: "opencode",
            label: "OpenCode",
          }),
        ),
      getAgentTurnTail: () =>
        Effect.succeed({
          availability: "unsupported" as const,
          backend: { id: "opencode", label: "OpenCode" },
          items: [],
          jumpHint: false,
        }),
    }),
    Layer.succeed(LinearService, defaultLinearServiceShape),
    Layer.succeed(LocalGit, {
      inspect: (path) =>
        Effect.succeed({
          forge: "github",
          forgeHost: "github.com",
          projectPath: "acme/widgets",
          localPath: path,
          isBare: true,
          paused: true as const,
        }),
    }),
    Layer.succeed(DirectoryPicker, {
      available: Effect.succeed(false),
      pick: Effect.succeed(null),
    }),
  )

  let runtime = ManagedRuntime.make(runtimeLayer)

  afterEach(async () => {
    await runtime.dispose()
    observe = () => Effect.succeed({ defaultBranch: "main", observations: [] })
    listReadyIssues = () => Effect.succeed([])
    consideredRepositories.length = 0
    releasedRepositories.length = 0
    catalogRequests.length = 0
    observations.length = 0
    runtime = ManagedRuntime.make(runtimeLayer)
  })

  const addRepository = () =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService
        return yield* db.addRepository({
          forge: "github",
          forgeHost: "github.com",
          projectPath: "acme/widgets",
          localPath: `/repos/acme/widgets-${String(Date.now())}.git`,
          isBare: true,
        })
      }),
    )

  const fetchCiGate = async (repositoryId: string) => {
    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest(ciGateQuery(repositoryId)),
    )
    const payload = (await response.json()) as {
      data: {
        repositories: ReadonlyArray<{
          id: string
          ciGate: {
            enabled: boolean
            status: string
            observedAt: string | null
            defaultBranch: string | null
            diagnostic: string | null
            definitions: ReadonlyArray<{
              identity: string
              displayLabel: string
              failureLatched: boolean
              diagnostic: string | null
              coverageDiagnostic: string | null
              latestRun: {
                runIdentity: string
                htmlUrl: string | null
                rawStatus: string | null
                rawConclusion: string | null
                event: string | null
                headSha: string | null
                headRef: string | null
              } | null
              failingRun: {
                runIdentity: string
                htmlUrl: string | null
                detectedAt: string | null
              } | null
            }>
            activeIncident: {
              status: string
              summary: string
              failedDefinitions: ReadonlyArray<{
                identity: string
                displayLabel: string
              }>
              failedRuns: ReadonlyArray<{
                definitionIdentity: string
                displayLabel: string
                runIdentity: string | null
                htmlUrl: string | null
                failedJobName: string | null
                failedJobHtmlUrl: string | null
              }>
            } | null
            latestResolvedIncident: {
              status: string
              summary: string
              recoveryReason: string | null
              failedDefinitions: ReadonlyArray<{
                identity: string
                displayLabel: string
              }>
            } | null
            incidentHistory: ReadonlyArray<{
              id: string
              status: string
              summary: string
              recoveryReason: string | null
              resolvedAt: string | null
            }>
          }
        }>
      }
    }
    const repository = payload.data.repositories.find(
      (entry) => entry.id === repositoryId,
    )
    if (repository === undefined) {
      throw new Error(`Missing repository ${repositoryId}`)
    }
    return repository.ciGate
  }

  const submitSettings = async (
    api: GraphqlApi,
    input: ReturnType<typeof settingsInput> & {
      automaticCiRepair?: boolean
      projectPath?: string
    },
  ) => {
    const response = await api.fetch(
      graphqlRequest({
        query: `mutation UpdateRepositorySettings($input: UpdateRepositorySettingsInput!) {
          updateRepositorySettings(input: $input) {
            id
            mergePolicy
            selectedCiGateDefinitions { identity }
            ciGate { status enabled }
          }
        }`,
        variables: { input },
      }),
    )
    return response.json() as Promise<{
      data: {
        updateRepositorySettings: {
          id: string
          mergePolicy: string
          selectedCiGateDefinitions: ReadonlyArray<{ identity: string }>
          ciGate: { status: string; enabled: boolean }
        }
      }
      errors?: unknown
    }>
  }

  const saveSelection = async (
    repositoryId: string,
    identities: readonly string[],
  ) => {
    const { api, join } = trackSettingsRefresh(runtime)
    const saved = await submitSettings(
      api,
      settingsInput(repositoryId, identities),
    )
    await join()
    return saved
  }

  const refresh = (repositoryId: string) =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService
        const repositories = yield* db.listRepositories
        const repository = repositories.find(
          (entry) => entry.id === repositoryId,
        )
        if (repository === undefined) {
          throw new Error(`Missing repository ${repositoryId}`)
        }
        yield* observeRepositoryCiGate({
          repository,
          origin: "polling",
        })
      }),
    )

  test("unrelated saves skip CI for empty, omitted, null and equivalent selections", async () => {
    const repository = await addRepository()
    await saveSelection(repository.id, [])
    expect(consideredRepositories).toEqual([])
    expect(releasedRepositories).toEqual([])
    await saveSelection(repository.id, ["161335", "269289"])
    const { api, join } = trackSettingsRefresh(runtime)
    for (const identities of [
      undefined,
      null,
      ["161335", "269289"],
      ["269289", " 161335 "],
    ]) {
      const result = await submitSettings(api, {
        ...settingsInput(repository.id, identities),
        mergePolicy: "CLASSIFY",
      })
      expect(result.errors).toBeUndefined()
      expect(result.data.updateRepositorySettings).toMatchObject({
        mergePolicy: "CLASSIFY",
        selectedCiGateDefinitions: [
          { identity: "161335" },
          { identity: "269289" },
        ],
      })
    }
    expect(await join()).toEqual([])
    expect(catalogRequests).toEqual(["acme/widgets"])
    expect(observations).toEqual(["161335", "269289"])
  })

  test("invalid selections cannot persist other preferences or start observation", async () => {
    const repository = await addRepository()
    await saveSelection(repository.id, ["161335", "269289"])
    const { api, join } = trackSettingsRefresh(runtime)
    for (const identities of [["999"], ["161335", " 161335 "], [" "]]) {
      const result = await submitSettings(api, {
        ...settingsInput(repository.id, identities),
        mergePolicy: "ALWAYS",
      })
      expect(result.errors).toMatchObject([
        { extensions: { code: "INVALID_REPOSITORY_SETTINGS" } },
      ])
    }
    expect(await join()).toEqual([])
    await runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService
        expect((yield* db.listRepositories)[0]?.mergePolicy).toBe("off")
        expect(yield* db.listCiGateDefinitions(repository.id)).toEqual(catalog)
      }),
    )
  })

  test("changing the Forge identity checks the destination catalog even with the same selection", async () => {
    const repository = await addRepository()
    await saveSelection(repository.id, ["161335"])
    const { api, join } = trackSettingsRefresh(runtime)
    const saved = await submitSettings(api, {
      ...settingsInput(repository.id, ["161335"]),
      projectPath: "acme/renamed",
    })
    expect(saved.errors).toBeUndefined()
    await join()
    expect(catalogRequests).toEqual(["acme/widgets", "acme/renamed"])
    expect(observations).toEqual(["161335", "161335"])
  })

  test("a Forge identity round trip invalidates an in-flight refresh even when the selection is omitted", async () => {
    const repository = await addRepository()
    await saveSelection(repository.id, ["161335"])
    const changePath = async (projectPath: string) => {
      const { api, join } = trackSettingsRefresh(runtime)
      const saved = await submitSettings(api, {
        ...settingsInput(repository.id),
        projectPath,
      })
      expect(saved.errors).toBeUndefined()
      expect(
        saved.data.updateRepositorySettings.selectedCiGateDefinitions,
      ).toEqual([{ identity: "161335" }])
      return join
    }
    const observation = (runIdentity: string, rawConclusion: string) => ({
      defaultBranch: "main",
      observations: [
        observedDefinition("161335", [
          observedRun({ runIdentity, rawStatus: "completed", rawConclusion }),
        ]),
      ],
    })
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<CiGateObservation>()
    observe = () =>
      Effect.promise(() => {
        started.resolve()
        return release.promise
      })
    const first = await changePath("acme/renamed")
    await started.promise
    observe = () => Effect.succeed(observation("201:1", "success"))
    const back = await changePath(repository.projectPath)
    await back()
    observe = () => Effect.succeed(observation("202:1", "failure"))
    const latest = await changePath("acme/renamed")
    await latest()
    const closed = await fetchCiGate(repository.id)
    expect(closed.status).toBe("CLOSED")
    expect(closed.activeIncident?.status).toBe("OPEN")
    releasedRepositories.length = 0
    release.resolve(observation("200:1", "success"))
    await first()
    expect(await fetchCiGate(repository.id)).toEqual(closed)
    expect(releasedRepositories).toEqual([])
    expect(catalogRequests).toEqual(["acme/widgets"])
  })

  test("save releases coordination during observation and a late failure cannot undo a clear", async () => {
    const repository = await addRepository()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    observe = () =>
      Effect.gen(function* () {
        started.resolve()
        yield* Effect.promise(() => release.promise)
        return {
          defaultBranch: "main",
          observations: [
            observedDefinition("161335", [
              observedRun({
                runIdentity: "100:1",
                rawStatus: "completed",
                rawConclusion: "failure",
              }),
            ]),
          ],
        }
      })
    const { api, join } = trackSettingsRefresh(runtime)
    const saving = submitSettings(api, settingsInput(repository.id, ["161335"]))
    await started.promise
    const saved = await saving
    expect(saved.errors).toBeUndefined()
    expect(
      saved.data.updateRepositorySettings.selectedCiGateDefinitions,
    ).toEqual([{ identity: "161335" }])
    const cleared = await submitSettings(api, settingsInput(repository.id, []))
    expect(cleared.data.updateRepositorySettings.ciGate.status).toBe("DISABLED")
    expect(releasedRepositories).toEqual([repository.id])
    release.resolve()
    await join()
    expect(consideredRepositories).toEqual([repository.id])
    expect(await fetchCiGate(repository.id)).toMatchObject({
      status: "DISABLED",
      activeIncident: null,
      incidentHistory: [],
    })
  })

  test("a delayed settings refresh cannot adopt a later save's selection", async () => {
    const repository = await addRepository()
    const start = Promise.withResolvers<void>()
    const delayed = trackSettingsRefresh(
      runtime,
      Effect.promise(() => start.promise),
    )
    const first = await submitSettings(
      delayed.api,
      settingsInput(repository.id, ["161335"]),
    )
    expect(first.errors).toBeUndefined()

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("269289", [
            observedRun({
              runIdentity: "201:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await saveSelection(repository.id, ["269289"])
    const closed = await fetchCiGate(repository.id)
    expect(closed.status).toBe("CLOSED")
    expect(closed.activeIncident?.status).toBe("OPEN")

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("269289", [
            observedRun({
              runIdentity: "200:1",
              rawStatus: "completed",
              rawConclusion: "success",
            }),
          ]),
        ],
      })
    start.resolve()
    await delayed.join()
    expect(await fetchCiGate(repository.id)).toEqual(closed)
    expect(observations).toEqual(["269289"])
    expect(releasedRepositories).toEqual([])
  })

  test("a background failure is visible and a later poll recovers the saved gate", async () => {
    const repository = await addRepository()
    observe = () =>
      Effect.fail(
        new GitHubRequestError({
          message: "Actions read required",
          statusCode: 403,
          retryable: false,
        }),
      )
    const saved = await saveSelection(repository.id, ["161335"])
    expect(saved.errors).toBeUndefined()
    const failed = await fetchCiGate(repository.id)
    expect(failed.status).toBe("DEGRADED")
    expect(failed.definitions[0]?.diagnostic).toContain("Actions read required")
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "101:1",
              rawStatus: "completed",
              rawConclusion: "success",
            }),
          ]),
        ],
      })
    await refresh(repository.id)
    expect(await fetchCiGate(repository.id)).toMatchObject({
      status: "OPEN",
      definitions: [{ identity: "161335", diagnostic: null }],
    })
  })

  test("enabling automatic repair considers the existing gate without another CI request", async () => {
    const repository = await addRepository()
    await saveSelection(repository.id, ["161335"])
    consideredRepositories.length = 0
    const { api, join } = trackSettingsRefresh(runtime)
    const saved = await submitSettings(api, {
      ...settingsInput(repository.id, ["161335"]),
      automaticCiRepair: true,
    })
    expect(saved.errors).toBeUndefined()
    await join()
    expect(consideredRepositories).toEqual([repository.id])
    expect(observations).toEqual(["161335"])
    expect(catalogRequests).toHaveLength(1)
  })

  test("empty selection disables the gate and save of a successful definition is Open", async () => {
    const repository = await addRepository()
    expect(await fetchCiGate(repository.id)).toMatchObject({
      enabled: false,
      status: "DISABLED",
      activeIncident: null,
    })

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "100:1",
              rawStatus: "completed",
              rawConclusion: "success",
            }),
          ]),
        ],
      })

    const saved = await saveSelection(repository.id, ["161335"])
    expect(saved.errors).toBeUndefined()
    expect(saved.data.updateRepositorySettings.ciGate).toEqual({
      status: "OPEN",
      enabled: true,
    })
    const gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("OPEN")
    expect(gate.defaultBranch).toBe("main")
    expect(gate.definitions[0]?.latestRun?.rawConclusion).toBe("success")
    expect(gate.definitions[0]?.latestRun?.htmlUrl).toContain("/actions/runs/")
    expect(gate.activeIncident).toBeNull()
  })

  test("a failed job closes the gate before the run finishes and asks for repair", async () => {
    const repository = await addRepository()
    const originalRun = observedRun({
      runIdentity: "700:1",
      rawStatus: "in_progress",
      rawConclusion: null,
      earlyJobFailure: true,
    })
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [observedDefinition("161335", [originalRun])],
      })
    await saveSelection(repository.id, ["161335"])
    const gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("CLOSED")
    expect(gate.definitions[0]?.failureLatched).toBe(true)
    expect(gate.definitions[0]?.latestRun?.rawStatus).toBe("in_progress")
    expect(gate.definitions[0]?.failingRun?.runIdentity).toBe("700:1")
    expect(gate.definitions[0]?.failingRun?.htmlUrl).toContain(
      "/actions/runs/700",
    )
    expect(gate.definitions[0]?.failingRun?.detectedAt).toBe(
      "2026-09-07T12:05:00.000Z",
    )
    expect(consideredRepositories).toContain(repository.id)
    expect(gate.activeIncident?.failedRuns[0]).toMatchObject({
      runIdentity: "700:1",
      failedJobName: null,
      failedJobHtmlUrl: null,
    })

    const replacement = {
      ...observedRun({
        runIdentity: "700:2",
        rawStatus: "completed",
        rawConclusion: "failure",
      }),
      failedJob: {
        name: "Different job",
        htmlUrl: "https://github.com/acme/widgets/actions/runs/700/job/4",
      },
    }
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            {
              ...originalRun,
              rawStatus: "completed",
              rawConclusion: "failure",
              earlyJobFailure: false,
              failedJob: {
                name: "Tests",
                htmlUrl:
                  "https://github.com/acme/widgets/actions/runs/700/job/2",
              },
            },
          ]),
        ],
      })
    await refresh(repository.id)
    expect(
      (await fetchCiGate(repository.id)).activeIncident?.failedRuns[0],
    ).toMatchObject({
      runIdentity: "700:1",
      failedJobName: "Tests",
      failedJobHtmlUrl:
        "https://github.com/acme/widgets/actions/runs/700/job/2",
    })

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [observedDefinition("161335", [replacement])],
      })
    await refresh(repository.id)
    const afterRerun = await fetchCiGate(repository.id)
    expect(afterRerun.definitions[0]?.failingRun?.runIdentity).toBe("700:2")
    expect(afterRerun.activeIncident?.failedRuns[0]).toMatchObject({
      runIdentity: "700:1",
      htmlUrl: "https://github.com/acme/widgets/actions/runs/700",
      failedJobName: "Tests",
      failedJobHtmlUrl:
        "https://github.com/acme/widgets/actions/runs/700/job/2",
    })
  })

  test("fills in the original job after a newer failure replaces the latch", async () => {
    const repository = await addRepository()
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "800:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await saveSelection(repository.id, ["161335"])
    expect(
      (await fetchCiGate(repository.id)).activeIncident?.failedRuns[0],
    ).toMatchObject({
      runIdentity: "800:1",
      failedJobName: null,
      failedJobHtmlUrl: null,
    })
    const originalJob = {
      name: "Original tests",
      htmlUrl: "https://github.com/acme/widgets/actions/runs/800/job/42",
    }
    observe = (_repository, input) => {
      expect(input.originalFailedRunIdentities).toEqual({ "161335": "800:1" })
      return Effect.succeed({
        defaultBranch: "main",
        observations: [
          {
            identity: "161335",
            kind: "observed",
            runs: [
              {
                ...observedRun({
                  runIdentity: "900:1",
                  rawStatus: "completed",
                  rawConclusion: "failure",
                }),
                failedJob: { name: "New failure", htmlUrl: null },
              },
            ],
            originalFailedJob: { runIdentity: "800:1", job: originalJob },
          },
        ],
      })
    }
    await refresh(repository.id)
    const gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("CLOSED")
    expect(gate.definitions[0]?.failingRun?.runIdentity).toBe("900:1")
    expect(gate.activeIncident?.failedRuns[0]).toMatchObject({
      runIdentity: "800:1",
      failedJobName: originalJob.name,
      failedJobHtmlUrl: originalJob.htmlUrl,
    })
  })

  test("a new run does not inherit an older order key, and a failed poll keeps the last one", async () => {
    const repository = await addRepository()
    await saveSelection(repository.id, ["161335"])
    const readCursor = () =>
      runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          const rows = (yield* sql.unsafe(
            `SELECT last_run_identity AS lastRunIdentity,
                    last_run_order_key AS lastRunOrderKey,
                    last_early_job_failure AS lastEarlyJobFailure
             FROM ci_gate_definition_observation
             WHERE repository_id = ?`,
            [repository.id],
          )) as readonly {
            readonly lastRunIdentity: string | null
            readonly lastRunOrderKey: string | null
            readonly lastEarlyJobFailure: number | boolean | null
          }[]
          return rows[0]
        }),
      )

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "10:1",
              rawStatus: "in_progress",
              rawConclusion: null,
              earlyJobFailure: true,
              orderKey: "00000000000000000010:000001",
            }),
          ]),
        ],
      })
    await refresh(repository.id)
    expect(await readCursor()).toMatchObject({
      lastRunIdentity: "10:1",
      lastRunOrderKey: "00000000000000000010:000001",
    })

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          {
            identity: "161335",
            kind: "unavailable",
            reason: "error",
            message: "temporary observation miss",
          },
        ],
      })
    await refresh(repository.id)
    const preserved = await readCursor()
    expect(preserved?.lastRunIdentity).toBe("10:1")
    expect(preserved?.lastRunOrderKey).toBe("00000000000000000010:000001")
    expect(Number(preserved?.lastEarlyJobFailure)).toBe(1)

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "11:1",
              rawStatus: "in_progress",
              rawConclusion: null,
            }),
          ]),
        ],
      })
    await refresh(repository.id)
    const replaced = await readCursor()
    expect(replaced?.lastRunIdentity).toBe("11:1")
    expect(replaced?.lastRunOrderKey).toBeNull()
    expect(Number(replaced?.lastEarlyJobFailure)).toBe(0)
  })

  test("failure latches Closed, pending does not clear it, and a newer success resolves the incident", async () => {
    const repository = await addRepository()
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "200:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await saveSelection(repository.id, ["161335"])
    let gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("CLOSED")
    expect(gate.definitions[0]?.failureLatched).toBe(true)
    expect(gate.activeIncident?.status).toBe("OPEN")
    expect(gate.activeIncident?.failedDefinitions).toEqual([
      { identity: "161335", displayLabel: "CI" },
    ])

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "201:1",
              rawStatus: "in_progress",
              rawConclusion: null,
            }),
            observedRun({
              runIdentity: "200:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await refresh(repository.id)
    gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("CLOSED")
    expect(gate.activeIncident?.status).toBe("OPEN")

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "202:1",
              rawStatus: "completed",
              rawConclusion: "success",
            }),
            observedRun({
              runIdentity: "200:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await refresh(repository.id)
    gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("OPEN")
    expect(gate.activeIncident).toBeNull()
    expect(gate.latestResolvedIncident?.status).toBe("RESOLVED")
    expect(gate.latestResolvedIncident?.recoveryReason).toBe("NEWER_SUCCESS")
  })

  test("a run first seen as pending latches Closed when that same run later fails", async () => {
    const repository = await addRepository()
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "500:1",
              rawStatus: "in_progress",
              rawConclusion: null,
            }),
          ]),
        ],
      })
    await saveSelection(repository.id, ["161335"])
    expect((await fetchCiGate(repository.id)).status).toBe("OPEN")

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "500:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await refresh(repository.id)
    const gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("CLOSED")
    expect(gate.definitions[0]?.failureLatched).toBe(true)
    expect(gate.definitions[0]?.latestRun?.rawConclusion).toBe("failure")
    expect(gate.activeIncident?.status).toBe("OPEN")
  })

  test("later observation tells GitHub the last-seen run identity", async () => {
    const repository = await addRepository()
    const seenLastRunIdentities: Array<{
      readonly [identity: string]: string
    }> = []
    observe = (_repo, input) => {
      seenLastRunIdentities.push(input.lastRunIdentities)
      return Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "100:1",
              rawStatus: "completed",
              rawConclusion: "success",
            }),
          ]),
        ],
      })
    }
    await saveSelection(repository.id, ["161335"])
    expect(seenLastRunIdentities[0]).toEqual({})
    await refresh(repository.id)
    expect(seenLastRunIdentities[1]).toEqual({ "161335": "100:1" })
  })

  test("a pending rerun that later succeeds clears the failure latch", async () => {
    const repository = await addRepository()
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "200:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await saveSelection(repository.id, ["161335"])
    expect((await fetchCiGate(repository.id)).status).toBe("CLOSED")

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "200:2",
              rawStatus: "in_progress",
              rawConclusion: null,
            }),
          ]),
        ],
      })
    await refresh(repository.id)
    expect((await fetchCiGate(repository.id)).status).toBe("CLOSED")

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "200:2",
              rawStatus: "completed",
              rawConclusion: "success",
            }),
          ]),
        ],
      })
    await refresh(repository.id)
    const gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("OPEN")
    expect(gate.activeIncident).toBeNull()
    expect(gate.latestResolvedIncident?.recoveryReason).toBe("NEWER_SUCCESS")
  })

  test("a pending rerun of a failed run stays Closed even when older success remains in history", async () => {
    const repository = await addRepository()
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "200:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
            observedRun({
              runIdentity: "199:1",
              rawStatus: "completed",
              rawConclusion: "success",
            }),
          ]),
        ],
      })
    await saveSelection(repository.id, ["161335"])
    expect((await fetchCiGate(repository.id)).status).toBe("CLOSED")

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "200:2",
              rawStatus: "in_progress",
              rawConclusion: null,
            }),
            observedRun({
              runIdentity: "199:1",
              rawStatus: "completed",
              rawConclusion: "success",
            }),
          ]),
        ],
      })
    await refresh(repository.id)
    const gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("CLOSED")
    expect(gate.activeIncident?.status).toBe("OPEN")
    expect(gate.definitions[0]?.latestRun?.runIdentity).toBe("200:2")
  })

  test("timeout and action-required conclusions latch Closed while canceled does not", async () => {
    const repository = await addRepository()
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "900:1",
              rawStatus: "completed",
              rawConclusion: "timed_out",
            }),
          ]),
        ],
      })
    await saveSelection(repository.id, ["161335"])
    expect((await fetchCiGate(repository.id)).status).toBe("CLOSED")

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "901:1",
              rawStatus: "completed",
              rawConclusion: "success",
            }),
          ]),
        ],
      })
    await refresh(repository.id)
    expect((await fetchCiGate(repository.id)).status).toBe("OPEN")

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "902:1",
              rawStatus: "completed",
              rawConclusion: "action_required",
            }),
          ]),
        ],
      })
    await refresh(repository.id)
    expect((await fetchCiGate(repository.id)).status).toBe("CLOSED")

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("269289", [
            observedRun({
              runIdentity: "903:1",
              rawStatus: "completed",
              rawConclusion: "cancelled",
            }),
          ]),
        ],
      })
    await saveSelection(repository.id, ["269289"])
    const gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("OPEN")
    expect(gate.definitions[0]?.failureLatched).toBe(false)
  })

  test("a failure and later success first seen together become a resolved incident without leaving Closed", async () => {
    const repository = await addRepository()
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "301:1",
              rawStatus: "completed",
              rawConclusion: "success",
              createdAt: "2026-09-07T13:00:00.000Z",
            }),
            observedRun({
              runIdentity: "300:1",
              rawStatus: "completed",
              rawConclusion: "failure",
              createdAt: "2026-09-07T12:00:00.000Z",
            }),
          ]),
        ],
      })
    await saveSelection(repository.id, ["161335"])
    const gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("OPEN")
    expect(gate.activeIncident).toBeNull()
    expect(gate.latestResolvedIncident?.status).toBe("RESOLVED")
    expect(gate.latestResolvedIncident?.recoveryReason).toBe("NEWER_SUCCESS")
    expect(gate.incidentHistory[0]?.status).toBe("RESOLVED")
    expect(gate.incidentHistory[0]?.recoveryReason).toBe("NEWER_SUCCESS")
    expect(gate.incidentHistory[0]?.summary).toBe(
      gate.latestResolvedIncident?.summary,
    )
  })

  test("Closed outranks a later permission error, which otherwise degrades an Open gate", async () => {
    const repository = await addRepository()
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "400:1",
              rawStatus: "completed",
              rawConclusion: "success",
            }),
          ]),
        ],
      })
    await saveSelection(repository.id, ["161335"])
    observe = () =>
      Effect.fail(
        new GitHubRequestError({
          message:
            "Failed to observe CI Gate Definitions for acme/widgets: Actions read required",
          statusCode: 403,
          retryable: false,
        }),
      )
    await refresh(repository.id)
    let gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("DEGRADED")
    expect(gate.diagnostic).toContain("Actions read required")
    expect(gate.activeIncident).toBeNull()

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "401:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await refresh(repository.id)
    observe = () =>
      Effect.fail(
        new GitHubRequestError({
          message:
            "Failed to observe CI Gate Definitions for acme/widgets: Actions read required",
          statusCode: 403,
          retryable: false,
        }),
      )
    await refresh(repository.id)
    gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("CLOSED")
    expect(gate.activeIncident?.status).toBe("OPEN")
  })

  test("removing a failed definition or clearing the selection resolves with an attributable reason", async () => {
    const repository = await addRepository()
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "500:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
          observedDefinition("269289", [
            observedRun({
              runIdentity: "600:1",
              rawStatus: "completed",
              rawConclusion: "success",
            }),
          ]),
        ],
      })
    await saveSelection(repository.id, ["161335", "269289"])
    expect((await fetchCiGate(repository.id)).status).toBe("CLOSED")

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("269289", [
            observedRun({
              runIdentity: "600:1",
              rawStatus: "completed",
              rawConclusion: "success",
            }),
          ]),
        ],
      })
    await saveSelection(repository.id, ["269289"])
    let gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("OPEN")
    expect(gate.latestResolvedIncident?.recoveryReason).toBe(
      "DEFINITION_REMOVED",
    )

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("269289", [
            observedRun({
              runIdentity: "601:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await refresh(repository.id)
    expect((await fetchCiGate(repository.id)).status).toBe("CLOSED")
    releasedRepositories.length = 0
    await saveSelection(repository.id, [])
    expect(releasedRepositories).toEqual([repository.id])
    gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("DISABLED")
    expect(gate.enabled).toBe(false)
    expect(gate.latestResolvedIncident?.recoveryReason).toBe("EMPTY_SELECTION")
  })

  test("a default-branch change clears old latches and starts an optimistic baseline", async () => {
    const repository = await addRepository()
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "700:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await saveSelection(repository.id, ["161335"])
    expect((await fetchCiGate(repository.id)).status).toBe("CLOSED")

    observe = () =>
      Effect.succeed({
        defaultBranch: "develop",
        observations: [observedDefinition("161335", [])],
      })
    await refresh(repository.id)
    const gate = await fetchCiGate(repository.id)
    expect(gate.defaultBranch).toBe("develop")
    expect(gate.status).toBe("OPEN")
    expect(gate.activeIncident).toBeNull()
    expect(gate.latestResolvedIncident?.recoveryReason).toBe(
      "DEFAULT_BRANCH_CHANGED",
    )
    expect(gate.definitions[0]?.diagnostic).toBe("Not observed yet")
  })

  test("a success newer than the latched failure opens the gate even when a newer run is still pending", async () => {
    const repository = await addRepository()
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "100:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await saveSelection(repository.id, ["161335"])
    expect((await fetchCiGate(repository.id)).status).toBe("CLOSED")

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "300:1",
              rawStatus: "queued",
              rawConclusion: null,
            }),
            observedRun({
              runIdentity: "100:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await refresh(repository.id)
    expect((await fetchCiGate(repository.id)).status).toBe("CLOSED")
    expect(
      (await fetchCiGate(repository.id)).definitions[0]?.latestRun,
    ).toMatchObject({ runIdentity: "300:1", rawStatus: "queued" })

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "300:1",
              rawStatus: "queued",
              rawConclusion: null,
            }),
            observedRun({
              runIdentity: "200:1",
              rawStatus: "completed",
              rawConclusion: "success",
            }),
            observedRun({
              runIdentity: "100:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await refresh(repository.id)
    const gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("OPEN")
    expect(gate.definitions[0]?.failureLatched).toBe(false)
    expect(gate.activeIncident).toBeNull()
    expect(gate.latestResolvedIncident?.status).toBe("RESOLVED")
    expect(gate.latestResolvedIncident?.recoveryReason).toBe("NEWER_SUCCESS")
  })

  test("running runs in front of a qualifying success do not keep the gate Closed across repeated polls", async () => {
    const repository = await addRepository()
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "100:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await saveSelection(repository.id, ["161335"])

    const runningAheadOfFailure = [
      observedRun({
        runIdentity: "500:1",
        rawStatus: "in_progress",
        rawConclusion: null,
      }),
      observedRun({
        runIdentity: "400:1",
        rawStatus: "in_progress",
        rawConclusion: null,
      }),
      observedRun({
        runIdentity: "300:1",
        rawStatus: "in_progress",
        rawConclusion: null,
      }),
      observedRun({
        runIdentity: "100:1",
        rawStatus: "completed",
        rawConclusion: "failure",
      }),
    ]
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [observedDefinition("161335", runningAheadOfFailure)],
      })
    await refresh(repository.id)
    await refresh(repository.id)
    expect((await fetchCiGate(repository.id)).status).toBe("CLOSED")

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "500:1",
              rawStatus: "in_progress",
              rawConclusion: null,
            }),
            observedRun({
              runIdentity: "400:1",
              rawStatus: "in_progress",
              rawConclusion: null,
            }),
            observedRun({
              runIdentity: "300:1",
              rawStatus: "in_progress",
              rawConclusion: null,
            }),
            observedRun({
              runIdentity: "200:1",
              rawStatus: "completed",
              rawConclusion: "success",
            }),
            observedRun({
              runIdentity: "100:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await refresh(repository.id)
    const gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("OPEN")
    expect(gate.activeIncident).toBeNull()
    expect(gate.latestResolvedIncident?.recoveryReason).toBe("NEWER_SUCCESS")
  })

  test("an already-stuck bookmark ahead of a qualifying success recovers on ordinary refresh", async () => {
    const repository = await addRepository()
    await saveSelection(repository.id, ["161335"])
    const observedAt = new Date("2026-09-18T08:35:58.000Z")
    await runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService
        yield* db.commitCiGateSnapshot({
          repositoryId: repository.id,
          defaultBranch: "main",
          lastObservedAt: observedAt,
          observations: [
            {
              identity: "161335",
              lastObservedAt: observedAt,
              lastRunIdentity: "300:1",
              lastRunHtmlUrl:
                "https://github.com/acme/widgets/actions/runs/300",
              lastHeadSha: "sha-300:1",
              lastHeadRef: "main",
              lastEvent: "push",
              lastRawStatus: "pending",
              lastRawConclusion: null,
              lastRunCreatedAt: observedAt,
              lastRunUpdatedAt: observedAt,
              failureLatched: true,
              latchedRunIdentity: "100:1",
              latchedRunHtmlUrl:
                "https://github.com/acme/widgets/actions/runs/100",
              observationError: null,
              observationErrorKind: null,
            },
          ],
          incidentsToUpsert: [
            {
              id: "cfi-01K5STUCK000000000000000000",
              repositoryId: repository.id,
              status: "open",
              openedAt: observedAt,
              resolvedAt: null,
              recoveryReason: null,
              summary: "CI Gate closed: CI failed.",
              definitions: [
                {
                  identity: "161335",
                  displayLabel: "CI",
                  firstFailedRunIdentity: "100:1",
                  firstFailedRunHtmlUrl:
                    "https://github.com/acme/widgets/actions/runs/100",
                  joinedAt: observedAt,
                },
              ],
            },
          ],
        })
      }),
    )
    expect((await fetchCiGate(repository.id)).status).toBe("CLOSED")

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "300:1",
              rawStatus: "pending",
              rawConclusion: null,
            }),
            observedRun({
              runIdentity: "200:1",
              rawStatus: "completed",
              rawConclusion: "success",
            }),
            observedRun({
              runIdentity: "100:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await refresh(repository.id)
    const gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("OPEN")
    expect(gate.definitions[0]?.failureLatched).toBe(false)
    expect(gate.activeIncident).toBeNull()
    expect(gate.latestResolvedIncident?.recoveryReason).toBe("NEWER_SUCCESS")
  })

  test("failure then success then a newer failure stays Closed without a transient release", async () => {
    const repository = await addRepository()
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "300:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
            observedRun({
              runIdentity: "200:1",
              rawStatus: "completed",
              rawConclusion: "success",
            }),
            observedRun({
              runIdentity: "100:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await saveSelection(repository.id, ["161335"])
    const gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("CLOSED")
    expect(gate.definitions[0]?.failureLatched).toBe(true)
    expect(gate.definitions[0]?.latestRun?.runIdentity).toBe("300:1")
    expect(gate.activeIncident?.status).toBe("OPEN")
    expect(gate.latestResolvedIncident).toBeNull()
  })

  test("an older run finishing green later does not clear a newer failure", async () => {
    const repository = await addRepository()
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "200:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
            observedRun({
              runIdentity: "100:1",
              rawStatus: "in_progress",
              rawConclusion: null,
            }),
          ]),
        ],
      })
    await saveSelection(repository.id, ["161335"])
    expect((await fetchCiGate(repository.id)).status).toBe("CLOSED")

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "200:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
            observedRun({
              runIdentity: "100:1",
              rawStatus: "completed",
              rawConclusion: "success",
            }),
          ]),
        ],
      })
    await refresh(repository.id)
    const gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("CLOSED")
    expect(gate.activeIncident?.status).toBe("OPEN")
    expect(gate.definitions[0]?.failureLatched).toBe(true)
  })

  test("two selected definitions stay Closed until each latched failure recovers", async () => {
    const repository = await addRepository()
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "100:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
          observedDefinition("269289", [
            observedRun({
              runIdentity: "600:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await saveSelection(repository.id, ["161335", "269289"])
    expect((await fetchCiGate(repository.id)).status).toBe("CLOSED")

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "300:1",
              rawStatus: "queued",
              rawConclusion: null,
            }),
            observedRun({
              runIdentity: "100:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
          observedDefinition("269289", [
            observedRun({
              runIdentity: "800:1",
              rawStatus: "in_progress",
              rawConclusion: null,
            }),
            observedRun({
              runIdentity: "600:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await refresh(repository.id)
    expect((await fetchCiGate(repository.id)).status).toBe("CLOSED")

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "300:1",
              rawStatus: "queued",
              rawConclusion: null,
            }),
            observedRun({
              runIdentity: "200:1",
              rawStatus: "completed",
              rawConclusion: "success",
            }),
            observedRun({
              runIdentity: "100:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
          observedDefinition("269289", [
            observedRun({
              runIdentity: "800:1",
              rawStatus: "in_progress",
              rawConclusion: null,
            }),
            observedRun({
              runIdentity: "600:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await refresh(repository.id)
    let gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("CLOSED")
    expect(
      gate.definitions.find((definition) => definition.identity === "161335")
        ?.failureLatched,
    ).toBe(false)
    expect(
      gate.definitions.find((definition) => definition.identity === "269289")
        ?.failureLatched,
    ).toBe(true)
    expect(gate.activeIncident?.status).toBe("OPEN")

    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "300:1",
              rawStatus: "queued",
              rawConclusion: null,
            }),
            observedRun({
              runIdentity: "200:1",
              rawStatus: "completed",
              rawConclusion: "success",
            }),
          ]),
          observedDefinition("269289", [
            observedRun({
              runIdentity: "700:1",
              rawStatus: "completed",
              rawConclusion: "success",
            }),
            observedRun({
              runIdentity: "600:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await refresh(repository.id)
    gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("OPEN")
    expect(gate.activeIncident).toBeNull()
    expect(gate.latestResolvedIncident?.recoveryReason).toBe("NEWER_SUCCESS")
  })

  test("repeated recovered observations stay Open and do not reopen the incident", async () => {
    const repository = await addRepository()
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "100:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await saveSelection(repository.id, ["161335"])
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "300:1",
              rawStatus: "queued",
              rawConclusion: null,
            }),
            observedRun({
              runIdentity: "100:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await refresh(repository.id)
    const recovered = [
      observedRun({
        runIdentity: "300:1",
        rawStatus: "queued",
        rawConclusion: null,
      }),
      observedRun({
        runIdentity: "200:1",
        rawStatus: "completed",
        rawConclusion: "success",
      }),
      observedRun({
        runIdentity: "100:1",
        rawStatus: "completed",
        rawConclusion: "failure",
      }),
    ]
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [observedDefinition("161335", recovered)],
      })
    await refresh(repository.id)
    const first = await fetchCiGate(repository.id)
    expect(first.status).toBe("OPEN")
    const resolvedSummary = first.latestResolvedIncident?.summary
    expect(first.latestResolvedIncident?.status).toBe("RESOLVED")

    await refresh(repository.id)
    await refresh(repository.id)
    const again = await fetchCiGate(repository.id)
    expect(again.status).toBe("OPEN")
    expect(again.activeIncident).toBeNull()
    expect(again.latestResolvedIncident?.status).toBe("RESOLVED")
    expect(again.latestResolvedIncident?.summary).toBe(resolvedSummary)
  })

  test("an observation error keeps an existing failure latch and its diagnostics", async () => {
    const repository = await addRepository()
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "100:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await saveSelection(repository.id, ["161335"])
    observe = () =>
      Effect.succeed({
        defaultBranch: "main",
        observations: [
          observedDefinition("161335", [
            observedRun({
              runIdentity: "300:1",
              rawStatus: "queued",
              rawConclusion: null,
            }),
            observedRun({
              runIdentity: "100:1",
              rawStatus: "completed",
              rawConclusion: "failure",
            }),
          ]),
        ],
      })
    await refresh(repository.id)

    observe = () =>
      Effect.fail(
        new GitHubRequestError({
          message:
            "Failed to observe CI Gate Definitions for acme/widgets: Actions read required",
          statusCode: 403,
          retryable: false,
        }),
      )
    await refresh(repository.id)
    const gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("CLOSED")
    expect(gate.definitions[0]?.failureLatched).toBe(true)
    expect(gate.definitions[0]?.diagnostic).toContain("Actions read required")
    expect(gate.activeIncident?.status).toBe("OPEN")
  })

  test("commits a newest-page failure and considers repair before historical catch-up", async () => {
    const repository = await addRepository()
    const events: string[] = []
    let repairBeforeCatchUp = false
    const staleKey = "00000000000020383721706:000001"
    const newestKey = "00000000000041698504657:000001"
    observe = (_repository, input) => {
      if (input.scope?.kind === "catch_up") {
        repairBeforeCatchUp = consideredRepositories.includes(repository.id)
        events.push("catch_up")
        return Effect.fail(
          new GitHubRequestError({
            message:
              "Failed to observe CI Gate Definitions for acme/widgets timed out",
            code: "TIMEOUT",
            retryable: true,
          }),
        )
      }
      events.push("latest")
      if (events.filter((event) => event === "latest").length === 1) {
        return Effect.succeed({
          defaultBranch: "main",
          observations: [
            {
              ...observedDefinition("161335", [
                observedRun({
                  runIdentity: "20383721706:1",
                  rawStatus: "completed",
                  rawConclusion: "success",
                  orderKey: staleKey,
                  createdAt: "2025-12-01T00:00:00.000Z",
                }),
              ]),
              historyExhausted: true,
            },
          ],
        })
      }
      return Effect.succeed({
        defaultBranch: "main",
        observations: [
          {
            ...observedDefinition("161335", [
              observedRun({
                runIdentity: "41698504657:1",
                rawStatus: "completed",
                rawConclusion: "failure",
                orderKey: newestKey,
                createdAt: "2026-11-03T18:56:07.000Z",
              }),
            ]),
            historyExhausted: false,
          },
        ],
      })
    }
    await saveSelection(repository.id, ["161335"])
    consideredRepositories.length = 0
    await refresh(repository.id)
    expect(events.at(-1)).toBe("catch_up")
    expect(events.filter((event) => event === "catch_up")).toHaveLength(1)
    expect(repairBeforeCatchUp).toBe(true)
    expect(consideredRepositories).toContain(repository.id)
    const gate = await fetchCiGate(repository.id)
    expect(gate.status).toBe("CLOSED")
    expect(gate.definitions[0]?.failureLatched).toBe(true)
    expect(gate.definitions[0]?.latestRun?.runIdentity).toBe("41698504657:1")
    expect(gate.definitions[0]?.diagnostic).toBeNull()
    expect(gate.definitions[0]?.coverageDiagnostic).toContain("timed out")
    const stored = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const rows = (yield* sql.unsafe(
          `SELECT coverage_state AS coverageState,
                  coverage_checkpoint_run_identity AS checkpoint,
                  coverage_gap_upper_run_identity AS gapUpper,
                  coverage_diagnostic AS diagnostic
           FROM ci_gate_definition_observation
           WHERE repository_id = ?`,
          [repository.id],
        )) as readonly {
          readonly coverageState: string
          readonly checkpoint: string | null
          readonly gapUpper: string | null
          readonly diagnostic: string | null
        }[]
        return rows[0]
      }),
    )
    expect(stored?.coverageState).toBe("gap")
    expect(stored?.checkpoint).toBe("20383721706:1")
    expect(stored?.gapUpper).toBe("41698504657:1")
    expect(stored?.diagnostic).toContain("timed out")
  })

  const observeGapThenCatchUp = async (input: {
    readonly repositoryId: string
    readonly newest: ReturnType<typeof observedRun>[]
    readonly catchUp: ReturnType<typeof observedRun>[]
  }) => {
    let catchUpCalls = 0
    let latestCalls = 0
    observe = (_repository, scopeInput) => {
      if (scopeInput.scope?.kind === "catch_up") {
        catchUpCalls += 1
        return Effect.succeed({
          defaultBranch: "main",
          observations: [
            {
              ...observedDefinition("161335", input.catchUp),
              historyExhausted: false,
            },
          ],
        })
      }
      latestCalls += 1
      if (latestCalls === 1) {
        return Effect.succeed({
          defaultBranch: "main",
          observations: [
            {
              ...observedDefinition("161335", [
                observedRun({
                  runIdentity: "100:1",
                  rawStatus: "completed",
                  rawConclusion: "success",
                  createdAt: "2025-06-01T00:00:00.000Z",
                  orderKey: orderKeyFor(100),
                }),
              ]),
              historyExhausted: true,
            },
          ],
        })
      }
      return Effect.succeed({
        defaultBranch: "main",
        observations: [
          {
            ...observedDefinition("161335", input.newest),
            historyExhausted: false,
          },
        ],
      })
    }
    await saveSelection(input.repositoryId, ["161335"])
    await refresh(input.repositoryId)
    return { gate: await fetchCiGate(input.repositoryId), catchUpCalls }
  }

  test("catch-up does not close the gate on a failure older than a newest-page success", async () => {
    const repository = await addRepository()
    const { gate, catchUpCalls } = await observeGapThenCatchUp({
      repositoryId: repository.id,
      newest: [
        observedRun({
          runIdentity: "900:1",
          rawStatus: "queued",
          rawConclusion: null,
          createdAt: "2026-03-01T00:00:00.000Z",
          orderKey: orderKeyFor(900),
        }),
        observedRun({
          runIdentity: "850:1",
          rawStatus: "completed",
          rawConclusion: "success",
          createdAt: "2026-02-01T00:00:00.000Z",
          orderKey: orderKeyFor(850),
        }),
        observedRun({
          runIdentity: "800:1",
          rawStatus: "completed",
          rawConclusion: "failure",
          createdAt: "2026-01-01T00:00:00.000Z",
          orderKey: orderKeyFor(800),
        }),
      ],
      catchUp: [
        observedRun({
          runIdentity: "800:1",
          rawStatus: "completed",
          rawConclusion: "failure",
          createdAt: "2026-01-01T00:00:00.000Z",
          orderKey: orderKeyFor(800),
        }),
        observedRun({
          runIdentity: "400:1",
          rawStatus: "completed",
          rawConclusion: "failure",
          createdAt: "2025-08-01T00:00:00.000Z",
          orderKey: orderKeyFor(400),
        }),
      ],
    })
    expect(catchUpCalls).toBe(1)
    expect(gate.status).toBe("OPEN")
    expect(gate.definitions[0]?.failureLatched).toBe(false)
    expect(gate.activeIncident).toBeNull()
    expect(gate.definitions[0]?.latestRun?.runIdentity).toBe("900:1")
  })

  test("catch-up does not clear or replace a newer latched failure", async () => {
    const repository = await addRepository()
    const { gate, catchUpCalls } = await observeGapThenCatchUp({
      repositoryId: repository.id,
      newest: [
        observedRun({
          runIdentity: "900:1",
          rawStatus: "queued",
          rawConclusion: null,
          createdAt: "2026-03-01T00:00:00.000Z",
          orderKey: orderKeyFor(900),
        }),
        observedRun({
          runIdentity: "850:1",
          rawStatus: "completed",
          rawConclusion: "failure",
          createdAt: "2026-02-01T00:00:00.000Z",
          orderKey: orderKeyFor(850),
        }),
        observedRun({
          runIdentity: "800:1",
          rawStatus: "completed",
          rawConclusion: "success",
          createdAt: "2026-01-01T00:00:00.000Z",
          orderKey: orderKeyFor(800),
        }),
      ],
      catchUp: [
        observedRun({
          runIdentity: "800:1",
          rawStatus: "completed",
          rawConclusion: "success",
          createdAt: "2026-01-01T00:00:00.000Z",
          orderKey: orderKeyFor(800),
        }),
        observedRun({
          runIdentity: "400:1",
          rawStatus: "completed",
          rawConclusion: "failure",
          createdAt: "2025-08-01T00:00:00.000Z",
          orderKey: orderKeyFor(400),
        }),
      ],
    })
    expect(catchUpCalls).toBe(1)
    expect(gate.status).toBe("CLOSED")
    expect(gate.definitions[0]?.failureLatched).toBe(true)
    expect(gate.definitions[0]?.failingRun?.runIdentity).toBe("850:1")
    expect(gate.activeIncident?.status).toBe("OPEN")
  })

  test("catch-up still records a historical failure when the newest page has no decisive success", async () => {
    const repository = await addRepository()
    const { gate, catchUpCalls } = await observeGapThenCatchUp({
      repositoryId: repository.id,
      newest: [
        observedRun({
          runIdentity: "900:1",
          rawStatus: "queued",
          rawConclusion: null,
          createdAt: "2026-03-01T00:00:00.000Z",
          orderKey: orderKeyFor(900),
        }),
      ],
      catchUp: [
        observedRun({
          runIdentity: "400:1",
          rawStatus: "completed",
          rawConclusion: "failure",
          createdAt: "2025-08-01T00:00:00.000Z",
          orderKey: orderKeyFor(400),
        }),
      ],
    })
    expect(catchUpCalls).toBe(1)
    expect(gate.status).toBe("CLOSED")
    expect(gate.definitions[0]?.failureLatched).toBe(true)
    expect(gate.definitions[0]?.failingRun?.runIdentity).toBe("400:1")
  })

  test("a revisited pending run that fails newer than a newest-page success still closes the gate", async () => {
    const repository = await addRepository()
    const { gate, catchUpCalls } = await observeGapThenCatchUp({
      repositoryId: repository.id,
      newest: [
        observedRun({
          runIdentity: "900:1",
          rawStatus: "queued",
          rawConclusion: null,
          createdAt: "2026-03-01T00:00:00.000Z",
          orderKey: orderKeyFor(900),
        }),
        observedRun({
          runIdentity: "850:1",
          rawStatus: "completed",
          rawConclusion: "success",
          createdAt: "2026-02-01T00:00:00.000Z",
          orderKey: orderKeyFor(850),
        }),
        observedRun({
          runIdentity: "800:1",
          rawStatus: "completed",
          rawConclusion: "failure",
          createdAt: "2026-01-01T00:00:00.000Z",
          orderKey: orderKeyFor(800),
        }),
      ],
      catchUp: [
        observedRun({
          runIdentity: "900:1",
          rawStatus: "completed",
          rawConclusion: "failure",
          createdAt: "2026-03-01T00:00:00.000Z",
          orderKey: orderKeyFor(900),
        }),
        observedRun({
          runIdentity: "800:1",
          rawStatus: "completed",
          rawConclusion: "failure",
          createdAt: "2026-01-01T00:00:00.000Z",
          orderKey: orderKeyFor(800),
        }),
      ],
    })
    expect(catchUpCalls).toBe(1)
    expect(gate.status).toBe("CLOSED")
    expect(gate.definitions[0]?.failingRun?.runIdentity).toBe("900:1")
  })

  test("older catch-up does not clear or replace a latched failure that is off the newest page", async () => {
    const repository = await addRepository()
    let latestCalls = 0
    let catchUpCalls = 0
    const pendingNewest = [
      observedRun({
        runIdentity: "900:1",
        rawStatus: "queued",
        rawConclusion: null,
        createdAt: "2026-03-01T00:00:00.000Z",
        orderKey: orderKeyFor(900),
      }),
    ]
    observe = (_repository, scopeInput) => {
      if (scopeInput.scope?.kind === "catch_up") {
        catchUpCalls += 1
        const runs =
          catchUpCalls === 1
            ? [
                observedRun({
                  runIdentity: "500:1",
                  rawStatus: "completed",
                  rawConclusion: "failure",
                  createdAt: "2026-01-15T00:00:00.000Z",
                  orderKey: orderKeyFor(500),
                }),
                observedRun({
                  runIdentity: "450:1",
                  rawStatus: "completed",
                  rawConclusion: "success",
                  createdAt: "2026-01-01T00:00:00.000Z",
                  orderKey: orderKeyFor(450),
                }),
              ]
            : catchUpCalls === 2
              ? [
                  observedRun({
                    runIdentity: "400:1",
                    rawStatus: "completed",
                    rawConclusion: "success",
                    createdAt: "2025-12-01T00:00:00.000Z",
                    orderKey: orderKeyFor(400),
                  }),
                  observedRun({
                    runIdentity: "300:1",
                    rawStatus: "completed",
                    rawConclusion: "failure",
                    createdAt: "2025-11-01T00:00:00.000Z",
                    orderKey: orderKeyFor(300),
                  }),
                ]
              : [
                  observedRun({
                    runIdentity: "900:1",
                    rawStatus: "completed",
                    rawConclusion: "success",
                    createdAt: "2026-03-01T00:00:00.000Z",
                    orderKey: orderKeyFor(900),
                  }),
                ]
        return Effect.succeed({
          defaultBranch: "main",
          observations: [
            {
              ...observedDefinition("161335", runs),
              historyExhausted: false,
            },
          ],
        })
      }
      latestCalls += 1
      return Effect.succeed({
        defaultBranch: "main",
        observations: [
          {
            ...observedDefinition(
              "161335",
              latestCalls === 1
                ? [
                    observedRun({
                      runIdentity: "100:1",
                      rawStatus: "completed",
                      rawConclusion: "success",
                      createdAt: "2025-06-01T00:00:00.000Z",
                      orderKey: orderKeyFor(100),
                    }),
                  ]
                : pendingNewest,
            ),
            historyExhausted: latestCalls === 1,
          },
        ],
      })
    }
    await saveSelection(repository.id, ["161335"])
    await refresh(repository.id)
    const latched = await fetchCiGate(repository.id)
    expect(latched.definitions[0]?.failingRun?.runIdentity).toBe("500:1")
    await refresh(repository.id)
    const kept = await fetchCiGate(repository.id)
    expect(catchUpCalls).toBe(2)
    expect(kept.status).toBe("CLOSED")
    expect(kept.definitions[0]?.failureLatched).toBe(true)
    expect(kept.definitions[0]?.failingRun?.runIdentity).toBe("500:1")
    await refresh(repository.id)
    const cleared = await fetchCiGate(repository.id)
    expect(catchUpCalls).toBe(3)
    expect(cleared.status).toBe("OPEN")
    expect(cleared.definitions[0]?.failureLatched).toBe(false)
  })

  test("a closed gate keeps the active incident and windows resolved history", async () => {
    const repository = await addRepository()
    await saveSelection(repository.id, ["161335"])
    const now = Date.now()
    const day = 24 * 60 * 60 * 1000
    const openedAt = new Date(now - 30 * day)
    const recentResolvedAt = new Date(now - 2 * day)
    const insideResolvedAt = new Date(now - 6 * day)
    const outsideResolvedAt = new Date(now - 8 * day)
    const justInsideResolvedAt = new Date(now - 7 * day + 60_000)
    const justOutsideResolvedAt = new Date(now - 7 * day - 60_000)
    const incident = (
      id: string,
      status: "open" | "resolved",
      opened: Date,
      resolved: Date | null,
      summary: string,
    ) => ({
      id,
      repositoryId: repository.id,
      status,
      openedAt: opened,
      resolvedAt: resolved,
      recoveryReason: status === "resolved" ? ("newer_success" as const) : null,
      summary,
      definitions: [
        {
          identity: "161335",
          displayLabel: "CI",
          firstFailedRunIdentity: `${id}:1`,
          firstFailedRunHtmlUrl: `https://github.com/acme/widgets/actions/runs/${id}`,
          joinedAt: opened,
        },
      ],
    })
    await runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService
        yield* db.commitCiGateSnapshot({
          repositoryId: repository.id,
          defaultBranch: "trunk",
          lastObservedAt: new Date(now),
          observations: [
            {
              identity: "161335",
              lastObservedAt: new Date(now),
              lastRunIdentity: "901:1",
              lastRunHtmlUrl:
                "https://github.com/acme/widgets/actions/runs/901",
              lastHeadSha: "sha-901",
              lastHeadRef: "trunk",
              lastEvent: "push",
              lastRawStatus: "in_progress",
              lastRawConclusion: null,
              lastRunCreatedAt: new Date(now),
              lastRunUpdatedAt: new Date(now),
              failureLatched: true,
              latchedRunIdentity: "900:1",
              latchedRunHtmlUrl:
                "https://github.com/acme/widgets/actions/runs/900",
              observationError: null,
              observationErrorKind: null,
            },
          ],
          incidentsToUpsert: [
            incident(
              "cfi-active",
              "open",
              openedAt,
              null,
              "CI Gate closed: CI failed.",
            ),
            incident(
              "cfi-recent-old",
              "resolved",
              new Date(now - 20 * day),
              recentResolvedAt,
              "Resolved recently after an old opening.",
            ),
            incident(
              "cfi-inside",
              "resolved",
              new Date(now - 9 * day),
              insideResolvedAt,
              "Resolved six days ago.",
            ),
            incident(
              "cfi-just-inside",
              "resolved",
              new Date(now - 12 * day),
              justInsideResolvedAt,
              "Resolved just inside the window.",
            ),
            incident(
              "cfi-outside",
              "resolved",
              new Date(now - 40 * day),
              outsideResolvedAt,
              "Resolved eight days ago.",
            ),
            incident(
              "cfi-just-outside",
              "resolved",
              new Date(now - 15 * day),
              justOutsideResolvedAt,
              "Resolved just outside the window.",
            ),
          ],
        })
      }),
    )

    const response = await createGraphqlApi(runtime).fetch(
      graphqlRequest({
        query: `query {
          repositories {
            id
            ciGate {
              status
              definitions {
                failureLatched
                failingRun { detectedAt htmlUrl }
                latestRun { rawStatus }
              }
              activeIncident { id openedAt status }
              latestResolvedIncident { id summary }
              incidentHistory { id summary resolvedAt failedRuns { htmlUrl } }
            }
          }
        }`,
      }),
    )
    const payload = (await response.json()) as {
      data: {
        repositories: ReadonlyArray<{
          id: string
          ciGate: {
            status: string
            definitions: ReadonlyArray<{
              failureLatched: boolean
              failingRun: {
                detectedAt: string | null
                htmlUrl: string | null
              } | null
              latestRun: { rawStatus: string | null } | null
            }>
            activeIncident: {
              id: string
              openedAt: string
              status: string
            } | null
            latestResolvedIncident: { id: string; summary: string } | null
            incidentHistory: ReadonlyArray<{
              id: string
              summary: string
              resolvedAt: string | null
              failedRuns: ReadonlyArray<{ htmlUrl: string | null }>
            }>
          }
        }>
      }
    }
    const gate = payload.data.repositories.find(
      (entry) => entry.id === repository.id,
    )?.ciGate
    if (gate === undefined) {
      throw new Error(`Missing repository ${repository.id}`)
    }
    expect(gate.status).toBe("CLOSED")
    expect(gate.definitions[0]?.failureLatched).toBe(true)
    expect(gate.definitions[0]?.latestRun?.rawStatus).toBe("in_progress")
    expect(gate.definitions[0]?.failingRun?.htmlUrl).toContain(
      "/actions/runs/900",
    )
    expect(gate.definitions[0]?.failingRun?.detectedAt).toBeNull()
    expect(gate.activeIncident?.status).toBe("OPEN")
    expect(gate.activeIncident?.openedAt).toBe(openedAt.toISOString())
    expect(gate.latestResolvedIncident?.id).toBe("cfi-recent-old")
    expect(gate.incidentHistory.map((entry) => entry.id)).toEqual([
      "cfi-recent-old",
      "cfi-inside",
      "cfi-just-inside",
    ])
    expect(gate.incidentHistory[0]?.failedRuns[0]?.htmlUrl).toContain(
      "cfi-recent-old",
    )
    expect(gate.incidentHistory.map((entry) => entry.summary)).not.toContain(
      "Resolved eight days ago.",
    )
    expect(gate.incidentHistory.map((entry) => entry.summary)).not.toContain(
      "Resolved just outside the window.",
    )

    const stored = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        return (yield* sql.unsafe(
          `SELECT id FROM ci_failure_incident WHERE repository_id = ?`,
          [repository.id],
        )) as readonly { readonly id: string }[]
      }),
    )
    expect(stored.map((row) => row.id).sort()).toEqual(
      [
        "cfi-active",
        "cfi-recent-old",
        "cfi-inside",
        "cfi-just-inside",
        "cfi-outside",
        "cfi-just-outside",
      ].sort(),
    )
  })

  test("latest resolved stays available when it is older than the history window", async () => {
    const repository = await addRepository()
    const resolvedAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    await runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService
        yield* db.commitCiGateSnapshot({
          repositoryId: repository.id,
          defaultBranch: "trunk",
          lastObservedAt: resolvedAt,
          observations: [],
          incidentsToUpsert: [
            {
              id: "cfi-only-old",
              repositoryId: repository.id,
              status: "resolved",
              openedAt: new Date(resolvedAt.getTime() - 24 * 60 * 60 * 1000),
              resolvedAt,
              recoveryReason: "newer_success",
              summary: "Resolved long before the window.",
              definitions: [],
            },
          ],
        })
      }),
    )
    const gate = await fetchCiGate(repository.id)
    expect(gate.latestResolvedIncident?.summary).toBe(
      "Resolved long before the window.",
    )
    expect(gate.incidentHistory).toEqual([])
    expect(gate.activeIncident).toBeNull()
  })
})

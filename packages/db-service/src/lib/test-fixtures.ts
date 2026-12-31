import { Effect, Layer, Stream } from "effect"
import { DbService, type DbServiceShape } from "./db-service.js"
import {
  RepositoryId,
  type RepositoryRecord,
  defaultIssueTrackerForForge,
} from "./types.js"

const unused = () => Effect.die("not used")

/** Default fixture repository id (valid `RepositoryId` brand). */
export const testRepositoryId = RepositoryId.make(
  "repo-01ARZ3NDEKTSV4RRFFQ69G5FAV",
)

export const makeRepositoryRecord = (
  overrides: Partial<RepositoryRecord> = {},
): RepositoryRecord => {
  const { forge: forgeOverride, issueTracker, ...rest } = overrides
  const forge = forgeOverride ?? "github"
  return {
    id: testRepositoryId,
    forge,
    issueTracker: issueTracker ?? defaultIssueTrackerForForge(forge),
    forgeHost: "github.com",
    projectPath: "acme/widgets",
    localPath: "/repos/acme/widgets",
    isBare: true,
    paused: false,
    selectedAgentBackend: null,
    defaultModel: null,
    defaultThinkingLevel: null,
    reviewModel: null,
    reviewThinkingLevel: null,
    mergePolicy: "off",
    guaranteedMinConcurrentAgentTurns: null,
    includeAllIssueAuthors: false,
    waitForReadyForReviewChecks: true,
    automaticCiRepair: false,
    linearProjectId: null,
    linearProjectName: null,
    linearWorkflowStatuses: [],
    issuesReconciledAt: null,
    savedPullRequestCount: null,
    credentialConfigured: null,
    ...rest,
  }
}

export const stubDbService = (
  overrides: Partial<DbServiceShape> = {},
): DbServiceShape => ({
  repositoryChanges: Stream.never,
  issueChanges: Stream.never,
  workItemChanges: Stream.never,
  pipelineChanges: Stream.never,
  pipelineRevision: Effect.succeed(0),
  notifyIssuesChanged: () => Effect.void,
  notifyWorkItemsChanged: () => Effect.void,
  notifyRepositoriesChanged: Effect.void,
  beginPullRequestCount: () => Effect.succeed(null),
  savePullRequestCount: unused,
  saveRepositoryCredential: () => Effect.void,
  recordGitHubAuthentication: () => Effect.void,
  listGitHubAuthenticationFailures: Effect.succeed([]),
  recordConfirmedMerge: () => Effect.void,
  getConfig: Effect.succeed({
    selectedAgentBackend: "opencode",
    defaultModel: "opencode/deepseek-v4-flash-free",
    defaultThinkingLevel: "high",
    reviewModel: null,
    reviewThinkingLevel: null,
    maxConcurrentAgentTurns: 2,
    maxConcurrentWorkItems: 5,
  }),
  getProviderRecoveryMaxWaitMs: Effect.succeed(null),
  setProviderRecoveryMaxWaitMs: () => Effect.succeed(null),
  listProviderRecoveryEpisodes: Effect.succeed([]),
  getProviderRecoveryEpisode: () => Effect.succeed(null),
  getBackendModelPrefs: () =>
    Effect.succeed({
      defaultModel: "opencode/deepseek-v4-flash-free",
      defaultThinkingLevel: "high",
      reviewModel: null,
      reviewThinkingLevel: null,
    }),
  getRepositoryBackendModelPrefs: () =>
    Effect.succeed({
      defaultModel: null,
      defaultThinkingLevel: null,
      reviewModel: null,
      reviewThinkingLevel: null,
    }),
  updateConfig: unused,
  countUnfinishedWorkItems: Effect.succeed(0),
  countBlockingUnfinishedForGlobalDefault: Effect.succeed(0),
  countBlockingUnfinishedForRepository: () => Effect.succeed(0),
  listSelectedOrInUseBackendIds: Effect.succeed(["opencode"]),
  addRepository: unused,
  updateRepositorySettings: unused,
  notifiesAboutAvailableWork: () => Effect.succeed(false),
  listCiGateDefinitions: () => Effect.succeed([]),
  loadCiGateSelection: (repositoryId) =>
    (
      overrides.listCiGateDefinitions?.(repositoryId) ?? Effect.succeed([])
    ).pipe(Effect.map((definitions) => ({ definitions, revision: null }))),
  loadCiGateSnapshot: () =>
    Effect.succeed({
      state: null,
      observations: [],
      activeIncident: null,
      latestResolvedIncident: null,
    }),
  listResolvedCiFailureIncidents: () => Effect.succeed([]),
  listCiRepairAuthorizations: () => Effect.succeed([]),
  commitCiGateSnapshot: () => Effect.void,
  pauseRepository: unused,
  unpauseRepository: unused,
  listRepositories: unused(),
  removeRepository: unused,
  storeIssue: unused,
  listIssues: unused,
  listWorkItemPullRequests: unused,
  listActiveWorkItemIssueNumbers: () => Effect.succeed([]),
  listUnfinishedCreatePrWorkItems: unused,
  deleteIssue: unused,
  deleteIssueByNativeId: unused,
  markIssuesReconciled: unused,
  ...overrides,
})

export const stubDbServiceLayer = (
  overrides: Partial<DbServiceShape> = {},
): Layer.Layer<DbService> => Layer.succeed(DbService, stubDbService(overrides))

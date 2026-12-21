import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query"
import {
  useBlocker,
  useNavigate,
  useRouter,
  useRouterState,
} from "@tanstack/react-router"
import {
  type CSSProperties,
  type FormEvent,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react"
import Markdown from "react-markdown"
import { formatIssueDisplayId } from "@ready-for-agent/lifecycle-model"
import { COMPLETED_WORK_ITEMS_DEFAULT_PAGE_SIZE as completedWorkItemsDefaultPageSize } from "@ready-for-agent/work-item-lifecycle/jobs-completed-window"
import { formatAgentBackendStatusLabel } from "./agent-backend-status-label.js"
import { AgentBackendWarnings } from "./agent-backend-warnings.js"
import { AgentModelSelect } from "./agent-model-select.js"
import {
  type AgentModelOption,
  CLAUDE_AGENT_BACKEND_ID,
  agentModelCatalogNotice,
  agentModelSaveBlockReason,
  blocksAgentModelSave,
  blocksThinkingLevelSave,
  emptyThinkingLevelOptionLabel,
  formatUnavailableVariantLabel,
  formatVariantLabel,
  governingReviewModelId,
  isClaudeBedrockConfigurationMode,
  isUnavailableCatalogModel,
  reconcileVariantForModel,
  thinkingLevelsForModel,
} from "./agent-model-settings.js"
import { Banner } from "./banner.js"
import { repositoryCardCollapseId, useCardCollapsed } from "./card-collapse.js"
import { CardCollapseToggle } from "./card-collapse-toggle.js"
import { ciGateBypassActionsOffered } from "./ci-gate-bypass-actions.js"
import { createConfigQuery } from "./config-query.js"
import { Copy } from "./copy.js"
import type { ImplementWithSubmitInput } from "./execution-profile-draft.js"
import { ExecutionProfileSummary } from "./execution-profile-summary.js"
import { forgeChangeRequestShort } from "./forge-change-request.js"
import { createHarnessGraphqlClient } from "./harness-graphql.js"
import { ImplementWithIssueDialog } from "./implement-with-issue-dialog.js"
import {
  type GraphqlWorkItemState,
  issueActionEligibility,
} from "./issue-action-eligibility.js"
import { IssueActionsMenu } from "./issue-actions-menu.js"
import {
  formatLastRefreshedAgo,
  isIssueProjectionStale,
} from "./issue-projection-freshness.js"
import {
  formatDuration,
  formatStartedAgo,
  isLiveDurationStatus,
  liveDurationMs,
  useNowMs,
} from "./live-duration.js"
import {
  ParentIssueActionsMenu,
  isParentImplementAllWithAutoMergeEligible,
} from "./parent-issue-actions-menu.js"
import {
  type LifecycleLabelChip,
  type LifecyclePipelineLaneId,
  PIPELINE_LANES,
  type PipelineLaneId,
  lifecycleFocusLaneFor,
  lifecycleLaneForPhase,
  pipelineLaneIdFromServerLaneId,
  planLifecycleChipPresentation,
} from "./pipeline-lanes.js"
import {
  AddRepositoryGuidance,
  EmptyRepositoriesBlankSlate,
  addRepositoryCommandQuery,
} from "./pipeline-page.js"
import {
  ProviderRecoveryStatus,
  type ProviderRecoveryView,
  providerRecoveryReplacesStatusMessage,
} from "./provider-recovery-status.js"
import { followRepositoryIssuesLive } from "./refresh-issues-live.js"
import {
  followOpenPullRequestCountLive,
  openPullRequestCountPresentation,
  openPullRequestCountsQueryKey,
} from "./refresh-open-pull-request-count-live.js"
import {
  followRepositoryMembershipLive,
  liveUpdatesWarningPresentation,
} from "./refresh-repositories-live.js"
import {
  completedWorkItemsHistoryQueryKeyPrefix,
  followRepositoryWorkItemsLive,
  kanbanStatusQueryKeyPrefix,
} from "./refresh-work-items-live.js"
import {
  emptyRelevantIssuesGuidance,
  refreshIssuesUnauthenticatedTitle,
} from "./relevant-issues-guidance.js"
import {
  type Forge,
  type Repository,
  decodeForge,
  repositoriesQuery,
} from "./repositories-query.js"
import { RepositoryCiGateCardDetails } from "./repository-ci-gate-card.js"
import {
  RepositorySettingsCiGateSection,
  ciGateCatalogViewFromQuery,
} from "./repository-settings-ci-gate.js"
import {
  isRepositorySettingsPathFor,
  markRepositorySettingsOpenedFromInApp,
  parseRepositorySettingsRepositoryId,
  readRepositorySettingsHistoryState,
  wasRepositorySettingsOpenedFromInAppThisDocument,
} from "./routed-dialog.js"
import { openSessionTelemetry } from "./session-telemetry-nav.js"
import { sessionWorktreeParts } from "./session-worktree-line.js"
import { startWorkBannerMessage } from "./start-work-banner-message.js"
import { cx, ui } from "./ui.js"
import { workItemIssueUrl } from "./work-item-issue-url.js"
import {
  canShowWorkItemResetAction,
  workItemPauseControl,
} from "./work-item-job-actions.js"
import { WorkItemOutcomePresentation } from "./work-item-outcome-presentation.js"
import {
  isStatusMessageAlarm,
  lifecycleLaneCssVars,
  lifecycleStepChipClassNameForStatus,
  statusBadgeClassNameForStatus,
  statusMessageClassNameForStatus,
} from "./work-item-progress-chrome.js"
import { workItemPullRequestUrl } from "./work-item-pull-request-url.js"
import { WorkItemResetButton } from "./work-item-reset-button.js"

// Re-export for callers that still import from the home route module.
export type { Repository } from "./repositories-query.js"
export { repositoriesQuery } from "./repositories-query.js"

const FORGE_TOKEN_SCOPES_DOC_URL =
  "https://github.com/berenddeboer/ready-for-agent/blob/main/docs/forge-token-scopes.md"

const graphql = createHarnessGraphqlClient({ batch: true })
// Forge CI Gate catalog listing must not pin co-batched config/models/backends.
const graphqlUnbatched = createHarnessGraphqlClient({ batch: false })
const configQuery = createConfigQuery(graphql)

type AgentBackendInfo = {
  id: string
  label: string
  configurationMode: string | null
}

const modelsQuery = {
  queryKey: ["models"],
  staleTime: Number.POSITIVE_INFINITY,
  gcTime: Number.POSITIVE_INFINITY,
  queryFn: async () => {
    const result = await graphql.query({
      models: { id: true, thinkingLevels: true, name: true, kind: true },
    })
    return result.models
  },
}

const agentBackendsQuery = {
  queryKey: ["agentBackends"],
  staleTime: Number.POSITIVE_INFINITY,
  gcTime: Number.POSITIVE_INFINITY,
  queryFn: async () => {
    const result = await graphql.query({
      agentBackends: { id: true, label: true, configurationMode: true },
    })
    return result.agentBackends
  },
}

const ciGateCatalogQuery = (repositoryId: string) => ({
  queryKey: ["ciGateCatalog", repositoryId] as const,
  queryFn: async () => {
    const result = await graphqlUnbatched.query({
      ciGateCatalog: {
        __args: { repositoryId },
        error: true,
        definitions: {
          identity: true,
          displayLabel: true,
          kind: true,
          diagnosticMetadata: true,
        },
      },
    })
    return result.ciGateCatalog
  },
})

/** Empty select value means inherit the harness default (null override). */
const HARNESS_DEFAULT_BACKEND_VALUE = ""

/**
 * Dedicated cache identity for GitHub open non-draft Pull Request counts.
 * Independent of {@link repositoriesQuery}: a slow or failed count must not
 * cancel or block the Configured Repositories projection. Failures remain
 * failures so TanStack Query can retain the last successful count map, or
 * present unavailable when there is no successful observation yet.
 */
const openPullRequestCountsQuery = {
  queryKey: openPullRequestCountsQueryKey,
  queryFn: async (): Promise<Readonly<Record<string, number>>> => {
    const result = await graphql.query({
      repositories: {
        id: true,
        pullRequestCount: true,
      },
    })
    return Object.fromEntries(
      result.repositories.map(({ id, pullRequestCount }) => [
        id,
        pullRequestCount,
      ]),
    )
  },
}

export const issuesQuery = (repositoryId: string) => ({
  queryKey: ["issues", repositoryId],
  queryFn: async () => {
    const result = await graphql.query({
      issues: {
        __args: { repositoryId },
        id: true,
        repositoryId: true,
        issueNumber: true,
        issueTracker: true,
        nativeId: true,
        displayId: true,
        title: true,
        url: true,
        state: true,
        issueAuthor: true,
        parent: {
          issueNumber: true,
          issueUrl: true,
          nativeId: true,
          displayId: true,
        },
        hasChildren: true,
        blockedBy: {
          issueNumber: true,
          issueUrl: true,
          nativeId: true,
          displayId: true,
        },
      },
    })
    return result.issues
  },
})

type RepositoryIssue = {
  id: string
  repositoryId: string
  issueNumber: number
  issueTracker: string
  nativeId: string
  displayId: string
  title: string
  url: string
  state: "OPEN" | "CLOSED"
  issueAuthor: string | null
  parent: {
    issueNumber: number
    issueUrl: string
    nativeId: string
    displayId: string
  } | null
  hasChildren: boolean
  blockedBy: readonly {
    issueNumber: number
    issueUrl: string
    nativeId: string
    displayId: string
  }[]
}

type WorkItemState = GraphqlWorkItemState

type WorkItemStatus =
  | "QUEUED"
  | "RUNNING"
  | "SUCCEEDED"
  | "FAILED"
  | "INTERRUPTED"
  | "CANCELLED"
  | "POSTPONED"
  | "COMPLETE"
  | "ABANDONED"
  | "NEEDS_HUMAN"
  | "NEEDS_HUMAN_REVIEW"
  | "WAITING_FOR_WORKER_SLOT"
  | "WAITING_FOR_BLOCKERS"
  | "WAITING_FOR_CI_REPAIR"
  | "WAITING_FOR_CI_TO_FINISH"
  | "WAITING_FOR_GITHUB"
  | "WAITING_FOR_PROVIDER"

export type WorkItem = {
  id: string
  repositoryId: string
  origin: "ISSUE" | "CI_REPAIR" | "SPEC_VALIDATION"
  issueNumber: number | null
  ciRepairDefaultBranch: string | null
  ciRepairHeadSha: string | null
  ciRepairFailingRuns: readonly {
    runIdentity: string
    htmlUrl: string | null
    displayLabel: string
  }[]
  issueSource: {
    tracker: string
    nativeId: string
    displayId: string
    url: string
  } | null
  issueTitle: string | null
  pullRequestNumber: number | null
  agentBackend: { id: string; label: string }
  executionProfile?: {
    backend: { id: string; label: string }
    buildModel: string
    buildThinkingLevel: string | null
    reviewSameAsBuild: boolean
    reviewModel: string
    reviewThinkingLevel: string | null
  } | null
  mergeMode?: "ORDINARY" | "ALWAYS"
  mergePolicy?: "OFF" | "CLASSIFY" | "ALWAYS" | null
  pauseBeforeStep?: WorkItemState | null
  state: WorkItemState
  stateLabel: string
  status: WorkItemStatus
  statusLabel: string
  statusMessage: string | null
  latestStepRunDetail: {
    causeChain: readonly {
      name: string | null
      code: string | null
      message: string | null
    }[]
    code: string | null
  } | null
  postponedUntil: string | null
  providerRecovery?: ProviderRecoveryView | null
  paused: boolean
  hasActiveStepRun: boolean
  canRetry: boolean
  canResume?: boolean
  decisionRequest?: string | null
  specWaiverDecision?: {
    stepRunId: string
    requirements: readonly {
      requirementId: string
      requirement: string
      trackerQuote: string | null
    }[]
  } | null
  isTerminal: boolean
  failureCode: string | null
  sessionId: string | null
  worktreePath: string | null
  completionSummary: string | null
  createdAt: string
  stateReadyAt: string
  lifecycleLabels: readonly {
    phase: string
    label: string
    status: WorkItemStatus
    durationMs: number | null
  }[]
  ciRepair: {
    canAuthorize: boolean
    active: {
      authorizedAt: string
      sourceAction: "IMPLEMENT_CI_GATE_BYPASS" | "AUTHORIZE_CI_GATE_BYPASS"
      incident: {
        id: string
        status: "OPEN" | "RESOLVED"
        summary: string
      }
    } | null
    history: readonly {
      authorizedAt: string
      sourceAction: "IMPLEMENT_CI_GATE_BYPASS" | "AUTHORIZE_CI_GATE_BYPASS"
      incident: {
        id: string
        status: "OPEN" | "RESOLVED"
        summary: string
      }
    }[]
  }
}

const workItemFields = {
  id: true,
  repositoryId: true,
  origin: true,
  issueNumber: true,
  ciRepairDefaultBranch: true,
  ciRepairHeadSha: true,
  ciRepairFailingRuns: {
    runIdentity: true,
    htmlUrl: true,
    displayLabel: true,
  },
  issueSource: {
    tracker: true,
    nativeId: true,
    displayId: true,
    url: true,
  },
  issueTitle: true,
  pullRequestNumber: true,
  agentBackend: { id: true, label: true },
  executionProfile: {
    backend: { id: true, label: true },
    buildModel: true,
    buildThinkingLevel: true,
    reviewSameAsBuild: true,
    reviewModel: true,
    reviewThinkingLevel: true,
  },
  mergeMode: true,
  mergePolicy: true,
  pauseBeforeStep: true,
  state: true,
  stateLabel: true,
  status: true,
  statusLabel: true,
  statusMessage: true,
  latestStepRunDetail: {
    causeChain: {
      name: true,
      code: true,
      message: true,
    },
    code: true,
  },
  postponedUntil: true,
  providerRecovery: {
    status: true,
    lifecycleStep: true,
    providerId: true,
    providerLabel: true,
    model: true,
    providerCode: true,
    reasonMessage: true,
    episodeStartedAt: true,
    attemptCount: true,
    nextAttemptAt: true,
    escalated: true,
    exhaustedAt: true,
  },
  paused: true,
  hasActiveStepRun: true,
  canRetry: true,
  canResume: true,
  decisionRequest: true,
  specWaiverDecision: {
    stepRunId: true,
    requirements: {
      requirementId: true,
      requirement: true,
      trackerQuote: true,
    },
  },
  isTerminal: true,
  failureCode: true,
  sessionId: true,
  worktreePath: true,
  completionSummary: true,
  createdAt: true,
  stateReadyAt: true,
  lifecycleLabels: {
    phase: true,
    label: true,
    status: true,
    durationMs: true,
  },
  ciRepair: {
    canAuthorize: true,
    active: {
      authorizedAt: true,
      sourceAction: true,
      incident: {
        id: true,
        status: true,
        summary: true,
      },
    },
    history: {
      authorizedAt: true,
      sourceAction: true,
      incident: {
        id: true,
        status: true,
        summary: true,
      },
    },
  },
} as const

type WorkItemsListKindArg = "WORKING" | "FAILED" | "COMPLETED"

type WorkItemsQueryOptions = {
  readonly listKind?: WorkItemsListKindArg
  readonly limit?: number
}

/** Historical Completed page size (server-paginated archive on /completed). */
export const COMPLETED_WORK_ITEMS_PAGE_SIZE = completedWorkItemsDefaultPageSize

export const workItemsQuery = (
  repositoryId: string,
  options: WorkItemsQueryOptions = {},
) => {
  const listKind = options.listKind
  const limit = options.limit
  return {
    queryKey: [
      "work-items",
      repositoryId,
      listKind ?? null,
      limit ?? null,
    ] as const,
    queryFn: async (): Promise<readonly WorkItem[]> => {
      const result = await graphql.query({
        workItems: {
          __args: {
            repositoryId,
            ...(listKind === undefined ? {} : { listKind }),
            ...(limit === undefined ? {} : { limit }),
          },
          ...workItemFields,
        },
      })
      return result.workItems
    },
  }
}

/** Server `kanbanStatus` projection used by the visual board. */
export type KanbanStatusProjection = {
  readonly repositoryId: string | null
  readonly lanes: readonly {
    readonly id: PipelineLaneId
    readonly label: string
    readonly count: number
    readonly workItems: readonly WorkItem[]
  }[]
}

/**
 * Server-owned six-lane Kanban projection. When `repositoryId` is null, covers
 * every configured Repository (filter applied server-side after the shared
 * source windows). Lane membership and ordering are authoritative; the board
 * does not reclassify.
 */
export const kanbanStatusQuery = (repositoryId: string | null) => ({
  queryKey: [...kanbanStatusQueryKeyPrefix, repositoryId] as const,
  // No cross-key placeholder: a repository filter switch must not paint the
  // previous source set under the new selection while the projection loads.
  queryFn: async (): Promise<KanbanStatusProjection> => {
    const result = await graphql.query({
      kanbanStatus: {
        __args: repositoryId === null ? {} : { repositoryId },
        repository: { id: true },
        lanes: {
          id: true,
          label: true,
          count: true,
          workItems: {
            workItem: workItemFields,
          },
        },
      },
    })
    const status = result.kanbanStatus
    const lanes: KanbanStatusProjection["lanes"][number][] = []
    for (const lane of status.lanes) {
      const pipelineLaneId = pipelineLaneIdFromServerLaneId(lane.id)
      if (pipelineLaneId === null) {
        throw new Error(`Unknown Kanban lane id from server: ${lane.id}`)
      }
      lanes.push({
        id: pipelineLaneId,
        label: lane.label,
        count: lane.count,
        workItems: lane.workItems.map((row) => row.workItem),
      })
    }
    return {
      repositoryId: status.repository?.id ?? null,
      lanes,
    }
  },
})

export type CompletedWorkItemsPage = {
  readonly items: readonly WorkItem[]
  readonly page: number
  readonly pageSize: number
  readonly totalCount: number
  readonly hasNextPage: boolean
  readonly hasPreviousPage: boolean
}

/**
 * Historical Completed Work Items across all repositories (server-paginated).
 * Distinct from the Kanban Merged lane (rolling 24 h via `kanbanStatus`).
 */
export const completedWorkItemsHistoryQuery = (page: number) => ({
  queryKey: [
    ...completedWorkItemsHistoryQueryKeyPrefix,
    page,
    COMPLETED_WORK_ITEMS_PAGE_SIZE,
  ] as const,
  // Keep the prior page visible while the next page loads so pagination does
  // not flash a full-board skeleton (and so live updates stay mounted).
  placeholderData: keepPreviousData,
  queryFn: async (): Promise<CompletedWorkItemsPage> => {
    const result = await graphql.query({
      completedWorkItems: {
        __args: {
          page,
          pageSize: COMPLETED_WORK_ITEMS_PAGE_SIZE,
        },
        items: workItemFields,
        page: true,
        pageSize: true,
        totalCount: true,
        hasNextPage: true,
        hasPreviousPage: true,
      },
    })
    return result.completedWorkItems
  },
})

const patchWorkItemsCaches = (
  queryClient: ReturnType<typeof useQueryClient>,
  repositoryId: string,
  update: (
    current: readonly WorkItem[] | undefined,
  ) => readonly WorkItem[] | undefined,
) => {
  for (const [queryKey] of queryClient.getQueriesData<readonly WorkItem[]>({
    queryKey: ["work-items", repositoryId],
  })) {
    queryClient.setQueryData<readonly WorkItem[]>(queryKey, update)
  }

  // Board tickets come from the server Kanban projection. Keep nested Work
  // Item rows in sync for pause/start/retry so controls stay responsive without
  // waiting for the next SSE refresh. Reset (delete) may leave an empty lane
  // slot until the projection refetches membership.
  for (const [
    queryKey,
    data,
  ] of queryClient.getQueriesData<KanbanStatusProjection>({
    queryKey: kanbanStatusQueryKeyPrefix,
  })) {
    if (data === undefined) continue
    let changed = false
    const lanes = data.lanes.map((lane) => {
      // Only lanes that already hold this repository's items can change from
      // pause/start/retry/reset patches scoped by repositoryId.
      if (!lane.workItems.some((item) => item.repositoryId === repositoryId)) {
        return lane
      }
      const nextItems = update(lane.workItems)
      if (nextItems === undefined) {
        return lane
      }
      const same =
        nextItems.length === lane.workItems.length &&
        nextItems.every((item, index) => item === lane.workItems[index])
      if (same) {
        return lane
      }
      changed = true
      return {
        ...lane,
        workItems: nextItems,
        count: nextItems.length,
      }
    })
    if (changed) {
      queryClient.setQueryData<KanbanStatusProjection>(queryKey, {
        ...data,
        lanes,
      })
    }
  }
}

export function RepositoryCards() {
  const queryClient = useQueryClient()
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const { data: repositories } = useSuspenseQuery(repositoriesQuery)
  const { data: addRepositoryCommand } = useSuspenseQuery(
    addRepositoryCommandQuery,
  )
  // Populated footer only; empty state uses EmptyRepositoriesBlankSlate.
  const [liveUpdatesUnavailable, setLiveUpdatesUnavailable] = useState(false)
  const [issuesChangeCounts, setIssuesChangeCounts] = useState<
    Readonly<Record<string, number>>
  >({})
  const repositoryIdsRef = useRef(repositories.map(({ id }) => id))
  repositoryIdsRef.current = repositories.map(({ id }) => id)
  // Stale `/repos/<id>/settings` links: in-dialog not-found over Repos (issue #842).
  const routedRepositoryId = parseRepositorySettingsRepositoryId(pathname)
  const repositoryMissing =
    routedRepositoryId !== undefined &&
    !repositories.some((repository) => repository.id === routedRepositoryId)

  // Repository membership SSE: transport health drives the live-updates
  // warning; authoritative catch-up and dedicated open-PR counts run
  // independently and cannot mark a healthy stream unavailable.
  useEffect(() => {
    const controller = new AbortController()
    void followRepositoryMembershipLive({
      queryClient,
      repositoriesQuery,
      signal: controller.signal,
      onLiveUpdatesUnavailable: setLiveUpdatesUnavailable,
    })
    return () => controller.abort()
  }, [queryClient])

  useEffect(() => {
    const controller = new AbortController()
    void followRepositoryIssuesLive({
      getRepositoryIds: () => repositoryIdsRef.current,
      onRepositoryChanged: (repositoryId) => {
        setIssuesChangeCounts((counts) => ({
          ...counts,
          [repositoryId]: (counts[repositoryId] ?? 0) + 1,
        }))
      },
      queryClient,
      queries: {
        repositories: repositoriesQuery,
        issues: issuesQuery,
        workItems: workItemsQuery,
      },
      signal: controller.signal,
    })
    return () => controller.abort()
  }, [queryClient])

  useEffect(() => {
    const controller = new AbortController()
    void followRepositoryWorkItemsLive({
      getRepositoryIds: () => repositoryIdsRef.current,
      queryClient,
      queries: {
        workItems: workItemsQuery,
      },
      signal: controller.signal,
    })
    return () => controller.abort()
  }, [queryClient])

  // GitHub-authoritative open non-draft PR header counts: dedicated projection
  // only — poll while visible and refetch when a backgrounded tab returns
  // (external PRs do not emit Work Item SSE events). Never touches repositoriesQuery.
  useEffect(() => {
    const controller = new AbortController()
    void followOpenPullRequestCountLive({
      queryClient,
      openPullRequestCountsQuery,
      signal: controller.signal,
    })
    return () => controller.abort()
  }, [queryClient])

  const warningPresentation = liveUpdatesWarningPresentation(
    liveUpdatesUnavailable,
  )
  const warning =
    warningPresentation !== null ? (
      <Banner className="mb-4" tone="alarm" tag="Live">
        {warningPresentation.message}
      </Banner>
    ) : null

  if (repositories.length === 0) {
    return (
      <>
        {warning}
        <EmptyRepositoriesBlankSlate />
        {repositoryMissing && routedRepositoryId !== undefined && (
          <RepositorySettingsNotFoundDialog repositoryId={routedRepositoryId} />
        )}
      </>
    )
  }

  return (
    <>
      {warning}
      <section className={ui.repoCards} aria-label="Configured repositories">
        {repositories.map((repository) => (
          <RepositoryCard
            issuesChangeCount={issuesChangeCounts[repository.id] ?? 0}
            key={repository.id}
            repository={repository}
          />
        ))}
      </section>
      <div className="mt-10 sm:mt-12">
        <AddRepositoryGuidance command={addRepositoryCommand} />
      </div>
      {repositoryMissing && routedRepositoryId !== undefined && (
        <RepositorySettingsNotFoundDialog repositoryId={routedRepositoryId} />
      )}
    </>
  )
}

/**
 * Accessible in-dialog “Repository not found” for stale settings links
 * (issue #842). Renders over the Repos background; Close replaces to `/repos`.
 */
function RepositorySettingsNotFoundDialog({
  repositoryId,
}: {
  repositoryId: string
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const navigate = useNavigate()
  const dismissingRouteRef = useRef(false)

  const leaveToRepos = () => {
    dismissingRouteRef.current = true
    dialogRef.current?.close()
    void navigate({
      to: "/repos",
      search: (prev) => prev,
      replace: true,
    })
  }

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog === null) {
      return
    }
    if (!dialog.open) {
      dialog.showModal()
    }
  }, [])

  return (
    <dialog
      ref={dialogRef}
      className={ui.dialogPanel}
      aria-labelledby="repo-settings-not-found-title"
      onClose={() => {
        if (dismissingRouteRef.current) {
          dismissingRouteRef.current = false
          return
        }
        void navigate({
          to: "/repos",
          search: (prev) => prev,
          replace: true,
        })
      }}
    >
      <div className={ui.dialogHeader}>
        <p className={ui.dialogKicker}>Repository settings</p>
        <h2 id="repo-settings-not-found-title" className={ui.dialogTitle}>
          Repository not found
        </h2>
        <p className={ui.dialogLede}>
          No configured Repository matches this link. It may have been removed,
          or the address is out of date.
        </p>
      </div>
      <div className={ui.dialogBodySectioned}>
        <Banner
          className={ui.bannerCompact}
          tone="alarm"
          tag="Missing"
          role="alert"
        >
          Repository <code>{repositoryId}</code> is not configured on this
          Harness.
        </Banner>
      </div>
      <div className={ui.dialogFooter}>
        <button
          type="button"
          className={ui.platePrimary}
          onClick={leaveToRepos}
        >
          Close
        </button>
      </div>
    </dialog>
  )
}

/**
 * Decorative six-lane top rail for Repository cards. Order and colors come
 * straight from `PIPELINE_LANES` (canonical Pipeline lane assembly) so the
 * rail cannot drift; lane fills are theme-invariant hex values that match the
 * `--lane-*` CSS tokens. Purely ornamental — hidden from assistive technology.
 */
function RepoCardRail() {
  return (
    <div className={ui.repoCardRail} aria-hidden="true">
      {PIPELINE_LANES.map((lane) => (
        <span
          key={lane.id}
          className={ui.repoCardRailSegment}
          style={{ backgroundColor: lane.color }}
        />
      ))}
      <span className={cx(ui.repoCardRailRivet, ui.repoCardRailRivetL)} />
      <span className={cx(ui.repoCardRailRivet, ui.repoCardRailRivetR)} />
    </div>
  )
}

function RepositoryCard({
  issuesChangeCount,
  repository,
}: {
  issuesChangeCount: number
  repository: Repository
}) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const router = useRouter()
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const repositorySettingsHistoryState = useRouterState({
    select: (s) => readRepositorySettingsHistoryState(s.location.state),
  })
  // Routed `/repos/<id>/settings` open (issue #842). Dialog is route-owned.
  const settingsOpen = isRepositorySettingsPathFor(pathname, repository.id)
  // Optimistic open until the route commits (mirrors harness local || routed).
  const [optimisticSettingsOpen, setOptimisticSettingsOpen] = useState(false)
  const dialogOpen = settingsOpen || optimisticSettingsOpen
  const dismissingRouteRef = useRef(false)
  // Explicit in-app open markers live at module scope so remounting Repos when
  // pushing `/repos/<id>/settings` still treats Cancel/Save as history.back().
  // Full reload clears the module set so close uses replace → `/repos`.
  const settingsOpenNavigatePendingRef = useRef(false)
  // Invalidate in-flight open navigates when the operator dismisses early.
  const settingsOpenIntentGenerationRef = useRef(0)
  // Leave as soon as the settings route commits after an early dismiss or a
  // successful Save that finished before navigate landed (issue #842 review).
  const leaveWhenSettingsRouteCommitsRef = useRef(false)
  const dismissSettingsRef = useRef<
    (options?: { ignoreBlocker?: boolean }) => void
  >(() => {})
  const [githubTokenCreated, setGithubTokenCreated] = useState(false)
  const [gitlabTokenCreated, setGitlabTokenCreated] = useState(false)
  const [azureDevOpsTokenCreated, setAzureDevOpsTokenCreated] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [awaitingRefresh, setAwaitingRefresh] = useState(false)
  const issuesChangeCountOnRefresh = useRef(issuesChangeCount)
  const settingsDialogRef = useRef<HTMLDialogElement>(null)
  // Catalog queries enable for routed open and the optimistic open window so
  // the first paint after menu click is not a cold catalog (issue #842 review).
  const config = useQuery({ ...configQuery, enabled: dialogOpen })
  const models = useQuery({ ...modelsQuery, enabled: dialogOpen })
  const agentBackends = useQuery({
    ...agentBackendsQuery,
    enabled: dialogOpen,
  })
  const ciGateCatalog = useQuery({
    ...ciGateCatalogQuery(repository.id),
    enabled: dialogOpen,
    meta: { checksAmbientGitHubAuthentication: repository.forge === "github" },
  })
  const [issueTracker, setIssueTracker] = useState(repository.issueTracker)
  const [linearProjectId, setLinearProjectId] = useState(
    repository.linearProjectId ?? "",
  )
  const [linearWorkflowStatuses, setLinearWorkflowStatuses] = useState(() => [
    ...repository.linearWorkflowStatuses,
  ])
  const [linearTokenCreated, setLinearTokenCreated] = useState(false)
  const linearEnabled = issueTracker === "linear"
  const linearCredential = useQuery({
    queryKey: ["linearCredential"],
    enabled: dialogOpen && linearEnabled,
    queryFn: async () => {
      const result = await graphql.query({
        linearCredential: {
          configured: true,
          secretName: true,
          creationUrl: true,
        },
      })
      return result.linearCredential
    },
  })
  const linearProjects = useQuery({
    queryKey: ["linearProjects"],
    enabled:
      dialogOpen && linearEnabled && linearCredential.data?.configured === true,
    queryFn: async () => {
      const result = await graphql.query({
        linearProjects: {
          id: true,
          name: true,
          url: true,
        },
      })
      return result.linearProjects
    },
  })
  const linearWorkflow = useQuery({
    queryKey: ["linearProjectWorkflow", linearProjectId],
    enabled:
      dialogOpen &&
      linearEnabled &&
      linearProjectId !== "" &&
      linearCredential.data?.configured === true,
    queryFn: async () => {
      const result = await graphql.query({
        linearProjectWorkflow: {
          __args: { projectId: linearProjectId },
          teamId: true,
          teamKey: true,
          teamName: true,
          suggestedInProgressStateId: true,
          suggestedDoneStateId: true,
          states: {
            id: true,
            name: true,
            type: true,
            position: true,
          },
        },
      })
      return result.linearProjectWorkflow
    },
  })
  const linearRequestError =
    linearCredential.error ?? linearProjects.error ?? linearWorkflow.error
  useEffect(() => {
    const teams = linearWorkflow.data
    if (teams === undefined || teams.length === 0) {
      return
    }
    setLinearWorkflowStatuses((current) => {
      if (current.length > 0) {
        return current
      }
      return teams.flatMap((team) => {
        const inProgress = team.states.find(
          (state) => state.id === team.suggestedInProgressStateId,
        )
        const done = team.states.find(
          (state) => state.id === team.suggestedDoneStateId,
        )
        if (inProgress === undefined || done === undefined) {
          return []
        }
        return [
          {
            teamId: team.teamId,
            teamKey: team.teamKey,
            teamName: team.teamName,
            inProgressStateId: inProgress.id,
            inProgressStateName: inProgress.name,
            doneStateId: done.id,
            doneStateName: done.name,
          },
        ]
      })
    })
  }, [linearWorkflow.data])

  const addLinearApiKey = useMutation({
    mutationFn: async () => {
      const result = await graphql.mutation({
        addLinearApiKey: {
          configured: true,
          secretName: true,
          creationUrl: true,
        },
      })
      return result.addLinearApiKey
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["linearCredential"] })
      void queryClient.invalidateQueries({ queryKey: ["linearProjects"] })
    },
  })
  const [forge, setForge] = useState<Forge>(repository.forge)
  const [forgeHost, setForgeHost] = useState(repository.forgeHost)
  const [projectPath, setProjectPath] = useState(repository.projectPath)
  const [paused, setPaused] = useState(repository.paused)
  // null override = inherit harness default; select value is "" for inherit.
  const [selectedAgentBackend, setSelectedAgentBackend] = useState<
    string | null
  >(repository.selectedAgentBackend)
  const [defaultModel, setDefaultModel] = useState(
    repository.defaultModel ?? "",
  )
  const [defaultThinkingLevel, setDefaultVariant] = useState(
    repository.defaultThinkingLevel ?? "",
  )
  const [reviewModel, setReviewModel] = useState(repository.reviewModel ?? "")
  const [reviewThinkingLevel, setReviewVariant] = useState(
    repository.reviewThinkingLevel ?? "",
  )
  const [mergePolicy, setMergePolicy] = useState(repository.mergePolicy)
  const [includeAllIssueAuthors, setIncludeAllIssueAuthors] = useState(
    repository.includeAllIssueAuthors,
  )
  const [waitForReadyForReviewChecks, setWaitForReadyForReviewChecks] =
    useState(repository.waitForReadyForReviewChecks)
  const [automaticCiRepair, setAutomaticCiRepair] = useState(
    repository.automaticCiRepair,
  )
  const [selectedCiGateIdentities, setSelectedCiGateIdentities] = useState(() =>
    repository.selectedCiGateDefinitions.map(
      (definition) => definition.identity,
    ),
  )
  const [previewModels, setPreviewModels] = useState<
    readonly AgentModelOption[] | null
  >(null)
  const [previewProvider, setPreviewProvider] = useState<{
    id: string
    label: string
  } | null>(null)
  const [previewWarnings, setPreviewWarnings] = useState<readonly string[]>([])
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [previewPending, setPreviewPending] = useState(false)
  const [harnessPrefsForDraft, setHarnessPrefsForDraft] = useState<{
    defaultModel: string | null
    defaultThinkingLevel: string | null
    reviewModel: string | null
    reviewThinkingLevel: string | null
  } | null>(null)
  const previewGenerationRef = useRef(0)
  // Bumped by prepareSettingsSession so Preview re-runs after a routed open
  // (Forward / direct) that otherwise abandons the first in-flight fetch.
  const [settingsPreviewEpoch, setSettingsPreviewEpoch] = useState(0)
  // Dialog-session stash so switching backends and back restores form fields.
  // Server map for non-projected backends needs repositoryModelPrefs.
  type DraftModelPrefs = {
    defaultModel: string | null
    defaultThinkingLevel: string | null
    reviewModel: string | null
    reviewThinkingLevel: string | null
  }
  const draftPrefsByBackendRef = useRef<Record<string, DraftModelPrefs>>({})
  const jobsQuery = workItemsQuery(repository.id)
  const { data: workItems = [], isLoading: workItemsLoading } =
    useQuery(jobsQuery)

  const updateSettings = useMutation({
    mutationFn: async (input: {
      repositoryId: string
      forge: Forge
      forgeHost: string
      projectPath: string
      paused: boolean
      selectedAgentBackend: string | null
      defaultModel: string | null
      defaultThinkingLevel: string | null
      reviewModel: string | null
      reviewThinkingLevel: string | null
      mergePolicy: "OFF" | "CLASSIFY" | "ALWAYS"
      includeAllIssueAuthors: boolean
      waitForReadyForReviewChecks: boolean
      automaticCiRepair: boolean
      issueTracker?: string
      linearProjectId?: string | null
      linearProjectName?: string | null
      linearWorkflowStatuses?: {
        teamId: string
        teamKey: string
        teamName: string
        inProgressStateId: string
        inProgressStateName: string
        doneStateId: string
        doneStateName: string
      }[]
      selectedCiGateDefinitionIdentities: string[]
    }) => {
      const result = await graphql.mutation({
        updateRepositorySettings: {
          __args: { input },
          id: true,
          forge: true,
          forgeHost: true,
          projectPath: true,
          localPath: true,
          isBare: true,
          paused: true,
          selectedAgentBackend: true,
          effectiveAgentBackend: true,
          defaultModel: true,
          defaultThinkingLevel: true,
          reviewModel: true,
          reviewThinkingLevel: true,
          mergePolicy: true,
          includeAllIssueAuthors: true,
          waitForReadyForReviewChecks: true,
          automaticCiRepair: true,
          issueTracker: true,
          linearProjectId: true,
          linearProjectName: true,
          linearWorkflowStatuses: {
            teamId: true,
            teamKey: true,
            teamName: true,
            inProgressStateId: true,
            inProgressStateName: true,
            doneStateId: true,
            doneStateName: true,
          },
          selectedCiGateDefinitions: {
            identity: true,
            displayLabel: true,
            kind: true,
            diagnosticMetadata: true,
          },
          issuesReconciledAt: true,
          blockingUnfinishedWorkItemCount: true,
        },
      })
      return result.updateRepositorySettings
    },
    onSuccess: (updated) => {
      queryClient.setQueryData<readonly Repository[]>(
        repositoriesQuery.queryKey,
        (repositories) =>
          repositories?.map((candidate) =>
            candidate.id === updated.id
              ? { ...candidate, ...updated, forge: decodeForge(updated.forge) }
              : candidate,
          ),
      )
      // Override changes can expand/shrink the Active Agent Backend set.
      void queryClient.invalidateQueries({
        queryKey: ["agentBackendStatus"],
      })
      void queryClient.invalidateQueries({
        queryKey: repositoriesQuery.queryKey,
      })
      // Successful Save leaves the route (issue #842).
      dismissSettingsRef.current({ ignoreBlocker: true })
    },
  })

  // Block Back (and other route leaves) while Save is in flight so navigation
  // cannot race an in-progress Repository settings update (issue #842).
  const updateSettingsPendingRef = useRef(false)
  updateSettingsPendingRef.current = updateSettings.isPending
  const shouldBlockRepositorySettingsLeave = useCallback(
    () => updateSettingsPendingRef.current,
    [],
  )
  useBlocker({
    shouldBlockFn: shouldBlockRepositorySettingsLeave,
    enableBeforeUnload: updateSettings.isPending,
    disabled: !updateSettings.isPending || !settingsOpen,
  })

  const applyRepoModelPrefs = (prefs: DraftModelPrefs) => {
    setDefaultModel(prefs.defaultModel ?? "")
    setDefaultVariant(prefs.defaultThinkingLevel ?? "")
    setReviewModel(prefs.reviewModel ?? "")
    setReviewVariant(prefs.reviewThinkingLevel ?? "")
  }

  const currentDraftModelPrefs = (): DraftModelPrefs => ({
    defaultModel: defaultModel.trim() === "" ? null : defaultModel.trim(),
    defaultThinkingLevel:
      defaultThinkingLevel.trim() === "" ? null : defaultThinkingLevel.trim(),
    reviewModel: reviewModel.trim() === "" ? null : reviewModel.trim(),
    reviewThinkingLevel:
      reviewThinkingLevel.trim() === "" ? null : reviewThinkingLevel.trim(),
  })

  const draftEffectiveBackend = (
    override: string | null,
    harnessDefault: string,
  ): string => override ?? harnessDefault

  const applyAgentBackendSelection = (nextSelectValue: string) => {
    const nextOverride =
      nextSelectValue === HARNESS_DEFAULT_BACKEND_VALUE ? null : nextSelectValue
    const harnessDefault = config.data?.selectedAgentBackend ?? "opencode"
    const previousEffective = draftEffectiveBackend(
      selectedAgentBackend,
      harnessDefault,
    )
    const nextEffective = draftEffectiveBackend(nextOverride, harnessDefault)
    const savedEffective = repository.effectiveAgentBackend

    // Stash form fields for the backend we are leaving so switching back in
    // this dialog session restores them (harness Settings does this via prefs).
    draftPrefsByBackendRef.current[previousEffective] = currentDraftModelPrefs()

    setSelectedAgentBackend(nextOverride)

    // Clear catalog/pending synchronously (before useEffect) so Save cannot
    // validate against the previous override's catalog for a render frame.
    // Bump generation so any in-flight preview is ignored when the effect runs.
    previewGenerationRef.current += 1
    setPreviewPending(true)
    setPreviewError(null)
    setPreviewModels(null)
    setPreviewProvider(null)
    setPreviewWarnings([])
    setHarnessPrefsForDraft(null)

    const stashed = draftPrefsByBackendRef.current[nextEffective]
    if (stashed !== undefined) {
      applyRepoModelPrefs(stashed)
    } else if (nextEffective === savedEffective) {
      applyRepoModelPrefs({
        defaultModel: repository.defaultModel,
        defaultThinkingLevel: repository.defaultThinkingLevel,
        reviewModel: repository.reviewModel,
        reviewThinkingLevel: repository.reviewThinkingLevel,
      })
    } else {
      // No session stash and no projected flat columns for this effective
      // backend — empty means inherit harness until the operator picks models.
      applyRepoModelPrefs({
        defaultModel: null,
        defaultThinkingLevel: null,
        reviewModel: null,
        reviewThinkingLevel: null,
      })
    }
  }

  /**
   * Reset form session state and refresh indefinitely-cached catalogs on open
   * (issue #838). Shared by explicit open and routed enter (direct / Forward).
   */
  const prepareSettingsSessionRef = useRef(() => {})
  prepareSettingsSessionRef.current = () => {
    previewGenerationRef.current += 1
    setSettingsPreviewEpoch((epoch) => epoch + 1)
    setPaused(repository.paused)
    setForge(repository.forge)
    setForgeHost(repository.forgeHost)
    setProjectPath(repository.projectPath)
    setSelectedAgentBackend(repository.selectedAgentBackend)
    setDefaultModel(repository.defaultModel ?? "")
    setDefaultVariant(repository.defaultThinkingLevel ?? "")
    setReviewModel(repository.reviewModel ?? "")
    setReviewVariant(repository.reviewThinkingLevel ?? "")
    setMergePolicy(repository.mergePolicy)
    setIncludeAllIssueAuthors(repository.includeAllIssueAuthors)
    setIssueTracker(repository.issueTracker)
    setLinearProjectId(repository.linearProjectId ?? "")
    setLinearWorkflowStatuses([...repository.linearWorkflowStatuses])
    setLinearTokenCreated(false)
    setWaitForReadyForReviewChecks(repository.waitForReadyForReviewChecks)
    setAutomaticCiRepair(repository.automaticCiRepair)
    setSelectedCiGateIdentities(
      repository.selectedCiGateDefinitions.map(
        (definition) => definition.identity,
      ),
    )
    setPreviewModels(null)
    setPreviewProvider(null)
    setPreviewWarnings([])
    setPreviewError(null)
    // Catalogs load via Preview on every open so Save validates the same
    // snapshot the dropdown offers.
    setPreviewPending(true)
    setHarnessPrefsForDraft(null)
    // Seed session stash with the saved effective projection.
    draftPrefsByBackendRef.current = {
      [repository.effectiveAgentBackend]: {
        defaultModel: repository.defaultModel,
        defaultThinkingLevel: repository.defaultThinkingLevel,
        reviewModel: repository.reviewModel,
        reviewThinkingLevel: repository.reviewThinkingLevel,
      },
    }
    updateSettings.reset()
    // Fresh gate counts for backend change (work-item live also refreshes this).
    void queryClient.invalidateQueries({
      queryKey: repositoriesQuery.queryKey,
    })
    // Refresh provider-mode and catalog metadata on every open. Both queries
    // are cached indefinitely, so a long-open browser would otherwise keep the
    // catalog (and Claude configurationMode) from before a Harness restart and
    // offer models the running Harness no longer accepts (issue #838).
    void config.refetch()
    void models.refetch()
    void agentBackends.refetch()
    void ciGateCatalog.refetch()
  }

  /**
   * Leave the `/repos/<id>/settings` route: Back to the in-app origin when
   * this SPA session opened settings explicitly, else replace with `/repos`
   * so Forward cannot reopen a direct-link or post-refresh entry.
   * Stored on a ref so the route-sync effect can call the latest leave without
   * re-running on every render (unstable function identity).
   */
  const leaveSettingsRouteRef = useRef<
    (options?: { ignoreBlocker?: boolean }) => void
  >(() => {})
  leaveSettingsRouteRef.current = (options?: { ignoreBlocker?: boolean }) => {
    const ignoreBlocker = options?.ignoreBlocker === true
    const openedFromInApp =
      wasRepositorySettingsOpenedFromInAppThisDocument(repository.id) &&
      repositorySettingsHistoryState?.kind === "in-app-origin"
    if (openedFromInApp && router.history.canGoBack()) {
      router.history.back({ ignoreBlocker })
      return
    }
    void navigate({
      to: "/repos",
      search: (prev) => prev,
      replace: true,
      ignoreBlocker,
    })
  }
  const leaveSettingsRoute = (options?: { ignoreBlocker?: boolean }) => {
    leaveSettingsRouteRef.current(options)
  }

  const dismissSettings = (options?: { ignoreBlocker?: boolean }) => {
    if (updateSettings.isPending && options?.ignoreBlocker !== true) {
      return
    }
    // Early leave while open navigate is still in flight (Cancel/Escape, or
    // successful Save before the route commits). Invalidate the open intent
    // and leave when `/repos/<id>/settings` lands so the dialog cannot reopen.
    if (
      !settingsOpen &&
      (settingsOpenNavigatePendingRef.current || optimisticSettingsOpen)
    ) {
      settingsOpenNavigatePendingRef.current = false
      settingsOpenIntentGenerationRef.current += 1
      leaveWhenSettingsRouteCommitsRef.current = true
      setOptimisticSettingsOpen(false)
      const dialog = settingsDialogRef.current
      // Only pair dismissingRouteRef with an actual close so onClose clears it;
      // otherwise Escape on a later open would skip leaveSettingsRoute.
      if (dialog?.open) {
        dismissingRouteRef.current = true
        dialog.close()
      }
      return
    }
    if (!settingsOpen) {
      settingsDialogRef.current?.close()
      return
    }
    leaveWhenSettingsRouteCommitsRef.current = false
    setOptimisticSettingsOpen(false)
    // Escape already closed the native dialog before onClose → dismissSettings.
    // Only set dismissingRouteRef when we actually close so the flag cannot stick
    // and break Escape on a subsequent open (issue #842 review).
    const dialog = settingsDialogRef.current
    if (dialog?.open) {
      dismissingRouteRef.current = true
      dialog.close()
    }
    leaveSettingsRoute(options)
  }
  dismissSettingsRef.current = dismissSettings

  /** Explicit Repository settings openers (card menu). */
  const openSettings = () => {
    leaveWhenSettingsRouteCommitsRef.current = false
    prepareSettingsSessionRef.current()
    if (settingsOpen || settingsOpenNavigatePendingRef.current) {
      if (
        settingsDialogRef.current !== null &&
        !settingsDialogRef.current.open
      ) {
        settingsDialogRef.current.showModal()
      }
      return
    }
    markRepositorySettingsOpenedFromInApp(repository.id)
    const openGeneration = ++settingsOpenIntentGenerationRef.current
    settingsOpenNavigatePendingRef.current = true
    setOptimisticSettingsOpen(true)
    // Open immediately so focus trap matches pre-route UX; the route effect
    // remains the source of truth for direct/forward entry and Back close.
    if (settingsDialogRef.current !== null && !settingsDialogRef.current.open) {
      settingsDialogRef.current.showModal()
    }
    void navigate({
      to: "/repos/$repositoryId/settings",
      params: { repositoryId: repository.id },
      search: (prev) => prev,
      state: (prev) => {
        const next = { ...prev }
        Object.assign(next, {
          repositorySettings: { kind: "in-app-origin" as const },
        })
        return next
      },
    }).finally(() => {
      if (settingsOpenIntentGenerationRef.current === openGeneration) {
        settingsOpenNavigatePendingRef.current = false
      }
    })
  }

  // Sync native <dialog> with the routed open flag (issue #842).
  useEffect(() => {
    const dialog = settingsDialogRef.current
    if (dialog === null) {
      return
    }
    if (settingsOpen) {
      // Early dismiss or Save completed before navigate settled: leave without reopen.
      if (leaveWhenSettingsRouteCommitsRef.current) {
        leaveWhenSettingsRouteCommitsRef.current = false
        setOptimisticSettingsOpen(false)
        // Only set dismissingRouteRef when closing so it cannot stick true.
        if (dialog.open) {
          dismissingRouteRef.current = true
          dialog.close()
        }
        leaveSettingsRouteRef.current({ ignoreBlocker: true })
        return
      }
      setOptimisticSettingsOpen(false)
      if (!dialog.open) {
        // Entering via route (direct, Forward, or explicit navigate) needs a
        // fresh session so abandoned drafts are not restored.
        prepareSettingsSessionRef.current()
        dialog.showModal()
      }
      return
    }
    setOptimisticSettingsOpen(false)
    if (dialog.open) {
      dismissingRouteRef.current = true
      dialog.close()
    }
  }, [settingsOpen])

  const harnessDefaultBackendId =
    config.data?.selectedAgentBackend ?? "opencode"
  const harnessDefaultBackendLabel =
    (agentBackends.data ?? []).find(
      (backend: AgentBackendInfo) => backend.id === harnessDefaultBackendId,
    )?.label ?? harnessDefaultBackendId
  const draftEffective = draftEffectiveBackend(
    selectedAgentBackend,
    harnessDefaultBackendId,
  )
  const savedEffective = repository.effectiveAgentBackend
  const backendDraftChanging = draftEffective !== savedEffective
  const backendChangeBlocked = repository.blockingUnfinishedWorkItemCount > 0

  // Opening Settings Previews the effective backend (including the harness
  // default) so Save validates the same catalog the dropdown offers.
  // Depend only on selectedAgentBackend (not whole config.data) so live config
  // refetches that only update unfinished counts do not thrash preview.
  const harnessDefaultBackendFromConfig =
    config.data?.selectedAgentBackend ?? null
  useEffect(() => {
    if (!dialogOpen || harnessDefaultBackendFromConfig === null) {
      if (!dialogOpen) {
        previewGenerationRef.current += 1
        setPreviewPending(false)
      }
      return
    }
    void settingsPreviewEpoch
    const harnessDefault = harnessDefaultBackendFromConfig
    const effective = selectedAgentBackend ?? harnessDefault
    const generation = ++previewGenerationRef.current
    setPreviewPending(true)
    setPreviewError(null)
    // Drop previous backend's harness prefs / catalog so inherit labels do not
    // briefly show the wrong backend while the new preview loads.
    setHarnessPrefsForDraft(null)
    setPreviewModels(null)
    setPreviewProvider(null)
    setPreviewWarnings([])
    void (async () => {
      try {
        const [prefsResult, previewResult] = await Promise.all([
          graphql.query({
            harnessModelPrefs: {
              __args: { backendId: effective },
              defaultModel: true,
              defaultThinkingLevel: true,
              reviewModel: true,
              reviewThinkingLevel: true,
            },
          }),
          graphql.query({
            previewAgentBackend: {
              __args: { backendId: effective },
              backend: { id: true, label: true },
              kind: true,
              reason: true,
              models: {
                id: true,
                thinkingLevels: true,
                name: true,
                kind: true,
              },
              provider: { id: true, label: true },
              warnings: true,
            },
          }),
        ])
        if (generation !== previewGenerationRef.current) {
          return
        }
        setHarnessPrefsForDraft(prefsResult.harnessModelPrefs)
        const preview = previewResult.previewAgentBackend
        setPreviewProvider(preview.provider)
        setPreviewWarnings(preview.warnings ?? [])
        if (preview.kind === "READY") {
          setPreviewModels(preview.models)
          setPreviewError(null)
          void queryClient.invalidateQueries({
            queryKey: ["agentBackendStatus"],
          })
        } else {
          setPreviewModels([])
          setPreviewError(
            preview.reason ??
              "Could not load model catalog for the selected Agent Backend",
          )
        }
      } catch (error) {
        if (generation !== previewGenerationRef.current) {
          return
        }
        setPreviewModels([])
        setPreviewProvider(null)
        setPreviewWarnings([])
        setPreviewError(
          error instanceof Error
            ? error.message
            : "Could not preview the selected Agent Backend",
        )
      } finally {
        if (generation === previewGenerationRef.current) {
          setPreviewPending(false)
        }
      }
    })()
  }, [
    dialogOpen,
    harnessDefaultBackendFromConfig,
    selectedAgentBackend,
    queryClient,
    settingsPreviewEpoch,
  ])

  const inheritHarnessBuildModel = (): string => {
    if (harnessPrefsForDraft !== null) {
      return harnessPrefsForDraft.defaultModel ?? "not configured"
    }
    if (draftEffective === harnessDefaultBackendId) {
      return config.data?.defaultModel ?? "not configured"
    }
    return "not configured"
  }
  const inheritHarnessBuildVariant = (): string => {
    if (harnessPrefsForDraft !== null) {
      return harnessPrefsForDraft.defaultThinkingLevel ?? "not configured"
    }
    if (draftEffective === harnessDefaultBackendId) {
      return config.data?.defaultThinkingLevel ?? "not configured"
    }
    return "not configured"
  }
  const harnessDefaultModel = inheritHarnessBuildModel()
  const harnessDefaultVariant = inheritHarnessBuildVariant()
  const resolvedBuildModel =
    defaultModel.length > 0 ? defaultModel : harnessDefaultModel
  const resolvedBuildVariant =
    defaultThinkingLevel.length > 0
      ? defaultThinkingLevel
      : harnessDefaultVariant
  const inheritHarnessReviewModel = (): string => {
    if (harnessPrefsForDraft !== null) {
      return harnessPrefsForDraft.reviewModel ?? `Build (${resolvedBuildModel})`
    }
    if (draftEffective === harnessDefaultBackendId) {
      return config.data?.reviewModel ?? `Build (${resolvedBuildModel})`
    }
    return `Build (${resolvedBuildModel})`
  }
  const inheritHarnessReviewVariant = (): string => {
    if (harnessPrefsForDraft !== null) {
      return (
        harnessPrefsForDraft.reviewThinkingLevel ??
        `Build (${resolvedBuildVariant})`
      )
    }
    if (draftEffective === harnessDefaultBackendId) {
      return (
        config.data?.reviewThinkingLevel ?? `Build (${resolvedBuildVariant})`
      )
    }
    return `Build (${resolvedBuildVariant})`
  }
  const harnessReviewModel = inheritHarnessReviewModel()
  const harnessReviewVariant = inheritHarnessReviewVariant()

  // Opening Settings Previews the effective backend so the dropdown and Save
  // share the Harness catalog, including the harness default. OpenCode reuses
  // a successful catalog for fifteen minutes.
  const catalogModels: readonly AgentModelOption[] | undefined =
    previewModels ?? undefined
  const modelIds = (catalogModels ?? []).map((model) => model.id)
  const modelBackendId = draftEffective
  const catalogLoaded = catalogModels !== undefined
  // configurationMode comes only from agentBackends. Until that list has
  // successfully loaded, Claude mode is unknown — fail closed (Save blocked) so
  // a Bedrock-mode harness cannot be shown first-party guidance while the query
  // is pending or failed (issue #828 review). Catalog membership itself is
  // required for every Agent Backend (issue #838).
  const agentBackendsModeReady =
    !agentBackends.isPending &&
    !agentBackends.isError &&
    agentBackends.data !== undefined
  const claudeConfigurationModeUnresolved =
    modelBackendId === CLAUDE_AGENT_BACKEND_ID && !agentBackendsModeReady
  const modelConfigurationMode =
    (agentBackends.data ?? []).find((backend) => backend.id === modelBackendId)
      ?.configurationMode ?? null
  const claudeBedrockStrict =
    agentBackendsModeReady &&
    isClaudeBedrockConfigurationMode(modelBackendId, modelConfigurationMode)
  const harnessBuildForSource =
    harnessDefaultModel !== "not configured" ? harnessDefaultModel : ""
  const harnessReviewForSource = !harnessReviewModel.startsWith("Build (")
    ? harnessReviewModel
    : ""
  const buildVariantSourceModel =
    defaultModel.length > 0 ? defaultModel : harnessBuildForSource
  const reviewThinkingLevelSourceModel = governingReviewModelId({
    reviewModel,
    harnessReviewModel: harnessReviewForSource,
    resolvedBuildModel: buildVariantSourceModel,
  })
  const buildVariants = thinkingLevelsForModel(
    catalogModels,
    buildVariantSourceModel,
  )
  const reviewThinkingLevels = thinkingLevelsForModel(
    catalogModels,
    reviewThinkingLevelSourceModel,
  )
  // Effort source may be the override or an inherited harness model string.
  // Only claim "unavailable" once a catalog loaded so a pending fetch cannot
  // flash an alarm for a value that may yet match (issue #838).
  const buildVariantSourceUnavailable =
    catalogLoaded &&
    isUnavailableCatalogModel({
      modelId: buildVariantSourceModel,
      catalogModelIds: modelIds,
    })
  const reviewThinkingLevelSourceUnavailable =
    catalogLoaded &&
    isUnavailableCatalogModel({
      modelId: reviewThinkingLevelSourceModel,
      catalogModelIds: modelIds,
    })
  const hasCustomBuildVariant =
    defaultThinkingLevel.length > 0 &&
    (buildVariantSourceUnavailable ||
      !buildVariants.includes(defaultThinkingLevel))
  const hasCustomReviewVariant =
    reviewThinkingLevel.length > 0 &&
    (reviewThinkingLevelSourceUnavailable ||
      !reviewThinkingLevels.includes(reviewThinkingLevel))
  const modelsDisabled = previewPending || previewError !== null
  // isFetching, not isPending: opening Settings refetches, and React Query
  // would otherwise keep serving the previous catalog while that request is in
  // flight — exactly the indefinitely-cached catalog a Harness restart must
  // invalidate (issue #838). Treat a refresh as "no catalog yet" so no stale
  // model is offered and Save stays blocked until the current one arrives.
  const modelsLoading = dialogOpen && previewPending
  // A backend-draft change may only be saved once its Preview catalog resolved,
  // so the model overrides are validated against the next Effective backend.
  const catalogReadyForModelValidation =
    !previewPending && previewError === null && previewModels !== null
  const discoveryWarningsForModels = previewWarnings
  const catalogFailed = previewError !== null && !previewPending
  const catalogLoading = modelsLoading
  const catalogState = {
    backendId: modelBackendId,
    configurationMode: modelConfigurationMode,
    catalogLoading,
    catalogFailed,
    catalogModels,
    discoveryWarnings: discoveryWarningsForModels,
  }
  // Repository overrides are optional: empty inherits the harness default and
  // saves even without a healthy catalog. Any explicit value must be in the
  // current catalog of the next Effective Agent Backend (issue #838).
  const blockSaveForBuildModel = blocksAgentModelSave({
    ...catalogState,
    modelId: defaultModel,
    requireSelection: false,
  })
  const blockSaveForReviewModel = blocksAgentModelSave({
    ...catalogState,
    modelId: reviewModel,
    requireSelection: false,
  })
  const buildThinkingApplicable = defaultModel.length > 0
  const reviewThinkingApplicable =
    reviewModel.length > 0 ||
    (reviewModel.length === 0 &&
      harnessReviewForSource.length === 0 &&
      buildVariantSourceModel.length > 0)
  const blockSaveForBuildThinking = blocksThinkingLevelSave({
    ...catalogState,
    applicable: buildThinkingApplicable,
    thinkingLevel: defaultThinkingLevel,
    governingModelId: buildVariantSourceModel,
  })
  const blockSaveForReviewThinking = blocksThinkingLevelSave({
    ...catalogState,
    applicable: reviewThinkingApplicable,
    thinkingLevel: reviewThinkingLevel,
    governingModelId: reviewThinkingLevelSourceModel,
  })
  const catalogUnusable =
    catalogLoading ||
    catalogFailed ||
    catalogModels === undefined ||
    catalogModels.length === 0
  // With an explicit override, explain why it blocks Save. While inheriting,
  // still explain an unusable catalog (nothing is selectable) without claiming
  // a selection is required.
  const buildModelBlockReason =
    defaultModel.length > 0
      ? agentModelSaveBlockReason({
          ...catalogState,
          modelId: defaultModel,
          requireSelection: false,
        })
      : catalogUnusable
        ? agentModelCatalogNotice(catalogState)
        : null
  const reviewModelBlockReason =
    reviewModel.length > 0
      ? agentModelSaveBlockReason({
          ...catalogState,
          modelId: reviewModel,
          requireSelection: false,
        })
      : catalogUnusable
        ? agentModelCatalogNotice(catalogState)
        : null
  // Never disable on an unusable catalog: clearing a stale override back to
  // inheritance must stay reachable (issue #838).
  const modelSelectDisabled = modelsDisabled
  // Single Save gate for button + form onSubmit (Enter must not bypass #828).
  const repositorySettingsSaveBlocked =
    updateSettings.isPending ||
    // Always block while Claude configuration mode is unknown (not only when
    // the backend draft is changing) — mirrors Harness gating on status pending.
    claudeConfigurationModeUnresolved ||
    (backendChangeBlocked &&
      selectedAgentBackend !== repository.selectedAgentBackend) ||
    (backendDraftChanging && modelsLoading) ||
    (backendDraftChanging && !catalogReadyForModelValidation) ||
    (backendDraftChanging && previewError !== null) ||
    blockSaveForBuildModel ||
    blockSaveForReviewModel ||
    blockSaveForBuildThinking ||
    blockSaveForReviewThinking

  const ciGateCatalogView = ciGateCatalogViewFromQuery({
    pending: ciGateCatalog.isPending,
    queryError: ciGateCatalog.error,
    catalog: ciGateCatalog.data,
    selectedIdentities: selectedCiGateIdentities,
    savedDefinitions: repository.selectedCiGateDefinitions,
  })

  const saveSettings = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (repositorySettingsSaveBlocked) {
      return
    }
    updateSettings.mutate({
      repositoryId: repository.id,
      forge,
      forgeHost: forgeHost.trim(),
      projectPath: projectPath.trim(),
      paused,
      selectedAgentBackend,
      defaultModel: defaultModel.trim() === "" ? null : defaultModel.trim(),
      defaultThinkingLevel:
        defaultThinkingLevel.trim() === "" ? null : defaultThinkingLevel.trim(),
      reviewModel: reviewModel.trim() === "" ? null : reviewModel.trim(),
      reviewThinkingLevel:
        reviewThinkingLevel.trim() === "" ? null : reviewThinkingLevel.trim(),
      mergePolicy,
      includeAllIssueAuthors,
      waitForReadyForReviewChecks,
      automaticCiRepair,
      issueTracker: forge === "github" ? issueTracker : forge,
      linearProjectId:
        forge === "github" && issueTracker === "linear"
          ? linearProjectId
          : null,
      linearProjectName:
        forge === "github" && issueTracker === "linear"
          ? (linearProjects.data?.find(
              (project) => project.id === linearProjectId,
            )?.name ?? repository.linearProjectName)
          : null,
      linearWorkflowStatuses:
        forge === "github" && issueTracker === "linear"
          ? [...linearWorkflowStatuses]
          : [],
      selectedCiGateDefinitionIdentities: [...selectedCiGateIdentities],
    })
  }

  const removeRepository = useMutation({
    mutationFn: async () => {
      const result = await graphql.mutation({
        removeRepository: { __args: { repositoryId: repository.id } },
      })
      return result.removeRepository
    },
    onSuccess: async (repositoryId) => {
      await queryClient.cancelQueries({ queryKey: repositoriesQuery.queryKey })
      queryClient.setQueryData<readonly Repository[]>(
        repositoriesQuery.queryKey,
        (repositories) => repositories?.filter(({ id }) => id !== repositoryId),
      )
      queryClient.removeQueries({ queryKey: ["issues", repositoryId] })
      await queryClient.invalidateQueries({
        queryKey: repositoriesQuery.queryKey,
      })
      void queryClient.invalidateQueries({
        queryKey: openPullRequestCountsQuery.queryKey,
      })
      // Dropping a repo may shrink selected-or-in-use Active backends.
      void queryClient.invalidateQueries({
        queryKey: ["agentBackendStatus"],
      })
    },
  })

  const confirmRemoval = () => {
    if (
      window.confirm(`Remove ${repository.projectPath} and its stored issues?`)
    ) {
      removeRepository.mutate()
    }
  }

  useEffect(() => {
    if (!menuOpen) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (target.closest(`[data-repo-menu="${repository.id}"]`)) return
      setMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false)
    }
    document.addEventListener("pointerdown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("pointerdown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [menuOpen, repository.id])

  const refreshIssues = useMutation({
    mutationFn: async () => {
      const result = await graphql.mutation({
        refreshRepository: {
          __args: { repositoryId: repository.id },
          id: true,
          repositoryId: true,
        },
      })
      return result.refreshRepository
    },
    onMutate: () => {
      issuesChangeCountOnRefresh.current = issuesChangeCount
      setAwaitingRefresh(true)
    },
    onError: () => {
      setAwaitingRefresh(false)
    },
  })

  useEffect(() => {
    if (!awaitingRefresh) return
    if (issuesChangeCount !== issuesChangeCountOnRefresh.current) {
      setAwaitingRefresh(false)
    }
  }, [awaitingRefresh, issuesChangeCount])

  const refreshingIssues = refreshIssues.isPending || awaitingRefresh
  const { data: relevantIssues } = useQuery({
    ...issuesQuery(repository.id),
    enabled: repository.issuesReconciledAt !== null,
  })
  const hasNoRelevantIssues =
    repository.issuesReconciledAt !== null && relevantIssues?.length === 0
  // Wall-clock tick so a previously-fresh projection can cross the stale
  // threshold while this card stays mounted (failed polls never invalidate).
  const nowMs = useNowMs(repository.issuesReconciledAt !== null, 30_000)
  const issuesProjectionStale = isIssueProjectionStale(
    repository.issuesReconciledAt,
    nowMs,
  )

  const addGitHubToken = useMutation({
    mutationFn: async () => {
      const result = await graphql.mutation({
        addRepositoryGitHubToken: {
          __args: { repositoryId: repository.id },
          repositoryId: true,
          configured: true,
          githubTokenSecretName: true,
          githubTokenCreationUrl: true,
        },
      })
      return result.addRepositoryGitHubToken
    },
    onSuccess: (credential) => {
      queryClient.setQueryData<readonly Repository[]>(
        repositoriesQuery.queryKey,
        (repositories) =>
          repositories?.map((candidate) =>
            candidate.id === repository.id
              ? { ...candidate, credential }
              : candidate,
          ),
      )
    },
  })

  const addGitLabToken = useMutation({
    mutationFn: async () => {
      const result = await graphql.mutation({
        addRepositoryGitLabToken: {
          __args: { repositoryId: repository.id },
          repositoryId: true,
          configured: true,
          githubTokenSecretName: true,
          githubTokenCreationUrl: true,
        },
      })
      return result.addRepositoryGitLabToken
    },
    onSuccess: (credential) => {
      queryClient.setQueryData<readonly Repository[]>(
        repositoriesQuery.queryKey,
        (repositories) =>
          repositories?.map((candidate) =>
            candidate.id === repository.id
              ? { ...candidate, credential }
              : candidate,
          ),
      )
    },
  })

  const addAzureDevOpsToken = useMutation({
    mutationFn: async () => {
      const result = await graphql.mutation({
        addRepositoryAzureDevOpsToken: {
          __args: { repositoryId: repository.id },
          repositoryId: true,
          configured: true,
          githubTokenSecretName: true,
          githubTokenCreationUrl: true,
        },
      })
      return result.addRepositoryAzureDevOpsToken
    },
    onSuccess: (credential) => {
      queryClient.setQueryData<readonly Repository[]>(
        repositoriesQuery.queryKey,
        (repositories) =>
          repositories?.map((candidate) =>
            candidate.id === repository.id
              ? { ...candidate, credential }
              : candidate,
          ),
      )
    },
  })

  const updateRepositoryPaused = (updated: { id: string; paused: boolean }) => {
    queryClient.setQueryData<readonly Repository[]>(
      repositoriesQuery.queryKey,
      (repositories) =>
        repositories?.map((candidate) =>
          candidate.id === updated.id
            ? { ...candidate, paused: updated.paused }
            : candidate,
        ),
    )
  }

  const pauseRepository = useMutation({
    mutationFn: async () => {
      const result = await graphql.mutation({
        pauseRepository: {
          __args: { repositoryId: repository.id },
          id: true,
          paused: true,
        },
      })
      return result.pauseRepository
    },
    onSuccess: updateRepositoryPaused,
  })

  const unpauseRepository = useMutation({
    mutationFn: async () => {
      const result = await graphql.mutation({
        unpauseRepository: {
          __args: { repositoryId: repository.id },
          id: true,
          paused: true,
        },
      })
      return result.unpauseRepository
    },
    onSuccess: updateRepositoryPaused,
  })

  const startCiRepair = useMutation({
    mutationFn: async () => {
      const result = await graphql.mutation({
        startRepositoryCiRepair: {
          __args: { repositoryId: repository.id },
          ...workItemFields,
        },
      })
      return result.startRepositoryCiRepair
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: repositoriesQuery.queryKey,
      })
      void queryClient.invalidateQueries({
        queryKey: ["work-items", repository.id],
      })
      void queryClient.invalidateQueries({
        queryKey: kanbanStatusQueryKeyPrefix,
      })
    },
  })
  const ciRepairStartError = startCiRepair.isError
    ? startWorkBannerMessage({
        error: startCiRepair.error,
        fallback:
          "Could not start CI Repair. Refresh the repository and try again.",
      })
    : undefined

  const pausePending = pauseRepository.isPending || unpauseRepository.isPending
  const pauseFailed = pauseRepository.isError || unpauseRepository.isError
  const pauseLabel = repository.paused
    ? "Unpause repository"
    : "Pause repository"
  const pauseButtonClassName = cx(
    ui.iconBtn,
    pauseFailed && ui.iconBtnArmed,
    !pauseFailed && repository.paused && ui.iconBtnPaused,
  )
  const repositoryLabel = `${repository.projectPath}`
  // Dedicated count projection: loading/last-known must not block the card.
  const {
    data: openPullRequestCounts,
    isPending: openPullRequestCountsPending,
    isFetching: openPullRequestCountsFetching,
  } = useQuery(openPullRequestCountsQuery)
  const {
    label: pullRequestCountLabel,
    display: pullRequestCountDisplay,
    loading: pullRequestCountLoading,
  } = openPullRequestCountPresentation({
    count: openPullRequestCounts?.[repository.id],
    isPending: openPullRequestCountsPending,
    isFetching: openPullRequestCountsFetching,
  })
  const {
    collapsed: repositoryCollapsed,
    toggleCollapsed: toggleRepositoryCollapsed,
  } = useCardCollapsed(repositoryCardCollapseId(repository.id))
  const repositoryBodyId = `repository-card-body-${repository.id}`

  return (
    <article className={ui.repoCard}>
      <RepoCardRail />
      <div className={ui.repoCardInner}>
        <div className={ui.repoCardHead}>
          <h2 className={ui.repoCardTitle}>
            <a
              className={ui.repoCardLink}
              href={`https://${repository.forgeHost}/${repository.projectPath}`}
            >
              {repositoryLabel}
            </a>
            <span
              className={ui.repoCardPrCount}
              title={pullRequestCountLabel}
              aria-busy={pullRequestCountLoading ? true : undefined}
            >
              <span className="sr-only">{pullRequestCountLabel}</span>
              <span aria-hidden="true">{pullRequestCountDisplay}</span>
            </span>
          </h2>
          <div className={ui.repoCardControls}>
            <CardCollapseToggle
              collapsed={repositoryCollapsed}
              onToggle={toggleRepositoryCollapsed}
              controlsId={repositoryBodyId}
              label={repositoryLabel}
            />
            <button
              type="button"
              className={pauseButtonClassName}
              disabled={pausePending}
              onClick={() =>
                repository.paused
                  ? unpauseRepository.mutate()
                  : pauseRepository.mutate()
              }
              aria-label={
                pausePending ? `${pauseLabel} in progress` : pauseLabel
              }
              title={
                pauseFailed
                  ? `Could not ${pauseLabel.toLowerCase()}. Try again.`
                  : pauseLabel
              }
            >
              {pausePending ? (
                <svg
                  aria-hidden="true"
                  className="animate-spin motion-reduce:animate-none"
                  viewBox="0 0 24 24"
                  fill="none"
                >
                  <circle
                    className="opacity-25"
                    cx="12"
                    cy="12"
                    r="9"
                    stroke="currentColor"
                    strokeWidth="3"
                  />
                  <path
                    className="opacity-75"
                    d="M12 3a9 9 0 0 1 9 9"
                    stroke="currentColor"
                    strokeWidth="3"
                    strokeLinecap="round"
                  />
                </svg>
              ) : repository.paused ? (
                <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor">
                  <path d="m8 5 11 7-11 7V5Z" />
                </svg>
              ) : (
                <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor">
                  <rect x="6" y="5" width="4" height="14" rx="1" />
                  <rect x="14" y="5" width="4" height="14" rx="1" />
                </svg>
              )}
            </button>
            <span className="relative" data-repo-menu={repository.id}>
              <button
                type="button"
                className={ui.iconBtn}
                aria-label={`Actions for ${repository.projectPath}`}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen((open) => !open)}
              >
                <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor">
                  <circle cx="12" cy="5" r="1.75" />
                  <circle cx="12" cy="12" r="1.75" />
                  <circle cx="12" cy="19" r="1.75" />
                </svg>
              </button>
              {menuOpen && (
                <div role="menu" className={cx(ui.menuPanel, "min-w-40")}>
                  <button
                    type="button"
                    role="menuitem"
                    className={ui.menuItem}
                    onClick={() => {
                      setMenuOpen(false)
                      openSettings()
                    }}
                  >
                    Settings
                  </button>
                  <hr className={ui.menuSep} />
                  <button
                    type="button"
                    role="menuitem"
                    className={cx(ui.menuItem, ui.menuItemDestructive)}
                    disabled={removeRepository.isPending}
                    onClick={() => {
                      setMenuOpen(false)
                      confirmRemoval()
                    }}
                  >
                    {removeRepository.isPending ? "Removing..." : "Remove"}
                  </button>
                </div>
              )}
            </span>
          </div>
        </div>
        <dialog
          ref={settingsDialogRef}
          className={ui.dialogPanel}
          aria-labelledby={`repo-settings-title-${repository.id}`}
          onCancel={(event) => {
            if (updateSettings.isPending) event.preventDefault()
          }}
          onClose={() => {
            // Escape (or other user dismiss) closes the native dialog first; keep
            // URL + dialog synchronized, including during pending open navigate.
            if (dismissingRouteRef.current) {
              dismissingRouteRef.current = false
              return
            }
            dismissSettings()
          }}
        >
          <form onSubmit={saveSettings}>
            <div className={ui.dialogHeader}>
              <p className={ui.dialogKicker}>Repository settings</p>
              <h2
                id={`repo-settings-title-${repository.id}`}
                className={cx(ui.dialogTitle, ui.dialogTitlePath)}
              >
                {repository.projectPath}
              </h2>
              <p className={ui.dialogLede}>
                Overrides apply on the next Agent Turn. Empty model fields use
                harness defaults for this Repository&apos;s effective Agent
                Backend.
              </p>
            </div>
            <div className={ui.dialogBodySectioned}>
              <section
                className={ui.dialogSection}
                aria-labelledby={`repo-sec-identity-${repository.id}`}
              >
                <div className={ui.dialogSectionHead}>
                  <h3
                    id={`repo-sec-identity-${repository.id}`}
                    className={ui.dialogSectionTitle}
                  >
                    Forge identity
                  </h3>
                  <span className={ui.dialogSectionMeta}>Path</span>
                </div>
                <label className={ui.dialogField}>
                  Forge:
                  <select
                    className={ui.dialogInput}
                    value={forge}
                    onChange={(event) => {
                      const next = decodeForge(event.target.value)
                      setForge(next)
                      if (next !== "github") {
                        setIssueTracker(next)
                        setLinearProjectId("")
                        setLinearWorkflowStatuses([])
                      } else if (issueTracker !== "linear") {
                        setIssueTracker("github")
                      }
                    }}
                  >
                    <option value="github">GitHub</option>
                    <option value="gitlab">GitLab</option>
                    <option value="azure-devops">Azure DevOps</option>
                  </select>
                </label>
                <label className={ui.dialogField}>
                  Forge host:
                  <input
                    className={cx(ui.dialogInput, ui.dialogInputMono)}
                    required
                    value={forgeHost}
                    onChange={(event) => setForgeHost(event.target.value)}
                  />
                </label>
                <label className={ui.dialogField}>
                  Project path:
                  <input
                    className={cx(ui.dialogInput, ui.dialogInputMono)}
                    required
                    value={projectPath}
                    onChange={(event) => setProjectPath(event.target.value)}
                  />
                </label>
                <span className={ui.dialogFieldHint}>
                  GitLab identities are verified before Save. Identity changes
                  are blocked after this Repository has any Work Item.
                </span>
              </section>

              {forge === "github" && (
                <section
                  className={ui.dialogSection}
                  aria-labelledby={`repo-sec-tracker-${repository.id}`}
                >
                  <div className={ui.dialogSectionHead}>
                    <h3
                      id={`repo-sec-tracker-${repository.id}`}
                      className={ui.dialogSectionTitle}
                    >
                      Issue Tracker
                    </h3>
                    <span className={ui.dialogSectionMeta}>
                      Linear optional
                    </span>
                  </div>
                  <label className={ui.dialogField}>
                    Issue Tracker
                    <select
                      className={ui.dialogInput}
                      value={issueTracker}
                      onChange={(event) => setIssueTracker(event.target.value)}
                    >
                      <option value="github">GitHub</option>
                      <option value="linear">Linear</option>
                    </select>
                    <span className={ui.dialogFieldHint}>
                      Adding this Repository used GitHub automatically. Linear
                      maps one project to this Repository. Open Issues still
                      need the ready-for-agent label.
                    </span>
                  </label>
                  {issueTracker === "linear" && (
                    <>
                      {linearCredential.data !== undefined &&
                        !linearCredential.data.configured && (
                          <Banner
                            className={ui.bannerCompact}
                            tone="alarm"
                            tag="Attention"
                            role={addLinearApiKey.isError ? "alert" : "status"}
                            action={
                              linearTokenCreated ? (
                                <button
                                  type="button"
                                  className={ui.platePrimary}
                                  disabled={addLinearApiKey.isPending}
                                  onClick={() => addLinearApiKey.mutate()}
                                >
                                  {addLinearApiKey.isPending
                                    ? "Waiting for Keymaxxer"
                                    : "Store in Keymaxxer"}
                                </button>
                              ) : (
                                <a
                                  className={ui.platePrimary}
                                  href={linearCredential.data.creationUrl}
                                  onClick={() => setLinearTokenCreated(true)}
                                  rel="noreferrer"
                                  target="_blank"
                                >
                                  Create Linear API key
                                </a>
                              )
                            }
                          >
                            <p className="m-0 font-semibold">
                              Linear API key required
                            </p>
                            <p className="m-0 mt-1">
                              Store a personal Linear API key as{" "}
                              <code className={ui.guidanceCode}>
                                {linearCredential.data.secretName}
                              </code>
                              . It is independent of this Repository's GitHub
                              token.
                            </p>
                            {addLinearApiKey.isError ? (
                              <p className="m-0 mt-1">
                                Keymaxxer setup was cancelled or failed.
                              </p>
                            ) : null}
                          </Banner>
                        )}
                      {(linearCredential.isError ||
                        linearProjects.isError ||
                        linearWorkflow.isError) && (
                        <Banner
                          className={ui.bannerCompact}
                          tone="alarm"
                          tag="Error"
                          role="alert"
                        >
                          {startWorkBannerMessage({
                            error: linearRequestError,
                            fallback:
                              "Linear request failed. Check the API key and try again.",
                          })}
                        </Banner>
                      )}
                      <label className={ui.dialogField}>
                        Linear project
                        <select
                          className={ui.dialogInput}
                          value={linearProjectId}
                          disabled={linearCredential.data?.configured !== true}
                          onChange={(event) => {
                            setLinearProjectId(event.target.value)
                            setLinearWorkflowStatuses([])
                          }}
                        >
                          <option value="">Select a project</option>
                          {(linearProjects.data ?? []).map((project) => (
                            <option key={project.id} value={project.id}>
                              {project.name}
                            </option>
                          ))}
                          {linearProjectId !== "" &&
                            !(linearProjects.data ?? []).some(
                              (project) => project.id === linearProjectId,
                            ) && (
                              <option value={linearProjectId}>
                                {repository.linearProjectName ??
                                  linearProjectId}
                              </option>
                            )}
                        </select>
                      </label>
                      {(linearWorkflow.data ?? []).map((team) => {
                        const selection = linearWorkflowStatuses.find(
                          (entry) => entry.teamId === team.teamId,
                        )
                        const inProgressId =
                          selection?.inProgressStateId ??
                          team.suggestedInProgressStateId ??
                          ""
                        const doneId =
                          selection?.doneStateId ??
                          team.suggestedDoneStateId ??
                          ""
                        const updateTeam = (
                          field: "inProgress" | "done",
                          stateId: string,
                        ) => {
                          const state = team.states.find(
                            (candidate) => candidate.id === stateId,
                          )
                          if (state === undefined) return
                          setLinearWorkflowStatuses((current) => {
                            const next = current.filter(
                              (entry) => entry.teamId !== team.teamId,
                            )
                            const previous = current.find(
                              (entry) => entry.teamId === team.teamId,
                            )
                            next.push({
                              teamId: team.teamId,
                              teamKey: team.teamKey,
                              teamName: team.teamName,
                              inProgressStateId:
                                field === "inProgress"
                                  ? state.id
                                  : (previous?.inProgressStateId ??
                                    team.suggestedInProgressStateId ??
                                    ""),
                              inProgressStateName:
                                field === "inProgress"
                                  ? state.name
                                  : (previous?.inProgressStateName ??
                                    team.states.find(
                                      (candidate) =>
                                        candidate.id ===
                                        (previous?.inProgressStateId ??
                                          team.suggestedInProgressStateId),
                                    )?.name ??
                                    ""),
                              doneStateId:
                                field === "done"
                                  ? state.id
                                  : (previous?.doneStateId ??
                                    team.suggestedDoneStateId ??
                                    ""),
                              doneStateName:
                                field === "done"
                                  ? state.name
                                  : (previous?.doneStateName ??
                                    team.states.find(
                                      (candidate) =>
                                        candidate.id ===
                                        (previous?.doneStateId ??
                                          team.suggestedDoneStateId),
                                    )?.name ??
                                    ""),
                            })
                            return next
                          })
                        }
                        return (
                          <div key={team.teamId} className={ui.dialogField}>
                            <span className="font-semibold">
                              {team.teamName} ({team.teamKey})
                            </span>
                            <label className={ui.dialogField}>
                              In Progress
                              <select
                                className={ui.dialogInput}
                                value={inProgressId}
                                onChange={(event) =>
                                  updateTeam("inProgress", event.target.value)
                                }
                              >
                                {team.states
                                  .filter((state) => state.type === "started")
                                  .map((state) => (
                                    <option key={state.id} value={state.id}>
                                      {state.name}
                                    </option>
                                  ))}
                              </select>
                            </label>
                            <label className={ui.dialogField}>
                              Done
                              <select
                                className={ui.dialogInput}
                                value={doneId}
                                onChange={(event) =>
                                  updateTeam("done", event.target.value)
                                }
                              >
                                {team.states
                                  .filter((state) => state.type === "completed")
                                  .map((state) => (
                                    <option key={state.id} value={state.id}>
                                      {state.name}
                                    </option>
                                  ))}
                              </select>
                            </label>
                          </div>
                        )
                      })}
                    </>
                  )}
                </section>
              )}

              <section
                className={ui.dialogSection}
                aria-labelledby={`repo-sec-options-${repository.id}`}
              >
                <div className={ui.dialogSectionHead}>
                  <h3
                    id={`repo-sec-options-${repository.id}`}
                    className={ui.dialogSectionTitle}
                  >
                    Options
                  </h3>
                  <span className={ui.dialogSectionMeta}>Repo preferences</span>
                </div>
                <label className={ui.dialogCheck}>
                  <input
                    type="checkbox"
                    className={ui.dialogCheckInput}
                    checked={paused}
                    onChange={(event) => setPaused(event.target.checked)}
                  />
                  Paused
                  <span className={cx(ui.dialogFieldHint, ui.dialogCheckHint)}>
                    Skip autonomous work selection
                  </span>
                </label>
                <label className={ui.dialogField}>
                  Merge Policy
                  <select
                    name="mergePolicy"
                    className={ui.dialogInput}
                    value={mergePolicy}
                    onChange={(event) => {
                      const next = event.target.value
                      if (
                        next === "OFF" ||
                        next === "CLASSIFY" ||
                        next === "ALWAYS"
                      ) {
                        setMergePolicy(next)
                      }
                    }}
                  >
                    <option value="OFF">Off — human merge</option>
                    <option value="CLASSIFY">
                      Classify — risk-assessed merge
                    </option>
                    <option value="ALWAYS">Always — skip classify</option>
                  </select>
                  <span className={ui.dialogFieldHint}>
                    Off requires a human merge. Classify runs Decide PR Merge.
                    Always skips Classify and treats missing CI as green after
                    the Check-Start Deadline.
                  </span>
                </label>
                <label className={ui.dialogCheck}>
                  <input
                    type="checkbox"
                    className={ui.dialogCheckInput}
                    checked={includeAllIssueAuthors}
                    onChange={(event) =>
                      setIncludeAllIssueAuthors(event.target.checked)
                    }
                  />
                  Include all Issue Authors
                  <span className={cx(ui.dialogFieldHint, ui.dialogCheckHint)}>
                    Relevant Issues from every author after Refresh
                  </span>
                </label>
                <label className={ui.dialogField}>
                  <span className="flex items-center gap-3">
                    <input
                      type="checkbox"
                      className={ui.dialogCheckInput}
                      checked={waitForReadyForReviewChecks}
                      onChange={(event) =>
                        setWaitForReadyForReviewChecks(event.target.checked)
                      }
                    />
                    Wait for checks to start after ready for review
                  </span>
                  <span className={ui.dialogFieldHint}>
                    Wait up to 90 seconds for workflows that start after a PR is
                    marked ready for review. If this repository has no such
                    workflows, turn off this setting to skip the wait.
                  </span>
                </label>
              </section>

              <section
                className={ui.dialogSection}
                aria-labelledby={`repo-sec-agent-${repository.id}`}
              >
                <div className={ui.dialogSectionHead}>
                  <h3
                    id={`repo-sec-agent-${repository.id}`}
                    className={ui.dialogSectionTitle}
                  >
                    Agent backend
                  </h3>
                  <span className={ui.dialogSectionMeta}>Override</span>
                </div>
                <label className={ui.dialogField}>
                  Agent Backend
                  <select
                    className={ui.dialogInput}
                    name="selectedAgentBackend"
                    value={
                      selectedAgentBackend ?? HARNESS_DEFAULT_BACKEND_VALUE
                    }
                    disabled={
                      backendChangeBlocked ||
                      updateSettings.isPending ||
                      agentBackends.isPending
                    }
                    onChange={(event) => {
                      applyAgentBackendSelection(event.target.value)
                    }}
                  >
                    <option value={HARNESS_DEFAULT_BACKEND_VALUE}>
                      Harness default ({harnessDefaultBackendLabel})
                    </option>
                    {selectedAgentBackend !== null &&
                      !(agentBackends.data ?? []).some(
                        (backend) => backend.id === selectedAgentBackend,
                      ) && (
                        <option value={selectedAgentBackend}>
                          {selectedAgentBackend}
                        </option>
                      )}
                    {(agentBackends.data ?? []).map((backend) => (
                      <option key={backend.id} value={backend.id}>
                        {backend.label}
                      </option>
                    ))}
                  </select>
                  <span className={ui.dialogFieldHint}>
                    {backendChangeBlocked
                      ? `${repository.blockingUnfinishedWorkItemCount} unfinished Work Item${
                          repository.blockingUnfinishedWorkItemCount === 1
                            ? ""
                            : "s"
                        } on this Repository — finish or abandon them before changing Agent Backend.`
                      : "Harness default inherits the global selection. Override activates on Save when the effective backend changes. Model fields in this dialog are stashed per backend while open; empty means inherit harness for that effective backend."}
                  </span>
                </label>

                {!previewPending && (
                  <div className={ui.dialogStatusLabel}>
                    <p className="m-0">
                      {formatAgentBackendStatusLabel({
                        backendLabel:
                          (agentBackends.data ?? []).find(
                            (backend) => backend.id === draftEffective,
                          )?.label ?? draftEffective,
                        kind: previewError !== null ? "UNAVAILABLE" : "READY",
                        provider: previewProvider,
                        // Reason text is on the Banner below when preview fails.
                      })}
                    </p>
                    {previewError === null && (
                      <AgentBackendWarnings warnings={previewWarnings} />
                    )}
                  </div>
                )}

                {agentBackends.isError && (
                  <Banner
                    className={ui.bannerCompact}
                    tone="alarm"
                    tag="Error"
                    role="alert"
                  >
                    Agent Backends list could not be loaded. You can still
                    inherit the harness default; override options may be
                    incomplete.
                  </Banner>
                )}

                {previewError !== null && (
                  <Banner
                    className={ui.bannerCompact}
                    tone="alarm"
                    tag="Error"
                    role="alert"
                  >
                    Could not refresh the Agent Model catalog: {previewError}.
                    Form edits are kept. Retry by reopening Settings.
                    {backendDraftChanging
                      ? " Changing the effective backend cannot be saved until the catalog loads."
                      : " Non-model settings can still be saved."}
                  </Banner>
                )}
              </section>

              <section
                className={ui.dialogSection}
                aria-labelledby={`repo-sec-models-${repository.id}`}
              >
                <div className={ui.dialogSectionHead}>
                  <h3
                    id={`repo-sec-models-${repository.id}`}
                    className={ui.dialogSectionTitle}
                  >
                    Models
                  </h3>
                  <span className={ui.dialogSectionMeta}>Build · Review</span>
                </div>

                {modelsLoading ? (
                  <p className={ui.dialogLoading}>Loading models...</p>
                ) : (
                  <>
                    <AgentModelSelect
                      label="Build model"
                      name="defaultModel"
                      value={defaultModel}
                      models={catalogModels}
                      catalogLoading={catalogLoading}
                      allowClear
                      required={false}
                      disabled={modelSelectDisabled}
                      placeholder={`Harness default (${harnessDefaultModel})`}
                      emptyCatalogLabel={
                        claudeBedrockStrict
                          ? "No Bedrock profiles available"
                          : "No Agent Models available"
                      }
                      blockReason={buildModelBlockReason}
                      hint={
                        claudeBedrockStrict
                          ? "Empty inherits harness default. Otherwise choose a discovered Bedrock inference profile."
                          : "Empty inherits harness default. Otherwise choose a model from the catalog."
                      }
                      onChange={(nextModel) => {
                        setDefaultModel(nextModel)
                        const sourceModel =
                          nextModel.length > 0
                            ? nextModel
                            : harnessBuildForSource
                        const nextVariants = thinkingLevelsForModel(
                          catalogModels,
                          sourceModel,
                        )
                        setDefaultVariant((current) =>
                          reconcileVariantForModel(current, nextVariants),
                        )
                        if (
                          reviewModel.length === 0 &&
                          harnessReviewForSource.length === 0
                        ) {
                          const reviewSource =
                            nextModel.length > 0
                              ? nextModel
                              : harnessBuildForSource
                          setReviewVariant((current) =>
                            reconcileVariantForModel(
                              current,
                              thinkingLevelsForModel(
                                catalogModels,
                                reviewSource,
                              ),
                            ),
                          )
                        }
                      }}
                    />
                    {buildVariantSourceModel.length > 0 &&
                      buildVariantSourceUnavailable && (
                        <Banner
                          className={ui.bannerCompact}
                          tone="alarm"
                          tag="Error"
                          role="alert"
                        >
                          Build effort (thinking) override is unavailable — the
                          selected model is not in the Agent Model catalog. Use
                          harness default or pick another model.
                        </Banner>
                      )}
                    <label className={ui.dialogField}>
                      Build effort (thinking)
                      <select
                        className={ui.dialogInput}
                        name="defaultThinkingLevel"
                        value={defaultThinkingLevel}
                        onChange={(event) =>
                          setDefaultVariant(event.target.value)
                        }
                        disabled={modelsDisabled}
                      >
                        <option value="">
                          {emptyThinkingLevelOptionLabel({
                            explicitModel: defaultModel.length > 0,
                            inheritedLabel: harnessDefaultVariant,
                            fallsBackToBuild: false,
                          })}
                        </option>
                        {hasCustomBuildVariant && (
                          <option value={defaultThinkingLevel}>
                            {formatUnavailableVariantLabel(
                              defaultThinkingLevel,
                            )}
                          </option>
                        )}
                        {buildVariants.map((variant) => (
                          <option key={variant} value={variant}>
                            {formatVariantLabel(variant)}
                          </option>
                        ))}
                      </select>
                      <span className={ui.dialogFieldHint}>
                        {defaultModel.length > 0
                          ? "Empty uses this model's backend default."
                          : "Empty inherits the complete Harness build selection. This override is dormant until a Repository build model is set."}
                      </span>
                    </label>
                    <AgentModelSelect
                      label="Review model"
                      name="reviewModel"
                      value={reviewModel}
                      models={catalogModels}
                      catalogLoading={catalogLoading}
                      allowClear
                      required={false}
                      disabled={modelSelectDisabled}
                      placeholder={`Harness default (${harnessReviewModel})`}
                      emptyCatalogLabel={`Harness default (${harnessReviewModel})`}
                      blockReason={reviewModelBlockReason}
                      hint={null}
                      onChange={(nextModel) => {
                        setReviewModel(nextModel)
                        const sourceModel = governingReviewModelId({
                          reviewModel: nextModel,
                          harnessReviewModel: harnessReviewForSource,
                          resolvedBuildModel: buildVariantSourceModel,
                        })
                        setReviewVariant((current) =>
                          reconcileVariantForModel(
                            current,
                            thinkingLevelsForModel(catalogModels, sourceModel),
                          ),
                        )
                      }}
                    />
                    {reviewThinkingLevelSourceModel.length > 0 &&
                      reviewThinkingLevelSourceUnavailable && (
                        <Banner
                          className={ui.bannerCompact}
                          tone="alarm"
                          tag="Error"
                          role="alert"
                        >
                          Review effort (thinking) override is unavailable — the
                          selected model is not in the Agent Model catalog. Use
                          harness default or pick another model.
                        </Banner>
                      )}
                    <label className={ui.dialogField}>
                      Review effort (thinking)
                      <select
                        className={ui.dialogInput}
                        name="reviewThinkingLevel"
                        value={reviewThinkingLevel}
                        onChange={(event) =>
                          setReviewVariant(event.target.value)
                        }
                        disabled={modelsDisabled}
                      >
                        <option value="">
                          {emptyThinkingLevelOptionLabel({
                            explicitModel: reviewModel.length > 0,
                            inheritedLabel:
                              reviewModel.length === 0 &&
                              harnessReviewForSource.length === 0
                                ? harnessPrefsForDraft !== null
                                  ? (harnessPrefsForDraft.reviewThinkingLevel ??
                                    "")
                                  : (config.data?.reviewThinkingLevel ?? "")
                                : harnessReviewVariant,
                            fallsBackToBuild:
                              reviewModel.length === 0 &&
                              harnessReviewForSource.length === 0,
                          })}
                        </option>
                        {hasCustomReviewVariant && (
                          <option value={reviewThinkingLevel}>
                            {formatUnavailableVariantLabel(reviewThinkingLevel)}
                          </option>
                        )}
                        {reviewThinkingLevels.map((variant) => (
                          <option key={`review-${variant}`} value={variant}>
                            {formatVariantLabel(variant)}
                          </option>
                        ))}
                      </select>
                      <span className={ui.dialogFieldHint}>
                        {reviewModel.length > 0
                          ? "Empty uses this review model's backend default."
                          : harnessReviewForSource.length > 0
                            ? "Empty inherits the complete Harness review selection. This override is dormant while Harness review is in effect."
                            : "Empty uses the Harness review Thinking Level, then the resolved build Thinking Level, then the backend/model default."}
                      </span>
                    </label>
                  </>
                )}
              </section>

              <RepositorySettingsCiGateSection
                repositoryId={repository.id}
                catalog={ciGateCatalogView}
                selectedIdentities={selectedCiGateIdentities}
                onSelectedIdentitiesChange={setSelectedCiGateIdentities}
                automaticCiRepair={{
                  checked: automaticCiRepair,
                  onCheckedChange: setAutomaticCiRepair,
                }}
                story={repository.ciGate}
                repairPending={startCiRepair.isPending}
                onStartRepair={() => startCiRepair.mutate()}
                repairError={ciRepairStartError}
              />

              {updateSettings.isError && (
                <Banner
                  className={ui.bannerCompact}
                  tone="alarm"
                  tag="Error"
                  role="alert"
                >
                  {updateSettings.error instanceof Error
                    ? updateSettings.error.message
                    : "Settings could not be saved. Try again."}
                </Banner>
              )}
            </div>
            <div className={ui.dialogFooter}>
              <button
                type="button"
                className={ui.plateMini}
                onClick={() => dismissSettings()}
                disabled={updateSettings.isPending}
              >
                Cancel
              </button>
              <button
                type="submit"
                className={ui.platePrimary}
                aria-busy={updateSettings.isPending || undefined}
                disabled={repositorySettingsSaveBlocked}
              >
                {updateSettings.isPending ? "Saving…" : "Save"}
              </button>
            </div>
          </form>
        </dialog>
        {!repositoryCollapsed && (
          <div id={repositoryBodyId}>
            <dl className={ui.repoMeta}>
              <div className={ui.repoMetaRow}>
                <dt>Path</dt>
                <dd title={repository.localPath}>{repository.localPath}</dd>
              </div>
              <div className={ui.repoMetaRow}>
                <dt>Checkout</dt>
                <dd>
                  {repository.isBare ? "Bare repository" : "Working tree"}
                </dd>
              </div>
              <div className={ui.repoMetaRow}>
                <dt>Agent Backend</dt>
                <dd>
                  {repository.selectedAgentBackend === null
                    ? `Harness default (${repository.effectiveAgentBackend})`
                    : repository.effectiveAgentBackend}
                </dd>
              </div>
              <div className={ui.repoMetaRow}>
                <dt>Include all Issue Authors</dt>
                <dd>
                  {repository.includeAllIssueAuthors ? "Enabled" : "Disabled"}
                </dd>
              </div>
              <div className={ui.repoMetaRow}>
                <dt>Build model</dt>
                <dd>
                  {repository.defaultModel ??
                    (repository.selectedAgentBackend === null
                      ? `Harness default (${
                          config.data?.defaultModel ?? "not configured"
                        })`
                      : "Harness default")}
                  {" · "}
                  {repository.defaultThinkingLevel ??
                    (repository.selectedAgentBackend === null
                      ? `Harness default (${
                          config.data?.defaultThinkingLevel ?? "not configured"
                        })`
                      : "Harness default")}
                </dd>
              </div>
              <div className={ui.repoMetaRow}>
                <dt>Review model</dt>
                <dd>
                  {repository.reviewModel ??
                    (repository.selectedAgentBackend === null
                      ? `Harness default (${
                          config.data?.reviewModel ??
                          `Build (${
                            repository.defaultModel ??
                            config.data?.defaultModel ??
                            "not configured"
                          })`
                        })`
                      : "Harness default")}
                  {" · "}
                  {repository.reviewThinkingLevel ??
                    (repository.selectedAgentBackend === null
                      ? `Harness default (${
                          config.data?.reviewThinkingLevel ??
                          `Build (${
                            repository.defaultThinkingLevel ??
                            config.data?.defaultThinkingLevel ??
                            "not configured"
                          })`
                        })`
                      : "Harness default")}
                </dd>
              </div>
              <div className={ui.repoMetaRow}>
                <dt>Wait for ready checks</dt>
                <dd>
                  {repository.waitForReadyForReviewChecks
                    ? "Enabled"
                    : "Disabled"}
                </dd>
              </div>
              <div className={ui.repoMetaRow}>
                <dt>Automatic CI repair</dt>
                <dd>{repository.automaticCiRepair ? "Enabled" : "Disabled"}</dd>
              </div>
              <div className={ui.repoMetaRow}>
                <dt>Merge Policy</dt>
                <dd>
                  {repository.mergePolicy === "ALWAYS"
                    ? "Always"
                    : repository.mergePolicy === "CLASSIFY"
                      ? "Classify"
                      : "Off"}
                </dd>
              </div>
              <div className={ui.repoMetaRow}>
                <dt className="shrink-0">CI Gate</dt>
                <dd className="min-w-0">
                  <RepositoryCiGateCardDetails
                    ciGate={repository.ciGate}
                    canStartCiRepair={repository.ciGate.canStartCiRepair}
                    repairPending={startCiRepair.isPending}
                    onStartRepair={() => startCiRepair.mutate()}
                  />
                  {ciRepairStartError === undefined ? null : (
                    <Banner
                      className={cx(ui.bannerCompact, "mt-2")}
                      tone="alarm"
                      tag="Error"
                      role="alert"
                    >
                      {ciRepairStartError}
                    </Banner>
                  )}
                </dd>
              </div>
            </dl>
            {!repository.credential.configured &&
              repository.forge === "github" && (
                <Banner
                  className="mt-5"
                  tone="alarm"
                  tag="Attention"
                  role={addGitHubToken.isError ? "alert" : "status"}
                  action={
                    githubTokenCreated ? (
                      <button
                        type="button"
                        className={ui.platePrimary}
                        disabled={addGitHubToken.isPending}
                        aria-busy={addGitHubToken.isPending || undefined}
                        onClick={() => addGitHubToken.mutate()}
                      >
                        {addGitHubToken.isPending
                          ? "Waiting for Keymaxxer"
                          : "Store in Keymaxxer"}
                      </button>
                    ) : (
                      <a
                        className={ui.platePrimary}
                        href={repository.credential.githubTokenCreationUrl}
                        onClick={() => setGithubTokenCreated(true)}
                        rel="noreferrer"
                        target="_blank"
                      >
                        Create GitHub token
                      </a>
                    )
                  }
                >
                  <p className="m-0 font-semibold">GitHub token required</p>
                  {githubTokenCreated ? (
                    <p className="m-0 mt-1">
                      Store the generated token as{" "}
                      <code className={ui.guidanceCode}>
                        {repository.credential.githubTokenSecretName}
                      </code>{" "}
                      in Keymaxxer. Already-created tokens are not upgraded
                      automatically — edit the token on GitHub or recreate it,
                      then store the replacement.
                    </p>
                  ) : (
                    <p className="m-0 mt-1">
                      Create a fine-grained token, choose{" "}
                      <strong>Only select repositories</strong>, select{" "}
                      <code className={ui.guidanceCode}>
                        {repository.projectPath.split("/").at(-1)}
                      </code>
                      , and allow <strong>Actions: Read and write</strong>{" "}
                      (workflow reruns and CI logs) and{" "}
                      <strong>Workflows: Read and write</strong> (required to
                      push{" "}
                      <code className={ui.guidanceCode}>
                        .github/workflows/**
                      </code>
                      ). See{" "}
                      <a
                        href={FORGE_TOKEN_SCOPES_DOC_URL}
                        className="text-ink underline underline-offset-2 hover:decoration-signal hover:decoration-2"
                        rel="noreferrer"
                        target="_blank"
                      >
                        required scopes
                      </a>
                      . Already-created tokens are not upgraded automatically —
                      edit or recreate them if Workflows is missing, then
                      replace the secret in Keymaxxer.
                    </p>
                  )}
                  {addGitHubToken.isError ? (
                    <p className="m-0 mt-1">
                      Keymaxxer setup was cancelled or failed.
                    </p>
                  ) : null}
                </Banner>
              )}
            {!repository.credential.configured &&
              repository.forge === "gitlab" && (
                <Banner
                  className="mt-5"
                  tone="alarm"
                  tag="Attention"
                  role={addGitLabToken.isError ? "alert" : "status"}
                  action={
                    gitlabTokenCreated ? (
                      <button
                        type="button"
                        className={ui.platePrimary}
                        disabled={addGitLabToken.isPending}
                        aria-busy={addGitLabToken.isPending || undefined}
                        onClick={() => addGitLabToken.mutate()}
                      >
                        {addGitLabToken.isPending
                          ? "Waiting for Keymaxxer"
                          : "Store in Keymaxxer"}
                      </button>
                    ) : (
                      <a
                        className={ui.platePrimary}
                        href={repository.credential.githubTokenCreationUrl}
                        onClick={() => setGitlabTokenCreated(true)}
                        rel="noreferrer"
                        target="_blank"
                      >
                        Create GitLab token
                      </a>
                    )
                  }
                >
                  <p className="m-0 font-semibold">
                    GitLab authentication required
                  </p>
                  <p className="m-0 mt-1">
                    {gitlabTokenCreated ? (
                      <>
                        Store the generated token as{" "}
                        <code className={ui.guidanceCode}>
                          {repository.credential.githubTokenSecretName}
                        </code>{" "}
                        in Keymaxxer when available (provider{" "}
                        <code className={ui.guidanceCode}>gitlab</code>, account{" "}
                        <code className={ui.guidanceCode}>
                          {repository.forgeHost}/{repository.projectPath}
                        </code>
                        ). Or set ambient auth without Keymaxxer:{" "}
                      </>
                    ) : (
                      <>
                        Create a personal access token on this GitLab instance
                        with API access for{" "}
                        <code className={ui.guidanceCode}>
                          {repository.projectPath}
                        </code>
                        . Prefills <code className={ui.guidanceCode}>api</code>{" "}
                        and{" "}
                        <code className={ui.guidanceCode}>
                          write_repository
                        </code>
                        ; see{" "}
                        <a
                          href={FORGE_TOKEN_SCOPES_DOC_URL}
                          className="text-ink underline underline-offset-2 hover:decoration-signal hover:decoration-2"
                          rel="noreferrer"
                          target="_blank"
                        >
                          required scopes
                        </a>
                        . Store it in Keymaxxer when available, or set ambient
                        auth:{" "}
                      </>
                    )}
                    <code className={ui.guidanceCode}>GITLAB_TOKEN</code> or{" "}
                    <code className={ui.guidanceCode}>
                      glab auth login --hostname {repository.forgeHost}
                    </code>{" "}
                    before starting the Harness.
                  </p>
                  {addGitLabToken.isError ? (
                    <p className="m-0 mt-1">
                      Keymaxxer setup was cancelled or failed. Use ambient{" "}
                      <code className={ui.guidanceCode}>GITLAB_TOKEN</code> or{" "}
                      <code className={ui.guidanceCode}>glab auth login</code>{" "}
                      and restart the Harness if Keymaxxer is unavailable.
                    </p>
                  ) : null}
                </Banner>
              )}
            {!repository.credential.configured &&
              repository.forge === "azure-devops" && (
                <Banner
                  className="mt-5"
                  tone="alarm"
                  tag="Attention"
                  role={addAzureDevOpsToken.isError ? "alert" : "status"}
                  action={
                    azureDevOpsTokenCreated ? (
                      <button
                        type="button"
                        className={ui.platePrimary}
                        disabled={addAzureDevOpsToken.isPending}
                        aria-busy={addAzureDevOpsToken.isPending || undefined}
                        onClick={() => addAzureDevOpsToken.mutate()}
                      >
                        {addAzureDevOpsToken.isPending
                          ? "Waiting for Keymaxxer"
                          : "Store in Keymaxxer"}
                      </button>
                    ) : (
                      <a
                        className={ui.platePrimary}
                        href={repository.credential.githubTokenCreationUrl}
                        onClick={() => setAzureDevOpsTokenCreated(true)}
                        rel="noreferrer"
                        target="_blank"
                      >
                        Create Azure DevOps token
                      </a>
                    )
                  }
                >
                  <p className="m-0 font-semibold">
                    Azure DevOps authentication required
                  </p>
                  <p className="m-0 mt-1">
                    {azureDevOpsTokenCreated ? (
                      <>
                        Store the generated token as{" "}
                        <code className={ui.guidanceCode}>
                          {repository.credential.githubTokenSecretName}
                        </code>{" "}
                        in Keymaxxer when available (provider{" "}
                        <code className={ui.guidanceCode}>azure-devops</code>,
                        account{" "}
                        <code className={ui.guidanceCode}>
                          {repository.projectPath}
                        </code>
                        ). Or set ambient auth without Keymaxxer:{" "}
                      </>
                    ) : (
                      <>
                        Create a personal access token for{" "}
                        <code className={ui.guidanceCode}>
                          {repository.projectPath}
                        </code>
                        . Store it in Keymaxxer when available, or set ambient
                        auth:{" "}
                      </>
                    )}
                    <code className={ui.guidanceCode}>
                      AZURE_DEVOPS_EXT_PAT
                    </code>{" "}
                    before starting the Harness.
                  </p>
                  {addAzureDevOpsToken.isError ? (
                    <p className="m-0 mt-1">
                      Keymaxxer setup was cancelled or failed. Use ambient{" "}
                      <code className={ui.guidanceCode}>
                        AZURE_DEVOPS_EXT_PAT
                      </code>{" "}
                      and restart the Harness if Keymaxxer is unavailable.
                    </p>
                  ) : null}
                </Banner>
              )}
            <div className={ui.repoIssues}>
              <div className={ui.repoIssuesHead}>
                <h3 className={ui.repoIssuesKicker}>
                  {hasNoRelevantIssues
                    ? "No relevant issues"
                    : "Relevant issues"}
                </h3>
                <button
                  type="button"
                  className={ui.iconBtn}
                  disabled={
                    refreshingIssues || !repository.credential.configured
                  }
                  onClick={() => refreshIssues.mutate()}
                  aria-label={
                    refreshingIssues ? "Refreshing issues" : "Refresh issues"
                  }
                  title={
                    repository.credential.configured
                      ? "Refresh issues"
                      : refreshIssuesUnauthenticatedTitle({
                          forge: repository.forge,
                          issueTracker: repository.issueTracker,
                        })
                  }
                >
                  <svg
                    aria-hidden="true"
                    className={
                      refreshingIssues
                        ? "animate-spin motion-reduce:animate-none"
                        : undefined
                    }
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M20 11a8.1 8.1 0 0 0-15.5-2M4 4v5h5" />
                    <path d="M4 13a8.1 8.1 0 0 0 15.5 2M20 20v-5h-5" />
                  </svg>
                </button>
              </div>
              {refreshIssues.isError && (
                <Banner
                  className={cx(ui.bannerCompact, "mb-2")}
                  tone="alarm"
                  tag="Error"
                  role="alert"
                >
                  Failed to refresh issues.
                </Banner>
              )}
              {repository.issuesReconciledAt === null ? (
                <p className={ui.repoIssuesUnrefreshed}>Not refreshed yet.</p>
              ) : (
                <>
                  {issuesProjectionStale && (
                    <Banner
                      className={cx(ui.bannerCompact, "mb-2")}
                      tone="guidance"
                      tag="Stale"
                      role="status"
                    >
                      {formatLastRefreshedAgo(
                        repository.issuesReconciledAt,
                        nowMs,
                      )}
                      . Issues may be out of date.
                    </Banner>
                  )}
                  <Suspense fallback={<RepositoryIssuesSkeleton />}>
                    <RepositoryIssues
                      repository={repository}
                      workItems={workItems}
                      workItemsLoading={workItemsLoading}
                    />
                  </Suspense>
                </>
              )}
            </div>
            {removeRepository.isError && (
              <Banner
                className={cx(ui.bannerCompact, "mt-3")}
                tone="alarm"
                tag="Error"
                role="alert"
              >
                Could not remove repository. Please try again.
              </Banner>
            )}
          </div>
        )}
      </div>
    </article>
  )
}

function RepositoryIssues({
  repository,
  workItems,
  workItemsLoading,
}: {
  repository: Repository
  workItems: readonly WorkItem[]
  workItemsLoading: boolean
}) {
  const { data: issues } = useSuspenseQuery(issuesQuery(repository.id))
  // Session Telemetry is route-owned at root (`/session/<work-item-id>/telemetry`).
  const navigate = useNavigate()
  const onOpenSession = (workItemId: string, sessionId: string) => {
    void openSessionTelemetry({
      navigate,
      workItemId,
      sessionId,
    })
  }

  if (issues.length === 0) {
    return (
      <p className={ui.repoIssuesEmpty}>
        {emptyRelevantIssuesGuidance({
          forge: repository.forge,
          issueTracker: repository.issueTracker,
          linearProjectName: repository.linearProjectName,
        }).map((part) =>
          part.kind === "code" ? (
            <code className={ui.guidanceCode} key={part.key}>
              {part.text}
            </code>
          ) : (
            <span key={part.key}>{part.text}</span>
          ),
        )}
      </p>
    )
  }

  const issueKey = (tracker: string, nativeId: string) =>
    `${tracker}:${nativeId}`
  const childrenByParent = new Map<string, RepositoryIssue[]>()
  for (const issue of issues) {
    if (issue.parent === null) continue
    const parentKey = issueKey(issue.issueTracker, issue.parent.nativeId)
    const children = childrenByParent.get(parentKey) ?? []
    children.push(issue)
    childrenByParent.set(parentKey, children)
  }
  const localIssueKeys = new Set(
    issues.map((issue) => issueKey(issue.issueTracker, issue.nativeId)),
  )

  return (
    <ul className={ui.repoIssuesList}>
      {issues.map((issue) => {
        // A mapped Linear leaf can name a parent outside this project; show
        // it as a top-level row when that parent is not in the local list.
        if (
          issue.parent !== null &&
          localIssueKeys.has(
            issueKey(issue.issueTracker, issue.parent.nativeId),
          )
        ) {
          return null
        }
        if (!issue.hasChildren) {
          return (
            <RepositoryIssueRow
              issue={issue}
              key={issue.id}
              repository={repository}
              workItems={workItems}
              workItemsLoading={workItemsLoading}
              onOpenSession={onOpenSession}
            />
          )
        }

        const children =
          childrenByParent.get(issueKey(issue.issueTracker, issue.nativeId)) ??
          []
        const closedChildren = children.filter(
          (child) => child.state === "CLOSED",
        ).length
        return (
          <ParentIssueGroup
            key={issue.id}
            parent={issue}
            childIssues={children}
            closedChildren={closedChildren}
            repository={repository}
            workItems={workItems}
            workItemsLoading={workItemsLoading}
            onOpenSession={onOpenSession}
          />
        )
      })}
    </ul>
  )
}

function invalidatePipelineAfterStart(
  queryClient: ReturnType<typeof useQueryClient>,
) {
  const boards = { queryKey: kanbanStatusQueryKeyPrefix }
  // A pre-action response could otherwise mark an inactive board fresh again.
  void queryClient.cancelQueries(boards)
  void queryClient.invalidateQueries(boards)
}

function ParentIssueGroup({
  parent,
  childIssues,
  closedChildren,
  repository,
  workItems,
  workItemsLoading,
  onOpenSession,
}: {
  parent: RepositoryIssue
  childIssues: readonly RepositoryIssue[]
  closedChildren: number
  repository: Repository
  workItems: readonly WorkItem[]
  workItemsLoading: boolean
  readonly onOpenSession: (workItemId: string, sessionId: string) => void
}) {
  const queryClient = useQueryClient()
  const [implementWithOpen, setImplementWithOpen] = useState(false)
  const openChildren = childIssues.filter((child) => child.state === "OPEN")
  const canImplementAll =
    repository.issueTracker === parent.issueTracker &&
    isParentImplementAllWithAutoMergeEligible({
      openChildren,
      directChildren: childIssues,
      workItemsLoading,
    })
  const applyCoveredWorkItems = (covered: readonly WorkItem[]) => {
    invalidatePipelineAfterStart(queryClient)
    const byId = new Map(covered.map((item) => [item.id, item]))
    for (const [queryKey] of queryClient.getQueriesData<readonly WorkItem[]>({
      queryKey: ["work-items", parent.repositoryId],
    })) {
      // queryKey: ["work-items", repositoryId, listKind | null, limit | null]
      const listKind = queryKey[2]
      const allowAppend = listKind === null || listKind === "WORKING"
      queryClient.setQueryData<readonly WorkItem[]>(queryKey, (current) => {
        const next: WorkItem[] = []
        const seen = new Set<string>()
        for (const item of current ?? []) {
          const updated = byId.get(item.id)
          if (updated !== undefined) {
            next.push(updated)
            seen.add(item.id)
          } else {
            next.push(item)
          }
        }
        if (allowAppend) {
          for (const item of covered) {
            if (!seen.has(item.id)) {
              next.push(item)
            }
          }
        }
        return next
      })
    }
  }
  const implementAll = useMutation({
    mutationFn: async () => {
      const result = await graphql.mutation({
        implementAllWithAutoMerge: {
          __args: {
            repositoryId: parent.repositoryId,
            nativeId: parent.nativeId,
          },
          ...workItemFields,
        },
      })
      return result.implementAllWithAutoMerge
    },
    // Covered rows may be newly created or adopted (same id, updated mergeMode).
    // Update matching ids in every work-items cache; only append missing ids
    // into the default Issues list and Jobs WORKING (never Failed/Completed).
    onSuccess: applyCoveredWorkItems,
  })
  const implementWith = useMutation({
    mutationFn: async (input: ImplementWithSubmitInput) => {
      const result = await graphql.mutation({
        implementWith: {
          __args: {
            repositoryId: parent.repositoryId,
            nativeId: parent.nativeId,
            profile: input.profile,
            options: input.options,
          },
          ...workItemFields,
        },
      })
      return result.implementWith
    },
    onSuccess: (covered) => {
      setImplementWithOpen(false)
      applyCoveredWorkItems(covered)
      void queryClient.invalidateQueries({
        queryKey: ["agentBackendStatus"],
      })
    },
  })

  return (
    <li className="min-w-0">
      <details className={ui.parentIssue} open>
        <summary className={ui.parentIssueSummary}>
          <span className={ui.repoIssueNum}>
            {formatIssueDisplayId(parent.displayId)}
          </span>
          <span className="min-w-0">
            <a
              className={ui.repoIssueTitle}
              href={parent.url}
              onClick={(event) => event.stopPropagation()}
            >
              {parent.title}
            </a>
            {parent.issueAuthor !== null && parent.issueAuthor !== "" && (
              <span className={ui.repoIssueAuthor}>{parent.issueAuthor}</span>
            )}
          </span>
          <span className={ui.parentIssueSummaryActions}>
            <span className={ui.parentIssueClosedCount}>
              {closedChildren}/{childIssues.length} closed
            </span>
            <svg
              aria-hidden="true"
              className={ui.parentIssueChevron}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="m6 9 6 6 6-6" />
            </svg>
            {canImplementAll && (
              <ParentIssueActionsMenu
                displayId={parent.displayId}
                menuId={parent.id}
                implementAllPending={implementAll.isPending}
                implementWithPending={implementWith.isPending}
                // Error Banner is in-flow under the summary (not under the kebab).
                errorMessage={null}
                onImplementAllWithAutoMerge={() => {
                  implementWith.reset()
                  implementAll.mutate()
                }}
                onImplementAllWith={() => {
                  implementAll.reset()
                  implementWith.reset()
                  setImplementWithOpen(true)
                }}
              />
            )}
          </span>
        </summary>
        {(implementAll.isError ||
          (implementWith.isError && !implementWithOpen)) && (
          <Banner
            className={cx(ui.bannerCompact, ui.parentIssueError)}
            tone="alarm"
            tag="Error"
            role="alert"
          >
            {startWorkBannerMessage({
              error: implementAll.isError
                ? implementAll.error
                : implementWith.error,
              fallback: implementAll.isError
                ? "Could not start Implement all with auto-merge. Refresh the issues and try again."
                : "Could not start Implement all with... Refresh the issues and try again.",
            })}
          </Banner>
        )}
        <ul className={ui.parentIssueChildren}>
          {childIssues.map((child) => (
            <RepositoryIssueRow
              issue={child}
              key={child.id}
              repository={repository}
              workItems={workItems}
              workItemsLoading={workItemsLoading}
              onOpenSession={onOpenSession}
            />
          ))}
        </ul>
      </details>
      {implementWithOpen && (
        <ImplementWithIssueDialog
          displayId={parent.displayId}
          target="parent"
          repositoryId={repository.id}
          initialBackendId={repository.effectiveAgentBackend}
          repositoryPrefs={{
            defaultModel: repository.defaultModel,
            defaultThinkingLevel: repository.defaultThinkingLevel,
            reviewModel: repository.reviewModel,
            reviewThinkingLevel: repository.reviewThinkingLevel,
          }}
          initialMergePolicy={repository.mergePolicy}
          submitPending={implementWith.isPending}
          submitError={
            implementWith.isError
              ? startWorkBannerMessage({
                  error: implementWith.error,
                  fallback:
                    "Could not start Implement all with... Refresh the issues and try again.",
                })
              : null
          }
          onSubmit={(input) => implementWith.mutate(input)}
          onCancel={() => {
            if (!implementWith.isPending) {
              setImplementWithOpen(false)
            }
          }}
        />
      )}
    </li>
  )
}

export function RepositoryIssueRow({
  issue,
  repository,
  workItems,
  workItemsLoading,
  onOpenSession,
}: {
  issue: RepositoryIssue
  repository: Repository
  workItems: readonly WorkItem[]
  workItemsLoading: boolean
  readonly onOpenSession: (workItemId: string, sessionId: string) => void
}) {
  const [implementWithOpen, setImplementWithOpen] = useState(false)
  const queryClient = useQueryClient()
  const query = workItemsQuery(issue.repositoryId)
  const issueWorkItems = workItems.filter(
    (workItem) =>
      workItem.origin === "ISSUE" &&
      workItem.issueSource !== null &&
      workItem.issueSource.tracker === issue.issueTracker &&
      workItem.issueSource.nativeId === issue.nativeId,
  )
  const latestWorkItem = issueWorkItems.at(-1)
  const { canImplement, canQueue } = issueActionEligibility({
    issue,
    workItems: issueWorkItems,
    workItemsLoading,
  })
  const canImplementNow = canImplement
  const canQueueNow = canQueue
  const onImplementSuccess = (workItem: WorkItem) => {
    queryClient.setQueryData<readonly WorkItem[]>(query.queryKey, (current) => [
      ...(current ?? []),
      workItem,
    ])
    invalidatePipelineAfterStart(queryClient)
  }
  const implementNow = useMutation({
    mutationFn: async () => {
      const result = await graphql.mutation({
        implementNow: {
          __args: {
            repositoryId: issue.repositoryId,
            nativeId: issue.nativeId,
          },
          ...workItemFields,
        },
      })
      return result.implementNow
    },
    onSuccess: onImplementSuccess,
  })
  const implementCiRepair = useMutation({
    mutationFn: async () => {
      const result = await graphql.mutation({
        implementCiRepair: {
          __args: {
            repositoryId: issue.repositoryId,
            nativeId: issue.nativeId,
          },
          ...workItemFields,
        },
      })
      return result.implementCiRepair
    },
    onSuccess: onImplementSuccess,
  })
  const implementWith = useMutation({
    mutationFn: async (input: ImplementWithSubmitInput) => {
      const result = await graphql.mutation({
        implementWith: {
          __args: {
            repositoryId: issue.repositoryId,
            nativeId: issue.nativeId,
            profile: input.profile,
            options: input.options,
          },
          ...workItemFields,
        },
      })
      return result.implementWith
    },
    onSuccess: (workItems) => {
      setImplementWithOpen(false)
      const [workItem] = workItems
      if (workItem === undefined) return
      onImplementSuccess(workItem)
      void queryClient.invalidateQueries({
        queryKey: ["agentBackendStatus"],
      })
    },
  })
  const implementLocally = useMutation({
    mutationFn: async () => {
      const result = await graphql.mutation({
        implementLocally: {
          __args: {
            repositoryId: issue.repositoryId,
            nativeId: issue.nativeId,
          },
          ...workItemFields,
        },
      })
      return result.implementLocally
    },
    onSuccess: onImplementSuccess,
  })
  const queueIssue = useMutation({
    mutationFn: async () => {
      const result = await graphql.mutation({
        queue: {
          __args: {
            repositoryId: issue.repositoryId,
            nativeId: issue.nativeId,
          },
          ...workItemFields,
        },
      })
      return result.queue
    },
    onSuccess: onImplementSuccess,
  })
  const implementPending =
    implementNow.isPending ||
    implementCiRepair.isPending ||
    implementWith.isPending ||
    implementLocally.isPending ||
    queueIssue.isPending
  const canImplementCiRepair =
    canImplementNow &&
    repository.ciGate.status === "CLOSED" &&
    repository.ciGate.activeIncident !== null
  const startImplementNow = () => {
    implementCiRepair.reset()
    implementWith.reset()
    implementLocally.reset()
    queueIssue.reset()
    implementNow.mutate()
  }
  const startImplementCiRepair = () => {
    implementNow.reset()
    implementWith.reset()
    implementLocally.reset()
    queueIssue.reset()
    implementCiRepair.mutate()
  }
  const startImplementWith = () => {
    implementNow.reset()
    implementCiRepair.reset()
    implementLocally.reset()
    queueIssue.reset()
    implementWith.reset()
    setImplementWithOpen(true)
  }
  const startImplementLocally = () => {
    implementNow.reset()
    implementCiRepair.reset()
    implementWith.reset()
    queueIssue.reset()
    implementLocally.mutate()
  }
  const startQueue = () => {
    implementNow.reset()
    implementCiRepair.reset()
    implementWith.reset()
    implementLocally.reset()
    queueIssue.mutate()
  }

  return (
    <li className={ui.repoIssue}>
      <div className={ui.repoIssueRow}>
        <span className={ui.repoIssueNum}>
          {formatIssueDisplayId(issue.displayId)}
        </span>
        {/*
          Flow container (div, not span): title column holds block companions
          (lifecycle, Banner, blocked-by <p>) under the title when the number
          track grows for long GitLab iids.
        */}
        <div className="min-w-0">
          <span className={ui.repoIssueTitleRow}>
            <a className={ui.repoIssueTitleInline} href={issue.url}>
              {issue.title}
            </a>
            {canImplementNow && (
              <button
                type="button"
                className={ui.repoIssueImplementBtn}
                aria-label={`Implement issue ${formatIssueDisplayId(issue.displayId)}`}
                disabled={implementPending}
                onClick={startImplementNow}
              >
                <svg
                  aria-hidden="true"
                  className={ui.repoIssueImplementIcon}
                  viewBox="0 0 24 24"
                  fill="currentColor"
                >
                  <path d="M8 5.14v13.72a1 1 0 0 0 1.53.85l10.12-6.86a1 1 0 0 0 0-1.7L9.53 4.29A1 1 0 0 0 8 5.14Z" />
                </svg>
                {implementPending ? "Starting..." : "Implement"}
              </button>
            )}
          </span>
          {issue.issueAuthor !== null && issue.issueAuthor !== "" && (
            <span className={ui.repoIssueAuthor}>{issue.issueAuthor}</span>
          )}
          {latestWorkItem !== undefined && (
            <WorkItemLifecycleStatus
              workItem={latestWorkItem}
              collapseEarlierLanes
              forge={repository.forge}
              issueUrl={
                issue.url !== ""
                  ? issue.url
                  : latestWorkItem.issueNumber === null
                    ? null
                    : workItemIssueUrl(
                        repository.forge,
                        repository.forgeHost,
                        repository.projectPath,
                        latestWorkItem.issueNumber,
                      )
              }
              pullRequestUrl={workItemPullRequestUrl(
                repository.forge,
                repository.forgeHost,
                repository.projectPath,
                latestWorkItem.pullRequestNumber,
              )}
              onOpenSession={onOpenSession}
            />
          )}
          {(implementNow.isError ||
            implementCiRepair.isError ||
            implementWith.isError ||
            implementLocally.isError ||
            queueIssue.isError) && (
            <Banner
              className={cx(ui.bannerCompact, ui.repoIssueError)}
              tone="alarm"
              tag="Error"
              role="alert"
            >
              {startWorkBannerMessage({
                error: queueIssue.isError
                  ? queueIssue.error
                  : implementNow.isError
                    ? implementNow.error
                    : implementCiRepair.isError
                      ? implementCiRepair.error
                      : implementWith.isError
                        ? implementWith.error
                        : implementLocally.error,
                fallback: queueIssue.isError
                  ? "Could not queue issue. Refresh the issues and try again."
                  : "Could not start implementation. Refresh the issues and try again.",
              })}
            </Banner>
          )}
          {issue.blockedBy.length > 0 && (
            <p className={ui.repoIssueBlockedBy}>
              Blocked by{" "}
              {issue.blockedBy.map((blocker, index) => (
                <span key={blocker.issueUrl}>
                  {index > 0 && ", "}
                  <a href={blocker.issueUrl}>
                    {formatIssueDisplayId(blocker.displayId)}
                  </a>
                </span>
              ))}
            </p>
          )}
        </div>
        <span className={ui.repoIssueActions}>
          {issue.state === "CLOSED" && (
            <span className={cx(ui.stamp, ui.stampClosed)}>Closed</span>
          )}
          {issue.blockedBy.length > 0 && (
            <span className={cx(ui.stamp, ui.stampBlocked)}>Blocked</span>
          )}
          <IssueActionsMenu
            displayId={issue.displayId}
            issueId={issue.id}
            canImplement={canImplementNow}
            canImplementCiRepair={canImplementCiRepair}
            canQueue={canQueueNow}
            implementPending={implementPending}
            implementNowPending={implementNow.isPending}
            implementCiRepairPending={implementCiRepair.isPending}
            implementLocallyPending={implementLocally.isPending}
            queuePending={queueIssue.isPending}
            onImplementNow={startImplementNow}
            onImplementCiRepair={startImplementCiRepair}
            onImplementWith={startImplementWith}
            onImplementLocally={startImplementLocally}
            onQueue={startQueue}
          />
        </span>
      </div>
      {implementWithOpen && (
        <ImplementWithIssueDialog
          displayId={issue.displayId}
          repositoryId={repository.id}
          initialBackendId={repository.effectiveAgentBackend}
          repositoryPrefs={{
            defaultModel: repository.defaultModel,
            defaultThinkingLevel: repository.defaultThinkingLevel,
            reviewModel: repository.reviewModel,
            reviewThinkingLevel: repository.reviewThinkingLevel,
          }}
          initialMergePolicy={repository.mergePolicy}
          submitPending={implementWith.isPending}
          submitError={
            implementWith.isError
              ? startWorkBannerMessage({
                  error: implementWith.error,
                  fallback:
                    "Could not start implementation. Refresh the issues and try again.",
                })
              : null
          }
          onSubmit={(input) => implementWith.mutate(input)}
          onCancel={() => {
            if (!implementWith.isPending) {
              setImplementWithOpen(false)
            }
          }}
        />
      )}
    </li>
  )
}

export function JobsCardSkeleton() {
  return (
    <article
      className="border border-line-ghost bg-panel px-4 py-3 sm:px-5"
      role="status"
      aria-label="Loading jobs"
      aria-busy="true"
    >
      <div className="grid gap-2">
        <span className={cx(ui.skeleton, "h-12")} />
        <span className={cx(ui.skeleton, "h-12")} />
      </div>
    </article>
  )
}

export function WorkItemPauseButton({ workItem }: { workItem: WorkItem }) {
  const queryClient = useQueryClient()
  const updateWorkItem = (updated: WorkItem) => {
    patchWorkItemsCaches(queryClient, workItem.repositoryId, (current) =>
      current?.map((candidate) =>
        candidate.id === updated.id ? updated : candidate,
      ),
    )
  }
  const pause = useMutation({
    mutationFn: async () => {
      const result = await graphql.mutation({
        pauseWorkItem: {
          __args: { workItemId: workItem.id },
          ...workItemFields,
        },
      })
      return result.pauseWorkItem
    },
    onSuccess: updateWorkItem,
  })
  const interrupt = useMutation({
    mutationFn: async () => {
      const result = await graphql.mutation({
        interruptWorkItem: {
          __args: { workItemId: workItem.id },
          ...workItemFields,
        },
      })
      return result.interruptWorkItem
    },
    onSuccess: updateWorkItem,
  })
  const start = useMutation({
    mutationFn: async () => {
      const result = await graphql.mutation({
        startWorkItem: {
          __args: { workItemId: workItem.id },
          ...workItemFields,
        },
      })
      return result.startWorkItem
    },
    onSuccess: updateWorkItem,
  })

  const control = workItemPauseControl({
    isTerminal: workItem.isTerminal,
    status: workItem.status,
    paused: workItem.paused,
    hasActiveStepRun: workItem.hasActiveStepRun,
  })
  if (control.kind === "hidden") {
    return null
  }

  const pending = pause.isPending || interrupt.isPending || start.isPending
  const failed = pause.isError || interrupt.isError || start.isError
  const label = control.label
  const showPlay = control.kind === "start"

  const pauseClass = cx(
    ui.iconBtn,
    failed && ui.iconBtnArmed,
    !failed && workItem.paused && ui.iconBtnPaused,
  )

  return (
    <button
      type="button"
      className={pauseClass}
      disabled={pending}
      onClick={() => {
        if (control.kind === "start") {
          start.mutate()
          return
        }
        if (control.kind === "interrupt") {
          interrupt.mutate()
          return
        }
        pause.mutate()
      }}
      aria-label={pending ? `${label} in progress` : label}
      title={
        failed
          ? `Could not ${label.toLowerCase()}. Try again.`
          : control.kind === "pause"
            ? `${label} — does not stop the running Step Run. Interrupt after pausing before editing the worktree.`
            : label
      }
    >
      {pending ? (
        <svg
          aria-hidden="true"
          className="animate-spin motion-reduce:animate-none"
          viewBox="0 0 24 24"
          fill="none"
        >
          <circle
            className="opacity-25"
            cx="12"
            cy="12"
            r="9"
            stroke="currentColor"
            strokeWidth="3"
          />
          <path
            className="opacity-75"
            d="M12 3a9 9 0 0 1 9 9"
            stroke="currentColor"
            strokeWidth="3"
            strokeLinecap="round"
          />
        </svg>
      ) : showPlay ? (
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor">
          <path d="m8 5 11 7-11 7V5Z" />
        </svg>
      ) : (
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor">
          <rect x="6" y="5" width="4" height="14" rx="1" />
          <rect x="14" y="5" width="4" height="14" rx="1" />
        </svg>
      )}
    </button>
  )
}

function formatCauseChainLink(link: {
  readonly name: string | null
  readonly code: string | null
  readonly message: string | null
}): string {
  const head = [link.name, link.code].filter(
    (part) => part != null && part !== "",
  )
  const headText = head.join(" ")
  if (link.message != null && link.message !== "") {
    return headText === "" ? link.message : `${headText} — ${link.message}`
  }
  return headText
}

function CauseChainDisclosure({
  detail,
}: {
  readonly detail: NonNullable<WorkItem["latestStepRunDetail"]>
}) {
  const hasCode = detail.code != null && detail.code !== ""
  if (detail.causeChain.length === 0 && !hasCode) {
    return null
  }
  return (
    <details className={ui.statusMessageDetail}>
      <summary className={ui.statusMessageDetailSummary}>Cause chain</summary>
      {detail.causeChain.length > 0 ? (
        <ol className={ui.statusMessageDetailList}>
          {detail.causeChain.map((link, index) => {
            const label = formatCauseChainLink(link)
            // biome-ignore lint/suspicious/noArrayIndexKey: ordered static stateless text walk; position is the identity
            return <li key={index}>{label}</li>
          })}
        </ol>
      ) : null}
      {hasCode ? (
        <p className={ui.statusMessageDetailCode}>Code: {detail.code}</p>
      ) : null}
    </details>
  )
}

export function WorkItemLifecycleStatus({
  workItem,
  compact = false,
  /**
   * Collapse earlier Build/Review/PR lane chips into summary rows (▸ BUILD ·
   * 5m). Used on Kanban tickets and repos issue chrome; leave off for full
   * lists. Terminal COMPLETE also collapses the PR|MR lane (all reached
   * journey legs) so finished runs match archive-style condensed chrome.
   */
  collapseEarlierLanes = false,
  /**
   * Repository forge for PR vs MR lane summary labels on collapsed COMPLETE
   * chrome. Optional; defaults to GitHub wording.
   */
  forge = null,
  pullRequestUrl = null,
  issueUrl = null,
  /**
   * When false, outcome chrome omits the PR badge (Kanban promotes it into
   * the top status row for Needs Human + PR). Default true keeps repository
   * rows and non-promoted tickets unchanged.
   */
  showPullRequestBadge = true,
  onOpenSession,
}: {
  workItem: WorkItem
  compact?: boolean
  collapseEarlierLanes?: boolean
  forge?: string | null
  pullRequestUrl?: string | null
  issueUrl?: string | null
  showPullRequestBadge?: boolean
  /** Opens Session usage for a session id (repos / non-compact chrome). */
  onOpenSession?: (workItemId: string, sessionId: string) => void
}) {
  const queryClient = useQueryClient()
  const status = workItem.status
  const heldForBlockers = status === "WAITING_FOR_BLOCKERS"
  const { sessionId, worktreePath } = sessionWorktreeParts(
    workItem.sessionId,
    workItem.worktreePath,
  )
  // Queue hold: Retry is never offered; API also sets canRetry false.
  const canRetry = compact && workItem.canRetry && !heldForBlockers
  const canResume = compact && workItem.canResume && !heldForBlockers
  const retriesStatusChecks =
    workItem.failureCode === "pr_status_checks_unresolved" ||
    workItem.state === "WATCH_PR_STATUS_CHECKS" ||
    workItem.state === "INVESTIGATE_PR_STATUS_CHECKS" ||
    (workItem.canRetry &&
      workItem.lifecycleLabels.at(-1)?.phase === "GITHUB_STATUS_CHECKS")
  // Reset cancels/deletes a Work Item (history + worktree). Compact non-terminal
  // cards (held Queue and other unfinished work) keep it; Complete/Abandoned
  // terminal history never does. Terminal Failed Attention cards keep delete so
  // obsolete failures can be cleared. Needs Human stays on Working and keeps cancel.
  const canReset = canShowWorkItemResetAction({
    compact,
    isTerminal: workItem.isTerminal,
    isNeedsHuman: status === "NEEDS_HUMAN",
    isFailed: status === "FAILED",
  })
  const dataUpdatedAt = [
    ...queryClient.getQueriesData({
      queryKey: ["work-items", workItem.repositoryId],
    }),
    ...queryClient.getQueriesData({ queryKey: kanbanStatusQueryKeyPrefix }),
  ].reduce(
    (latest, [queryKey]) =>
      Math.max(latest, queryClient.getQueryState(queryKey)?.dataUpdatedAt ?? 0),
    0,
  )
  const nowMs = useNowMs(true)
  const [expandedEarlierLanes, setExpandedEarlierLanes] = useState(
    () => new Set<LifecyclePipelineLaneId>(),
  )
  const patchWorkItem = (updated: WorkItem) => {
    patchWorkItemsCaches(queryClient, workItem.repositoryId, (current) =>
      current?.map((candidate) =>
        candidate.id === updated.id ? updated : candidate,
      ),
    )
  }
  const retry = useMutation({
    mutationFn: async () => {
      const result = await graphql.mutation({
        retryWorkItem: {
          __args: { workItemId: workItem.id },
          ...workItemFields,
        },
      })
      return result.retryWorkItem
    },
    onSuccess: patchWorkItem,
  })
  const resumeDecision = useMutation({
    mutationFn: async (specWaiver?: {
      stepRunId: string
      requirementIds: string[]
    }) => {
      const result = await graphql.mutation({
        resumeWorkItem: {
          __args: {
            workItemId: workItem.id,
            ...(specWaiver ? { specWaiver } : {}),
          },
          ...workItemFields,
        },
      })
      return result.resumeWorkItem
    },
    onSuccess: patchWorkItem,
  })
  const authorizeAsCiRepair = useMutation({
    mutationFn: async () => {
      const result = await graphql.mutation({
        authorizeWorkItemAsCiRepair: {
          __args: { workItemId: workItem.id },
          ...workItemFields,
        },
      })
      return result.authorizeWorkItemAsCiRepair
    },
    onSuccess: patchWorkItem,
  })
  const reset = useMutation({
    mutationFn: async () => {
      const result = await graphql.mutation({
        resetWorkItem: {
          __args: { workItemId: workItem.id },
        },
      })
      return result.resetWorkItem
    },
    onSuccess: (deletedId) => {
      patchWorkItemsCaches(queryClient, workItem.repositoryId, (current) =>
        current?.filter((candidate) => candidate.id !== deletedId),
      )
    },
  })
  const actionsPending =
    retry.isPending ||
    resumeDecision.isPending ||
    reset.isPending ||
    authorizeAsCiRepair.isPending
  const canAuthorizeAsCiRepair = ciGateBypassActionsOffered(workItem)
  const ciRepairSourceLabel = (
    sourceAction: WorkItem["ciRepair"]["history"][number]["sourceAction"],
  ): string => {
    switch (sourceAction) {
      case "IMPLEMENT_CI_GATE_BYPASS":
        return "Implement CI Gate Bypass"
      case "AUTHORIZE_CI_GATE_BYPASS":
        return "Authorize CI Gate Bypass"
      default: {
        const _exhaustive: never = sourceAction
        return _exhaustive
      }
    }
  }
  const prNumber = workItem.pullRequestNumber
  const statusBadgeClassName = statusBadgeClassNameForStatus(status)
  const statusMessageClassName = statusMessageClassNameForStatus(status)
  const openPullRequestLabel =
    prNumber === null ? null : `Open pull request #${prNumber}`
  const isNoChangeComplete =
    workItem.origin !== "SPEC_VALIDATION" &&
    workItem.state === "COMPLETE" &&
    prNumber === null &&
    workItem.completionSummary !== null &&
    workItem.completionSummary.trim() !== ""
  // Terminal COMPLETE only: collapse every reached lane (including PR|MR), not
  // only earlier-than-focus. Do not use status === "SUCCEEDED" — that is the
  // latest step-run outcome and can appear mid-lifecycle while state is still
  // operational (repos would then hide the focus strip).
  const collapseAllReachedLanes =
    collapseEarlierLanes &&
    (status === "COMPLETE" || workItem.state === "COMPLETE")
  const focusLane =
    collapseEarlierLanes && !collapseAllReachedLanes
      ? lifecycleFocusLaneFor(workItem)
      : null
  const chipBlocks = planLifecycleChipPresentation(workItem.lifecycleLabels, {
    collapseEarlierLanes,
    focusLane,
    boardState: compact ? workItem.state : undefined,
    expandedEarlierLanes,
    collapseAllReachedLanes,
    prLaneLabel: forgeChangeRequestShort(forge),
  })
  const toggleEarlierLane = (lane: LifecyclePipelineLaneId) => {
    setExpandedEarlierLanes((current) => {
      const next = new Set(current)
      if (next.has(lane)) {
        next.delete(lane)
      } else {
        next.add(lane)
      }
      return next
    })
  }
  const renderLifecycleChip = ({
    lifecycleLabel,
    isFocusLane = false,
  }: {
    readonly lifecycleLabel: LifecycleLabelChip
    readonly isFocusLane?: boolean
  }) => {
    const displayDurationMs = liveDurationMs(
      lifecycleLabel.status === "WAITING_FOR_CI_TO_FINISH"
        ? null
        : lifecycleLabel.durationMs,
      isLiveDurationStatus(lifecycleLabel.status),
      dataUpdatedAt,
      nowMs,
    )
    const linkToPullRequest =
      !isNoChangeComplete &&
      pullRequestUrl !== null &&
      openPullRequestLabel !== null &&
      lifecycleLabel.phase === "DECIDE_PR_MERGE" &&
      lifecycleLabel.status === "NEEDS_HUMAN"
    const chipClassName = cx(
      lifecycleStepChipClassNameForStatus(lifecycleLabel.status),
      isFocusLane && lifecycleLabel.status === "RUNNING"
        ? ui.lifecycleFocusRunningChip
        : null,
    )
    // Only RUNNING chips take current-lane fill; needs-human/fail use Attention.
    const chipLane =
      lifecycleLabel.status === "RUNNING"
        ? lifecycleLaneForPhase(lifecycleLabel.phase)
        : null
    const chipStyle =
      chipLane !== null
        ? (lifecycleLaneCssVars(chipLane) as CSSProperties)
        : undefined
    const duration =
      displayDurationMs !== null ? (
        <span className="ml-1 shrink-0 opacity-90">
          · {formatDuration(displayDurationMs)}
        </span>
      ) : null
    const chipTitle =
      displayDurationMs !== null
        ? `${lifecycleLabel.label} · ${formatDuration(displayDurationMs)}`
        : lifecycleLabel.label
    return (
      <li
        key={`${lifecycleLabel.phase}-${lifecycleLabel.label}`}
        className="flex min-w-0 max-w-full"
      >
        {linkToPullRequest ? (
          <a
            className={`${chipClassName} hover:underline`}
            href={pullRequestUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`${openPullRequestLabel}: ${lifecycleLabel.label}`}
            title={chipTitle}
            style={chipStyle}
          >
            <span className="min-w-0 truncate">{lifecycleLabel.label}</span>
            {duration}
          </a>
        ) : (
          <span className={chipClassName} style={chipStyle} title={chipTitle}>
            <span className="min-w-0 truncate">{lifecycleLabel.label}</span>
            {duration}
          </span>
        )}
      </li>
    )
  }
  const renderChipList = (
    chips: readonly LifecycleLabelChip[],
    options?: {
      readonly id?: string
      readonly className?: string
      readonly ariaLabel?: string
      readonly isFocusLane?: boolean
    },
  ) => (
    <ol
      id={options?.id}
      className={
        options?.className ??
        "mt-2 mb-0 flex min-w-0 max-w-full list-none flex-wrap gap-1 p-0"
      }
      aria-label={options?.ariaLabel ?? "Lifecycle steps"}
    >
      {chips.map((lifecycleLabel) =>
        renderLifecycleChip({
          lifecycleLabel,
          isFocusLane: options?.isFocusLane,
        }),
      )}
    </ol>
  )

  return (
    <div
      className={cx(compact ? "mt-2" : ui.lifecycleInset, "min-w-0 max-w-full")}
    >
      {/*
       * Non-compact (repos): same runtime lines as kanban tickets — agent
       * backend, session id (Session usage + copy), worktree path + copy.
       * Compact kanban tickets render these above this component.
       */}
      {!compact ? (
        <div className={cx(ui.jobTicketRuntime, "mb-1")}>
          <p className={ui.jobTicketRuntimeLine}>
            {workItem.agentBackend.label}
          </p>
          <ExecutionProfileSummary profile={workItem.executionProfile} />
          {sessionId !== null ? (
            <div
              className={cx(
                ui.jobTicketRuntimeLine,
                "flex min-w-0 max-w-full items-center gap-1",
              )}
            >
              {onOpenSession !== undefined ? (
                <button
                  type="button"
                  className={cx(ui.jobTicketSession, "min-w-0 flex-1 truncate")}
                  title={sessionId}
                  onClick={() => onOpenSession(workItem.id, sessionId)}
                >
                  {sessionId}
                </button>
              ) : (
                <span className="min-w-0 flex-1 truncate" title={sessionId}>
                  {sessionId}
                </span>
              )}
              <Copy value={sessionId} showValue={false} className="shrink-0" />
            </div>
          ) : null}
          {worktreePath !== null ? (
            <Copy
              value={worktreePath}
              className="min-w-0 max-w-full"
              textClassName={ui.jobTicketRuntimeLine}
            />
          ) : null}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span
          className={cx(
            ui.jobTicketRuntimeLine,
            "uppercase",
            "tracking-[0.1em]",
          )}
        >
          {formatStartedAgo(workItem.createdAt, nowMs)}
        </span>
        <WorkItemOutcomePresentation
          state={workItem.state}
          statusLabel={workItem.statusLabel}
          statusBadgeClassName={statusBadgeClassName}
          pullRequestNumber={workItem.pullRequestNumber}
          pullRequestUrl={pullRequestUrl}
          completionSummary={workItem.completionSummary}
          isSpecValidation={workItem.origin === "SPEC_VALIDATION"}
          issueUrl={issueUrl}
          showPullRequestBadge={showPullRequestBadge}
        />
      </div>
      {workItem.lifecycleLabels.length > 0 &&
        (chipBlocks.length === 1 && chipBlocks[0]?.kind === "full-list" ? (
          renderChipList(chipBlocks[0].chips)
        ) : (
          // Summary legs share one wrap row (like archive foot); expanded
          // fine-grained chips are full-width strips beneath that row.
          <div className={ui.lifecycleLegBlocks}>
            <div className={ui.legRow}>
              {chipBlocks.map((block) => {
                if (block.kind === "earlier-lane") {
                  const chipsId = `lifecycle-lane-${workItem.id}-${block.lane}`
                  const durationLabel =
                    block.durationMs === null
                      ? null
                      : formatDuration(block.durationMs)
                  const summaryStyle = lifecycleLaneCssVars(
                    block.lane,
                  ) as CSSProperties
                  return (
                    <button
                      key={block.lane}
                      type="button"
                      className={ui.legSummary}
                      style={summaryStyle}
                      aria-expanded={block.expanded}
                      aria-controls={block.expanded ? chipsId : undefined}
                      onClick={() => toggleEarlierLane(block.lane)}
                    >
                      <span aria-hidden="true">
                        {block.expanded ? "▾" : "▸"}
                      </span>
                      <span>{block.laneLabel}</span>
                      {durationLabel !== null && <span>· {durationLabel}</span>}
                    </button>
                  )
                }
                if (block.kind === "focus-lane") {
                  if (block.chips.length === 0) return null
                  return (
                    <div key="focus-lane" className="min-w-0 max-w-full">
                      {renderChipList(block.chips, {
                        className:
                          "m-0 flex min-w-0 max-w-full list-none flex-wrap gap-1 p-0",
                        ariaLabel: "Current lifecycle steps",
                        isFocusLane: true,
                      })}
                    </div>
                  )
                }
                return (
                  <div key="full-list" className="min-w-0 max-w-full">
                    {renderChipList(block.chips, {
                      className:
                        "m-0 flex min-w-0 max-w-full list-none flex-wrap gap-1 p-0",
                    })}
                  </div>
                )
              })}
            </div>
            {chipBlocks.map((block) => {
              if (block.kind !== "earlier-lane" || !block.expanded) {
                return null
              }
              const chipsId = `lifecycle-lane-${workItem.id}-${block.lane}`
              return (
                <div
                  key={`${block.lane}-expanded`}
                  className="min-w-0 max-w-full"
                >
                  {renderChipList(block.chips, {
                    id: chipsId,
                    className:
                      "m-0 flex min-w-0 max-w-full list-none flex-wrap gap-1 p-0",
                    ariaLabel: `${block.laneLabel} lifecycle steps`,
                  })}
                </div>
              )
            })}
          </div>
        ))}
      <ProviderRecoveryStatus
        recovery={
          workItem.isTerminal &&
          workItem.providerRecovery?.status === "RECOVERED"
            ? null
            : (workItem.providerRecovery ?? null)
        }
        nowMs={nowMs}
        paused={workItem.paused}
      />
      {workItem.decisionRequest != null ? (
        <div
          className={cx(
            statusMessageClassName,
            "space-y-2 break-words [&_code]:bg-black/10 [&_ol]:list-decimal [&_ol]:pl-5 [&_pre]:overflow-x-auto [&_ul]:list-disc [&_ul]:pl-5",
          )}
        >
          <Markdown skipHtml disallowedElements={["img"]}>
            {workItem.decisionRequest}
          </Markdown>
        </div>
      ) : (
        workItem.statusMessage !== null &&
        !providerRecoveryReplacesStatusMessage(
          workItem.providerRecovery,
          workItem.paused,
        ) && (
          <p
            className={cx(
              statusMessageClassName,
              workItem.origin === "SPEC_VALIDATION" &&
                "line-clamp-4 break-words",
            )}
          >
            {isStatusMessageAlarm(status) ? (
              <span className={ui.statusMessageMark} aria-hidden="true">
                ▲{" "}
              </span>
            ) : null}
            {workItem.origin === "SPEC_VALIDATION"
              ? workItem.statusMessage.split(/\n\n/)[0]
              : workItem.statusMessage}
          </p>
        )
      )}
      {workItem.ciRepair.active !== null && (
        <p className={ui.jobTicketRuntimeLine}>
          CI Gate Bypass for {workItem.ciRepair.active.incident.summary}
        </p>
      )}
      {workItem.ciRepair.history.length > 0 && (
        <ol
          className="mt-1 mb-0 list-none p-0 font-mono text-xs text-ink-2"
          aria-label="CI Gate Bypass authorization history"
        >
          {workItem.ciRepair.history.map((authorization) => (
            <li
              key={`${authorization.incident.id}-${authorization.authorizedAt}`}
            >
              {ciRepairSourceLabel(authorization.sourceAction)} ·{" "}
              {authorization.incident.summary}
              {authorization.incident.status === "RESOLVED"
                ? " (resolved)"
                : ""}
            </li>
          ))}
        </ol>
      )}
      {workItem.latestStepRunDetail !== null && (
        <CauseChainDisclosure detail={workItem.latestStepRunDetail} />
      )}
      {(canReset || canRetry || canResume || canAuthorizeAsCiRepair) && (
        <div className="mt-2 flex flex-wrap gap-2">
          {canReset && (
            <WorkItemResetButton
              pending={reset.isPending}
              disabled={actionsPending}
              onReset={() => reset.mutate()}
            />
          )}
          {canResume &&
            (workItem.specWaiverDecision ? (
              <form
                key={workItem.specWaiverDecision.stepRunId}
                className="min-w-0 max-w-full basis-full"
                onSubmit={(event) => {
                  event.preventDefault()
                  const stepRunId = workItem.specWaiverDecision?.stepRunId
                  if (!stepRunId) return
                  const ids = new FormData(event.currentTarget)
                    .getAll("waive")
                    .map(String)
                  resumeDecision.mutate(
                    ids.length ? { stepRunId, requirementIds: ids } : undefined,
                  )
                }}
              >
                <fieldset
                  className="m-0 grid min-w-0 max-w-full gap-1.5 border-0 p-0"
                  disabled={actionsPending || resumeDecision.isPending}
                >
                  <legend className="p-0 font-mono text-xs font-semibold break-words whitespace-normal text-ink">
                    Drop from this Spec (optional):
                  </legend>
                  {workItem.specWaiverDecision.requirements.map((option) => (
                    <div key={option.requirementId} className="min-w-0">
                      <label className="flex min-h-9 items-start gap-2 text-xs leading-snug text-ink">
                        <input
                          type="checkbox"
                          name="waive"
                          value={option.requirementId}
                          className="mt-0.5 shrink-0"
                        />
                        <span className="min-w-0 break-words">
                          {option.requirement}
                        </span>
                      </label>
                      {option.trackerQuote && (
                        <p className="m-0 pl-5 font-mono text-xs leading-relaxed break-words whitespace-normal text-ink-faint">
                          “{option.trackerQuote}”
                        </p>
                      )}
                    </div>
                  ))}
                  <button
                    type="submit"
                    className={`${ui.plateMini} justify-self-start`}
                  >
                    {resumeDecision.isPending
                      ? "Resuming..."
                      : "Resume validation"}
                  </button>
                </fieldset>
              </form>
            ) : (
              <button
                type="button"
                className={ui.plateMini}
                disabled={actionsPending || resumeDecision.isPending}
                onClick={() => resumeDecision.mutate()}
              >
                {resumeDecision.isPending ? "Resuming..." : "Resume"}
              </button>
            ))}
          {canRetry && (
            <button
              type="button"
              className={ui.plateMini}
              disabled={actionsPending}
              onClick={() => retry.mutate()}
            >
              {retry.isPending
                ? retriesStatusChecks
                  ? "Retrying checks..."
                  : "Retrying..."
                : retriesStatusChecks
                  ? "Retry checks"
                  : "Retry"}
            </button>
          )}
          {canAuthorizeAsCiRepair && (
            <button
              type="button"
              className={ui.plateMini}
              disabled={actionsPending}
              onClick={() => authorizeAsCiRepair.mutate()}
            >
              {authorizeAsCiRepair.isPending
                ? "Authorizing..."
                : "Authorize CI Gate Bypass"}
            </button>
          )}
        </div>
      )}
      {reset.isError && (
        <Banner
          className={cx(ui.bannerCompact, "mt-1.5")}
          tone="alarm"
          tag="Error"
          role="alert"
        >
          Could not reset this job.
        </Banner>
      )}
      {authorizeAsCiRepair.isError && (
        <Banner
          className={cx(ui.bannerCompact, "mt-1.5")}
          tone="alarm"
          tag="Error"
          role="alert"
        >
          Could not authorize this Work Item as CI Gate Bypass.
        </Banner>
      )}
      {retry.isError && (
        <Banner
          className={cx(ui.bannerCompact, "mt-1.5")}
          tone="alarm"
          tag="Error"
          role="alert"
        >
          {retriesStatusChecks
            ? "Could not retry these checks."
            : "Could not retry this job."}
        </Banner>
      )}
    </div>
  )
}

function RepositoryIssuesSkeleton() {
  return (
    <div
      className="grid gap-2"
      role="status"
      aria-label="Loading issues"
      aria-busy="true"
    >
      <span className={cx(ui.skeleton, "h-4", "w-[85%]")} />
      <span className={cx(ui.skeleton, "h-4", "w-[65%]")} />
    </div>
  )
}

export function RepositoryCardsSkeleton() {
  return (
    <section
      className={ui.repoCards}
      aria-label="Loading repositories"
      aria-busy="true"
    >
      {[0, 1].map((item) => (
        <div className={ui.repoCardSkeleton} key={item}>
          <RepoCardRail />
          <div className={ui.repoCardSkeletonInner}>
            <span className={cx(ui.skeleton, "h-[0.85rem]", "w-[35%]")} />
            <span className={cx(ui.skeleton, "h-[1.6rem]", "w-[65%]")} />
            <span className={cx(ui.skeleton, "h-[0.85rem]", "w-[90%]")} />
          </div>
        </div>
      ))}
    </section>
  )
}

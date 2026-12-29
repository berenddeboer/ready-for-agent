import { Duration, Effect, Layer } from "effect"
import { DatabaseError } from "@ready-for-agent/db-service"
import {
  makeRepositoryRecord,
  stubDbServiceLayer,
} from "@ready-for-agent/db-service/test"
import { GitHubRequestError } from "@ready-for-agent/github-service"
import { IssueReconciler } from "@ready-for-agent/issue-reconciler"
import {
  WorkItemLifecycle,
  stubAzureDevOpsServiceLayer,
  stubGitHubServiceLayer,
  stubGitLabServiceLayer,
} from "@ready-for-agent/work-item-lifecycle"
import { refreshLoadedRepository } from "../src/server/repository-refresh.js"
import { describe, expect, it } from "bun:test"

const unused = () => Effect.die("not used")

describe("refreshLoadedRepository", () => {
  it("stops competing Work Items before merge-handoff sync and blocker release", () =>
    Effect.gen(function* () {
      const repository = makeRepositoryRecord()
      const calls: string[] = []
      const observations = [
        {
          issueNumber: 42,
          identities: [{ repository: "acme/widgets", number: 1049 }],
        },
      ]

      yield* refreshLoadedRepository({
        repository,
        githubOperationOrigin: "operator",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            stubDbServiceLayer({
              listRepositories: Effect.succeed([repository]),
              notifyIssuesChanged: (repositoryId) =>
                Effect.sync(() => {
                  calls.push(`notify:${repositoryId}`)
                }),
            }),
            stubGitHubServiceLayer(),
            stubGitLabServiceLayer(),
            stubAzureDevOpsServiceLayer(),
            Layer.succeed(IssueReconciler, {
              reconcile: () =>
                Effect.sync(() => {
                  calls.push("reconcile")
                  return {
                    fetched: 1,
                    inserted: 0,
                    updated: 0,
                    deleted: 1,
                    unchanged: 0,
                    competingObservations: observations,
                  }
                }),
            }),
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
              unfinishedCiRepairWorkItem: unused,
              startCiRepair: unused,
              considerAutomaticCiRepair: () => Effect.succeed(null),
              considerSpecValidation: unused,
              authorizeAsCiRepair: unused,
              implementWith: unused,
              updateWorkItemExecutionProfile: unused,
              implementLocally: unused,
              implementRemotely: unused,
              remoteUsage: unused,
              remoteStatistics: unused,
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
              listKanbanWorkItems: () => Effect.succeed([]),
              listCompletedWorkItems: unused,
              ownsSessionId: () => Effect.succeed(false),
              findWorkItemBySessionId: unused,
              countCommittedPullRequests: unused,
              timingHistory: unused,
              continueAfterHumanPrOutcome: unused,
              stopForCompetingIssueClosingPullRequests: (
                repositoryId,
                received,
              ) =>
                Effect.sync(() => {
                  calls.push(
                    `stop:${repositoryId}:${received[0]?.identities[0]?.number}`,
                  )
                  return 1
                }),
              completeParkedAttentionWhenIssueNoLongerRelevant: (
                repositoryId,
              ) =>
                Effect.sync(() => {
                  calls.push(`completeParked:${repositoryId}`)
                  return 0
                }),
              releaseWaitingForBlockers: (repositoryId) =>
                Effect.sync(() => {
                  calls.push(`release:${repositoryId}`)
                  return 0
                }),
              releaseWaitingForCiRepair: () => Effect.succeed(0),
            }),
          ),
        ),
      )

      expect(calls).toEqual([
        "reconcile",
        `stop:${repository.id}:1049`,
        `completeParked:${repository.id}`,
        `release:${repository.id}`,
        `notify:${repository.id}`,
      ])
    }).pipe(Effect.runPromise))

  const idleLifecycle = {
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
    unfinishedCiRepairWorkItem: unused,
    startCiRepair: unused,
    considerAutomaticCiRepair: () => Effect.succeed(null),
    considerSpecValidation: unused,
    authorizeAsCiRepair: unused,
    implementWith: unused,
    updateWorkItemExecutionProfile: unused,
    implementLocally: unused,
    implementRemotely: unused,
    remoteUsage: unused,
    remoteStatistics: unused,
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
    listKanbanWorkItems: () => Effect.succeed([]),
    listCompletedWorkItems: unused,
    ownsSessionId: () => Effect.succeed(false),
    findWorkItemBySessionId: unused,
    countCommittedPullRequests: unused,
    timingHistory: unused,
    continueAfterHumanPrOutcome: unused,
    stopForCompetingIssueClosingPullRequests: () => Effect.succeed(0),
    completeParkedAttentionWhenIssueNoLongerRelevant: () => Effect.succeed(0),
    releaseWaitingForBlockers: () => Effect.succeed(0),
    releaseWaitingForCiRepair: () => Effect.succeed(0),
  }

  it("passes observed Specs and their original tracker to validation admission", () =>
    Effect.gen(function* () {
      const repository = makeRepositoryRecord()
      const spec = {
        nativeId: "42",
        displayId: "42",
        url: "https://github.com/acme/widgets/issues/42",
        readiness: "all-descendants-closed" as const,
        descendants: [{ nativeId: "child", closureReason: null }] as const,
      }
      const candidates: unknown[] = []
      yield* refreshLoadedRepository({
        repository,
        githubOperationOrigin: "polling",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            stubDbServiceLayer({
              listRepositories: Effect.succeed([repository]),
            }),
            stubGitHubServiceLayer(),
            stubGitLabServiceLayer(),
            stubAzureDevOpsServiceLayer(),
            Layer.succeed(IssueReconciler, {
              reconcile: () =>
                Effect.succeed({
                  fetched: 0,
                  inserted: 0,
                  updated: 0,
                  deleted: 0,
                  unchanged: 0,
                  competingObservations: [],
                  githubSpecObservations: [spec],
                }),
            }),
            Layer.succeed(WorkItemLifecycle, {
              ...idleLifecycle,
              considerSpecValidation: (loaded, observation) =>
                Effect.sync(() => {
                  candidates.push([loaded.id, observation])
                }),
            }),
          ),
        ),
      )
      expect(candidates).toEqual([
        [repository.id, { ...spec, tracker: "github" }],
      ])
    }).pipe(Effect.runPromise))

  it("observes CI even when Issue reconciliation fails", () =>
    Effect.gen(function* () {
      const repository = makeRepositoryRecord({ paused: true })
      const calls: string[] = []
      const result = yield* refreshLoadedRepository({
        repository,
        githubOperationOrigin: "polling",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            stubDbServiceLayer({
              listCiGateDefinitions: () => Effect.succeed([]),
              commitCiGateSnapshot: () =>
                Effect.sync(() => {
                  calls.push("ci")
                }),
              notifyIssuesChanged: () =>
                Effect.sync(() => {
                  calls.push("issues")
                }),
            }),
            stubGitHubServiceLayer(),
            stubGitLabServiceLayer(),
            stubAzureDevOpsServiceLayer(),
            Layer.succeed(IssueReconciler, {
              reconcile: () =>
                Effect.fail(
                  new DatabaseError({ message: "reconciliation failed" }),
                ),
            }),
            Layer.succeed(WorkItemLifecycle, idleLifecycle),
          ),
        ),
        Effect.result,
      )
      expect(calls).toEqual(["ci"])
      expect(result._tag).toBe("Failure")
    }).pipe(Effect.runPromise))

  it("persists Issue reconciliation even when CI observation fails", () =>
    Effect.gen(function* () {
      const repository = makeRepositoryRecord({ paused: true })
      const calls: string[] = []
      const result = yield* refreshLoadedRepository({
        repository,
        githubOperationOrigin: "operator",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            stubDbServiceLayer({
              listRepositories: Effect.succeed([repository]),
              listCiGateDefinitions: () =>
                Effect.succeed([
                  {
                    identity: "161335",
                    displayLabel: "CI",
                    kind: "workflow",
                    diagnosticMetadata: null,
                  },
                ]),
              loadCiGateSnapshot: () =>
                Effect.succeed({
                  state: null,
                  observations: [],
                  activeIncident: null,
                  latestResolvedIncident: null,
                }),
              commitCiGateSnapshot: () =>
                Effect.sync(() => {
                  calls.push("ci")
                }),
              notifyIssuesChanged: () =>
                Effect.sync(() => {
                  calls.push("issues")
                }),
            }),
            stubGitHubServiceLayer({
              observeCiGate: () =>
                Effect.fail(
                  new GitHubRequestError({
                    message: "Actions read required",
                    statusCode: 403,
                    retryable: false,
                  }),
                ),
            }),
            stubGitLabServiceLayer(),
            stubAzureDevOpsServiceLayer(),
            Layer.succeed(IssueReconciler, {
              reconcile: () =>
                Effect.sync(() => {
                  calls.push("reconcile")
                  return {
                    fetched: 0,
                    inserted: 0,
                    updated: 0,
                    deleted: 0,
                    unchanged: 0,
                    competingObservations: [],
                  }
                }),
            }),
            Layer.succeed(WorkItemLifecycle, idleLifecycle),
          ),
        ),
        Effect.result,
      )
      expect(calls).toEqual(["reconcile", "issues", "ci"])
      expect(result._tag).toBe("Success")
    }).pipe(Effect.runPromise))

  const recordingLifecycle = (considered: string[]) => ({
    ...idleLifecycle,
    considerAutomaticCiRepair: (repositoryId: string) =>
      Effect.sync(() => {
        considered.push(repositoryId)
        return null
      }),
  })

  it("considers automatic repair after CI observation succeeds", () =>
    Effect.gen(function* () {
      const repository = makeRepositoryRecord({ paused: true })
      const considered: string[] = []
      const result = yield* refreshLoadedRepository({
        repository,
        githubOperationOrigin: "polling",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            stubDbServiceLayer({
              listCiGateDefinitions: () => Effect.succeed([]),
              commitCiGateSnapshot: () => Effect.void,
            }),
            stubGitHubServiceLayer(),
            stubGitLabServiceLayer(),
            stubAzureDevOpsServiceLayer(),
            Layer.succeed(IssueReconciler, {
              reconcile: () =>
                Effect.fail(
                  new DatabaseError({ message: "reconciliation failed" }),
                ),
            }),
            Layer.succeed(WorkItemLifecycle, recordingLifecycle(considered)),
          ),
        ),
        Effect.result,
      )
      expect(considered).toEqual([repository.id])
      expect(result._tag).toBe("Failure")
    }).pipe(Effect.runPromise))

  it("does not consider automatic repair when CI observation fails", () =>
    Effect.gen(function* () {
      const repository = makeRepositoryRecord({ paused: true })
      const considered: string[] = []
      const result = yield* refreshLoadedRepository({
        repository,
        githubOperationOrigin: "operator",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            stubDbServiceLayer({
              listRepositories: Effect.succeed([repository]),
              listCiGateDefinitions: () =>
                Effect.fail(new DatabaseError({ message: "ci unavailable" })),
              notifyIssuesChanged: () => Effect.void,
            }),
            stubGitHubServiceLayer(),
            stubGitLabServiceLayer(),
            stubAzureDevOpsServiceLayer(),
            Layer.succeed(IssueReconciler, {
              reconcile: () =>
                Effect.succeed({
                  fetched: 0,
                  inserted: 0,
                  updated: 0,
                  deleted: 0,
                  unchanged: 0,
                  competingObservations: [],
                }),
            }),
            Layer.succeed(WorkItemLifecycle, recordingLifecycle(considered)),
          ),
        ),
        Effect.result,
      )
      expect(considered).toEqual([])
      expect(result._tag).toBe("Failure")
    }).pipe(Effect.runPromise))
})

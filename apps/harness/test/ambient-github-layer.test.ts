import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner"
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import * as BunPath from "@effect/platform-bun/BunPath"
import { expect, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Layer, ManagedRuntime, Stream } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { TestClock } from "effect/testing"
import { RepositoryId } from "@ready-for-agent/db-service"
import {
  makeRepositoryRecord,
  stubDbServiceLayer,
} from "@ready-for-agent/db-service/test"
import {
  GitHubRepositoryUnavailableError,
  GitHubRequestError,
  GitHubService,
  type GitHubServiceShape,
} from "@ready-for-agent/github-service"
import { QueueService, makeJobId } from "@ready-for-agent/queue-service"
import { stubQueueService } from "@ready-for-agent/queue-service/test"
import { ambientGitHubLayer as makeAmbientGitHubLayer } from "../src/server/ambient-github-layer.js"
import { githubCredentialRecoveryLayer } from "../src/server/github-credential-recovery.js"
import {
  GitHubOperationCoordinator,
  GitHubOperationCoordinatorLive,
  makeGitHubOperationCoordinator,
} from "../src/server/github-operation-coordinator.js"
import {
  ISSUE_REFRESH_QUEUE,
  refreshAfterGitHubCredentialRecovery,
} from "../src/server/job-worker.js"

const coordinatorLayer = GitHubOperationCoordinatorLive.pipe(
  Layer.provide(stubDbServiceLayer()),
)

const ambientGitHubLayer = (
  options: Parameters<typeof makeAmbientGitHubLayer>[0],
) =>
  makeAmbientGitHubLayer(options).pipe(
    Layer.provide(coordinatorLayer),
    Layer.provide(stubDbServiceLayer()),
    Layer.provide(githubCredentialRecoveryLayer(Effect.void)),
  )

const processLayer = BunChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.merge(BunFileSystem.layer, BunPath.layer)),
)

const repository = {
  forge: "github" as const,
  forgeHost: "github.com",
  projectPath: "acme/widgets",
}

const serviceWithList = (
  listReadyIssues: GitHubServiceShape["listReadyIssues"],
): GitHubServiceShape => ({
  listReadyIssues,
  observeSpecs: () => Effect.succeed([]),
  publishSpecFollowUps: () => Effect.die("not used"),
  readSpecBaseline: () => Effect.die("not used"),
  getAuthenticatedUserLogin: () => Effect.die("not used"),
  getOpenPullRequestNumber: () => Effect.die("not used"),
  findOpenPullRequestNumber: () => Effect.die("not used"),
  closeOpenPullRequestsAndDeleteBranch: () => Effect.die("not used"),
  createDraftPullRequest: () => Effect.die("not used"),
  updateOpenDraftPullRequestCopy: () => Effect.die("not used"),
  countOpenNonDraftPullRequests: () => Effect.succeed(0),
  getPullRequestCheckStatus: () => Effect.die("not used"),
  getPrStatusCheckDiagnostics: () => Effect.die("not used"),
  observeAutomatedReviewEvidence: () =>
    Effect.succeed({
      _tag: "ambiguous" as const,
      reason: "Automated review evidence observation is not configured",
    }),
  getPullRequestLifecycleStatus: () => Effect.die("not used"),
  markPullRequestReadyForReview: () => Effect.die("not used"),
  mergePullRequest: () => Effect.die("not used"),
  rerunWorkflowRun: () => Effect.void,
  uploadUserAttachment: () => Effect.die("not used"),
  ensureIssueCompletedWithSummary: () => Effect.die("not used"),
  listCiGateCatalog: () => Effect.succeed([]),
  observeCiGate: () =>
    Effect.succeed({ defaultBranch: "main", observations: [] }),
})

const serviceWithAuthenticatedUser = (
  getAuthenticatedUserLogin: GitHubServiceShape["getAuthenticatedUserLogin"],
  listReadyIssues: GitHubServiceShape["listReadyIssues"] = () =>
    Effect.succeed([]),
): GitHubServiceShape => ({
  ...serviceWithList(listReadyIssues),
  getAuthenticatedUserLogin,
})

const controlledTokenProcess = () => {
  let complete: (token: string) => void = () => undefined
  let interruptCount = 0
  let startCount = 0
  let started: () => void = () => undefined
  const start = new Promise<void>((resolve) => {
    started = resolve
  })
  const string = () => {
    return Effect.callback<string>((resume) => {
      startCount += 1
      started()
      complete = (token) => resume(Effect.succeed(token))
      return Effect.sync(() => {
        interruptCount += 1
      })
    })
  }
  const service = ChildProcessSpawner.ChildProcessSpawner.of({
    spawn: () => Effect.never,
    exitCode: () => Effect.never,
    streamString: () => Stream.never,
    streamLines: () => Stream.never,
    lines: () => Effect.never,
    string,
  })

  return {
    complete: (token: string) => complete(token),
    interrupted: () => interruptCount,
    layer: Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, service),
    startCount: () => startCount,
    started: start,
  }
}

const listReadyIssues = Effect.gen(function* () {
  const github = yield* GitHubService
  return yield* github.listReadyIssues(repository)
})

it.effect(
  "probes a terminal ambient outage and wakes GitHub repositories on recovery",
  () =>
    Effect.gen(function* () {
      const first = makeRepositoryRecord({
        ...repository,
        id: RepositoryId.make("repo-01J00000000000000000000001"),
      })
      const second = makeRepositoryRecord({
        ...repository,
        id: RepositoryId.make("repo-01J00000000000000000000002"),
        projectPath: "acme/gadgets",
      })
      const gitlab = makeRepositoryRecord({
        id: RepositoryId.make("repo-01J00000000000000000000003"),
        forge: "gitlab",
      })
      const notifications: string[] = []
      const jobs: Array<{ queue: string; payload: unknown }> = []
      const recoveryLayer = githubCredentialRecoveryLayer(
        refreshAfterGitHubCredentialRecovery,
      ).pipe(
        Layer.provide(
          stubDbServiceLayer({
            listRepositories: Effect.succeed([first, gitlab, second]),
            notifyIssuesChanged: (id) =>
              Effect.sync(() => {
                notifications.push(id)
              }),
          }),
        ),
        Layer.provide(
          Layer.succeed(
            QueueService,
            stubQueueService({
              enqueue: (queue, payload) =>
                Effect.sync(() => {
                  jobs.push({ queue, payload })
                  return makeJobId()
                }),
            }),
          ),
        ),
      )
      const unauthorized = new GitHubRequestError({
        message: "Unauthorized",
        statusCode: 401,
      })
      let cliToken = "old"
      let workingToken = "old"
      let resolutions = 0
      const identityRequests: string[] = []
      const layer = makeAmbientGitHubLayer({
        workspaceRoot: "/workspace",
        resolveToken: async () => {
          resolutions += 1
          return cliToken
        },
        makeService: (token) =>
          serviceWithAuthenticatedUser(
            () =>
              Effect.gen(function* () {
                identityRequests.push(token)
                if (token !== workingToken) return yield* unauthorized
                return token
              }),
            () =>
              token === workingToken
                ? Effect.succeed([])
                : Effect.fail(unauthorized),
          ),
      }).pipe(
        Layer.provide(coordinatorLayer),
        Layer.provide(stubDbServiceLayer()),
        Layer.provide(recoveryLayer),
        Layer.provide(processLayer),
      )

      yield* Effect.gen(function* () {
        const github = yield* GitHubService
        expect(yield* github.getAuthenticatedUserLogin(first)).toBe("old")
        yield* TestClock.adjust("10 minutes")
        expect(identityRequests).toEqual(["old"])
        expect(resolutions).toBe(1)

        workingToken = "new"
        expect(yield* Effect.flip(github.listReadyIssues(first))).toBe(
          unauthorized,
        )
        expect(yield* Effect.flip(github.listReadyIssues(second))).toBe(
          unauthorized,
        )
        yield* TestClock.adjust("119 seconds")
        expect(identityRequests).toEqual(["old"])
        yield* TestClock.adjust("1 second")
        expect(identityRequests).toEqual(["old", "old"])
        expect(jobs).toEqual([])
        expect(notifications).toEqual([])

        cliToken = "new"
        yield* TestClock.adjust("2 minutes")
        expect(identityRequests).toEqual(["old", "old", "new"])
        expect(jobs).toEqual(
          [first, second].map(({ id }) => ({
            queue: ISSUE_REFRESH_QUEUE,
            payload: { _tag: "refresh-repository", repositoryId: id },
          })),
        )
        expect(notifications).toEqual([first.id, second.id])

        const resolutionsAfterProbe = resolutions
        expect(yield* github.getAuthenticatedUserLogin(first)).toBe("new")
        // Neither the old token nor the successful probe result is cached.
        expect(resolutions).toBe(resolutionsAfterProbe + 1)
        expect(identityRequests).toEqual(["old", "old", "new", "new"])
        yield* TestClock.adjust("10 minutes")
        expect(resolutions).toBe(resolutionsAfterProbe + 1)
        expect(notifications).toEqual([first.id, second.id])
      }).pipe(Effect.provide(layer))
    }),
)

it.effect("recovers when the GitHub CLI initially has no token", () =>
  Effect.gen(function* () {
    let token: string | undefined
    let recoveries = 0
    const checkedTokens: string[] = []
    const layer = makeAmbientGitHubLayer({
      workspaceRoot: "/workspace",
      resolveToken: async () => {
        if (token === undefined) throw new Error("No CLI credential")
        return token
      },
      makeService: (token) =>
        serviceWithAuthenticatedUser(() =>
          Effect.sync(() => {
            checkedTokens.push(token)
            return "operator"
          }),
        ),
    }).pipe(
      Layer.provide(coordinatorLayer),
      Layer.provide(stubDbServiceLayer()),
      Layer.provide(
        githubCredentialRecoveryLayer(
          Effect.sync(() => {
            recoveries += 1
          }),
        ),
      ),
      Layer.provide(processLayer),
    )

    yield* Effect.gen(function* () {
      const failure = yield* Effect.flip(listReadyIssues)
      expect(failure.message).toBe(
        "Failed to resolve GitHub CLI authentication",
      )
      expect(checkedTokens).toEqual([])

      token = "new-token"
      yield* TestClock.adjust("2 minutes")
      expect(checkedTokens).toEqual(["new-token"])
      expect(recoveries).toBe(1)
    }).pipe(Effect.provide(layer))
  }),
)

it.effect("ambient GitHub authentication is resolved once", () =>
  Effect.gen(function* () {
    let resolutions = 0
    const tokens: string[] = []
    const layer = ambientGitHubLayer({
      workspaceRoot: "/workspace",
      resolveToken: async () => {
        resolutions += 1
        return "cached-token"
      },
      makeService: (token) => {
        tokens.push(token)
        return serviceWithList(() => Effect.succeed([]))
      },
    })

    yield* Effect.gen(function* () {
      const github = yield* GitHubService
      yield* github.listReadyIssues({
        forge: "github",
        forgeHost: "github.com",
        projectPath: "acme/one",
      })
      yield* github.listReadyIssues({
        forge: "github",
        forgeHost: "github.com",
        projectPath: "acme/two",
      })
    }).pipe(Effect.provide(layer.pipe(Layer.provide(processLayer))))

    expect(resolutions).toBe(1)
    expect(tokens).toEqual(["cached-token", "cached-token"])
  }),
)

it.effect(
  "caches ambient authenticated logins per Repository credential path",
  () =>
    Effect.gen(function* () {
      let identityLookups = 0
      const layer = ambientGitHubLayer({
        workspaceRoot: "/workspace",
        resolveToken: async () => "cached-token",
        makeService: () =>
          serviceWithAuthenticatedUser(({ projectPath }) =>
            Effect.sync(() => {
              identityLookups += 1
              return projectPath
            }),
          ),
      })

      yield* Effect.gen(function* () {
        const github = yield* GitHubService
        expect(yield* github.getAuthenticatedUserLogin(repository)).toBe(
          "acme/widgets",
        )
        expect(
          yield* github.getAuthenticatedUserLogin({
            ...repository,
            projectPath: "acme/gadgets",
          }),
        ).toBe("acme/gadgets")
        expect(yield* github.getAuthenticatedUserLogin(repository)).toBe(
          "acme/widgets",
        )
      }).pipe(Effect.provide(layer.pipe(Layer.provide(processLayer))))

      expect(identityLookups).toBe(2)
    }),
)

it.effect("shares concurrent ambient authenticated identity lookups", () =>
  Effect.gen(function* () {
    const identityStarted = yield* Deferred.make<void>()
    const releaseIdentity = yield* Deferred.make<void>()
    let identityLookups = 0
    const layer = ambientGitHubLayer({
      workspaceRoot: "/workspace",
      resolveToken: async () => "cached-token",
      makeService: () =>
        serviceWithAuthenticatedUser(() =>
          Effect.gen(function* () {
            identityLookups += 1
            yield* Deferred.succeed(identityStarted, undefined)
            yield* Deferred.await(releaseIdentity)
            return "operator"
          }),
        ),
    })

    yield* Effect.gen(function* () {
      const github = yield* GitHubService
      const first = yield* github
        .getAuthenticatedUserLogin(repository)
        .pipe(Effect.forkChild)
      const second = yield* github
        .getAuthenticatedUserLogin(repository)
        .pipe(Effect.forkChild)
      yield* Deferred.await(identityStarted)
      expect(identityLookups).toBe(1)
      yield* Deferred.succeed(releaseIdentity, undefined)
      expect(yield* Fiber.join(first)).toBe("operator")
      expect(yield* Fiber.join(second)).toBe("operator")
    }).pipe(Effect.provide(layer.pipe(Layer.provide(processLayer))))
  }),
)

it.effect(
  "overlapping authoritative and observation counts share only the pending ambient request",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let calls = 0
      const layer = ambientGitHubLayer({
        workspaceRoot: "/workspace",
        resolveToken: async () => "token",
        makeService: () => ({
          ...serviceWithList(() => Effect.succeed([])),
          countOpenNonDraftPullRequests: () =>
            Effect.gen(function* () {
              calls++
              yield* Deferred.succeed(started, undefined)
              yield* Deferred.await(release)
              return calls
            }),
        }),
      })
      yield* Effect.gen(function* () {
        const github = yield* GitHubService
        const first = yield* github
          .countOpenNonDraftPullRequests(repository)
          .pipe(Effect.forkChild)
        yield* Deferred.await(started)
        const second = yield* github
          .countOpenNonDraftPullRequests(repository)
          .pipe(Effect.forkChild)
        yield* Effect.yieldNow
        const cancelled = yield* github
          .countOpenNonDraftPullRequests(repository)
          .pipe(Effect.forkChild)
        yield* Effect.yieldNow
        yield* Fiber.interrupt(cancelled)
        // Removing the Repository must leave existing authoritative readers alive.
        github.resetPullRequestCount?.(repository)
        yield* Deferred.succeed(release, undefined)
        expect(yield* Fiber.join(first)).toBe(1)
        expect(yield* Fiber.join(second)).toBe(1)
        expect(calls).toBe(1)
        expect(yield* github.countOpenNonDraftPullRequests(repository)).toBe(2)
      }).pipe(Effect.provide(layer.pipe(Layer.provide(processLayer))))
    }),
)

for (const interrupted of [true, false]) {
  it.effect(
    interrupted
      ? "a later ambient acquisition detects a changed token after failed reauthentication"
      : "a queued count adopts another operation's refreshed ambient token",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        let attempts = 0
        const layer = ambientGitHubLayer({
          workspaceRoot: "/workspace",
          resolveToken: async () => {
            attempts++
            if (attempts === 1) return "old"
            if (interrupted && attempts === 2) throw new Error("logged out")
            return "new"
          },
          makeService: (token) => ({
            ...serviceWithList(() =>
              token === "new"
                ? Effect.succeed([])
                : Effect.gen(function* () {
                    yield* Deferred.succeed(started, undefined)
                    yield* Deferred.await(release)
                    return yield* new GitHubRequestError({
                      message: "Unauthorized",
                      statusCode: 401,
                    })
                  }),
            ),
            countOpenNonDraftPullRequests: () =>
              Effect.succeed(token === "old" ? 7 : 2),
          }),
        })
        yield* Effect.gen(function* () {
          const github = yield* GitHubService
          expect(yield* github.countOpenNonDraftPullRequests(repository)).toBe(
            7,
          )
          const before = github.pullRequestCountGeneration?.(repository)
          const active = yield* github
            .listReadyIssues({ ...repository, projectPath: "acme/other" })
            .pipe(Effect.exit, Effect.forkChild)
          yield* Deferred.await(started)
          const count = yield* github
            .countOpenNonDraftPullRequests(repository)
            .pipe(Effect.forkChild)
          yield* Effect.yieldNow
          yield* Deferred.succeed(release, undefined)
          expect((yield* Fiber.join(active))._tag).toBe(
            interrupted ? "Failure" : "Success",
          )
          expect(yield* Fiber.join(count)).toBe(2)
          const after = github.pullRequestCountGeneration?.(repository)
          expect(after).not.toBe(before)
        }).pipe(Effect.provide(layer.pipe(Layer.provide(processLayer))))
      }),
  )
}

it.effect(
  "a failed probe still retires a replaced ambient token and its count",
  () =>
    Effect.gen(function* () {
      let token = "old"
      const unauthorized = new GitHubRequestError({
        message: "Unauthorized",
        statusCode: 401,
      })
      const probes: string[] = []
      const layer = ambientGitHubLayer({
        workspaceRoot: "/workspace",
        resolveToken: async () => token,
        makeService: (value) => ({
          ...serviceWithAuthenticatedUser(
            () => {
              probes.push(value)
              return Effect.fail(unauthorized)
            },
            () => Effect.fail(unauthorized),
          ),
          countOpenNonDraftPullRequests: () =>
            Effect.succeed(value === "old" ? 7 : 2),
        }),
      })
      yield* Effect.gen(function* () {
        const github = yield* GitHubService
        expect(yield* github.countOpenNonDraftPullRequests(repository)).toBe(7)
        const before = github.pullRequestCountGeneration?.(repository)
        yield* Effect.flip(github.listReadyIssues(repository))
        token = "new"
        yield* TestClock.adjust("2 minutes")
        expect(probes).toEqual(["new"])
        expect(github.pullRequestCountGeneration?.(repository)).not.toBe(before)
        expect(yield* github.countOpenNonDraftPullRequests(repository)).toBe(2)
      }).pipe(Effect.provide(layer.pipe(Layer.provide(processLayer))))
    }),
)

it.effect(
  "same-token recovery preserves the count until the token changes",
  () =>
    Effect.gen(function* () {
      let healthy = false
      let resolutions = 0
      const unauthorized = new GitHubRequestError({
        message: "Unauthorized",
        statusCode: 401,
      })
      const layer = ambientGitHubLayer({
        workspaceRoot: "/workspace",
        resolveToken: async () => (++resolutions <= 4 ? "same" : "replacement"),
        makeService: (token) => ({
          ...serviceWithAuthenticatedUser(
            () =>
              healthy ? Effect.succeed("operator") : Effect.fail(unauthorized),
            () => Effect.fail(unauthorized),
          ),
          countOpenNonDraftPullRequests: () =>
            token === "replacement"
              ? Effect.succeed(7)
              : Effect.fail(unauthorized),
        }),
      })
      yield* Effect.gen(function* () {
        const github = yield* GitHubService
        const before = github.pullRequestCountGeneration?.(repository)
        yield* Effect.flip(github.listReadyIssues(repository))
        healthy = true
        yield* TestClock.adjust("2 minutes")
        expect(resolutions).toBe(3)
        expect(github.pullRequestCountGeneration?.(repository)).toBe(before)
        expect(yield* github.countOpenNonDraftPullRequests(repository)).toBe(7)
        expect(github.pullRequestCountGeneration?.(repository)).not.toBe(before)
      }).pipe(Effect.provide(layer.pipe(Layer.provide(processLayer))))
    }),
)

it.effect(
  "ambient authentication refresh invalidates cached logins for every Repository",
  () =>
    Effect.gen(function* () {
      const tokens = ["expired-token", "fresh-token"]
      let tokenIndex = 0
      const layer = ambientGitHubLayer({
        workspaceRoot: "/workspace",
        resolveToken: async () => tokens[tokenIndex++]!,
        makeService: (token) =>
          serviceWithAuthenticatedUser(
            () => Effect.succeed(token === "expired-token" ? "old" : "new"),
            () =>
              token === "expired-token"
                ? Effect.fail(
                    new GitHubRequestError({
                      message: "Unauthorized",
                      statusCode: 401,
                    }),
                  )
                : Effect.succeed([]),
          ),
      })

      yield* Effect.gen(function* () {
        const github = yield* GitHubService
        expect(yield* github.getAuthenticatedUserLogin(repository)).toBe("old")
        const otherRepository = {
          ...repository,
          projectPath: "acme/gadgets",
        }
        expect(yield* github.getAuthenticatedUserLogin(otherRepository)).toBe(
          "old",
        )
        const before = github.pullRequestCountGeneration?.(repository)
        expect(yield* github.listReadyIssues(otherRepository)).toEqual([])
        expect(github.pullRequestCountGeneration?.(repository)).not.toBe(before)
        expect(yield* github.getAuthenticatedUserLogin(repository)).toBe("new")
      }).pipe(Effect.provide(layer.pipe(Layer.provide(processLayer))))

      expect(tokenIndex).toBe(2)
    }),
)

it.effect("runs remote cleanup through the ambient coordinator operation", () =>
  Effect.gen(function* () {
    const cleanups: string[] = []
    const layer = ambientGitHubLayer({
      workspaceRoot: "/workspace",
      resolveToken: async () => "ambient-token",
      makeService: () => ({
        ...serviceWithList(() => Effect.succeed([])),
        closeOpenPullRequestsAndDeleteBranch: (_repository, headRefName) =>
          Effect.sync(() => {
            cleanups.push(headRefName)
          }),
      }),
    })

    yield* Effect.gen(function* () {
      const github = yield* GitHubService
      yield* github.closeOpenPullRequestsAndDeleteBranch(
        repository,
        "rfa/issue-881",
      )
    }).pipe(Effect.provide(layer.pipe(Layer.provide(processLayer))))

    expect(cleanups).toEqual(["rfa/issue-881"])
  }),
)

it.effect(
  "ambient GitHub authentication refreshes once after repository-unavailable when the token changes",
  () =>
    Effect.gen(function* () {
      const resolvedTokens = ["wrong-account-token", "right-account-token"]
      let resolutions = 0
      const usedTokens: string[] = []
      const layer = ambientGitHubLayer({
        workspaceRoot: "/workspace",
        resolveToken: async () => resolvedTokens[resolutions++]!,
        makeService: (token) => {
          usedTokens.push(token)
          return serviceWithList(() =>
            token === "wrong-account-token"
              ? Effect.fail(new GitHubRepositoryUnavailableError(repository))
              : Effect.succeed([]),
          )
        },
      })

      const issues = yield* Effect.gen(function* () {
        const github = yield* GitHubService
        return yield* github.listReadyIssues(repository)
      }).pipe(Effect.provide(layer.pipe(Layer.provide(processLayer))))

      expect(issues).toEqual([])
      expect(resolutions).toBe(2)
      expect(usedTokens).toEqual(["wrong-account-token", "right-account-token"])
    }),
)

it.effect(
  "a genuinely missing repository does not cause unbounded token re-resolution",
  () =>
    Effect.gen(function* () {
      let resolutions = 0
      let operations = 0
      const layer = ambientGitHubLayer({
        workspaceRoot: "/workspace",
        resolveToken: async () => {
          resolutions += 1
          return "same-account-token"
        },
        makeService: () =>
          serviceWithList(() => {
            operations += 1
            return Effect.fail(new GitHubRepositoryUnavailableError(repository))
          }),
      })

      const exit = yield* Effect.gen(function* () {
        const github = yield* GitHubService
        return yield* Effect.exit(github.listReadyIssues(repository))
      }).pipe(Effect.provide(layer.pipe(Layer.provide(processLayer))))

      expect(exit._tag).toBe("Failure")
      expect(resolutions).toBe(2)
      expect(operations).toBe(1)
    }),
)

it.effect("ambient GitHub authentication refreshes once after a 401", () =>
  Effect.gen(function* () {
    const resolvedTokens = ["expired-token", "fresh-token"]
    let resolutions = 0
    const layer = ambientGitHubLayer({
      workspaceRoot: "/workspace",
      resolveToken: async () => resolvedTokens[resolutions++]!,
      makeService: (token) =>
        serviceWithList(() =>
          token === "expired-token"
            ? Effect.fail(
                new GitHubRequestError({
                  message: "Unauthorized",
                  statusCode: 401,
                }),
              )
            : Effect.succeed([]),
        ),
    })

    yield* Effect.gen(function* () {
      const github = yield* GitHubService
      yield* github.listReadyIssues({
        forge: "github",
        forgeHost: "github.com",
        projectPath: "acme/widgets",
      })
      yield* TestClock.adjust("2 minutes")
    }).pipe(Effect.provide(layer.pipe(Layer.provide(processLayer))))

    expect(resolutions).toBe(2)
  }),
)

it("application scope interrupts in-flight ambient authentication", async () => {
  const process = controlledTokenProcess()
  const runtime = ManagedRuntime.make(
    ambientGitHubLayer({
      workspaceRoot: "/workspace",
      makeService: () => serviceWithList(() => Effect.succeed([])),
    }).pipe(Layer.provide(process.layer)),
  )
  await runtime.context()
  const pending = runtime.runPromise(listReadyIssues).catch(() => undefined)

  await process.started
  try {
    await runtime.dispose()
    await pending
    expect(process.interrupted()).toBe(1)
  } finally {
    process.complete("late-token")
  }
})

for (const retry of [false, true])
  it(`cancelling the only count during token acquisition releases the GitHub permit (retry: ${retry})`, async () => {
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<string>()
    let resolutions = 0
    const coordinator = makeGitHubOperationCoordinator()
    let calls = 0
    const runtime = ManagedRuntime.make(
      makeAmbientGitHubLayer({
        workspaceRoot: "/workspace",
        resolveToken: async () => {
          if (retry && resolutions++ === 0) return "expired"
          started.resolve()
          return held.promise
        },
        makeService: (token) => ({
          ...serviceWithList(() => Effect.succeed([])),
          countOpenNonDraftPullRequests: () =>
            token === "expired"
              ? Effect.fail(
                  new GitHubRequestError({
                    message: "Unauthorized",
                    statusCode: 401,
                  }),
                )
              : Effect.sync(() => ++calls),
        }),
      }).pipe(
        Layer.provide(Layer.succeed(GitHubOperationCoordinator, coordinator)),
        Layer.provide(stubDbServiceLayer()),
        Layer.provide(githubCredentialRecoveryLayer(Effect.void)),
        Layer.provide(processLayer),
      ),
    )
    const controller = new AbortController()
    const count = runtime.runPromiseExit(
      Effect.gen(function* () {
        const github = yield* GitHubService
        return yield* github.countOpenNonDraftPullRequests(repository)
      }),
      { signal: controller.signal },
    )
    await started.promise
    let admitted = false
    const operator = runtime.runPromise(
      coordinator.execute({
        origin: "operator",
        operation: Effect.sync(() => {
          admitted = true
        }),
      }),
    )
    controller.abort()
    await count
    const beforeToken = admitted
    held.resolve("shared-token")
    try {
      await operator
      expect(beforeToken).toBe(true)
      expect(calls).toBe(0)
    } finally {
      await runtime.dispose()
    }
  })

it("canceling the first requester keeps shared authentication alive", async () => {
  // Cache.get is forked into the layer scope: canceling one requester only
  // drops its Fiber.join, while the shared lookup continues for joiners.
  const process = controlledTokenProcess()
  const runtime = ManagedRuntime.make(
    ambientGitHubLayer({
      workspaceRoot: "/workspace",
      makeService: () => serviceWithList(() => Effect.succeed([])),
    }).pipe(Layer.provide(process.layer)),
  )
  await runtime.context()
  const controller = new AbortController()
  const first = runtime
    .runPromise(listReadyIssues, { signal: controller.signal })
    .catch(() => undefined)

  await process.started
  controller.abort()
  const second = runtime.runPromise(listReadyIssues)
  process.complete("shared-token")

  try {
    expect(await second).toEqual([])
    await first
    expect(process.startCount()).toBe(1)
    expect(process.interrupted()).toBe(0)
  } finally {
    await runtime.dispose()
  }
})

it("concurrent joiners survive cancel of the cache owner fiber", async () => {
  const process = controlledTokenProcess()
  const runtime = ManagedRuntime.make(
    ambientGitHubLayer({
      workspaceRoot: "/workspace",
      makeService: () => serviceWithList(() => Effect.succeed([])),
    }).pipe(Layer.provide(process.layer)),
  )
  await runtime.context()
  const ownerController = new AbortController()
  const owner = runtime
    .runPromise(listReadyIssues, { signal: ownerController.signal })
    .catch(() => undefined)
  const joiner = runtime.runPromise(listReadyIssues)

  await process.started
  ownerController.abort()
  process.complete("shared-token")

  try {
    expect(await joiner).toEqual([])
    await owner
    expect(process.startCount()).toBe(1)
    expect(process.interrupted()).toBe(0)
  } finally {
    await runtime.dispose()
  }
})

it("serialized ambient operations share a 401 token refresh", async () => {
  const resolvedTokens = ["expired-token", "fresh-token"]
  let resolutions = 0
  let expiredCalls = 0
  const layer = ambientGitHubLayer({
    workspaceRoot: "/workspace",
    resolveToken: async () => resolvedTokens[resolutions++]!,
    makeService: (token) =>
      serviceWithList(() => {
        if (token === "fresh-token") return Effect.succeed([])
        expiredCalls += 1
        return Effect.fail(
          new GitHubRequestError({
            message: "Unauthorized",
            statusCode: 401,
          }),
        )
      }),
  })

  await Effect.runPromise(
    Effect.gen(function* () {
      const github = yield* GitHubService
      yield* Effect.all(
        [
          github.listReadyIssues({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/one",
          }),
          github.listReadyIssues({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/two",
          }),
        ],
        { concurrency: "unbounded" },
      )
    }).pipe(Effect.provide(layer.pipe(Layer.provide(processLayer)))),
  )

  expect(expiredCalls).toBe(1)
  expect(resolutions).toBe(2)
})

it.effect("ambient GitHub authentication is not refreshed after a 403", () =>
  Effect.gen(function* () {
    let resolutions = 0
    const layer = ambientGitHubLayer({
      workspaceRoot: "/workspace",
      resolveToken: async () => {
        resolutions += 1
        return "insufficient-token"
      },
      makeService: () =>
        serviceWithList(() =>
          Effect.fail(
            new GitHubRequestError({
              message: "Forbidden",
              statusCode: 403,
            }),
          ),
        ),
    })

    const result = yield* Effect.gen(function* () {
      const github = yield* GitHubService
      const error = yield* Effect.flip(github.listReadyIssues(repository))
      yield* TestClock.adjust("2 minutes")
      return error
    }).pipe(Effect.provide(layer.pipe(Layer.provide(processLayer))))

    expect(result).toMatchObject({ statusCode: 403 })
    expect(resolutions).toBe(1)
  }),
)

it.effect(
  "failed authentication acquisition is cleared for a later retry",
  () =>
    Effect.gen(function* () {
      let resolutions = 0
      const layer = ambientGitHubLayer({
        workspaceRoot: "/workspace",
        resolveToken: async () => {
          resolutions += 1
          if (resolutions === 1) throw new Error("gh unavailable")
          return "recovered-token"
        },
        makeService: () => serviceWithList(() => Effect.succeed([])),
      })

      yield* Effect.gen(function* () {
        const github = yield* GitHubService
        const first = yield* Effect.exit(
          github.listReadyIssues({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
          }),
        )
        expect(first._tag).toBe("Failure")
        yield* github.listReadyIssues({
          forge: "github",
          forgeHost: "github.com",
          projectPath: "acme/widgets",
        })
      }).pipe(Effect.provide(layer.pipe(Layer.provide(processLayer))))

      expect(resolutions).toBe(2)
    }),
)

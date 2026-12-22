import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner"
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import * as BunPath from "@effect/platform-bun/BunPath"
import { describe, expect, it } from "@effect/vitest"
import {
  Clock,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  ManagedRuntime,
} from "effect"
import { TestClock } from "effect/testing"
import { stubDbServiceLayer } from "@ready-for-agent/db-service/test"
import {
  GITHUB_HELPER_AUTHENTICATION_EXIT_CODE,
  GITHUB_HELPER_PERMISSION_EXIT_CODE,
  GitHubRequestError,
  GitHubService,
  type GitHubServiceShape,
  GitHubThrottledError,
  INCOMPLETE_AUTOMATED_REVIEW_SIGNATURE,
  githubHelperCiRepairRejection,
  githubHelperSuccess,
  githubHelperThrottled,
  isGitHubRequestError,
  serializeGitHubHelperControl,
} from "@ready-for-agent/github-service"
import {
  KeymaxxerError,
  KeymaxxerService,
  type RunWithSecretsInput,
  sidecarKeymaxxerLayer,
  startKeymaxxerFacade,
} from "@ready-for-agent/keymaxxer-service"
import { ambientGitHubLayer } from "../src/server/ambient-github-layer.js"
import { encodeArgument } from "../src/server/forge-helper-schemas.js"
import { githubCredentialRecoveryLayer } from "../src/server/github-credential-recovery.js"
import {
  GitHubOperationCoordinator,
  GitHubOperationCoordinatorLive,
  makeGitHubOperationCoordinator,
} from "../src/server/github-operation-coordinator.js"
import { keymaxxerGitHubLayer as makeKeymaxxerGitHubLayer } from "../src/server/keymaxxer-github-layer.js"

const idleRecoveryLayer = Layer.merge(
  githubCredentialRecoveryLayer(Effect.void),
  stubDbServiceLayer(),
)
const liveCoordinatorLayer = GitHubOperationCoordinatorLive.pipe(
  Layer.provide(stubDbServiceLayer()),
)

const keymaxxerGitHubLayer = (
  options: Parameters<typeof makeKeymaxxerGitHubLayer>[0],
) =>
  makeKeymaxxerGitHubLayer(options).pipe(
    Layer.provide(liveCoordinatorLayer),
    Layer.provide(idleRecoveryLayer),
  )

const processLayer = BunChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.merge(BunFileSystem.layer, BunPath.layer)),
)

const acmeWidgets = {
  forge: "github",
  forgeHost: "github.com",
  projectPath: "acme/widgets",
} as const

const acmeGadgets = {
  forge: "github",
  forgeHost: "github.com",
  projectPath: "acme/gadgets",
} as const

const successfulHelperControl = serializeGitHubHelperControl(
  githubHelperSuccess(),
)

describe("Keymaxxer-backed GitHub layer", () => {
  it.effect(
    "probes multiple failing Keymaxxer credentials in turn and clears cached identities after rotation",
    () =>
      Effect.gen(function* () {
        const healthy = { ...acmeWidgets, projectPath: "acme/healthy" }
        const expired = new Set<string>()
        let login = "old"
        let recovered = 0
        const lookups: string[] = []
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: ({ account }) =>
            Effect.sync(() => {
              lookups.push(account)
              return account
            }),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: ({ secrets: [secret] }) =>
            Effect.succeed(
              secret !== undefined && expired.has(secret)
                ? {
                    exitCode: GITHUB_HELPER_AUTHENTICATION_EXIT_CODE,
                    stdout: "",
                    stderr: "",
                  }
                : {
                    exitCode: 0,
                    stdout: login,
                    stderr: successfulHelperControl,
                  },
            ),
        })
        const layer = makeKeymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(
          Layer.provide(keymaxxerLayer),
          Layer.provide(liveCoordinatorLayer),
          Layer.provide(stubDbServiceLayer()),
          Layer.provide(
            githubCredentialRecoveryLayer(
              Effect.sync(() => {
                recovered += 1
              }),
            ),
          ),
        )
        yield* Effect.gen(function* () {
          const github = yield* GitHubService
          expect(yield* github.getAuthenticatedUserLogin(healthy)).toBe("old")
          yield* TestClock.adjust("10 minutes")
          expect(lookups).toEqual([healthy.projectPath])

          expired.add(acmeWidgets.projectPath)
          expired.add(acmeGadgets.projectPath)
          const failure = yield* Effect.flip(
            github.listReadyIssues(acmeWidgets),
          )
          expect(failure).toMatchObject({
            statusCode: 401,
            authenticationSource: "keymaxxer",
          })
          yield* Effect.flip(github.listReadyIssues(acmeGadgets))
          yield* TestClock.adjust("2 minutes")
          expect(lookups).toEqual([
            healthy.projectPath,
            acmeWidgets.projectPath,
            acmeGadgets.projectPath,
            acmeWidgets.projectPath,
          ])
          expect(recovered).toBe(0)

          expired.delete(acmeGadgets.projectPath)
          login = "rotated"
          yield* TestClock.adjust("2 minutes")
          expect(lookups.at(-1)).toBe(acmeGadgets.projectPath)
          expect(recovered).toBe(1)
          expect(yield* github.getAuthenticatedUserLogin(healthy)).toBe(
            "rotated",
          )
          const generation = github.pullRequestCountGeneration?.(acmeWidgets)
          expired.delete(acmeWidgets.projectPath)
          yield* TestClock.adjust("2 minutes")
          expect(lookups.at(-1)).toBe(acmeWidgets.projectPath)
          expect(recovered).toBe(2)
          expect(github.pullRequestCountGeneration?.(acmeWidgets)).toBe(
            generation,
          )
          const afterRecovery = lookups.length
          yield* TestClock.adjust("10 minutes")
          expect(lookups).toHaveLength(afterRecovery)
          expect(recovered).toBe(2)
        }).pipe(Effect.provide(layer))
      }),
  )

  it.effect(
    "marks a failed credential lookup as not sent but leaves helper failures ambiguous",
    () =>
      Effect.gen(function* () {
        let lookupFails = true
        let helperCalls = 0
        const unavailable = new KeymaxxerError({
          operation: "fixture",
          message: "Keymaxxer transport error: do not forward this detail",
        })
        const credentials = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () =>
            lookupFails
              ? Effect.fail(unavailable)
              : Effect.succeed("TOKEN_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () =>
            Effect.sync(() => {
              helperCalls += 1
            }).pipe(Effect.andThen(Effect.fail(unavailable))),
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(credentials))
        const context = yield* Layer.buildWithScope(layer, yield* Effect.scope)
        const github = Context.get(context, GitHubService)
        if (github.rerunFailedJobs === undefined)
          throw new Error("Missing failed-job retry")
        const dispatch = github.rerunFailedJobs(acmeWidgets, 10)
        const beforeLaunch = yield* dispatch.pipe(Effect.flip)
        expect(beforeLaunch).toMatchObject({
          requestNotSent: true,
          message: expect.stringContaining("look up GitHub credentials"),
        })
        expect(beforeLaunch.message).not.toContain("do not forward")
        expect(helperCalls).toBe(0)

        lookupFails = false
        const atLaunch = yield* dispatch.pipe(Effect.flip)
        expect(atLaunch._tag).toBe("GitHubRequestError")
        expect(atLaunch).not.toMatchObject({ requestNotSent: true })
        expect(helperCalls).toBe(1)
      }),
  )

  it.effect(
    "surfaces GitHub Actions write rejection without forwarding remote text",
    () =>
      Effect.gen(function* () {
        const runs: RunWithSecretsInput[] = []
        const wire = serializeGitHubHelperControl(
          githubHelperCiRepairRejection(
            403,
            "Resource not accessible by personal access token: never copy this text",
          ),
        )
        const credentials = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("TOKEN_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) =>
            Effect.sync(() => {
              runs.push(input)
              return {
                exitCode: GITHUB_HELPER_PERMISSION_EXIT_CODE,
                stdout: "",
                stderr: wire,
              }
            }),
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(credentials))
        const context = yield* Layer.buildWithScope(layer, yield* Effect.scope)
        const github = Context.get(context, GitHubService)
        if (github.rerunFailedJobs === undefined)
          throw new Error("Missing failed-job retry")
        const error = yield* github
          .rerunFailedJobs(acmeWidgets, 10)
          .pipe(Effect.flip)
        expect(error).toMatchObject({
          statusCode: 403,
          message: expect.stringContaining("Actions write"),
        })
        expect(error.message).not.toContain("never copy this text")
        expect(runs).toHaveLength(1)
        expect(runs[0]?.command).toContain("rerun-failed-jobs")
      }),
  )

  it.effect(
    "caches one authenticated login per credential path and shares concurrent lookups",
    () =>
      Effect.gen(function* () {
        const identityStarted = yield* Deferred.make<void>()
        const releaseIdentity = yield* Deferred.make<void>()
        let helperCalls = 0
        let credentialLookups = 0
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () =>
            Effect.sync(() => {
              credentialLookups += 1
              return "TOKEN_WIDGETS"
            }),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () =>
            Effect.gen(function* () {
              helperCalls += 1
              yield* Deferred.succeed(identityStarted, undefined)
              yield* Deferred.await(releaseIdentity)
              return {
                exitCode: 0,
                stdout: "operator",
                stderr: successfulHelperControl,
              }
            }),
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))
        const context = yield* Layer.buildWithScope(layer, yield* Effect.scope)
        const github = Context.get(context, GitHubService)

        const first = yield* github
          .getAuthenticatedUserLogin(acmeWidgets)
          .pipe(Effect.forkChild)
        const second = yield* github
          .getAuthenticatedUserLogin(acmeWidgets)
          .pipe(Effect.forkChild)
        yield* Deferred.await(identityStarted)
        expect(helperCalls).toBe(1)
        expect(credentialLookups).toBe(1)
        yield* Deferred.succeed(releaseIdentity, undefined)
        expect(yield* Fiber.join(first)).toBe("operator")
        expect(yield* Fiber.join(second)).toBe("operator")

        expect(yield* github.getAuthenticatedUserLogin(acmeWidgets)).toBe(
          "operator",
        )
        expect(helperCalls).toBe(1)
        expect(credentialLookups).toBe(1)
      }),
  )

  it.effect(
    "refreshes the cached login when the observed Keymaxxer credential changes or disappears",
    () =>
      Effect.gen(function* () {
        let tokenName: string | null = "TOKEN_FIRST"
        const runs: RunWithSecretsInput[] = []
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed(tokenName),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) => {
            runs.push(input)
            return Effect.succeed({
              exitCode: 0,
              stdout: input.command.includes("get-authenticated-user-login")
                ? input.secrets[0] === "TOKEN_FIRST"
                  ? "first"
                  : "second"
                : "1",
              stderr: successfulHelperControl,
            })
          },
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))

        yield* Effect.gen(function* () {
          const github = yield* GitHubService
          expect(yield* github.getAuthenticatedUserLogin(acmeWidgets)).toBe(
            "first",
          )
          tokenName = "TOKEN_SECOND"
          // A local identity hit does not acquire a Keymaxxer credential.
          expect(yield* github.getAuthenticatedUserLogin(acmeWidgets)).toBe(
            "first",
          )
          // The next authenticated operation observes the changed credential
          // path and invalidates the cached identity.
          expect(
            yield* github.getOpenPullRequestNumber(acmeWidgets, "branch"),
          ).toBe(1)
          expect(yield* github.getAuthenticatedUserLogin(acmeWidgets)).toBe(
            "second",
          )
          tokenName = "TOKEN_FIRST"
          expect(
            yield* github.getOpenPullRequestNumber(acmeWidgets, "branch"),
          ).toBe(1)
          expect(yield* github.getAuthenticatedUserLogin(acmeWidgets)).toBe(
            "first",
          )
          tokenName = null
          expect(
            Exit.isFailure(
              yield* Effect.exit(
                github.getOpenPullRequestNumber(acmeWidgets, "branch"),
              ),
            ),
          ).toBe(true)
          tokenName = "TOKEN_SECOND"
          expect(yield* github.getAuthenticatedUserLogin(acmeWidgets)).toBe(
            "second",
          )
        }).pipe(Effect.provide(layer))

        expect(runs.map(({ secrets }) => secrets)).toEqual([
          ["TOKEN_FIRST"],
          ["TOKEN_SECOND"],
          ["TOKEN_SECOND"],
          ["TOKEN_FIRST"],
          ["TOKEN_FIRST"],
          ["TOKEN_SECOND"],
        ])
      }),
  )

  it.effect(
    "does not share cached logins across Keymaxxer credential paths",
    () =>
      Effect.gen(function* () {
        const tokens = new Map([
          ["acme/widgets", "TOKEN_WIDGETS"],
          ["acme/gadgets", "TOKEN_GADGETS"],
        ])
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: ({ account }) =>
            Effect.succeed(tokens.get(account) ?? null),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) =>
            Effect.succeed({
              exitCode: 0,
              stdout:
                input.secrets[0] === "TOKEN_WIDGETS" ? "widgets" : "gadgets",
              stderr: successfulHelperControl,
            }),
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))

        yield* Effect.gen(function* () {
          const github = yield* GitHubService
          expect(yield* github.getAuthenticatedUserLogin(acmeWidgets)).toBe(
            "widgets",
          )
          expect(yield* github.getAuthenticatedUserLogin(acmeGadgets)).toBe(
            "gadgets",
          )
        }).pipe(Effect.provide(layer))
      }),
  )

  it.effect(
    "does not prompt Keymaxxer when a repository token is missing",
    () =>
      Effect.gen(function* () {
        let addCalled = false
        const runs: RunWithSecretsInput[] = []
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed(null),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () =>
            Effect.sync(() => {
              addCalled = true
              return true
            }),
          runWithSecrets: (input) => {
            runs.push(input)
            return Effect.succeed({
              exitCode: 0,
              stdout: "[]",
              stderr: successfulHelperControl,
            })
          },
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))

        const exit = yield* Effect.gen(function* () {
          const github = yield* GitHubService
          return yield* Effect.exit(
            github.listReadyIssues({
              forge: "github",
              forgeHost: "github.com",
              projectPath: "foo-bar/baz",
            }),
          )
        }).pipe(Effect.provide(layer))

        expect(exit._tag).toBe("Failure")
        expect(addCalled).toBe(false)
        expect(runs).toHaveLength(0)
      }),
  )

  it.effect(
    "runs remote cleanup as one native helper without exposing a token",
    () =>
      Effect.gen(function* () {
        const runs: RunWithSecretsInput[] = []
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) => {
            runs.push(input)
            return Effect.succeed({
              exitCode: 0,
              stdout: "",
              stderr: successfulHelperControl,
            })
          },
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))

        yield* Effect.gen(function* () {
          const github = yield* GitHubService
          yield* github.closeOpenPullRequestsAndDeleteBranch(
            acmeWidgets,
            "rfa/issue-881",
          )
        }).pipe(Effect.provide(layer))

        expect(runs).toHaveLength(1)
        expect(runs[0]?.secrets).toEqual(["GITHUB_TOKEN_ACME_WIDGETS"])
        expect(runs[0]?.command).toContain(
          "close-open-pull-requests-and-delete-branch",
        )
        expect(runs[0]?.command).not.toContain("gh pr")
      }),
  )

  it.effect("selects colliding token names by Repository account", () =>
    Effect.gen(function* () {
      const runs: RunWithSecretsInput[] = []
      const tokens = new Map([
        ["foo-bar/baz", "TOKEN_FOR_FIRST_REPOSITORY"],
        ["foo/bar-baz", "TOKEN_FOR_SECOND_REPOSITORY"],
      ])
      const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
        initialize: Effect.void,
        findSecret: ({ account }) =>
          Effect.succeed(tokens.get(account) ?? null),
        findSecrets: () => Effect.die("not used"),
        hasSecret: () => Effect.die("not used"),
        addSecret: () => Effect.die("not used"),
        runWithSecrets: (input) => {
          runs.push(input)
          return Effect.succeed({
            exitCode: 0,
            stdout: "[]",
            stderr: successfulHelperControl,
          })
        },
      })
      const layer = keymaxxerGitHubLayer({ workspaceRoot: "/workspace" }).pipe(
        Layer.provide(keymaxxerLayer),
      )

      yield* Effect.gen(function* () {
        const github = yield* GitHubService
        yield* github.listReadyIssues({
          forge: "github",
          forgeHost: "github.com",
          projectPath: "foo-bar/baz",
        })
        yield* github.listReadyIssues({
          forge: "github",
          forgeHost: "github.com",
          projectPath: "foo/bar-baz",
        })
      }).pipe(Effect.provide(layer))

      expect(runs.map(({ secrets }) => secrets)).toEqual([
        ["TOKEN_FOR_FIRST_REPOSITORY"],
        ["TOKEN_FOR_SECOND_REPOSITORY"],
      ])
    }),
  )

  it.effect(
    "uses the credential path that selected the identity cache entry",
    () =>
      Effect.gen(function* () {
        const observedTokenNames = ["TOKEN_FIRST", "TOKEN_SECOND"]
        const runs: RunWithSecretsInput[] = []
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () =>
            Effect.sync(() => observedTokenNames.shift() ?? "TOKEN_SECOND"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) => {
            runs.push(input)
            return Effect.succeed({
              exitCode: 0,
              stdout: input.command.includes("list-ready-issues")
                ? "[]"
                : input.secrets[0] === "TOKEN_FIRST"
                  ? "first"
                  : "second",
              stderr: successfulHelperControl,
            })
          },
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))

        yield* Effect.gen(function* () {
          const github = yield* GitHubService
          expect(yield* github.getAuthenticatedUserLogin(acmeWidgets)).toBe(
            "first",
          )
          yield* github.listReadyIssues(acmeWidgets)
          expect(yield* github.getAuthenticatedUserLogin(acmeWidgets)).toBe(
            "second",
          )
        }).pipe(Effect.provide(layer))

        expect(runs.map(({ secrets }) => secrets)).toEqual([
          ["TOKEN_FIRST"],
          ["TOKEN_SECOND"],
          ["TOKEN_SECOND"],
        ])
      }),
  )

  it.effect(
    "keeps a cached login after a non-authentication helper failure",
    () =>
      Effect.gen(function* () {
        let identityLookups = 0
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("TOKEN_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) =>
            input.command.includes("list-ready-issues")
              ? Effect.succeed({
                  exitCode: 1,
                  stdout: "",
                  stderr: "temporary failure",
                })
              : Effect.sync(() => {
                  identityLookups += 1
                  return {
                    exitCode: 0,
                    stdout: "operator",
                    stderr: successfulHelperControl,
                  }
                }),
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))

        yield* Effect.gen(function* () {
          const github = yield* GitHubService
          expect(yield* github.getAuthenticatedUserLogin(acmeWidgets)).toBe(
            "operator",
          )
          expect(
            Exit.isFailure(
              yield* Effect.exit(github.listReadyIssues(acmeWidgets)),
            ),
          ).toBe(true)
          expect(yield* github.getAuthenticatedUserLogin(acmeWidgets)).toBe(
            "operator",
          )
        }).pipe(Effect.provide(layer))

        expect(identityLookups).toBe(1)
      }),
  )

  it.effect(
    "invalidates a cached login after an authentication helper failure",
    () =>
      Effect.gen(function* () {
        let login = "old"
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("TOKEN_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) =>
            input.command.includes("list-ready-issues")
              ? Effect.succeed({
                  exitCode: GITHUB_HELPER_AUTHENTICATION_EXIT_CODE,
                  stdout: "",
                  stderr: "HTTP 401: Bad credentials",
                })
              : Effect.succeed({
                  exitCode: 0,
                  stdout: login,
                  stderr: successfulHelperControl,
                }),
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))

        yield* Effect.gen(function* () {
          const github = yield* GitHubService
          expect(yield* github.getAuthenticatedUserLogin(acmeWidgets)).toBe(
            "old",
          )
          login = "new"
          expect(
            Exit.isFailure(
              yield* Effect.exit(github.listReadyIssues(acmeWidgets)),
            ),
          ).toBe(true)
          expect(yield* github.getAuthenticatedUserLogin(acmeWidgets)).toBe(
            "new",
          )
        }).pipe(Effect.provide(layer))
      }),
  )

  it.effect(
    "maps a helper permission exit on workflow rerun without copying helper output",
    () =>
      Effect.gen(function* () {
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("TOKEN_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () =>
            Effect.succeed({
              exitCode: GITHUB_HELPER_PERMISSION_EXIT_CODE,
              stdout: "",
              stderr:
                'Resource not accessible by personal access token\n{"message":"Resource not accessible by personal access token"}',
            }),
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))

        const error = yield* Effect.gen(function* () {
          const github = yield* GitHubService
          return yield* github
            .rerunWorkflowRun(acmeWidgets, 33232172979)
            .pipe(Effect.flip)
        }).pipe(Effect.provide(layer))

        expect(error).toBeInstanceOf(GitHubRequestError)
        expect(isGitHubRequestError(error)).toBe(true)
        if (!isGitHubRequestError(error)) {
          return
        }
        expect(error.statusCode).toBe(403)
        expect(error.retryable).toBe(false)
        expect(error.message).not.toContain(
          "Resource not accessible by personal access token",
        )
        expect(error.message).not.toContain("GitHub helper command failed")
      }),
  )

  it.effect(
    "keeps a helper authentication exit as HTTP 401, not a permission 403",
    () =>
      Effect.gen(function* () {
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("TOKEN_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () =>
            Effect.succeed({
              exitCode: GITHUB_HELPER_AUTHENTICATION_EXIT_CODE,
              stdout: "",
              stderr: "HTTP 401: Bad credentials",
            }),
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))

        const error = yield* Effect.gen(function* () {
          const github = yield* GitHubService
          return yield* github
            .rerunWorkflowRun(acmeWidgets, 33232172979)
            .pipe(Effect.flip)
        }).pipe(Effect.provide(layer))

        expect(error).toBeInstanceOf(GitHubRequestError)
        expect(isGitHubRequestError(error)).toBe(true)
        if (!isGitHubRequestError(error)) {
          return
        }
        expect(error.statusCode).toBe(401)
        expect(error.message).not.toContain("Bad credentials")
      }),
  )

  it.effect(
    "obtains the configured repository GitHub token through Keymaxxer",
    () =>
      Effect.gen(function* () {
        const runs: RunWithSecretsInput[] = []
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: ({ account }) =>
            Effect.succeed(
              account === "acme/widgets" ? "GITHUB_TOKEN_ACME_WIDGETS" : null,
            ),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) => {
            runs.push(input)
            return Effect.succeed({
              exitCode: 0,
              stdout: JSON.stringify([
                {
                  number: 7,
                  nativeId: "7",
                  displayId: "7",
                  title: "Ready issue",
                  body: "Issue body",
                  url: "https://github.com/acme/widgets/issues/7",
                  createdAt: "2026-07-07T12:00:00.000Z",
                  state: "OPEN",
                  isBacklog: true,
                  author: "octocat",
                  hierarchySupported: true,
                  closingPullRequests: [],
                  hasChildren: false,
                  parentPosition: 0,
                  parent: {
                    number: 1,
                    url: "https://github.com/acme/widgets/issues/1",
                    nativeId: "1",
                    displayId: "1",
                    state: "OPEN",
                    isReadyLabeled: true,
                  },
                  blockedBy: [
                    {
                      number: 3,
                      url: "https://github.com/acme/widgets/issues/3",
                      nativeId: "3",
                      displayId: "3",
                    },
                  ],
                },
              ]),
              stderr: successfulHelperControl,
            })
          },
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))

        const results = yield* Effect.gen(function* () {
          const github = yield* GitHubService
          return yield* Effect.all(
            [
              github.listReadyIssues({
                forge: "github",
                forgeHost: "github.com",
                projectPath: "acme/widgets",
              }),
              github.listReadyIssues({
                forge: "github",
                forgeHost: "github.com",
                projectPath: "acme/widgets",
              }),
            ],
            { concurrency: "unbounded" },
          )
        }).pipe(Effect.provide(layer))

        expect(results[0]?.[0]?.createdAt).toEqual(
          new Date("2026-07-07T12:00:00.000Z"),
        )
        expect(results[0]?.[0]?.isBacklog).toBe(true)
        expect(results[0]?.[0]?.blockedBy).toEqual([
          {
            number: 3,
            url: "https://github.com/acme/widgets/issues/3",
            nativeId: "3",
            displayId: "3",
          },
        ])
        expect(results[0]?.[0]?.parent).toEqual({
          number: 1,
          url: "https://github.com/acme/widgets/issues/1",
          nativeId: "1",
          displayId: "1",
          state: "OPEN",
          isReadyLabeled: true,
        })
        expect(runs).toHaveLength(2)
        expect(runs.map(({ secrets }) => secrets)).toEqual([
          ["GITHUB_TOKEN_ACME_WIDGETS"],
          ["GITHUB_TOKEN_ACME_WIDGETS"],
        ])
        expect(
          runs[0]?.command.startsWith(
            'GITHUB_TOKEN="$GITHUB_TOKEN_ACME_WIDGETS" ',
          ),
        ).toBe(true)
        expect(runs[0]?.command).toContain("list-ready-issues.ts")
        expect(runs[0]?.command).toMatch(
          /"--conditions" "@ready-for-agent\/source" "\/.*list-ready-issues\.ts"/,
        )
        expect(runs[0]?.command).not.toContain(
          "--ready-for-agent-internal-github-helper",
        )
        expect(runs[0]?.cwd).toBe("/workspace")
        expect(runs[0]?.command).not.toContain("Ready issue")
      }),
  )

  it.effect("observes Specs through the configured repository token", () =>
    Effect.gen(function* () {
      const observations = [
        {
          nativeId: "42",
          displayId: "42",
          url: "https://github.com/acme/widgets/issues/42",
          readiness: "all-descendants-closed",
          descendants: [{ nativeId: "child", closureReason: null }],
        },
      ]
      const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
        initialize: Effect.void,
        findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
        findSecrets: () => Effect.die("not used"),
        hasSecret: () => Effect.die("not used"),
        addSecret: () => Effect.die("not used"),
        runWithSecrets: ({ command, secrets }) => {
          expect(command).toContain("observe-specs.ts")
          expect(secrets).toEqual(["GITHUB_TOKEN_ACME_WIDGETS"])
          return Effect.succeed({
            exitCode: 0,
            stdout: JSON.stringify(observations),
            stderr: successfulHelperControl,
          })
        },
      })
      const layer = keymaxxerGitHubLayer({ workspaceRoot: "/workspace" }).pipe(
        Layer.provide(keymaxxerLayer),
      )

      const result = yield* Effect.gen(function* () {
        const github = yield* GitHubService
        return yield* github.observeSpecs({
          forge: "github",
          forgeHost: "github.com",
          projectPath: "acme/widgets",
        })
      }).pipe(Effect.provide(layer))

      expect(result).toEqual(observations)
    }),
  )

  it.effect("checks a PR branch through the configured repository token", () =>
    Effect.gen(function* () {
      const runs: RunWithSecretsInput[] = []
      const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
        initialize: Effect.void,
        findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
        findSecrets: () => Effect.die("not used"),
        hasSecret: () => Effect.die("not used"),
        addSecret: () => Effect.die("not used"),
        runWithSecrets: (input) => {
          runs.push(input)
          return Effect.succeed({
            exitCode: 0,
            stdout: JSON.stringify({
              _tag: "failed",
              mergeability: "conflicting",
              baseRefName: "develop",
              headPushedAt: null,
              headSha: null,
              createdAt: null,
              isDraft: null,
              terminalChecks: [
                {
                  externalId: "checkrun:1",
                  name: "lint",
                  outcome: "red",
                },
              ],
            }),
            stderr: successfulHelperControl,
          })
        },
      })
      const layer = keymaxxerGitHubLayer({ workspaceRoot: "/workspace" }).pipe(
        Layer.provide(keymaxxerLayer),
      )

      const status = yield* Effect.gen(function* () {
        const github = yield* GitHubService
        return yield* github.getPullRequestCheckStatus(
          {
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
          },
          "rfa/acme-widgets/42/wi-test",
          4518,
        )
      }).pipe(Effect.provide(layer))

      expect(status).toEqual({
        _tag: "failed",
        mergeability: "conflicting",
        baseRefName: "develop",
        headPushedAt: null,
        headSha: null,
        createdAt: null,
        isDraft: null,
        terminalChecks: [
          {
            externalId: "checkrun:1",
            name: "lint",
            outcome: "red",
          },
        ],
      })
      expect(runs[0]?.command).toContain(
        Buffer.from("4518").toString("base64url"),
      )
      expect(runs[0]?.command).toContain("get-pr-check-status.ts")
      expect(runs[0]?.command).toContain('"--conditions"')
      expect(runs[0]?.secrets).toEqual(["GITHUB_TOKEN_ACME_WIDGETS"])
    }),
  )

  it.effect("maps unparseable PR check-status instants to null", () =>
    Effect.gen(function* () {
      const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
        initialize: Effect.void,
        findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
        findSecrets: () => Effect.die("not used"),
        hasSecret: () => Effect.die("not used"),
        addSecret: () => Effect.die("not used"),
        runWithSecrets: () =>
          Effect.succeed({
            exitCode: 0,
            stdout: JSON.stringify({
              _tag: "succeeded",
              mergeability: "mergeable",
              baseRefName: "main",
              headPushedAt: "not-a-date",
              headSha: "abc123",
              createdAt: "garbage",
              isDraft: false,
              terminalChecks: [
                {
                  externalId: "checkrun:1",
                  name: "lint",
                  outcome: "green",
                },
              ],
            }),
            stderr: successfulHelperControl,
          }),
      })
      const layer = keymaxxerGitHubLayer({ workspaceRoot: "/workspace" }).pipe(
        Layer.provide(keymaxxerLayer),
      )

      const status = yield* Effect.gen(function* () {
        const github = yield* GitHubService
        return yield* github.getPullRequestCheckStatus(
          {
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
          },
          "rfa/acme-widgets/42/wi-test",
        )
      }).pipe(Effect.provide(layer))

      expect(status).toEqual({
        _tag: "succeeded",
        mergeability: "mergeable",
        baseRefName: "main",
        headPushedAt: null,
        headSha: "abc123",
        createdAt: null,
        isDraft: false,
        terminalChecks: [
          {
            externalId: "checkrun:1",
            name: "lint",
            outcome: "green",
          },
        ],
      })
    }),
  )

  it.effect(
    "resolves an open PR number through the configured repository token",
    () =>
      Effect.gen(function* () {
        const runs: RunWithSecretsInput[] = []
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) => {
            runs.push(input)
            return Effect.succeed({
              exitCode: 0,
              stdout: "321",
              stderr: successfulHelperControl,
            })
          },
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))

        const number = yield* Effect.gen(function* () {
          const github = yield* GitHubService
          return yield* github.getOpenPullRequestNumber(
            {
              forge: "github",
              forgeHost: "github.com",
              projectPath: "acme/widgets",
            },
            "rfa/acme-widgets/42/wi-test",
          )
        }).pipe(Effect.provide(layer))

        expect(number).toBe(321)
        expect(runs[0]?.command).toContain("get-open-pr-number.ts")
        expect(runs[0]?.command).toContain('"--conditions"')
      }),
  )

  it.effect(
    "counts open non-draft pull requests through the configured repository token",
    () =>
      Effect.gen(function* () {
        const runs: RunWithSecretsInput[] = []
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) => {
            runs.push(input)
            return Effect.succeed({
              exitCode: 0,
              stdout: "4",
              stderr: successfulHelperControl,
            })
          },
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))

        const count = yield* Effect.gen(function* () {
          const github = yield* GitHubService
          return yield* github.countOpenNonDraftPullRequests({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
          })
        }).pipe(Effect.provide(layer))

        expect(count).toBe(4)
        expect(runs[0]?.command).toContain(
          "count-open-non-draft-pull-requests.ts",
        )
        expect(runs[0]?.secrets).toEqual(["GITHUB_TOKEN_ACME_WIDGETS"])
      }),
  )

  it.effect(
    "empty stdout on exit 0 is a decode error and is not success-cached as zero",
    () =>
      Effect.gen(function* () {
        const runs: RunWithSecretsInput[] = []
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) => {
            runs.push(input)
            if (runs.length === 1) {
              return Effect.succeed({
                exitCode: 0,
                stdout: "   ",
                stderr: successfulHelperControl,
              })
            }
            return Effect.succeed({
              exitCode: 0,
              stdout: "3",
              stderr: successfulHelperControl,
            })
          },
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
          openPullRequestCountFreshnessMs: 60_000,
        }).pipe(
          Layer.provide(keymaxxerLayer),
          Layer.provideMerge(TestClock.layer()),
        )

        yield* Effect.gen(function* () {
          const github = yield* GitHubService
          const first = yield* Effect.exit(
            github.countOpenNonDraftPullRequests(acmeWidgets),
          )
          expect(Exit.isFailure(first)).toBe(true)

          // Failure TTL is zero; no clock advance needed for a retry.
          const second =
            yield* github.countOpenNonDraftPullRequests(acmeWidgets)
          expect(second).toBe(3)
        }).pipe(Effect.provide(layer))

        expect(runs).toHaveLength(2)
      }),
  )

  it.effect("decodes no_checks and pending terminalChecks from the bin", () =>
    Effect.gen(function* () {
      const responses = [
        JSON.stringify({
          _tag: "no_checks",
          mergeability: "mergeable",
          baseRefName: "main",
          headPushedAt: null,
          headSha: null,
          createdAt: null,
          isDraft: null,
        }),
        JSON.stringify({
          _tag: "pending",
          mergeability: "unknown",
          baseRefName: "main",
          headPushedAt: null,
          headSha: null,
          createdAt: null,
          isDraft: null,
          terminalChecks: [
            {
              externalId: "status:SC_ci",
              name: "ci",
              outcome: "green",
            },
          ],
        }),
      ]
      const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
        initialize: Effect.void,
        findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
        findSecrets: () => Effect.die("not used"),
        hasSecret: () => Effect.die("not used"),
        addSecret: () => Effect.die("not used"),
        runWithSecrets: () =>
          Effect.succeed({
            exitCode: 0,
            stdout: responses.shift()!,
            stderr: successfulHelperControl,
          }),
      })
      const layer = keymaxxerGitHubLayer({ workspaceRoot: "/workspace" }).pipe(
        Layer.provide(keymaxxerLayer),
      )

      const noChecks = yield* Effect.gen(function* () {
        const github = yield* GitHubService
        return yield* github.getPullRequestCheckStatus(
          {
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
          },
          "branch",
        )
      }).pipe(Effect.provide(layer))
      expect(noChecks).toEqual({
        _tag: "no_checks",
        mergeability: "mergeable",
        baseRefName: "main",
        headPushedAt: null,
        headSha: null,
        createdAt: null,
        isDraft: null,
      })

      const pending = yield* Effect.gen(function* () {
        const github = yield* GitHubService
        return yield* github.getPullRequestCheckStatus(
          {
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
          },
          "branch",
        )
      }).pipe(Effect.provide(layer))
      expect(pending).toEqual({
        _tag: "pending",
        mergeability: "unknown",
        baseRefName: "main",
        headPushedAt: null,
        headSha: null,
        createdAt: null,
        isDraft: null,
        terminalChecks: [
          {
            externalId: "status:SC_ci",
            name: "ci",
            outcome: "green",
          },
        ],
      })
    }),
  )

  it.effect(
    "marks a PR ready for review through the configured repository token",
    () =>
      Effect.gen(function* () {
        const runs: RunWithSecretsInput[] = []
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) => {
            runs.push(input)
            return Effect.succeed({
              exitCode: 0,
              stdout: JSON.stringify({ _tag: "ready" }),
              stderr: successfulHelperControl,
            })
          },
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))

        yield* Effect.gen(function* () {
          const github = yield* GitHubService
          yield* github.markPullRequestReadyForReview(
            {
              forge: "github",
              forgeHost: "github.com",
              projectPath: "acme/widgets",
            },
            "rfa/acme-widgets/42/wi-test",
            4518,
          )
        }).pipe(Effect.provide(layer))

        expect(runs[0]?.command).toContain(
          Buffer.from("4518").toString("base64url"),
        )
        expect(runs[0]?.command).toContain("mark-pr-ready-for-review.ts")
        expect(runs[0]?.command).toContain('"--conditions"')
        expect(runs[0]?.secrets).toEqual(["GITHUB_TOKEN_ACME_WIDGETS"])
      }),
  )

  it.effect(
    "does not surface raw helper stderr in GitHubRequestError messages",
    () =>
      Effect.gen(function* () {
        const esc = String.fromCharCode(0x1b)
        const secret = "ghp_helper_stderr_must_not_escape"
        const ansiDump = `{\n  ${esc}[0m_tag${esc}[2m:${esc}[0m ${esc}[32m"GitHubRequestError"${esc}[0m,\n  ${esc}[0mmessage${esc}[2m:${esc}[0m ${esc}[32m"HTTP 401: Bad credentials ${secret}"${esc}[0m,\n}`
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () =>
            Effect.succeed({
              exitCode: 1,
              stdout: "",
              stderr: ansiDump,
            }),
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))

        const error = yield* Effect.gen(function* () {
          const github = yield* GitHubService
          return yield* github
            .getPullRequestCheckStatus(
              {
                forge: "github",
                forgeHost: "github.com",
                projectPath: "processfocus/monorepo",
              },
              "branch",
            )
            .pipe(Effect.flip)
        }).pipe(Effect.provide(layer))

        expect(error).toBeInstanceOf(GitHubRequestError)
        expect(error.message).toBe(
          "Failed to get pull request check status for processfocus/monorepo",
        )
        expect(error.message.includes(`${esc}[`)).toBe(false)
        expect(error.message).not.toContain("_tag")
        expect(error.message).not.toContain("Bad credentials")
        expect(error.message).not.toContain(secret)
      }),
  )

  it.effect(
    "does not surface raw successful-helper stdout in decode errors",
    () =>
      Effect.gen(function* () {
        const secret = "ghp_helper_stdout_must_not_escape"
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () =>
            Effect.succeed({
              exitCode: 0,
              stdout: secret,
              stderr: successfulHelperControl,
            }),
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))

        const error = yield* Effect.gen(function* () {
          const github = yield* GitHubService
          return yield* github
            .countOpenNonDraftPullRequests(acmeWidgets)
            .pipe(Effect.flip)
        }).pipe(Effect.provide(layer))

        expect(error).toBeInstanceOf(GitHubRequestError)
        expect(error.message).not.toContain(secret)
      }),
  )

  it.effect("merges a PR through the configured repository token", () =>
    Effect.gen(function* () {
      const runs: RunWithSecretsInput[] = []
      const serializedOutcomes = [
        { _tag: "merged" },
        {
          _tag: "revalidation",
          reason: "head_changed",
          message: "Head changed",
        },
        {
          _tag: "needs_human",
          reason: "merge_rejected",
          message: "Merge rejected",
        },
      ] as const
      const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
        initialize: Effect.void,
        findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
        findSecrets: () => Effect.die("not used"),
        hasSecret: () => Effect.die("not used"),
        addSecret: () => Effect.die("not used"),
        runWithSecrets: (input) => {
          runs.push(input)
          return Effect.succeed({
            exitCode: 0,
            stdout: JSON.stringify(serializedOutcomes[runs.length - 1]),
            stderr: successfulHelperControl,
          })
        },
      })
      const layer = keymaxxerGitHubLayer({ workspaceRoot: "/workspace" }).pipe(
        Layer.provide(keymaxxerLayer),
      )

      const outcomes = yield* Effect.gen(function* () {
        const github = yield* GitHubService
        return yield* Effect.forEach(serializedOutcomes, () =>
          github.mergePullRequest(
            {
              forge: "github",
              forgeHost: "github.com",
              projectPath: "acme/widgets",
            },
            "rfa/acme-widgets/42/wi-test",
          ),
        )
      }).pipe(Effect.provide(layer))

      expect(runs[0]?.command).toContain("merge-pull-request.ts")
      expect(runs[0]?.command).toContain('"--conditions"')
      expect(runs[0]?.secrets).toEqual(["GITHUB_TOKEN_ACME_WIDGETS"])
      expect(outcomes).toEqual([...serializedOutcomes])
    }),
  )

  it.effect(
    "uploads a user attachment through the configured repository token",
    () =>
      Effect.gen(function* () {
        const runs: RunWithSecretsInput[] = []
        const attachmentUrl =
          "https://github.com/user-attachments/assets/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) => {
            runs.push(input)
            return Effect.succeed({
              exitCode: 0,
              stdout: attachmentUrl,
              stderr: successfulHelperControl,
            })
          },
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))

        const url = yield* Effect.gen(function* () {
          const github = yield* GitHubService
          return yield* github.uploadUserAttachment(acmeWidgets, {
            name: "before.png",
            contentType: "image/png",
            filePath: "/tmp/before.png",
          })
        }).pipe(Effect.provide(layer))

        expect(url).toBe(attachmentUrl)
        expect(runs).toHaveLength(1)
        expect(runs[0]?.secrets).toEqual(["GITHUB_TOKEN_ACME_WIDGETS"])
        expect(runs[0]?.command).toContain("upload-user-attachment.ts")
        expect(runs[0]?.command).toContain('"--conditions"')
        expect(runs[0]?.command).not.toContain("ghp_")
      }),
  )

  it.effect("rejects malformed Ready Issue fields through Schema", () =>
    Effect.gen(function* () {
      const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
        initialize: Effect.void,
        findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
        findSecrets: () => Effect.die("not used"),
        hasSecret: () => Effect.die("not used"),
        addSecret: () => Effect.die("not used"),
        runWithSecrets: () =>
          Effect.succeed({
            exitCode: 0,
            stdout: JSON.stringify([
              {
                number: 0,
                title: " ",
                body: "Issue body",
                url: "not-a-url",
                createdAt: "not-a-date",
                state: "OPEN",
                hierarchySupported: true,
                hasChildren: false,
                parentPosition: -1,
                parent: null,
                blockedBy: [],
                closingPullRequests: [],
              },
            ]),
            stderr: successfulHelperControl,
          }),
      })
      const layer = keymaxxerGitHubLayer({ workspaceRoot: "/workspace" }).pipe(
        Layer.provide(keymaxxerLayer),
      )

      const error = yield* Effect.gen(function* () {
        const github = yield* GitHubService
        return yield* github
          .listReadyIssues({
            forge: "github",
            forgeHost: "github.com",
            projectPath: "acme/widgets",
          })
          .pipe(Effect.flip)
      }).pipe(Effect.provide(layer))

      expect(error).toBeInstanceOf(GitHubRequestError)
      expect(error.message).toBe(
        "Failed to list Ready-labeled Issues for acme/widgets",
      )
    }),
  )

  // Real wall-clock coordination: hold the helper open so concurrent callers
  // join one in-flight Cache lookup rather than racing TestClock.
  it.live(
    "concurrent count requests for one Repository share one Keymaxxer helper",
    () =>
      Effect.gen(function* () {
        const runs: RunWithSecretsInput[] = []
        const helperStarted = yield* Deferred.make<void>()
        const releaseHelper = yield* Deferred.make<void>()
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) =>
            Effect.gen(function* () {
              runs.push(input)
              yield* Deferred.succeed(helperStarted, undefined)
              yield* Deferred.await(releaseHelper)
              return {
                exitCode: 0,
                stdout: "7",
                stderr: successfulHelperControl,
              }
            }),
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))

        const fiber = yield* Effect.gen(function* () {
          const github = yield* GitHubService
          return yield* Effect.all(
            [
              github.countOpenNonDraftPullRequests(acmeWidgets),
              github.countOpenNonDraftPullRequests(acmeWidgets),
            ],
            { concurrency: 2 },
          )
        }).pipe(Effect.provide(layer), Effect.forkChild)

        yield* Deferred.await(helperStarted)
        expect(runs).toHaveLength(1)
        yield* Deferred.succeed(releaseHelper, undefined)
        const counts = yield* Fiber.join(fiber)

        expect(counts).toEqual([7, 7])
        expect(runs).toHaveLength(1)
        expect(runs[0]?.command).toContain(
          "count-open-non-draft-pull-requests.ts",
        )
        expect(runs[0]?.secrets).toEqual(["GITHUB_TOKEN_ACME_WIDGETS"])
      }),
  )

  it("concurrent count joiners survive cancel of the cache owner fiber", async () => {
    // A concurrent waiter keeps the shared lookup alive when its owner aborts.
    const runs: RunWithSecretsInput[] = []
    let releaseHelper: (() => void) | undefined
    const helperHeld = new Promise<void>((resolve) => {
      releaseHelper = resolve
    })
    let helperStarts = 0
    const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
      initialize: Effect.void,
      findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
      findSecrets: () => Effect.die("not used"),
      hasSecret: () => Effect.die("not used"),
      addSecret: () => Effect.die("not used"),
      runWithSecrets: (input) =>
        Effect.gen(function* () {
          runs.push(input)
          helperStarts += 1
          yield* Effect.promise(() => helperHeld)
          return { exitCode: 0, stdout: "7", stderr: successfulHelperControl }
        }),
    })
    const runtime = ManagedRuntime.make(
      keymaxxerGitHubLayer({ workspaceRoot: "/workspace" }).pipe(
        Layer.provide(keymaxxerLayer),
      ),
    )
    await runtime.context()

    const countOnce = Effect.gen(function* () {
      const github = yield* GitHubService
      return yield* github.countOpenNonDraftPullRequests(acmeWidgets)
    })

    const ownerController = new AbortController()
    const owner = runtime
      .runPromise(countOnce, { signal: ownerController.signal })
      .catch(() => undefined)
    const joiner = runtime.runPromise(countOnce)

    for (let i = 0; i < 100 && helperStarts < 1; i += 1) {
      await Bun.sleep(5)
    }
    expect(helperStarts).toBe(1)
    ownerController.abort()
    await owner
    releaseHelper?.()

    try {
      expect(await joiner).toBe(7)
      expect(runs).toHaveLength(1)
    } finally {
      await runtime.dispose()
    }
  })

  it("cancels a queued count cache miss before it starts the helper", async () => {
    let releaseActiveHelper: () => void = () => {}
    const activeHelperHeld = new Promise<void>((resolve) => {
      releaseActiveHelper = resolve
    })
    let signalActiveHelperStart: () => void = () => {}
    const activeHelperStarted = new Promise<void>((resolve) => {
      signalActiveHelperStart = resolve
    })
    let signalCountCoordinatorEntry: () => void = () => {}
    const countCoordinatorEntered = new Promise<void>((resolve) => {
      signalCountCoordinatorEntry = resolve
    })
    let countHelperStarts = 0
    const coordinator = makeGitHubOperationCoordinator()
    const coordinatorLayer = Layer.succeed(GitHubOperationCoordinator, {
      execute: (input) => {
        if (input.origin === "background") {
          signalCountCoordinatorEntry()
        }
        return coordinator.execute(input)
      },
      reportThrottle: (throttle) => coordinator.reportThrottle(throttle),
      throttleStatus: () => coordinator.throttleStatus(),
    })
    const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
      initialize: Effect.void,
      findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
      findSecrets: () => Effect.die("not used"),
      hasSecret: () => Effect.die("not used"),
      addSecret: () => Effect.die("not used"),
      runWithSecrets: (input) =>
        Effect.gen(function* () {
          if (input.command.includes("count-open-non-draft-pull-requests.ts")) {
            countHelperStarts += 1
            return { exitCode: 0, stdout: "7", stderr: successfulHelperControl }
          }
          signalActiveHelperStart()
          yield* Effect.promise(() => activeHelperHeld)
          return {
            exitCode: 0,
            stdout: JSON.stringify({ _tag: "open" }),
            stderr: successfulHelperControl,
          }
        }),
    })
    const runtime = ManagedRuntime.make(
      makeKeymaxxerGitHubLayer({ workspaceRoot: "/workspace" }).pipe(
        Layer.provide(idleRecoveryLayer),
        Layer.provide(keymaxxerLayer),
        Layer.provide(coordinatorLayer),
      ),
    )
    await runtime.context()

    const countOnce = Effect.gen(function* () {
      const github = yield* GitHubService
      return yield* github.countOpenNonDraftPullRequests(acmeWidgets)
    })
    const holdPermit = Effect.gen(function* () {
      const github = yield* GitHubService
      return yield* github.getPullRequestLifecycleStatus(acmeWidgets, "branch")
    })

    const active = runtime.runPromise(holdPermit)
    await activeHelperStarted
    const controller = new AbortController()
    const cancelledCount = runtime
      .runPromise(countOnce, { signal: controller.signal })
      .catch(() => undefined)

    try {
      // The count miss has submitted its background operation behind the held
      // lifecycle operation, so cancellation exercises its queued path.
      await countCoordinatorEntered
      controller.abort()
      await cancelledCount
      releaseActiveHelper()
      await active

      expect(countHelperStarts).toBe(0)
    } finally {
      releaseActiveHelper()
      await runtime.dispose()
    }
  })

  it.effect(
    "count requests for different Repositories never share credentials or results",
    () =>
      Effect.gen(function* () {
        const runs: RunWithSecretsInput[] = []
        const tokens = new Map([
          ["acme/widgets", "TOKEN_WIDGETS"],
          ["acme/gadgets", "TOKEN_GADGETS"],
        ])
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: ({ account }) =>
            Effect.succeed(tokens.get(account) ?? null),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) => {
            runs.push(input)
            const stdout = input.secrets[0] === "TOKEN_WIDGETS" ? "2" : "9"
            return Effect.succeed({
              exitCode: 0,
              stdout,
              stderr: successfulHelperControl,
            })
          },
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))

        const counts = yield* Effect.gen(function* () {
          const github = yield* GitHubService
          return yield* Effect.all(
            [
              github.countOpenNonDraftPullRequests(acmeWidgets),
              github.countOpenNonDraftPullRequests(acmeGadgets),
            ],
            { concurrency: 2 },
          )
        }).pipe(Effect.provide(layer))

        expect(counts).toEqual([2, 9])
        expect(runs).toHaveLength(2)
        expect(runs.map(({ secrets }) => secrets).sort()).toEqual([
          ["TOKEN_GADGETS"],
          ["TOKEN_WIDGETS"],
        ])
      }),
  )

  it.effect(
    "an expired refresh count never leaves the sidecar approval queue",
    () =>
      Effect.gen(function* () {
        const release = Promise.withResolvers<void>()
        const started = Promise.withResolvers<void>()
        const countQueued = Promise.withResolvers<void>()
        const loginQueued = Promise.withResolvers<void>()
        const dispatched: string[] = []
        let waiting = 0
        // The HTTP sidecar must see the same deadline as the caller, valid
        // when queued and expired only after the test clock advances.
        const clock = yield* Clock.Clock
        const facade = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startKeymaxxerFacade({
              host: "127.0.0.1",
              port: 0,
              now: () => clock.currentTimeMillisUnsafe(),
              onBootstrapUrl: () => {},
              log: (message) => {
                if (
                  message.includes("waiting for dialog lane (keymaxxer_run)")
                ) {
                  if (++waiting === 1) countQueued.resolve()
                  else loginQueued.resolve()
                }
              },
              createUpstream: async () => ({
                close: async () => {},
                callTool: async ({ name, arguments: args }) => {
                  if (name === "keymaxxer_list")
                    return {
                      content: [
                        {
                          type: "text",
                          text: JSON.stringify([
                            {
                              name: "DEMO",
                              provider: "github",
                              account: acmeWidgets.projectPath,
                            },
                          ]),
                        },
                      ],
                    }
                  const command = String(args.command)
                  dispatched.push(command)
                  if (command === "holder") {
                    started.resolve()
                    await release.promise
                  }
                  return {
                    content: [],
                    structuredContent: {
                      exitCode: 0,
                      stdout: command.includes(
                        "count-open-non-draft-pull-requests",
                      )
                        ? "4"
                        : "test-user",
                      stderr: successfulHelperControl,
                    },
                  }
                },
              }),
            }),
          ),
          (facade) => Effect.promise(() => facade.stop()),
        )
        const vault = sidecarKeymaxxerLayer(facade.url)
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provideMerge(vault))
        yield* Effect.gen(function* () {
          const github = yield* GitHubService
          const keymaxxer = yield* KeymaxxerService
          const holder = yield* keymaxxer
            .runWithSecrets({
              command: "holder",
              secrets: ["DEMO"],
              cwd: "/workspace",
              timeoutMs: 60_000,
            })
            .pipe(Effect.forkChild)
          try {
            yield* Effect.promise(() => started.promise)
            const pending = yield* github
              .countOpenNonDraftPullRequests(acmeWidgets, {
                refreshDeadlineMs: (yield* Clock.currentTimeMillis) + 10_000,
              })
              .pipe(Effect.timeout("10 seconds"), Effect.flip, Effect.forkChild)
            yield* Effect.promise(() => countQueued.promise)
            yield* TestClock.adjust("10 seconds")
            expect((yield* Fiber.join(pending))._tag).toBe("TimeoutError")
            const login = yield* github
              .getAuthenticatedUserLogin(acmeWidgets)
              .pipe(Effect.forkChild)
            yield* Effect.promise(() => loginQueued.promise)
            release.resolve()
            yield* Fiber.join(holder)
            expect(yield* Fiber.join(login)).toBe("test-user")
            expect(dispatched).toEqual([
              "holder",
              expect.stringContaining("get-authenticated-user-login"),
            ])
            // The same sidecar must admit a new count with time remaining.
            expect(
              yield* github.countOpenNonDraftPullRequests(acmeWidgets, {
                refreshDeadlineMs: (yield* Clock.currentTimeMillis) + 10_000,
              }),
            ).toBe(4)
          } finally {
            release.resolve()
          }
        }).pipe(Effect.provide(layer))
      }),
  )

  it.effect(
    "the refresh deadline includes token lookup and releases the GitHub permit",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>()
        let runs = 0
        const credentials = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () =>
            Effect.gen(function* () {
              if (runs === 0) {
                yield* Deferred.succeed(started, undefined)
                yield* Effect.sleep("3 seconds")
              }
              return "GITHUB_TOKEN_ACME_WIDGETS"
            }),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: ({ timeoutMs, deadlineMs, command }) =>
            Effect.gen(function* () {
              expect(timeoutMs).toBe(runs === 0 ? 7_000 : 10_000)
              expect(deadlineMs).toBe(runs === 0 ? 10_000 : 20_000)
              expect(command).toContain(encodeArgument(String(deadlineMs)))
              if (++runs === 1) return yield* Effect.never
              return {
                exitCode: 0,
                stdout: "4",
                stderr: successfulHelperControl,
              }
            }),
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(credentials))
        yield* Effect.gen(function* () {
          const github = yield* GitHubService
          const count = Effect.gen(function* () {
            return yield* github.countOpenNonDraftPullRequests(acmeWidgets, {
              refreshDeadlineMs: (yield* Clock.currentTimeMillis) + 10_000,
            })
          })
          const first = yield* count.pipe(
            Effect.timeout("10 seconds"),
            Effect.flip,
            Effect.forkChild,
          )
          yield* Deferred.await(started)
          yield* TestClock.adjust("3 seconds")
          expect(runs).toBe(1)
          yield* TestClock.adjust("7 seconds")
          expect((yield* Fiber.join(first))._tag).toBe("TimeoutError")
          expect(yield* count).toBe(4)
        }).pipe(Effect.provide(layer))
      }),
  )

  it.effect(
    "counts reuse the freshness window until an operation detects invalid credentials",
    () =>
      Effect.gen(function* () {
        const runs: RunWithSecretsInput[] = []
        let expired = false
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) => {
            runs.push(input)
            if (expired) {
              return Effect.succeed({
                exitCode: GITHUB_HELPER_AUTHENTICATION_EXIT_CODE,
                stdout: "",
                stderr: "",
              })
            }
            return Effect.succeed({
              exitCode: 0,
              stdout: String(runs.length),
              stderr: successfulHelperControl,
            })
          },
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
          openPullRequestCountFreshnessMs: 5_000,
        }).pipe(
          Layer.provide(keymaxxerLayer),
          Layer.provideMerge(TestClock.layer()),
        )

        yield* Effect.gen(function* () {
          const github = yield* GitHubService
          const first = yield* github.countOpenNonDraftPullRequests(acmeWidgets)
          yield* TestClock.adjust(1_000)
          const second =
            yield* github.countOpenNonDraftPullRequests(acmeWidgets)
          expect([first, second]).toEqual([1, 1])
          expect(runs).toHaveLength(1)

          expired = true
          const catalogFailure = yield* Effect.flip(
            github.listCiGateCatalog(acmeWidgets),
          )
          expect(catalogFailure).toMatchObject({ statusCode: 401 })
          const countFailure = yield* Effect.flip(
            github.countOpenNonDraftPullRequests(acmeWidgets),
          )
          expect(countFailure).toMatchObject({ statusCode: 401 })
          expect(runs).toHaveLength(3)
        }).pipe(Effect.provide(layer))
      }),
  )

  it.effect(
    "a retired credential's 401 leaves the queued replacement count cached",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        let token = "OLD"
        const runs: RunWithSecretsInput[] = []
        const vault = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed(token),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) =>
            Effect.gen(function* () {
              runs.push(input)
              if (input.secrets[0] === "OLD") {
                yield* Deferred.succeed(started, undefined)
                yield* Deferred.await(release)
                return {
                  exitCode: GITHUB_HELPER_AUTHENTICATION_EXIT_CODE,
                  stdout: "",
                  stderr: "",
                }
              }
              return {
                exitCode: 0,
                stdout: "7",
                stderr: successfulHelperControl,
              }
            }),
        })
        const queued = yield* Deferred.make<void>()
        const coordinator = makeGitHubOperationCoordinator()
        const layer = makeKeymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(
          Layer.provide(vault),
          Layer.provide(idleRecoveryLayer),
          Layer.provide(
            Layer.succeed(GitHubOperationCoordinator, {
              ...coordinator,
              execute: (input) =>
                Effect.gen(function* () {
                  if (token === "NEW")
                    yield* Deferred.succeed(queued, undefined)
                  return yield* coordinator.execute(input)
                }),
            }),
          ),
        )
        yield* Effect.gen(function* () {
          const github = yield* GitHubService
          const count = () => github.countOpenNonDraftPullRequests(acmeWidgets)
          const old = yield* count().pipe(Effect.flip, Effect.forkChild)
          yield* Deferred.await(started)
          token = "NEW"
          github.pullRequestCountGeneration?.(acmeWidgets, token)
          const replacement = yield* count().pipe(Effect.forkChild)
          yield* Deferred.await(queued)
          yield* Deferred.succeed(release, undefined)
          expect(yield* Fiber.join(old)).toMatchObject({ statusCode: 401 })
          expect(yield* Fiber.join(replacement)).toBe(7)
          expect(yield* count()).toBe(7)
          expect(runs.map((run) => run.secrets)).toEqual([["OLD"], ["NEW"]])
        }).pipe(Effect.provide(layer))
      }),
  )

  it.effect(
    "credential changes bypass fresh counts for the previous secret",
    () =>
      Effect.gen(function* () {
        let token = "FIRST"
        const resolving = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const runs: RunWithSecretsInput[] = []
        const vault = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(resolving, undefined)
              yield* Deferred.await(release)
              return token
            }),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) => {
            runs.push(input)
            return Effect.succeed({
              exitCode: 0,
              stdout: String(runs.length),
              stderr: successfulHelperControl,
            })
          },
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(vault))
        yield* Effect.gen(function* () {
          const github = yield* GitHubService
          const count = () => github.countOpenNonDraftPullRequests(acmeWidgets)
          const pending = yield* count().pipe(Effect.forkChild)
          yield* Deferred.await(resolving)
          const snapshot = github.pullRequestCountGeneration?.(acmeWidgets)
          const first = github.pullRequestCountGeneration?.(acmeWidgets, token)
          const joined = yield* count().pipe(Effect.forkChild)
          yield* Deferred.succeed(release, undefined)
          expect(yield* Fiber.join(pending)).toBe(1)
          expect(yield* Fiber.join(joined)).toBe(1)
          expect(first).toBe(snapshot)
          expect(github.pullRequestCountGeneration?.(acmeWidgets, token)).toBe(
            first,
          )
          expect(yield* count()).toBe(1)
          token = "SECOND"
          github.pullRequestCountGeneration?.(acmeWidgets, token)
          expect(yield* count()).toBe(2)
          expect(yield* count()).toBe(2)
          expect(runs.map((run) => run.secrets)).toEqual([
            ["FIRST"],
            ["SECOND"],
          ])
        }).pipe(Effect.provide(layer))
      }),
  )

  it.effect(
    "expiry permits a later request to observe a changed GitHub count",
    () =>
      Effect.gen(function* () {
        const runs: RunWithSecretsInput[] = []
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) => {
            runs.push(input)
            return Effect.succeed({
              exitCode: 0,
              stdout: String(runs.length * 3),
              stderr: successfulHelperControl,
            })
          },
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
          openPullRequestCountFreshnessMs: 5_000,
        }).pipe(
          Layer.provide(keymaxxerLayer),
          Layer.provideMerge(TestClock.layer()),
        )

        const counts = yield* Effect.gen(function* () {
          const github = yield* GitHubService
          const first = yield* github.countOpenNonDraftPullRequests(acmeWidgets)
          yield* TestClock.adjust(5_000)
          const second =
            yield* github.countOpenNonDraftPullRequests(acmeWidgets)
          return [first, second] as const
        }).pipe(Effect.provide(layer))

        expect(counts).toEqual([3, 6])
        expect(runs).toHaveLength(2)
      }),
  )

  it.effect(
    "GitHub and Keymaxxer failures are not stored as successful zero counts",
    () =>
      Effect.gen(function* () {
        const runs: RunWithSecretsInput[] = []
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) => {
            runs.push(input)
            if (runs.length === 1) {
              return Effect.succeed({
                exitCode: 1,
                stdout: "",
                stderr: "upstream boom",
              })
            }
            if (runs.length === 2) {
              return Effect.succeed({
                exitCode: 2,
                stdout: "",
                stderr: "",
              })
            }
            return Effect.succeed({
              exitCode: 0,
              stdout: "0",
              stderr: successfulHelperControl,
            })
          },
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
          openPullRequestCountFreshnessMs: 60_000,
        }).pipe(
          Layer.provide(keymaxxerLayer),
          Layer.provideMerge(TestClock.layer()),
        )

        yield* Effect.gen(function* () {
          const github = yield* GitHubService

          const requestFailure = yield* Effect.exit(
            github.countOpenNonDraftPullRequests(acmeWidgets),
          )
          expect(Exit.isFailure(requestFailure)).toBe(true)

          // Failure TTL is zero — retries must not see a cached zero.
          const unavailable = yield* Effect.exit(
            github.countOpenNonDraftPullRequests(acmeWidgets),
          )
          expect(Exit.isFailure(unavailable)).toBe(true)
          if (Exit.isFailure(unavailable)) {
            const error = unavailable.cause
            // Ensure we did not swallow unavailable into a cached zero.
            expect(String(error)).toContain("GitHubRepositoryUnavailableError")
          }

          const zero = yield* github.countOpenNonDraftPullRequests(acmeWidgets)
          expect(zero).toBe(0)

          // Genuine zero is success-cached; failures above must not have been.
          const cachedZero =
            yield* github.countOpenNonDraftPullRequests(acmeWidgets)
          expect(cachedZero).toBe(0)
        }).pipe(Effect.provide(layer))

        expect(runs).toHaveLength(3)
      }),
  )

  it.effect(
    "a successful count cache hit bypasses a held coordinator permit",
    () =>
      Effect.gen(function* () {
        const lifecycleHelperStarted = yield* Deferred.make<void>()
        const releaseLifecycleHelper = yield* Deferred.make<void>()
        let helperCalls = 0
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) =>
            Effect.gen(function* () {
              helperCalls += 1
              if (
                input.command.includes("count-open-non-draft-pull-requests.ts")
              ) {
                return {
                  exitCode: 0,
                  stdout: "8",
                  stderr: successfulHelperControl,
                }
              }
              yield* Deferred.succeed(lifecycleHelperStarted, undefined)
              yield* Deferred.await(releaseLifecycleHelper)
              return {
                exitCode: 0,
                stdout: JSON.stringify({ _tag: "open" }),
                stderr: successfulHelperControl,
              }
            }),
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
          openPullRequestCountFreshnessMs: 60_000,
        }).pipe(Layer.provide(keymaxxerLayer))
        const context = yield* Layer.buildWithScope(layer, yield* Effect.scope)
        const github = Context.get(context, GitHubService)
        expect(yield* github.countOpenNonDraftPullRequests(acmeWidgets)).toBe(8)

        const lifecycle = yield* github
          .getPullRequestLifecycleStatus(acmeWidgets, "branch")
          .pipe(Effect.forkChild)
        yield* Deferred.await(lifecycleHelperStarted)

        expect(yield* github.countOpenNonDraftPullRequests(acmeWidgets)).toBe(8)
        expect(helperCalls).toBe(2)

        yield* Deferred.succeed(releaseLifecycleHelper, undefined)
        expect((yield* Fiber.join(lifecycle))._tag).toBe("open")
      }),
  )

  it.effect(
    "Keymaxxer and ambient GitHub operations share one runtime coordinator",
    () =>
      Effect.gen(function* () {
        const helperStarted = yield* Deferred.make<void>()
        const releaseHelper = yield* Deferred.make<void>()
        let ambientTokenResolutions = 0
        let ambientOperations = 0
        const coordinator = makeGitHubOperationCoordinator()
        const coordinatorLayer = Layer.succeed(
          GitHubOperationCoordinator,
          coordinator,
        )
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(helperStarted, undefined)
              yield* Deferred.await(releaseHelper)
              return {
                exitCode: 0,
                stdout: JSON.stringify({ _tag: "open" }),
                stderr: successfulHelperControl,
              }
            }),
        })
        const ambientService = {
          observeSpecs: () => Effect.die("not used"),
          publishSpecFollowUps: () => Effect.die("not used"),
          listReadyIssues: () =>
            Effect.sync(() => {
              ambientOperations += 1
              return []
            }),
          getAuthenticatedUserLogin: () => Effect.die("not used"),
          getOpenPullRequestNumber: () => Effect.die("not used"),
          findOpenPullRequestNumber: () => Effect.die("not used"),
          closeOpenPullRequestsAndDeleteBranch: () => Effect.die("not used"),
          createDraftPullRequest: () => Effect.die("not used"),
          updateOpenDraftPullRequestCopy: () => Effect.die("not used"),
          countOpenNonDraftPullRequests: () => Effect.die("not used"),
          getPullRequestCheckStatus: () => Effect.die("not used"),
          getPrStatusCheckDiagnostics: () => Effect.die("not used"),
          observeAutomatedReviewEvidence: () => Effect.die("not used"),
          getPullRequestLifecycleStatus: () => Effect.die("not used"),
          markPullRequestReadyForReview: () => Effect.die("not used"),
          mergePullRequest: () => Effect.die("not used"),
          rerunWorkflowRun: () => Effect.die("not used"),
          uploadUserAttachment: () => Effect.die("not used"),
          ensureIssueCompletedWithSummary: () => Effect.die("not used"),
          readSpecBaseline: () => Effect.die("not used"),
          listCiGateCatalog: () => Effect.succeed([]),
          observeCiGate: () =>
            Effect.succeed({ defaultBranch: "main", observations: [] }),
        } satisfies GitHubServiceShape
        const scope = yield* Effect.scope
        const keymaxxerContext = yield* Layer.buildWithScope(
          makeKeymaxxerGitHubLayer({ workspaceRoot: "/workspace" }).pipe(
            Layer.provide(idleRecoveryLayer),
            Layer.provide(keymaxxerLayer),
            Layer.provide(coordinatorLayer),
          ),
          scope,
        )
        const ambientContext = yield* Layer.buildWithScope(
          ambientGitHubLayer({
            workspaceRoot: "/workspace",
            resolveToken: async () => {
              ambientTokenResolutions += 1
              return "ambient-token"
            },
            makeService: () => ambientService,
          }).pipe(
            Layer.provide(idleRecoveryLayer),
            Layer.provide(coordinatorLayer),
            Layer.provide(processLayer),
          ),
          scope,
        )
        const keymaxxer = Context.get(keymaxxerContext, GitHubService)
        const ambient = Context.get(ambientContext, GitHubService)

        const keymaxxerOperation = yield* keymaxxer
          .getPullRequestLifecycleStatus(acmeWidgets, "branch")
          .pipe(Effect.forkChild)
        yield* Deferred.await(helperStarted)

        const ambientOperation = yield* ambient
          .listReadyIssues(acmeWidgets)
          .pipe(Effect.forkChild)
        yield* Effect.yieldNow
        expect(ambientTokenResolutions).toBe(0)
        expect(ambientOperations).toBe(0)

        yield* Deferred.succeed(releaseHelper, undefined)
        expect((yield* Fiber.join(keymaxxerOperation))._tag).toBe("open")
        expect(yield* Fiber.join(ambientOperation)).toEqual([])
        expect(ambientTokenResolutions).toBe(1)
        expect(ambientOperations).toBe(1)
      }),
  )

  it.effect(
    "GitHub throttling blocks live and due refresh counts until the provider deadline",
    () =>
      Effect.gen(function* () {
        let keymaxxerSecretLookups = 0
        let keymaxxerHelperRuns = 0
        let ambientTokenResolutions = 0
        let ambientCountOperations = 0
        const clock = yield* Clock.Clock
        const now = () => clock.currentTimeMillisUnsafe()
        const coordinator = makeGitHubOperationCoordinator({ now })
        const retryAt = now() + 120_000
        coordinator.reportThrottle(
          new GitHubThrottledError({
            retryAt,
            usedFallback: false,
          }),
        )
        const coordinatorLayer = Layer.succeed(
          GitHubOperationCoordinator,
          coordinator,
        )
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () =>
            Effect.sync(() => {
              keymaxxerSecretLookups += 1
              return "GITHUB_TOKEN_ACME_WIDGETS"
            }),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () =>
            Effect.sync(() => {
              keymaxxerHelperRuns += 1
              return {
                exitCode: 0,
                stdout: "7",
                stderr: successfulHelperControl,
              }
            }),
        })
        const ambientService = {
          listReadyIssues: () => Effect.die("not used"),
          observeSpecs: () => Effect.die("not used"),
          publishSpecFollowUps: () => Effect.die("not used"),
          getAuthenticatedUserLogin: () => Effect.die("not used"),
          getOpenPullRequestNumber: () => Effect.die("not used"),
          findOpenPullRequestNumber: () => Effect.die("not used"),
          closeOpenPullRequestsAndDeleteBranch: () => Effect.die("not used"),
          createDraftPullRequest: () => Effect.die("not used"),
          updateOpenDraftPullRequestCopy: () => Effect.die("not used"),
          countOpenNonDraftPullRequests: () =>
            Effect.sync(() => {
              ambientCountOperations += 1
              return 7
            }),
          getPullRequestCheckStatus: () => Effect.die("not used"),
          getPrStatusCheckDiagnostics: () => Effect.die("not used"),
          observeAutomatedReviewEvidence: () => Effect.die("not used"),
          getPullRequestLifecycleStatus: () => Effect.die("not used"),
          markPullRequestReadyForReview: () => Effect.die("not used"),
          mergePullRequest: () => Effect.die("not used"),
          rerunWorkflowRun: () => Effect.die("not used"),
          uploadUserAttachment: () => Effect.die("not used"),
          ensureIssueCompletedWithSummary: () => Effect.die("not used"),
          readSpecBaseline: () => Effect.die("not used"),
          listCiGateCatalog: () => Effect.succeed([]),
          observeCiGate: () =>
            Effect.succeed({ defaultBranch: "main", observations: [] }),
        } satisfies GitHubServiceShape
        const scope = yield* Effect.scope
        const keymaxxerContext = yield* Layer.buildWithScope(
          makeKeymaxxerGitHubLayer({ workspaceRoot: "/workspace" }).pipe(
            Layer.provide(idleRecoveryLayer),
            Layer.provide(keymaxxerLayer),
            Layer.provide(coordinatorLayer),
          ),
          scope,
        )
        const ambientContext = yield* Layer.buildWithScope(
          ambientGitHubLayer({
            workspaceRoot: "/workspace",
            resolveToken: async () => {
              ambientTokenResolutions += 1
              return "ambient-token"
            },
            makeService: () => ambientService,
          }).pipe(
            Layer.provide(idleRecoveryLayer),
            Layer.provide(coordinatorLayer),
            Layer.provide(processLayer),
          ),
          scope,
        )
        const keymaxxer = Context.get(keymaxxerContext, GitHubService)
        const ambient = Context.get(ambientContext, GitHubService)

        const [keymaxxerFailure, ambientFailure] = yield* Effect.all([
          keymaxxer
            .countOpenNonDraftPullRequests(acmeWidgets)
            .pipe(Effect.flip),
          ambient.countOpenNonDraftPullRequests(acmeWidgets).pipe(Effect.flip),
        ])

        expect(keymaxxerFailure).toBeInstanceOf(GitHubThrottledError)
        expect(ambientFailure).toBeInstanceOf(GitHubThrottledError)
        // A refresh is due again before the provider allows another request.
        yield* TestClock.adjust("90 seconds")
        const refresh = (github: GitHubServiceShape) =>
          github.countOpenNonDraftPullRequests(acmeWidgets, {
            refreshDeadlineMs: now() + 10_000,
          })
        for (const github of [keymaxxer, ambient]) {
          const error = yield* Effect.flip(refresh(github))
          expect(error).toMatchObject({ _tag: "GitHubThrottledError", retryAt })
        }
        expect(keymaxxerSecretLookups).toBe(0)
        expect(keymaxxerHelperRuns).toBe(0)
        expect(ambientTokenResolutions).toBe(0)
        expect(ambientCountOperations).toBe(0)
        yield* TestClock.setTime(retryAt)
        expect(yield* refresh(keymaxxer)).toBe(7)
        expect(yield* refresh(ambient)).toBe(7)
      }),
  )

  it.effect(
    "raw Forge credentials stay in the Keymaxxer child and never enter the count result path",
    () =>
      Effect.gen(function* () {
        const secretName = "GITHUB_TOKEN_ACME_WIDGETS"
        const rawToken = "ghp_this_must_never_appear_in_harness_memory_path"
        const runs: RunWithSecretsInput[] = []
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed(secretName),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) => {
            runs.push(input)
            // Keymaxxer injects the secret by name into the child env; the Harness
            // only sees the secret name and the child's decoded stdout count.
            expect(input.secrets).toEqual([secretName])
            expect(input.command).toContain(`GITHUB_TOKEN="$${secretName}"`)
            expect(JSON.stringify(input)).not.toContain(rawToken)
            return Effect.succeed({
              exitCode: 0,
              stdout: "5",
              stderr: successfulHelperControl,
            })
          },
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))

        const count = yield* Effect.gen(function* () {
          const github = yield* GitHubService
          return yield* github.countOpenNonDraftPullRequests(acmeWidgets)
        }).pipe(Effect.provide(layer))

        expect(count).toBe(5)
        expect(runs).toHaveLength(1)
        expect(JSON.stringify(runs)).not.toContain(rawToken)
      }),
  )

  it.effect(
    "reconstructs a typed GitHub throttle from a full helper control result",
    () =>
      Effect.gen(function* () {
        const retryAt = Date.now() + 60_000
        let helperRuns = 0
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () => {
            helperRuns += 1
            return Effect.succeed({
              exitCode: 3,
              stdout: "",
              stderr: serializeGitHubHelperControl(
                githubHelperThrottled({ retryAt, usedFallback: false }),
              ),
            })
          },
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))

        const [first, second] = yield* Effect.gen(function* () {
          const github = yield* GitHubService
          const first = yield* github
            .getOpenPullRequestNumber(acmeWidgets, "first")
            .pipe(Effect.flip)
          const second = yield* github
            .getOpenPullRequestNumber(acmeWidgets, "second")
            .pipe(Effect.flip)
          return [first, second] as const
        }).pipe(Effect.provide(layer))
        expect(first).toBeInstanceOf(GitHubThrottledError)
        if (first instanceof GitHubThrottledError) {
          expect(first.retryAt).toBe(retryAt)
        }
        expect(second).toBeInstanceOf(GitHubThrottledError)
        expect(helperRuns).toBe(1)
      }),
  )

  it.effect(
    "fails malformed helper throttle results without guessing or exposing their payload",
    () =>
      Effect.gen(function* () {
        const secret = "ghp_helper_protocol_secret"
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () =>
            Effect.succeed({
              exitCode: 3,
              stdout: "",
              stderr: JSON.stringify({
                version: 99,
                kind: "github-throttled",
                retryAt: Date.now() + 60_000,
                usedFallback: false,
                secret,
              }),
            }),
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))
        const error = yield* Effect.gen(function* () {
          const github = yield* GitHubService
          return yield* github
            .getOpenPullRequestNumber(acmeWidgets, "branch")
            .pipe(Effect.flip)
        }).pipe(Effect.provide(layer))

        expect(error).toBeInstanceOf(GitHubRequestError)
        expect(error.message).not.toContain(secret)
      }),
  )

  it.effect(
    "rejects successful helper results without the required control record",
    () =>
      Effect.gen(function* () {
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () =>
            Effect.succeed({ exitCode: 0, stdout: "7", stderr: "" }),
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))
        const error = yield* Effect.gen(function* () {
          const github = yield* GitHubService
          return yield* github
            .getOpenPullRequestNumber(acmeWidgets, "branch")
            .pipe(Effect.flip)
        }).pipe(Effect.provide(layer))

        expect(error).toBeInstanceOf(GitHubRequestError)
      }),
  )

  it.effect(
    "closes future Keymaxxer admission after a successful final-quota helper result",
    () =>
      Effect.gen(function* () {
        const retryAt = Date.now() + 60_000
        let helperRuns = 0
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () => {
            helperRuns += 1
            return Effect.succeed({
              exitCode: 0,
              stdout: "7",
              stderr: serializeGitHubHelperControl(
                githubHelperSuccess({
                  throttle: { retryAt, usedFallback: false },
                }),
              ),
            })
          },
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))

        const [first, second] = yield* Effect.gen(function* () {
          const github = yield* GitHubService
          const first = yield* github.getOpenPullRequestNumber(
            acmeWidgets,
            "first",
          )
          const second = yield* github
            .getOpenPullRequestNumber(acmeWidgets, "second")
            .pipe(Effect.flip)
          return [first, second] as const
        }).pipe(Effect.provide(layer))
        expect(first).toBe(7)
        expect(second).toBeInstanceOf(GitHubThrottledError)
        if (second instanceof GitHubThrottledError) {
          expect(second.retryAt).toBe(retryAt)
        }
        expect(helperRuns).toBe(1)
      }),
  )

  it.effect(
    "decodes incomplete automated-review evidence from helper stdout",
    () =>
      Effect.gen(function* () {
        const incomplete = {
          _tag: "incomplete" as const,
          signature: INCOMPLETE_AUTOMATED_REVIEW_SIGNATURE,
          workflowRunId: 31549139160,
          workflowName: "Claude Code Review",
          detail:
            "Visibly incomplete automated review comment from claude[bot]",
        }
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () =>
            Effect.succeed({
              exitCode: 0,
              stdout: JSON.stringify(incomplete),
              stderr: successfulHelperControl,
            }),
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))
        const observation = yield* Effect.gen(function* () {
          const github = yield* GitHubService
          return yield* github.observeAutomatedReviewEvidence(
            acmeWidgets,
            "feature/branch",
            [
              {
                externalId: "actions-job:1",
                name: "Claude Code Review/claude-review",
              },
            ],
          )
        }).pipe(Effect.provide(layer))
        expect(observation).toEqual(incomplete)
      }),
  )

  it.effect(
    "decodes incomplete automated-review evidence with null workflow run id",
    () =>
      Effect.gen(function* () {
        const incomplete = {
          _tag: "incomplete" as const,
          signature: INCOMPLETE_AUTOMATED_REVIEW_SIGNATURE,
          workflowRunId: null,
          workflowName: null,
          detail: "incomplete without run id",
        }
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () =>
            Effect.succeed({
              exitCode: 0,
              stdout: JSON.stringify(incomplete),
              stderr: successfulHelperControl,
            }),
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))
        const observation = yield* Effect.gen(function* () {
          const github = yield* GitHubService
          return yield* github.observeAutomatedReviewEvidence(
            acmeWidgets,
            "feature/branch",
            [],
          )
        }).pipe(Effect.provide(layer))
        expect(observation).toEqual(incomplete)
      }),
  )

  it.effect(
    "round-trips original failed-job evidence through the CI Gate observe helper",
    () =>
      Effect.gen(function* () {
        const runs: RunWithSecretsInput[] = []
        const originalFailedJob = {
          runIdentity: "99:1",
          job: {
            name: "Tests",
            htmlUrl: "https://github.com/acme/widgets/actions/runs/99/job/2",
          },
        }
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) => {
            runs.push(input)
            return Effect.succeed({
              exitCode: 0,
              stdout: JSON.stringify({
                defaultBranch: "main",
                observations: [
                  {
                    identity: "161335",
                    kind: "observed",
                    runs: [],
                    originalFailedJob,
                  },
                ],
              }),
              stderr: successfulHelperControl,
            })
          },
        })
        const layer = keymaxxerGitHubLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer))
        const observation = yield* Effect.gen(function* () {
          const github = yield* GitHubService
          return yield* github.observeCiGate(acmeWidgets, {
            definitionIdentities: ["161335"],
            lastRunIdentities: { "161335": "100:1" },
            originalFailedRunIdentities: { "161335": "99:1" },
          })
        }).pipe(Effect.provide(layer))
        expect(observation.defaultBranch).toBe("main")
        expect(observation.observations[0]).toMatchObject({ originalFailedJob })
        expect(runs[0]?.command).toContain("observe-ci-gate")
        expect(runs[0]?.command).toContain(
          encodeArgument(
            JSON.stringify({
              definitionIdentities: ["161335"],
              lastRunIdentities: { "161335": "100:1" },
              originalFailedRunIdentities: { "161335": "99:1" },
            }),
          ),
        )
      }),
  )
})

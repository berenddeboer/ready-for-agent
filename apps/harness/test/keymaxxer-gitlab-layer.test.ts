import * as BunChildProcessSpawner from "@effect/platform-bun/BunChildProcessSpawner"
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import * as BunPath from "@effect/platform-bun/BunPath"
import { describe, expect, it } from "@effect/vitest"
import { Clock, Duration, Effect, Layer } from "effect"
import {
  GitLabProjectUnavailableError,
  type GitLabRepository,
  GitLabRequestError,
  GitLabService,
} from "@ready-for-agent/gitlab-service"
import {
  KeymaxxerService,
  type RunWithSecretsInput,
  keymaxxerError,
} from "@ready-for-agent/keymaxxer-service"
import { encodeArgument } from "../src/server/forge-helper-schemas.js"
import { keymaxxerGitLabLayer } from "../src/server/keymaxxer-gitlab-layer.js"

const platformLayer = BunChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.merge(BunFileSystem.layer, BunPath.layer)),
)

const gitlabLifecycleStub = {
  getOpenPullRequestNumber: () => Effect.succeed(1),
  findOpenPullRequestNumber: () => Effect.succeed(null),
  createDraftPullRequest: () => Effect.succeed(1),
  updateOpenDraftPullRequestCopy: () => Effect.succeed(null),
  countOpenNonDraftPullRequests: () => Effect.succeed(0),
  getPullRequestCheckStatus: () =>
    Effect.succeed({
      _tag: "succeeded" as const,
      terminalChecks: [],
      mergeability: "mergeable" as const,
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
} as const

const repository = {
  forge: "gitlab",
  forgeHost: "git.drupalcode.org",
  projectPath: "project/oauth_client",
} as const

const vaultAccount = "git.drupalcode.org/project/oauth_client"

describe("Keymaxxer-backed GitLab layer", () => {
  it.effect(
    "accepts an explicit zero count but rejects empty helper output",
    () =>
      Effect.gen(function* () {
        let stdout = " \n"
        const credentials = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITLAB_TOKEN_TEST"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: ({ timeoutMs, deadlineMs, command }) => {
            expect(timeoutMs).toBe(10_000)
            expect(deadlineMs).toBe(10_000)
            expect(command).toContain(encodeArgument(String(deadlineMs)))
            return Effect.succeed({ exitCode: 0, stdout, stderr: "" })
          },
        })
        const layer = keymaxxerGitLabLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(credentials), Layer.provide(platformLayer))
        yield* Effect.gen(function* () {
          const gitlab = yield* GitLabService
          const count = gitlab.countOpenNonDraftPullRequests(repository, {
            refreshDeadlineMs: (yield* Clock.currentTimeMillis) + 10_000,
          })
          expect(yield* Effect.flip(count)).toBeInstanceOf(GitLabRequestError)
          stdout = "0\n"
          expect(yield* count).toBe(0)
        }).pipe(Effect.provide(layer))
      }),
  )

  it.effect(
    "does not prompt Keymaxxer when a repository token is missing and falls back to ambient",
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
            return Effect.succeed({ exitCode: 0, stdout: "[]", stderr: "" })
          },
        })
        const layer = keymaxxerGitLabLayer({
          workspaceRoot: "/workspace",
          environment: { GITLAB_TOKEN: "ambient-token" },
          // Ambient path is exercised via real ambient layer with env token.
        }).pipe(Layer.provide(keymaxxerLayer), Layer.provide(platformLayer))

        // Without vault secret, ambient hasCredentials should be true.
        yield* Effect.gen(function* () {
          const gitlab = yield* GitLabService
          expect(yield* gitlab.hasCredentials(repository)).toBe(true)
        }).pipe(Effect.provide(layer))

        expect(addCalled).toBe(false)
        expect(runs).toHaveLength(0)
      }),
  )

  it.effect("selects vault secrets by forge-host/project-path account", () =>
    Effect.gen(function* () {
      const runs: RunWithSecretsInput[] = []
      const tokens = new Map([
        [
          "git.drupalcode.org/project/oauth_client",
          "GITLAB_TOKEN_DRUPAL_OAUTH",
        ],
        ["gitlab.example.com/group/app", "GITLAB_TOKEN_EXAMPLE_APP"],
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
          return Effect.succeed({ exitCode: 0, stdout: "[]", stderr: "" })
        },
      })
      const layer = keymaxxerGitLabLayer({ workspaceRoot: "/workspace" }).pipe(
        Layer.provide(keymaxxerLayer),
        Layer.provide(platformLayer),
      )

      yield* Effect.gen(function* () {
        const gitlab = yield* GitLabService
        yield* gitlab.listReadyIssues(repository)
        yield* gitlab.listReadyIssues({
          forge: "gitlab",
          forgeHost: "gitlab.example.com",
          projectPath: "group/app",
        })
      }).pipe(Effect.provide(layer))

      expect(runs.map(({ secrets }) => secrets)).toEqual([
        ["GITLAB_TOKEN_DRUPAL_OAUTH"],
        ["GITLAB_TOKEN_EXAMPLE_APP"],
      ])
      for (const run of runs) {
        expect(run.command).toContain('GITLAB_TOKEN="$')
        expect(run.command).toMatch(/list-ready-issues/)
      }
    }),
  )

  it.effect("vault secret takes precedence over ambient GITLAB_TOKEN", () =>
    Effect.gen(function* () {
      const runs: RunWithSecretsInput[] = []
      const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
        initialize: Effect.void,
        findSecret: ({ provider, account }) =>
          Effect.succeed(
            provider === "gitlab" && account === vaultAccount
              ? "GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"
              : null,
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
                url: "https://git.drupalcode.org/project/oauth_client/-/issues/7",
                createdAt: "2026-07-07T12:00:00.000Z",
                state: "OPEN",
                author: "alice",
                hierarchySupported: false,
                closingPullRequests: [],
                hasChildren: false,
                parentPosition: null,
                parent: null,
                blockedBy: [],
              },
            ]),
            stderr: "",
          })
        },
      })
      const layer = keymaxxerGitLabLayer({
        workspaceRoot: "/workspace",
        environment: { GITLAB_TOKEN: "must-not-be-used-in-harness" },
      }).pipe(Layer.provide(keymaxxerLayer), Layer.provide(platformLayer))

      const issues = yield* Effect.gen(function* () {
        const gitlab = yield* GitLabService
        return yield* gitlab.listReadyIssues(repository)
      }).pipe(Effect.provide(layer))

      expect(issues).toHaveLength(1)
      expect(issues[0]!.number).toBe(7)
      expect(runs).toHaveLength(1)
      expect(runs[0]!.secrets).toEqual(["GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"])
      expect(runs[0]!.command).toContain(
        'GITLAB_TOKEN="$GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"',
      )
    }),
  )

  it.effect("hasCredentials is true when vault holds the secret", () =>
    Effect.gen(function* () {
      const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
        initialize: Effect.void,
        findSecret: ({ account }) =>
          Effect.succeed(
            account === vaultAccount
              ? "GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"
              : null,
          ),
        findSecrets: () => Effect.die("not used"),
        hasSecret: () => Effect.die("not used"),
        addSecret: () => Effect.die("not used"),
        runWithSecrets: () => Effect.die("not used"),
      })
      const layer = keymaxxerGitLabLayer({ workspaceRoot: "/workspace" }).pipe(
        Layer.provide(keymaxxerLayer),
        Layer.provide(platformLayer),
      )

      yield* Effect.gen(function* () {
        const gitlab = yield* GitLabService
        expect(yield* gitlab.hasCredentials(repository)).toBe(true)
      }).pipe(Effect.provide(layer))
    }),
  )

  it.effect("maps helper exit code 2 to project unavailable", () =>
    Effect.gen(function* () {
      const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
        initialize: Effect.void,
        findSecret: () => Effect.succeed("GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"),
        findSecrets: () => Effect.die("not used"),
        hasSecret: () => Effect.die("not used"),
        addSecret: () => Effect.die("not used"),
        runWithSecrets: () =>
          Effect.succeed({ exitCode: 2, stdout: "", stderr: "" }),
      })
      const layer = keymaxxerGitLabLayer({ workspaceRoot: "/workspace" }).pipe(
        Layer.provide(keymaxxerLayer),
        Layer.provide(platformLayer),
      )

      const error = yield* Effect.gen(function* () {
        const gitlab = yield* GitLabService
        return yield* Effect.flip(gitlab.listReadyIssues(repository))
      }).pipe(Effect.provide(layer))

      expect(error).toBeInstanceOf(GitLabProjectUnavailableError)
    }),
  )

  it.effect(
    "verifyProject decodes JSON host rewrite from the vault helper",
    () =>
      Effect.gen(function* () {
        const sshGuess = {
          forge: "gitlab",
          forgeHost: "git.drupal.org",
          projectPath: "project/oauth_client",
        } as const
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: ({ account }) =>
            Effect.succeed(
              account === "git.drupal.org/project/oauth_client"
                ? "GITLAB_TOKEN_SSH_GUESS"
                : null,
            ),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () =>
            Effect.succeed({
              exitCode: 0,
              stdout: JSON.stringify({
                forge: "gitlab",
                forgeHost: "Git.DrupalCode.Org",
                projectPath: "project/oauth_client",
              }),
              stderr: "",
            }),
        })
        const layer = keymaxxerGitLabLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer), Layer.provide(platformLayer))

        const resolved = yield* Effect.gen(function* () {
          const gitlab = yield* GitLabService
          return yield* gitlab.verifyProject(sshGuess)
        }).pipe(Effect.provide(layer))

        expect(resolved).toEqual({
          forge: "gitlab",
          forgeHost: "git.drupalcode.org",
          projectPath: "project/oauth_client",
        })
      }),
  )

  it.effect(
    "verifyProject treats legacy ok helper stdout as no host change",
    () =>
      Effect.gen(function* () {
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () =>
            Effect.succeed({ exitCode: 0, stdout: "ok", stderr: "" }),
        })
        const layer = keymaxxerGitLabLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer), Layer.provide(platformLayer))

        const resolved = yield* Effect.gen(function* () {
          const gitlab = yield* GitLabService
          return yield* gitlab.verifyProject(repository)
        }).pipe(Effect.provide(layer))

        expect(resolved).toEqual(repository)
      }),
  )

  it.effect(
    "verifyProject maps invalid helper JSON to GitLabRequestError",
    () =>
      Effect.gen(function* () {
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () =>
            Effect.succeed({
              exitCode: 0,
              stdout: "not-json",
              stderr: "",
            }),
        })
        const layer = keymaxxerGitLabLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer), Layer.provide(platformLayer))

        const error = yield* Effect.gen(function* () {
          const gitlab = yield* GitLabService
          return yield* Effect.flip(gitlab.verifyProject(repository))
        }).pipe(Effect.provide(layer))

        expect(error).toBeInstanceOf(GitLabRequestError)
      }),
  )

  it.effect("maps helper non-zero exit to GitLabRequestError", () =>
    Effect.gen(function* () {
      const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
        initialize: Effect.void,
        findSecret: () => Effect.succeed("GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"),
        findSecrets: () => Effect.die("not used"),
        hasSecret: () => Effect.die("not used"),
        addSecret: () => Effect.die("not used"),
        runWithSecrets: () =>
          Effect.succeed({
            exitCode: 1,
            stdout: "",
            stderr: "permission denied",
          }),
      })
      const layer = keymaxxerGitLabLayer({ workspaceRoot: "/workspace" }).pipe(
        Layer.provide(keymaxxerLayer),
        Layer.provide(platformLayer),
      )

      const error = yield* Effect.gen(function* () {
        const gitlab = yield* GitLabService
        return yield* Effect.flip(gitlab.getAuthenticatedUserLogin(repository))
      }).pipe(Effect.provide(layer))

      expect(error).toBeInstanceOf(GitLabRequestError)
      expect(error.message).toContain("permission denied")
    }),
  )

  it.effect(
    "hasCredentials falls through to ambient when vault lookup fails",
    () =>
      Effect.gen(function* () {
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () =>
            Effect.fail(keymaxxerError("findSecret", "sidecar unavailable")),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () => Effect.die("not used"),
        })
        const layer = keymaxxerGitLabLayer({
          workspaceRoot: "/workspace",
          environment: { GITLAB_TOKEN: "ambient-token" },
        }).pipe(Layer.provide(keymaxxerLayer), Layer.provide(platformLayer))

        yield* Effect.gen(function* () {
          const gitlab = yield* GitLabService
          expect(yield* gitlab.hasCredentials(repository)).toBe(true)
        }).pipe(Effect.provide(layer))
      }),
  )

  // Real wall-clock budget: vault findSecret hangs until Duration elapses.
  it.live(
    "hasCredentials reaches ambient when vault findSecret hangs past budget",
    () =>
      Effect.gen(function* () {
        const started = Date.now()
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.never,
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () => Effect.die("not used"),
        })
        const layer = keymaxxerGitLabLayer({
          workspaceRoot: "/workspace",
          environment: { GITLAB_TOKEN: "ambient-token" },
          vaultMetadataBudget: Duration.millis(40),
        }).pipe(Layer.provide(keymaxxerLayer), Layer.provide(platformLayer))

        yield* Effect.gen(function* () {
          const gitlab = yield* GitLabService
          expect(yield* gitlab.hasCredentials(repository)).toBe(true)
          // Ambient-only probe never re-enters the hung vault path.
          expect(yield* gitlab.hasAmbientCredentials(repository)).toBe(true)
        }).pipe(Effect.provide(layer))
        expect(Date.now() - started).toBeLessThan(2_000)
      }),
  )

  it.effect(
    "hasCredentials fails open when vault is unavailable and ambient is absent",
    () =>
      Effect.gen(function* () {
        // Vault-only repos must keep polling membership during temporary Keymaxxer
        // outages (job-worker drops schedules on false).
        let ambientChecked = false
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () =>
            Effect.fail(keymaxxerError("findSecret", "sidecar unavailable")),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () => Effect.die("not used"),
        })
        const layer = keymaxxerGitLabLayer({
          workspaceRoot: "/workspace",
          // Force ambient credential probes to be a pure no (no glab/network).
          makeService: () => ({
            verifyProject: (repository) => Effect.succeed(repository),
            getAuthenticatedUserLogin: () => Effect.succeed("operator"),
            listReadyIssues: () => Effect.succeed([]),
            hasCredentials: () =>
              Effect.sync(() => {
                ambientChecked = true
                return false
              }),
            hasAmbientCredentials: () =>
              Effect.sync(() => {
                ambientChecked = true
                return false
              }),
            ...gitlabLifecycleStub,
          }),
          makeAnonymousService: () => ({
            verifyProject: (repository) => Effect.succeed(repository),
            getAuthenticatedUserLogin: () => Effect.succeed("anonymous"),
            listReadyIssues: () => Effect.succeed([]),
            hasCredentials: () => Effect.succeed(false),
            hasAmbientCredentials: () => Effect.succeed(false),
            ...gitlabLifecycleStub,
          }),
        }).pipe(Layer.provide(keymaxxerLayer), Layer.provide(platformLayer))

        yield* Effect.gen(function* () {
          const gitlab = yield* GitLabService
          // Probe failure is not a clean miss: treat as still credentialed and
          // do not consult ambient for membership (fail open).
          expect(yield* gitlab.hasCredentials(repository)).toBe(true)
        }).pipe(Effect.provide(layer))
        expect(ambientChecked).toBe(false)
      }),
  )

  // Real wall-clock budget: vault findSecret hangs until Duration elapses.
  it.live(
    "listReadyIssues reaches ambient when vault findSecret hangs past budget",
    () =>
      Effect.gen(function* () {
        const runs: RunWithSecretsInput[] = []
        let ambientListCalls = 0
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.never,
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) => {
            runs.push(input)
            return Effect.succeed({ exitCode: 0, stdout: "[]", stderr: "" })
          },
        })
        const layer = keymaxxerGitLabLayer({
          workspaceRoot: "/workspace",
          environment: { GITLAB_TOKEN: "ambient-token" },
          vaultMetadataBudget: Duration.millis(40),
          makeService: () => ({
            verifyProject: (repository) => Effect.succeed(repository),
            getAuthenticatedUserLogin: () => Effect.succeed("operator"),
            listReadyIssues: () => {
              ambientListCalls += 1
              return Effect.succeed([])
            },
            hasCredentials: () => Effect.succeed(true),
            hasAmbientCredentials: () => Effect.succeed(true),
            ...gitlabLifecycleStub,
          }),
        }).pipe(Layer.provide(keymaxxerLayer), Layer.provide(platformLayer))

        const started = Date.now()
        yield* Effect.gen(function* () {
          const gitlab = yield* GitLabService
          expect(yield* gitlab.listReadyIssues(repository)).toEqual([])
        }).pipe(Effect.provide(layer))
        expect(runs).toHaveLength(0)
        expect(ambientListCalls).toBe(1)
        expect(Date.now() - started).toBeLessThan(2_000)
      }),
  )

  it.effect("operations fall through to ambient when vault lookup fails", () =>
    Effect.gen(function* () {
      const runs: RunWithSecretsInput[] = []
      let ambientListCalls = 0
      const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
        initialize: Effect.void,
        findSecret: () =>
          Effect.fail(keymaxxerError("findSecret", "sidecar unavailable")),
        findSecrets: () => Effect.die("not used"),
        hasSecret: () => Effect.die("not used"),
        addSecret: () => Effect.die("not used"),
        runWithSecrets: (input) => {
          runs.push(input)
          return Effect.succeed({ exitCode: 0, stdout: "[]", stderr: "" })
        },
      })
      const layer = keymaxxerGitLabLayer({
        workspaceRoot: "/workspace",
        environment: { GITLAB_TOKEN: "ambient-token" },
        makeService: () => ({
          verifyProject: (repository) => Effect.succeed(repository),
          getAuthenticatedUserLogin: () => Effect.succeed("operator"),
          listReadyIssues: () => {
            ambientListCalls += 1
            return Effect.succeed([])
          },
          hasCredentials: () => Effect.succeed(true),
          hasAmbientCredentials: () => Effect.succeed(true),
          ...gitlabLifecycleStub,
        }),
      }).pipe(Layer.provide(keymaxxerLayer), Layer.provide(platformLayer))

      yield* Effect.gen(function* () {
        const gitlab = yield* GitLabService
        expect(yield* gitlab.listReadyIssues(repository)).toEqual([])
      }).pipe(Effect.provide(layer))
      expect(runs).toHaveLength(0)
      expect(ambientListCalls).toBe(1)
    }),
  )

  it.effect(
    "helper KeymaxxerError after a resolved secret stays fail-closed",
    () =>
      Effect.gen(function* () {
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () =>
            Effect.fail(keymaxxerError("runWithSecrets", "use denied")),
        })
        const layer = keymaxxerGitLabLayer({
          workspaceRoot: "/workspace",
          environment: { GITLAB_TOKEN: "must-not-fallback" },
        }).pipe(Layer.provide(keymaxxerLayer), Layer.provide(platformLayer))

        const error = yield* Effect.gen(function* () {
          const gitlab = yield* GitLabService
          return yield* Effect.flip(gitlab.listReadyIssues(repository))
        }).pipe(Effect.provide(layer))

        expect(error).toBeInstanceOf(GitLabRequestError)
        expect(error.message).toContain("list Ready-labeled Issues")
      }),
  )

  it.effect(
    "checks a merge-request branch through the vault secret and rehydrates dates",
    () =>
      Effect.gen(function* () {
        const runs: RunWithSecretsInput[] = []
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: ({ account }) =>
            Effect.succeed(
              account === vaultAccount
                ? "GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"
                : null,
            ),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) => {
            runs.push(input)
            return Effect.succeed({
              exitCode: 0,
              stdout: JSON.stringify({
                _tag: "failed",
                mergeability: "mergeable",
                baseRefName: "1.0.x",
                headPushedAt: "2026-07-20T10:04:00.000Z",
                headSha: "deadbeef",
                createdAt: "2026-07-20T10:00:00.000Z",
                isDraft: true,
                terminalChecks: [
                  {
                    externalId: "gitlab-job:2",
                    name: "phpunit",
                    outcome: "red",
                  },
                ],
              }),
              stderr: "",
            })
          },
        })
        const layer = keymaxxerGitLabLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer), Layer.provide(platformLayer))

        const status = yield* Effect.gen(function* () {
          const gitlab = yield* GitLabService
          return yield* gitlab.getPullRequestCheckStatus(
            repository,
            "rfa/project-oauth-client/42/wi-test",
          )
        }).pipe(Effect.provide(layer))

        expect(status).toEqual({
          _tag: "failed",
          mergeability: "mergeable",
          baseRefName: "1.0.x",
          headPushedAt: new Date("2026-07-20T10:04:00.000Z"),
          headSha: "deadbeef",
          createdAt: new Date("2026-07-20T10:00:00.000Z"),
          isDraft: true,
          terminalChecks: [
            {
              externalId: "gitlab-job:2",
              name: "phpunit",
              outcome: "red",
            },
          ],
        })
        expect(runs[0]?.command).toContain("get-pr-check-status")
        expect(runs[0]?.command).toContain('GITLAB_TOKEN="$')
        expect(runs[0]?.secrets).toEqual(["GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"])
      }),
  )

  it.effect("loads PR Status Check diagnostics through the vault secret", () =>
    Effect.gen(function* () {
      const runs: RunWithSecretsInput[] = []
      const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
        initialize: Effect.void,
        findSecret: ({ account }) =>
          Effect.succeed(
            account === vaultAccount
              ? "GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"
              : null,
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
                externalId: "gitlab-job:2",
                name: "phpunit",
                source: "gitlab-job",
                htmlUrl:
                  "https://git.drupalcode.org/project/oauth_client/-/jobs/2",
                logFetch: {
                  _tag: "ok",
                  excerpt: "FAIL: expected true\n",
                  localPath: null,
                },
              },
            ]),
            stderr: "",
          })
        },
      })
      const layer = keymaxxerGitLabLayer({ workspaceRoot: "/workspace" }).pipe(
        Layer.provide(keymaxxerLayer),
        Layer.provide(platformLayer),
      )

      const diagnostics = yield* Effect.gen(function* () {
        const gitlab = yield* GitLabService
        return yield* gitlab.getPrStatusCheckDiagnostics(
          repository,
          [{ externalId: "gitlab-job:2", name: "phpunit" }],
          { logDirectory: "/tmp/worktree/.ready-for-agent/status-check-logs" },
        )
      }).pipe(Effect.provide(layer))

      expect(diagnostics).toEqual([
        {
          externalId: "gitlab-job:2",
          name: "phpunit",
          source: "gitlab-job",
          htmlUrl: "https://git.drupalcode.org/project/oauth_client/-/jobs/2",
          logFetch: {
            _tag: "ok",
            excerpt: "FAIL: expected true\n",
            localPath: null,
          },
        },
      ])
      expect(runs[0]?.command).toContain("get-pr-status-check-diagnostics")
      expect(runs[0]?.secrets).toEqual(["GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"])
    }),
  )

  it.effect(
    "marks a merge request ready for review through the vault secret",
    () =>
      Effect.gen(function* () {
        const runs: RunWithSecretsInput[] = []
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: ({ account }) =>
            Effect.succeed(
              account === vaultAccount
                ? "GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"
                : null,
            ),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) => {
            runs.push(input)
            return Effect.succeed({
              exitCode: 0,
              stdout: JSON.stringify({ _tag: "ready" }),
              stderr: "",
            })
          },
        })
        const layer = keymaxxerGitLabLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer), Layer.provide(platformLayer))

        yield* Effect.gen(function* () {
          const gitlab = yield* GitLabService
          yield* gitlab.markPullRequestReadyForReview(
            repository,
            "rfa/project-oauth-client/42/wi-test",
          )
        }).pipe(Effect.provide(layer))

        expect(runs[0]?.command).toContain("mark-pr-ready-for-review")
        expect(runs[0]?.command).toContain('GITLAB_TOKEN="$')
        expect(runs[0]?.secrets).toEqual(["GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"])
      }),
  )

  it.effect("merges a merge request through the vault secret", () =>
    Effect.gen(function* () {
      const runs: RunWithSecretsInput[] = []
      const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
        initialize: Effect.void,
        findSecret: ({ account }) =>
          Effect.succeed(
            account === vaultAccount
              ? "GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"
              : null,
          ),
        findSecrets: () => Effect.die("not used"),
        hasSecret: () => Effect.die("not used"),
        addSecret: () => Effect.die("not used"),
        runWithSecrets: (input) => {
          runs.push(input)
          return Effect.succeed({
            exitCode: 0,
            stdout: JSON.stringify({ _tag: "merged" }),
            stderr: "",
          })
        },
      })
      const layer = keymaxxerGitLabLayer({ workspaceRoot: "/workspace" }).pipe(
        Layer.provide(keymaxxerLayer),
        Layer.provide(platformLayer),
      )

      const result = yield* Effect.gen(function* () {
        const gitlab = yield* GitLabService
        return yield* gitlab.mergePullRequest(
          repository,
          "rfa/project-oauth-client/42/wi-test",
        )
      }).pipe(Effect.provide(layer))

      expect(result).toEqual({ _tag: "merged" })
      expect(runs[0]?.command).toContain("merge-pull-request")
      expect(runs[0]?.command).toContain('GITLAB_TOKEN="$')
      expect(runs[0]?.secrets).toEqual(["GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"])
    }),
  )

  it.effect(
    "loads merge request lifecycle status through the vault secret",
    () =>
      Effect.gen(function* () {
        const runs: RunWithSecretsInput[] = []
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: ({ account }) =>
            Effect.succeed(
              account === vaultAccount
                ? "GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"
                : null,
            ),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) => {
            runs.push(input)
            return Effect.succeed({
              exitCode: 0,
              stdout: JSON.stringify({ _tag: "open" }),
              stderr: "",
            })
          },
        })
        const layer = keymaxxerGitLabLayer({
          workspaceRoot: "/workspace",
        }).pipe(Layer.provide(keymaxxerLayer), Layer.provide(platformLayer))

        const status = yield* Effect.gen(function* () {
          const gitlab = yield* GitLabService
          return yield* gitlab.getPullRequestLifecycleStatus(
            repository,
            "rfa/project-oauth-client/42/wi-test",
          )
        }).pipe(Effect.provide(layer))

        expect(status).toEqual({ _tag: "open" })
        expect(runs[0]?.command).toContain("get-pr-lifecycle-status")
        expect(runs[0]?.secrets).toEqual(["GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"])
      }),
  )

  it.effect("forwards CI Gate observation input to the observe helper", () =>
    Effect.gen(function* () {
      const runs: RunWithSecretsInput[] = []
      const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
        initialize: Effect.void,
        findSecret: () => Effect.succeed("GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"),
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
                  identity: "42",
                  kind: "observed",
                  runs: [
                    {
                      runIdentity: "47:12",
                      htmlUrl:
                        "https://git.drupalcode.org/project/oauth_client/-/pipelines/47",
                      headSha: "abc123",
                      headRef: "refs/heads/main",
                      event: "push",
                      createdAt: "2026-07-20T10:00:00.000Z",
                      updatedAt: null,
                      startedAt: null,
                      rawStatus: "completed",
                      rawConclusion: "success",
                    },
                  ],
                },
              ],
            }),
            stderr: "",
          })
        },
      })
      const layer = keymaxxerGitLabLayer({
        workspaceRoot: "/workspace",
      }).pipe(Layer.provide(keymaxxerLayer), Layer.provide(platformLayer))
      const observation = yield* Effect.gen(function* () {
        const gitlab = yield* GitLabService
        return yield* gitlab.observeCiGate(repository, {
          definitionIdentities: ["42"],
          lastRunIdentities: { "42": "47:12" },
        })
      }).pipe(Effect.provide(layer))
      expect(observation).toEqual({
        defaultBranch: "main",
        observations: [
          {
            identity: "42",
            kind: "observed",
            runs: [
              {
                runIdentity: "47:12",
                htmlUrl:
                  "https://git.drupalcode.org/project/oauth_client/-/pipelines/47",
                headSha: "abc123",
                headRef: "refs/heads/main",
                event: "push",
                createdAt: new Date("2026-07-20T10:00:00.000Z"),
                updatedAt: null,
                startedAt: null,
                rawStatus: "completed",
                rawConclusion: "success",
              },
            ],
          },
        ],
      })
      expect(runs[0]?.command).toContain("observe-ci-gate")
      expect(runs[0]?.command).toContain(
        encodeArgument(
          JSON.stringify({
            definitionIdentities: ["42"],
            lastRunIdentities: { "42": "47:12" },
          }),
        ),
      )
    }),
  )

  it.effect("lists CI Gate Definitions through the vault secret", () =>
    Effect.gen(function* () {
      const runs: RunWithSecretsInput[] = []
      const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
        initialize: Effect.void,
        findSecret: () => Effect.succeed("GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"),
        findSecrets: () => Effect.die("not used"),
        hasSecret: () => Effect.die("not used"),
        addSecret: () => Effect.die("not used"),
        runWithSecrets: (input) => {
          runs.push(input)
          return Effect.succeed({
            exitCode: 0,
            stdout: JSON.stringify([
              {
                identity: "42",
                displayLabel: "Project pipeline",
                kind: "project-pipeline",
                diagnosticMetadata: ".gitlab-ci.yml",
              },
            ]),
            stderr: "",
          })
        },
      })
      const layer = keymaxxerGitLabLayer({
        workspaceRoot: "/workspace",
      }).pipe(Layer.provide(keymaxxerLayer), Layer.provide(platformLayer))
      const catalog = yield* Effect.gen(function* () {
        const gitlab = yield* GitLabService
        return yield* gitlab.listCiGateCatalog(repository)
      }).pipe(Effect.provide(layer))
      expect(catalog).toEqual([
        {
          identity: "42",
          displayLabel: "Project pipeline",
          kind: "project-pipeline",
          diagnosticMetadata: ".gitlab-ci.yml",
        },
      ])
      expect(runs[0]?.command).toContain("list-ci-gate-catalog")
      expect(runs[0]?.secrets).toEqual(["GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"])
    }),
  )

  it.effect(
    "CI Gate and PR Status Check operations fall through to ambient when the vault misses",
    () =>
      Effect.gen(function* () {
        const runs: RunWithSecretsInput[] = []
        const ambient = { catalog: 0, observe: 0, checks: 0 }
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed(null),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: (input) => {
            runs.push(input)
            return Effect.succeed({ exitCode: 0, stdout: "[]", stderr: "" })
          },
        })
        const layer = keymaxxerGitLabLayer({
          workspaceRoot: "/workspace",
          environment: { GITLAB_TOKEN: "ambient-token" },
          makeService: () => ({
            verifyProject: (candidate) => Effect.succeed(candidate),
            getAuthenticatedUserLogin: () => Effect.succeed("operator"),
            listReadyIssues: () => Effect.succeed([]),
            hasCredentials: () => Effect.succeed(true),
            hasAmbientCredentials: () => Effect.succeed(true),
            ...gitlabLifecycleStub,
            listCiGateCatalog: () => {
              ambient.catalog += 1
              return Effect.succeed([
                {
                  identity: "ambient-def",
                  displayLabel: "Ambient pipeline",
                  kind: "project-pipeline",
                  diagnosticMetadata: null,
                },
              ])
            },
            observeCiGate: () => {
              ambient.observe += 1
              return Effect.succeed({
                defaultBranch: "ambient-main",
                observations: [],
              })
            },
            getPullRequestCheckStatus: () => {
              ambient.checks += 1
              return Effect.succeed({
                _tag: "succeeded" as const,
                terminalChecks: [],
                mergeability: "mergeable" as const,
                baseRefName: "main",
                headPushedAt: null,
                headSha: "ambient-head",
                createdAt: null,
                isDraft: null,
              })
            },
          }),
        }).pipe(Layer.provide(keymaxxerLayer), Layer.provide(platformLayer))

        const result = yield* Effect.gen(function* () {
          const gitlab = yield* GitLabService
          const catalog = yield* gitlab.listCiGateCatalog(repository)
          const observation = yield* gitlab.observeCiGate(repository, {
            definitionIdentities: ["ambient-def"],
            lastRunIdentities: {},
          })
          const status = yield* gitlab.getPullRequestCheckStatus(
            repository,
            "rfa/project-oauth-client/42/wi-test",
          )
          return { catalog, observation, status }
        }).pipe(Effect.provide(layer))

        expect(runs).toHaveLength(0)
        expect(ambient).toEqual({ catalog: 1, observe: 1, checks: 1 })
        expect(result.catalog[0]?.identity).toBe("ambient-def")
        expect(result.observation.defaultBranch).toBe("ambient-main")
        expect(result.status.headSha).toBe("ambient-head")
      }),
  )

  it.effect(
    "propagates helper decode errors for CI Gate catalog, observation, and PR Status Checks",
    () =>
      Effect.gen(function* () {
        const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
          initialize: Effect.void,
          findSecret: () => Effect.succeed("GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"),
          findSecrets: () => Effect.die("not used"),
          hasSecret: () => Effect.die("not used"),
          addSecret: () => Effect.die("not used"),
          runWithSecrets: () =>
            Effect.succeed({
              exitCode: 0,
              stdout: "not-json",
              stderr: "",
            }),
        })
        const layer = keymaxxerGitLabLayer({
          workspaceRoot: "/workspace",
          environment: { GITLAB_TOKEN: "must-not-fallback" },
        }).pipe(Layer.provide(keymaxxerLayer), Layer.provide(platformLayer))

        const errors = yield* Effect.gen(function* () {
          const gitlab = yield* GitLabService
          return {
            catalog: yield* Effect.flip(gitlab.listCiGateCatalog(repository)),
            observation: yield* Effect.flip(
              gitlab.observeCiGate(repository, {
                definitionIdentities: ["42"],
                lastRunIdentities: {},
              }),
            ),
            checks: yield* Effect.flip(
              gitlab.getPullRequestCheckStatus(
                repository,
                "rfa/project-oauth-client/42/wi-test",
              ),
            ),
          }
        }).pipe(Effect.provide(layer))

        expect(errors.catalog).toBeInstanceOf(GitLabRequestError)
        expect(errors.catalog.message).toContain("decode CI Gate catalog")
        expect(errors.observation).toBeInstanceOf(GitLabRequestError)
        expect(errors.observation.message).toContain(
          "decode CI Gate observation",
        )
        expect(errors.checks).toBeInstanceOf(GitLabRequestError)
        expect(errors.checks.message).toContain(
          "decode pull request check status",
        )
      }),
  )

  it.effect("retries a pipeline through the vault helper", () =>
    Effect.gen(function* () {
      const runs: RunWithSecretsInput[] = []
      const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
        initialize: Effect.void,
        findSecret: ({ account }) =>
          Effect.succeed(
            account === vaultAccount
              ? "GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"
              : null,
          ),
        findSecrets: () => Effect.die("not used"),
        hasSecret: () => Effect.die("not used"),
        addSecret: () => Effect.die("not used"),
        runWithSecrets: (input) => {
          runs.push(input)
          return Effect.succeed({ exitCode: 0, stdout: "ok", stderr: "" })
        },
      })
      const layer = keymaxxerGitLabLayer({ workspaceRoot: "/workspace" }).pipe(
        Layer.provide(keymaxxerLayer),
        Layer.provide(platformLayer),
      )

      yield* Effect.gen(function* () {
        const gitlab = yield* GitLabService
        const retryPipeline = (
          gitlab as {
            retryPipeline?: (
              repo: typeof repository,
              pipelineId: number,
            ) => Effect.Effect<void, unknown>
          }
        ).retryPipeline
        if (retryPipeline === undefined) {
          return yield* Effect.die("retryPipeline was dropped")
        }
        yield* retryPipeline(repository, 99)
      }).pipe(Effect.provide(layer))

      expect(runs).toHaveLength(1)
      expect(runs[0]?.command).toContain("retry-pipeline")
      expect(runs[0]?.command).toContain(encodeArgument("99"))
      expect(runs[0]?.secrets).toEqual(["GITLAB_TOKEN_PROJECT_OAUTH_CLIENT"])
    }),
  )

  it.effect("retries a pipeline through ambient when the vault misses", () =>
    Effect.gen(function* () {
      const calls: number[] = []
      const keymaxxerLayer = Layer.succeed(KeymaxxerService, {
        initialize: Effect.void,
        findSecret: () => Effect.succeed(null),
        findSecrets: () => Effect.die("not used"),
        hasSecret: () => Effect.die("not used"),
        addSecret: () => Effect.die("not used"),
        runWithSecrets: () => Effect.die("not used"),
      })
      const layer = keymaxxerGitLabLayer({
        workspaceRoot: "/workspace",
        environment: { GITLAB_TOKEN: "ambient-token" },
        makeService: () =>
          Object.assign(
            {
              verifyProject: (candidate: GitLabRepository) =>
                Effect.succeed(candidate),
              getAuthenticatedUserLogin: () => Effect.succeed("operator"),
              listReadyIssues: () => Effect.succeed([]),
              hasCredentials: () => Effect.succeed(true),
              hasAmbientCredentials: () => Effect.succeed(true),
              ...gitlabLifecycleStub,
            },
            {
              retryPipeline: (
                _repository: typeof repository,
                pipelineId: number,
              ) => {
                calls.push(pipelineId)
                return Effect.void
              },
            },
          ),
      }).pipe(Layer.provide(keymaxxerLayer), Layer.provide(platformLayer))

      yield* Effect.gen(function* () {
        const gitlab = yield* GitLabService
        const retryPipeline = (
          gitlab as {
            retryPipeline?: (
              repo: typeof repository,
              pipelineId: number,
            ) => Effect.Effect<void, unknown>
          }
        ).retryPipeline
        if (retryPipeline === undefined) {
          return yield* Effect.die("retryPipeline was dropped")
        }
        yield* retryPipeline(repository, 99)
      }).pipe(Effect.provide(layer))

      expect(calls).toEqual([99])
    }),
  )
})

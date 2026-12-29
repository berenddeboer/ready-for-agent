import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Duration, Effect, Layer, Logger } from "effect"
import { ChildProcess } from "effect/process"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { AgentBackend } from "@ready-for-agent/agent-backend"
import {
  AzureDevOpsRequestError,
  AzureDevOpsService,
  type AzureDevOpsServiceShape,
} from "@ready-for-agent/azure-devops-service"
import { DatabaseTest } from "@ready-for-agent/db/test"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import {
  makeRepositoryRecord,
  stubDbServiceLayer,
  testRepositoryId,
} from "@ready-for-agent/db-service/test"
import { formatUserFacingError } from "@ready-for-agent/forge-contract"
import {
  GitHubCliToken,
  GitHubRequestError,
  GitHubService,
  type GitHubServiceShape,
  githubCliLoginError,
  githubCliLoginRemedy,
} from "@ready-for-agent/github-service"
import {
  GitLabService,
  type GitLabServiceShape,
} from "@ready-for-agent/gitlab-service"
import { forgeIssueSource } from "@ready-for-agent/lifecycle-model"
import type { LinearService } from "@ready-for-agent/linear-service"
import type { LifecycleStepContext } from "../src/index.js"
import {
  CreatePrInvalidWorktreeContextError,
  CreatePrOpenCodeError,
  CreatePrPostconditionError,
  CreatePrSessionContextMissingError,
  CreatePrWorktreeContextMissingError,
  buildDeterministicPullRequestBody,
  buildDeterministicPullRequestTitle,
  buildHarnessPublicationFallbackCopy,
  createPr,
  makeWorkItemId,
  stubLinearServiceLayer,
  workItemBranchName,
} from "../src/index.js"
import {
  CheckoutExecution,
  localCheckoutExecution,
} from "../src/lib/checkout-execution.js"
import { afterEach, beforeEach, describe, expect, it } from "bun:test"

const TOKEN_VARIABLES = ["GITLAB_TOKEN", "AZURE_DEVOPS_EXT_PAT"] as const
const operatorTokens = TOKEN_VARIABLES.map((name) => process.env[name])
beforeEach(() => {
  for (const name of TOKEN_VARIABLES) delete process.env[name]
})
afterEach(() => {
  TOKEN_VARIABLES.forEach((name, index) => {
    const value = operatorTokens[index]
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  })
})

const PlatformLayer = BunServices.layer

const baseContext = (
  worktreePath: string | null,
  overrides: Partial<LifecycleStepContext> = {},
): LifecycleStepContext => ({
  workItemId: makeWorkItemId(),
  repositoryId: testRepositoryId,
  issueNumber: 91,
  issueTitle: "Add widgets endpoint",
  agentBackend: "opencode",
  model: "opencode/test-model",
  thinkingLevel: "high",
  reviewModel: "opencode/test-model",
  reviewThinkingLevel: "high",
  worktreePath,
  startingCommitOid: null,
  completionSummary: null,
  publicationTitle: "feat: add widgets endpoint",
  publicationBody:
    "Adds the widgets HTTP endpoint used by the dashboard.\n\nVerified with unit tests.\n\nCloses #91",
  sessionId: "ses_implement_session",
  ...overrides,
})

const stubDb = stubDbServiceLayer({
  listRepositories: Effect.succeed([
    makeRepositoryRecord({ localPath: "/repos/acme-widgets" }),
  ]),
})

type PushResult = { exitCode: number; stdout?: string; stderr?: string }

const pushSucceeds = () => ({ exitCode: 0 })

/** Runs every Git command for real, except that a push only gets a result. */
const stubPush = (
  push: (
    args: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
  ) => PushResult,
) =>
  Layer.succeed(CheckoutExecution, {
    ...localCheckoutExecution,
    spawn: (spawner, command) => {
      if (command._tag !== "StandardCommand" || !command.args.includes("push"))
        return localCheckoutExecution.spawn(spawner, command)
      const result = push(command.args, command.options.env ?? {})
      return localCheckoutExecution.spawn(
        spawner,
        ChildProcess.make(
          "sh",
          [
            "-c",
            `printf %s "$1"; printf %s "$2" >&2; exit ${result.exitCode}`,
            "sh",
            result.stdout ?? "",
            result.stderr ?? "",
          ],
          command.options,
        ),
      )
    },
  })

const addGitHubOrigin = (root: string) =>
  Bun.$`git remote add origin git@github.com:acme/widgets.git`.cwd(root).quiet()

const stubGitHub = (
  overrides: Partial<GitHubServiceShape> = {},
): Layer.Layer<GitHubService> =>
  Layer.succeed(
    GitHubService,
    GitHubService.of({
      getOpenPullRequestNumber: () => Effect.succeed(321),
      findOpenPullRequestNumber: () => Effect.succeed(null),
      createDraftPullRequest: () => Effect.succeed(321),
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
      observeAutomatedReviewEvidence: () =>
        Effect.succeed({
          _tag: "ambiguous" as const,
          reason: "Automated review evidence observation is not configured",
        }),
      getPullRequestLifecycleStatus: () =>
        Effect.succeed({ _tag: "open" as const }),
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
      getAuthenticatedUserLogin: () => Effect.succeed("test-operator"),
      listReadyIssues: () => Effect.succeed([]),
      observeSpecs: () => Effect.die("not used"),
      publishSpecFollowUps: () => Effect.die("not used"),
      ...overrides,
    }),
  )

const stubGitLab = (
  overrides: Partial<GitLabServiceShape> = {},
): Layer.Layer<GitLabService> =>
  Layer.succeed(GitLabService, {
    verifyProject: (repository) => Effect.succeed(repository),
    getAuthenticatedUserLogin: () => Effect.succeed("test-operator"),
    listReadyIssues: () => Effect.succeed([]),
    hasAmbientCredentials: () => Effect.succeed(true),
    getOpenPullRequestNumber: () => Effect.succeed(321),
    findOpenPullRequestNumber: () => Effect.succeed(null),
    createDraftPullRequest: () => Effect.succeed(321),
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
    ...overrides,
  } satisfies GitLabServiceShape)

const stubAzureDevOps = (
  overrides: Partial<AzureDevOpsServiceShape> = {},
): Layer.Layer<AzureDevOpsService> =>
  Layer.succeed(AzureDevOpsService, {
    verifyProject: (repository) => Effect.succeed(repository),
    getAuthenticatedUserLogin: () => Effect.succeed("test-operator"),
    listReadyIssues: () => Effect.succeed([]),
    listCiGateCatalog: () => Effect.succeed([]),
    observeCiGate: () =>
      Effect.succeed({ defaultBranch: "refs/heads/main", observations: [] }),
    hasAmbientCredentials: () => Effect.succeed(true),
    getOpenPullRequestNumber: () => Effect.succeed(321),
    findOpenPullRequestNumber: () => Effect.succeed(null),
    createDraftPullRequest: () => Effect.succeed(321),
    ensurePullRequestLinkedToIssue: () =>
      Effect.die(
        "Azure Boards Issue association is Azure DevOps Create PR only",
      ),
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
    ...overrides,
  } satisfies AzureDevOpsServiceShape)

const stubOpencode = (
  overrides: {
    continueTurn?: (input: {
      sessionId: string
      prompt: string
      cwd: string
      model: string
      thinkingLevel: string | null
      timeout?: Duration.Input
    }) => Effect.Effect<{ sessionId: string; assistantText: string }, never>
  } = {},
) =>
  Layer.succeed(
    AgentBackend,
    AgentBackend.of({
      startTurn: () =>
        Effect.succeed({ sessionId: "ses_start_unused", assistantText: "" }),
      continueTurn:
        overrides.continueTurn ??
        (() =>
          Effect.succeed({
            sessionId: "ses_implement_session",
            assistantText: "",
          })),
      inspect: () =>
        Effect.succeed({
          backend: { id: "opencode" as const, label: "OpenCode" },
          models: [],
        }),
    }),
  )

const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | DbService
    | GitHubService
    | GitLabService
    | AzureDevOpsService
    | AgentBackend
    | LinearService
  >,
  layers: {
    db?: Layer.Layer<DbService>
    /** Result of the push, or "real" to run it. Succeeds by default. */
    push?: Parameters<typeof stubPush>[0] | "real"
    githubToken?: typeof GitHubCliToken.Service
    opencode?: Layer.Layer<AgentBackend>
    github?: Layer.Layer<GitHubService>
    gitlab?: Layer.Layer<GitLabService>
    azureDevOps?: Layer.Layer<AzureDevOpsService>
    linear?: Layer.Layer<LinearService>
  } = {},
): Promise<A> =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        Layer.mergeAll(
          layers.db ?? stubDb,
          layers.github ?? stubGitHub(),
          layers.gitlab ?? stubGitLab(),
          layers.azureDevOps ?? stubAzureDevOps(),
          layers.push === "real"
            ? Layer.empty
            : stubPush(layers.push ?? pushSucceeds),
          Layer.succeed(
            GitHubCliToken,
            layers.githubToken ?? (() => Effect.succeed("ghp_operator")),
          ),
          layers.opencode ?? stubOpencode(),
          layers.linear ?? stubLinearServiceLayer(),
        ),
      ),
      Effect.provide(PlatformLayer),
    ),
  )

const withTemp = async (assert: (root: string) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "rfa-create-pr-"))
  try {
    // Minimal git repo so push can fail deterministically without a remote.
    const proc = Bun.spawn(
      ["git", "-c", "commit.gpgsign=false", "init", "-b", "main"],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    )
    await proc.exited
    await writeFile(join(root, "README.md"), "# test\n")
    await assert(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

describe("deterministic PR templates", () => {
  it("builds title and body with closing semantics", () => {
    expect(
      buildDeterministicPullRequestTitle({
        issueNumber: 91,
        issueTitle: "Add widgets",
      }),
    ).toBe("Add widgets")
    expect(buildDeterministicPullRequestBody(91)).toContain("Closes #91")
  })
})

describe("createPr", () => {
  it("rejects missing worktree context", async () => {
    const error = await run(createPr(baseContext(null)).pipe(Effect.flip))
    expect(error).toBeInstanceOf(CreatePrWorktreeContextMissingError)
  })

  it("rejects a worktree path that does not exist", async () => {
    const missing = join(tmpdir(), "rfa-create-pr-missing-worktree")
    const error = await run(createPr(baseContext(missing)).pipe(Effect.flip))
    expect(error).toBeInstanceOf(CreatePrInvalidWorktreeContextError)
  })

  it("creates a draft GitLab MR without calling GitHub", () =>
    withTemp(async (root) => {
      let githubCalls = 0
      let created: {
        headRefName: string
        title: string
        body: string
      } | null = null
      process.env.GITLAB_TOKEN = "glpat-operator"
      const pushes: Array<{
        args: readonly string[]
        env: Readonly<Record<string, string | undefined>>
      }> = []
      let agentCalls = 0
      const gitlabDb = stubDbServiceLayer({
        listRepositories: Effect.succeed([
          makeRepositoryRecord({
            forge: "gitlab",
            forgeHost: "git.drupalcode.org",
            projectPath: "project/widgets",
            localPath: "/repos/project-widgets",
          }),
        ]),
      })
      const context = baseContext(root, {
        issueNumber: 3601642,
        publicationTitle: "feat: refresh tokens",
        publicationBody: "Implements refresh.\n\nCloses #3601642",
      })
      const expectedBranch = workItemBranchName({
        projectPath: "project/widgets",
        issueNumber: 3601642,
        workItemId: context.workItemId,
      })

      const result = await run(createPr(context), {
        db: gitlabDb,
        github: stubGitHub({
          findOpenPullRequestNumber: () => {
            githubCalls += 1
            return Effect.succeed(null)
          },
          createDraftPullRequest: () => {
            githubCalls += 1
            return Effect.succeed(1)
          },
        }),
        gitlab: stubGitLab({
          findOpenPullRequestNumber: () => Effect.succeed(null),
          createDraftPullRequest: (_repository, input) => {
            created = input
            return Effect.succeed(91)
          },
          updateOpenDraftPullRequestCopy: () => Effect.succeed(91),
        }),
        push: (args, env) => {
          pushes.push({ args, env })
          return { exitCode: 0 }
        },
        opencode: stubOpencode({
          continueTurn: () => {
            agentCalls += 1
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText: "",
            })
          },
        }),
      })

      expect(result).toMatchObject({
        pullRequestNumber: 91,
        completion: "native",
        publicationTitle: "feat: refresh tokens",
        publicationBody: "Implements refresh.\n\nCloses #3601642",
      })
      expect(created).toEqual({
        headRefName: expectedBranch,
        title: "feat: refresh tokens",
        body: "Implements refresh.\n\nCloses #3601642",
      })
      expect(githubCalls).toBe(0)
      expect(agentCalls).toBe(0)
      expect(pushes).toHaveLength(1)
      const { args, env } = pushes[0]!
      expect(args.slice(-3)).toEqual([
        "push",
        "https://git.drupalcode.org/project/widgets.git",
        `${expectedBranch}:${expectedBranch}`,
      ])
      // Git reads the header from the environment, never from an argument.
      const basic = Buffer.from("oauth2:glpat-operator").toString("base64")
      expect(env.RFA_GIT_AUTHORIZATION).toBe(`Authorization: Basic ${basic}`)
      expect(args.join(" ")).not.toContain(basic)
      expect(args.join(" ")).not.toContain("glpat-operator")
    }))
  it("reuses an existing exact-branch open GitLab MR without creation", () =>
    withTemp(async (root) => {
      let createCalls = 0
      let githubCalls = 0
      let reconciled: { title: string; body: string } | null = null
      const gitlabDb = stubDbServiceLayer({
        listRepositories: Effect.succeed([
          makeRepositoryRecord({
            forge: "gitlab",
            forgeHost: "git.drupalcode.org",
            projectPath: "project/widgets",
            localPath: "/repos/project-widgets",
          }),
        ]),
      })
      const context = baseContext(root, {
        issueNumber: 3601642,
        publicationTitle: "feat: refresh tokens",
        publicationBody: "Implements refresh.\n\nCloses #3601642",
      })

      const result = await run(createPr(context), {
        db: gitlabDb,
        github: stubGitHub({
          findOpenPullRequestNumber: () => {
            githubCalls += 1
            return Effect.succeed(null)
          },
        }),
        gitlab: stubGitLab({
          findOpenPullRequestNumber: () => Effect.succeed(77),
          createDraftPullRequest: () => {
            createCalls += 1
            return Effect.succeed(91)
          },
          updateOpenDraftPullRequestCopy: (_repository, _branch, input) => {
            reconciled = input
            return Effect.succeed(77)
          },
        }),
        opencode: stubOpencode({
          continueTurn: () =>
            Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText: "",
            }),
        }),
      })

      expect(result).toMatchObject({
        pullRequestNumber: 77,
        completion: "native",
        publicationTitle: "feat: refresh tokens",
      })
      expect(createCalls).toBe(0)
      expect(githubCalls).toBe(0)
      expect(reconciled).toEqual({
        title: "feat: refresh tokens",
        body: "Implements refresh.\n\nCloses #3601642",
      })
    }))

  it("creates a draft Azure DevOps PR without calling GitHub", () =>
    withTemp(async (root) => {
      let githubCalls = 0
      let created: {
        headRefName: string
        title: string
        body: string
      } | null = null
      const linked: Array<{
        pullRequestNumber: number
        issueNumber: number
      }> = []
      process.env.AZURE_DEVOPS_EXT_PAT = "ado-operator"
      const pushes: Array<{
        args: readonly string[]
        env: Readonly<Record<string, string | undefined>>
      }> = []
      let agentCalls = 0
      const azureDevOpsDb = stubDbServiceLayer({
        listRepositories: Effect.succeed([
          makeRepositoryRecord({
            forge: "azure-devops",
            forgeHost: "dev.azure.com",
            projectPath: "acme/widgets",
            localPath: "/repos/acme-widgets",
          }),
        ]),
      })
      const context = baseContext(root, {
        issueNumber: 3601642,
        publicationTitle: "feat: refresh tokens",
        publicationBody: "Implements refresh.\n\nCloses #3601642",
      })
      const expectedBranch = workItemBranchName({
        projectPath: "acme/widgets",
        issueNumber: 3601642,
        workItemId: context.workItemId,
      })

      const result = await run(createPr(context), {
        db: azureDevOpsDb,
        github: stubGitHub({
          findOpenPullRequestNumber: () => {
            githubCalls += 1
            return Effect.succeed(null)
          },
          createDraftPullRequest: () => {
            githubCalls += 1
            return Effect.succeed(1)
          },
        }),
        azureDevOps: stubAzureDevOps({
          findOpenPullRequestNumber: () => Effect.succeed(null),
          createDraftPullRequest: (_repository, input) => {
            created = input
            return Effect.succeed(91)
          },
          ensurePullRequestLinkedToIssue: (
            _repository,
            pullRequestNumber,
            issueNumber,
          ) =>
            Effect.sync(() => {
              linked.push({ pullRequestNumber, issueNumber })
            }),
          updateOpenDraftPullRequestCopy: () => Effect.succeed(91),
        }),
        push: (args, env) => {
          pushes.push({ args, env })
          return { exitCode: 0 }
        },
        opencode: stubOpencode({
          continueTurn: () => {
            agentCalls += 1
            return Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText: "",
            })
          },
        }),
      })

      expect(result).toMatchObject({
        pullRequestNumber: 91,
        completion: "native",
        publicationTitle: "feat: refresh tokens",
        publicationBody: "Implements refresh.\n\nCloses #3601642",
      })
      expect(created).toEqual({
        headRefName: expectedBranch,
        title: "feat: refresh tokens",
        body: "Implements refresh.\n\nCloses #3601642",
      })
      expect(linked).toEqual([{ pullRequestNumber: 91, issueNumber: 3601642 }])
      expect(githubCalls).toBe(0)
      expect(agentCalls).toBe(0)
      expect(pushes).toHaveLength(1)
      const { args, env } = pushes[0]!
      expect(args.slice(-3)).toEqual([
        "push",
        "https://dev.azure.com/acme/widgets/_git/widgets",
        `${expectedBranch}:${expectedBranch}`,
      ])
      // Git reads the header from the environment, never from an argument.
      const basic = Buffer.from(":ado-operator").toString("base64")
      expect(env.RFA_GIT_AUTHORIZATION).toBe(`Authorization: Basic ${basic}`)
      expect(args.join(" ")).not.toContain(basic)
      expect(args.join(" ")).not.toContain("ado-operator")
    }))

  it("reuses an existing exact-branch open Azure DevOps PR without creation", () =>
    withTemp(async (root) => {
      let createCalls = 0
      let githubCalls = 0
      let reconciled: { title: string; body: string } | null = null
      const linked: Array<{
        pullRequestNumber: number
        issueNumber: number
      }> = []
      const azureDevOpsDb = stubDbServiceLayer({
        listRepositories: Effect.succeed([
          makeRepositoryRecord({
            forge: "azure-devops",
            forgeHost: "dev.azure.com",
            projectPath: "acme/widgets",
            localPath: "/repos/acme-widgets",
          }),
        ]),
      })
      const context = baseContext(root, {
        issueNumber: 3601642,
        publicationTitle: "feat: refresh tokens",
        publicationBody: "Implements refresh.\n\nCloses #3601642",
      })

      const result = await run(createPr(context), {
        db: azureDevOpsDb,
        github: stubGitHub({
          findOpenPullRequestNumber: () => {
            githubCalls += 1
            return Effect.succeed(null)
          },
        }),
        azureDevOps: stubAzureDevOps({
          findOpenPullRequestNumber: () => Effect.succeed(77),
          createDraftPullRequest: () => {
            createCalls += 1
            return Effect.succeed(91)
          },
          ensurePullRequestLinkedToIssue: (
            _repository,
            pullRequestNumber,
            issueNumber,
          ) =>
            Effect.sync(() => {
              linked.push({ pullRequestNumber, issueNumber })
            }),
          updateOpenDraftPullRequestCopy: (_repository, _branch, input) => {
            reconciled = input
            return Effect.succeed(77)
          },
        }),
        opencode: stubOpencode({
          continueTurn: () =>
            Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText: "",
            }),
        }),
      })

      expect(result).toMatchObject({
        pullRequestNumber: 77,
        completion: "native",
        publicationTitle: "feat: refresh tokens",
      })
      expect(createCalls).toBe(0)
      expect(githubCalls).toBe(0)
      expect(linked).toEqual([{ pullRequestNumber: 77, issueNumber: 3601642 }])
      expect(reconciled).toEqual({
        title: "feat: refresh tokens",
        body: "Implements refresh.\n\nCloses #3601642",
      })
    }))

  it("falls back to one Agent Turn with Azure DevOps guidance when no token is available", () =>
    withTemp(async (root) => {
      let continueInput: {
        sessionId: string
        prompt: string
        cwd: string
        model: string
        thinkingLevel: string | null
      } | null = null
      let agentRan = false
      const azureDevOpsDb = stubDbServiceLayer({
        listRepositories: Effect.succeed([
          makeRepositoryRecord({
            forge: "azure-devops",
            forgeHost: "dev.azure.com",
            projectPath: "acme/widgets",
            localPath: "/repos/acme-widgets",
          }),
        ]),
      })
      const context = baseContext(root, {
        sessionId: "ses_from_implement",
        issueNumber: 2039,
      })

      const result = await run(createPr(context), {
        db: azureDevOpsDb,
        azureDevOps: stubAzureDevOps({
          findOpenPullRequestNumber: () =>
            Effect.succeed(agentRan ? 654 : null),
          ensurePullRequestLinkedToIssue: () => Effect.void,
        }),
        opencode: stubOpencode({
          continueTurn: (input) => {
            continueInput = input
            agentRan = true
            return Effect.succeed({
              sessionId: input.sessionId,
              assistantText: "",
            })
          },
        }),
      })

      expect(result.pullRequestNumber).toBe(654)
      expect(result.completion).toBe("agent_fallback")
      expect(continueInput).not.toBeNull()
      expect(continueInput!.prompt).toContain("No Azure DevOps token available")
      expect(continueInput!.prompt).toContain("Azure DevOps API or push access")
      expect(continueInput!.prompt).toContain("AZURE_DEVOPS_EXT_PAT")
    }))

  it("reuses an existing exact-branch open PR without creation or Agent Turn", () =>
    withTemp(async (root) => {
      let createCalls = 0
      let continueCalls = 0
      let resolvedBranch: string | null = null
      let reconciledCopy: { title: string; body: string } | null = null
      const context = baseContext(root, {
        issueNumber: 2039,
        workItemId: makeWorkItemId(),
        publicationTitle: "feat: ship widgets",
        publicationBody: "Ships widgets for the dashboard.\n\nCloses #2039",
      })
      const expectedBranch = workItemBranchName({
        forge: "github",
        forgeHost: "github.com",
        projectPath: "acme/widgets",
        issueNumber: 2039,
        workItemId: context.workItemId,
      })

      const result = await run(createPr(context), {
        github: stubGitHub({
          findOpenPullRequestNumber: (_repository, branch) => {
            resolvedBranch = branch
            return Effect.succeed(777)
          },
          updateOpenDraftPullRequestCopy: (_repository, _branch, input) => {
            reconciledCopy = input
            return Effect.succeed(777)
          },
          createDraftPullRequest: () => {
            createCalls += 1
            return Effect.succeed(999)
          },
        }),
        opencode: stubOpencode({
          continueTurn: () => {
            continueCalls += 1
            return Effect.succeed({
              sessionId: "ses",
              assistantText: "",
            })
          },
        }),
      })

      expect(result.pullRequestNumber).toBe(777)
      expect(result.completion).toBe("native")
      expect(createCalls).toBe(0)
      expect(continueCalls).toBe(0)
      expect(resolvedBranch).toBe(expectedBranch)
      expect(reconciledCopy).toEqual({
        title: "feat: ship widgets",
        body: "Ships widgets for the dashboard.\n\nCloses #2039",
      })
    }))

  it("opens the hosting GitHub PR when Original Issue Source is GitLab", () =>
    withTemp(async (root) => {
      let githubLookups = 0
      let gitlabLookups = 0
      const context = baseContext(root, {
        issueNumber: 91,
        issueSource: forgeIssueSource({
          tracker: "gitlab",
          issueNumber: 91,
          url: "https://git.drupalcode.org/project/widgets/-/issues/91",
        }),
        publicationTitle: "feat: ship widgets",
        publicationBody: "Ships widgets.\n\nCloses #91",
      })

      const result = await run(createPr(context), {
        github: stubGitHub({
          findOpenPullRequestNumber: () => {
            githubLookups += 1
            return Effect.succeed(777)
          },
          createDraftPullRequest: () => Effect.succeed(999),
        }),
        gitlab: stubGitLab({
          findOpenPullRequestNumber: () => {
            gitlabLookups += 1
            return Effect.succeed(null)
          },
          createDraftPullRequest: () => Effect.succeed(1),
        }),
      })

      expect(result.pullRequestNumber).toBe(777)
      expect(githubLookups).toBeGreaterThan(0)
      expect(gitlabLookups).toBe(0)
    }))

  it("does not associate an Azure Boards Issue when Original Issue Source is GitHub", () =>
    withTemp(async (root) => {
      const linked: Array<{
        pullRequestNumber: number
        issueNumber: number
      }> = []
      const azureDevOpsDb = stubDbServiceLayer({
        listRepositories: Effect.succeed([
          makeRepositoryRecord({
            forge: "azure-devops",
            forgeHost: "dev.azure.com",
            projectPath: "acme/widgets",
            localPath: "/repos/acme-widgets",
          }),
        ]),
      })
      const context = baseContext(root, {
        issueNumber: 42,
        issueSource: forgeIssueSource({
          tracker: "github",
          issueNumber: 42,
          url: "https://github.com/acme/widgets/issues/42",
        }),
        publicationTitle: "feat: refresh tokens",
        publicationBody: "Implements refresh.\n\nCloses #42",
      })

      const result = await run(createPr(context), {
        db: azureDevOpsDb,
        azureDevOps: stubAzureDevOps({
          findOpenPullRequestNumber: () => Effect.succeed(77),
          ensurePullRequestLinkedToIssue: (
            _repository,
            pullRequestNumber,
            issueNumber,
          ) =>
            Effect.sync(() => {
              linked.push({ pullRequestNumber, issueNumber })
            }),
        }),
      })

      expect(result.pullRequestNumber).toBe(77)
      expect(linked).toEqual([])
    }))

  it("publishes a GitHub PR with a Linear Issue reference and posts the PR link", () =>
    withTemp(async (root) => {
      const workItemId = makeWorkItemId()
      const nativeId = "a1b2c3d4-e5f6-7890-abcd-ef1234567890"
      const issueUrl = "https://linear.app/acme/issue/ENG-123"
      const comments: Array<{ marker: string; body: string }> = []
      let reconciled: { title: string; body: string } | null = null
      const context = baseContext(root, {
        workItemId,
        issueNumber: 123,
        issueSource: {
          tracker: "linear",
          nativeId,
          displayId: "ENG-123",
          url: issueUrl,
        },
        publicationTitle: "feat: ship linear execution",
        publicationBody:
          "Implements Linear ENG-123 in the GitHub repository.\n\nCloses #123",
      })
      const result = await run(createPr(context), {
        github: stubGitHub({
          findOpenPullRequestNumber: () => Effect.succeed(777),
          updateOpenDraftPullRequestCopy: (_repository, _branch, input) => {
            reconciled = input
            return Effect.succeed(777)
          },
        }),
        linear: stubLinearServiceLayer({
          ensureMilestoneComment: (_id, marker, body) =>
            Effect.sync(() => {
              comments.push({ marker, body })
            }),
        }),
      })

      expect(result.pullRequestNumber).toBe(777)
      expect(reconciled?.body).toContain("Linear: ENG-123")
      expect(reconciled?.body).toContain(issueUrl)
      expect(reconciled?.body).not.toContain("Closes #123")
      expect(comments).toHaveLength(1)
      expect(comments[0]?.marker).toContain("pull-request")
      expect(comments[0]?.body).toContain(
        "https://github.com/acme/widgets/pull/777",
      )
    }))

  it("uses persisted harness fallback publication copy as the PR title and body", () =>
    withTemp(async (root) => {
      const workItemId = makeWorkItemId()
      const fallback = buildHarnessPublicationFallbackCopy({
        issueNumber: 2039,
        issueTitle: "Add widgets endpoint",
        workItemId,
      })
      let reconciled: { title: string; body: string } | null = null
      const result = await run(
        createPr(
          baseContext(root, {
            workItemId,
            issueNumber: 2039,
            publicationTitle: fallback.title,
            publicationBody: fallback.body,
          }),
        ),
        {
          github: stubGitHub({
            findOpenPullRequestNumber: () => Effect.succeed(321),
            updateOpenDraftPullRequestCopy: (_repository, _branch, input) => {
              reconciled = input
              return Effect.succeed(321)
            },
          }),
        },
      )
      expect(result.publicationTitle).toBe(fallback.title)
      expect(result.publicationBody).toBe(fallback.body)
      expect(reconciled).toEqual({
        title: fallback.title,
        body: fallback.body,
      })
    }))

  it("reuses an existing open PR when draft copy reconcile fails", () =>
    withTemp(async (root) => {
      let createCalls = 0
      const result = await run(
        createPr(
          baseContext(root, {
            issueNumber: 55,
            publicationTitle: "feat: x",
            publicationBody: "Body for issue 55.\n\nCloses #55",
          }),
        ),
        {
          github: stubGitHub({
            findOpenPullRequestNumber: () => Effect.succeed(55),
            updateOpenDraftPullRequestCopy: () =>
              Effect.fail(
                new GitHubRequestError({ message: "mutation rate limited" }),
              ),
            createDraftPullRequest: () => {
              createCalls += 1
              return Effect.succeed(999)
            },
          }),
        },
      )
      expect(result.pullRequestNumber).toBe(55)
      expect(result.completion).toBe("native")
      expect(createCalls).toBe(0)
    }))

  it("reuses an existing open Azure DevOps PR when draft copy reconcile fails", () =>
    withTemp(async (root) => {
      let createCalls = 0
      const azureDevOpsDb = stubDbServiceLayer({
        listRepositories: Effect.succeed([
          makeRepositoryRecord({
            forge: "azure-devops",
            forgeHost: "dev.azure.com",
            projectPath: "acme/widgets",
            localPath: "/repos/acme-widgets",
          }),
        ]),
      })
      const result = await run(
        createPr(
          baseContext(root, {
            issueNumber: 55,
            publicationTitle: "feat: x",
            publicationBody: "Body for issue 55.\n\nCloses #55",
          }),
        ),
        {
          db: azureDevOpsDb,
          azureDevOps: stubAzureDevOps({
            findOpenPullRequestNumber: () => Effect.succeed(55),
            updateOpenDraftPullRequestCopy: () =>
              Effect.fail(
                new AzureDevOpsRequestError({
                  message: "mutation rate limited",
                }),
              ),
            createDraftPullRequest: () => {
              createCalls += 1
              return Effect.succeed(999)
            },
            ensurePullRequestLinkedToIssue: () => Effect.void,
          }),
        },
      )
      expect(result.pullRequestNumber).toBe(55)
      expect(result.completion).toBe("native")
      expect(createCalls).toBe(0)
    }))

  it("native create succeeds without Agent Backend invocation", () =>
    withTemp(async (root) => {
      let continueCalls = 0
      let createCalls = 0
      let createdInput: {
        headRefName: string
        title: string
        body: string
      } | null = null
      // Push will fail without origin; simulate existing remote by making push
      // succeed is hard. Instead: find returns null first, create is called
      // after push fails... For native success we need push to succeed.
      // Use a fake remote: set push.default and remote via file remote?
      // Simpler: mock isn't available for git push. Use git remote to a bare
      // repo in temp.
      const bare = await mkdtemp(join(tmpdir(), "rfa-create-pr-bare-"))
      try {
        const initBare = Bun.spawn(
          ["git", "init", "--bare", "-b", "main", bare],
          { stdout: "pipe", stderr: "pipe" },
        )
        await initBare.exited
        const addRemote = Bun.spawn(["git", "remote", "add", "origin", bare], {
          cwd: root,
          stdout: "pipe",
          stderr: "pipe",
        })
        await addRemote.exited
        // Need a branch matching work item branch with a commit to push.
        const context = baseContext(root, {
          issueNumber: 2039,
          issueTitle: "Ship widgets",
          publicationTitle: "feat: ship widgets",
          publicationBody:
            "Ships the widgets feature end to end.\n\nCloses #2039",
          model: "opencode/create-pr-model",
          thinkingLevel: "max",
          maxDuration: Duration.minutes(12),
        })
        const branch = workItemBranchName({
          forge: "github",
          forgeHost: "github.com",
          projectPath: "acme/widgets",
          issueNumber: 2039,
          workItemId: context.workItemId,
        })
        for (const args of [
          ["config", "user.email", "test@example.com"],
          ["config", "user.name", "Test"],
          ["add", "README.md"],
          ["commit", "--no-verify", "-m", "init"],
          ["checkout", "-b", branch],
        ] as const) {
          const p = Bun.spawn(["git", "-c", "commit.gpgsign=false", ...args], {
            cwd: root,
            stdout: "pipe",
            stderr: "pipe",
          })
          await p.exited
        }

        let findCalls = 0
        const result = await run(createPr(context), {
          // Ambient push: real git against local bare remote.
          push: "real",
          github: stubGitHub({
            findOpenPullRequestNumber: () => {
              findCalls += 1
              // Before create: none; after create: exists.
              return Effect.succeed(findCalls >= 2 ? 555 : null)
            },
            createDraftPullRequest: (repository, input) => {
              createCalls += 1
              createdInput = input
              expect(repository).toEqual({
                forge: "github",
                forgeHost: "github.com",
                projectPath: "acme/widgets",
              })
              return Effect.succeed(555)
            },
          }),
          opencode: stubOpencode({
            continueTurn: () => {
              continueCalls += 1
              return Effect.succeed({
                sessionId: "ses",
                assistantText: "",
              })
            },
          }),
        })

        expect(result.pullRequestNumber).toBe(555)
        expect(result.completion).toBe("native")
        expect(continueCalls).toBe(0)
        expect(createCalls).toBe(1)
        expect(createdInput).not.toBeNull()
        expect(createdInput!.headRefName).toBe(branch)
        expect(createdInput!.title).toBe("feat: ship widgets")
        expect(createdInput!.body).toContain("Ships the widgets feature")
        expect(createdInput!.body).toContain("Closes #2039")
        expect(createdInput!.body).not.toContain("Automated draft pull request")
      } finally {
        await rm(bare, { recursive: true, force: true })
      }
    }))

  it.each([
    [
      "[rejected] example (non-fast-forward)",
      "remote branch has newer commits",
    ],
    ["pre-push hook failed", "hook blocked the push"],
    ["Could not resolve host", "could not reach the remote"],
  ])("classifies %s without exposing git output", (stderr, reason) =>
    withTemp(async (root) => {
      let prompt = ""
      await addGitHubOrigin(root)
      await run(createPr(baseContext(root)), {
        push: () => ({
          exitCode: 1,
          stdout: "private-value",
          stderr: `${stderr} private-value`,
        }),
        github: stubGitHub({
          findOpenPullRequestNumber: () => Effect.succeed(prompt ? 654 : null),
        }),
        opencode: stubOpencode({
          continueTurn: (input) => {
            prompt = input.prompt
            return Effect.succeed({
              sessionId: input.sessionId,
              assistantText: "",
            })
          },
        }),
      })
      expect(prompt).toContain(reason)
      expect(prompt).not.toContain("private-value")
    }),
  )

  it("stops on GitHub push rejection without forwarding token-bearing output", () =>
    withTemp(async (root) => {
      await addGitHubOrigin(root)
      const error = await run(createPr(baseContext(root)).pipe(Effect.flip), {
        push: () => ({
          exitCode: 128,
          stdout: "private",
          stderr: "fatal: Authentication failed for private",
        }),
        github: stubGitHub({
          findOpenPullRequestNumber: () => Effect.succeed(null),
        }),
        opencode: stubOpencode({
          continueTurn: () => Effect.die("no agent retry"),
        }),
      })
      expect(error).toMatchObject({
        _tag: "CreatePrCredentialError",
        message: `GitHub rejected the push to acme/widgets with your GitHub CLI login. The login expired or was revoked. ${githubCliLoginRemedy()}`,
      })
    }))

  it("stops before native push or agent fallback without a GitHub CLI login", () =>
    withTemp(async (root) => {
      await addGitHubOrigin(root)
      const error = await run(createPr(baseContext(root)).pipe(Effect.flip), {
        githubToken: () =>
          Effect.fail(githubCliLoginError("The GitHub CLI has no login.")),
        push: () => {
          throw new Error("must not push")
        },
        github: stubGitHub({
          findOpenPullRequestNumber: () => Effect.succeed(null),
        }),
      })
      expect(error).toMatchObject({
        _tag: "CreatePrCredentialError",
        message: "The GitHub CLI has no login.",
      })
    }))

  it("accepts create number when post-create soft lookup fails", () =>
    withTemp(async (root) => {
      let continueCalls = 0
      let findCalls = 0
      const logs: unknown[] = []
      const logger = Logger.make(({ message }) => {
        logs.push(message)
      })
      const leaf = Object.assign(new Error("self-signed certificate"), {
        code: "SELF_SIGNED_CERT_IN_CHAIN",
      })
      const result = await Effect.runPromise(
        createPr(baseContext(root)).pipe(
          Effect.provide(
            Layer.mergeAll(
              stubDb,
              stubGitHub({
                findOpenPullRequestNumber: () => {
                  findCalls += 1
                  if (findCalls === 1) {
                    return Effect.succeed(null)
                  }
                  return Effect.fail(
                    new GitHubRequestError({
                      message: "lookup timeout",
                      cause: leaf,
                      code: "SELF_SIGNED_CERT_IN_CHAIN",
                    }),
                  )
                },
                createDraftPullRequest: () => Effect.succeed(444),
              }),
              stubGitLab(),
              stubPush(pushSucceeds),
              stubOpencode({
                continueTurn: () => {
                  continueCalls += 1
                  return Effect.succeed({
                    sessionId: "ses",
                    assistantText: "",
                  })
                },
              }),
              Logger.layer([logger]),
            ),
          ),
          Effect.provide(PlatformLayer),
        ),
      )

      expect(result.pullRequestNumber).toBe(444)
      expect(result.completion).toBe("native")
      expect(continueCalls).toBe(0)
      expect(logs).toContainEqual([
        "Soft open-PR lookup failed; treating as not found",
        expect.objectContaining({
          step: "create_pr",
          code: "SELF_SIGNED_CERT_IN_CHAIN",
          causeChain: expect.arrayContaining([
            expect.objectContaining({
              name: "GitHubRequestError",
              code: "SELF_SIGNED_CERT_IN_CHAIN",
              message: "lookup timeout",
            }),
            expect.objectContaining({
              code: "SELF_SIGNED_CERT_IN_CHAIN",
              message: "self-signed certificate",
            }),
          ]),
        }),
      ])
    }))

  it("treats indeterminate create as success when lookup finds the PR", () =>
    withTemp(async (root) => {
      const bare = await mkdtemp(join(tmpdir(), "rfa-create-pr-bare-"))
      try {
        const initBare = Bun.spawn(
          ["git", "init", "--bare", "-b", "main", bare],
          { stdout: "pipe", stderr: "pipe" },
        )
        await initBare.exited
        await Bun.spawn(["git", "remote", "add", "origin", bare], {
          cwd: root,
          stdout: "pipe",
          stderr: "pipe",
        }).exited

        const context = baseContext(root, { issueNumber: 42 })
        const branch = workItemBranchName({
          forge: "github",
          forgeHost: "github.com",
          projectPath: "acme/widgets",
          issueNumber: 42,
          workItemId: context.workItemId,
        })
        for (const args of [
          ["config", "user.email", "test@example.com"],
          ["config", "user.name", "Test"],
          ["add", "README.md"],
          ["commit", "--no-verify", "-m", "init"],
          ["checkout", "-b", branch],
        ] as const) {
          await Bun.spawn(["git", "-c", "commit.gpgsign=false", ...args], {
            cwd: root,
            stdout: "pipe",
            stderr: "pipe",
          }).exited
        }

        let continueCalls = 0
        let findPhase = 0
        const result = await run(createPr(context), {
          push: "real",
          github: stubGitHub({
            // Existence uses findOpenPullRequestNumber (null until after create).
            updateOpenDraftPullRequestCopy: () => Effect.succeed(888),
            findOpenPullRequestNumber: () => {
              findPhase += 1
              // 1: initial existence → none; later soft re-lookup after failed create → found.
              if (findPhase === 1) return Effect.succeed(null)
              return Effect.succeed(888)
            },
            createDraftPullRequest: () =>
              Effect.fail(
                new GitHubRequestError({
                  message: "timeout after create",
                }),
              ),
          }),
          opencode: stubOpencode({
            continueTurn: () => {
              continueCalls += 1
              return Effect.succeed({
                sessionId: "ses",
                assistantText: "",
              })
            },
          }),
        })

        expect(result.pullRequestNumber).toBe(888)
        expect(result.completion).toBe("native")
        expect(continueCalls).toBe(0)
        expect(findPhase).toBeGreaterThanOrEqual(2)
      } finally {
        await rm(bare, { recursive: true, force: true })
      }
    }))

  it("falls back to one Agent Turn when native create fails", () =>
    withTemp(async (root) => {
      let continueInput: {
        sessionId: string
        prompt: string
        cwd: string
        model: string
        thinkingLevel: string | null
      } | null = null
      let agentRan = false

      const context = baseContext(root, {
        sessionId: "ses_from_implement",
        issueNumber: 2039,
        model: "opencode/create-pr-model",
        thinkingLevel: "max",
      })

      const result = await run(createPr(context), {
        github: stubGitHub({
          findOpenPullRequestNumber: () =>
            Effect.succeed(agentRan ? 654 : null),
          createDraftPullRequest: () =>
            Effect.fail(
              new GitHubRequestError({ message: "draft create rejected" }),
            ),
        }),
        opencode: stubOpencode({
          continueTurn: (input) => {
            continueInput = input
            agentRan = true
            return Effect.succeed({
              sessionId: input.sessionId,
              assistantText: "",
            })
          },
        }),
      })

      expect(result.pullRequestNumber).toBe(654)
      expect(result.completion).toBe("agent_fallback")
      expect(continueInput).not.toBeNull()
      expect(continueInput!.sessionId).toBe("ses_from_implement")
      expect(continueInput!.cwd).toBe(root)
      expect(continueInput!.model).toBe("opencode/create-pr-model")
      expect(continueInput!.prompt).toContain(
        "Bounded native failure diagnostics",
      )
      expect(continueInput!.prompt).toContain("createDraftPullRequest failed")
      expect(continueInput!.prompt).toContain("Use this exact title and body")
      expect(continueInput!.prompt).toContain(context.publicationTitle!)
      expect(continueInput!.prompt).toContain("Closes #2039")
      expect(continueInput!.prompt).toContain(
        "Use the gh CLI with its existing login",
      )
    }))

  it("falls back when the push fails with no remote", () =>
    withTemp(async (root) => {
      let agentRan = false
      let prompt = ""
      const result = await run(createPr(baseContext(root)), {
        push: "real",
        github: stubGitHub({
          findOpenPullRequestNumber: () =>
            Effect.succeed(agentRan ? 111 : null),
        }),
        opencode: stubOpencode({
          continueTurn: (input) => {
            agentRan = true
            prompt = input.prompt
            return Effect.succeed({
              sessionId: input.sessionId,
              assistantText: "",
            })
          },
        }),
      })

      expect(result.pullRequestNumber).toBe(111)
      expect(result.completion).toBe("agent_fallback")
      expect(prompt).toContain("git push failed")
    }))

  it("fails when native and fallback both leave no matching PR", () =>
    withTemp(async (root) => {
      const error = await run(createPr(baseContext(root)).pipe(Effect.flip), {
        github: stubGitHub({
          findOpenPullRequestNumber: () => Effect.succeed(null),
          createDraftPullRequest: () =>
            Effect.fail(
              new GitHubRequestError({
                message: "Failed to create draft pull request for acme/widgets",
                statusCode: 422,
                cause: Object.assign(
                  new Error(
                    "Failed to create draft pull request for acme/widgets: Validation Failed",
                  ),
                  { statusCode: 422 },
                ),
              }),
            ),
          getOpenPullRequestNumber: () =>
            Effect.fail(
              new GitHubRequestError({ message: "No open pull request found" }),
            ),
        }),
        opencode: stubOpencode({
          continueTurn: () =>
            Effect.succeed({
              sessionId: "ses_implement_session",
              assistantText: "",
            }),
        }),
      })
      expect(error).toBeInstanceOf(CreatePrPostconditionError)
      const flattened = formatUserFacingError(error)
      expect(flattened).toContain("HTTP 422")
      expect(error.diagnostics).toContain("HTTP 422")
    }))

  it("stops without an agent retry when GitHub no longer accepts the login", () =>
    withTemp(async (root) => {
      const error = await run(createPr(baseContext(root)).pipe(Effect.flip), {
        github: stubGitHub({
          findOpenPullRequestNumber: () => Effect.succeed(null),
          createDraftPullRequest: () =>
            Effect.fail(
              new GitHubRequestError({
                message: `Bad credentials. ${githubCliLoginRemedy()}`,
                statusCode: 401,
              }),
            ),
        }),
        opencode: stubOpencode({
          continueTurn: () => Effect.die("no agent retry"),
        }),
      })
      expect(error).toMatchObject({
        _tag: "CreatePrCredentialError",
        message: expect.stringContaining("gh auth login"),
      })
    }))

  it("requires Session context only for agent fallback", () =>
    withTemp(async (root) => {
      const error = await run(
        createPr(baseContext(root, { sessionId: null })).pipe(Effect.flip),
        {
          github: stubGitHub({
            findOpenPullRequestNumber: () => Effect.succeed(null),
            createDraftPullRequest: () =>
              Effect.fail(
                new GitHubRequestError({ message: "create unavailable" }),
              ),
          }),
        },
      )
      expect(error).toBeInstanceOf(CreatePrSessionContextMissingError)
    }))

  it("maps OpenCode failure during fallback", () =>
    withTemp(async (root) => {
      const error = await run(createPr(baseContext(root)).pipe(Effect.flip), {
        github: stubGitHub({
          findOpenPullRequestNumber: () => Effect.succeed(null),
          createDraftPullRequest: () =>
            Effect.fail(
              new GitHubRequestError({ message: "native create failed" }),
            ),
        }),
        opencode: Layer.succeed(
          AgentBackend,
          AgentBackend.of({
            startTurn: () => Effect.die("unused"),
            continueTurn: () =>
              Effect.fail({
                _tag: "AgentBackendExitError",
                exitCode: 2,
                cwd: root,
                message: "OpenCode failed with exit code 2",
              } as never),
            inspect: () =>
              Effect.succeed({
                backend: { id: "opencode" as const, label: "OpenCode" },
                models: [],
              }),
          }),
        ),
      })
      expect(error).toBeInstanceOf(CreatePrOpenCodeError)
    }))
})

it("stamps publication copy seeded from HEAD with the Effect Clock", () =>
  withTemp(async (root) => {
    await Bun.$`git -c commit.gpgsign=false -c user.name=Test -c user.email=test@example.org commit -q --allow-empty -m ${"feat: widgets\n\nAdds the widgets endpoint used by the dashboard."}`
      .cwd(root)
      .quiet()
    const workItemId = makeWorkItemId()
    await run(
      Effect.gen(function* () {
        const db = yield* DbService
        const sql = yield* SqlClient.SqlClient
        const repository = yield* db.addRepository({
          forge: "github",
          forgeHost: "github.com",
          projectPath: "acme/widgets",
          localPath: root,
          isBare: false,
        })
        yield* sql.unsafe(
          `INSERT INTO work_item (
             id, repository_id, issue_number, state, state_ready_at,
             created_at, updated_at
           ) VALUES (?, ?, 91, 'create_pr', 1, 1, 1)`,
          [workItemId, repository.id],
        )
        yield* TestClock.setTime(2_000_000)
        // The push fails because the repository has no remote. The copy is
        // saved before that.
        yield* createPr(
          baseContext(root, {
            workItemId,
            repositoryId: repository.id,
            publicationTitle: null,
            publicationBody: null,
          }),
        ).pipe(Effect.exit)
        expect(
          yield* sql.unsafe(
            "SELECT publication_title, updated_at FROM work_item WHERE id = ?",
            [workItemId],
          ),
        ).toEqual([
          { publication_title: "feat: widgets", updated_at: 2_000_000 },
        ])
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            DbServiceLive.pipe(Layer.provideMerge(DatabaseTest)),
            TestClock.layer(),
          ),
        ),
      ),
    )
  }))

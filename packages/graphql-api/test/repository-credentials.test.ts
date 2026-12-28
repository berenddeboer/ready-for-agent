import { Effect, Layer, ManagedRuntime, Random, Stream } from "effect"
import { AZURE_DEVOPS_PAT_ENV_VAR } from "@ready-for-agent/azure-devops-service"
import { DatabaseTest } from "@ready-for-agent/db/test"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import {
  makeRepositoryRecord,
  stubDbServiceLayer,
} from "@ready-for-agent/db-service/test"
import {
  GitLabService,
  type GitLabServiceShape,
} from "@ready-for-agent/gitlab-service"
import {
  LINEAR_API_KEY_CREATION_URL,
  LINEAR_API_KEY_ENV_VAR,
} from "@ready-for-agent/linear-service"
import { QueueService } from "@ready-for-agent/queue-service"
import { stubQueueService } from "@ready-for-agent/queue-service/test"
import { ISSUE_REFRESH_QUEUE } from "../src/lib/issue-polling.js"
import {
  activatePollingIfCredentialed,
  checkRepositoryCredential,
  linearCredential,
  repositoryCredential,
} from "../src/lib/repository-credentials.js"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"

const githubRepo = makeRepositoryRecord({
  id: "repo-01J00000000000000000000010",
  forge: "github",
  forgeHost: "github.com",
  projectPath: "acme/widgets",
})

const gitlabRepo = makeRepositoryRecord({
  id: "repo-01J00000000000000000000011",
  forge: "gitlab",
  forgeHost: "git.example.com",
  projectPath: "group/widgets",
})

const azureDevOpsRepo = makeRepositoryRecord({
  id: "repo-01J00000000000000000000012",
  forge: "azure-devops",
  forgeHost: "dev.azure.com",
  projectPath: "acme/widgets",
})

const linearTrackedRepo = makeRepositoryRecord({
  id: "repo-01J00000000000000000000013",
  forge: "github",
  forgeHost: "github.com",
  projectPath: "acme/widgets",
  issueTracker: "linear",
})

const NAMES = [AZURE_DEVOPS_PAT_ENV_VAR, LINEAR_API_KEY_ENV_VAR]
const previous = new Map<string, string | undefined>()

beforeEach(() => {
  for (const name of NAMES) {
    previous.set(name, process.env[name])
    delete process.env[name]
  }
})

afterEach(() => {
  for (const [name, value] of previous) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

const gitlabLayer = (hasAmbientCredentials: () => boolean) =>
  Layer.succeed(GitLabService, {
    hasAmbientCredentials: () => Effect.sync(hasAmbientCredentials),
  } as Partial<GitLabServiceShape> as GitLabServiceShape)

describe("credential setup", () => {
  test("a GitHub Repository uses the GitHub CLI login, whatever was saved before", () => {
    for (const saved of [true, false, null])
      expect(repositoryCredential(githubRepo, saved)).toEqual({
        repositoryId: githubRepo.id,
        configured: true,
        setupInstructions: expect.stringContaining(
          "gh auth login --hostname github.com",
        ),
        tokenCreationUrl: null,
      })
  })

  test("a GitLab Repository names glab for its own instance", () => {
    const credential = repositoryCredential(gitlabRepo, false)
    expect(credential.configured).toBe(false)
    expect(credential.setupInstructions).toContain(
      "glab auth login --hostname git.example.com",
    )
    const creationUrl = new URL(credential.tokenCreationUrl ?? "")
    expect(`${creationUrl.origin}${creationUrl.pathname}`).toBe(
      "https://git.example.com/-/user_settings/personal_access_tokens",
    )
    expect(creationUrl.searchParams.get("scopes")).toBe("api,write_repository")
    expect(creationUrl.searchParams.get("description")).toContain(
      "docs/forge-token-scopes.md",
    )
  })

  test("an Azure DevOps Repository names its environment variable", () => {
    expect(repositoryCredential(azureDevOpsRepo, null)).toEqual({
      repositoryId: azureDevOpsRepo.id,
      configured: null,
      setupInstructions: expect.stringContaining(AZURE_DEVOPS_PAT_ENV_VAR),
      tokenCreationUrl: "https://dev.azure.com/acme/_usersSettings/tokens",
    })
  })

  test("Linear names its own environment variable", () => {
    expect(linearCredential(false)).toEqual({
      configured: false,
      setupInstructions: expect.stringContaining(LINEAR_API_KEY_ENV_VAR),
      creationUrl: LINEAR_API_KEY_CREATION_URL,
    })
  })
})

describe("activatePollingIfCredentialed", () => {
  test.each([
    ["GitHub, whose login every operation checks", githubRepo, {}, true],
    ["GitLab with a login", gitlabRepo, { gitlab: true }, true],
    ["GitLab without a login", gitlabRepo, {}, false],
    [
      "Azure DevOps with a token",
      azureDevOpsRepo,
      { env: { [AZURE_DEVOPS_PAT_ENV_VAR]: "pat-value" } },
      true,
    ],
    [
      "Azure DevOps with a blank token",
      azureDevOpsRepo,
      { env: { [AZURE_DEVOPS_PAT_ENV_VAR]: " " } },
      false,
    ],
    ["Azure DevOps without a token", azureDevOpsRepo, {}, false],
    [
      "Linear with a key",
      linearTrackedRepo,
      { env: { [LINEAR_API_KEY_ENV_VAR]: "lin_api_test" } },
      true,
    ],
    [
      "Linear without a key, despite the GitHub login",
      linearTrackedRepo,
      {},
      false,
    ],
  ] as const)("%s", async (_name, repository, given, activates) => {
    const { gitlab, env }: { gitlab?: boolean; env?: Record<string, string> } =
      given
    Object.assign(process.env, env)
    const activated: unknown[] = []
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(
        Layer.succeed(
          QueueService,
          stubQueueService({
            enqueue: (queue, payload) =>
              Effect.sync(() => {
                if (queue === ISSUE_REFRESH_QUEUE) activated.push(payload)
                return "job-1" as never
              }),
            ensureKeyed: () =>
              Effect.succeed({ jobId: "job-1" as never, created: true }),
          }),
        ),
        stubDbServiceLayer({}),
        gitlabLayer(() => gitlab ?? false),
      ),
    )
    try {
      await runtime.runPromise(
        activatePollingIfCredentialed(repository).pipe(Random.withSeed(1)),
      )
      expect(activated).toEqual(
        activates
          ? [expect.objectContaining({ repositoryId: repository.id })]
          : [],
      )
    } finally {
      await runtime.dispose()
    }
  })
})

test("a check saves the outcome and announces only a change", async () => {
  let signedIn = true
  let changes = 0
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      gitlabLayer(() => signedIn),
      DbServiceLive.pipe(Layer.provideMerge(DatabaseTest)),
    ),
  )
  const check = () =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService
        const [repository] = yield* db.listRepositories
        if (!repository) throw new Error("Expected a Repository")
        const found = yield* checkRepositoryCredential(repository)
        const [saved] = yield* db.listRepositories
        expect(saved?.credentialConfigured).toBe(found)
        return found
      }),
    )
  try {
    await runtime.runPromise(
      Effect.flatMap(DbService, (db) =>
        db.addRepository({
          forge: "gitlab",
          forgeHost: "gitlab.example",
          projectPath: "acme/widgets",
          localPath: "/repos/widgets",
          isBare: true,
        }),
      ),
    )
    runtime.runFork(
      Effect.flatMap(DbService, (db) =>
        db.repositoryChanges.pipe(
          Stream.runForEach(() =>
            Effect.sync(() => {
              changes += 1
            }),
          ),
        ),
      ),
    )
    await Bun.sleep(5)
    expect(await check()).toBe(true)
    expect(await check()).toBe(true)
    signedIn = false
    expect(await check()).toBe(false)
    await Bun.sleep(5)
    expect(changes).toBe(2)
  } finally {
    await runtime.dispose()
  }
})

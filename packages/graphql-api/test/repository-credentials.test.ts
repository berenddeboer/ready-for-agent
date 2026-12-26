import { Duration, Effect, Layer, ManagedRuntime, Random, Stream } from "effect"
import { DatabaseTest } from "@ready-for-agent/db/test"
import {
  DbService,
  DbServiceLive,
  type RepositoryRecord,
} from "@ready-for-agent/db-service"
import {
  makeRepositoryRecord,
  stubDbServiceLayer,
} from "@ready-for-agent/db-service/test"
import {
  GitLabService,
  type GitLabServiceShape,
} from "@ready-for-agent/gitlab-service"
import {
  KeymaxxerService,
  type KeymaxxerServiceShape,
  keymaxxerError,
} from "@ready-for-agent/keymaxxer-service"
import {
  LINEAR_API_KEY_CREATION_URL,
  LINEAR_API_KEY_ENV_VAR,
  LINEAR_API_KEY_SECRET_NAME,
  LINEAR_VAULT_ACCOUNT,
  LINEAR_VAULT_PROVIDER,
} from "@ready-for-agent/linear-service"
import {
  QueueService,
  type QueueServiceShape,
} from "@ready-for-agent/queue-service"
import { stubQueueService } from "@ready-for-agent/queue-service/test"
import { ISSUE_REFRESH_QUEUE } from "../src/lib/issue-polling.js"
import {
  activatePollingIfCredentialed,
  azureDevOpsTokenSecretName,
  checkRepositoryCredential,
  completeTokenSetup,
  githubTokenSecretName,
  gitlabTokenSecretName,
  hasAzureDevOpsAmbientCredential,
  hasLinearAmbientCredential,
  linearCredential,
  repositoryCredential,
} from "../src/lib/repository-credentials.js"
import { describe, expect, test } from "bun:test"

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

describe("repositoryCredential", () => {
  test("suggests a GitHub token secret name and creation URL", () => {
    const credential = repositoryCredential(githubRepo, null)
    expect(credential.githubTokenSecretName).toBe(
      githubTokenSecretName(githubRepo),
    )
    expect(credential.githubTokenCreationUrl).toContain("github.com")
    const creationUrl = new URL(credential.githubTokenCreationUrl)
    expect(creationUrl.searchParams.get("description")).toContain(
      "docs/forge-token-scopes.md",
    )
  })

  test("suggests a GitLab token secret name and instance-scoped creation URL", () => {
    const credential = repositoryCredential(gitlabRepo, null)
    expect(credential.githubTokenSecretName).toBe(
      gitlabTokenSecretName(gitlabRepo),
    )
    const creationUrl = new URL(credential.githubTokenCreationUrl)
    expect(`${creationUrl.origin}${creationUrl.pathname}`).toBe(
      "https://git.example.com/-/user_settings/personal_access_tokens",
    )
    expect(creationUrl.searchParams.get("scopes")).toBe("api,write_repository")
    expect(creationUrl.searchParams.get("description")).toContain(
      "docs/forge-token-scopes.md",
    )
  })

  test("suggests an Azure DevOps token secret name and org-scoped creation URL", () => {
    const credential = repositoryCredential(azureDevOpsRepo, null)
    expect(credential.githubTokenSecretName).toBe(
      azureDevOpsTokenSecretName(azureDevOpsRepo),
    )
    expect(credential.githubTokenSecretName).toBe(
      "AZURE_DEVOPS_TOKEN_ACME_WIDGETS",
    )
    expect(credential.githubTokenCreationUrl).toBe(
      "https://dev.azure.com/acme/_usersSettings/tokens",
    )
  })

  test("prefers an existing configured token over the suggested name", () => {
    const credential = repositoryCredential(
      azureDevOpsRepo,
      "AZURE_DEVOPS_TOKEN_RENAMED",
    )
    expect(credential.configured).toBe(true)
    expect(credential.githubTokenSecretName).toBe("AZURE_DEVOPS_TOKEN_RENAMED")
  })
})

const gitlabLayer = (ambient = false) =>
  Layer.succeed(GitLabService, {
    hasAmbientCredentials: () => Effect.succeed(ambient),
  } as Partial<GitLabServiceShape> as GitLabServiceShape)

const makeRuntime = (
  keymaxxer: KeymaxxerServiceShape,
  queue: QueueServiceShape,
) =>
  ManagedRuntime.make(
    Layer.mergeAll(
      Layer.succeed(KeymaxxerService, keymaxxer),
      Layer.succeed(QueueService, queue),
      stubDbServiceLayer({}),
      gitlabLayer(),
    ),
  )

const ambientOnlyKeymaxxer: KeymaxxerServiceShape = {
  enabled: false,
  initialize: Effect.void,
  hasSecret: () => Effect.succeed(false),
  findSecret: () => Effect.die("must not inspect the vault when disabled"),
  findSecrets: () => Effect.succeed([]),
  addSecret: () => Effect.succeed(false),
  runWithSecrets: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
}

describe("activatePollingIfCredentialed (GitHub)", () => {
  test("activates polling when Keymaxxer is disabled", async () => {
    const activated: string[] = []
    const runtime = makeRuntime(
      ambientOnlyKeymaxxer,
      stubQueueService({
        enqueue: (queueName, payload) =>
          Effect.sync(() => {
            if (queueName === ISSUE_REFRESH_QUEUE) {
              activated.push((payload as { repositoryId: string }).repositoryId)
            }
            return "job-1" as never
          }),
        ensureKeyed: () =>
          Effect.succeed({ jobId: "job-1" as never, created: true }),
      }),
    )
    try {
      await runtime.runPromise(
        activatePollingIfCredentialed(githubRepo).pipe(Random.withSeed(1)),
      )
      expect(activated).toEqual([githubRepo.id])
    } finally {
      await runtime.dispose()
    }
  })

  test("activates polling from a vault secret when Keymaxxer is effective", async () => {
    const findSecretCalls: { provider: string; account: string }[] = []
    const activated: string[] = []
    const runtime = makeRuntime(
      {
        initialize: Effect.void,
        hasSecret: () => Effect.succeed(true),
        findSecret: (input) => {
          findSecretCalls.push(input)
          return Effect.succeed("GITHUB_TOKEN_ACME_WIDGETS")
        },
        findSecrets: () => Effect.succeed([]),
        addSecret: () => Effect.succeed(true),
        runWithSecrets: () =>
          Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
      } satisfies KeymaxxerServiceShape,
      stubQueueService({
        enqueue: (_queueName, payload) =>
          Effect.sync(() => {
            activated.push((payload as { repositoryId: string }).repositoryId)
            return "job-1" as never
          }),
        ensureKeyed: () =>
          Effect.succeed({ jobId: "job-1" as never, created: true }),
      }),
    )
    try {
      await runtime.runPromise(
        activatePollingIfCredentialed(githubRepo).pipe(Random.withSeed(1)),
      )
      expect(findSecretCalls).toEqual([
        {
          provider: "github",
          account: "acme/widgets",
          name: "GITHUB_TOKEN_ACME_WIDGETS",
        },
      ])
      expect(activated).toEqual([githubRepo.id])
    } finally {
      await runtime.dispose()
    }
  })

  test("does not activate polling on a clean vault miss", async () => {
    const activated: string[] = []
    const runtime = makeRuntime(
      {
        initialize: Effect.void,
        hasSecret: () => Effect.succeed(false),
        findSecret: () => Effect.succeed(null),
        findSecrets: () => Effect.succeed([]),
        addSecret: () => Effect.succeed(true),
        runWithSecrets: () =>
          Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
      } satisfies KeymaxxerServiceShape,
      stubQueueService({
        enqueue: (_queueName, payload) =>
          Effect.sync(() => {
            activated.push((payload as { repositoryId: string }).repositoryId)
            return "job-1" as never
          }),
        ensureKeyed: () =>
          Effect.succeed({ jobId: "job-1" as never, created: true }),
      }),
    )
    try {
      await runtime.runPromise(
        activatePollingIfCredentialed(githubRepo).pipe(Random.withSeed(1)),
      )
      expect(activated).toEqual([])
    } finally {
      await runtime.dispose()
    }
  })

  test("activates polling from ambient credentials when the vault errors", async () => {
    const activated: string[] = []
    const runtime = makeRuntime(
      {
        initialize: Effect.void,
        hasSecret: () => Effect.succeed(true),
        findSecret: () =>
          Effect.fail(keymaxxerError("findSecret", "Keymaxxer list failed")),
        findSecrets: () => Effect.succeed([]),
        addSecret: () => Effect.succeed(true),
        runWithSecrets: () =>
          Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
      } satisfies KeymaxxerServiceShape,
      stubQueueService({
        enqueue: (_queueName, payload) =>
          Effect.sync(() => {
            activated.push((payload as { repositoryId: string }).repositoryId)
            return "job-1" as never
          }),
        ensureKeyed: () =>
          Effect.succeed({ jobId: "job-1" as never, created: true }),
      }),
    )
    try {
      await runtime.runPromise(
        activatePollingIfCredentialed(githubRepo).pipe(Random.withSeed(1)),
      )
      expect(activated).toEqual([githubRepo.id])
    } finally {
      await runtime.dispose()
    }
  })
})

describe("activatePollingIfCredentialed (Azure DevOps)", () => {
  test("activates polling from the ambient AZURE_DEVOPS_EXT_PAT when Keymaxxer is disabled", async () => {
    const previous = process.env.AZURE_DEVOPS_EXT_PAT
    process.env.AZURE_DEVOPS_EXT_PAT = "pat-value"
    try {
      expect(hasAzureDevOpsAmbientCredential()).toBe(true)
      const activated: string[] = []
      const runtime = makeRuntime(
        ambientOnlyKeymaxxer,
        stubQueueService({
          enqueue: (queueName, payload) =>
            Effect.sync(() => {
              if (queueName === ISSUE_REFRESH_QUEUE) {
                activated.push(
                  (payload as { repositoryId: string }).repositoryId,
                )
              }
              return "job-1" as never
            }),
          ensureKeyed: () =>
            Effect.succeed({ jobId: "job-1" as never, created: true }),
        }),
      )
      try {
        await runtime.runPromise(
          activatePollingIfCredentialed(azureDevOpsRepo).pipe(
            Random.withSeed(1),
          ),
        )
        expect(activated).toEqual([azureDevOpsRepo.id])
      } finally {
        await runtime.dispose()
      }
    } finally {
      if (previous === undefined) delete process.env.AZURE_DEVOPS_EXT_PAT
      else process.env.AZURE_DEVOPS_EXT_PAT = previous
    }
  })

  test("does not activate polling without the ambient PAT when Keymaxxer is disabled", async () => {
    const previous = process.env.AZURE_DEVOPS_EXT_PAT
    delete process.env.AZURE_DEVOPS_EXT_PAT
    try {
      expect(hasAzureDevOpsAmbientCredential()).toBe(false)
      const activated: string[] = []
      const runtime = makeRuntime(
        ambientOnlyKeymaxxer,
        stubQueueService({
          enqueue: (_queueName, payload) =>
            Effect.sync(() => {
              activated.push((payload as { repositoryId: string }).repositoryId)
              return "job-1" as never
            }),
          ensureKeyed: () =>
            Effect.succeed({ jobId: "job-1" as never, created: true }),
        }),
      )
      try {
        await runtime.runPromise(
          activatePollingIfCredentialed(azureDevOpsRepo).pipe(
            Random.withSeed(1),
          ),
        )
        expect(activated).toEqual([])
      } finally {
        await runtime.dispose()
      }
    } finally {
      if (previous === undefined) delete process.env.AZURE_DEVOPS_EXT_PAT
      else process.env.AZURE_DEVOPS_EXT_PAT = previous
    }
  })

  test("activates polling from a vault secret when Keymaxxer is effective", async () => {
    const findSecretCalls: { provider: string; account: string }[] = []
    const activated: string[] = []
    const runtime = makeRuntime(
      {
        initialize: Effect.void,
        hasSecret: () => Effect.succeed(true),
        findSecret: (input) => {
          findSecretCalls.push(input)
          return Effect.succeed("AZURE_DEVOPS_TOKEN_ACME_WIDGETS")
        },
        findSecrets: () => Effect.succeed([]),
        addSecret: () => Effect.succeed(true),
        runWithSecrets: () =>
          Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
      } satisfies KeymaxxerServiceShape,
      stubQueueService({
        enqueue: (_queueName, payload) =>
          Effect.sync(() => {
            activated.push((payload as { repositoryId: string }).repositoryId)
            return "job-1" as never
          }),
        ensureKeyed: () =>
          Effect.succeed({ jobId: "job-1" as never, created: true }),
      }),
    )
    try {
      await runtime.runPromise(
        activatePollingIfCredentialed(azureDevOpsRepo).pipe(Random.withSeed(1)),
      )
      expect(findSecretCalls).toEqual([
        { provider: "azure-devops", account: "acme/widgets" },
      ])
      expect(activated).toEqual([azureDevOpsRepo.id])
    } finally {
      await runtime.dispose()
    }
  })

  test("falls back to the ambient PAT when the vault has no secret", async () => {
    const previous = process.env.AZURE_DEVOPS_EXT_PAT
    process.env.AZURE_DEVOPS_EXT_PAT = "pat-value"
    try {
      const activated: string[] = []
      const runtime = makeRuntime(
        {
          initialize: Effect.void,
          hasSecret: () => Effect.succeed(false),
          findSecret: () => Effect.succeed(null),
          findSecrets: () => Effect.succeed([]),
          addSecret: () => Effect.succeed(true),
          runWithSecrets: () =>
            Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
        } satisfies KeymaxxerServiceShape,
        stubQueueService({
          enqueue: (_queueName, payload) =>
            Effect.sync(() => {
              activated.push((payload as { repositoryId: string }).repositoryId)
              return "job-1" as never
            }),
          ensureKeyed: () =>
            Effect.succeed({ jobId: "job-1" as never, created: true }),
        }),
      )
      try {
        await runtime.runPromise(
          activatePollingIfCredentialed(azureDevOpsRepo).pipe(
            Random.withSeed(1),
          ),
        )
        expect(activated).toEqual([azureDevOpsRepo.id])
      } finally {
        await runtime.dispose()
      }
    } finally {
      if (previous === undefined) delete process.env.AZURE_DEVOPS_EXT_PAT
      else process.env.AZURE_DEVOPS_EXT_PAT = previous
    }
  })

  test("falls back to the ambient PAT when the vault errors", async () => {
    const previous = process.env.AZURE_DEVOPS_EXT_PAT
    process.env.AZURE_DEVOPS_EXT_PAT = "pat-value"
    try {
      const activated: string[] = []
      const runtime = makeRuntime(
        {
          initialize: Effect.void,
          hasSecret: () => Effect.succeed(true),
          findSecret: () =>
            Effect.fail(keymaxxerError("findSecret", "sidecar down")),
          findSecrets: () => Effect.succeed([]),
          addSecret: () => Effect.succeed(true),
          runWithSecrets: () =>
            Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
        } satisfies KeymaxxerServiceShape,
        stubQueueService({
          enqueue: (_queueName, payload) =>
            Effect.sync(() => {
              activated.push((payload as { repositoryId: string }).repositoryId)
              return "job-1" as never
            }),
          ensureKeyed: () =>
            Effect.succeed({ jobId: "job-1" as never, created: true }),
        }),
      )
      try {
        await runtime.runPromise(
          activatePollingIfCredentialed(azureDevOpsRepo).pipe(
            Random.withSeed(1),
          ),
        )
        expect(activated).toEqual([azureDevOpsRepo.id])
      } finally {
        await runtime.dispose()
      }
    } finally {
      if (previous === undefined) delete process.env.AZURE_DEVOPS_EXT_PAT
      else process.env.AZURE_DEVOPS_EXT_PAT = previous
    }
  })
})

describe("linearCredential", () => {
  test("suggests the personal Linear API key independently of GitHub", () => {
    const missing = linearCredential(null)
    expect(missing.configured).toBe(false)
    expect(missing.secretName).toBe(LINEAR_API_KEY_SECRET_NAME)
    expect(missing.creationUrl).toBe(LINEAR_API_KEY_CREATION_URL)

    const stored = linearCredential("LINEAR_API_KEY_RENAMED")
    expect(stored.configured).toBe(true)
    expect(stored.secretName).toBe("LINEAR_API_KEY_RENAMED")
  })
})

describe("activatePollingIfCredentialed (Linear)", () => {
  const withLinearEnv = async (
    value: string | undefined,
    run: () => Promise<void>,
  ) => {
    const previous = process.env[LINEAR_API_KEY_ENV_VAR]
    if (value === undefined) delete process.env[LINEAR_API_KEY_ENV_VAR]
    else process.env[LINEAR_API_KEY_ENV_VAR] = value
    try {
      await run()
    } finally {
      if (previous === undefined) delete process.env[LINEAR_API_KEY_ENV_VAR]
      else process.env[LINEAR_API_KEY_ENV_VAR] = previous
    }
  }

  test("activates polling from ambient LINEAR_API_KEY when Keymaxxer is disabled", async () => {
    await withLinearEnv("lin_api_test", async () => {
      expect(hasLinearAmbientCredential()).toBe(true)
      const activated: string[] = []
      const runtime = makeRuntime(
        ambientOnlyKeymaxxer,
        stubQueueService({
          enqueue: (queueName, payload) =>
            Effect.sync(() => {
              if (queueName === ISSUE_REFRESH_QUEUE) {
                activated.push(
                  (payload as { repositoryId: string }).repositoryId,
                )
              }
              return "job-1" as never
            }),
          ensureKeyed: () =>
            Effect.succeed({ jobId: "job-1" as never, created: true }),
        }),
      )
      try {
        await runtime.runPromise(
          activatePollingIfCredentialed(linearTrackedRepo).pipe(
            Random.withSeed(1),
          ),
        )
        expect(activated).toEqual([linearTrackedRepo.id])
      } finally {
        await runtime.dispose()
      }
    })
  })

  test("does not activate Linear polling without a Linear credential", async () => {
    await withLinearEnv(undefined, async () => {
      expect(hasLinearAmbientCredential()).toBe(false)
      const activated: string[] = []
      const runtime = makeRuntime(
        ambientOnlyKeymaxxer,
        stubQueueService({
          enqueue: (_queueName, payload) =>
            Effect.sync(() => {
              activated.push((payload as { repositoryId: string }).repositoryId)
              return "job-1" as never
            }),
          ensureKeyed: () =>
            Effect.succeed({ jobId: "job-1" as never, created: true }),
        }),
      )
      try {
        await runtime.runPromise(
          activatePollingIfCredentialed(linearTrackedRepo).pipe(
            Random.withSeed(1),
          ),
        )
        expect(activated).toEqual([])
      } finally {
        await runtime.dispose()
      }
    })
  })

  test("activates Linear polling from the Linear vault, not GitHub", async () => {
    await withLinearEnv(undefined, async () => {
      const findSecretCalls: { provider: string; account: string }[] = []
      const activated: string[] = []
      const runtime = makeRuntime(
        {
          initialize: Effect.void,
          hasSecret: () => Effect.succeed(true),
          findSecret: (input) => {
            findSecretCalls.push(input)
            return Effect.succeed(
              input.provider === LINEAR_VAULT_PROVIDER &&
                input.account === LINEAR_VAULT_ACCOUNT
                ? LINEAR_API_KEY_SECRET_NAME
                : null,
            )
          },
          findSecrets: () => Effect.succeed([]),
          addSecret: () => Effect.succeed(true),
          runWithSecrets: () =>
            Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
        } satisfies KeymaxxerServiceShape,
        stubQueueService({
          enqueue: (_queueName, payload) =>
            Effect.sync(() => {
              activated.push((payload as { repositoryId: string }).repositoryId)
              return "job-1" as never
            }),
          ensureKeyed: () =>
            Effect.succeed({ jobId: "job-1" as never, created: true }),
        }),
      )
      try {
        await runtime.runPromise(
          activatePollingIfCredentialed(linearTrackedRepo).pipe(
            Random.withSeed(1),
          ),
        )
        expect(findSecretCalls).toContainEqual({
          provider: LINEAR_VAULT_PROVIDER,
          account: LINEAR_VAULT_ACCOUNT,
        })
        expect(activated).toEqual([linearTrackedRepo.id])
      } finally {
        await runtime.dispose()
      }
    })
  })

  test("does not start GitHub polling when Linear has no credential", async () => {
    await withLinearEnv(undefined, async () => {
      const activated: string[] = []
      const runtime = makeRuntime(
        {
          initialize: Effect.void,
          hasSecret: () => Effect.succeed(true),
          findSecret: (input) =>
            Effect.succeed(
              input.provider === "github" ? "GITHUB_TOKEN_ACME_WIDGETS" : null,
            ),
          findSecrets: () => Effect.succeed([]),
          addSecret: () => Effect.succeed(true),
          runWithSecrets: () =>
            Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
        } satisfies KeymaxxerServiceShape,
        stubQueueService({
          enqueue: (_queueName, payload) =>
            Effect.sync(() => {
              activated.push((payload as { repositoryId: string }).repositoryId)
              return "job-1" as never
            }),
          ensureKeyed: () =>
            Effect.succeed({ jobId: "job-1" as never, created: true }),
        }),
      )
      try {
        await runtime.runPromise(
          activatePollingIfCredentialed(linearTrackedRepo).pipe(
            Random.withSeed(1),
          ),
        )
        expect(activated).toEqual([])
      } finally {
        await runtime.dispose()
      }
    })
  })
})

describe("saved credential details", () => {
  const answer = {
    found: (name: string) => Effect.succeed(name),
    missing: Effect.succeed(null),
    locked: Effect.fail(keymaxxerError("findSecret", "locked")),
  }

  const scenario = (
    forge: "github" | "gitlab" | "azure-devops",
    options: { readonly enabled?: boolean; readonly ambient?: boolean } = {},
  ) => {
    let lookup: ReturnType<KeymaxxerServiceShape["findSecret"]> = Effect.never
    let changes = 0
    const scheduled: string[] = []
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(
        Layer.succeed(KeymaxxerService, {
          ...ambientOnlyKeymaxxer,
          enabled: options.enabled ?? true,
          findSecret: () => lookup,
        }),
        Layer.succeed(
          QueueService,
          stubQueueService({
            enqueue: () => Effect.succeed("job-1" as never),
            ensureKeyed: (_queue, key) =>
              Effect.sync(() => {
                scheduled.push(key)
                return { jobId: "job-1" as never, created: true }
              }),
          }),
        ),
        gitlabLayer(options.ambient),
        DbServiceLive.pipe(Layer.provideMerge(DatabaseTest)),
      ),
    )
    const saved = async () => {
      const [repository] = await runtime.runPromise(
        Effect.flatMap(DbService, (db) => db.listRepositories),
      )
      if (!repository) throw new Error("Expected a Repository")
      return repository
    }
    return {
      runtime,
      saved,
      scheduled,
      changes: () => changes,
      details: async () => {
        const { credentialConfigured, credentialSecretName } = await saved()
        return [credentialConfigured, credentialSecretName]
      },
      answerWith: (next: typeof lookup) => {
        lookup = next
      },
      check: async (repository?: RepositoryRecord) =>
        runtime.runPromise(
          checkRepositoryCredential(repository ?? (await saved()), {
            metadataTimeout: Duration.millis(20),
          }),
        ),
      start: async () => {
        const added = await runtime.runPromise(
          Effect.flatMap(DbService, (db) =>
            db.addRepository({
              forge,
              forgeHost: `${forge}.example`,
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
        return added
      },
    }
  }

  test.each(["github", "gitlab", "azure-devops"] as const)(
    "%s: outages keep the last details and a confirmed miss replaces them",
    async (forge) => {
      const previous = process.env.AZURE_DEVOPS_EXT_PAT
      delete process.env.AZURE_DEVOPS_EXT_PAT
      const it = scenario(forge)
      try {
        await it.start()
        expect(await it.details()).toEqual([null, null])

        // Held open, then locked: still unchecked, and still polled.
        expect(await it.check()).toBe(true)
        it.answerWith(answer.locked)
        expect(await it.check()).toBe(true)
        expect(await it.details()).toEqual([null, null])
        expect(it.changes()).toBe(0)

        const token =
          forge === "github" ? "GITHUB_TOKEN_ACME_WIDGETS" : "MY_TOKEN"
        it.answerWith(answer.found(token))
        expect(await it.check()).toBe(true)
        expect(await it.check()).toBe(true)
        await Bun.sleep(5)
        expect(await it.details()).toEqual([true, token])
        expect(it.changes()).toBe(1)

        it.answerWith(answer.locked)
        expect(await it.check()).toBe(true)
        expect(await it.details()).toEqual([true, token])

        it.answerWith(answer.missing)
        expect(await it.check()).toBe(false)
        await Bun.sleep(5)
        expect(await it.details()).toEqual([false, null])
        expect(it.changes()).toBe(2)
      } finally {
        await it.runtime.dispose()
        if (previous !== undefined) process.env.AZURE_DEVOPS_EXT_PAT = previous
      }
    },
  )

  test.each([
    { forge: "github", enabled: false, ambient: false, configured: true },
    { forge: "gitlab", enabled: false, ambient: true, configured: true },
    { forge: "gitlab", enabled: false, ambient: false, configured: false },
    { forge: "gitlab", enabled: true, ambient: true, configured: true },
  ] as const)(
    "saves ambient credentials without a secret name: %o",
    async ({ forge, configured, ...options }) => {
      const it = scenario(forge, options)
      try {
        await it.start()
        it.answerWith(answer.missing)
        expect(await it.check()).toBe(configured)
        expect(await it.details()).toEqual([configured, null])
      } finally {
        await it.runtime.dispose()
      }
    },
  )

  test("a check that started before token setup cannot overwrite it", async () => {
    const it = scenario("github")
    try {
      const beforeSetup = await it.start()
      const credential = await it.runtime.runPromise(
        completeTokenSetup(beforeSetup, "GITHUB_TOKEN_ACME_WIDGETS"),
      )
      expect(credential.configured).toBe(true)
      expect(await it.details()).toEqual([true, "GITHUB_TOKEN_ACME_WIDGETS"])
      it.answerWith(answer.missing)
      await it.check(beforeSetup)
      expect(await it.details()).toEqual([true, "GITHUB_TOKEN_ACME_WIDGETS"])
    } finally {
      await it.runtime.dispose()
    }
  })

  test.each(["github", "gitlab", "azure-devops"] as const)(
    "%s: a Repository added while Keymaxxer is locked is polled so it gets checked",
    async (forge) => {
      const it = scenario(forge)
      try {
        const added = await it.start()
        it.answerWith(answer.locked)
        await it.runtime.runPromise(activatePollingIfCredentialed(added))
        expect(it.scheduled).toEqual([added.id])
        expect(await it.details()).toEqual([null, null])
      } finally {
        await it.runtime.dispose()
      }
    },
  )
})

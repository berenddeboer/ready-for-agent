/**
 * Drives remote Work Items to completion. The lifecycle, its steps and the
 * MicroVM bookkeeping are real. A local shell behind OpenCode's shell API
 * stands in for the MicroVM, a bare repository for GitHub's Git remote, and
 * scripts for the agent, the GitHub API and the AWS CLI.
 */
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Effect, Layer, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { AgentBackend } from "@ready-for-agent/agent-backend"
import { DatabaseTest } from "@ready-for-agent/db/test"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import { GitHubRequestError } from "@ready-for-agent/github-service"
import {
  KeymaxxerService,
  SecretName,
} from "@ready-for-agent/keymaxxer-service"
import { SqliteQueueServiceLive } from "@ready-for-agent/sqlite-queue-service"
import {
  LifecycleStepsLive,
  SharedCapacityGateLive,
  WorkItemLifecycle,
  WorkItemLifecycleLive,
  stubActiveAgentBackendLayer,
  stubAzureDevOpsServiceLayer,
  stubGitHubServiceLayer,
  stubGitLabServiceLayer,
  stubLinearServiceLayer,
} from "@ready-for-agent/work-item-lifecycle"
import { remoteWorkItemCheckoutLayer } from "../src/server/remote-work-item-checkout.js"
import { expect, setDefaultTimeout, test } from "bun:test"

setDefaultTimeout(30_000)

const machine = "rfa-completion"
const vmId = "mvm-completion"

const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(["git", ...args], { cwd })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
  return result.stdout.toString().trim()
}

const reply = (result: string) => `READY_FOR_AGENT_RESULT: ${result}`

type World = {
  readonly host: string
  readonly remote: string
  readonly repo: string
  readonly attempts: string
  /** Every GitHub change, in order. */
  readonly github: string[]
  readonly prompts: { readonly prompt: string; readonly cwd: string }[]
  /** What the agent does and answers, by the first matching prompt text. */
  readonly agent: [text: string, act: () => Promise<string> | string][]
  checks: { externalId: string; name: string; outcome: "green" | "red" }[]
  createFailure: string | null
  /** Automated review feedback on the pull request. */
  feedback: boolean
  /** AWS refuses to terminate and keeps reporting the MicroVM as running. */
  stuck: (stuck: boolean) => Promise<void>
  readonly awsCalls: () => Promise<string>
}

const withWorld = async (test: (world: World) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "rfa-remote-completion-"))
  const path = (name: string) => join(root, name)
  const [host, remote, vm] = [path("host"), path("remote.git"), path("vm")]
  try {
    await Promise.all([mkdir(host), mkdir(vm)])
    git(root, "init", "-q", "--bare", "-b", "main", remote)
    git(host, "init", "-q", "-b", "main")
    git(host, "config", "user.name", "O'Brien Operator")
    git(host, "config", "user.email", "operator@example.com")
    git(host, "config", "commit.gpgsign", "false")
    git(host, "config", "core.hooksPath", "/dev/null")
    git(host, "remote", "add", "origin", remote)
    await writeFile(join(host, "mise.toml"), '[tasks.bootstrap]\nrun = "x"\n')
    git(host, "add", ".")
    git(host, "commit", "-qm", "base")
    git(host, "push", "-q", "-u", "origin", "main")
    await writeFile(
      path("aws"),
      `#!/bin/sh
echo "$2" >> '${path("aws-calls")}'
if [ -e '${path("stuck")}' ]; then
  [ "$2" = get-microvm ] || exit 1
  echo '{"state":"RUNNING"}'
elif [ "$2" = get-microvm ]; then
  echo '{"state":"TERMINATED","terminatedAt":"2026-12-24T01:00:00Z"}'
fi
`,
      { mode: 0o700 },
    )
    await test({
      host,
      remote,
      repo: join(vm, "repo"),
      attempts: path("attempts"),
      github: [],
      prompts: [],
      agent: [
        [
          "publication copy",
          () =>
            reply(
              'PUBLICATION_COPY {"title":"feat: answer","body":"Answers the question.\\n\\nChecked by the hook."}',
            ),
        ],
        ["REVIEW_CLEAN", () => reply("REVIEW_CLEAN")],
        [
          "Implement ",
          async () => {
            await writeFile(join(vm, "repo/answer"), "right\n")
            return "Implemented."
          },
        ],
      ],
      checks: [],
      createFailure: null,
      feedback: false,
      stuck: (stuck) =>
        stuck ? writeFile(path("stuck"), "") : rm(path("stuck")),
      awsCalls: () =>
        Bun.file(path("aws-calls"))
          .text()
          .catch(() => ""),
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

/** OpenCode's shell API, with a shell that knows nothing of the operator. */
const serveMachine = ({ repo }: World) => {
  const outputs = new Map<string, string>()
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const [, id, output] =
        /^\/api\/shell\/([^/]+)(\/output)?$/.exec(url.pathname) ?? []
      if (url.pathname === "/api/experimental/machine")
        return Response.json({
          data: [{ id: machine, status: { type: "online" } }],
        })
      if (url.pathname === "/api/shell") {
        const body: { command: string; cwd: string } = await request.json()
        expect(body.cwd).toBe(`${machine}:~/repo`)
        const child = Bun.spawn(["sh", "-c", body.command], {
          cwd: repo,
          env: {
            HOME: join(repo, ".."),
            PATH: process.env.PATH ?? "",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_TERMINAL_PROMPT: "0",
          },
        })
        const shell = crypto.randomUUID()
        outputs.set(shell, await new Response(child.stdout).text())
        return Response.json({ data: { id: shell } })
      }
      if (output) {
        const text = outputs.get(id ?? "") ?? ""
        return Response.json({
          data: { output: text, cursor: text.length, size: text.length },
        })
      }
      return Response.json({ data: { status: "exited", exit: 0 } })
    },
  })
}

const makeLayer = (world: World, baseUrl: string) => {
  let pullRequest: "none" | "draft" | "ready" | "merged" = "none"
  const act = (input: { prompt: string; cwd: string }) =>
    Effect.promise(async () => {
      world.prompts.push(input)
      const scripted = world.agent.find(([text]) => input.prompt.includes(text))
      if (!scripted) throw new Error(`Unscripted prompt: ${input.prompt}`)
      return { sessionId: "ses_remote", assistantText: await scripted[1]() }
    })
  const steps = LifecycleStepsLive.pipe(
    Layer.provide(
      remoteWorkItemCheckoutLayer({
        checkouts: {
          launch: async ({ settings, branch, saveAttempt }) => {
            git(world.host, "clone", "-q", world.remote, world.repo)
            git(world.repo, "switch", "-q", "--no-track", "-c", branch)
            await saveAttempt?.({
              id: machine,
              settings,
              vmId,
              state: "RUNNING",
            })
            return {
              id: vmId,
              directory: `${machine}:~/repo`,
              dispose: async () => undefined,
            }
          },
        },
        openCodeServer: {
          baseUrl,
          headers: {},
          assertAvailable: () => undefined,
          remoteSessionDirectory: world.host,
        },
        keymaxxerEnabled: true,
        attemptsDirectory: world.attempts,
        cwd: world.host,
        awsBinary: join(world.attempts, "../aws"),
      }),
    ),
    Layer.provide(
      // A push must never take the token from the Harness host.
      Layer.mock(KeymaxxerService, {
        findSecret: () =>
          Effect.succeed(Schema.decodeUnknownSync(SecretName)("REPO_TOKEN")),
      }),
    ),
    Layer.provide(Layer.mock(AgentBackend, {})),
    Layer.provide(BunServices.layer),
    Layer.provideMerge(SharedCapacityGateLive),
  )
  return WorkItemLifecycleLive.pipe(
    Layer.provideMerge(steps),
    Layer.provideMerge(
      stubActiveAgentBackendLayer({
        models: [{ id: "build-model", thinkingLevels: ["low"] }],
        startTurn: (_, input) => act(input),
        continueTurn: (_, input) => act(input),
      }),
    ),
    Layer.provideMerge(
      stubGitHubServiceLayer({
        findOpenPullRequestNumber: () =>
          Effect.sync(() =>
            pullRequest === "draft" || pullRequest === "ready" ? 7 : null,
          ),
        createDraftPullRequest: (_, input) =>
          Effect.suspend(() => {
            world.github.push("create draft")
            if (world.createFailure !== null)
              return Effect.fail(
                new GitHubRequestError({ message: world.createFailure }),
              )
            // GitHub only opens a pull request for a branch it already has.
            git(world.remote, "rev-parse", "--verify", input.headRefName)
            expect(input.title).toBe("feat: answer")
            expect(input.body).toContain("Closes #1")
            pullRequest = "draft"
            return Effect.succeed(7)
          }),
        getPullRequestCheckStatus: () =>
          Effect.sync(() => ({
            _tag: world.checks.some(({ outcome }) => outcome === "red")
              ? ("failed" as const)
              : ("succeeded" as const),
            terminalChecks: world.checks,
            mergeability: "mergeable" as const,
            baseRefName: "main",
            headPushedAt: new Date(0),
            headSha: "head",
            createdAt: new Date(0),
            isDraft: pullRequest === "draft",
          })),
        observeAutomatedReviewEvidence: () =>
          Effect.sync(() =>
            world.feedback
              ? { _tag: "ambiguous" as const, reason: "Unread review" }
              : {
                  _tag: "none" as const,
                  reason: "green-no-review-evidence" as const,
                },
          ),
        markPullRequestReadyForReview: () =>
          Effect.sync(() => {
            world.github.push("mark ready")
            pullRequest = "ready"
          }),
        mergePullRequest: () =>
          Effect.sync(() => {
            world.github.push("merge")
            pullRequest = "merged"
            return { _tag: "merged" as const, number: 7 }
          }),
        ensureIssueCompletedWithSummary: () =>
          Effect.sync(() => {
            world.github.push("close issue")
          }),
      }),
    ),
    Layer.provideMerge(stubGitLabServiceLayer()),
    Layer.provideMerge(stubAzureDevOpsServiceLayer()),
    Layer.provideMerge(stubLinearServiceLayer()),
    Layer.provideMerge(DbServiceLive),
    Layer.provideMerge(SqliteQueueServiceLive),
    Layer.provideMerge(DatabaseTest),
  )
}

type Services = Layer.Success<ReturnType<typeof makeLayer>>

const runWorkItem = async (
  world: World,
  mergePolicy: "off" | "classify" | "always",
  body: (workItemId: string) => Effect.Effect<void, unknown, Services>,
) => {
  const server = serveMachine(world)
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService
        const lifecycle = yield* WorkItemLifecycle
        yield* db.updateConfig({
          ...(yield* db.getConfig),
          selectedAgentBackend: "opencode",
          defaultModel: "build-model",
          defaultThinkingLevel: "low",
          remoteExecution: {
            profile: "runtime",
            region: "ap-southeast-2",
            architecture: "ARM_64",
            memoryMiB: 4096,
            lifetimeSeconds: 3600,
          },
        })
        const repository = yield* db.addRepository({
          forge: "github",
          forgeHost: "github.com",
          projectPath: "acme/widgets",
          localPath: world.host,
          isBare: false,
        })
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe(
          "UPDATE repository SET merge_policy = ?, wait_for_ready_for_review_checks = 0",
          [mergePolicy],
        )
        const { nativeId } = yield* db.storeIssue({
          repositoryId: repository.id,
          issueNumber: 1,
          title: "Answer the question",
          body: "Write the right answer.",
          url: "https://github.com/acme/widgets/issues/1",
          state: "OPEN",
          githubCreatedAt: new Date(0),
          issueAuthor: null,
          parent: null,
          parentPosition: null,
          hasChildren: false,
          blockedBy: [],
        })
        const { id } = yield* lifecycle.implementRemotely(
          repository.id,
          nativeId,
        )
        yield* body(id)
      }).pipe(Effect.provide(makeLayer(world, server.url.origin))),
    )
    expect(git(world.host, "status", "--porcelain")).toBe("")
    expect(git(world.host, "branch", "--format=%(refname:short)")).toBe("main")
  } finally {
    server.stop(true)
  }
}

/** Run queued Step Runs, ignoring poll delays, until nothing is queued. */
const drain = (workItemId: string) =>
  Effect.gen(function* () {
    const lifecycle = yield* WorkItemLifecycle
    for (let steps = 0; steps < 30; steps++) {
      const { stepRuns } = yield* lifecycle.getWorkItem(workItemId)
      const queued = stepRuns.find(({ status }) => status === "queued")
      if (!queued) return yield* lifecycle.getWorkItem(workItemId)
      yield* lifecycle.runStep(queued.id)
    }
    throw new Error("The Work Item did not settle.")
  })

const vmState = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const rows = yield* sql.unsafe<{ state: string }>(
    "SELECT state FROM remote_checkout_attempt",
  )
  return rows.map(({ state }) => state)
})

const count = (calls: readonly string[], call: string) =>
  calls.filter((entry) => entry === call).length

test("commits, publishes and merges a remote change, then ends its MicroVM", () =>
  withWorld((world) => {
    world.checks = [{ externalId: "1", name: "CI", outcome: "green" }]
    return runWorkItem(world, "always", (id) =>
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        yield* Effect.promise(() => world.stuck(true))
        const uncleaned = yield* drain(id)
        expect(uncleaned.state).toBe("local_cleanup")
        expect(uncleaned.stepRuns.at(-1)).toMatchObject({
          step: "local_cleanup",
          status: "failed",
          reasonMessage: expect.stringContaining(
            `Could not confirm termination of MicroVM ${vmId}`,
          ),
        })
        expect(yield* vmState).toEqual(["RUNNING"])
        const published = ["create draft", "mark ready", "merge"]
        expect(world.github).toEqual(published)

        yield* Effect.promise(() => world.stuck(false))
        yield* lifecycle.retry(id)
        const completed = yield* drain(id)
        expect(completed).toMatchObject({
          state: "complete",
          pullRequestNumber: 7,
          sessionId: "ses_remote",
        })
        expect(yield* vmState).toEqual(["TERMINATED"])
        expect(world.github).toEqual(published)
        // The history and the MicroVM journal outlive the MicroVM.
        expect(completed.stepRuns.map(({ step }) => step)).toContain(
          "implement",
        )
        expect(yield* Effect.promise(() => readdir(world.attempts))).toEqual([
          `${machine}.jsonl`,
        ])

        const [branch, ...others] = git(
          world.remote,
          "for-each-ref",
          "--format=%(refname:short)",
          "refs/heads/rfa",
        ).split("\n")
        expect(others).toEqual([])
        const operator = "O'Brien Operator <operator@example.com>"
        expect(
          git(
            world.remote,
            "log",
            "--format=%an <%ae>|%cn <%ce>|%s",
            `main..${branch}`,
          ),
        ).toBe(`${operator}|${operator}|feat: answer`)
        expect(
          git(world.remote, "diff", "--name-only", "main", branch ?? ""),
        ).toBe("answer")
      }),
    )
  }))

test("repairs commit and push hooks in the MicroVM and opens one pull request", () =>
  withWorld(async (world) => {
    const repaired: string[] = []
    const repair = (hook: string) => async () => {
      repaired.push(hook)
      await rm(join(world.repo, ".git/hooks", hook))
      if (hook === "commit-msg") {
        git(world.repo, "add", "answer")
        git(
          world.repo,
          "commit",
          "-qm",
          "feat: answer\n\nAnswers the question.\n\nCloses #1",
        )
      }
      return "Repaired."
    }
    const implement = world.agent.pop()?.[1]
    world.agent.push(
      ["attempted to create a git commit", repair("commit-msg")],
      ["attempted to push", repair("pre-push")],
      [
        "Implement ",
        async () => {
          for (const hook of ["commit-msg", "pre-push"])
            await writeFile(
              join(world.repo, ".git/hooks", hook),
              `#!/bin/sh\necho ${hook}-refused >&2\nexit 1\n`,
              { mode: 0o755 },
            )
          return (await implement?.()) ?? ""
        },
      ],
    )
    await runWorkItem(world, "always", (id) =>
      Effect.gen(function* () {
        expect((yield* drain(id)).state).toBe("complete")
        expect(repaired).toEqual(["commit-msg", "pre-push"])
        expect(count(world.github, "create draft")).toBe(1)
        const push = world.prompts.find(({ prompt }) =>
          prompt.includes("attempted to push"),
        )
        expect(push?.prompt).toContain("pre-push-refused")
        for (const { prompt, cwd } of world.prompts) {
          expect(cwd).toBe(`${machine}:~/repo`)
          expect(prompt).not.toContain("REPO_TOKEN")
        }
      }),
    )
  }))

test("reports a pull request GitHub did not open, and opens one on Retry", () =>
  withWorld((world) => {
    world.createFailure = "GitHub is unavailable"
    return runWorkItem(world, "always", (id) =>
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        const failed = yield* drain(id)
        expect(failed.state).toBe("create_pr")
        expect(failed.stepRuns.at(-1)).toMatchObject({
          status: "failed",
          reasonMessage: expect.stringContaining("GitHub is unavailable"),
        })
        const turns = world.prompts.length

        world.createFailure = null
        yield* lifecycle.retry(id)
        expect((yield* drain(id)).state).toBe("complete")
        expect(world.prompts).toHaveLength(turns)
        expect(count(world.github, "merge")).toBe(1)
      }),
    )
  }))

test("stops when GitHub rejects the MicroVM's token", () =>
  withWorld(async (world) => {
    const implement = world.agent.pop()?.[1]
    world.agent.push([
      "Implement ",
      async () => {
        const helper = join(world.repo, "../git-remote-refused")
        await writeFile(
          helper,
          "#!/bin/sh\necho \"fatal: Authentication failed for 'https://github.com/acme/widgets.git/'\" >&2\nexit 128\n",
          { mode: 0o755 },
        )
        git(world.repo, "config", "remote.origin.pushurl", `ext::${helper}`)
        git(world.repo, "config", "protocol.ext.allow", "always")
        return (await implement?.()) ?? ""
      },
    ])
    await runWorkItem(world, "always", (id) =>
      Effect.gen(function* () {
        const failed = yield* drain(id)
        expect(failed.state).toBe("create_pr")
        expect(failed.stepRuns.at(-1)?.reasonMessage).toContain(
          "GitHub rejected the push from the MicroVM",
        )
        expect(world.github).toEqual([])
      }),
    )
  }))

test("leaves the merge to a person when the Merge Policy says so", () =>
  withWorld((world) =>
    runWorkItem(world, "off", (id) =>
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        expect((yield* drain(id)).state).toBe("needs_human")
        expect(world.github).toEqual(["create draft", "mark ready"])
        expect(yield* vmState).toEqual(["RUNNING"])

        yield* lifecycle.continueAfterHumanPrOutcome(id, "merged")
        expect((yield* drain(id)).state).toBe("complete")
        expect(yield* vmState).toEqual(["TERMINATED"])
      }),
    ),
  ))

test("assesses the merge risk of what a person pushed to the pull request", () =>
  withWorld((world) => {
    world.checks = [{ externalId: "1", name: "CI", outcome: "red" }]
    let assessed: string | undefined
    world.agent.unshift([
      "low enough risk",
      () => {
        const ref = /origin\/rfa\/[^\s,]+/.exec(
          world.prompts.at(-1)?.prompt ?? "",
        )?.[0]
        assessed = git(world.repo, "rev-parse", ref ?? "missing")
        return reply("CLANKER_MERGE")
      },
    ])
    return runWorkItem(world, "classify", (id) =>
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        expect((yield* drain(id)).state).toBe("needs_human")

        // Rebase-like: the fix replaces the commit the MicroVM pushed.
        const branch = git(world.repo, "branch", "--show-current")
        const person = join(world.remote, "../person")
        git(world.host, "clone", "-q", "-b", branch, world.remote, person)
        git(
          person,
          "-c",
          "user.name=Person",
          "-c",
          "user.email=person@example.com",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "-q",
          "--no-verify",
          "--amend",
          "-m",
          "fix",
        )
        git(person, "push", "-q", "--force")
        world.checks = [{ externalId: "2", name: "CI", outcome: "green" }]
        yield* lifecycle.retry(id)
        expect((yield* drain(id)).state).toBe("complete")
        expect(assessed).toBe(git(person, "rev-parse", "HEAD"))
        expect(world.github).toEqual(["create draft", "mark ready", "merge"])
      }),
    )
  }))

test("hands a failed check to a person until remote repair exists", () =>
  withWorld((world) => {
    world.checks = [{ externalId: "1", name: "CI", outcome: "red" }]
    return runWorkItem(world, "always", (id) =>
      Effect.gen(function* () {
        const lifecycle = yield* WorkItemLifecycle
        const parked = yield* drain(id)
        expect(parked.state).toBe("needs_human")
        expect(parked.failureMessage).toContain(
          "Failed checks (CI) cannot be handled on a MicroVM yet",
        )

        // Retry alone does not get a red pull request merged.
        yield* lifecycle.retry(id)
        expect((yield* drain(id)).stepRuns.at(-1)?.reasonMessage).toContain(
          "Status checks remained failed",
        )
        expect(world.github).toEqual(["create draft"])

        world.checks = [{ externalId: "2", name: "CI", outcome: "red" }]
        yield* lifecycle.retry(id)
        expect((yield* drain(id)).state).toBe("needs_human")

        world.checks = [{ externalId: "3", name: "CI", outcome: "green" }]
        yield* lifecycle.retry(id)
        expect((yield* drain(id)).state).toBe("complete")
        expect(world.github).toEqual(["create draft", "mark ready", "merge"])
      }),
    )
  }))

for (const failing of [false, true])
  test(`never merges past review feedback on Retry${failing ? " after a failed check" : ""}`, () =>
    withWorld((world) => {
      const review = {
        externalId: "1",
        name: "review",
        outcome: "green" as const,
      }
      world.checks = failing
        ? [review, { externalId: "2", name: "CI", outcome: "red" }]
        : [review]
      world.feedback = true
      return runWorkItem(world, "always", (id) =>
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          expect((yield* drain(id)).state).toBe("needs_human")
          world.checks = failing
            ? [review, { externalId: "3", name: "CI", outcome: "green" }]
            : [review]
          for (const options of [
            undefined,
            { autonomous: { maxRetries: 3 } },
          ]) {
            yield* lifecycle.retry(id, options)
            const parked = yield* drain(id)
            expect(parked.state).toBe("needs_human")
            expect(parked.failureMessage).toContain(
              "even when it found nothing",
            )
          }
          expect(world.github).toEqual(["create draft"])

          yield* lifecycle.continueAfterHumanPrOutcome(id, "merged")
          expect((yield* drain(id)).state).toBe("complete")
          expect(yield* vmState).toEqual(["TERMINATED"])
        }),
      )
    }))

test("closes the Issue without a pull request when nothing changed", () =>
  withWorld((world) => {
    world.agent.pop()
    world.agent.unshift([
      "NO_CHANGES",
      () => `The answer was already right.\n${reply("NO_CHANGES")}`,
    ])
    world.agent.push(["Implement ", () => "Nothing to do."])
    return runWorkItem(world, "always", (id) =>
      Effect.gen(function* () {
        expect(yield* drain(id)).toMatchObject({
          state: "complete",
          pullRequestNumber: null,
        })
        expect(world.github).toEqual(["close issue"])
        expect(git(world.remote, "branch", "--format=%(refname:short)")).toBe(
          "main",
        )
        expect(yield* vmState).toEqual(["TERMINATED"])
        expect(yield* Effect.promise(world.awsCalls)).toContain(
          "terminate-microvm",
        )
      }),
    )
  }))

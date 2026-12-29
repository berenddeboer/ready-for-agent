import { Cache, Context, Effect, Equal } from "effect"
import {
  DbService,
  type RemoteExecution,
  type RepositoryRecord,
} from "@ready-for-agent/db-service"
import { isGitHubRequestError } from "@ready-for-agent/github-service"
import { HARNESS_WORK, withCapacity } from "./capacity-gate.js"
import { readDefaultBranchFile, resolveRepository } from "./create-worktree.js"
import {
  LifecycleStepFailedError,
  RemoteExecutionUnavailableError,
} from "./errors.js"
import { githubRejectionRemedy, originGitAccess } from "./forge-git-access.js"
import { runGit } from "./git.js"
import type { LifecycleStepContext } from "./lifecycle-steps.js"
import { removeRemoteArtifacts } from "./remove-worktree.js"
import { workItemBranchName } from "./worktree-names.js"

/** Dedicated MicroVM checkouts, implemented by the Harness application. */
export interface RemoteCheckoutShape {
  /**
   * Check that the default branch declares a bootstrap task. `miseConfig` is
   * its root mise.toml, or null when it has none.
   */
  readonly requireBootstrap: (
    miseConfig: string | null,
  ) => Effect.Effect<void, RemoteExecutionUnavailableError>
  /**
   * Check everything else a launch needs without starting a MicroVM. These can
   * change at any time, so every start checks them.
   */
  readonly requireReady: (
    repository: RepositoryRecord,
  ) => Effect.Effect<void, RemoteExecutionUnavailableError>
  /**
   * Launch a MicroVM recorded against the Work Item and bootstrap its
   * checkout. Interruption terminates the MicroVM before it returns.
   * `replaces` is an earlier checkout, which is left alone. The launch is
   * refused while it could only produce the same outdated worker again.
   */
  readonly launch: (input: {
    readonly workItemId: string
    readonly repository: RepositoryRecord
    readonly branch: string
    readonly replaces?: string | undefined
  }) => Effect.Effect<{ readonly directory: string }, LifecycleStepFailedError>
  /**
   * Keep a checkout running and connected for as long as `effect` runs. A
   * suspended MicroVM is resumed and a lost connection made again first. Once
   * lost during `effect`, it is only made again for the next one.
   *
   * A checkout that nothing holds is suspended after a short while. Anything
   * that waits therefore must not hold it.
   */
  readonly hold: <A, E, R>(
    directory: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | LifecycleStepFailedError, R>
  /**
   * Run a shell command in a checkout, holding it meanwhile. A disconnected
   * MicroVM fails; interruption stops the command.
   */
  readonly run: (input: {
    readonly directory: string
    readonly command: string
  }) => Effect.Effect<
    {
      readonly exitCode: number
      readonly stdout: string
      readonly stderr: string
    },
    LifecycleStepFailedError
  >
  /**
   * Terminate every MicroVM of the Work Item that may still be running, but
   * not the one of the `except` directory.
   */
  readonly terminate: (
    workItemId: string,
    options?: { readonly except?: string | undefined },
  ) => Effect.Effect<void, LifecycleStepFailedError>
}

const unavailable = "Remote execution is not available."

export const RemoteCheckout = Context.Reference<RemoteCheckoutShape>(
  "@ready-for-agent/work-item-lifecycle/RemoteCheckout",
  {
    defaultValue: () => ({
      requireBootstrap: () =>
        Effect.fail(
          new RemoteExecutionUnavailableError({ message: unavailable }),
        ),
      requireReady: () =>
        Effect.fail(
          new RemoteExecutionUnavailableError({ message: unavailable }),
        ),
      launch: () =>
        Effect.fail(new LifecycleStepFailedError({ message: unavailable })),
      hold: () =>
        Effect.fail(new LifecycleStepFailedError({ message: unavailable })),
      run: () =>
        Effect.fail(new LifecycleStepFailedError({ message: unavailable })),
      terminate: () =>
        Effect.fail(new LifecycleStepFailedError({ message: unavailable })),
    }),
  },
)

/** What an eligibility result depends on; a change to any of it is a new check. */
type EligibilityKey = Pick<
  RepositoryRecord,
  "id" | "forge" | "forgeHost" | "projectPath" | "localPath" | "isBare"
> & { readonly remoteExecution: RemoteExecution | undefined }

const unreadable = (cause: object) => {
  const remedy = isGitHubRequestError(cause)
    ? cause.message
    : "stderr" in cause && typeof cause.stderr === "string"
      ? githubRejectionRemedy(cause.stderr)
      : null
  return new RemoteExecutionUnavailableError({
    message: `Could not read the Repository's default branch from origin to check its bootstrap task.${remedy === null ? "" : ` ${remedy}`}`,
  })
}

/**
 * Checks whether a Repository can run remotely. Fetching the default branch is
 * slow in a large Repository, so one success counts until the Harness stops or
 * the Repository or remote execution settings change. Concurrent starts share
 * a check. A failure is not kept, so the next start checks again.
 */
export const makeRequireRemoteCheckout = Effect.gen(function* () {
  const remote = yield* RemoteCheckout
  const eligibility = yield* Cache.makeWith(
    (repository: EligibilityKey) =>
      readDefaultBranchFile(repository, "mise.toml").pipe(
        // Starts share this check, so a stuck Git remote must not hold them all.
        Effect.timeout("2 minutes"),
        Effect.mapError(unreadable),
        Effect.flatMap(remote.requireBootstrap),
      ),
    {
      capacity: Number.POSITIVE_INFINITY,
      timeToLive: (exit) => (exit._tag === "Success" ? "Infinity" : 0),
    },
  )
  const latest = new Map<string, EligibilityKey>()

  return (repositoryId: string) =>
    Effect.gen(function* () {
      const db = yield* DbService
      const [repository, { remoteExecution }] = yield* Effect.all([
        resolveRepository(repositoryId),
        db.getConfig,
      ]).pipe(Effect.mapError(unreadable))
      const { id, forge, forgeHost, projectPath, localPath, isBare } =
        repository
      const key: EligibilityKey = {
        id,
        forge,
        forgeHost,
        projectPath,
        localPath,
        isBare,
        remoteExecution,
      }
      const previous = latest.get(id)
      if (previous !== undefined && !Equal.equals(previous, key))
        yield* Cache.invalidate(eligibility, previous)
      latest.set(id, key)
      yield* Cache.get(eligibility, key)
      yield* remote.requireReady(repository)
    })
})

const branchFor = (
  repository: RepositoryRecord,
  context: LifecycleStepContext,
) =>
  workItemBranchName({
    projectPath: repository.projectPath,
    issueNumber: context.issueNumber,
    workItemId: context.workItemId,
    origin: context.origin,
  })

export const quoteShell = (value: string) =>
  `'${value.replaceAll("'", `'"'"'`)}'`

/** Who the operator's own commits in this Repository are attributed to. */
const commitIdentity = (repository: RepositoryRecord) =>
  runGit(repository, ["var", "GIT_AUTHOR_IDENT"]).pipe(
    Effect.map((ident) => /^(.+) <([^<>]+)> \d+ [+-]\d+$/.exec(ident.trim())),
    Effect.orElseSucceed(() => null),
    Effect.flatMap((match) =>
      match?.[1] && match[2]
        ? Effect.succeed({ name: match[1], email: match[2] })
        : Effect.fail(
            new LifecycleStepFailedError({
              message:
                "Set the Git user.name and user.email of this Repository on the Harness host. Commits made on the MicroVM use them.",
            }),
          ),
    ),
  )

/** Exit code when the worker image ignored the pushed branch. */
const WITHOUT_PUSHED_WORK = 45

export const createRemoteCheckout = (context: LifecycleStepContext) =>
  Effect.gen(function* () {
    const remote = yield* RemoteCheckout
    const repository = yield* resolveRepository(context.repositoryId)
    const identity = yield* commitIdentity(repository)
    const branch = branchFor(repository, context)
    // The checkout to replace may have unpushed work, so it is only given up
    // once another one works. A stopped Harness may have left others running.
    const replaces = context.worktreePath ?? undefined
    yield* remote.terminate(context.workItemId, { except: replaces })
    const { directory } = yield* withCapacity(
      HARNESS_WORK,
      remote.launch({
        workItemId: context.workItemId,
        repository,
        branch,
        replaces,
      }),
    )
    const pushed = quoteShell(`refs/remotes/origin/${branch}`)
    // Assess Changes compares the finished work with this commit. Work that was
    // pushed before a checkout was lost still counts as this Work Item's.
    const startingCommitOid = yield* remote
      .run({
        directory,
        command: `git config user.name ${quoteShell(identity.name)} && git config user.email ${quoteShell(identity.email)} || exit 1
if head=$(git rev-parse --verify --quiet ${pushed}); then
  [ "$head" = "$(git rev-parse HEAD)" ] || exit ${WITHOUT_PUSHED_WORK}
  git merge-base HEAD origin/HEAD
else git rev-parse HEAD
fi`,
      })
      .pipe(
        Effect.filterOrFail(
          ({ exitCode }) => exitCode !== WITHOUT_PUSHED_WORK,
          () =>
            new LifecycleStepFailedError({
              message:
                "The MicroVM did not check out the pushed implementation branch. Deploy the current worker image, then Retry.",
            }),
        ),
        Effect.filterOrFail(
          ({ exitCode, stdout }) =>
            exitCode === 0 && /^[0-9a-f]{40,64}$/.test(stdout.trim()),
          () =>
            new LifecycleStepFailedError({
              message: "Could not prepare Git in the remote checkout.",
            }),
        ),
        Effect.map(({ stdout }) => stdout.trim()),
        Effect.tap(() =>
          remote.terminate(context.workItemId, { except: directory }).pipe(
            // The replacement works, so keep it. The old MicroVM stays recorded
            // and Local Cleanup, Abandon and Reset insist on ending it.
            Effect.catch((error) =>
              Effect.logWarning("Could not end a replaced MicroVM", {
                workItemId: context.workItemId,
                error,
              }),
            ),
          ),
        ),
        // The step fails, so do not leave the new MicroVM running.
        Effect.onError(() =>
          remote
            .terminate(context.workItemId, { except: replaces })
            .pipe(Effect.ignore),
        ),
      )
    return { worktreePath: directory, startingCommitOid }
  })

/** What an explicit Retry continues from once the remote checkout is lost. */
export const describeRemoteRecovery = (context: LifecycleStepContext) =>
  Effect.gen(function* () {
    // The first launch was refused, so there is nothing to recover.
    if (context.worktreePath === null)
      return "Implementation has not started, so no work is lost."
    const repository = yield* resolveRepository(context.repositoryId)
    const branch = branchFor(repository, context)
    const listed = yield* runGit(
      repository,
      ["ls-remote", "--heads", "origin", `refs/heads/${branch}`],
      yield* originGitAccess(repository),
    ).pipe(Effect.timeout("20 seconds"))
    return listed.trim() === ""
      ? "The implementation branch was never pushed, so implementation must start over: Retry starts a new MicroVM from the default branch and continues the same Session."
      : `Retry can recover the pushed branch ${branch} at ${listed.trim().slice(0, 9)}: it starts a new MicroVM from there${context.pullRequestNumber === undefined ? "" : " if the pull request still needs one"} and continues the same Session.`
  }).pipe(
    Effect.orElseSucceed(
      () =>
        "Could not check whether the implementation branch was pushed. Retry starts a new MicroVM from that branch, or starts over from the default branch without it, and continues the same Session.",
    ),
  )

export const terminateRemoteCheckout = (context: LifecycleStepContext) =>
  Effect.gen(function* () {
    yield* (yield* RemoteCheckout).terminate(context.workItemId)
  })

/** Reset: the MicroVM first, then any open PR and pushed branch on GitHub. */
export const removeRemoteCheckout = (context: LifecycleStepContext) =>
  Effect.gen(function* () {
    const repository = yield* resolveRepository(context.repositoryId)
    yield* terminateRemoteCheckout(context)
    yield* removeRemoteArtifacts({
      repository,
      branchName: branchFor(repository, context),
    })
  })

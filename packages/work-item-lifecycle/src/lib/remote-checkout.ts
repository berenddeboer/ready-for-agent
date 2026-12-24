import { Context, Effect } from "effect"
import type { RepositoryRecord } from "@ready-for-agent/db-service"
import { HARNESS_WORK, withCapacity } from "./capacity-gate.js"
import { readDefaultBranchFile, resolveRepository } from "./create-worktree.js"
import {
  LifecycleStepFailedError,
  RemoteExecutionUnavailableError,
} from "./errors.js"
import type { LifecycleStepContext } from "./lifecycle-steps.js"
import { removeRemoteArtifacts } from "./remove-worktree.js"
import { workItemBranchName } from "./worktree-names.js"

/** Dedicated MicroVM checkouts, implemented by the Harness application. */
export interface RemoteCheckoutShape {
  /**
   * Check everything a launch needs without starting a MicroVM. `miseConfig`
   * is the default branch's root mise.toml, or null when it has none.
   */
  readonly requireReady: (
    repository: RepositoryRecord,
    miseConfig: string | null,
  ) => Effect.Effect<void, RemoteExecutionUnavailableError>
  /**
   * Launch a MicroVM recorded against the Work Item and bootstrap its
   * checkout. Interruption terminates the MicroVM before it returns.
   */
  readonly launch: (input: {
    readonly workItemId: string
    readonly repository: RepositoryRecord
    readonly branch: string
  }) => Effect.Effect<{ readonly directory: string }, LifecycleStepFailedError>
  /**
   * Run a shell command in a connected checkout. A missing or disconnected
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
  /** Terminate every MicroVM of the Work Item that may still be running. */
  readonly terminate: (
    workItemId: string,
  ) => Effect.Effect<void, LifecycleStepFailedError>
}

const unavailable = "Remote execution is not available."

export const RemoteCheckout = Context.Reference<RemoteCheckoutShape>(
  "@ready-for-agent/work-item-lifecycle/RemoteCheckout",
  {
    defaultValue: () => ({
      requireReady: () =>
        Effect.fail(
          new RemoteExecutionUnavailableError({ message: unavailable }),
        ),
      launch: () =>
        Effect.fail(new LifecycleStepFailedError({ message: unavailable })),
      run: () =>
        Effect.fail(new LifecycleStepFailedError({ message: unavailable })),
      terminate: () =>
        Effect.fail(new LifecycleStepFailedError({ message: unavailable })),
    }),
  },
)

export const requireRemoteCheckout = (repositoryId: string) =>
  Effect.gen(function* () {
    const remote = yield* RemoteCheckout
    const { repository, miseConfig } = yield* Effect.gen(function* () {
      const found = yield* resolveRepository(repositoryId)
      return {
        repository: found,
        miseConfig: yield* readDefaultBranchFile(found, "mise.toml"),
      }
    }).pipe(
      Effect.mapError(
        () =>
          new RemoteExecutionUnavailableError({
            message:
              "Could not read the Repository's default branch from origin to check its bootstrap task.",
          }),
      ),
    )
    yield* remote.requireReady(repository, miseConfig)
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

export const createRemoteCheckout = (context: LifecycleStepContext) =>
  Effect.gen(function* () {
    const remote = yield* RemoteCheckout
    const repository = yield* resolveRepository(context.repositoryId)
    // A stopped Harness may have left the MicroVM of an earlier attempt running.
    yield* remote.terminate(context.workItemId)
    const { directory } = yield* withCapacity(
      HARNESS_WORK,
      remote.launch({
        workItemId: context.workItemId,
        repository,
        branch: branchFor(repository, context),
      }),
    )
    // Assess Changes compares the finished work with this commit.
    const startingCommitOid = yield* remote
      .run({ directory, command: "git rev-parse HEAD" })
      .pipe(
        Effect.filterOrFail(
          ({ exitCode, stdout }) =>
            exitCode === 0 && /^[0-9a-f]{40,64}$/.test(stdout.trim()),
          () =>
            new LifecycleStepFailedError({
              message:
                "Could not read the starting commit of the remote checkout.",
            }),
        ),
        Effect.map(({ stdout }) => stdout.trim()),
        // Without it the step fails, so do not leave the MicroVM running.
        Effect.onError(() =>
          remote.terminate(context.workItemId).pipe(Effect.ignore),
        ),
      )
    return { worktreePath: directory, startingCommitOid }
  })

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

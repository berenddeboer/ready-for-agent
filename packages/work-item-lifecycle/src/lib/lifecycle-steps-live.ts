import { Effect, FileSystem, Layer, Path } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { SqlClient } from "effect/sql"
import {
  ActiveAgentBackend,
  AgentBackend,
  AgentBackendConfigError,
  type StartTurnInput,
  isSelectableAgentBackendId,
} from "@ready-for-agent/agent-backend"
import { AzureDevOpsService } from "@ready-for-agent/azure-devops-service"
import { DbService } from "@ready-for-agent/db-service"
import { GitHubService } from "@ready-for-agent/github-service"
import { GitLabService } from "@ready-for-agent/gitlab-service"
import { KeymaxxerService } from "@ready-for-agent/keymaxxer-service"
import { LinearService } from "@ready-for-agent/linear-service"
import { assessChanges } from "./assess-changes.js"
import {
  CurrentCapturedAgentBackendId,
  CurrentStepRun,
  CurrentTurnStopTracker,
  SharedCapacityGate,
  limitAgentTurns,
} from "./capacity-gate.js"
import {
  CheckoutExecution,
  type CheckoutExecutionShape,
  localCheckoutExecution,
} from "./checkout-execution.js"
import { closeIssue } from "./close-issue.js"
import { commit } from "./commit.js"
import { createPr } from "./create-pr.js"
import { createWorktree } from "./create-worktree.js"
import { decidePrMerge } from "./decide-pr-merge.js"
import { LifecycleStepFailedError } from "./errors.js"
import { implement } from "./implement.js"
import {
  implementFingerprint,
  unchangedSinceImplementReply,
} from "./implement-recovery.js"
import { installDependencies } from "./install-dependencies.js"
import { type LifecycleStepContext, LifecycleSteps } from "./lifecycle-steps.js"
import { markPrReadyForReview } from "./mark-pr-ready-for-review.js"
import { mergePr } from "./merge-pr.js"
import {
  investigatePrStatusChecks,
  watchPrStatusChecks,
} from "./pr-status-checks.js"
import { preCommit } from "./pre-commit.js"
import {
  RemoteCheckout,
  createRemoteCheckout,
  removeRemoteCheckout,
  requireRemoteCheckout,
  terminateRemoteCheckout,
} from "./remote-checkout.js"
import {
  remoteCheckoutAccess,
  remoteImplementFingerprint,
} from "./remote-checkout-access.js"
import { localCleanup, removeWorktree } from "./remove-worktree.js"
import { resolvePrMergeConflict } from "./resolve-pr-merge-conflict.js"
import { review } from "./review.js"
import { isRemoteDirectory } from "./scope-handoff.js"
import { validateSpec } from "./validate-spec.js"

type StepServices =
  | DbService
  | KeymaxxerService
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
  | AgentBackend
  | ActiveAgentBackend
  | GitHubService
  | GitLabService
  | AzureDevOpsService
  | LinearService
  | SqlClient.SqlClient

/**
 * Production LifecycleSteps: Create Worktree through local cleanup, including
 * Assess Changes (git then optional OpenCode confirm) and Close Issue for
 * No-Change Outcomes. Captures platform, database, Keymaxxer, GitHub, GitLab,
 * Azure DevOps, Active Agent Backend, and Agent Backend services so handlers
 * remain `Effect<A, E>` with no requirements.
 */
export const LifecycleStepsLive = Layer.effect(
  LifecycleSteps,
  Effect.gen(function* () {
    const db = yield* DbService
    const keymaxxer = yield* KeymaxxerService
    const checkout = yield* CheckoutExecution
    const remoteCheckout = yield* RemoteCheckout
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const fallbackAgentBackend = yield* AgentBackend
    const activeAgentBackend = yield* ActiveAgentBackend
    const github = yield* GitHubService
    const gitlab = yield* GitLabService
    const azureDevOps = yield* AzureDevOpsService
    const linear = yield* LinearService
    const sql = yield* SqlClient.SqlClient
    // Dispatch Agent Turns by the Work Item's captured backend (ambient) so
    // concurrent dual-backend fleets never share the process-wide proxy.
    // Fail closed: non-selectable capture, or null capture while a Step Run
    // fiber is in flight (no silent proxy fallback for lifecycle turns).
    const resolveCapturedBackendId = Effect.gen(function* () {
      const captured = yield* CurrentCapturedAgentBackendId
      if (captured === null) {
        const stepRun = yield* CurrentStepRun
        if (stepRun !== null) {
          return yield* new AgentBackendConfigError({
            message:
              "Work Item captured Agent Backend is missing on an in-flight Step Run",
          })
        }
        return null
      }
      if (!isSelectableAgentBackendId(captured)) {
        return yield* new AgentBackendConfigError({
          message: `Work Item captured Agent Backend is not selectable: ${captured}`,
        })
      }
      return captured
    })
    // Every turn of a Step Run carries a stop obligation, so no Lifecycle Step
    // can forget it.
    const withStopTracker = <I extends StartTurnInput>(input: I) =>
      CurrentTurnStopTracker.pipe(
        Effect.map((tracker) =>
          tracker === undefined || input.trackImplementStop !== undefined
            ? input
            : { ...input, trackTurnStop: tracker },
        ),
      )
    const routedAgentBackend = AgentBackend.of({
      startTurn: (input) =>
        Effect.gen(function* () {
          const captured = yield* resolveCapturedBackendId
          if (captured === null) {
            return yield* fallbackAgentBackend.startTurn(input)
          }
          return yield* activeAgentBackend.startTurn(
            captured,
            yield* withStopTracker(input),
          )
        }),
      continueTurn: (input) =>
        Effect.gen(function* () {
          const captured = yield* resolveCapturedBackendId
          if (captured === null) {
            return yield* fallbackAgentBackend.continueTurn(input)
          }
          return yield* activeAgentBackend.continueTurn(
            captured,
            yield* withStopTracker(input),
          )
        }),
      inspect: (input) =>
        Effect.gen(function* () {
          const captured = yield* resolveCapturedBackendId
          if (captured === null) {
            return yield* fallbackAgentBackend.inspect(input)
          }
          return yield* activeAgentBackend.inspectBackend(captured, input)
        }),
    })
    const gate = yield* SharedCapacityGate
    const agentBackend = limitAgentTurns(routedAgentBackend, gate)

    const services = Layer.mergeAll(
      Layer.succeed(DbService, db),
      Layer.succeed(KeymaxxerService, keymaxxer),
      Layer.succeed(CheckoutExecution, checkout),
      Layer.succeed(RemoteCheckout, remoteCheckout),
      Layer.succeed(SharedCapacityGate, gate),
      Layer.succeed(FileSystem.FileSystem, fs),
      Layer.succeed(Path.Path, path),
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Layer.succeed(AgentBackend, agentBackend),
      Layer.succeed(ActiveAgentBackend, activeAgentBackend),
      Layer.succeed(GitHubService, github),
      Layer.succeed(GitLabService, gitlab),
      Layer.succeed(AzureDevOpsService, azureDevOps),
      Layer.succeed(LinearService, linear),
      Layer.succeed(SqlClient.SqlClient, sql),
    )

    const withServices = <A, E>(effect: Effect.Effect<A, E, StepServices>) =>
      effect.pipe(Effect.provide(services))

    /**
     * Run a checkout step where the Work Item's checkout is. Losing a remote
     * checkout is the reason reported, whichever operation noticed it.
     */
    const inCheckout = <A, E>(
      context: LifecycleStepContext,
      effect: Effect.Effect<A, E, StepServices>,
    ): Effect.Effect<A, E | LifecycleStepFailedError> => {
      if (!context.remote) return withServices(effect)
      const directory = context.worktreePath ?? ""
      const requireConnected = remoteCheckout.run({
        directory,
        command: "true",
      })
      return requireConnected.pipe(
        Effect.andThen(
          withServices(
            effect.pipe(
              Effect.provide(remoteCheckoutAccess(remoteCheckout, directory)),
            ),
          ).pipe(Effect.tapError(() => requireConnected)),
        ),
      )
    }

    /**
     * Fail closed: the step below works in a host checkout, so a remote Work
     * Item must stop here until the step can run in its MicroVM.
     */
    const localOnly = <A, E>(
      context: LifecycleStepContext,
      effect: Effect.Effect<A, E, StepServices>,
    ) =>
      context.remote
        ? Effect.fail(
            new LifecycleStepFailedError({
              message:
                "This Lifecycle Step cannot run on a MicroVM yet. The work is still in the remote checkout, and nothing ran on the Harness machine.",
            }),
          )
        : withServices(effect)

    return LifecycleSteps.of({
      requireRemoteCheckout: (repositoryId) =>
        withServices(requireRemoteCheckout(repositoryId)),
      createWorktree: (context) =>
        context.remote
          ? withServices(createRemoteCheckout(context))
          : withServices(createWorktree(context)),
      validateSpec: (context, input) =>
        withServices(validateSpec(context, input)),
      installDependencies: (context) =>
        // The remote bootstrap task has already prepared dependencies.
        context.remote
          ? Effect.void
          : withServices(installDependencies(context)),
      implement: (context) => inCheckout(context, implement(context)),
      implementFingerprint: (cwd) =>
        isRemoteDirectory(cwd)
          ? remoteImplementFingerprint(remoteCheckout, cwd)
          : withServices(implementFingerprint(cwd)),
      // Only asked after a Harness crash, which also ends the connection to
      // the MicroVM. Null makes Implement continue rather than reuse a reply.
      unchangedSinceImplementReply: (cwd, completedAt) =>
        isRemoteDirectory(cwd)
          ? Effect.succeed(null)
          : withServices(unchangedSinceImplementReply(cwd, completedAt)),
      assessChanges: (context) => inCheckout(context, assessChanges(context)),
      preCommit: (context) => inCheckout(context, preCommit(context)),
      review: (context) => inCheckout(context, review(context)),
      commit: (context) => localOnly(context, commit(context)),
      createPr: (context) => localOnly(context, createPr(context)),
      watchPrStatusChecks: (context) =>
        localOnly(context, watchPrStatusChecks(context)),
      resolvePrMergeConflict: (context) =>
        localOnly(context, resolvePrMergeConflict(context)),
      investigatePrStatusChecks: (context) =>
        localOnly(context, investigatePrStatusChecks(context)),
      markPrReadyForReview: (context) =>
        localOnly(context, markPrReadyForReview(context)),
      decidePrMerge: (context) => localOnly(context, decidePrMerge(context)),
      mergePr: (context) => localOnly(context, mergePr(context)),
      // Works on the tracker alone; local cleanup then ends the MicroVM.
      closeIssue: (context) => withServices(closeIssue(context)),
      localCleanup: (context) =>
        context.remote
          ? withServices(terminateRemoteCheckout(context))
          : withServices(localCleanup(context)),
      removeWorktree: (context) =>
        context.remote
          ? withServices(removeRemoteCheckout(context))
          : withServices(removeWorktree(context)),
    })
  }),
)

/** The factory pins its argument (local by default) over any outer provider.
 * Use LifecycleStepsLive directly to inherit CheckoutExecution from context. */
export const makeLifecycleStepsLive = (
  checkout: CheckoutExecutionShape = localCheckoutExecution,
) =>
  LifecycleStepsLive.pipe(
    Layer.provide(Layer.succeed(CheckoutExecution, checkout)),
  )

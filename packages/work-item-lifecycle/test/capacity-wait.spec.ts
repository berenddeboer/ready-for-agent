import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Deferred, Effect, Fiber, Layer, Option } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { DatabaseTest, makeFileDatabaseTest } from "@ready-for-agent/db/test"
import { DbService, DbServiceLive } from "@ready-for-agent/db-service"
import { QueueService } from "@ready-for-agent/queue-service"
import { SqliteQueueServiceLive } from "@ready-for-agent/sqlite-queue-service"
import {
  LifecycleSteps,
  type LifecycleStepsShape,
  WORK_ITEM_LIFECYCLE_QUEUE,
  WorkItemLifecycle,
  WorkItemLifecycleLive,
  type WorkItemRecord,
  stubActiveAgentBackendLayer,
  stubAzureDevOpsServiceLayer,
  stubGitHubServiceLayer,
  stubGitLabServiceLayer,
  stubLinearServiceLayer,
} from "../src/index.js"
import {
  AGENT_DECISION,
  AGENT_WORK,
  type CapacityGate,
  HARNESS_WORK,
  LOCAL_WORK,
  isCapacityWaitReason,
  makeCapacityGate,
} from "../src/lib/capacity-gate.js"
import {
  STEP_RUN_REASON,
  WAITING_FOR_AGENT_TURN_MESSAGE,
  WAITING_FOR_LOCAL_CAPACITY_MESSAGE,
} from "../src/lib/types.js"
import { describe, expect, it, setDefaultTimeout } from "bun:test"

setDefaultTimeout(30_000)

const worktree = {
  worktreePath: "/tmp/worktrees/capacity-wait",
  startingCommitOid: "abc123",
}

const unused = () => Effect.die("unused")

/** Only the given steps matter here. Their bodies take capacity from `gate`. */
const makeLayer = (
  createWorktree: (
    gate: CapacityGate,
    issueNumber: number | null,
  ) => ReturnType<LifecycleStepsShape["createWorktree"]>,
  filename?: string,
  implement: (
    gate: CapacityGate,
  ) => ReturnType<LifecycleStepsShape["implement"]> = unused,
) =>
  WorkItemLifecycleLive.pipe(
    Layer.provideMerge(
      stubActiveAgentBackendLayer({
        models: [
          { id: "build-model", thinkingLevels: ["low"] },
          { id: "other-model", thinkingLevels: ["low"] },
        ],
      }),
    ),
    Layer.provideMerge(stubGitHubServiceLayer()),
    Layer.provideMerge(stubGitLabServiceLayer()),
    Layer.provideMerge(stubAzureDevOpsServiceLayer()),
    Layer.provideMerge(stubLinearServiceLayer()),
    Layer.provideMerge(
      Layer.effect(
        LifecycleSteps,
        Effect.gen(function* () {
          const gate = yield* makeCapacityGate(
            yield* DbService,
            yield* SqlClient.SqlClient,
          )
          return LifecycleSteps.of({
            createWorktree: (context) =>
              createWorktree(gate, context.issueNumber),
            installDependencies: unused,
            implement: () => implement(gate),
            assessChanges: unused,
            preCommit: unused,
            review: unused,
            commit: unused,
            createPr: unused,
            watchPrStatusChecks: unused,
            resolvePrMergeConflict: unused,
            investigatePrStatusChecks: unused,
            markPrReadyForReview: unused,
            decidePrMerge: unused,
            mergePr: unused,
            closeIssue: unused,
            localCleanup: unused,
            removeWorktree: unused,
          })
        }),
      ),
    ),
    Layer.provideMerge(DbServiceLive),
    Layer.provideMerge(SqliteQueueServiceLive),
    Layer.provideMerge(
      filename === undefined ? DatabaseTest : makeFileDatabaseTest(filename),
    ),
    Layer.provideMerge(TestClock.layer()),
  )

const seed = Effect.gen(function* () {
  const db = yield* DbService
  yield* db.updateConfig({
    selectedAgentBackend: "opencode",
    defaultModel: "build-model",
    defaultThinkingLevel: "low",
    reviewModel: null,
    reviewThinkingLevel: null,
    maxConcurrentAgentTurns: 1,
    maxConcurrentWorkItems: 1,
  })
  const repository = yield* db.addRepository({
    forge: "github",
    forgeHost: "github.com",
    projectPath: "acme/widgets",
    localPath: "/repos/acme/capacity-wait.git",
    isBare: true,
  })
  const lifecycle = yield* WorkItemLifecycle
  const implement = (issueNumber: number) =>
    db
      .storeIssue({
        repositoryId: repository.id,
        issueNumber,
        title: "Issue",
        body: "body",
        url: `https://github.com/acme/widgets/issues/${issueNumber}`,
        state: "OPEN",
        githubCreatedAt: new Date("2026-01-15T12:00:00.000Z"),
        issueAuthor: null,
        parent: null,
        parentPosition: null,
        hasChildren: false,
        blockedBy: [],
      })
      .pipe(
        Effect.flatMap((issue) =>
          lifecycle.implementNow(repository.id, issue.nativeId),
        ),
      )
  return { implement, lifecycle }
})

const claim = Effect.gen(function* () {
  const queue = yield* QueueService
  const sql = yield* SqlClient.SqlClient
  yield* sql.unsafe(`UPDATE job_queue SET available_at = 0`)
  const job = yield* queue.rawClaim(WORK_ITEM_LIFECYCLE_QUEUE)
  return Option.map(
    job,
    ({ payload }) => (payload as { stepRunId: string }).stepRunId,
  )
})

/** Deliveries made in the same millisecond have no order, so name the item. */
const run = (workItem: WorkItemRecord) =>
  Effect.gen(function* () {
    const lifecycle = yield* WorkItemLifecycle
    yield* claim
    return yield* lifecycle
      .runStep(workItem.stepRuns[0]!.id)
      // The harness starts each Step Run as a detached fiber.
      .pipe(Effect.forkDetach)
  })

const settle = TestClock.adjust("100 millis")

/** Wait until the Work Item's only Step Run names a capacity limit. */
const waitingStepRun = (workItemId: string) =>
  Effect.gen(function* () {
    const lifecycle = yield* WorkItemLifecycle
    for (;;) {
      const [stepRun] = (yield* lifecycle.getWorkItem(workItemId)).stepRuns
      if (isCapacityWaitReason(stepRun?.reasonCode ?? null)) return stepRun!
      yield* TestClock.adjust("10 millis")
    }
  }).pipe(Effect.timeout("5 seconds"))

describe("a Step Run waiting for its first capacity", () => {
  it("stays queued with the limit named, then runs once capacity frees", async () => {
    const release = Deferred.makeUnsafe<void>()
    await Effect.runPromise(
      Effect.gen(function* () {
        const { implement, lifecycle } = yield* seed
        const holder = yield* implement(1)
        const waiter = yield* implement(2)
        const holding = yield* run(holder)
        yield* settle
        const waiting = yield* run(waiter)
        expect(yield* waitingStepRun(waiter.id)).toMatchObject({
          status: "queued",
          startedAt: null,
          reasonCode: STEP_RUN_REASON.waitingForLocalCapacity,
          reasonMessage: WAITING_FOR_LOCAL_CAPACITY_MESSAGE,
        })

        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(holding)
        expect(yield* Fiber.join(waiting)).toMatchObject({ _tag: "processed" })
        const after = yield* lifecycle.getWorkItem(waiter.id)
        expect(after.state).toBe("install_dependencies")
        expect(after.stepRuns[0]).toMatchObject({
          status: "succeeded",
          reasonCode: null,
        })
      }).pipe(
        Effect.provide(
          makeLayer((gate, issue) =>
            gate.withCapacity(
              LOCAL_WORK,
              issue === 1
                ? Deferred.await(release).pipe(Effect.as(worktree))
                : Effect.succeed(worktree),
            ),
          ),
        ),
      ),
    )
  })

  it("records the model it runs with, not the one set before the wait", async () => {
    const release = Deferred.makeUnsafe<void>()
    await Effect.runPromise(
      Effect.gen(function* () {
        const { implement } = yield* seed
        const db = yield* DbService
        const sql = yield* SqlClient.SqlClient
        const holder = yield* implement(1)
        const waiter = yield* implement(2)
        yield* sql.unsafe(
          "UPDATE work_item SET state = 'implement' WHERE id = ?",
          [waiter.id],
        )
        yield* sql.unsafe(
          "UPDATE step_run SET step = 'implement' WHERE work_item_id = ?",
          [waiter.id],
        )
        const holding = yield* run(holder)
        yield* settle
        const waiting = yield* run(waiter)
        yield* waitingStepRun(waiter.id)
        const recorded = sql.unsafe(
          "SELECT role, model FROM step_run_agent_model WHERE step_run_id = ?",
          [waiter.stepRuns[0]!.id],
        )
        expect(yield* recorded).toEqual([])

        yield* db.updateConfig({
          selectedAgentBackend: "opencode",
          defaultModel: "other-model",
          defaultThinkingLevel: "low",
          reviewModel: null,
          reviewThinkingLevel: null,
          maxConcurrentAgentTurns: 1,
          maxConcurrentWorkItems: 1,
        })
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(holding)
        expect(yield* Fiber.join(waiting)).toMatchObject({ _tag: "processed" })
        expect(yield* recorded).toEqual([
          { role: "build", model: "other-model" },
        ])
      }).pipe(
        Effect.provide(
          makeLayer(
            (gate) =>
              gate.withCapacity(
                LOCAL_WORK,
                Deferred.await(release).pipe(Effect.as(worktree)),
              ),
            undefined,
            (gate) => gate.withCapacity(AGENT_WORK, Effect.succeed("ses_test")),
          ),
        ),
      ),
    )
  })

  it("is cancelled by Pause, never gets the freed capacity, and can Start again", async () => {
    const release = Deferred.makeUnsafe<void>()
    const ran: (number | null)[] = []
    await Effect.runPromise(
      Effect.gen(function* () {
        const { implement, lifecycle } = yield* seed
        const holder = yield* implement(1)
        const waiter = yield* implement(2)
        const holding = yield* run(holder)
        yield* settle
        const waiting = yield* run(waiter)
        yield* waitingStepRun(waiter.id)

        yield* lifecycle.pause(waiter.id)
        expect(yield* Fiber.join(waiting)).toEqual({ _tag: "noop" })
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(holding)
        yield* settle
        expect(ran).toEqual([1])
        expect(
          (yield* lifecycle.getWorkItem(waiter.id)).stepRuns.map(
            ({ status }) => status,
          ),
        ).toEqual(["cancelled"])

        const started = yield* lifecycle.start(waiter.id)
        const next = started.stepRuns.at(-1)!
        expect(next.status).toBe("queued")
        expect(yield* lifecycle.runStep(next.id)).toMatchObject({
          _tag: "processed",
        })
        expect(ran).toEqual([1, 2])
      }).pipe(
        Effect.provide(
          makeLayer((gate, issue) =>
            gate.withCapacity(
              LOCAL_WORK,
              Effect.sync(() => ran.push(issue)).pipe(
                Effect.andThen(
                  issue === 1 ? Deferred.await(release) : Effect.void,
                ),
                Effect.as(worktree),
              ),
            ),
          ),
        ),
      ),
    )
  })

  it("resumes after a restart without Retry", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rfa-capacity-wait-"))
    const filename = join(dir, "harness.sqlite")
    const release = Deferred.makeUnsafe<void>()
    const ran: (number | null)[] = []
    try {
      const { holding, waiterId } = await Effect.runPromise(
        Effect.gen(function* () {
          const { implement } = yield* seed
          const holder = yield* implement(1)
          const waiter = yield* implement(2)
          const holding = yield* run(holder)
          yield* settle
          yield* run(waiter)
          yield* waitingStepRun(waiter.id)
          return { holding, waiterId: waiter.id }
        }).pipe(
          Effect.provide(
            makeLayer(
              (gate, issue) =>
                gate.withCapacity(
                  LOCAL_WORK,
                  Effect.sync(() => ran.push(issue)).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.as(worktree),
                  ),
                ),
              filename,
            ),
          ),
        ),
      )
      // Work that ends during shutdown must not start a waiting Step Run.
      await Effect.runPromise(
        Deferred.succeed(release, undefined).pipe(
          Effect.andThen(Fiber.await(holding)),
        ),
      )
      expect(ran).toEqual([1])

      await Effect.runPromise(
        Effect.gen(function* () {
          const lifecycle = yield* WorkItemLifecycle
          yield* lifecycle.interruptRunningStepRunsFromPriorWorker
          const [queued] = (yield* lifecycle.getWorkItem(waiterId)).stepRuns
          expect(queued?.status).toBe("queued")
          expect(yield* claim).toEqual(Option.some(queued!.id))
          expect(yield* lifecycle.runStep(queued!.id)).toMatchObject({
            _tag: "processed",
          })
          expect(
            (yield* lifecycle.getWorkItem(waiterId)).stepRuns[0]?.status,
          ).toBe("succeeded")
        }).pipe(
          Effect.provide(
            makeLayer(
              (gate) => gate.withCapacity(LOCAL_WORK, Effect.succeed(worktree)),
              filename,
            ),
          ),
        ),
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("a later capacity wait", () => {
  it("does not repeat a harness operation while an agent waits to repair it", async () => {
    const release = Deferred.makeUnsafe<void>()
    let operations = 0
    let repairs = 0
    await Effect.runPromise(
      Effect.gen(function* () {
        const { implement, lifecycle } = yield* seed
        const holder = yield* implement(1)
        const waiter = yield* implement(2)
        const holding = yield* run(holder)
        yield* settle
        const waiting = yield* run(waiter)
        expect(yield* waitingStepRun(waiter.id)).toMatchObject({
          status: "running",
        })
        expect([operations, repairs]).toEqual([1, 0])
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(holding)
        yield* Fiber.join(waiting)
        expect([operations, repairs]).toEqual([1, 1])
        expect((yield* lifecycle.getWorkItem(waiter.id)).state).toBe(
          "install_dependencies",
        )
      }).pipe(
        Effect.provide(
          makeLayer((gate, issue) =>
            issue === 1
              ? gate.withCapacity(
                  AGENT_WORK,
                  Deferred.await(release).pipe(Effect.as(worktree)),
                )
              : gate
                  .withCapacity(
                    HARNESS_WORK,
                    Effect.sync(() => {
                      operations += 1
                    }),
                  )
                  .pipe(
                    Effect.andThen(
                      gate.withCapacity(
                        AGENT_WORK,
                        Effect.sync(() => {
                          repairs += 1
                          return worktree
                        }),
                      ),
                    ),
                  ),
          ),
        ),
      ),
    )
  })

  it("keeps the Step Run running, and Interrupt stops it without a grant", async () => {
    const release = Deferred.makeUnsafe<void>()
    let continued = false
    await Effect.runPromise(
      Effect.gen(function* () {
        const { implement, lifecycle } = yield* seed
        const holder = yield* implement(1)
        const waiter = yield* implement(2)
        const holding = yield* run(holder)
        yield* settle
        const waiting = yield* run(waiter)
        expect(yield* waitingStepRun(waiter.id)).toMatchObject({
          status: "running",
          reasonCode: STEP_RUN_REASON.waitingForAgentTurn,
          reasonMessage: WAITING_FOR_AGENT_TURN_MESSAGE,
        })
        yield* lifecycle.pause(waiter.id)
        expect(
          (yield* lifecycle.getWorkItem(waiter.id)).stepRuns[0]?.status,
        ).toBe("running")
        yield* lifecycle.interrupt(waiter.id)
        yield* Fiber.join(waiting)
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(holding)
        yield* settle
        expect(
          (yield* lifecycle.getWorkItem(waiter.id)).stepRuns[0]?.status,
        ).toBe("interrupted")
        expect(continued).toBe(false)
      }).pipe(
        Effect.provide(
          makeLayer((gate, issue) =>
            issue === 1
              ? gate.withCapacity(
                  AGENT_DECISION,
                  Deferred.await(release).pipe(Effect.as(worktree)),
                )
              : gate.withCapacity(LOCAL_WORK, Effect.void).pipe(
                  Effect.andThen(
                    gate.withCapacity(
                      AGENT_DECISION,
                      Effect.sync(() => {
                        continued = true
                        return worktree
                      }),
                    ),
                  ),
                ),
          ),
        ),
      ),
    )
  })
})

describe("upgrade from Worker Slots", () => {
  it("gives a Work Item that waited for a Worker Slot its Step Run at startup", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { implement, lifecycle } = yield* seed
        const sql = yield* SqlClient.SqlClient
        const waiter = yield* implement(1)
        const paused = yield* implement(2)
        yield* sql.unsafe("DELETE FROM step_run")
        yield* sql.unsafe("DELETE FROM job_queue")
        yield* sql.unsafe("UPDATE work_item SET waiting_since = 1")
        yield* sql.unsafe("UPDATE work_item SET paused = 1 WHERE id = ?", [
          paused.id,
        ])

        yield* lifecycle.interruptRunningStepRunsFromPriorWorker
        yield* lifecycle.interruptRunningStepRunsFromPriorWorker

        expect(
          (yield* lifecycle.getWorkItem(waiter.id)).stepRuns,
        ).toMatchObject([{ step: "create_worktree", status: "queued" }])
        expect((yield* lifecycle.getWorkItem(paused.id)).stepRuns).toEqual([])
        expect(
          yield* sql.unsafe(
            "SELECT id FROM work_item WHERE waiting_since IS NOT NULL",
          ),
        ).toEqual([])
      }).pipe(Effect.provide(makeLayer(() => Effect.succeed(worktree)))),
    )
  })
})

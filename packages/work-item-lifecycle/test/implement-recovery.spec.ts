import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { unchangedSinceImplementReply } from "../src/lib/implement-recovery.js"
import { describe, expect, it } from "bun:test"

const HOUR = 3_600_000

const withWorktree = async (
  assert: (root: string, filesWrittenAt: number) => Promise<void>,
) => {
  const root = await mkdtemp(join(tmpdir(), "rfa-implement-recovery-"))
  try {
    await Bun.$`git init -q`.cwd(root).quiet()
    await Bun.$`git -c commit.gpgsign=false -c user.name=Test -c user.email=test@example.org commit -qm initial --allow-empty`
      .cwd(root)
      .quiet()
    await mkdir(join(root, ".ready-for-agent"))
    await writeFile(join(root, ".ready-for-agent", "scope.md"), "scope")
    // The OS stamps the files, so the scenarios are relative to real time.
    await assert(root, Date.now())
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

describe("unchangedSinceImplementReply", () => {
  it.each([
    ["past reply after the last edit", HOUR, 2 * HOUR, true],
    ["reply completed at the current instant", HOUR, HOUR, true],
    ["reply completed in the future", HOUR, HOUR - 1, null],
    ["past reply before the last edit", -HOUR, HOUR, false],
  ] as const)("%s", (_name, completedAfter, nowAfter, expected) =>
    withWorktree(async (root, filesWrittenAt) => {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(filesWrittenAt + nowAfter)
          return yield* unchangedSinceImplementReply(
            root,
            filesWrittenAt + completedAfter,
          )
        }).pipe(
          Effect.provide(Layer.merge(BunServices.layer, TestClock.layer())),
        ),
      )
      expect(result).toBe(expected)
    }),
  )
})

import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Effect, FileSystem, type Layer } from "effect"
import { runGitInWorktree } from "../src/lib/checkout-execution.js"
import { LifecycleStepFailedError } from "../src/lib/errors.js"
import { gitExitCode, runGit } from "../src/lib/git.js"
import {
  remoteCheckoutAccess,
  remoteImplementFingerprint,
} from "../src/lib/remote-checkout-access.js"
import { describe, expect, it } from "bun:test"

const directory = "rfa-test:~/repo"

/** A MicroVM stand-in: a shell in a separate home directory. */
const scenario = async (
  test: (fixture: {
    readonly home: string
    readonly repo: string
    readonly remote: Parameters<typeof remoteCheckoutAccess>[0]
  }) => Effect.Effect<
    void,
    unknown,
    | Layer.Success<ReturnType<typeof remoteCheckoutAccess>>
    | BunServices.BunServices
  >,
) => {
  const home = await mkdtemp(join(tmpdir(), "rfa-remote-access-"))
  const repo = join(home, "repo")
  await mkdir(repo)
  const remote: Parameters<typeof remoteCheckoutAccess>[0] = {
    run: (input) =>
      Effect.sync(() => {
        expect(input.directory).toBe(directory)
        const result = Bun.spawnSync(["sh", "-c", input.command], {
          cwd: repo,
          env: { HOME: home, PATH: process.env.PATH ?? "" },
        })
        return {
          exitCode: result.exitCode,
          stdout: result.stdout.toString(),
          stderr: result.stderr.toString(),
        }
      }),
  }
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        for (const args of [
          ["init", "-q"],
          [
            "-c",
            "user.name=T",
            "-c",
            "user.email=t@example.com",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "base",
          ],
        ])
          expect((yield* runGitInWorktree(directory, args)).exitCode).toBe(0)
        yield* test({ home, repo, remote })
      }).pipe(
        Effect.provide(remoteCheckoutAccess(remote, directory)),
        Effect.provide(BunServices.layer),
      ),
    )
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

describe("remote checkout access", () => {
  it("runs Git in the remote checkout and keeps its result", () =>
    scenario(({ repo }) =>
      Effect.gen(function* () {
        const repository = { localPath: directory, isBare: false }
        expect(
          (yield* runGit(repository, ["rev-parse", "--show-toplevel"])).trim(),
        ).toBe(repo)
        expect(
          yield* gitExitCode(repository, ["rev-parse", "--verify", "missing"]),
        ).toBe(128)
        const failed = yield* runGitInWorktree(directory, ["it's", "$HOME"])
        expect(failed.exitCode).not.toBe(0)
        expect(failed.stderr).toContain("it's")
        const elsewhere = yield* runGitInWorktree("/tmp", ["status"]).pipe(
          Effect.flip,
        )
        expect(String(elsewhere)).toContain("not for this remote checkout")
      }),
    ))

  it("keeps file operations in the remote home", () =>
    scenario(({ home, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        expect((yield* fs.stat(directory)).type).toBe("Directory")
        expect(yield* fs.exists("~/repo/it's here/a")).toBe(false)
        yield* fs.makeDirectory(`${directory}/it's here`, { recursive: true })
        // Larger than one shell argument, and split inside a character.
        const content = `x${"é".repeat(150_000)}\n`
        yield* fs.writeFileString("~/repo/it's here/a", content)
        expect(yield* fs.readFileString("~/repo/it's here/a")).toBe(content)
        expect(
          yield* Effect.promise(() =>
            readFile(join(repo, "it's here/a"), "utf8"),
          ),
        ).toBe(content)
        const missing = yield* fs
          .readFileString("~/repo/none")
          .pipe(Effect.flip)
        expect(missing.reason._tag).toBe("NotFound")

        const temporary = yield* Effect.scoped(
          Effect.gen(function* () {
            const path = yield* fs.makeTempFileScoped({ suffix: ".log" })
            expect(path).toStartWith("~/")
            expect(yield* fs.exists(path)).toBe(true)
            return path
          }),
        )
        expect(
          yield* Effect.promise(() =>
            Bun.file(join(home, temporary.slice(2))).exists(),
          ),
        ).toBe(false)
      }),
    ))

  it("fingerprints every kind of change", () =>
    scenario(({ repo, remote }) =>
      Effect.gen(function* () {
        const take = remoteImplementFingerprint(remote, directory)
        const edit = (run: () => Promise<unknown>) => Effect.promise(run)
        const seen = [yield* take]
        expect(yield* take).toBe(seen[0]!)
        for (const change of [
          () => writeFile(join(repo, "a file"), "one"),
          // The status stays "untracked"; only the content differs.
          () => writeFile(join(repo, "a file"), "two"),
          () => symlink("/nowhere", join(repo, "link")),
        ]) {
          yield* edit(change)
          seen.push(yield* take)
        }
        yield* runGitInWorktree(directory, ["add", "-A"])
        seen.push(yield* take)
        yield* edit(() => rm(join(repo, "a file")))
        seen.push(yield* take)
        expect(seen).not.toContain(null)
        expect(new Set(seen).size).toBe(seen.length)
      }),
    ))

  it("reports a disconnected MicroVM", async () => {
    const remote = {
      run: () =>
        Effect.fail(
          new LifecycleStepFailedError({ message: "The VM is not connected." }),
        ),
    }
    await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        for (const attempt of [
          fs.exists(directory).pipe(Effect.asVoid),
          runGitInWorktree(directory, ["status"]).pipe(Effect.asVoid),
        ])
          expect(String(yield* attempt.pipe(Effect.flip))).toContain(
            "The VM is not connected.",
          )
        expect(yield* remoteImplementFingerprint(remote, directory)).toBeNull()
      }).pipe(
        Effect.provide(remoteCheckoutAccess(remote, directory)),
        Effect.provide(BunServices.layer),
      ),
    )
  })
})

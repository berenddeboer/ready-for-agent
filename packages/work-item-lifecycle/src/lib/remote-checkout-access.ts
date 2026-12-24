import { createHash } from "node:crypto"
import {
  ByteSize,
  Effect,
  FileSystem,
  Layer,
  Option,
  PlatformError,
  Redacted,
  Sink,
  Stream,
} from "effect"
import { ChildProcessSpawner } from "effect/process"
import {
  CheckoutExecution,
  type CheckoutExecutionShape,
} from "./checkout-execution.js"
import type { RemoteCheckoutShape } from "./remote-checkout.js"
import { remotePath } from "./scope-handoff.js"

const quote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`

// One shell argument is limited to 128 KiB on Linux.
const WRITE_CHUNK_BYTES = 60_000

const unavailable = (
  method: string,
  description: string,
  tag: "NotFound" | "Unknown" = "Unknown",
) =>
  PlatformError.systemError({
    _tag: tag,
    module: "RemoteCheckout",
    method,
    description,
  })

const NO_FILE = 44

/**
 * The checkout services of a Lifecycle Step whose Work Item is on a MicroVM.
 * Every command and path goes to that MicroVM, so a step using them cannot
 * reach a file or start a process on the Harness machine.
 */
export const remoteCheckoutAccess = (
  remote: Pick<RemoteCheckoutShape, "run">,
  directory: string,
) => {
  const run = (method: string, command: string) =>
    remote
      .run({ directory, command })
      .pipe(Effect.mapError(({ message }) => unavailable(method, message)))

  /** A path as the MicroVM's shell sees it; "~" is the checkout owner's home. */
  const shellPath = (path: string) => {
    const local = remotePath(path)
    return local.startsWith("~/")
      ? `"$HOME"/${quote(local.slice(2))}`
      : quote(local)
  }

  const fileCommand = (method: string, path: string, command: string) =>
    run(method, command).pipe(
      Effect.flatMap(({ exitCode, stdout, stderr }) =>
        exitCode === 0
          ? Effect.succeed(stdout)
          : Effect.fail(
              unavailable(
                method,
                `${path}: ${stderr.trim() || `exit ${exitCode}`}`,
                exitCode === NO_FILE ? "NotFound" : "Unknown",
              ),
            ),
      ),
    )

  const exists = (path: string) =>
    fileCommand(
      "exists",
      path,
      `test -e ${shellPath(path)} && echo yes || echo no`,
    ).pipe(Effect.map((answer) => answer.trim() === "yes"))

  const writeFileString = (path: string, content: string) =>
    Effect.gen(function* () {
      const bytes = Buffer.from(content, "utf8")
      const target = shellPath(path)
      let start = 0
      do {
        const chunk = bytes
          .subarray(start, start + WRITE_CHUNK_BYTES)
          .toString("base64")
        yield* fileCommand(
          "writeFileString",
          path,
          `printf %s ${quote(chunk)} | base64 -d ${start === 0 ? ">" : ">>"} ${target}`,
        )
        start += WRITE_CHUNK_BYTES
      } while (start < bytes.length)
    })

  const remove = (path: string) =>
    fileCommand("remove", path, `rm -rf ${shellPath(path)}`).pipe(Effect.asVoid)

  // Agents may only read files under the checkout owner's home, so temporary
  // files go there and not in /tmp.
  const makeTempFile = (
    options?: Parameters<FileSystem.FileSystem["makeTempFile"]>[0],
  ) => {
    const name = `${options?.prefix ?? ""}${crypto.randomUUID()}${options?.suffix ?? ""}`
    const path = options?.directory
      ? `${remotePath(options.directory)}/${name}`
      : `~/.ready-for-agent-tmp/${crypto.randomUUID()}/${name}`
    return fileCommand(
      "makeTempFile",
      path,
      `umask 077; mkdir -p "$(dirname ${shellPath(path)})" && : > ${shellPath(path)}`,
    ).pipe(Effect.as(path))
  }

  const fileSystem = FileSystem.makeNoop({
    exists,
    stat: (path) =>
      fileCommand(
        "stat",
        path,
        `if [ -d ${shellPath(path)} ]; then echo Directory; elif [ -e ${shellPath(path)} ]; then echo File; else exit ${NO_FILE}; fi`,
      ).pipe(
        Effect.map((type) => ({
          type: type.trim() === "Directory" ? "Directory" : "File",
          mtime: Option.none(),
          atime: Option.none(),
          birthtime: Option.none(),
          dev: 0n,
          ino: Option.none(),
          mode: 0,
          nlink: Option.none(),
          uid: Option.none(),
          gid: Option.none(),
          rdev: Option.none(),
          size: ByteSize.bytes(0),
          blksize: Option.none(),
          blocks: Option.none(),
        })),
      ),
    readFileString: (path) =>
      fileCommand(
        "readFileString",
        path,
        `[ -e ${shellPath(path)} ] || exit ${NO_FILE}; cat ${shellPath(path)}`,
      ),
    makeDirectory: (path, options) =>
      fileCommand(
        "makeDirectory",
        path,
        `mkdir ${options?.recursive ? "-p " : ""}${shellPath(path)}`,
      ).pipe(Effect.asVoid),
    writeFileString,
    chmod: (path, mode) =>
      fileCommand(
        "chmod",
        path,
        `chmod ${mode.toString(8)} ${shellPath(path)}`,
      ).pipe(Effect.asVoid),
    remove,
    makeTempFile,
    makeTempFileScoped: (options) =>
      Effect.acquireRelease(makeTempFile(options), (path) =>
        remove(path).pipe(Effect.ignore),
      ),
  })

  const execution: CheckoutExecutionShape = {
    worktreePath: (_, plannedPath) => plannedPath,
    runWithSecrets: () =>
      Effect.die(
        new Error("Credentialed commands cannot run in a remote checkout."),
      ),
    spawn: (_, { command, args, options }) =>
      Effect.gen(function* () {
        if (options.cwd !== directory)
          return yield* unavailable(
            "spawn",
            "The command is not for this remote checkout.",
          )
        // Commands run in the checkout, whose Machine address Git cannot read.
        const words = [command, ...args].map((word) => {
          const text = Redacted.isRedacted(word) ? Redacted.value(word) : word
          return quote(text === directory ? "." : text)
        })
        const result = yield* run("spawn", words.join(" "))
        const stream = (text: string) =>
          Stream.make(new TextEncoder().encode(text))
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(0),
          exitCode: Effect.succeed(
            ChildProcessSpawner.ExitCode(result.exitCode),
          ),
          exitStatus: Effect.succeed({
            _tag: "Exited" as const,
            code: ChildProcessSpawner.ExitCode(result.exitCode),
          }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: stream(result.stdout),
          stderr: stream(result.stderr),
          all: stream(result.stdout + result.stderr),
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        })
      }),
  }

  return Layer.mergeAll(
    Layer.succeed(CheckoutExecution, execution),
    Layer.succeed(FileSystem.FileSystem, fileSystem),
  )
}

/**
 * The remote counterpart of `implementFingerprint`: HEAD, the index and the
 * type, mode and content of every changed file. Null when it cannot be taken.
 */
export const remoteImplementFingerprint = (
  remote: Pick<RemoteCheckoutShape, "run">,
  directory: string,
) =>
  remote
    .run({
      directory,
      command: `set -e
export GIT_OPTIONAL_LOCKS=0
git rev-parse HEAD
git status --porcelain=v1 -z --untracked-files=all --no-renames
git diff --cached --raw --no-abbrev HEAD
list=$(mktemp)
trap 'rm -f "$list"' EXIT
git diff --name-only --no-renames -z HEAD >"$list"
git diff --name-only --no-renames --cached -z HEAD >>"$list"
git ls-files -z --others --exclude-standard >>"$list"
printf '.ready-for-agent/scope.md\\0' >>"$list"
xargs -0 sh -c 'for file do
  printf "%s\\n" "$file"
  if [ -L "$file" ]; then echo link; readlink "$file" || exit 255
  elif [ -f "$file" ]; then ls -ld "$file" | cut -c1-10; git hash-object --no-filters -- "$file" || exit 255
  elif [ -e "$file" ]; then exit 255
  else echo deleted
  fi
done' sh <"$list"`,
    })
    .pipe(
      Effect.map(({ exitCode, stdout }) =>
        exitCode === 0
          ? createHash("sha256").update(stdout).digest("hex")
          : null,
      ),
      Effect.orElseSucceed(() => null),
    )

import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import {
  access,
  mkdir,
  readFile,
  readdir,
  realpath,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, isAbsolute, join, resolve } from "node:path"
import { Duration, Effect, Exit, Redacted } from "effect"
import { PlatformError, systemError } from "effect/PlatformError"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import {
  isProcessRunning,
  killProcessTree,
  processStartedAt,
} from "./kill-process-tree.js"
import { type DirectCommand, directCommand } from "./windows-command.js"

const CONTROL_TIMEOUT_MS = 3_000
const INVOCATION_UNIT = /^rfa-inv-[a-f0-9]{24}-(\d+)-(\d+)-[a-f0-9-]+\.service$/
const active = new Set<string>()
const failed = new Map<string, Map<string, () => Promise<void>>>()

const control = (
  binary: string,
  args: readonly string[],
  timeout = CONTROL_TIMEOUT_MS,
): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      binary,
      [...args],
      {
        encoding: "utf8",
        timeout,
        killSignal: "SIGKILL",
        maxBuffer: 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error)
          reject(
            new Error(
              `${binary} ${args.join(" ")}: ${stderr.trim() || error.message}`,
            ),
          )
        else resolve(stdout.trim())
      },
    )
  })

const missing = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  error.code === "ENOENT"

const ownerIdentity = async (pid: number) => {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8")
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    return fields[0] === "Z" ? undefined : fields[19]
  } catch (error) {
    if (missing(error)) return undefined
    throw error
  }
}

const groupPath = async (unit: string) => {
  const value = await control("systemctl", [
    "--user",
    "show",
    unit,
    "--property=ControlGroup",
    "--value",
  ])
  if (!value) return undefined
  if (
    !value.startsWith("/") ||
    value.split("/").includes("..") ||
    !value.endsWith(`/${unit}`)
  ) {
    throw new Error(`Unexpected cgroup for ${unit}: ${value}`)
  }
  return `/sys/fs/cgroup${value}`
}

const populated = async (path: string) => {
  try {
    const events = await readFile(join(path, "cgroup.events"), "utf8")
    const match = /^populated ([01])$/m.exec(events)
    if (!match) throw new Error(`Cannot verify cgroup population: ${path}`)
    return match[1] === "1"
  } catch (error) {
    if (missing(error)) return false
    throw error
  }
}

// Removing an empty cgroup also revokes admission through already-open
// cgroup.procs descriptors. A delayed sidecar launch cannot repopulate a boundary
// after cleanup reports success; rmdir fails if a process raced into it.
const removeEmptyGroup = async (
  path: string,
  deadline: number,
): Promise<void> => {
  try {
    if (Date.now() > deadline)
      throw new Error(`Timed out removing invocation cgroup ${path}`)
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isDirectory())
        await removeEmptyGroup(join(path, entry.name), deadline)
    }
    await rmdir(path)
  } catch (error) {
    if (!missing(error)) throw error
  }
}

const stopUnit = async (unit: string, graceMs: number, knownPath?: string) => {
  const path = knownPath ?? (await groupPath(unit))
  if (!path) return
  // Stopping the manager-owned anchor closes admission as well as killing the
  // payload. A late launch cannot enter a removed cgroup and cannot exec.
  try {
    await control(
      "systemctl",
      ["--user", "stop", unit],
      graceMs + CONTROL_TIMEOUT_MS,
    )
  } catch {
    /* Verify and force-kill through the kernel even if the manager fails. */
  }
  if (await populated(path)) {
    // Kernel cgroup.kill is recursive and atomic with respect to concurrent forks.
    try {
      await writeFile(join(path, "cgroup.kill"), "1")
    } catch (error) {
      if (!missing(error)) throw error
    }
    const deadline = Date.now() + 1_000
    while ((await populated(path)) && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 20))
    if (await populated(path))
      throw new Error(
        `Owned processes remain in ${path}; inspect systemctl --user status ${unit}`,
      )
  }
  await removeEmptyGroup(path, Date.now() + 1_000)
}

const ownershipError = (method: string, cwd: string, cause: unknown) =>
  systemError({
    _tag: "Unknown",
    module: "ChildProcess",
    method,
    description: `Process ownership ${method} failed for ${cwd}. ${cause instanceof Error ? cause.message : String(cause)}`,
    cause,
  })

/** Identifies one launch after a Harness restart, by cgroup or by process. */
export type InvocationReceipt =
  | { readonly unit: string; readonly cgroupPath: string }
  | {
      readonly unit: string
      readonly pid: number
      readonly startedAt?: string | undefined
    }

export interface TrackOwnedInvocation {
  readonly started: (receipt: InvocationReceipt) => Effect.Effect<void, unknown>
  readonly stopped: (receipt: InvocationReceipt) => Effect.Effect<void, unknown>
}

const checkRecordedInvocation = (receipt: InvocationReceipt, revoke: boolean) =>
  Effect.tryPromise({
    try: async () => {
      if ("pid" in receipt) {
        // The pid may belong to something else by now, so never signal it.
        if (await isProcessRunning(receipt.pid, receipt.startedAt))
          throw new Error(
            `Process ${receipt.pid} from the earlier run is still running. Stop it, then try again.`,
          )
        return
      }
      const { unit, cgroupPath } = receipt
      if (
        !INVOCATION_UNIT.test(unit) ||
        !cgroupPath.startsWith("/sys/fs/cgroup/") ||
        resolve(cgroupPath) !== cgroupPath ||
        !cgroupPath.endsWith(`/${unit}`)
      ) {
        throw new Error("Invalid recorded invocation boundary")
      }
      if (revoke) return stopUnit(unit, 2_000, cgroupPath)
      // Retry is read-only. Even an empty launch gate could admit a delayed
      // child, so require the original boundary to have disappeared.
      await access("/sys/fs/cgroup/cgroup.controllers")
      try {
        await stat(cgroupPath)
      } catch (error) {
        if (missing(error)) return
        throw error
      }
      throw new Error("The recorded invocation has not stopped")
    },
    catch: (cause) => ownershipError("recover", receipt.unit, cause),
  })

/** Revoke the exact recorded launch boundary, including after a Harness restart. */
export const stopRecordedInvocation = (receipt: InvocationReceipt) =>
  checkRecordedInvocation(receipt, true)

export const verifyRecordedInvocationStopped = (receipt: InvocationReceipt) =>
  checkRecordedInvocation(receipt, false)

// The anchor is independent of the Harness. Even SIGKILL of the Harness causes
// systemd to stop this invocation after the identity-checked owner disappears.
const anchorScript = `while IFS= read -r stat < "/proc/$1/stat"; do
  fields=\${stat##*) }
  set -- "$1" "$2" $fields
  [ "$3" != Z ] || exit 0
  shift 2
  shift 19
  [ "$1" = "$expected" ] || exit 0
  set -- "$owner" "$expected"
  /bin/sleep 1
done`

interface InvocationBoundary {
  readonly unit: string
  readonly cwd: string
  /** Where a launcher joins the cgroup. Undefined when launching directly. */
  readonly membership: string | undefined
  readonly receipt: () => InvocationReceipt | undefined
  /** Direct launches own the process they started. Cgroups ignore this. */
  readonly attach: (pid: number) => Promise<void>
  readonly stop: () => Promise<void>
}

/** Stop once. Remember a failure so the worktree is not reused before it clears. */
const makeStop = (
  canonical: string,
  unit: string,
  end: () => Promise<void>,
): (() => Promise<void>) => {
  let stopped = false
  let stopping: Promise<void> | undefined
  const stop = (): Promise<void> => {
    if (stopped) return Promise.resolve()
    if (stopping) return stopping
    stopping = end()
      .then(() => {
        stopped = true
        active.delete(unit)
        failed.get(canonical)?.delete(unit)
      })
      .catch((error: unknown) => {
        const failures =
          failed.get(canonical) ?? new Map<string, () => Promise<void>>()
        failures.set(unit, stop)
        failed.set(canonical, failures)
        throw error
      })
      .finally(() => {
        stopping = undefined
      })
    return stopping
  }
  return stop
}

/**
 * Prove that a harmless command can enter a new cgroup, which needs cgroup v2,
 * a recent systemd user manager and permission to move between the two.
 */
const probeCgroups = async (): Promise<string | undefined> => {
  if (process.platform !== "linux")
    return "this operating system has no Linux cgroups"
  try {
    const boundary = await acquireCgroup(await realpath(tmpdir()), 100)
    try {
      const probe = invocationCommand(boundary, "/bin/sh", ["-c", ":"])
      await control(probe.command, probe.args)
    } finally {
      await boundary.stop()
    }
    return undefined
  } catch (error) {
    return `this host cannot use Linux cgroups (${error instanceof Error ? error.message : String(error)})`
  }
}

let probe: Promise<string | undefined> | undefined

/**
 * Why this host launches commands directly, or undefined when it uses cgroups.
 * Decided once, before any real work: a launch never switches strategy.
 */
export const directLaunchReason = () => (probe ??= probeCgroups())

/** What to tell the operator at startup, or undefined with full cleanup. */
export const processCleanupNotice = async (): Promise<string | undefined> => {
  const reason = await directLaunchReason()
  return reason === undefined
    ? undefined
    : `Local work runs normally on this host. Cleanup of background processes is best-effort: ${reason}. See https://github.com/berenddeboer/ready-for-agent/blob/main/docs/process-ownership.md`
}

/** Start the command itself, as any terminal would, and clean up best-effort. */
const acquireDirect = (
  canonical: string,
  graceMs: number,
): InvocationBoundary => {
  const unit = `direct-${randomUUID()}`
  let root: { pid: number; startedAt: string | undefined } | undefined
  return {
    unit,
    cwd: canonical,
    membership: undefined,
    receipt: () => (root ? { unit, ...root } : undefined),
    attach: async (pid) => {
      root = { pid, startedAt: undefined }
      root.startedAt = await processStartedAt(pid)
    },
    stop: makeStop(canonical, unit, async () => {
      if (root) await killProcessTree(root, graceMs)
    }),
  }
}

const acquireBoundary = async (
  cwd: string,
  graceMs: number,
): Promise<InvocationBoundary> => {
  const canonical = await realpath(cwd)
  for (const retry of failed.get(canonical)?.values() ?? []) await retry()
  if (failed.get(canonical)?.size === 0) failed.delete(canonical)
  return (await directLaunchReason()) === undefined
    ? acquireCgroup(canonical, graceMs)
    : acquireDirect(canonical, graceMs)
}

const acquireCgroup = async (
  canonical: string,
  graceMs: number,
): Promise<InvocationBoundary> => {
  await access("/sys/fs/cgroup/cgroup.controllers")
  const prefix = `rfa-inv-${createHash("sha256").update(canonical).digest("hex").slice(0, 24)}-`
  const identity = await ownerIdentity(process.pid)
  if (!identity) throw new Error("Cannot establish Harness process identity")
  const units = await control("systemctl", [
    "--user",
    "list-units",
    "--all",
    "--plain",
    "--no-legend",
    `${prefix}*.service`,
  ])
  for (const line of units.split("\n")) {
    const unit = line.trim().split(/\s+/)[0]
    if (!unit || active.has(unit)) continue
    const match = INVOCATION_UNIT.exec(unit)
    if (
      match &&
      ((match[1] === String(process.pid) && match[2] === identity) ||
        (await ownerIdentity(Number(match[1]))) !== match[2])
    )
      await stopUnit(unit, graceMs)
  }
  const unit = `${prefix}${process.pid}-${identity}-${randomUUID()}.service`
  active.add(unit)
  let path: string | undefined
  const stop = makeStop(canonical, unit, () => stopUnit(unit, graceMs, path))
  try {
    await control("systemd-run", [
      "--user",
      "--quiet",
      "--collect",
      "--expand-environment=no",
      `--unit=${unit}`,
      "--service-type=exec",
      "--property=Delegate=yes",
      "--property=KillMode=control-group",
      "--property=SendSIGKILL=yes",
      `--property=TimeoutStopSec=${graceMs}ms`,
      "--property=Restart=no",
      "/bin/sh",
      "-c",
      `owner=$1; expected=$2; ${anchorScript}`,
      "rfa-owner",
      String(process.pid),
      identity,
    ])
    path = await groupPath(unit)
    if (!path) throw new Error(`No cgroup was created for ${unit}`)
    await access(join(path, "cgroup.kill"), constants.W_OK)
    // A dedicated leaf keeps payloads out of the delegated anchor's cgroup.
    const payload = join(path, "payload")
    await mkdir(payload)
    await access(join(payload, "cgroup.procs"), constants.W_OK)
    const receipt = { unit, cgroupPath: path }
    return {
      unit,
      cwd: canonical,
      membership: join(payload, "cgroup.procs"),
      receipt: () => receipt,
      attach: async () => {},
      stop,
    }
  } catch (error) {
    try {
      await stop()
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `Failed to establish and release ${unit}: ${String(error)}; cleanup: ${String(cleanupError)}`,
      )
    }
    throw error
  }
}

/** Shared launch gate for Effect commands and native ACP stdio connections. */
export const acquireInvocation = (input: {
  readonly cwd: string
  readonly forceKillAfter?: Duration.Input
  readonly track?: TrackOwnedInvocation
}) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        acquireBoundary(
          input.cwd,
          Math.max(1, Duration.toMillis(input.forceKillAfter ?? "2 seconds")),
        ),
      catch: (cause) => ownershipError("launch", input.cwd, cause),
    }),
    (boundary, exit) => releaseInvocation(boundary, exit, input.track),
  ).pipe(Effect.tap((boundary) => recordStarted(boundary, input.track)))

/** A cgroup is recorded before launch, a direct process once it has a pid. */
const recordStarted = (
  boundary: InvocationBoundary,
  track: TrackOwnedInvocation | undefined,
) => {
  const receipt = boundary.receipt()
  return receipt === undefined || track === undefined
    ? Effect.void
    : track.started(receipt).pipe(
        Effect.mapError((cause) =>
          ownershipError("record", boundary.cwd, cause),
        ),
        Effect.uninterruptible,
      )
}

/** Take ownership of a process started with {@link invocationCommand}. */
export const attachInvocation = (
  boundary: InvocationBoundary,
  pid: number,
  track?: TrackOwnedInvocation,
) =>
  boundary.membership !== undefined
    ? Effect.void
    : Effect.tryPromise({
        try: () => boundary.attach(pid),
        catch: (cause) => ownershipError("attach", boundary.cwd, cause),
      }).pipe(Effect.andThen(recordStarted(boundary, track)))

const releaseInvocation = (
  boundary: InvocationBoundary,
  exit: Exit.Exit<unknown, unknown>,
  track?: TrackOwnedInvocation,
) =>
  Effect.tryPromise({
    try: boundary.stop,
    catch: (cause) => ownershipError("cleanup", boundary.cwd, cause),
  }).pipe(
    Effect.andThen(
      Effect.suspend(() => {
        const receipt = boundary.receipt()
        return receipt === undefined || track === undefined
          ? Effect.void
          : track
              .stopped(receipt)
              .pipe(
                Effect.mapError((cause) =>
                  ownershipError("record stop", boundary.cwd, cause),
                ),
              )
      }),
    ),
    Effect.catch((error) =>
      Effect.logError("Invocation cleanup failed; worktree reuse is blocked", {
        unit: boundary.unit,
        cwd: boundary.cwd,
        error,
      }).pipe(
        // Keep timeout / Interrupt as initiating reason; surface cleanup as its
        // own diagnostic. A successful attempt must never conceal failed cleanup.
        Effect.andThen(Exit.isSuccess(exit) ? Effect.die(error) : Effect.void),
      ),
    ),
  )

/** How to start a command so that the boundary owns it. */
export const invocationCommand = <
  Arg extends ChildProcess.StandardCommand["args"][number],
>(
  { membership }: Pick<InvocationBoundary, "membership">,
  command: string,
  args: readonly Arg[],
  env?: Readonly<Record<string, unknown>>,
): DirectCommand<Arg> =>
  membership === undefined
    ? directCommand(command, args, env)
    : {
        command: "/bin/sh",
        args: [
          "-c",
          'printf "%s\\n" "$$" > "$1" || { printf "%s\\n" "Cannot enter invocation cgroup; run the Harness in a delegated systemd user service or scope." >&2; exit 125; }; shift; exec "$@"',
          "rfa-launch",
          membership,
          command,
          ...args,
        ],
      }

/** Resolve before wrapping so missing CLI commands retain the existing error. */
const resolveExecutable = async (command: ChildProcess.StandardCommand) => {
  const env =
    command.options.extendEnv === false
      ? command.options.env
      : { ...process.env, ...command.options.env }
  const cwd = command.options.cwd ?? process.cwd()
  const path = env?.PATH ?? "/usr/local/bin:/usr/bin:/bin"
  const candidates = command.command.includes("/")
    ? [
        isAbsolute(command.command)
          ? command.command
          : resolve(cwd, command.command),
      ]
    : (typeof path === "string" ? path : Redacted.value(path))
        .split(delimiter)
        .map((dir) => resolve(cwd, dir, command.command))
  let denied: PlatformError | undefined
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK)
      if (!(await stat(candidate)).isFile()) {
        denied = systemError({
          _tag: "PermissionDenied",
          module: "ChildProcess",
          method: "spawn",
          pathOrDescriptor: candidate,
          description: "Executable is not a regular file",
          cause: { code: "EACCES" },
        })
        continue
      }
      return candidate
    } catch (cause) {
      const code =
        typeof cause === "object" && cause !== null && "code" in cause
          ? cause.code
          : undefined
      if (code === "ENOENT" || code === "ENOTDIR") continue
      const error = systemError({
        _tag:
          code === "EACCES" || code === "EPERM"
            ? "PermissionDenied"
            : "Unknown",
        module: "ChildProcess",
        method: "spawn",
        pathOrDescriptor: candidate,
        description: cause instanceof Error ? cause.message : String(cause),
        cause,
      })
      if (code !== "EACCES" && code !== "EPERM") throw error
      denied = error
    }
  }
  if (denied !== undefined) throw denied
  throw systemError({
    _tag: "NotFound",
    module: "ChildProcess",
    method: "spawn",
    description: `Executable not found: ${command.command}`,
    cause: { code: "ENOENT" },
  })
}

/** Resolve for both CLI and ACP launches before the containment shell starts. */
export const resolveInvocationExecutable = (
  command: ChildProcess.StandardCommand,
) =>
  Effect.tryPromise({
    // Windows adds extensions such as `.exe`, so let it do its own lookup.
    try: () =>
      process.platform === "win32"
        ? Promise.resolve(command.command)
        : resolveExecutable(command),
    catch: (cause) =>
      cause instanceof PlatformError
        ? cause
        : ownershipError(
            "resolve executable",
            command.options.cwd ?? process.cwd(),
            cause,
          ),
  })

/** Every returned handle owns a fresh boundary, even within a durable Session. */
export const spawnOwned = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  command: ChildProcess.StandardCommand,
  track?: TrackOwnedInvocation,
) =>
  Effect.gen(function* () {
    const binary = yield* resolveInvocationExecutable(command)
    const boundary = yield* acquireInvocation({
      cwd: command.options.cwd ?? process.cwd(),
      forceKillAfter: command.options.forceKillAfter,
      ...(track === undefined ? {} : { track }),
    })
    const launch = yield* Effect.try({
      try: () =>
        invocationCommand(
          boundary,
          binary,
          command.args,
          command.options.extendEnv === false
            ? command.options.env
            : { ...process.env, ...command.options.env },
        ),
      catch: (cause) => ownershipError("launch", boundary.cwd, cause),
    })
    const handle = yield* spawner.spawn(
      ChildProcess.make(launch.command, launch.args, {
        ...command.options,
        ...(launch.shell ? { shell: true } : {}),
      }),
    )
    yield* attachInvocation(boundary, Number(handle.pid), track)
    yield* Effect.addFinalizer((exit) => releaseInvocation(boundary, exit))
    const stop = Effect.tryPromise({
      try: boundary.stop,
      catch: (cause) => ownershipError("cleanup", boundary.cwd, cause),
    })
    // Release surviving children at main-process exit, including children holding
    // stdout/stderr open; waiting for EOF before cleanup would deadlock.
    yield* handle.exitCode.pipe(
      Effect.exit,
      Effect.andThen(stop),
      Effect.catch((error) =>
        Effect.logError("Invocation exit cleanup failed", {
          unit: boundary.unit,
          error,
        }),
      ),
      Effect.forkScoped,
    )
    return ChildProcessSpawner.makeHandle({ ...handle, kill: () => stop })
  })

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
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  resolve,
} from "node:path"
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
const DEFAULT_GRACE_MS = 2_000
/** A cgroup in the owner's service that holds the processes of one launch. */
const INVOCATION_GROUP =
  /^rfa-owner-\d+-\d+-[a-f0-9-]+\.service\/rfa-inv-[a-f0-9]{24}-[a-f0-9-]+$/
const OWNER_UNIT = /^rfa-owner-(\d+)-(\d+)-[a-f0-9-]+\.service$/
// Earlier versions gave every launch its own service. Those can still be running
// or be recorded in the database after an upgrade.
const LEGACY_UNIT = /^rfa-inv-[a-f0-9]{24}-(\d+)-(\d+)-[a-f0-9-]+\.service$/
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

const errorCode = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error
    ? error.code
    : undefined

// The kernel reports ENODEV when a cgroup disappears while its file is open.
const missing = (error: unknown) =>
  errorCode(error) === "ENOENT" || errorCode(error) === "ENODEV"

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const setFrozen = async (path: string, frozen: boolean) => {
  try {
    await writeFile(join(path, "cgroup.freeze"), frozen ? "1" : "0")
  } catch (error) {
    if (!missing(error)) throw error
  }
}

const isFrozen = async (path: string) => {
  try {
    const events = await readFile(join(path, "cgroup.events"), "utf8")
    return /^frozen 1$/m.test(events)
  } catch (error) {
    if (missing(error)) return true
    throw error
  }
}

const signalMembers = async (group: string): Promise<void> => {
  try {
    const members = await readFile(join(group, "cgroup.procs"), "utf8")
    for (const pid of members.split("\n").map(Number)) {
      // The kernel lists processes outside our pid namespace as 0.
      if (pid <= 1) continue
      try {
        process.kill(pid, "SIGTERM")
        // A stopped process only handles SIGTERM once it continues.
        process.kill(pid, "SIGCONT")
      } catch {
        // Already gone, or not ours to signal. The forced kill covers it.
      }
    }
    for (const entry of await readdir(group, { withFileTypes: true }))
      if (entry.isDirectory()) await signalMembers(join(group, entry.name))
  } catch (error) {
    if (!missing(error)) throw error
  }
}

/**
 * Send SIGTERM once to every process that is in the group now. Freezing the
 * group stops forks meanwhile, so none is missed, and a helper that a SIGTERM
 * handler starts comes later and can finish within the grace period.
 */
const terminateGroup = async (path: string, graceMs: number) => {
  try {
    await setFrozen(path, true)
    // A process blocked in the kernel can delay freezing. Leave most of the
    // grace period to the others; the forced kill covers what we then miss.
    const deadline = Date.now() + graceMs / 4
    while (!(await isFrozen(path)) && Date.now() < deadline) await sleep(1)
    await signalMembers(path)
  } finally {
    await setFrozen(path, false)
  }
}

// Kernel cgroup.kill is recursive and atomic with respect to concurrent forks.
const forceKillGroup = async (path: string) => {
  try {
    await writeFile(join(path, "cgroup.kill"), "1")
  } catch (error) {
    if (!missing(error)) throw error
  }
}

/** Kill what remains and remove the group, or fail if that cannot be verified. */
const revokeGroup = async (path: string) => {
  const deadline = Date.now() + 1_000
  for (;;) {
    if (!(await populated(path))) {
      try {
        return await removeEmptyGroup(path, deadline)
      } catch (error) {
        // A delayed launcher joined first. Kill it too.
        if (errorCode(error) !== "EBUSY" || Date.now() >= deadline) throw error
      }
    } else if (Date.now() >= deadline)
      throw new Error(
        `Owned processes remain in ${path}; inspect ${join(path, "cgroup.procs")}`,
      )
    await forceKillGroup(path)
    await sleep(10)
  }
}

const stopGroup = async (path: string, graceMs: number) => {
  try {
    if (await populated(path)) {
      const deadline = Date.now() + graceMs
      await terminateGroup(path, graceMs)
      while ((await populated(path)) && Date.now() < deadline) await sleep(10)
    }
  } catch (error) {
    // End the processes even when we cannot verify that they ended.
    await forceKillGroup(path)
    throw error
  }
  await revokeGroup(path)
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
  await revokeGroup(path)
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
        !(INVOCATION_GROUP.test(unit) || LEGACY_UNIT.test(unit)) ||
        !cgroupPath.startsWith("/sys/fs/cgroup/") ||
        resolve(cgroupPath) !== cgroupPath ||
        !cgroupPath.endsWith(`/${unit}`)
      ) {
        throw new Error("Invalid recorded invocation boundary")
      }
      if (revoke)
        return LEGACY_UNIT.test(unit)
          ? stopUnit(unit, DEFAULT_GRACE_MS, cgroupPath)
          : stopGroup(cgroupPath, DEFAULT_GRACE_MS)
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

// Sleeps in the kernel until the owner exits. The pidfd is opened before the
// identity check, so a match proves that it refers to the owner and not to a later
// process with the same pid. Exits 0 only when it saw the owner exit. 434 is
// pidfd_open; an architecture that numbers it differently uses the fallback.
const awaitOwnerExit = String.raw`my ($pid, $expected) = @ARGV;
my $fd = syscall(434, $pid + 0, 0);
exit 1 if $fd < 0;
open(my $file, "<", "/proc/$pid/stat") or exit 1;
my $stat = <$file>;
$stat =~ s/.*\) //s;
exit 1 if (split " ", $stat)[19] ne $expected;
my $ready = "";
vec($ready, $fd, 1) = 1;
exit(select($ready, undef, undef, undef) > 0 ? 0 : 1);`

// The anchor is independent of the Harness. Even SIGKILL of the Harness causes
// systemd to stop its invocations after the identity-checked owner disappears.
// Without Perl or pidfds, it checks the owner every second instead.
const anchorScript = `owner=$1; expected=$2
perl -e "$3" "$owner" "$expected" 2>/dev/null && exit 0
while IFS= read -r stat < "/proc/$owner/stat"; do
  fields=\${stat##*) }
  set -- $fields
  [ "$1" != Z ] || exit 0
  shift 19
  [ "$1" = "$expected" ] || exit 0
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
    // Direct launch has no use for the service that this check started.
    await stopOwnerService().catch(() => {})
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

/**
 * Start the one service that holds every invocation of this process, and
 * return its cgroup path.
 */
const startOwnerService = async (): Promise<string> => {
  await access("/sys/fs/cgroup/cgroup.controllers")
  const identity = await ownerIdentity(process.pid)
  if (!identity) throw new Error("Cannot establish Harness process identity")
  const unit = `rfa-owner-${process.pid}-${identity}-${randomUUID()}.service`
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
      `--property=TimeoutStopSec=${DEFAULT_GRACE_MS}ms`,
      "--property=Restart=no",
      // Invocations share this service, so do not make them share one service's
      // task limit or end together when one runs out of memory.
      "--property=TasksMax=infinity",
      "--property=OOMPolicy=continue",
      "/bin/sh",
      "-c",
      anchorScript,
      "rfa-owner",
      String(process.pid),
      identity,
      awaitOwnerExit,
    ])
    const path = await groupPath(unit)
    if (!path) throw new Error(`No cgroup was created for ${unit}`)
    return path
  } catch (error) {
    try {
      await stopUnit(unit, DEFAULT_GRACE_MS)
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `Failed to establish and release ${unit}: ${String(error)}; cleanup: ${String(cleanupError)}`,
      )
    }
    throw error
  }
}

let ownerService: Promise<string> | undefined

const sharedOwnerService = (): Promise<string> => {
  if (ownerService) return ownerService
  const starting = startOwnerService()
  ownerService = starting
  // Let the next launch try again.
  starting.catch(() => forgetOwnerService(starting))
  return starting
}

const forgetOwnerService = (service: Promise<string>) => {
  if (ownerService === service) ownerService = undefined
}

const stopOwnerService = async () => {
  if (!ownerService) return
  const path = await ownerService
  ownerService = undefined
  await stopUnit(basename(path), DEFAULT_GRACE_MS, path)
}

/**
 * Create a group in the shared service. If something else stopped the service,
 * for example a restarted user manager, start a new one and try once more.
 */
const createGroup = async (name: string, retry = true): Promise<string> => {
  const service = sharedOwnerService()
  const path = await service
  const group = join(path, name)
  try {
    await mkdir(group)
    // Without its watchdog, the service would not clean up after our crash.
    // Check after mkdir, so that a later stop of the service includes the group.
    if ((await readFile(join(path, "cgroup.procs"), "utf8")).trim())
      return group
    await removeEmptyGroup(group, Date.now() + 1_000)
  } catch (error) {
    if (!missing(error)) throw error
  }
  forgetOwnerService(service)
  if (retry) return createGroup(name, false)
  throw new Error(`The service that owns local commands stopped: ${path}`)
}

/**
 * End what a dead owner left in this worktree. Its watchdog does the same, but
 * a launch must not start before that has finished.
 */
const reapOrphans = async (
  ownerPath: string,
  prefix: string,
  graceMs: number,
) => {
  const slice = dirname(ownerPath)
  const isOrphaned = async ([, pid, startedAt]: RegExpExecArray) =>
    (await ownerIdentity(Number(pid))) !== startedAt
  for (const unit of await readdir(slice)) {
    const owner = OWNER_UNIT.exec(unit)
    if (owner && (await isOrphaned(owner))) {
      const groups = await readdir(join(slice, unit)).catch(
        (error: unknown) => {
          if (missing(error)) return []
          throw error
        },
      )
      for (const group of groups)
        if (group.startsWith(prefix))
          await stopGroup(join(slice, unit, group), graceMs)
    }
    const legacy = unit.startsWith(prefix) ? LEGACY_UNIT.exec(unit) : null
    if (legacy && (await isOrphaned(legacy)))
      await stopUnit(unit, graceMs, join(slice, unit))
  }
}

const acquireCgroup = async (
  canonical: string,
  graceMs: number,
): Promise<InvocationBoundary> => {
  const prefix = `rfa-inv-${createHash("sha256").update(canonical).digest("hex").slice(0, 24)}-`
  await reapOrphans(await sharedOwnerService(), prefix, graceMs)
  const path = await createGroup(`${prefix}${randomUUID()}`)
  const unit = path.slice(dirname(dirname(path)).length + 1)
  const stop = makeStop(canonical, unit, () => stopGroup(path, graceMs))
  try {
    await access(join(path, "cgroup.kill"), constants.W_OK)
    await access(join(path, "cgroup.procs"), constants.W_OK)
  } catch (error) {
    await stop()
    throw error
  }
  const receipt = { unit, cgroupPath: path }
  return {
    unit,
    cwd: canonical,
    membership: join(path, "cgroup.procs"),
    receipt: () => receipt,
    attach: async () => {},
    stop,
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
          Math.max(
            1,
            Duration.toMillis(input.forceKillAfter ?? DEFAULT_GRACE_MS),
          ),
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

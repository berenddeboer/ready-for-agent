import { execFile } from "node:child_process"
import { readFile, readdir } from "node:fs/promises"

type HostProcess = {
  readonly pid: number
  readonly parent: number
  readonly group: number
  /** Tells a process apart from a later one that reuses its pid. */
  readonly startedAt: string
}

const run = (command: string, args: readonly string[]) =>
  new Promise<string>((resolve, reject) => {
    execFile(
      command,
      [...args],
      {
        encoding: "utf8",
        timeout: 5_000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      },
      (error, stdout) => {
        if (error) reject(error)
        else resolve(stdout)
      },
    )
  })

/** Containers often lack `ps`, so read `/proc` on Linux. */
const readLinuxProcess = async (
  pid: string,
): Promise<HostProcess | undefined> => {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8")
    // The command name can contain spaces and parentheses.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    if (fields[0] === "Z" || fields[0] === "X") return undefined
    return {
      pid: Number(pid),
      parent: Number(fields[1]),
      group: Number(fields[2]),
      startedAt: fields[19] ?? "",
    }
  } catch {
    return undefined // Exited while we were looking.
  }
}

const listProcesses = async (): Promise<Map<number, HostProcess>> => {
  if (process.platform === "linux") {
    const pids = (await readdir("/proc")).filter((entry) => /^\d+$/.test(entry))
    const found = await Promise.all(pids.map(readLinuxProcess))
    return new Map(found.flatMap((item) => (item ? [[item.pid, item]] : [])))
  }
  const output = await run("ps", ["-axo", "pid=,ppid=,pgid=,stat=,lstart="])
  const processes = new Map<number, HostProcess>()
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line)
    if (!match || match[4]?.startsWith("Z")) continue
    const pid = Number(match[1])
    processes.set(pid, {
      pid,
      parent: Number(match[2]),
      group: Number(match[3]),
      startedAt: match[5] ?? "",
    })
  }
  return processes
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "EPERM"
    )
  }
}

/** Undefined when the process has exited, or on Windows, which has no cheap answer. */
export const processStartedAt = async (pid: number) => {
  if (process.platform === "win32") return undefined
  if (process.platform === "linux")
    return (await readLinuxProcess(String(pid)))?.startedAt
  return (await listProcesses()).get(pid)?.startedAt
}

/** Whether this exact process still runs, as far as the host can tell. */
export const isProcessRunning = async (
  pid: number,
  startedAt: string | undefined,
) => {
  if (!isAlive(pid)) return false
  if (process.platform === "win32" || startedAt === undefined) return true
  return (await processStartedAt(pid)) === startedAt
}

const signal = (pid: number, name: NodeJS.Signals) => {
  try {
    process.kill(pid, name)
  } catch {
    // Already gone, or not ours to signal. The caller checks what remains.
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Best-effort cleanup for hosts without cgroups: end a command, its process
 * group and its visible descendants, then fail if any of them survive.
 *
 * A process that starts its own session and outlives its parent is not found.
 */
export const killProcessTree = async (
  root: { readonly pid: number; readonly startedAt: string | undefined },
  graceMs: number,
): Promise<void> => {
  if (process.platform === "win32") {
    if (!isAlive(root.pid)) return
    await run("taskkill", ["/pid", String(root.pid), "/T", "/F"]).catch(
      () => {}, // It may have just exited. Checked below.
    )
    for (let waited = 0; waited < 1_000 && isAlive(root.pid); waited += 20)
      await sleep(20)
    if (isAlive(root.pid))
      throw new Error(`Process ${root.pid} is still running after taskkill`)
    return
  }

  const owned = new Map<number, string>()
  if (root.startedAt !== undefined) owned.set(root.pid, root.startedAt)
  const remaining = async () => {
    const processes = await listProcesses()
    const leader = processes.get(root.pid)
    // A different process now has this pid, so its group is not ours.
    const groupIsOurs = !leader || leader.startedAt === root.startedAt
    const found = new Set<number>()
    let size = -1
    while (size !== found.size) {
      size = found.size
      for (const item of processes.values()) {
        if (item.pid === process.pid) continue
        if (
          owned.get(item.pid) === item.startedAt ||
          (groupIsOurs && item.group === root.pid) ||
          found.has(item.parent)
        ) {
          found.add(item.pid)
          owned.set(item.pid, item.startedAt)
        }
      }
    }
    return [...found]
  }

  let pids = await remaining()
  for (const pid of pids) signal(pid, "SIGTERM")
  const graceEnds = Date.now() + graceMs
  while (pids.length > 0 && Date.now() < graceEnds) {
    await sleep(25)
    pids = await remaining()
  }
  const killEnds = Date.now() + 2_000
  while (pids.length > 0 && Date.now() < killEnds) {
    for (const pid of pids) signal(pid, "SIGKILL")
    await sleep(25)
    pids = await remaining()
  }
  if (pids.length > 0)
    throw new Error(`Processes are still running: ${pids.join(", ")}`)
}

import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

/**
 * An AWS CLI that knows one MicroVM and enforces its transitions: suspending
 * needs a running MicroVM, resuming a suspended one.
 */
export const makeMicrovmAws = async (
  directory: string,
  startedAt = new Date("2026-12-24T00:00:00Z"),
) => {
  const path = (name: string) => join(directory, `aws-${name}`)
  const read = (name: string) =>
    Bun.file(path(name))
      .text()
      .catch(() => "")
  await writeFile(path("state"), "RUNNING")
  await writeFile(
    path("cli"),
    `#!/bin/sh
echo "$*" >> '${path("calls")}'
state=$(cat '${path("state")}')
become() {
  if [ "$state" != "$1" ]; then echo "$2 while $state" >> '${path("conflicts")}'; exit 254; fi
  printf %s "$3" > '${path("state")}'
}
[ ! -e '${path("offline")}' ] || exit 255
case "$2" in
  get-microvm)
    ended=
    [ "$state" != TERMINATED ] || ended=',"terminatedAt":"2026-12-24T01:00:00Z"'
    echo "{\\"state\\":\\"$state\\",\\"startedAt\\":\\"${startedAt.toISOString()}\\"$ended}" ;;
  suspend-microvm) become RUNNING suspend SUSPENDED ;;
  resume-microvm) become SUSPENDED resume RUNNING ;;
  terminate-microvm)
    [ ! -e '${path("stuck")}' ] || exit 1
    printf TERMINATED > '${path("state")}' ;;
  *) exit 8 ;;
esac
`,
    { mode: 0o700 },
  )
  const flag = (name: string) => (on: boolean) =>
    on ? writeFile(path(name), "") : rm(path(name), { force: true })
  return {
    binary: path("cli"),
    state: () => read("state"),
    become: (state: string) => writeFile(path("state"), state),
    calls: () => read("calls"),
    /** How often an action was requested. */
    count: async (action: string) =>
      (await read("calls")).split(` ${action} `).length - 1,
    /** Requests AWS refuses because of the MicroVM's state. */
    conflicts: () => read("conflicts"),
    /** The Harness host cannot reach AWS. */
    offline: flag("offline"),
    /** AWS refuses to terminate. */
    stuck: flag("stuck"),
  }
}

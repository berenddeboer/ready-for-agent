# Local process ownership

The harness owns every process it starts for an Agent Turn or a repository
command: all agent backends, dependency installs, Pre-commit, Commit hooks, Git
operations and credentialed pushes. When a command finishes, times out or is
interrupted, the harness ends what it left running before the next attempt.
Session IDs, worktree files, the index and Step Run history are not affected.

## Supported hosts

Local work runs on macOS, Windows and Linux from a normal terminal. The harness
chooses a method once, before it starts any work, by trying a harmless command:

| Host | Method | Cleanup |
| --- | --- | --- |
| Linux with cgroup v2, kernel 5.14, systemd 254 and a delegated user manager | Linux cgroups | Complete, including detached processes and after a harness crash |
| Other Linux, such as Ubuntu 22.04, Debian 12, RHEL 9, containers and WSL without systemd | Direct launch | Best-effort |
| macOS | Direct launch | Best-effort |
| Windows | Direct launch | Best-effort |

The harness prints a line at startup when it launches directly, with the reason.
Nothing needs to be configured. A command that may have started is never run
again with the other method.

## Direct launch

The harness starts the command itself, as a terminal would. To clean up, it ends
the command's process group and the descendants it can see, politely first and
then by force after two seconds. Windows uses `taskkill` on the process tree,
which is always by force. If something survives, the harness reports it and does
not reuse that worktree until it is gone.

These can survive, and might still hold a lock when you retry:

- A process that detaches into its own session after its parent has exited.
- On Windows, any background process whose parent has already exited.
- Anything still running when the harness itself is killed or crashes.
- Hooks started by a push that uses a Keymaxxer credential.

If a retry reports a lock or a port in use, find the process that holds it, stop
it, and retry. For example, use `lsof <file>` on macOS and Linux, or Resource
Monitor on Windows. On Windows an interrupted Git command can also leave
`index.lock` behind. Delete it once no Git command is running.

After a harness crash, Reset can report that a process from the earlier run is
still running. Look up that process ID before you stop anything. Windows can give
the ID of a finished process to an unrelated program, and the harness cannot tell
them apart there. If the program is unrelated, close it or restart Windows, then
Reset again. The harness never ends that process itself.

Stronger cleanup is tracked in Linear as BER-158 (Windows) and BER-159 (macOS
and other Linux hosts).

## Get complete cleanup on Linux

The harness uses cgroups by itself when the host allows it. If it launches
directly on a recent distribution, check:

```sh
systemctl --user show --property=Version
test -f /sys/fs/cgroup/cgroup.controllers && echo "cgroup v2"
```

Start the harness from a desktop terminal or as a systemd user service. A system
service, or a container outside the user's delegation, cannot move processes
into the user's cgroups. The sections below describe this method only.

## Cgroup launch and release

The Harness creates a transient delegated `rfa-inv-*.service` with a small owner
watchdog. A shell launcher writes its own PID to that invocation's payload
`cgroup.procs` **before** `exec`. The shell uses positional arguments, preserving
arguments, environment, cwd, and stdio. It refuses to exec if admission fails.
The kernel inherits membership through fork/exec, double-fork, setsid and
reparenting; cleanup does not need the original agent or wrapper to remain alive.
The ownership mechanism is process lifecycle management, not a security sandbox
against code deliberately manipulating the user's cgroups or external daemons.

Timeout, Interrupt, scope release, normal process exit, and final agent output
all release the same boundary. systemd sends SIGTERM to the entire cgroup,
waits the configured grace period (two seconds by default), then sends SIGKILL.
The Harness checks recursive `cgroup.events` population and uses `cgroup.kill`
if necessary, with a further one-second drain bound. Empty cgroups are then
removed, revoking even previously opened admission descriptors; a late join
makes removal fail rather than allowing unverified reuse. Control commands themselves
have bounded timeouts. Descendants holding stdout/stderr open are killed on
main-process exit, so inherited pipes cannot prevent normal release.

Finalizers are awaited before returning to lifecycle scheduling. If emptiness
cannot be verified, structured error diagnostics include the worktree and exact
unit; the worktree is blocked from launching another invocation until that
boundary can be reaped. Timeout and Interrupt remain the initiating outcomes,
with cleanup errors logged separately. Cleanup failure on a successful attempt
fails the attempt. No new Step Run reason vocabulary is introduced.

## Harness crash and restart with cgroups

Unit names contain a hash of the canonical worktree path, the Harness PID and
Linux process start time, and a random invocation ID. Each watchdog checks that
exact owner identity every second. If the Harness dies, including SIGKILL,
the watchdog exits and systemd terminates the entire boundary. Graceful shutdown
uses the same awaited scope finalizers as Interrupt.

Before launching in a worktree, the Harness lists only its invocation units for
that canonical path, verifies owner identities, and reaps units whose owners
have died. Live owners and other worktrees are untouched. PID reuse cannot make
a dead owner appear live. A fresh boundary is allocated on every retry.

For a reported cleanup failure, inspect the **exact** unit from the diagnostic:

```sh
systemctl --user status rfa-inv-<reported-identity>.service
systemctl --user show rfa-inv-<reported-identity>.service -p ControlGroup
systemctl --user stop rfa-inv-<reported-identity>.service
```

Resolve the reported manager/delegation/permission failure, then Retry. Retry
verifies cleanup again before allowing repository execution. Do not kill by
process name or reap all units with a shared prefix while another Harness lives.

## Verification

The integration tests run real processes without model/API calls. They exercise
reparenting before timeout/Interrupt, TERM resistance, inherited pipes, normal
exit/final output, concurrent invocation isolation, revoked admission, abrupt
Harness death and restart recovery, real cleanup-observation failures, and a
Commit hook whose detached server retains a file lock. The hook tests verify
staged contents survive and an immediate retry acquires the lock and commits.
Grok ACP continuation has its own detached-wrapper regression tests.

GitHub Actions runs verification inside a systemd user service, with the job
environment supplied through a private temporary environment file. This avoids
requiring migration from the runner system service across a delegation boundary.

A separate job runs on native macOS, Windows and Linux without delegation. It adds
a repository, cancels a fixture agent and a Commit hook that each hold a lock,
retries both, and runs an install.

Run on a Linux host with cgroup support:

```sh
bunx nx run agent-backend:test
bunx nx run grok:test
bunx nx run work-item-lifecycle:test
```

Run the direct launch test on any host:

```sh
cd packages/work-item-lifecycle
RFA_EXPECT_DIRECT_LAUNCH=1 XDG_RUNTIME_DIR=/nonexistent \
  DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent \
  bun --conditions=@ready-for-agent/source test test/local-execution.smoke.spec.ts
```

References: [kernel cgroup v2](https://docs.kernel.org/admin-guide/cgroup-v2.html),
[systemd delegation](https://systemd.io/CGROUP_DELEGATION/),
[systemd termination](https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html).

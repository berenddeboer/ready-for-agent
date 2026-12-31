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

The first command a Harness process runs starts one transient delegated
`rfa-owner-*.service` with a small owner watchdog. Every later command of that
process, including the startup check, uses the same service. Test workers and
other processes that run owned commands each have their own service. Launching
and cleaning up a command does not call systemd.

Each command gets a private `rfa-inv-*` child cgroup in that service. A shell
launcher writes its own PID to that cgroup's `cgroup.procs` **before** `exec`.
The shell uses positional arguments, preserving arguments, environment, cwd, and
stdio. It refuses to exec if admission fails. The kernel inherits membership
through fork/exec, double-fork, setsid and reparenting; cleanup does not need the
original agent or wrapper to remain alive. The ownership mechanism is process
lifecycle management, not a security sandbox against code deliberately
manipulating the user's cgroups or external daemons.

Timeout, Interrupt, scope release, normal process exit, and final agent output
all release the same boundary. The Harness briefly freezes the command's cgroup,
sends SIGTERM once to every process in it, and thaws it. Helpers that a
command's own SIGTERM handler then starts are not signalled, so they can finish.
The Harness waits the configured grace period (two seconds by default), then
uses the kernel's `cgroup.kill` on what remains, with a further one-second drain
bound. It checks recursive `cgroup.events` population and removes the empty
cgroup, revoking even previously opened admission descriptors. A process that
joins late is killed, and a cgroup that cannot be removed counts as failed
cleanup. Other commands in the same service are not affected. Descendants
holding stdout/stderr open are killed on main-process exit, so inherited pipes
cannot prevent normal release.

A process blocked in the kernel can delay freezing. The Harness waits at most a
quarter of the grace period for it, then signals without a complete freeze. A
process forked at that moment can miss SIGTERM and be killed when the grace
period ends, or a new helper can still receive SIGTERM.

Finalizers are awaited before returning to lifecycle scheduling. If emptiness
cannot be verified, structured error diagnostics include the worktree and exact
service and cgroup; the worktree is blocked from launching another invocation
until that boundary can be reaped. Timeout and Interrupt remain the initiating
outcomes, with cleanup errors logged separately. Cleanup failure on a successful
attempt fails the attempt. No new Step Run reason vocabulary is introduced.

If something else stops the shared service, for example a restart of the user
manager, the commands running in it end. The next command starts a new service.
For the same reason, `systemd-oomd` can end all commands of one Harness together
when it selects the service. The kernel's own out-of-memory killer still ends
single processes.

## Harness crash and restart with cgroups

A service name contains the Harness PID, its Linux process start time and a
random ID. A command's cgroup name contains a hash of the canonical worktree path
and a random ID. If the Harness dies, including by SIGKILL, the watchdog exits and
systemd ends every command in the service: SIGTERM, then SIGKILL after two
seconds. Graceful shutdown uses the same awaited scope finalizers as Interrupt,
and the empty service ends when the Harness exits.

The watchdog is a shell that waits for a small Perl process. Perl opens a pidfd,
a kernel handle for one exact process, then checks that the owner's start time
matches. It sleeps until the kernel reports that the owner exited, so an idle
Harness causes no watchdog wakeups.

If the watchdog cannot wait this way, the shell checks the owner's identity every
second instead and starts a `sleep` process each time. Cleanup is the same but
starts up to a second later. This fallback applies when the user manager's `PATH`
has no `perl`, when the kernel or a security policy refuses `pidfd_open`, or when
the Perl process fails. The harness does not report it. To see which one is
active, look at the processes in `systemctl --user status rfa-owner-<owner>.service`:
`perl` means that it waits for the kernel. After you install Perl, restart the
Harness.

Before launching in a worktree, the Harness looks in the cgroup filesystem for
commands in that worktree whose owner has died, and reaps them. Live owners and
other worktrees are untouched. PID reuse cannot make a dead owner appear live. A
fresh boundary is allocated on every retry.

Earlier versions started one `rfa-inv-*.service` for each command. After an
upgrade, the Harness still recognizes these services and their saved records, and
cleans them up in the same way.

## Troubleshooting cgroup cleanup

The diagnostic for a cleanup failure names the service and the command's cgroup,
as `rfa-owner-<owner>.service/rfa-inv-<command>`. Inspect that **exact** command:

```sh
systemctl --user status rfa-owner-<owner>.service
group="/sys/fs/cgroup$(systemctl --user show rfa-owner-<owner>.service \
  --property=ControlGroup --value)/rfa-inv-<command>"
cat "$group/cgroup.events" "$group/cgroup.procs"
```

`populated 1` means that processes remain, and `cgroup.procs` lists their IDs. To
end only this command, run `echo 1 > "$group/cgroup.kill"`. Do not stop the
service while its Harness runs, because that ends all its local commands. If the
diagnostic names an `rfa-inv-*.service` from an earlier version, stop that service
with `systemctl --user stop`.

Resolve the reported manager/delegation/permission failure, then Retry. Retry
verifies cleanup again before allowing repository execution. Do not kill by
process name or reap all units with a shared prefix while another Harness lives.

To see the services that are running, use
`systemctl --user list-units 'rfa-*'`. Expect one `rfa-owner-*` service for each
live process that runs owned commands, however many commands it runs.

## Verification

The integration tests run real processes without model/API calls. They exercise
reparenting before timeout/Interrupt, TERM resistance, inherited pipes, normal
exit/final output, concurrent invocation isolation, revoked admission, abrupt
Harness death and restart recovery, an idle watchdog without wakeups, its
fallback, an owner that dies during setup or whose PID was reused, services of
earlier versions, real
cleanup-observation failures, one service for 120 commands, and a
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

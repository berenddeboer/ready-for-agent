# Discover Issues less often on battery

Status: accepted (amends what a scheduled attempt does under [ADR 0084](0084-shorten-healthy-issue-polling-to-a-30-second-base.md); its schedule is unchanged)

On battery, looking for Issues every 30 to 45 seconds in Repositories where nothing happens costs power for little benefit. The schedule of [ADR 0084](0084-shorten-healthy-issue-polling-to-a-30-second-base.md) stays, but on battery an attempt in a quiet Repository leaves out Issue discovery, Spec observation and the open pull request count until a longer delay has passed.

| Consecutive unchanged discoveries | Paused | Unpaused |
| --- | --- | --- |
| 1 | 2 min | normal |
| 2 | 4 min | normal |
| 3 | 8 min | 2 min |
| 4 | 10 min | 4 min |
| 5 | 10 min | 8 min |
| 6 or more | 10 min | 10 min |

The delay never exceeds 10 minutes. Discovery then happens at the first attempt that is due, normally within another 45 seconds. In a quiet 30 minutes with 37-second gaps, discoveries fall from 49 to 5 for a Paused Repository and to 7 for an unpaused one.

## What stays at the normal cadence

Every attempt still observes merge handoffs and the CI Gate, so automatic CI repair works as before, including while Paused. Discovery itself stays at the normal cadence when:

- the Harness is on external power, or the power state is unknown;
- a Work Item is unfinished and not parked. Parked means paused, Needs Human, or stopped after a failed or interrupted step. Waiting for blockers, for CI repair or for a model provider is not parked, because that work continues by itself;
- a paired destination subscribes to `work_available`, because Issue discovery produces that notification.

## Returning to the normal cadence

Because attempts keep their schedule, the next one notices external power, an unpause, a change to the discovery settings or new work, and discovers Issues at once. Changed Issues, found by a scheduled or a manual refresh, also restore the normal cadence. A manual refresh always does everything. One that finds nothing new leaves the delay as it was.

Any failed scheduled attempt clears the delay, so failure backoff and provider retry times decide when everything is tried again. The delay uses wall-clock time: after sleep, an overdue discovery runs at the first attempt. Delays are kept in memory, so a restarted Harness begins at the normal cadence.

## Detecting battery power

Each scheduled attempt reads the Linux power supply files. That needs no process, timer or subscription. The Harness is on battery when a system battery is discharging and no external supply is online. macOS and Windows have no equivalent files, so their power state is unknown and nothing changes there.

## Staleness

The Harness reports the current delay with each Repository. Repos adds it to the 3 minutes 45 seconds of ADR 0084, so a list turns stale after at most 13 minutes 45 seconds.

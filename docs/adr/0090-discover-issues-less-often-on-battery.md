# Discover Issues less often on battery

Status: accepted (amends what a scheduled attempt does under [ADR 0084](0084-shorten-healthy-issue-polling-to-a-30-second-base.md); on battery the next attempt can come sooner)

On battery, looking for Issues every 30 to 45 seconds in Repositories where nothing happens costs power for little benefit. The schedule of [ADR 0084](0084-shorten-healthy-issue-polling-to-a-30-second-base.md) stays, but on battery an attempt in a quiet Repository leaves out Issue discovery, Spec observation and the open pull request count until a longer delay has passed.

| Inactivity                 | Issue discovery interval  |
| -------------------------- | ------------------------- |
| Under 30 minutes           | Normal (30 to 45 seconds) |
| 30 minutes to under 1 hour | 1 minute                  |
| 1 hour to under 2 hours    | 2 minutes                 |
| 2 hours or more            | 3 minutes                 |

Inactivity is the time since the last observed Issue change, or since the first quiet discovery when no change has been seen. It does not depend on the number of polls, and it is the same for Paused and unpaused Repositories. Unchanged polls do not restart it.

Each successful unchanged discovery sets the wait until the next one. An attempt that would come after that moment is moved forward to it, so the interval does not grow by another 30 to 45 seconds. This adds at most one attempt per interval.

The first version counted unchanged discoveries and waited up to 10 minutes. A Repository could reach an 8-minute delay after about 8 minutes, so Issues filed during a short break were found late (BER-206).

## What stays at the normal cadence

Every attempt still observes merge handoffs and the CI Gate, so automatic CI repair works as before, including while Paused. Discovery itself stays at the normal cadence when:

- the Harness is on external power, or the power state is unknown;
- a Work Item is unfinished and not parked. Parked means paused, Needs Human, or stopped after a failed or interrupted step. Waiting for blockers, for CI repair or for a model provider is not parked, because that work continues by itself;
- a paired destination subscribes to `work_available`, because Issue discovery produces that notification.

## Returning to the normal cadence

Because attempts keep their schedule, the next one notices external power, an unpause, a change to the discovery settings or new work, discovers Issues at once and starts measuring inactivity again. Changed Issues, found by a scheduled or a manual refresh, also restore the normal cadence and restart the measurement. A manual refresh always does everything. One that finds nothing new leaves the delay as it was.

Any failed scheduled attempt clears the delay, so failure backoff and provider retry times decide when everything is tried again. A failure is not Issue activity, so inactivity keeps counting. Both use wall-clock time: time asleep counts, and after sleep an overdue discovery runs at the first attempt. They are kept in memory, so a restarted Harness begins at the normal cadence.

## Detecting battery power

Each scheduled attempt reads the Linux power supply files. That needs no process, timer or subscription. The Harness is on battery when a system battery is discharging and no external supply is online. macOS and Windows have no equivalent files, so their power state is unknown and nothing changes there.

## Staleness

The Harness reports the current delay with each Repository. Repos adds it to the 3 minutes 45 seconds of ADR 0084, so a list turns stale after at most 6 minutes 45 seconds.

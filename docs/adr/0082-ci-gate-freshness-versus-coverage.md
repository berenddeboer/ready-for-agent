# The CI Gate uses only the newest page

Walking older default-branch runs could fetch the same page on every refresh, even when CI was healthy. For each selected CI Gate Definition, the Harness reads only the newest page, commits the Latest Observation, and evaluates automatic CI Repair from the committed gate state.

The gate checks the newest decisive result in Forge run order against any latched failure. A newer success or a successful rerun clears the failure, as described in [ADR 0068](0068-repository-ci-failure-circuit-breaker.md). An older success cannot clear the failure while the page shows a pending rerun of the failed run. If the failed run has been deleted, an older success on the page can clear it.

An empty page or a page of inconclusive runs leaves the failure latch unchanged. A successful poll still clears that definition’s observation error. If it was the only error and no definition has a latched failure, the gate moves from Degraded to Open.

This bounds polling work at the cost of occasionally missing a failure. For example, if 100 newer inconclusive runs fill the page before the next poll, the unseen failure will neither close the gate nor start automatic CI Repair. Existing history columns remain unused.

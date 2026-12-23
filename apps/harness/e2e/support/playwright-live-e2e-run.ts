/**
 * Playwright worker / webServer layout for live e2e (issue #1000).
 *
 * Only UI-history can isolate a Harness per worker. Ignore a global
 * PLAYWRIGHT_WORKERS setting in suites that share one fixture repository.
 */

export type PlaywrightLiveE2eRun = {
  readonly workers: number
  readonly fullyParallel: boolean
  readonly isolateHarnessWorkers: boolean
  readonly webServerEnabled: boolean
}

const singleWorkerRun: PlaywrightLiveE2eRun = {
  workers: 1,
  fullyParallel: false,
  isolateHarnessWorkers: false,
  webServerEnabled: true,
}

export const resolvePlaywrightLiveE2eRun = (
  env: Record<string, string | undefined>,
): PlaywrightLiveE2eRun => {
  if (env.E2E_UI_HISTORY !== "1") {
    return singleWorkerRun
  }
  const raw = env.PLAYWRIGHT_WORKERS?.trim()
  const workers = raw ? Number(raw) : 4
  if (!Number.isSafeInteger(workers) || workers < 1) {
    throw new Error(
      `PLAYWRIGHT_WORKERS must be a positive integer, got ${JSON.stringify(raw)}`,
    )
  }
  if (workers === 1) {
    return singleWorkerRun
  }
  return {
    workers,
    // Keep each feature's scenarios on one worker so they can reuse its
    // seeded database. Each new seed stops and restarts the Harness.
    fullyParallel: false,
    isolateHarnessWorkers: true,
    webServerEnabled: false,
  }
}

/**
 * Repos-to-Pipeline responsiveness fixture (BER-135): nine Repositories,
 * 1,750 finished Work Items with their Step Runs, and twelve cards on the
 * board. Every scenario reseeds, so each starts from the same data.
 *
 * Lifecycle jobs and scheduled Issue polls are parked a day ahead. Admission
 * and lane assignment stay real, no git or agent command runs, and GitHub is
 * contacted only for a refresh the scenario asked for.
 */

import { readFileSync } from "node:fs"
import type {
  FakeGitHubIssue,
  FakeGitHubLogEntry,
  FakeGitHubState,
} from "./fake-github.ts"
import {
  CONTROL_FILES,
  controlFilePath,
  readLiveHarnessState,
  writeControlFile,
} from "./live-harness-control.ts"
import { seedLiveHarnessAndRestart } from "./live-harness-seed.ts"

export const REPOSITORY_COUNT = 9
const HISTORY_COUNT = 1750
const STEP_RUNS_PER_HISTORY_ITEM = 6
export const HISTORY_TITLE = "Finished history"
export const SAVED_PULL_REQUEST_COUNT = 3

/** Every id, queue jobs included, is a prefix plus 26 Crockford characters. */
const ID_STEM = "01KZW59RESP0NS"
const id = (prefix: string, number: number) =>
  `${prefix}-${ID_STEM}${String(number).padStart(12, "0")}`

const projectPath = (repository: number) => `e2e-board/service-${repository}`

/** The Repository the scenarios act on. */
export const TARGET = {
  repositoryId: id("repo", 1),
  projectPath: projectPath(1),
} as const

/** A second Repository, to check that a filter hides the new card. */
export const OTHER_PROJECT_PATH = projectPath(2)

/** Repositories whose counts are asked for ahead of the target's. */
export const EARLIER_REPOSITORY_IDS = [id("repo", 2), id("repo", 3)] as const

const CREATED_AT = "2026-01-02T03:04:05.000Z"
const issue = (
  number: number,
  title: string,
  blockedBy: readonly number[] = [],
): FakeGitHubIssue => ({ number, title, createdAt: CREATED_AT, blockedBy })

export const ISSUES = {
  /** Its Step Run is running as soon as it is admitted: Build lane. */
  start: issue(401, "Start this work"),
  blocker: issue(402, "Unfinished blocker"),
  /** Waits for its blocker: Queue lane. */
  queue: issue(403, "Queue this work", [402]),
  /** The database refuses its Work Item. */
  rejected: issue(404, "Refuse this work"),
  /** Started by someone other than the open page. */
  elsewhere: issue(405, "Started elsewhere"),
  /** Its Work Item is written while the Harness is stopped. */
  offline: issue(406, "Started during the outage"),
} as const

const boardStates = [
  "implement",
  "implement",
  "implement",
  "review",
  "review",
  "watch_pr_status_checks",
  "watch_pr_status_checks",
  "watch_pr_status_checks",
  "failed",
  "failed",
  "complete",
  "complete",
] as const
export const BOARD_CARD_COUNT = boardStates.length
export const COMPLETED_COUNT =
  HISTORY_COUNT + boardStates.filter((state) => state === "complete").length

const targetIssues = Object.values(ISSUES)
const boardIssue = (index: number) =>
  issue(301 + index, `Board work ${index + 1}`)
const repositoryForBoardItem = (index: number) => (index % REPOSITORY_COUNT) + 1

const issuesFor = (repository: number) => [
  ...boardStates.flatMap((_, index) =>
    repositoryForBoardItem(index) === repository ? [boardIssue(index)] : [],
  ),
  ...(repository === 1 ? targetIssues : []),
]

const issueUrl = (repository: number, number: number) =>
  `https://github.com/${projectPath(repository)}/issues/${number}`

const issueSql = (repository: number, entry: FakeGitHubIssue, now: number) => {
  const issueId = id("issue", repository * 1000 + entry.number)
  return [
    `INSERT INTO issue (
       id, repository_id, issue_number, issue_tracker, issue_native_id,
       issue_display_id, title, body, url, state, github_created_at,
       has_children, created_at, updated_at
     ) VALUES (
       '${issueId}', '${id("repo", repository)}', ${entry.number}, 'github',
       '${entry.number}', '${entry.number}', '${entry.title}', '',
       '${issueUrl(repository, entry.number)}', 'OPEN',
       ${Date.parse(entry.createdAt)}, 0, ${now}, ${now}
     );`,
    ...entry.blockedBy.map(
      (blocker) => `INSERT INTO issue_dependency (
         id, issue_id, blocking_issue_number, blocking_issue_url,
         blocking_native_id, blocking_display_id, created_at
       ) VALUES (
         '${id("issue-dependency", entry.number)}', '${issueId}', ${blocker},
         '${issueUrl(repository, blocker)}', '${blocker}', '${blocker}', ${now}
       );`,
    ),
  ].join("\n")
}

const farFuture = (now: number) => now + 86_400_000

const workItemSql = (input: {
  /** Unique across the fixture's Work Items. */
  readonly number: number
  readonly repository: number
  readonly issue: FakeGitHubIssue
  readonly state: string
  readonly now: number
}) => {
  const { issue: source, now, state } = input
  const workItemId = id("wi", input.number)
  const stepRunId = id("srun", input.number)
  const jobId = id("qjob", input.number)
  const workItem = `INSERT INTO work_item (
      id, repository_id, issue_number, issue_tracker, issue_native_id,
      issue_display_id, issue_url, issue_title, state, state_ready_at,
      created_at, updated_at
    ) VALUES (
      '${workItemId}', '${id("repo", input.repository)}', ${source.number},
      'github', '${source.number}', '${source.number}',
      '${issueUrl(input.repository, source.number)}', '${source.title}',
      '${state}', ${now}, ${now}, ${now}
    );`
  if (state === "failed" || state === "complete") return workItem
  return `${workItem}
    INSERT INTO job_queue (
      id, queue, job_payload, available_at, created_at, updated_at
    ) VALUES (
      '${jobId}', 'jobs',
      '{"_tag":"work-item-step","stepRunId":"${stepRunId}"}',
      ${farFuture(now)}, ${now}, ${now}
    );
    INSERT INTO step_run (
      id, work_item_id, step, status, queue_job_id, queued_at,
      created_at, updated_at
    ) VALUES (
      '${stepRunId}', '${workItemId}', '${state}', 'queued', '${jobId}',
      ${now}, ${now}, ${now}
    );`
}

const clearSql = `
  PRAGMA foreign_keys = ON;
  DROP TRIGGER IF EXISTS responsiveness_park_jobs;
  DROP TRIGGER IF EXISTS responsiveness_reject;
  DELETE FROM job_queue;
  DELETE FROM repository;
`

/** History that no longer belongs on the board: finished over a day ago. */
const historySql = (now: number) => `
  WITH RECURSIVE n(i) AS (
    SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${HISTORY_COUNT}
  )
  INSERT INTO work_item (
    id, repository_id, issue_number, issue_tracker, issue_native_id,
    issue_display_id, issue_url, issue_title, state, state_ready_at, paused,
    created_at, updated_at
  )
  SELECT printf('wi-${ID_STEM}%012d', i),
    printf('repo-${ID_STEM}%012d', i % ${REPOSITORY_COUNT} + 1),
    1000 + i, 'github', 1000 + i, 1000 + i,
    printf('https://github.com/e2e-board/service-%d/issues/%d',
      i % ${REPOSITORY_COUNT} + 1, 1000 + i),
    '${HISTORY_TITLE} ' || i, 'complete',
    ${now} - 172800000 - i * 60000, 0,
    ${now} - 176400000 - i * 60000, ${now} - 172800000 - i * 60000
  FROM n;

  WITH RECURSIVE
    n(i) AS (
      SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${HISTORY_COUNT}
    ),
    s(k, step) AS (
      VALUES (1, 'create_worktree'), (2, 'install_dependencies'),
        (3, 'implement'), (4, 'review'), (5, 'commit'), (6, 'create_pr')
    )
  INSERT INTO step_run (
    id, work_item_id, step, status, queued_at, started_at, finished_at,
    created_at, updated_at
  )
  SELECT printf('srun-${ID_STEM}%012d', i * 10 + k),
    printf('wi-${ID_STEM}%012d', i), step, 'succeeded',
    ${now} - 176400000 - i * 60000 + k * 60000,
    ${now} - 176400000 - i * 60000 + k * 60000,
    ${now} - 176400000 - i * 60000 + k * 60000 + 50000,
    ${now} - 176400000 - i * 60000, ${now} - 176400000 - i * 60000
  FROM n CROSS JOIN s WHERE k <= ${STEP_RUNS_PER_HISTORY_ITEM};
`

const triggerSql = (now: number) => `
    CREATE TRIGGER responsiveness_park_jobs AFTER INSERT ON job_queue
    WHEN NEW.queue = 'jobs'
    BEGIN
      UPDATE job_queue SET available_at = ${farFuture(now)} WHERE id = NEW.id;
      -- Mark one Issue's Step Run running, as if a worker had claimed it, so
      -- the server must place its card in Build rather than Queue.
      UPDATE step_run SET status = 'running', started_at = queued_at
        WHERE id = json_extract(NEW.job_payload, '$.stepRunId')
          AND work_item_id IN (
            SELECT id FROM work_item
            WHERE issue_native_id = '${ISSUES.start.number}'
          );
    END;
    CREATE TRIGGER responsiveness_reject BEFORE INSERT ON work_item
    WHEN NEW.issue_native_id = '${ISSUES.rejected.number}'
    BEGIN
      SELECT RAISE(ABORT, 'Fixture refuses this Work Item');
    END;
  `

const repositories = Array.from(
  { length: REPOSITORY_COUNT },
  (_, index) => index + 1,
)

const responsivenessFixtureSql = (now: number): string =>
  [
    "BEGIN;",
    ...repositories.map(
      (number) => `INSERT INTO repository (
        id, forge, forge_host, project_path, local_path, is_bare, paused,
        include_all_issue_authors, issues_reconciled_at,
        saved_pull_request_count, created_at, updated_at
      ) VALUES (
        '${id("repo", number)}', 'github', 'github.com',
        '${projectPath(number)}', '/nonexistent/${id("repo", number)}', 0, 1,
        1, ${now}, ${SAVED_PULL_REQUEST_COUNT}, ${now + number}, ${now}
      );`,
    ),
    // Startup refreshes every Repository that has no poll scheduled.
    ...repositories.map(
      (number) => `INSERT INTO job_queue (
        id, queue, key, job_payload, available_at, created_at, updated_at
      ) VALUES (
        '${id("qjob", number)}', 'issue-poll', '${id("repo", number)}',
        '{"_tag":"refresh-repository","repositoryId":"${id("repo", number)}"}',
        ${farFuture(now)}, ${now}, ${now}
      );`,
    ),
    ...repositories.flatMap((number) =>
      issuesFor(number).map((entry) => issueSql(number, entry, now)),
    ),
    historySql(now),
    ...boardStates.map((state, index) =>
      workItemSql({
        number: 900_000 + index,
        repository: repositoryForBoardItem(index),
        issue: boardIssue(index),
        state,
        now: now - 3_600_000 - index * 60_000,
      }),
    ),
    triggerSql(now),
    "COMMIT;",
  ].join("\n")

/** What GitHub currently says about the seeded Repositories. */
export const setFakeGitHub = (
  pullRequestCount: FakeGitHubState[string]["pullRequestCount"],
  retitled: Readonly<Record<number, string>> = {},
): void => {
  const state: FakeGitHubState = Object.fromEntries(
    repositories.map((number) => [
      projectPath(number),
      {
        pullRequestCount,
        issues: issuesFor(number).map((entry) => ({
          ...entry,
          title: retitled[entry.number] ?? entry.title,
        })),
      },
    ]),
  )
  writeControlFile(
    readLiveHarnessState(),
    CONTROL_FILES.fakeGitHub,
    JSON.stringify(state),
  )
}

const fakeGitHubLog = (): FakeGitHubLogEntry[] =>
  readFileSync(
    controlFilePath(readLiveHarnessState(), CONTROL_FILES.fakeGitHubLog),
    "utf8",
  )
    .split("\n")
    .filter((line) => line !== "")
    .map((line): FakeGitHubLogEntry => JSON.parse(line))

export const pullRequestCountRequests = () => {
  const entries = fakeGitHubLog()
  const count = (event: FakeGitHubLogEntry["event"]) =>
    entries.filter((entry) => entry.event === event).length
  const started = count("count-started")
  return { started, pending: started - count("count-settled") }
}

export const unexpectedGitHubRequests = () =>
  fakeGitHubLog().filter(({ event }) => event === "unexpected")

export const seedResponsivenessFixture = async (): Promise<void> => {
  writeControlFile(readLiveHarnessState(), CONTROL_FILES.fakeGitHubLog, "")
  setFakeGitHub(SAVED_PULL_REQUEST_COUNT)
  await seedLiveHarnessAndRestart(
    `${clearSql}${responsivenessFixtureSql(Date.now())}`,
  )
}

/** Leave no Repository or trigger behind for other features on this worker. */
export const clearResponsivenessFixture = (): Promise<void> =>
  seedLiveHarnessAndRestart(clearSql)

/**
 * Restart with a Work Item the browser was never told about. The 90-second
 * gap between count attempts is cleared so recovery is observable at once.
 */
export const restartWithOfflineWork = (): Promise<void> =>
  seedLiveHarnessAndRestart(
    `UPDATE repository SET pull_request_count_attempted_at = NULL;
     ${workItemSql({
       number: 999_999,
       repository: 1,
       issue: ISSUES.offline,
       state: "implement",
       now: Date.now(),
     })}`,
  )

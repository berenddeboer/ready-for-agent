/**
 * The text of automated reviews on a pull request, for an agent that cannot
 * read GitHub itself. Every entry says which commit it reviewed, as far as
 * GitHub shows. Evidence that is missing or cannot be tied to the reviewer
 * that ran is unavailable, never "nothing found".
 */

export type AutomatedReviewFeedbackRequest = {
  readonly headRefName: string
  readonly pullRequestNumber: number | null
  /** The head these checks were observed on. */
  readonly headSha: string
  readonly checks: readonly {
    readonly externalId: string
    readonly name: string
    /** Whether the check ran on `headSha`, not on an earlier commit. */
    readonly current: boolean
  }[]
}

export type AutomatedReviewFeedbackEntry = {
  readonly kind: "pull_request_comment" | "formal_review" | "inline_comment"
  readonly author: string
  /** The reviewed commit; null when GitHub does not show it. */
  readonly commit: string | null
  readonly workflowRunId: number | null
  readonly updatedAt: string | null
  /** State of a formal review, such as CHANGES_REQUESTED. */
  readonly state: string | null
  readonly path: string | null
  /** Null when the code the comment is on has changed since. */
  readonly line: number | null
  readonly body: string
}

export type AutomatedReviewFeedback =
  | {
      readonly _tag: "available"
      readonly pullRequestNumber: number
      readonly headSha: string
      readonly title: string
      readonly body: string
      readonly entries: readonly AutomatedReviewFeedbackEntry[]
    }
  /** The pull request has another head than the one asked about. */
  | { readonly _tag: "superseded" }
  | { readonly _tag: "unavailable"; readonly reason: string }

/** A recognized reviewer's check that was not skipped. */
export type AutomatedReviewerRun = {
  readonly name: string
  readonly current: boolean
  readonly workflowRunId: number | null
  readonly headSha: string | null
  readonly startedAt: string | null
}

/** More than this is not cut short, because the rest could hold a finding. */
export const AUTOMATED_REVIEW_FEEDBACK_CHAR_LIMIT = 100_000

const REVIEWERS = [
  "claude",
  "coderabbit",
  "cursor",
  "copilot",
  "gemini",
  "graphite",
]
const reviewerOf = (name: string) =>
  REVIEWERS.find((reviewer) => name.toLowerCase().includes(reviewer))

const isOutputOf =
  (run: AutomatedReviewerRun) =>
  (entry: AutomatedReviewFeedbackEntry): boolean =>
    // Two reviewers missing from the list are not the same reviewer.
    reviewerOf(run.name) !== undefined &&
    reviewerOf(run.name) === reviewerOf(entry.author) &&
    ((run.workflowRunId !== null &&
      entry.workflowRunId === run.workflowRunId) ||
      (run.headSha !== null && entry.commit === run.headSha)) &&
    // A rerun keeps its run id, so older output is of an earlier attempt.
    (run.startedAt === null ||
      (entry.updatedAt !== null &&
        Date.parse(entry.updatedAt) >= Date.parse(run.startedAt)))

/** Tie the reviewers that ran to what they posted. */
export const selectAutomatedReviewFeedback = (input: {
  readonly pullRequestNumber: number
  readonly headSha: string
  readonly title: string
  readonly body: string
  readonly runs: readonly AutomatedReviewerRun[]
  readonly entries: readonly AutomatedReviewFeedbackEntry[]
}): AutomatedReviewFeedback => {
  const { runs, entries, ...pullRequest } = input
  const current = runs.filter((run) => run.current)
  for (const run of current.length > 0 ? current : runs) {
    if (!entries.some(isOutputOf(run)))
      return {
        _tag: "unavailable",
        reason: `${run.name} ran, but none of its comments or reviews on the pull request can be tied to that run`,
      }
  }
  // A newer review replaces the same reviewer's earlier ones. Inline comments
  // can still be open, and output of an unknown commit can be the latest.
  const reviewedHead = new Set(
    entries
      .filter(
        ({ kind, commit }) =>
          kind !== "inline_comment" && commit === input.headSha,
      )
      .map(({ author }) => author),
  )
  const relevant = entries.filter(
    ({ kind, commit, author }) =>
      kind === "inline_comment" ||
      commit === null ||
      commit === input.headSha ||
      !reviewedHead.has(author),
  )
  if (relevant.length === 0)
    return {
      _tag: "unavailable",
      reason: "no automated review text was found on the pull request",
    }
  const size = relevant.reduce(
    (total, { body }) => total + body.length,
    input.title.length + input.body.length,
  )
  if (size > AUTOMATED_REVIEW_FEEDBACK_CHAR_LIMIT)
    return {
      _tag: "unavailable",
      reason: `the review text is too long to assess as a whole (${size} characters)`,
    }
  return { _tag: "available", ...pullRequest, entries: relevant }
}

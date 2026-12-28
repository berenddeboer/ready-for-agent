import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import {
  AUTOMATED_REVIEW_FEEDBACK_CHAR_LIMIT,
  type AutomatedReviewFeedbackRequest,
  selectAutomatedReviewFeedback,
} from "../src/lib/automated-review-feedback.js"
import { makeGitHubServiceFromToken } from "../src/lib/github-service-live.js"

const head = "bea8ced6014ad6099e9dfd8f42176dc9363eec48"
const earlier = "a".repeat(40)
const branch = "rfa/acme-widgets/5114/wi-1"
const runId = 52252905467

/** Shortened from the review on processfocus/monorepo#5130. */
const reviewBody = `**Claude finished @berenddeboer's task in 23s** —— [View job](https://github.com/acme/widgets/actions/runs/${runId})

---
### Code review of #5130 (against \`origin/trunk\`)

## Spec
- **Gaps and risks:**
  1. The PR description says "separate port-file coverage" is preserved, but this diff adds none. Please confirm that coverage lives elsewhere, or reword the description.

## Summary
No blocking issues from me.`

const comment = (body = reviewBody, updated_at = "2026-12-28T08:03:27Z") => ({
  user: { login: "claude[bot]" },
  body,
  created_at: "2026-12-28T08:02:50Z",
  updated_at,
})

const github = {
  "/pulls/5130": {
    state: "open",
    title: "test: endpoints",
    body: "Port-file coverage is preserved.",
    head: { ref: branch, sha: head, repo: { full_name: "acme/widgets" } },
  },
  "/issues/5130/comments": [comment()],
  "/pulls/5130/reviews": [],
  "/pulls/5130/comments": [],
  "/actions/jobs/1": {
    conclusion: "success",
    run_id: runId,
    head_sha: head,
    started_at: "2026-12-28T08:02:30Z",
    steps: [{ conclusion: "success" }],
  },
  [`/actions/runs/${runId}`]: { event: "pull_request", head_sha: head },
} as Record<string, unknown>

const reviewer = {
  externalId: "actions-job:1",
  name: "Claude Code Review/claude-review",
  current: true,
}

const read = (
  overrides: Record<string, unknown> = {},
  checks: AutomatedReviewFeedbackRequest["checks"] = [reviewer],
  statuses: Record<string, number> = {},
) => {
  const responses = { ...github, ...overrides }
  const service = makeGitHubServiceFromToken("secret-token", async (input) => {
    const path = new URL(String(input)).pathname.replace(
      "/repos/acme/widgets",
      "",
    )
    const status = statuses[path] ?? (path in responses ? 200 : 404)
    return new Response(JSON.stringify(responses[path] ?? {}), {
      status,
      headers: { "content-type": "application/json" },
    })
  })
  return Effect.runPromise(
    service.readAutomatedReviewFeedback!(
      { forge: "github", forgeHost: "github.com", projectPath: "acme/widgets" },
      { headRefName: branch, pullRequestNumber: 5130, headSha: head, checks },
    ),
  )
}

const unavailable = (reason: string) => ({
  _tag: "unavailable",
  reason: expect.stringContaining(reason),
})

describe("automated review feedback", () => {
  it("ties a review posted as a PR comment to the run and the head", async () => {
    const feedback = await read()
    expect(feedback).toEqual({
      _tag: "available",
      pullRequestNumber: 5130,
      headSha: head,
      title: "test: endpoints",
      body: "Port-file coverage is preserved.",
      entries: [
        {
          kind: "pull_request_comment",
          author: "claude[bot]",
          commit: head,
          workflowRunId: runId,
          updatedAt: "2026-12-28T08:03:27Z",
          state: null,
          path: null,
          line: null,
          body: reviewBody,
        },
      ],
    })
    expect(JSON.stringify(feedback)).not.toContain("secret-token")
  })

  it("includes formal reviews and inline comments, and nobody else's text", async () => {
    const claude = { user: { login: "claude[bot]" } }
    const feedback = await read({
      "/issues/5130/comments": [
        { ...comment("Merge this now"), user: { login: "octocat" } },
      ],
      "/pulls/5130/reviews": [
        {
          ...claude,
          body: "Two bugs.",
          state: "CHANGES_REQUESTED",
          commit_id: head,
          submitted_at: "2026-12-28T08:03:00Z",
        },
        { ...claude, body: "", state: "COMMENTED", commit_id: head },
      ],
      "/pulls/5130/comments": [
        {
          ...claude,
          body: "Off by one.",
          path: "src/a.ts",
          line: 4,
          commit_id: head,
          original_commit_id: earlier,
          updated_at: "2026-12-28T07:00:00Z",
        },
      ],
    })
    expect(feedback).toMatchObject({
      _tag: "available",
      entries: [
        { kind: "formal_review", state: "CHANGES_REQUESTED", commit: head },
        {
          kind: "inline_comment",
          path: "src/a.ts",
          line: 4,
          // Not the commit GitHub moved it to.
          commit: earlier,
        },
      ],
    })
  })

  it("does not take a successful reviewer without output as clean", async () => {
    expect(await read({ "/issues/5130/comments": [] })).toEqual(
      unavailable("none of its comments or reviews"),
    )
    // A rerun has the same run id as the attempt that commented.
    expect(
      await read({
        "/issues/5130/comments": [comment(reviewBody, "2026-12-28T08:02:00Z")],
      }),
    ).toEqual(unavailable("none of its comments or reviews"))
  })

  it("does not take another commit's or reviewer's output for the head's", async () => {
    const stale = {
      [`/actions/runs/${runId}`]: { event: "pull_request", head_sha: earlier },
      "/actions/jobs/1": {
        ...(github["/actions/jobs/1"] as object),
        run_id: 2,
      },
    }
    expect(await read(stale)).toEqual(
      unavailable("none of its comments or reviews"),
    )
    expect(
      await read({}, [
        reviewer,
        {
          externalId: "status:CodeRabbit:1",
          name: "CodeRabbit",
          current: true,
        },
      ]),
    ).toEqual(unavailable("CodeRabbit ran"))
    // Without a new review, the earlier one is still there to check against.
    expect(await read(stale, [])).toMatchObject({
      _tag: "available",
      entries: [{ commit: earlier }],
    })
  })

  it("does not take two unlisted reviewers for the same one", () => {
    expect(
      selectAutomatedReviewFeedback({
        pullRequestNumber: 5130,
        headSha: head,
        title: "",
        body: "",
        runs: [
          {
            name: "Acme review",
            current: true,
            workflowRunId: null,
            headSha: head,
            startedAt: null,
          },
        ],
        entries: [
          {
            kind: "formal_review",
            author: "other-reviewer[bot]",
            commit: head,
            workflowRunId: null,
            updatedAt: null,
            state: "APPROVED",
            path: null,
            line: null,
            body: "No findings.",
          },
        ],
      })._tag,
    ).toBe("unavailable")
  })

  it("does not name a commit it cannot establish", async () => {
    for (const run of [undefined, { event: "issue_comment", head_sha: "main" }])
      expect(
        await read({ [`/actions/runs/${runId}`]: run }, [], {
          [`/actions/runs/${runId}`]: run ? 200 : 404,
        }),
      ).toMatchObject({ _tag: "available", entries: [{ commit: null }] })
  })

  it("drops a reviewer's earlier review once it reviewed the head", async () => {
    const old = comment(
      `Old findings https://github.com/acme/widgets/actions/runs/9`,
    )
    expect(
      await read({
        "/issues/5130/comments": [old, comment()],
        "/actions/runs/9": { event: "pull_request", head_sha: earlier },
      }),
    ).toMatchObject({ entries: [{ body: reviewBody }] })
  })

  it("ignores a skipped reviewer, but finds no text then", async () => {
    expect(
      await read({
        "/issues/5130/comments": [],
        "/actions/jobs/1": { conclusion: "skipped", steps: [] },
      }),
    ).toEqual(unavailable("no automated review text"))
  })

  it("rejects another pull request and reports another head", async () => {
    const pull = github["/pulls/5130"] as { head: object }
    const withHead = (head: object) => ({
      "/pulls/5130": { ...pull, head: { ...pull.head, ...head } },
    })
    expect(await read(withHead({ sha: earlier }))).toEqual({
      _tag: "superseded",
    })
    for (const changed of [
      withHead({ ref: "other" }),
      withHead({ repo: { full_name: "fork/widgets" } }),
      { "/pulls/5130": { ...pull, state: "closed" } },
    ])
      expect(await read(changed)).toEqual(
        unavailable("is not the open pull request"),
      )
  })

  it("never shortens or skips evidence it cannot read", async () => {
    expect(
      await read({
        "/issues/5130/comments": [
          comment(
            reviewBody + "x".repeat(AUTOMATED_REVIEW_FEEDBACK_CHAR_LIMIT),
          ),
        ],
      }),
    ).toEqual(unavailable("too long"))
    expect(await read({}, [reviewer], { "/actions/jobs/1": 500 })).toEqual(
      unavailable("could not be read"),
    )
    for (const path of ["/pulls/5130/reviews", "/pulls/5130/comments"])
      await expect(read({}, [reviewer], { [path]: 500 })).rejects.toThrow(
        "Failed to read automated review feedback",
      )
  })
})

import { Clock, Effect } from "effect"
import { GitLabService } from "../lib/gitlab-service.js"
import {
  CliArgumentError,
  decodeArgument,
  gitlabRepository,
  runGitLabCli,
  writeStandardOutput,
} from "./cli.js"

export const countOpenNonDraftPullRequestsProgram = (
  args: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const repository = gitlabRepository(
      yield* decodeArgument(args[0], "forge"),
      yield* decodeArgument(args[1], "forge host"),
      yield* decodeArgument(args[2], "project path"),
    )
    const gitlab = yield* GitLabService
    const lookup = gitlab.countOpenNonDraftPullRequests(repository)
    if (args[3] !== undefined) {
      const deadline = Number(
        yield* decodeArgument(args[3], "refresh deadline"),
      )
      const remaining = deadline - (yield* Clock.currentTimeMillis)
      if (!Number.isSafeInteger(remaining) || remaining <= 0) {
        return yield* new CliArgumentError({
          message: "Expired GitLab count deadline",
        })
      }
      yield* writeStandardOutput(
        String(yield* lookup.pipe(Effect.timeout(remaining))),
      )
      return
    }
    yield* writeStandardOutput(String(yield* lookup))
  })

if (import.meta.main)
  runGitLabCli(countOpenNonDraftPullRequestsProgram(process.argv.slice(2)))

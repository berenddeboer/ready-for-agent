import { Effect } from "effect"
import { GitHubRequestError } from "../lib/errors.js"
import { GitHubService } from "../lib/github-service.js"
import {
  CliArgumentError,
  decodeArgument,
  githubRepository,
  runGitHubCli,
} from "./cli.js"

export const advanceTodoIssueToInProgressProgram = (
  args: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const forge = yield* decodeArgument(args[0], "forge")
    const forgeHost = yield* decodeArgument(args[1], "forge host")
    const projectPath = yield* decodeArgument(args[2], "project path")
    const issueNumber = Number(yield* decodeArgument(args[3], "issue number"))
    if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
      return yield* new CliArgumentError({ message: "Invalid issue number" })
    }
    const github = yield* GitHubService
    if (!github.advanceTodoIssueToInProgress) {
      return yield* new GitHubRequestError({
        message: "GitHub issue status updates are not configured",
      })
    }
    yield* github.advanceTodoIssueToInProgress(
      githubRepository(forge, forgeHost, projectPath),
      issueNumber,
    )
  })

if (import.meta.main)
  runGitHubCli(advanceTodoIssueToInProgressProgram(process.argv.slice(2)))

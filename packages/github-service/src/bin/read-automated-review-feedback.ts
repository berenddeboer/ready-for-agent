import { Effect, Schema } from "effect"
import { GitHubService } from "../lib/github-service.js"
import {
  CliArgumentError,
  decodeArgument,
  githubRepository,
  runGitHubCli,
  writeStandardOutput,
} from "./cli.js"

const RequestArgument = Schema.Struct({
  headRefName: Schema.String,
  pullRequestNumber: Schema.NullOr(Schema.Int),
  headSha: Schema.String,
  checks: Schema.Array(
    Schema.Struct({
      externalId: Schema.String,
      name: Schema.String,
      current: Schema.Boolean,
    }),
  ),
})

export const readAutomatedReviewFeedbackProgram = (
  args: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const forge = yield* decodeArgument(args[0], "forge")
    const forgeHost = yield* decodeArgument(args[1], "forge host")
    const projectPath = yield* decodeArgument(args[2], "project path")
    const invalid = () =>
      new CliArgumentError({ message: "Invalid review feedback argument" })
    const json = yield* decodeArgument(args[3], "review feedback")
    const parsed = yield* Effect.try({
      try: () => JSON.parse(json) as unknown,
      catch: invalid,
    })
    const request = yield* Schema.decodeUnknownEffect(RequestArgument)(
      parsed,
    ).pipe(Effect.mapError(invalid))
    const { readAutomatedReviewFeedback } = yield* GitHubService
    if (!readAutomatedReviewFeedback)
      return yield* new CliArgumentError({
        message: "Review feedback reader is unavailable",
      })
    yield* writeStandardOutput(
      JSON.stringify(
        yield* readAutomatedReviewFeedback(
          githubRepository(forge, forgeHost, projectPath),
          request,
        ),
      ),
    )
  })

if (import.meta.main)
  runGitHubCli(readAutomatedReviewFeedbackProgram(process.argv.slice(2)))

const gitCommandSegment = /(^|[;&|]\s*)git\b[^|;&\n]*/g
const gitWithLeadingOptions = String.raw`git\s+(?:-\S+\s+\S+\s+)*`

/** Runs until it is stopped, so a foreground call never returns. */
const startsHarnessServer = (command) =>
  /\bnx\s+(?:run\s+harness:(?:dev|start|serve)|(?:dev|start|serve)\s+harness)(?![\w:-])/.test(
    command,
  )

const bashCommandRules = [
  {
    matches: (command, input) =>
      startsHarnessServer(command) && input?.background !== true,
    message:
      "BLOCKED: The harness server does not exit. Start it with `background: true` and no timeout, then check the port or an HTTP response.",
  },
  {
    matches: (command) => /--skip(?:-)?nx(?:-)?cache\b/i.test(command),
    message:
      "BLOCKED: Using --skipNxCache or --skip-nx-cache is forbidden as this is very bad for performance. You seldom need this; if you need it, ask the user to run it.",
  },
  {
    matches: (command) => /\bnx\s+run-many\b/.test(command),
    message:
      "BLOCKED: Use bunx nx affected instead of nx run-many so only affected projects run.",
  },
  {
    matches: (command) => /(^|\s)NX_DAEMON=false(\s|$)/.test(command),
    message:
      "BLOCKED: Setting NX_DAEMON=false is forbidden. Do not disable the Nx daemon in tool calls.",
  },
  {
    matches: (command) =>
      [
        new RegExp(`${gitWithLeadingOptions}commit\\s+.*--amend`),
        new RegExp(`${gitWithLeadingOptions}rebase\\s+.*(-i|--interactive)`),
        new RegExp(`${gitWithLeadingOptions}commit\\s+.*--fixup`),
        new RegExp(`${gitWithLeadingOptions}commit\\s+.*--squash`),
      ].some((pattern) => pattern.test(command)),
    message:
      "BLOCKED: Amending/rebasing commits is forbidden. Create new commits only.",
  },
  {
    matches: (command) => {
      for (const match of command.matchAll(gitCommandSegment)) {
        const segment = match[0]

        if (/\s--no-verify(\s|$)/.test(segment)) {
          return true
        }

        if (/\bgit\s+commit\b/.test(segment) && /\s-n(\s|$)/.test(segment)) {
          return true
        }
      }

      return false
    },
    message: "BLOCKED: Skipping git hooks with --no-verify is forbidden.",
  },
]

export default {
  id: "stop-dumb-tool-calls",
  async setup(ctx) {
    await ctx.tool.hook("execute.before", (event) => {
      if (event.tool !== "bash" && event.tool !== "shell") {
        return
      }

      const input = event.input
      const command =
        typeof input === "string"
          ? input
          : typeof input?.command === "string"
            ? input.command
            : typeof input?.args?.command === "string"
              ? input.args.command
              : ""

      for (const rule of bashCommandRules) {
        if (rule.matches(command, input?.args ?? input)) {
          const error = new Error(
            typeof rule.message === "function"
              ? rule.message(command)
              : rule.message,
          )
          // OpenCode only rejects execution for tagged tool errors.
          error._tag = "Tool.Error"
          throw error
        }
      }
    })
  },
}

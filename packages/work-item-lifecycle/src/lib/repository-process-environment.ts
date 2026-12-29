import { sanitizeInheritedEnvironment } from "@ready-for-agent/agent-backend"

/** Repository-controlled commands may run hooks or package lifecycle scripts. */
export const repositoryProcessOptions = (
  additions: Readonly<Record<string, string>> = {},
) => ({
  env: {
    ...sanitizeInheritedEnvironment(process.env),
    ...additions,
  },
  extendEnv: false as const,
})

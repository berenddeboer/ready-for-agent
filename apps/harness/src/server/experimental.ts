const EXPERIMENTAL_ENV = "READY_FOR_AGENT_EXPERIMENTAL"

/**
 * How the CLI hands `--experimental` to the Harness process. Always sets the
 * variable, so an inherited value cannot enable it without the flag.
 */
export const experimentalEnvironment = (enabled: boolean) => ({
  [EXPERIMENTAL_ENV]: enabled ? "1" : "0",
})

export const isExperimentalEnvironment = (
  environment: Readonly<Record<string, string | undefined>>,
): boolean => environment[EXPERIMENTAL_ENV] === "1"

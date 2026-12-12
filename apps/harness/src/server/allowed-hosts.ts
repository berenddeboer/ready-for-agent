export const parseAllowedHosts = (list: string | undefined): string[] =>
  (list ?? "")
    .split(",")
    .map((host) => host.trim())
    // A bare dot would match every hostname with a trailing DNS root dot.
    .filter(
      (host) => host !== "" && host !== "true" && host !== "*" && host !== ".",
    )

export const parseAllowedHostsFlagFromArgv = (
  args: ReadonlyArray<string>,
): string | undefined => {
  for (const [index, arg] of args.entries()) {
    if (arg === "--allowed-hosts") {
      const list = args[index + 1]
      if (list === undefined || list.startsWith("-")) {
        throw new Error("--allowed-hosts requires a comma-separated host list")
      }
      return list
    }
    if (arg.startsWith("--allowed-hosts=")) {
      return arg.slice("--allowed-hosts=".length)
    }
  }
  return undefined
}

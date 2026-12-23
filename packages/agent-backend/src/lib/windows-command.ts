import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"

export type DirectCommand<Arg = string> = {
  readonly command: string
  readonly args: readonly (string | Arg)[]
  /** `command` is the whole command line, for `cmd.exe`. */
  readonly shell?: true
}

type Environment = Readonly<Record<string, unknown>>

const findOnPath = (command: string, env: Environment) => {
  // Windows names it `Path`, and a copied environment is case-sensitive.
  const path = Object.entries(env).find(
    ([name]) => name.toUpperCase() === "PATH",
  )?.[1]
  return Bun.which(command, typeof path === "string" ? { PATH: path } : {})
}

/**
 * npm installs CLIs such as Codex and Claude Code as `.cmd` scripts on Windows,
 * which cannot be started without a shell. Start what the script starts, so
 * prompts never pass through `cmd.exe` quoting.
 *
 * Anything that is not a script is returned unchanged.
 */
export const windowsCommand = <Arg>(
  command: string,
  args: readonly Arg[],
  env: Environment = process.env,
  find: (command: string, env: Environment) => string | null = findOnPath,
): DirectCommand<Arg> => {
  const script = find(command, env)
  if (script === null || !/\.(cmd|bat)$/i.test(script)) return { command, args }

  const target = /"%(?:~dp0|dp0%)\\?([^"%]+\.(js|cjs|mjs|exe))"\s+%\*/i.exec(
    readFileSync(script, "utf8"),
  )
  if (target?.[1]) {
    const file = join(dirname(script), ...target[1].split("\\"))
    return target[2]?.toLowerCase() === "exe"
      ? { command: file, args }
      : { command: "node", args: [file, ...args] }
  }

  // npm, pnpm and yarn themselves, with the fixed arguments of an install.
  const words = [command, ...args.map(String)]
  if (words.some((word) => !/^[\w@./:=+,\\-]+$/.test(word)))
    throw new Error(
      `Cannot safely start the script ${script} with these arguments. Install a native executable of ${command}.`,
    )
  return { command: words.join(" "), args: [], shell: true }
}

/** The command to start on this host. Only Windows scripts need a change. */
export const directCommand = <Arg = string>(
  command: string,
  args: readonly Arg[],
  env?: Environment,
): DirectCommand<Arg> =>
  process.platform === "win32"
    ? windowsCommand(command, args, env)
    : { command, args }

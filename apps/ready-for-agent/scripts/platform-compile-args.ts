export const platformCompileArgs = (input: {
  readonly target: string
  readonly outfile: string
  readonly entrypoint: string
}) => [
  "build",
  "--compile",
  "--bytecode",
  "--format=esm",
  "--trim",
  "--compile-autoload-bunfig",
  `--target=${input.target}`,
  `--outfile=${input.outfile}`,
  "--conditions=@ready-for-agent/source",
  input.entrypoint,
]

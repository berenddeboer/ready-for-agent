export type JsonError = {
  readonly line: number
  readonly column: number
  /** What is wrong here. Never quotes the input. */
  readonly problem: string
}

const LITERAL = /true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y
const ESCAPE = /\\(?:["\\/bfnrt]|u[\dA-Fa-f]{4})/y

/**
 * Find where text stops being valid JSON. `JSON.parse` in Bun reports no
 * position, and its message can quote the input. This only locates the error;
 * `JSON.parse` still decides whether the text is valid.
 */
export const locateJsonError = (text: string): JsonError | undefined => {
  let at = 0
  const match = (pattern: RegExp) => {
    pattern.lastIndex = at
    if (!pattern.test(text)) return false
    at = pattern.lastIndex
    return true
  }
  const skipSpace = () => {
    while (at < text.length && " \t\n\r".includes(text.charAt(at))) at += 1
  }
  const fail = (problem: string): JsonError => {
    const before = text.slice(0, at).split("\n")
    return {
      line: before.length,
      column: (before.at(-1)?.length ?? 0) + 1,
      problem,
    }
  }
  const readString = (problem: string): JsonError | undefined => {
    if (text.charAt(at) !== '"') return fail(problem)
    at += 1
    while (at < text.length) {
      const char = text.charAt(at)
      if (char === '"') {
        at += 1
        return undefined
      }
      if (char < " ")
        return fail("expected an escaped control character in a string")
      if (char !== "\\") at += 1
      else if (!match(ESCAPE)) return fail("expected a valid string escape")
    }
    return fail("expected a closing quote")
  }
  const readKey = () => {
    skipSpace()
    const error = readString("expected a quoted object key")
    if (error) return error
    skipSpace()
    if (text.charAt(at) !== ":") return fail('expected ":" after an object key')
    at += 1
    return undefined
  }

  const closers: ("]" | "}")[] = []
  for (;;) {
    // Read one value, descending into the first child of each container.
    skipSpace()
    const char = text.charAt(at)
    if (char === "[" || char === "{") {
      const closer = char === "[" ? "]" : "}"
      at += 1
      skipSpace()
      if (text.charAt(at) !== closer) {
        closers.push(closer)
        const error = closer === "}" ? readKey() : undefined
        if (error) return error
        continue
      }
      at += 1
    } else if (char === '"') {
      const error = readString("expected a string")
      if (error) return error
    } else if (!match(LITERAL)) {
      return fail("expected a JSON value")
    }
    // Close finished containers until a comma leads to the next value.
    for (;;) {
      skipSpace()
      const closer = closers.at(-1)
      if (closer === undefined) {
        return at === text.length
          ? undefined
          : fail(
              "the outermost value is already closed; check for extra closing delimiters before this point",
            )
      }
      const next = text.charAt(at)
      if (next === closer) {
        at += 1
        closers.pop()
        continue
      }
      if (next !== ",") return fail(`expected "," or "${closer}"`)
      at += 1
      const error = closer === "}" ? readKey() : undefined
      if (error) return error
      break
    }
  }
}

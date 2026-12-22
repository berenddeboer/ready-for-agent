export async function readRepositoryChanges(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  parse: (event: string) => string | null,
  onChange: (repositoryId: string) => void | Promise<void>,
) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  read: while (true) {
    const { done, value } = await reader.read()
    buffer += decoder.decode(value, { stream: !done })
    let boundary = buffer.search(/\r?\n\r?\n/)
    while (boundary >= 0) {
      const separator = buffer.slice(boundary).match(/^\r?\n\r?\n/)?.[0]
      const event = buffer.slice(0, boundary)
      buffer = buffer.slice(boundary + (separator?.length ?? 2))
      if (event.startsWith("event: complete")) break read
      const id = parse(event)
      if (signal.aborted) return
      if (id !== null) await onChange(id)
      boundary = buffer.search(/\r?\n\r?\n/)
    }
    if (done) break
  }
}

import handler, { createServerEntry } from "@tanstack/react-start/server-entry"
import type { Application } from "./server/application.server.js"
import {
  registerDevelopmentApplicationDisposer,
  unregisterDevelopmentApplicationDisposer,
} from "./server/development-application.js"
import { ignoreClosedStreamErrors } from "./server/ignore-closed-stream-errors.js"
import { handleOperatorMcp } from "./server/operator-mcp.js"
import type { ApplicationRequestContext } from "./server-context.js"

if (import.meta.env.DEV && typeof Bun === "undefined") {
  ignoreClosedStreamErrors()
}

let applicationPromise: Promise<Application> | undefined

const disposeApplication = async () => {
  const currentApplication = applicationPromise
  applicationPromise = undefined
  if (currentApplication !== undefined) {
    await (await currentApplication).dispose()
  }
}

if (import.meta.env.DEV) {
  registerDevelopmentApplicationDisposer(disposeApplication)
}

const getApplication = () => {
  applicationPromise ??= import("./server/application.server.js").then(
    ({ createApplication }) => createApplication(),
  )
  return applicationPromise
}

const prerenderContext: ApplicationRequestContext = {
  graphqlApi: {
    fetch: async () =>
      new Response("GraphQL is unavailable while prerendering", {
        status: 503,
      }),
  },
}

export default createServerEntry({
  async fetch(request, options) {
    const context =
      options?.context ??
      (process.env.TSS_PRERENDERING === "true"
        ? prerenderContext
        : (await getApplication()).context)

    if (new URL(request.url).pathname === "/mcp") {
      return handleOperatorMcp(request, context.graphqlApi)
    }

    return handler.fetch(request, { ...options, context })
  },
})

if (import.meta.hot) {
  import.meta.hot.dispose(async () => {
    unregisterDevelopmentApplicationDisposer(disposeApplication)
    await disposeApplication()
  })
}

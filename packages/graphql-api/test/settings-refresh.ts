import { Effect, Fiber } from "effect"
import { type GraphqlRuntime, createGraphqlApi } from "../src/index.js"

/** Join the actual runtime work separately from the mutation, without sleeps. */
export const trackSettingsRefresh = (
  runtime: GraphqlRuntime,
  beforeStart: Effect.Effect<void> = Effect.void,
) => {
  const work: Fiber.Fiber<unknown, unknown>[] = []
  const api = createGraphqlApi({
    ...runtime,
    runFork(effect, options) {
      const fiber = runtime.runFork(
        Effect.andThen(beforeStart, effect),
        options,
      )
      work.push(fiber)
      return fiber
    },
  })
  return {
    api,
    join: () => Effect.runPromise(Effect.forEach(work, Fiber.join)),
  }
}

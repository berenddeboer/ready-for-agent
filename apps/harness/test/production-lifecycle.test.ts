import {
  type Application,
  type HttpServerHandle,
  type ProductionLifecycleEvent,
  startProductionLifecycle,
} from "../src/server/production-lifecycle.ts"
import { afterEach, describe, expect, test } from "bun:test"

const fakeApplication = (): Application => ({
  context: {
    graphqlApi: {
      fetch: async () => new Response("ok"),
    },
  },
  dispose: async () => {
    disposed.push("application")
  },
})

const disposed: string[] = []
const events: ProductionLifecycleEvent[] = []
const logs: string[] = []
const errors: string[] = []
const exits: number[] = []
const browserOpens: string[] = []
const migrationOrder: string[] = []
const applicationEnvs: NodeJS.ProcessEnv[] = []

afterEach(() => {
  disposed.length = 0
  events.length = 0
  logs.length = 0
  errors.length = 0
  exits.length = 0
  browserOpens.length = 0
  migrationOrder.length = 0
  applicationEnvs.length = 0
})

const baseOptions = () => {
  const server: HttpServerHandle = {
    port: 4242,
    stop: async () => {
      disposed.push("server")
    },
  }
  return {
    waitForShutdown: false as const,
    environment: {
      SQLITE_DATABASE_PATH: "/tmp/unused.db",
    } satisfies NodeJS.ProcessEnv,
    argv: ["bun", "server.ts"],
    applyMigrations: async () => {
      migrationOrder.push("migrate")
    },
    createApplication: async (environment: NodeJS.ProcessEnv) => {
      applicationEnvs.push({ ...environment })
      return fakeApplication()
    },
    loadStartHandler: async () => ({
      fetch: async () => new Response("handler"),
    }),
    serveHttp: async () => server,
    openBrowser: (url: string) => {
      browserOpens.push(url)
    },
    onEvent: (event: ProductionLifecycleEvent) => {
      events.push(event)
    },
    logInfo: (message: string) => {
      logs.push(message)
    },
    logError: (message: string) => {
      errors.push(message)
    },
    exitProcess: (code: number) => {
      exits.push(code)
    },
    installSignalHandlers: () => () => {},
  }
}

describe("production lifecycle process behavior", () => {
  test("runs migrations before HTTP readiness and opens browser once", async () => {
    let httpAfterMigrate = false
    const handle = await startProductionLifecycle({
      ...baseOptions(),
      serveHttp: async () => {
        httpAfterMigrate = migrationOrder.includes("migrate")
        return {
          port: 4242,
          stop: async () => {
            disposed.push("server")
          },
        }
      },
    })

    expect(httpAfterMigrate).toBe(true)
    expect(events).toEqual([
      "database-ready",
      "application-ready",
      "http-ready",
      "browser-open",
    ])
    expect(browserOpens).toEqual(["http://127.0.0.1:4242/"])
    expect(logs.some((line) => line.includes("listening on"))).toBe(true)

    await handle.dispose()
    expect(events).toContain("shutdown-start")
    expect(events).toContain("shutdown-complete")
    expect(disposed).toEqual(["server", "application"])
  })

  test("fails fast without starting the application or HTTP when migrations reject", async () => {
    await expect(
      startProductionLifecycle({
        ...baseOptions(),
        applyMigrations: async () => {
          throw new Error(
            "This build of ready-for-agent is older than the database it is pointed at: " +
              "the database has 1 migration(s) this binary does not recognize " +
              "(20260819000000_future_migration), but this binary only knows about 28 migration(s). " +
              "Upgrade or reinstall ready-for-agent, or point it at a fresh database.",
          )
        },
        createApplication: async () => {
          throw new Error("should not create application")
        },
      }),
    ).rejects.toThrow(
      "This build of ready-for-agent is older than the database",
    )

    // No downstream lifecycle events fired: startup failed before the Scope,
    // application, or HTTP server were ever created (no retry loop).
    expect(events).toEqual([])
    expect(applicationEnvs).toEqual([])
  })

  test("readiness log includes non-placeholder version and listening URL", async () => {
    const handle = await startProductionLifecycle({
      ...baseOptions(),
      version: "1.2.3",
    })

    const readiness = logs.find((line) => line.includes("listening on"))
    expect(readiness).toBeDefined()
    expect(readiness).toContain("v1.2.3")
    expect(readiness).toContain("http://127.0.0.1:4242")
    expect(readiness).toBe(
      "Ready for Agent v1.2.3 listening on http://127.0.0.1:4242",
    )

    await handle.dispose()
  })

  test("respects --no-open and NO_BROWSER", async () => {
    const noOpen = await startProductionLifecycle({
      ...baseOptions(),
      argv: ["bun", "server.ts", "--no-open"],
      onEvent: (event) => {
        events.push(event)
      },
      applyMigrations: async () => {},
    })
    expect(browserOpens).toEqual([])
    expect(events).not.toContain("browser-open")
    await noOpen.dispose()

    events.length = 0
    browserOpens.length = 0
    const noBrowser = await startProductionLifecycle({
      ...baseOptions(),
      environment: {
        SQLITE_DATABASE_PATH: "/tmp/unused.db",
        NO_BROWSER: "1",
      },
      onEvent: (event) => {
        events.push(event)
      },
      applyMigrations: async () => {},
    })
    expect(browserOpens).toEqual([])
    expect(events).not.toContain("browser-open")
    await noBrowser.dispose()
  })

  test("binds HOST env / --host and opens browser on loopback only", async () => {
    const served: Array<{ hostname: string; port: number }> = []

    const fromEnv = await startProductionLifecycle({
      ...baseOptions(),
      environment: {
        SQLITE_DATABASE_PATH: "/tmp/unused.db",
        HOST: "0.0.0.0",
      },
      serveHttp: async (input) => {
        served.push({ hostname: input.hostname, port: input.port })
        return {
          port: 4242,
          stop: async () => {
            disposed.push("server")
          },
        }
      },
    })
    expect(served[0]?.hostname).toBe("0.0.0.0")
    expect(logs.some((line) => line.includes("http://0.0.0.0:4242"))).toBe(true)
    // Browser must never open http://0.0.0.0:...
    expect(browserOpens).toEqual(["http://127.0.0.1:4242/"])
    expect(fromEnv.url).toBe("http://0.0.0.0:4242/")
    await fromEnv.dispose()

    served.length = 0
    logs.length = 0
    browserOpens.length = 0
    disposed.length = 0

    const fromFlag = await startProductionLifecycle({
      ...baseOptions(),
      environment: {
        SQLITE_DATABASE_PATH: "/tmp/unused.db",
        HOST: "127.0.0.1",
      },
      argv: ["bun", "server.ts", "--host", "192.168.1.10"],
      serveHttp: async (input) => {
        served.push({ hostname: input.hostname, port: input.port })
        return {
          port: 4300,
          stop: async () => {
            disposed.push("server")
          },
        }
      },
    })
    // Flag wins over HOST env; concrete bind opens that address (not loopback).
    expect(served[0]?.hostname).toBe("192.168.1.10")
    expect(logs.some((line) => line.includes("http://192.168.1.10:4300"))).toBe(
      true,
    )
    expect(browserOpens).toEqual(["http://192.168.1.10:4300/"])
    await fromFlag.dispose()

    served.length = 0
    browserOpens.length = 0
    disposed.length = 0

    const bareHost = await startProductionLifecycle({
      ...baseOptions(),
      argv: ["bun", "server.ts", "--host"],
      serveHttp: async (input) => {
        served.push({ hostname: input.hostname, port: input.port })
        return {
          port: 4242,
          stop: async () => {
            disposed.push("server")
          },
        }
      },
    })
    expect(served[0]?.hostname).toBe("0.0.0.0")
    expect(browserOpens).toEqual(["http://127.0.0.1:4242/"])
    await bareHost.dispose()
  })

  test("default bind remains loopback when host is unset", async () => {
    let hostname: string | undefined
    const handle = await startProductionLifecycle({
      ...baseOptions(),
      serveHttp: async (input) => {
        hostname = input.hostname
        return {
          port: 4242,
          stop: async () => {
            disposed.push("server")
          },
        }
      },
    })
    expect(hostname).toBe("127.0.0.1")
    expect(handle.url).toBe("http://127.0.0.1:4242/")
    await handle.dispose()
  })

  test("startup failure of the application completes shutdown", async () => {
    await expect(
      startProductionLifecycle({
        ...baseOptions(),
        environment: {
          SQLITE_DATABASE_PATH: "/tmp/unused.db",
        },
        applyMigrations: async () => {},
        createApplication: async () => {
          throw new Error("application boom")
        },
        onEvent: (event) => {
          events.push(event)
        },
      }),
    ).rejects.toThrow("application boom")

    expect(events).toContain("shutdown-start")
    expect(events).toContain("shutdown-complete")
  })

  test("SIGINT disposes HTTP server and application", async () => {
    let triggerShutdown: ((signal: NodeJS.Signals) => void) | undefined

    const handle = await startProductionLifecycle({
      ...baseOptions(),
      environment: {
        SQLITE_DATABASE_PATH: "/tmp/unused.db",
      },
      applyMigrations: async () => {},
      installSignalHandlers: (shutdown) => {
        triggerShutdown = shutdown
        return () => {
          triggerShutdown = undefined
        }
      },
      onEvent: (event) => {
        events.push(event)
      },
    })

    expect(triggerShutdown).toBeTypeOf("function")
    triggerShutdown!("SIGINT")
    await Bun.sleep(20)

    expect(events).toContain("shutdown-start")
    expect(events).toContain("shutdown-complete")
    expect(disposed).toEqual(["server", "application"])
    expect(exits).toContain(0)

    await handle.dispose()
  })

  test("SIGINT finishes remaining cleanup and exits when HTTP stop rejects", async () => {
    let triggerShutdown: ((signal: NodeJS.Signals) => void) | undefined
    let releaseStop: (() => void) | undefined
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve
    })

    const handle = await startProductionLifecycle({
      ...baseOptions(),
      environment: {
        SQLITE_DATABASE_PATH: "/tmp/unused.db",
      },
      applyMigrations: async () => {},
      createApplication: async () => ({
        context: {
          graphqlApi: {
            fetch: async () => new Response("ok"),
          },
        },
        dispose: async () => {
          disposed.push("application")
        },
      }),
      serveHttp: async () => ({
        port: 4242,
        stop: async () => {
          disposed.push("server")
          await stopGate
          throw new Error("server stop failed")
        },
      }),
      installSignalHandlers: (shutdown) => {
        triggerShutdown = shutdown
        return () => {
          triggerShutdown = undefined
        }
      },
      onEvent: (event) => {
        events.push(event)
      },
    })

    expect(triggerShutdown).toBeTypeOf("function")
    triggerShutdown!("SIGINT")
    await Bun.sleep(10)

    // Dispose is in flight; exit must wait until cleanup settles.
    expect(exits).toEqual([])
    expect(disposed).toEqual(["server"])

    releaseStop!()
    await Bun.sleep(20)

    expect(events).toContain("shutdown-complete")
    expect(disposed).toEqual(["server", "application"])
    expect(exits).toEqual([0])
    expect(
      errors.some((line) =>
        line.includes("Production lifecycle disposal failed"),
      ),
    ).toBe(true)

    // Shared dispose settled as rejected; later callers still await the same result.
    await expect(handle.dispose()).rejects.toThrow("server stop failed")
  })

  test("rejected HTTP stop still disposes the application", async () => {
    let stopCalls = 0
    let applicationDisposeCalls = 0

    const handle = await startProductionLifecycle({
      ...baseOptions(),
      environment: {
        SQLITE_DATABASE_PATH: "/tmp/unused.db",
      },
      applyMigrations: async () => {},
      createApplication: async () => ({
        context: {
          graphqlApi: {
            fetch: async () => new Response("ok"),
          },
        },
        dispose: async () => {
          applicationDisposeCalls += 1
          disposed.push("application")
        },
      }),
      serveHttp: async () => ({
        port: 4242,
        stop: async () => {
          stopCalls += 1
          disposed.push("server")
          throw new Error("server stop failed")
        },
      }),
      onEvent: (event) => {
        events.push(event)
      },
    })

    await expect(handle.dispose()).rejects.toThrow("server stop failed")

    expect(stopCalls).toBe(1)
    expect(applicationDisposeCalls).toBe(1)
    expect(disposed).toEqual(["server", "application"])
    expect(events).toContain("shutdown-start")
    expect(events).toContain("shutdown-complete")
  })

  test("rejected application disposal still completes shutdown", async () => {
    let stopCalls = 0
    let applicationDisposeCalls = 0

    const handle = await startProductionLifecycle({
      ...baseOptions(),
      environment: {
        SQLITE_DATABASE_PATH: "/tmp/unused.db",
      },
      applyMigrations: async () => {},
      createApplication: async () => ({
        context: {
          graphqlApi: {
            fetch: async () => new Response("ok"),
          },
        },
        dispose: async () => {
          applicationDisposeCalls += 1
          disposed.push("application")
          throw new Error("application dispose failed")
        },
      }),
      serveHttp: async () => ({
        port: 4242,
        stop: async () => {
          stopCalls += 1
          disposed.push("server")
        },
      }),
      onEvent: (event) => {
        events.push(event)
      },
    })

    await expect(handle.dispose()).rejects.toThrow("application dispose failed")

    expect(stopCalls).toBe(1)
    expect(applicationDisposeCalls).toBe(1)
    expect(disposed).toEqual(["server", "application"])
    expect(events).toContain("shutdown-complete")
  })

  test("concurrent dispose callers await one shared cleanup attempt", async () => {
    let stopCalls = 0
    let applicationDisposeCalls = 0
    let releaseStop: (() => void) | undefined
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve
    })

    const handle = await startProductionLifecycle({
      ...baseOptions(),
      environment: {
        SQLITE_DATABASE_PATH: "/tmp/unused.db",
      },
      applyMigrations: async () => {},
      createApplication: async () => ({
        context: {
          graphqlApi: {
            fetch: async () => new Response("ok"),
          },
        },
        dispose: async () => {
          applicationDisposeCalls += 1
          disposed.push("application")
        },
      }),
      serveHttp: async () => ({
        port: 4242,
        stop: async () => {
          stopCalls += 1
          disposed.push("server")
          await stopGate
        },
      }),
      onEvent: (event) => {
        events.push(event)
      },
    })

    const first = handle.dispose()
    const second = handle.dispose()
    const third = handle.dispose()

    // Cleanup is in flight; concurrent callers must not start additional stops.
    await Bun.sleep(10)
    expect(stopCalls).toBe(1)
    expect(applicationDisposeCalls).toBe(0)

    releaseStop!()
    await Promise.all([first, second, third])

    expect(stopCalls).toBe(1)
    expect(applicationDisposeCalls).toBe(1)
    expect(disposed).toEqual(["server", "application"])
    expect(events.filter((event) => event === "shutdown-start")).toHaveLength(1)
    expect(
      events.filter((event) => event === "shutdown-complete"),
    ).toHaveLength(1)
  })

  test("aggregates multiple cleanup failures after all actions attempt", async () => {
    const handle = await startProductionLifecycle({
      ...baseOptions(),
      environment: {
        SQLITE_DATABASE_PATH: "/tmp/unused.db",
      },
      applyMigrations: async () => {},
      createApplication: async () => ({
        context: {
          graphqlApi: {
            fetch: async () => new Response("ok"),
          },
        },
        dispose: async () => {
          disposed.push("application")
          throw new Error("application dispose failed")
        },
      }),
      serveHttp: async () => ({
        port: 4242,
        stop: async () => {
          disposed.push("server")
          throw new Error("server stop failed")
        },
      }),
      onEvent: (event) => {
        events.push(event)
      },
    })

    const rejection = await handle.dispose().then(
      () => undefined,
      (error: unknown) => error,
    )

    expect(rejection).toBeInstanceOf(AggregateError)
    const aggregate = rejection as AggregateError
    expect(aggregate.errors.map((error) => String(error))).toEqual([
      "Error: server stop failed",
      "Error: application dispose failed",
    ])
    expect(disposed).toEqual(["server", "application"])
    expect(events).toContain("shutdown-complete")
  })
})

import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Effect, Layer } from "effect"
import {
  AgentBackend,
  AgentBackendConfigError,
  AgentBackendTimeoutError,
} from "@ready-for-agent/agent-backend"
import { Opencode } from "../src/index.js"
import { buildModelCatalogApiArgs } from "../src/lib/build-args.js"
import {
  OWNED_OPENCODE_SERVER_MISSING_MESSAGE,
  ownedOpenCodeServeArgs,
  selectHarnessOpenCodeConnection,
} from "../src/lib/owned-server.js"
import { serveCatalog } from "./catalog-server-fixture.js"
import { describe, expect, it } from "bun:test"

const modelCatalog = (id: string) =>
  JSON.stringify({
    location: { directory: "/work/repo" },
    data: [
      {
        id,
        modelID: id,
        providerID: "p",
        name: "M",
        enabled: true,
        variants: [],
      },
    ],
  })

const catalog = modelCatalog("m")

describe("selectHarnessOpenCodeConnection", () => {
  it("keeps the default connection when Keymaxxer is disabled", () => {
    expect(selectHarnessOpenCodeConnection({ keymaxxerMcpUrl: "  " })).toEqual({
      kind: "default",
    })
    expect(selectHarnessOpenCodeConnection({})).toEqual({ kind: "default" })
  })

  it("keeps an explicit server when Keymaxxer is disabled", () => {
    expect(
      selectHarnessOpenCodeConnection({
        explicitBaseUrl: "http://127.0.0.1:4096",
      }),
    ).toEqual({ kind: "explicit", baseUrl: "http://127.0.0.1:4096" })
  })

  it("uses the owned server when Keymaxxer is enabled and ignores an explicit server", () => {
    expect(
      selectHarnessOpenCodeConnection({
        keymaxxerMcpUrl: "http://127.0.0.1:6057/cap/mcp",
        ownedBaseUrl: "http://127.0.0.1:43111",
        explicitBaseUrl: "http://127.0.0.1:4096",
      }),
    ).toEqual({ kind: "dedicated", baseUrl: "http://127.0.0.1:43111" })
  })

  it("blocks instead of falling back when the owned server did not start", () => {
    expect(
      selectHarnessOpenCodeConnection({
        keymaxxerMcpUrl: "http://127.0.0.1:6057/cap/mcp",
        explicitBaseUrl: "http://127.0.0.1:4096",
        startupFailure: "OpenCode exited 1 before it was ready.",
      }),
    ).toEqual({
      kind: "blocked",
      message: "OpenCode exited 1 before it was ready.",
    })
    expect(
      selectHarnessOpenCodeConnection({
        keymaxxerMcpUrl: "http://127.0.0.1:6057/cap/mcp",
      }),
    ).toEqual({
      kind: "blocked",
      message: OWNED_OPENCODE_SERVER_MISSING_MESSAGE,
    })
  })
})

describe("ownedOpenCodeServeArgs", () => {
  it("starts a private loopback server and does not touch the shared service", () => {
    expect(ownedOpenCodeServeArgs(43111)).toEqual([
      "serve",
      "--hostname",
      "127.0.0.1",
      "--port",
      "43111",
    ])
    expect(ownedOpenCodeServeArgs(43111)).not.toContain("--service")
  })
})

describe("buildModelCatalogApiArgs", () => {
  it("pins the catalog read to the worktree directory", () => {
    expect(buildModelCatalogApiArgs({ directory: "/work/repo" })).toEqual([
      "api",
      "--header",
      `x-opencode-directory:${encodeURIComponent("/work/repo")}`,
      "get",
      "/api/model",
    ])
  })
})

describe("Opencode dedicated server routing", () => {
  const ownedUrl = "http://127.0.0.1:1"
  it("uses private catalog credentials and the forced Keymaxxer override while the owned server is available", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opencode-owned-route-"))
    const binary = join(directory, "opencode")
    const invocation = join(directory, "args")
    const passwordFile = join(directory, "password")
    try {
      await writeFile(
        binary,
        [
          "#!/bin/sh",
          'if [ "$1" = serve ]; then',
          '  test -z "$OPENCODE_PASSWORD" || exit 2',
          '  printf %s "$OPENCODE_SERVER_PASSWORD" > server-password',
          '  printf %s "$OPENCODE_CONFIG_CONTENT" > override',
          "fi",
          serveCatalog,
          `printf '%s\\n' "$*" > ${JSON.stringify(invocation)}`,
          `printf '%s' "$OPENCODE_PASSWORD" > ${JSON.stringify(passwordFile)}`,
          'case "$*" in',
          `*/api/plugin) echo '{"data":[{"id":"opencode.config.provider","state":{"status":"active"}}]}'; exit 0 ;;`,
          '  *"/api/model"*)',
          `    printf '%s' ${JSON.stringify(catalog)}`,
          "    exit 0",
          "    ;;",
          "esac",
          "exit 1",
          "",
        ].join("\n"),
      )
      await chmod(binary, 0o700)
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const backend = yield* AgentBackend
          return yield* backend.inspect({
            cwd: directory,
            timeout: "2 seconds",
          })
        }).pipe(
          Effect.provide(
            Opencode.layer({
              binary,
              environment: { ...process.env, XDG_CONFIG_HOME: directory },
              keymaxxerMcpUrl: "http://127.0.0.1:6057/cap/mcp",
              dedicatedServer: {
                baseUrl: ownedUrl,
                password: "owned-password",
                headers: { authorization: "Basic eHh4" },
                pid: process.pid,
                assertAvailable: () => undefined,
              },
            }).pipe(Layer.provide(BunServices.layer)),
          ),
        ),
      )
      const args = await Bun.file(invocation).text()
      expect(args).not.toContain(`--server ${ownedUrl} `)
      expect(args).toContain("/api/model")
      expect(await Bun.file(join(directory, "override")).text()).toContain(
        "http://127.0.0.1:6057/cap/mcp",
      )
      expect(args).toContain(
        `x-opencode-directory:${encodeURIComponent(directory)}`,
      )
      expect(args).not.toContain("--standalone")
      expect(args).not.toContain("owned-password")
      const password = await Bun.file(passwordFile).text()
      expect(password).not.toBe("owned-password")
      expect(password).toBe(
        await Bun.file(join(directory, "server-password")).text(),
      )
      expect(result.models).toEqual([
        { id: "p/m", name: "M", thinkingLevels: [] },
      ])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("waits through repeated premature catalogs and retries after a readiness timeout", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opencode-provider-"))
    const binary = join(directory, "opencode")
    const model = {
      providerID: "p",
      id: "m",
      modelID: "m",
      name: "M",
      enabled: true,
      variants: [],
    }
    const premature = { location: { directory }, data: [model] }
    const configured = {
      location: { directory },
      data: [
        { ...model, enabled: false },
        { ...model, id: "other", modelID: "other", variants: [{ id: "high" }] },
      ],
    }
    try {
      // An independent reader samples /api/model at each stage. The backend
      // must wait until the provider plugin is active before its own read.
      await writeFile(
        binary,
        [
          "#!/bin/sh",
          "set -e",
          serveCatalog,
          'case "$*" in',
          "  */api/plugin)",
          `    if [ ! -f retry ]; then echo '{"data":[]}' ; exit 0; fi`,
          "    n=$(cat stage)",
          '    "$0" /api/model >> observed',
          '    if [ "$n" -ge 4 ]; then',
          `      echo '{"data":[{"id":"opencode.config.provider","state":{"status":"active"}}]}'`,
          "    else",
          "      echo $((n+1)) > stage",
          `      echo '{"data":[]}'`,
          "    fi ;;",
          "  */api/model)",
          '    if [ "$1" = api ]; then cat stage >> reads; fi',
          '    cat "snapshot-$(cat stage)" ;;',
          "  *) exit 1 ;;",
          "esac",
        ].join("\n"),
        { mode: 0o700 },
      )
      const snapshots = [
        { location: { directory }, data: [] },
        premature,
        premature,
        premature,
        configured,
      ]
      for (const [index, snapshot] of snapshots.entries()) {
        await writeFile(
          join(directory, `snapshot-${index}`),
          `${JSON.stringify(snapshot)}\n`,
        )
      }
      await writeFile(join(directory, "stage"), "0")
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const backend = yield* AgentBackend
          const error = yield* backend
            .inspect({ cwd: directory, timeout: "400 millis" })
            .pipe(Effect.flip)
          // The deadline can expire between probes or during the last probe.
          if (error instanceof AgentBackendConfigError) {
            expect(error.message).toContain(
              "provider configuration did not become ready",
            )
          } else {
            expect(error).toBeInstanceOf(AgentBackendTimeoutError)
          }
          yield* Effect.promise(() => writeFile(join(directory, "retry"), ""))
          return yield* backend.inspect({
            cwd: directory,
            timeout: "3 seconds",
          })
        }).pipe(
          Effect.provide(
            Opencode.layer({
              binary,
              environment: { ...process.env, XDG_CONFIG_HOME: directory },
              dedicatedServer: {
                baseUrl: ownedUrl,
                password: "owned-password",
                headers: {},
                pid: process.pid,
                assertAvailable: () => undefined,
              },
            }).pipe(Layer.provide(BunServices.layer)),
          ),
        ),
      )
      expect(await Bun.file(join(directory, "observed")).text()).toBe(
        snapshots.map((snapshot) => `${JSON.stringify(snapshot)}\n`).join(""),
      )
      expect(await Bun.file(join(directory, "reads")).text()).toBe("4\n")
      expect(result.models).toEqual([
        { id: "p/other", name: "M", thinkingLevels: ["high"] },
      ])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("does not spawn OpenCode when the owned server is blocked", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opencode-owned-blocked-"))
    const binary = join(directory, "opencode")
    const invocation = join(directory, "args")
    try {
      await writeFile(
        binary,
        [
          "#!/bin/sh",
          `printf '%s\\n' "$*" > ${JSON.stringify(invocation)}`,
          "exit 1",
          "",
        ].join("\n"),
      )
      await chmod(binary, 0o700)
      const error = await Effect.runPromise(
        Effect.gen(function* () {
          const backend = yield* AgentBackend
          return yield* backend.inspect({
            cwd: directory,
            timeout: "2 seconds",
          })
        }).pipe(
          Effect.provide(
            Opencode.layer({
              binary,
              keymaxxerMcpUrl: "http://127.0.0.1:6057/cap/mcp",
              openCodeBlockedReason:
                "Keymaxxer is enabled, but the harness-owned OpenCode server did not become ready.",
            }).pipe(Layer.provide(BunServices.layer)),
          ),
          Effect.flip,
        ),
      )
      expect(error).toBeInstanceOf(AgentBackendConfigError)
      expect(error).toMatchObject({
        message:
          "Keymaxxer is enabled, but the harness-owned OpenCode server did not become ready.",
      })
      expect(await Bun.file(invocation).exists()).toBe(false)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})

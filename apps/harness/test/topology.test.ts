import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { createServer } from "vite"
import { describe, expect, test } from "bun:test"

type Target = {
  continuous?: boolean
  dependsOn?: unknown[]
  options?: { command?: string; env?: Record<string, string> }
}

const readJson = async <A>(relativePath: string): Promise<A> =>
  JSON.parse(
    await readFile(new URL(relativePath, import.meta.url), "utf8"),
  ) as A

describe("single application server topology", () => {
  test("dev setup and Vite receive the same SQLite override across directories", async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "rfa-dev-db-")))
    try {
      const app = join(cwd, "apps/harness")
      await mkdir(join(app, "src/server"), { recursive: true })
      await mkdir(join(app, "node_modules/vite/bin"), { recursive: true })
      const printPath = "console.log(process.env.SQLITE_DATABASE_PATH)"
      await writeFile(join(cwd, "nx.js"), printPath)
      await writeFile(join(app, "src/server/preflight.ts"), "")
      await writeFile(join(app, "node_modules/vite/bin/vite.js"), printPath)
      const launcher = fileURLToPath(
        new URL("../src/server/run-dev.ts", import.meta.url),
      )
      for (const [input, expected] of [
        ["tmp/test.db", join(cwd, "tmp/test.db")],
        ["file:./tmp/test.db", join(cwd, "tmp/test.db")],
        ["file:///tmp/example.db", "/tmp/example.db"],
        [":memory:", ":memory:"],
        ["file::memory:", ":memory:"],
      ] as const) {
        const result = Bun.spawnSync(
          [
            process.execPath,
            "--conditions",
            "@ready-for-agent/source",
            launcher,
            "--prepare",
          ],
          { cwd, env: { ...process.env, SQLITE_DATABASE_PATH: input } },
        )
        expect(result.exitCode, result.stderr.toString()).toBe(0)
        expect(result.stdout.toString().trim().split("\n")).toEqual([
          expected,
          expected,
        ])
      }
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  test("the dev launcher forwards --experimental to Vite and preserves CLI-provided settings", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "rfa-dev-experimental-"))
    try {
      await mkdir(join(cwd, "src/server"), { recursive: true })
      await mkdir(join(cwd, "node_modules/vite/bin"), { recursive: true })
      await writeFile(join(cwd, "src/server/preflight.ts"), "")
      await writeFile(
        join(cwd, "node_modules/vite/bin/vite.js"),
        'console.log(process.env.READY_FOR_AGENT_EXPERIMENTAL ?? "unset")',
      )
      const launcher = fileURLToPath(
        new URL("../src/server/run-dev.ts", import.meta.url),
      )
      const env = { ...process.env }
      delete env.READY_FOR_AGENT_EXPERIMENTAL
      const launch = (args: string[], overrides: NodeJS.ProcessEnv = {}) => {
        const result = Bun.spawnSync(
          [
            process.execPath,
            "--conditions",
            "@ready-for-agent/source",
            launcher,
            ...args,
          ],
          {
            cwd,
            env: { ...env, ...overrides },
          },
        )
        expect(result.exitCode, result.stderr.toString()).toBe(0)
        return result.stdout.toString().trim()
      }
      expect(launch(["--allowed-hosts", ".ts.net", "--experimental"])).toBe("1")
      expect(launch([])).toBe("unset")
      expect(launch([], { READY_FOR_AGENT_EXPERIMENTAL: "1" })).toBe("1")
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  test("the Bun dev command and interactive Nx target share the same setup", async () => {
    const { scripts } = await readJson<{ scripts: Record<string, string> }>(
      "../../../package.json",
    )
    const { targets } = await readJson<{ targets: Record<string, Target> }>(
      "../project.json",
    )
    expect(scripts.dev).toContain("src/server/run-dev.ts --prepare")
    expect(targets.dev?.dependsOn).toEqual(["prepare-dev"])
    expect(targets["prepare-dev"]?.dependsOn).toEqual(targets.smoke?.dependsOn)
  })

  test("harness:dev and start run the Harness without another process around it", async () => {
    const harness = await readJson<{ targets: Record<string, Target> }>(
      "../project.json",
    )
    const { dev, start } = harness.targets

    // Leaf must be run-dev (not bash -c): nx forwardAllArgs appends the
    // operator's flags, which must reach run-dev as process.argv.
    expect(dev?.options?.command).toMatch(
      /bun --conditions @ready-for-agent\/source src\/server\/run-dev\.ts\s*$/,
    )
    expect(dev?.options?.command).not.toContain("bash -c")
    expect(dev?.options?.command).toContain("export SQLITE_DATABASE_PATH")
    expect(start?.options?.command).toContain("server.ts")
    expect(start?.dependsOn).toEqual(["build"])
  })

  test("harness:smoke boots the Bun-vite dev path and generates GraphQL deps", async () => {
    const harness = await readJson<{ targets: Record<string, Target> }>(
      "../project.json",
    )

    expect(harness.targets.smoke?.dependsOn).toContain("db:migrate")
    expect(harness.targets.smoke?.dependsOn).toContainEqual({
      projects: ["graphql-client", "github-service", "graphql-schema"],
      target: "generate",
    })
    expect(harness.targets.smoke?.options?.command).toContain("dev-smoke.ts")
    expect(harness.targets.smoke?.options?.command).not.toContain(
      "node_modules/vite/bin/vite.js",
    )

    const smokeScript = await readFile(
      new URL("../scripts/dev-smoke.ts", import.meta.url),
      "utf8",
    )
    expect(smokeScript).toContain(
      "bun --conditions @ready-for-agent/source ./node_modules/vite/bin/vite.js",
    )
    expect(smokeScript).toContain("{ health }")
    expect(smokeScript).toContain("pageerror")
    expect(smokeScript).toContain("tanstack-start-dev-client-entry")
    expect(smokeScript).toContain("/?theme=light")
    const healthPoll = await readFile(
      new URL("../scripts/dev-smoke-health.ts", import.meta.url),
      "utf8",
    )
    expect(healthPoll).toContain("AbortSignal.timeout")
    expect(smokeScript).toContain("GRAPHQL_HEALTH_TIMEOUT_MS")
  })

  test("each live e2e target selects its own scenarios", async () => {
    const { targets } = await readJson<{ targets: Record<string, Target> }>(
      "../project.json",
    )

    expect(targets.e2e?.options?.command).toContain(
      "--grep-invert '@no-backend|@fake-github'",
    )
    expect(targets["e2e-live-forge"]?.options?.command).toContain(
      "--grep @live-forge",
    )
    expect(targets["e2e-ui-history"]?.options?.command).toContain(
      "--grep @ui-history",
    )
    expect(
      targets["e2e-ui-history"]?.options?.env?.E2E_AGENT_BACKEND_MODE,
    ).toBeUndefined()
    expect(targets["e2e-no-backend"]?.options?.command).toContain(
      "--grep @no-backend",
    )
    expect(
      targets["e2e-no-backend"]?.options?.env?.E2E_AGENT_BACKEND_MODE,
    ).toBe("no-opencode")
  })

  test("uses TanStack Start SPA mode without the old API proxy", async () => {
    const viteConfig = await readFile(
      new URL("../vite.config.ts", import.meta.url),
      "utf8",
    )

    expect(viteConfig).toContain("tanstackStart")
    expect(viteConfig).toContain("enabled: true")
    expect(viteConfig).not.toContain("3001")
    expect(viteConfig).not.toContain("proxy")
  })

  test("resolves workspace source exports during SSR", async () => {
    const server = await createServer({
      configFile: new URL("../vite.config.ts", import.meta.url).pathname,
      server: { middlewareMode: true },
    })

    try {
      const resolved = await server.pluginContainer.resolveId(
        "@ready-for-agent/issue-reconciler",
        new URL("../src/server/application.server.ts", import.meta.url)
          .pathname,
        { ssr: true },
      )

      expect(resolved?.id).toEndWith("/packages/issue-reconciler/src/index.ts")
    } finally {
      await server.close()
    }
  })

  test("does not load the Bun platform barrel during Node SSR", async () => {
    const applicationServer = await readFile(
      new URL("../src/server/application.server.ts", import.meta.url),
      "utf8",
    )

    expect(applicationServer).not.toContain('from "@effect/platform-bun"')
  })

  test("installs the undici stream guard only in Node development", async () => {
    const serverEntry = await readFile(
      new URL("../src/server.ts", import.meta.url),
      "utf8",
    )

    expect(serverEntry).toContain("import.meta.env.DEV")
    expect(serverEntry).toContain('typeof Bun === "undefined"')
  })

  test("does not start the long-lived worker during preflight", async () => {
    const preflight = await readFile(
      new URL("../src/server/preflight.ts", import.meta.url),
      "utf8",
    )

    expect(preflight).toContain("startWorker: false")
  })
})

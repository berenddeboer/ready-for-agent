import { spawnSync } from "node:child_process"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "bun:test"

const workspaceRoot = join(import.meta.dir, "..")

const readWorkspace = (relativePath: string): string =>
  readFileSync(join(workspaceRoot, relativePath), "utf8")

const quotedAssignment = (source: string, key: string): string | undefined =>
  source.match(new RegExp(`^${key}\\s*=\\s*"([^"]+)"`, "m"))?.[1]

const tomlTable = (source: string, heading: string): string | undefined => {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const start = source.search(new RegExp(`^\\[${escaped}\\]\\s*$`, "m"))
  if (start < 0) {
    return undefined
  }
  const afterHeading = source.indexOf("\n", start)
  const rest = afterHeading < 0 ? "" : source.slice(afterHeading + 1)
  const end = rest.search(/^\[[^\]]+\]\s*$/m)
  return end < 0 ? rest : rest.slice(0, end)
}

const githubYamlFiles = (): readonly string[] => {
  const files: string[] = []
  const visit = (relativeDir: string) => {
    for (const entry of readdirSync(join(workspaceRoot, relativeDir), {
      withFileTypes: true,
    })) {
      const relativePath = `${relativeDir}/${entry.name}`
      if (entry.isDirectory()) {
        visit(relativePath)
        continue
      }
      if (entry.name.endsWith(".yml") || entry.name.endsWith(".yaml")) {
        files.push(relativePath)
      }
    }
  }
  visit(".github")
  return files
}

describe("contributor environment pins", () => {
  const miseToml = readWorkspace("mise.toml")
  const hkPkl = readWorkspace("hk.pkl")

  it("declares concrete Bun, hk, Usage, and arbitre pins in mise.toml without machine-global bootstrap packages", () => {
    const bunVersion = quotedAssignment(miseToml, "bun")
    expect(bunVersion).toMatch(/^\d+\.\d+\.\d+$/)
    expect(quotedAssignment(miseToml, "min_version")).toBe("2026.7.0")
    expect(quotedAssignment(miseToml, "hk")).toMatch(/^\d+\.\d+\.\d+$/)
    expect(quotedAssignment(miseToml, "usage")).toBe("5.1.0")
    expect(quotedAssignment(miseToml, "arbitre")).toBe("3.1.0")
    expect(miseToml).not.toContain("[bootstrap.packages]")
  })

  it("uses the mise.toml Bun pin in the MicroVM worker image", () => {
    const bunVersion = quotedAssignment(miseToml, "bun")
    expect(readWorkspace("scripts/microvm/Dockerfile")).toContain(
      `github.com/oven-sh/bun/releases/download/bun-v${bunVersion}/`,
    )
  })

  it("keeps the hk pin aligned with the hk.pkl package URL", () => {
    const hkVersion = quotedAssignment(miseToml, "hk")
    expect(hkVersion).toBeDefined()
    expect(hkPkl).toContain(
      `package://github.com/jdx/hk/releases/download/v${hkVersion}/hk@${hkVersion}`,
    )
  })

  it("re-applies the nested TypeScript shim after the lockfile-only hook step", () => {
    expect(hkPkl).toContain("scripts/fix-bun-typescript-for-nx.mjs")
    expect(hkPkl).toContain("export NX_DAEMON=false")
  })

  it("declares bootstrap as bun install and setup-e2e as Harness Playwright browsers", () => {
    const bootstrap = tomlTable(miseToml, "tasks.bootstrap")
    expect(bootstrap).toBeDefined()
    expect(quotedAssignment(bootstrap!, "run")).toBe("bun install")

    const setupE2e = tomlTable(miseToml, "tasks.setup-e2e")
    expect(setupE2e).toBeDefined()
    expect(quotedAssignment(setupE2e!, "run")).toBe(
      "bunx playwright install --with-deps chromium firefox",
    )
    expect(quotedAssignment(setupE2e!, "dir")).toContain("apps/harness")
  })

  it("uses the mise.toml Bun pin in every GitHub Actions Bun setup", () => {
    const setupBunBlocks: string[] = []
    for (const relativePath of githubYamlFiles()) {
      const contents = readWorkspace(relativePath)
      expect(contents, relativePath).not.toContain("oven-sh/setup-bun@")
      expect(contents, relativePath).not.toContain("bun-version:")

      const uses = contents.matchAll(
        /uses:\s*jdx\/mise-action@[^\n]+\n(?:[ \t]+[^\n]*\n)*/g,
      )
      for (const match of uses) {
        setupBunBlocks.push(`${relativePath}:\n${match[0]}`)
      }
    }

    expect(setupBunBlocks.length).toBeGreaterThan(0)
    for (const block of setupBunBlocks) {
      expect(block).toMatch(/mise-action@[a-f0-9]{40}\b/)
      expect(block).toMatch(/install_args: bun\s*$/m)
      expect(block).not.toMatch(/(?:tool_versions|mise_toml):/)
    }
  })

  it("installs the mise.toml Usage pin in quality-gate workflows", () => {
    const usageVersion = quotedAssignment(miseToml, "usage")
    expect(usageVersion).toBe("5.1.0")
    const wrapper = spawnSync(
      "bash",
      [join(workspaceRoot, "scripts", "run-pinned-usage.sh"), "--version"],
      { encoding: "utf8" },
    )
    expect(wrapper.status, wrapper.stderr).toBe(0)
    expect(wrapper.stdout.trim()).toBe(`usage-cli ${usageVersion}`)

    const qualityGateFiles = [
      ".github/workflows/pr.yml",
      ".github/workflows/ci-cd.yml",
    ] as const
    for (const relativePath of qualityGateFiles) {
      const contents = readWorkspace(relativePath)
      expect(contents, relativePath).toContain("Install Usage CLI")
      expect(contents, relativePath).toContain(
        'sed -n \'s/^usage = "\\([^"]*\\)"/\\1/p\' mise.toml',
      )
      expect(contents, relativePath).toContain("jdx/usage/releases/download/v")
      expect(contents, relativePath).toContain(
        "usage-x86_64-unknown-linux-musl.tar.gz",
      )
      expect(contents, relativePath).not.toMatch(/usage-cli@latest/i)
      expect(contents, relativePath).not.toMatch(/VERSION=5\.1\.0/)
    }
  })

  it("invokes check-usage from PR and main quality-gate commands", () => {
    const pr = readWorkspace(".github/workflows/pr.yml")
    const cicd = readWorkspace(".github/workflows/ci-cd.yml")
    expect(pr).toMatch(
      /bun nx affected -t lint knip test typecheck check-usage/,
    )
    expect(cicd).toMatch(
      /bun nx affected -t lint knip test typecheck check-usage/,
    )
    expect(cicd).toMatch(
      /bun nx run-many -t lint knip test typecheck check-usage/,
    )
  })

  it("installs the mise.toml arbitre pin in PR and main workflows", () => {
    const arbitreVersion = quotedAssignment(miseToml, "arbitre")
    expect(arbitreVersion).toBe("3.1.0")

    const workflowFiles = [
      ".github/workflows/pr.yml",
      ".github/workflows/ci-cd.yml",
    ] as const
    for (const relativePath of workflowFiles) {
      const contents = readWorkspace(relativePath)
      expect(contents, relativePath).toContain("name: Install pinned arbitre")
      expect(contents, relativePath).toContain(
        'sed -n \'s/^arbitre = "\\([^"]*\\)"/\\1/p\' mise.toml',
      )
      expect(contents, relativePath).toContain(
        "gh release download --repo jdx/arbitre",
      )
      expect(contents, relativePath).toContain(
        `archive="arbitre_\${VERSION}_linux_amd64.tar.gz"`,
      )
      expect(contents, relativePath).toContain(
        `checksums="arbitre_\${VERSION}_checksums.txt"`,
      )
      expect(contents, relativePath).toContain(
        "sha256sum --check --ignore-missing",
      )
      expect(contents, relativePath).toContain(
        "gh attestation verify --repo jdx/arbitre",
      )
      expect(contents, relativePath).toContain("arbitre --format github")
      expect(contents, relativePath).not.toMatch(/arbitre@latest/i)
      expect(contents, relativePath).toContain(
        "name: Verify GitHub Action pins",
      )

      const jobStart = contents.indexOf("\n  jactionlint:")
      expect(jobStart, relativePath).toBeGreaterThan(0)
      const job = contents.slice(jobStart)
      const nextJob = job.indexOf("\n  quality-gates:")
      expect(nextJob, relativePath).toBeGreaterThan(0)
      const arbitreJob = job.slice(0, nextJob)
      expect(arbitreJob, relativePath).not.toMatch(/\bVERSION=["']?\d/)
      expect(arbitreJob, relativePath).not.toContain("nx affected")
      expect(arbitreJob, relativePath).not.toContain("paths:")
    }

    const pr = readWorkspace(".github/workflows/pr.yml")
    const cicd = readWorkspace(".github/workflows/ci-cd.yml")
    expect(pr).toMatch(/^on:\n {2}pull_request:\n/m)
    expect(pr).not.toMatch(/pull_request:\s*\n\s+paths:/)
    expect(cicd).toMatch(/branches:\s*\n\s+- main/)
    expect(cicd).not.toMatch(/push:\s*\n\s+paths:/)
    expect(cicd).toContain(
      "needs: [quality-gates, harness, packed-install, pinact, jactionlint, opencode-cli-contract]",
    )
  })

  it("installs Usage only in quality-gate jobs that run Usage-dependent targets", () => {
    const pr = readWorkspace(".github/workflows/pr.yml")
    const cicd = readWorkspace(".github/workflows/ci-cd.yml")
    const overnight = readWorkspace(
      ".github/workflows/overnight-install-smoke.yml",
    )

    expect(pr.match(/name: Install Usage CLI/g)?.length).toBe(1)
    expect(cicd.match(/name: Install Usage CLI/g)?.length).toBe(1)
    expect(overnight).not.toContain("Install Usage CLI")
    expect(overnight).not.toContain("jdx/usage/releases")

    const packedInstallJob = cicd.slice(cicd.indexOf("packed-install:"))
    expect(packedInstallJob).toContain("packed-install-smoke")
    expect(packedInstallJob).not.toContain("Install Usage CLI")
    expect(packedInstallJob).not.toContain("jdx/usage/releases")
  })
})

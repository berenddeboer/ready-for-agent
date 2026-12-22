import { spawnSync } from "node:child_process"
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { describe, expect, it } from "bun:test"

/**
 * Repository rules that used to be prose in AGENTS.md. Any file can be cited,
 * so every file is an input: this is a project of its own, without dependents,
 * to keep that from marking other projects as affected. It is never cached,
 * because Nx does not hash links to directories.
 */

const root = join(import.meta.dir, "../..")
const read = (path: string): string => readFileSync(join(root, path), "utf8")

const trackedFiles = (): readonly string[] => {
  const result = spawnSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard"],
    { cwd: root, encoding: "utf8" },
  )
  expect(result.status, result.stderr).toBe(0)
  return result.stdout
    .split("\n")
    .filter((path) => existsSync(join(root, path)))
}

/** Generated files are cited before they are built. */
const isGitIgnored = (path: string): boolean =>
  spawnSync("git", ["check-ignore", "-q", path], { cwd: root }).status === 0

const directories = (path: string): readonly string[] =>
  existsSync(join(root, path)) ? readdirSync(join(root, path)).sort() : []

const captures = (markdown: string, pattern: RegExp): readonly string[] =>
  [...markdown.matchAll(pattern)].flatMap((match) => match[1] ?? [])

/** Local paths an instruction file sends its reader to, by link or by name. */
const citedPaths = (markdown: string) => ({
  links: captures(markdown, /\]\((?!https?:|#|mailto:)([^)#\s]+)/g),
  named: captures(
    markdown,
    /`((?:apps|docs|ontology|packages|scripts|\.agents|\.opencode)\/[\w./-]+\.[a-z]{2,5})`/g,
  ),
})

/** Links resolve from the citing file. Names may also start at the root. */
const missingPaths = (path: string, markdown: string): readonly string[] => {
  const { links, named } = citedPaths(markdown)
  const besideFile = (cited: string) =>
    existsSync(join(root, dirname(path), cited))
  return [
    ...links.filter((cited) => !besideFile(cited)),
    ...named.filter(
      (cited) =>
        !besideFile(cited) &&
        !existsSync(join(root, cited)) &&
        !isGitIgnored(cited),
    ),
  ]
}

describe("Nx configuration", () => {
  it("lives in project.json, never under an nx key in package.json", () => {
    const misplaced = trackedFiles()
      .filter((path) => /(^|\/)package\.json$/.test(path))
      .filter((path) => "nx" in JSON.parse(read(path)))
    expect(
      misplaced,
      "Move `nx` settings to project.json in the same directory",
    ).toEqual([])
  })
})

describe("agent skills", () => {
  const skills = directories(".agents/skills")

  it("links every .agents/skills directory for Claude Code", () => {
    const linked = directories(".claude/skills")
    expect(
      skills.filter((name) => !linked.includes(name)),
      "For each skill: ln -s ../../.agents/skills/<name> .claude/skills/<name>",
    ).toEqual([])
    for (const name of linked) {
      const link = join(root, ".claude/skills", name)
      expect(lstatSync(link).isSymbolicLink(), name).toBe(true)
      expect(readlinkSync(link)).toBe(`../../.agents/skills/${name}`)
      expect(existsSync(link), `${name} is a dangling link`).toBe(true)
    }
  })

  it("names each skill after its directory", () => {
    for (const name of skills) {
      const skill = read(`.agents/skills/${name}/SKILL.md`)
      expect(skill.match(/^name: (.+)$/m)?.[1]).toBe(name)
    }
  })
})

describe("agent instructions", () => {
  it("finds linked and named paths", () => {
    expect(
      citedPaths(
        "[a](docs/a.md#x) [b](https://b.example) `docs/b.md` `bun test` `docs/<x>.md`",
      ),
    ).toEqual({ links: ["docs/a.md"], named: ["docs/b.md"] })
  })

  it("resolves links from the citing file, and names from the root too", () => {
    expect(
      missingPaths("docs/adr/x.md", "[a](docs/kanban.md) `docs/kanban.md`"),
    ).toEqual(["docs/kanban.md"])
  })

  it("only sends readers to files that exist", () => {
    const missing = trackedFiles()
      .filter(
        (path) =>
          /(^|\/)(AGENTS|CLAUDE)\.md$/.test(path) ||
          /^\.agents\/skills\/.+\.md$/.test(path) ||
          /^docs\/(adr\/)?[^/]+\.md$/.test(path) ||
          /^(CONTRIBUTING|README|ontology\/README)\.md$/.test(path),
      )
      .flatMap((path) =>
        missingPaths(path, read(path)).map((cited) => `${path} -> ${cited}`),
      )
    expect(missing).toEqual([])
  })
})

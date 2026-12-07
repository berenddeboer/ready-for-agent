import { readFileSync } from "node:fs"
import { join } from "node:path"
import { renderToStaticMarkup } from "react-dom/server"
import type { CiGateStoryInput } from "../src/ci-gate-status-story.js"
import {
  CI_GATE_AUTOMATIC_REPAIR_DISABLED_HINT,
  CI_GATE_AUTOMATIC_REPAIR_HINT,
  CI_GATE_AUTOMATIC_REPAIR_LABEL,
  CI_GATE_DEFINITIONS_LOADING_LABEL,
  CI_GATE_EMPTY_SELECTION_HINT,
  CI_GATE_ON_CLOSE_HEADING,
  RepositorySettingsCiGateSection,
  ciGateCatalogViewFromQuery,
} from "../src/repository-settings-ci-gate.js"
import { describe, expect, test } from "bun:test"

const indexSource = () =>
  readFileSync(join(import.meta.dir, "../src/home-page-content.tsx"), "utf8")

const repositoriesQuerySource = () =>
  readFileSync(join(import.meta.dir, "../src/repositories-query.ts"), "utf8")

const sliceBetween = (source: string, start: string, end: string): string => {
  const from = source.indexOf(start)
  if (from < 0) {
    throw new Error(`Start marker not found: ${start}`)
  }
  const to = source.indexOf(end, from)
  if (to < 0) {
    throw new Error(`End marker not found after ${start}: ${end}`)
  }
  return source.slice(from, to)
}

const dialogSectionHeadingIds = (dialog: string): string[] => {
  const matches = dialog.matchAll(
    /id=\{`repo-sec-([a-z-]+)-\$\{repository\.id\}`\}/g,
  )
  return [...matches].map((match) => match[1] ?? "")
}

const ciDefinition = {
  identity: "ci.yml",
  displayLabel: "Ready for Agent CI",
  diagnosticMetadata: "GitHub workflow",
}

const lintDefinition = {
  identity: "lint.yml",
  displayLabel: "Lint",
  diagnosticMetadata: null,
}

const DISABLED_GATE_SENTENCE =
  "No CI Gate Definitions selected — Repository CI Gate is disabled."

const openStory = {
  status: "OPEN",
  observedAt: null,
  defaultBranch: null,
  diagnostic: null,
  definitions: [],
  activeIncident: null,
  incidentHistory: [],
  activeRepair: null,
  canStartCiRepair: false,
} satisfies CiGateStoryInput

const renderSection = (
  overrides: Partial<
    Parameters<typeof RepositorySettingsCiGateSection>[0]
  > = {},
) =>
  renderToStaticMarkup(
    <RepositorySettingsCiGateSection
      repositoryId="repo-1"
      catalog={{ kind: "pending" }}
      selectedIdentities={[]}
      onSelectedIdentitiesChange={() => {}}
      story={openStory}
      automaticCiRepair={null}
      {...overrides}
    />,
  )

const inputTag = (html: string, testId: string): string => {
  const match = html.match(
    new RegExp(`<input\\b[^>]*data-testid="${testId}"[^>]*>`),
  )
  if (match === null || match[0] === undefined) {
    throw new Error(`Missing input ${testId} in ${html}`)
  }
  return match[0]
}

/** Boolean attribute, ignoring Tailwind variants such as `disabled:opacity-60`. */
const hasBooleanAttr = (tag: string, name: string): boolean =>
  new RegExp(`\\s${name}(?:="[^"]*"|\\s|>)`).test(tag)

describe("Repository settings CI Gate Definitions", () => {
  test("CI Gate is the last settings section, directly below Models", () => {
    const dialog = sliceBetween(
      indexSource(),
      "ref={settingsDialogRef}",
      "</dialog>",
    )
    expect(dialogSectionHeadingIds(dialog)).toEqual([
      "identity",
      "tracker",
      "options",
      "agent",
      "models",
    ])
    const modelsHeading = dialog.indexOf("repo-sec-models-")
    const ciGateSection = dialog.indexOf("<RepositorySettingsCiGateSection")
    const footer = dialog.indexOf("ui.dialogFooter")
    expect(modelsHeading).toBeGreaterThan(-1)
    expect(ciGateSection).toBeGreaterThan(modelsHeading)
    expect(ciGateSection).toBeGreaterThan(-1)
    expect(footer).toBeGreaterThan(ciGateSection)
  })

  test("catalog discovery uses a local pending query, not the Repos Suspense boundary", () => {
    const source = indexSource()
    expect(source).toContain("createHarnessGraphqlClient({ batch: false })")
    expect(source).toMatch(
      /ciGateCatalogQuery[\s\S]*graphqlUnbatched\.query\(\{[\s\S]*ciGateCatalog:/,
    )
    expect(source).toContain(
      "useQuery({\n    ...ciGateCatalogQuery(repository.id)",
    )
    expect(source).not.toContain(
      "useSuspenseQuery({\n    ...ciGateCatalogQuery",
    )
    expect(source).toContain("ciGateCatalog.isPending")
    expect(source).not.toContain("ciGateCatalog.isFetching")
    const dialog = sliceBetween(source, "ref={settingsDialogRef}", "</dialog>")
    expect(dialog).not.toContain("<Suspense")
  })

  test("loads the live catalog and covers selection states in settings", () => {
    const source = indexSource()
    expect(source).toContain("RepositorySettingsCiGateSection")
    expect(source).toContain("selectedCiGateDefinitionIdentities")
    expect(source).toContain("ciGateCatalogViewFromQuery")
    expect(source).toMatch(
      /updateSettings\.mutate\(\{[\s\S]*selectedCiGateDefinitionIdentities: \[\.\.\.selectedCiGateIdentities\]/,
    )
    expect(source).toContain("setSelectedCiGateIdentities")
    expect(source).toContain("repository.selectedCiGateDefinitions.map(")
  })

  test("shows persisted selections and empty default on the Repository card", () => {
    const source = indexSource()
    expect(source).toMatch(/<dt(?:\s[^>]*)?>CI Gate<\/dt>/)
    expect(source).toContain("<RepositoryCiGateCardDetails")
    expect(source).toContain("ciGate={repository.ciGate}")
    expect(source).toContain("story={repository.ciGate}")
    const card = readFileSync(
      join(import.meta.dir, "../src/repository-ci-gate-card.tsx"),
      "utf8",
    )
    expect(card).toContain('ciGate.status === "DISABLED"')
    const story = readFileSync(
      join(import.meta.dir, "../src/ci-gate-status-story-view.tsx"),
      "utf8",
    )
    expect(story).toContain("Last checked")
    expect(story).toContain("Current incident")
    expect(story).toContain("Incident opened:")
    expect(story).toContain("Resolved incidents from the last 7 days")
    expect(story).not.toContain("Active incident")
    expect(story).not.toContain("Last resolved")
  })

  test("repositories query asks for selected CI Gate Definitions and gate projection", () => {
    const source = repositoriesQuerySource()
    expect(source).toContain("selectedCiGateDefinitions")
    expect(source).toContain("displayLabel: true")
    expect(source).toContain("diagnosticMetadata: true")
    expect(source).toContain("ciGate:")
    expect(source).toContain("activeIncident:")
    expect(source).toContain("incidentHistory:")
    expect(source).toContain("activeRepair:")
    expect(source).toContain("failingRun:")
    expect(source).toContain("htmlUrl: true")
  })
})

describe("Repository settings CI Gate catalog presentation", () => {
  test("pending discovery is a local loading indication, not an empty catalog", () => {
    const html = renderSection({
      catalog: { kind: "pending" },
      selectedIdentities: [],
    })
    expect(html).toContain(CI_GATE_DEFINITIONS_LOADING_LABEL)
    expect(html).toContain("CI Gate")
    expect(html).not.toContain('name="selectedCiGateDefinitionIdentities"')
    expect(html).not.toContain("Ready for Agent CI")
    expect(html).toContain(CI_GATE_EMPTY_SELECTION_HINT)
    expect(html).not.toContain(DISABLED_GATE_SENTENCE)
  })

  test("pending discovery keeps saved selections instead of clearing them", () => {
    const html = renderSection({
      catalog: { kind: "pending" },
      selectedIdentities: [ciDefinition.identity],
    })
    expect(html).toContain(CI_GATE_DEFINITIONS_LOADING_LABEL)
    expect(html).toContain(CI_GATE_EMPTY_SELECTION_HINT)
    expect(html).not.toContain(DISABLED_GATE_SENTENCE)
  })

  test("resolved names replace the local loading indication", () => {
    const html = renderSection({
      catalog: {
        kind: "loaded",
        definitions: [ciDefinition, lintDefinition],
        unavailable: [],
      },
    })
    expect(html).not.toContain(CI_GATE_DEFINITIONS_LOADING_LABEL)
    expect(html).toContain("Ready for Agent CI")
    expect(html).toContain("Lint")
    expect(html).toContain('value="ci.yml"')
    expect(html).toContain('value="lint.yml"')
    expect(html).toContain("GitHub workflow")
  })

  test("fast catalog results render names without a loading hold", () => {
    const html = renderSection({
      catalog: {
        kind: "loaded",
        definitions: [ciDefinition],
        unavailable: [],
      },
    })
    expect(html).toContain("Ready for Agent CI")
    expect(html).not.toContain(CI_GATE_DEFINITIONS_LOADING_LABEL)
  })

  test("discovery failure keeps persisted selections and the error", () => {
    const html = renderSection({
      catalog: {
        kind: "error",
        message: "The live CI Gate catalog could not be loaded",
        persisted: [ciDefinition],
      },
      selectedIdentities: [ciDefinition.identity],
    })
    expect(html).toContain("The live CI Gate catalog could not be loaded")
    expect(html).toContain('role="alert"')
    expect(html).toContain("Ready for Agent CI")
    expect(html).toContain('value="ci.yml"')
    expect(html).toContain("checked")
    expect(html).not.toContain(CI_GATE_DEFINITIONS_LOADING_LABEL)
  })

  test("unavailable saved selections stay checked with Forge-neutral wording", () => {
    const html = renderSection({
      catalog: {
        kind: "loaded",
        definitions: [lintDefinition],
        unavailable: [ciDefinition],
      },
      selectedIdentities: [ciDefinition.identity],
    })
    expect(html).toContain("Ready for Agent CI (unavailable)")
    expect(html).toContain("Lint")
    expect(html).not.toContain("workflow file")
    expect(html).not.toContain("GitHub Actions")
  })

  test("status and incidents stay visible while the catalog is pending", () => {
    const html = renderSection({
      catalog: { kind: "pending" },
      story: {
        ...openStory,
        status: "CLOSED",
        defaultBranch: "trunk",
        incidentHistory: [
          {
            id: "cfi-resolved",
            openedAt: "2026-10-28T00:00:00.000Z",
            resolvedAt: "2026-10-29T18:00:00.000Z",
            summary: "CI Gate recovered: newer success on CI.",
            failedRuns: [],
          },
        ],
      },
      nowMs: Date.parse("2026-10-30T12:00:00.000Z"),
    })
    expect(html).toContain("CI Gate · Closed")
    expect(html).toContain("Waiting for a newer successful CI result on trunk.")
    expect(html).not.toContain("CI failed on trunk.")
    expect(html).not.toContain("Current incident")
    expect(html).not.toContain("Active incident")
    expect(html).toContain("Resolved incidents from the last 7 days")
    expect(html).toContain("CI Gate recovered: newer success on CI.")
    expect(html).not.toContain("Last resolved")
  })

  test("a disabled gate status line does not repeat the long sentence or a timestamp", () => {
    const html = renderSection({
      selectedIdentities: [],
      story: {
        ...openStory,
        status: "DISABLED",
        diagnostic: `${DISABLED_GATE_SENTENCE} Observed 2026-09-22T02:21:07.785Z on main`,
        observedAt: "2026-09-22T02:21:07.785Z",
        incidentHistory: [
          {
            id: "cfi-resolved",
            openedAt: "2026-09-21T00:00:00.000Z",
            resolvedAt: "2026-09-22T02:21:07.785Z",
            summary: "CI Gate recovered: CI Gate selection cleared.",
            failedRuns: [],
          },
        ],
      },
    })
    expect(html).toContain("Current status: CI disabled")
    expect(html).not.toContain(DISABLED_GATE_SENTENCE)
    expect(html).not.toContain("Observed")
    expect(html).not.toContain("2026-09-22T02:21:07.785Z")
    expect(html).not.toContain("Active incident")
    expect(html).not.toContain("Last resolved")
    expect(html).toContain(CI_GATE_EMPTY_SELECTION_HINT)
  })

  test("a failed start is visible inside the settings dialog", () => {
    const html = renderSection({
      story: {
        ...openStory,
        status: "CLOSED",
        defaultBranch: "trunk",
        canStartCiRepair: true,
      },
      onStartRepair: () => {},
      repairError:
        "Could not start CI Repair. Refresh the repository and try again.",
    })
    expect(html).toContain('role="alert"')
    expect(html).toContain(
      "Could not start CI Repair. Refresh the repository and try again.",
    )
  })

  test("an enabled gate keeps its current status while the selection draft is empty", () => {
    const html = renderSection({
      selectedIdentities: [],
      story: {
        ...openStory,
        status: "CLOSED",
        defaultBranch: "trunk",
      },
    })
    expect(html).toContain("CI Gate · Closed")
    expect(html).toContain("Waiting for a newer successful CI result on trunk.")
    expect(html).not.toContain("CI failed on trunk.")
    expect(html).not.toContain("Current status: CI disabled")
  })

  test("ciGateCatalogViewFromQuery keeps saved selections out of the pending view", () => {
    expect(
      ciGateCatalogViewFromQuery({
        pending: true,
        catalog: {
          error: null,
          definitions: [ciDefinition],
        },
        selectedIdentities: [ciDefinition.identity],
        savedDefinitions: [ciDefinition],
      }),
    ).toEqual({ kind: "pending" })
    expect(
      ciGateCatalogViewFromQuery({
        pending: false,
        catalog: {
          error: "The live CI Gate catalog could not be loaded",
          definitions: [],
        },
        selectedIdentities: [ciDefinition.identity],
        savedDefinitions: [ciDefinition],
      }),
    ).toEqual({
      kind: "error",
      message: "The live CI Gate catalog could not be loaded",
      persisted: [ciDefinition],
    })
    expect(
      ciGateCatalogViewFromQuery({
        pending: false,
        catalog: { error: null, definitions: [lintDefinition] },
        selectedIdentities: [ciDefinition.identity],
        savedDefinitions: [ciDefinition],
      }),
    ).toEqual({
      kind: "loaded",
      definitions: [lintDefinition],
      unavailable: [ciDefinition],
    })
  })

  test("shows GitHub authentication help in the dialog even with a cached catalog", () => {
    const message = "GitHub authentication failed — run gh auth login."
    const catalog = ciGateCatalogViewFromQuery({
      pending: false,
      queryError: Object.assign(new Error(message), {
        errors: [{ message, extensions: { code: "GITHUB_AUTH_FAILED" } }],
      }),
      catalog: { error: null, definitions: [ciDefinition] },
      selectedIdentities: [ciDefinition.identity],
      savedDefinitions: [ciDefinition],
    })

    expect(catalog).toEqual({
      kind: "error",
      message,
      persisted: [ciDefinition],
    })
    expect(renderSection({ catalog })).toContain(message)
  })
})

describe("Repository settings automatic CI repair in the CI Gate section", () => {
  const repair = { checked: false, onCheckedChange: () => {} }

  test("places the control below the definition list, not as another definition", () => {
    const html = renderSection({
      catalog: {
        kind: "loaded",
        definitions: [ciDefinition, lintDefinition],
        unavailable: [],
      },
      selectedIdentities: [ciDefinition.identity],
      automaticCiRepair: { ...repair, checked: true },
    })
    const definition = html.indexOf('name="selectedCiGateDefinitionIdentities"')
    const subsection = html.indexOf(CI_GATE_ON_CLOSE_HEADING)
    const repairInput = inputTag(html, "automatic-ci-repair")
    expect(definition).toBeGreaterThan(-1)
    expect(subsection).toBeGreaterThan(definition)
    expect(html.indexOf(CI_GATE_AUTOMATIC_REPAIR_LABEL)).toBeGreaterThan(
      subsection,
    )
    expect(repairInput).toContain('name="automaticCiRepair"')
    expect(repairInput).not.toContain("selectedCiGateDefinitionIdentities")
    expect(hasBooleanAttr(repairInput, "disabled")).toBe(false)
    expect(hasBooleanAttr(repairInput, "checked")).toBe(true)
    expect(html).toContain('<h4 id="repo-ci-gate-on-close-repo-1"')
    expect(html).toContain(CI_GATE_AUTOMATIC_REPAIR_HINT)
    expect(html).not.toContain(CI_GATE_AUTOMATIC_REPAIR_DISABLED_HINT)
  })

  test("disables the control and explains why when no definition is selected", () => {
    const html = renderSection({
      catalog: {
        kind: "loaded",
        definitions: [ciDefinition],
        unavailable: [],
      },
      selectedIdentities: [],
      automaticCiRepair: { ...repair, checked: true },
    })
    const repairInput = inputTag(html, "automatic-ci-repair")
    expect(hasBooleanAttr(repairInput, "disabled")).toBe(true)
    expect(hasBooleanAttr(repairInput, "checked")).toBe(true)
    expect(html).toContain(CI_GATE_AUTOMATIC_REPAIR_DISABLED_HINT)
    expect(html).not.toContain(CI_GATE_AUTOMATIC_REPAIR_HINT)
    expect(html).toContain(CI_GATE_ON_CLOSE_HEADING)
  })

  test("keeps a saved selection enabled while the catalog is still loading", () => {
    const html = renderSection({
      catalog: { kind: "pending" },
      selectedIdentities: [ciDefinition.identity],
      automaticCiRepair: repair,
    })
    const repairInput = inputTag(html, "automatic-ci-repair")
    expect(hasBooleanAttr(repairInput, "disabled")).toBe(false)
    expect(hasBooleanAttr(repairInput, "checked")).toBe(false)
    expect(html).toContain(CI_GATE_AUTOMATIC_REPAIR_HINT)
    expect(html).toContain(CI_GATE_DEFINITIONS_LOADING_LABEL)
  })

  test("hides the control when the Repository cannot offer it", () => {
    const html = renderSection({
      catalog: {
        kind: "loaded",
        definitions: [ciDefinition],
        unavailable: [],
      },
      selectedIdentities: [ciDefinition.identity],
      automaticCiRepair: null,
    })
    expect(html).not.toContain(CI_GATE_ON_CLOSE_HEADING)
    expect(html).not.toContain("automatic-ci-repair")
    expect(html).not.toContain(CI_GATE_AUTOMATIC_REPAIR_LABEL)
  })
})

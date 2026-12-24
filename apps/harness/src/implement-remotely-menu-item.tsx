import { useQuery } from "@tanstack/react-query"
import { useId } from "react"
import { createHarnessGraphqlClient } from "./harness-graphql.js"
import { ui } from "./ui.js"

// Unbatched: the Harness fetches the default branch before it answers. The
// time limit keeps an unresponsive Git remote from holding the check open.
const graphql = createHarnessGraphqlClient({ batch: false, timeoutMs: 30_000 })

const remoteExecutionProblemQuery = (repositoryId: string) => ({
  networkMode: "always" as const,
  retry: false,
  // Reuse a ready answer briefly, but always recheck a problem the operator
  // may have fixed since.
  staleTime: ({ state }: { state: { data: string | null | undefined } }) =>
    state.data === null ? 30_000 : 0,
  queryKey: ["remoteExecutionProblem", repositoryId] as const,
  queryFn: async (): Promise<string | null> => {
    const result = await graphql.query({
      remoteExecutionProblem: { __args: { repositoryId } },
    })
    return result.remoteExecutionProblem ?? null
  },
})

/** Mounted with the open menu, so the Repository is checked only on demand. */
export function ImplementRemotelyMenuItem({
  repositoryId,
  pending,
  onSelect,
}: {
  readonly repositoryId: string
  readonly pending: boolean
  readonly onSelect: () => void
}) {
  const reasonId = useId()
  const problem = useQuery(remoteExecutionProblemQuery(repositoryId))
  const blockedReason = problem.isFetching
    ? "Checking the repository..."
    : problem.isError
      ? "Could not check the repository. Reopen the menu to try again."
      : (problem.data ?? null)
  return (
    <>
      <button
        type="button"
        role="menuitem"
        className={ui.menuItem}
        aria-describedby={blockedReason === null ? undefined : reasonId}
        disabled={pending || blockedReason !== null}
        onClick={onSelect}
      >
        Implement remotely
      </button>
      {blockedReason !== null && (
        <p
          id={reasonId}
          className="m-0 w-52 px-3 pb-2 font-mono text-[0.68rem] text-ink-2"
        >
          {blockedReason}
        </p>
      )}
    </>
  )
}

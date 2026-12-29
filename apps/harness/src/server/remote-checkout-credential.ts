import { Effect } from "effect"

const logFailure = (details: Record<string, unknown>) =>
  Effect.runPromise(
    Effect.logWarning("Could not send the GitHub login to a MicroVM", details),
  )

/** The worker cannot receive a newer login; only another image can. */
export class WorkerImageOutdated extends Error {}

export const DEPLOY_WORKER_IMAGE =
  "Deploy the current worker image with `ready-for-agent sandbox deploy`, then Retry."

/**
 * Send the operator's GitHub token to the checkout service of one MicroVM.
 * The token is only ever the body of this HTTPS request: errors and logs hold
 * at most the HTTP status.
 */
export async function sendCheckoutCredential({
  token,
  url,
  headers,
  signal,
  fetch: send = fetch,
}: {
  token: string
  url: string
  headers: Record<string, string>
  signal?: AbortSignal
  fetch?: (url: string, init: RequestInit) => Promise<Response>
}) {
  if (new URL(url).protocol !== "https:")
    throw new Error("The GitHub login is only sent to a MicroVM over HTTPS.")
  const timeout = AbortSignal.timeout(15_000)
  const response = await send(url, {
    method: "POST",
    headers,
    body: token,
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }).catch(async () => {
    signal?.throwIfAborted()
    await logFailure({ reason: timeout.aborted ? "timeout" : "connection" })
    throw new Error("Could not send your GitHub login to the MicroVM.")
  })
  const { status } = response
  await response.body?.cancel()
  if (status === 202) return
  await logFailure({ httpStatus: status })
  if (status === 409)
    throw new WorkerImageOutdated(
      `The MicroVM runs an earlier worker image that cannot receive your current GitHub login. ${DEPLOY_WORKER_IMAGE}`,
    )
  if (status === 422)
    throw new Error(
      "The GitHub CLI login is not a valid GitHub token. Check it with `gh auth status`.",
    )
  if (status === 403)
    throw new Error("AWS rejected MicroVM ingress authentication.")
  throw new Error("The MicroVM did not accept your GitHub login.")
}

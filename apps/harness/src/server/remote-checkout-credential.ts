import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Schema } from "effect"
import {
  type KeymaxxerServiceShape,
  SecretName,
} from "@ready-for-agent/keymaxxer-service"

const logFailure = (details: Record<string, unknown>) =>
  Effect.logWarning(
    "Could not send the GitHub credential for a remote launch",
    details,
  )

const quote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`
export async function sendCheckoutCredential({
  keymaxxer,
  secret,
  cwd,
  url,
  headers,
  signal,
}: {
  keymaxxer: Pick<KeymaxxerServiceShape, "runWithSecrets">
  secret: string
  cwd: string
  url: string
  headers: Record<string, string>
  signal?: AbortSignal
}) {
  if (!Schema.is(SecretName)(secret))
    throw new Error("Invalid Keymaxxer credential name.")
  const dir = await mkdtemp(join(tmpdir(), "rfa-microvm-"))
  const file = join(dir, "request")
  try {
    const config = [
      `url = ${JSON.stringify(url)}`,
      ...Object.entries(headers).map(
        ([name, value]) => `header = ${JSON.stringify(`${name}: ${value}`)}`,
      ),
    ].join("\n")
    await writeFile(file, `${config}\n`, { mode: 0o600 })
    // Keymaxxer injects the GitHub token only in the child, which sends it
    // directly to the AWS endpoint. Curl's output is restricted to HTTP status.
    const result = await Effect.runPromise(
      keymaxxer
        .runWithSecrets({
          cwd,
          secrets: [secret],
          timeoutMs: 15_000,
          command: `printf '%s' "$${secret}" | curl -q --config ${quote(file)} --proto '=https' --silent --max-time 12 --output /dev/null --write-out '%{http_code}' --data-binary @- 2>/dev/null`,
        })
        .pipe(
          // These fields never hold secrets, the command or the sidecar URL.
          Effect.tapError(({ operation, message, reason }) =>
            logFailure({ operation, message, reason }),
          ),
        ),
      { signal },
    ).catch((error: unknown) => {
      signal?.throwIfAborted()
      // The command itself stops after 15 seconds and still returns a result,
      // so a timeout means Keymaxxer never got to it.
      if (error instanceof Error && /timed out/i.test(error.message))
        throw new Error(
          "Keymaxxer was busy with another operation or waiting for approval, so the GitHub credential was not sent in time. Answer any open Keymaxxer prompt, then use Retry.",
        )
      throw new Error(
        "Could not send the configured GitHub credential through Keymaxxer.",
      )
    })
    const status = result.stdout.trim()
    if (result.exitCode === 0 && status === "202") return
    await Effect.runPromise(
      logFailure({
        exitCode: result.exitCode,
        httpStatus: /^\d{3}$/.test(status) ? status : undefined,
      }),
    )
    if (status === "422")
      throw new Error("The configured GitHub credential is not a valid token.")
    if (status === "403")
      throw new Error("AWS rejected MicroVM ingress authentication.")
    throw new Error("MicroVM startup did not accept the GitHub credential.")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

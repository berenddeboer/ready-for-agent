/** The worker and templates this release deploys, embedded in the binary. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import supportTemplate from "../../../../scripts/microvm/build.yaml" with {
  type: "text",
}
import imageTemplate from "../../../../scripts/microvm/image.yaml" with {
  type: "text",
}
import { workerKey } from "../../../../scripts/microvm/provision.ts"
import workerZip from "../generated/worker.zip" with { type: "file" }

const worker = () => Bun.file(workerZip).bytes()

/** Where S3 stores this release's worker. */
export const releaseWorkerKey = async () => workerKey(await worker())

/** Run with the release files on disk, where the AWS CLI can read them. */
export async function withReleaseFiles<T>(
  use: (files: {
    supportTemplate: string
    imageTemplate: string
    worker: string
    workerKey: string
  }) => T,
): Promise<T> {
  const zip = await worker()
  const dir = mkdtempSync(join(tmpdir(), "rfa-sandbox-"))
  const save = (name: string, data: string | Uint8Array) => {
    const path = join(dir, name)
    writeFileSync(path, data)
    return path
  }
  try {
    return use({
      supportTemplate: save("build.yaml", supportTemplate),
      imageTemplate: save("image.yaml", imageTemplate),
      worker: save("worker.zip", zip),
      workerKey: workerKey(zip),
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

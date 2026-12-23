import { join } from "node:path"

export async function workerArchive() {
  const build = await Bun.build({
    entrypoints: [
      join(import.meta.dir, "checkout-server.ts"),
      join(
        import.meta.dir,
        "../../packages/opencode/src/lib/machine-worker.ts",
      ),
    ],
    target: "bun",
    minify: true,
    env: "disable",
    // The worker's image reader loads its WASM file relative to __dirname.
    define: { __dirname: "import.meta.dir" },
    naming: { entry: "[name].[ext]", asset: "[name].[ext]" },
  })
  if (!build.success)
    throw new AggregateError(build.logs, "Machine worker build failed")

  // Fixed timestamps keep the S3 key stable. Never walk the source tree or home.
  const entry = (name: string, data: BlobPart) =>
    new File([data], name, { lastModified: Date.UTC(2000, 0, 1) })
  const output = (name: string) => {
    const file = build.outputs.find((f) => f.path === `./${name}`)
    if (!file) throw new Error(`Missing worker build output: ${name}`)
    return entry(name, file)
  }
  const files = {
    Dockerfile: entry(
      "Dockerfile",
      await Bun.file(join(import.meta.dir, "Dockerfile")).text(),
    ),
    "checkout-server.js": output("checkout-server.js"),
    "machine-worker.js": output("machine-worker.js"),
    "photon_rs_bg.wasm": output("photon_rs_bg.wasm"),
  }
  // Bun encodes local time in ZIP headers. Limit UTC to the synchronous write.
  const timezone = process.env.TZ
  try {
    process.env.TZ = "UTC"
    return new Bun.Archive(files, { format: "zip" })
  } finally {
    if (timezone === undefined) delete process.env.TZ
    else process.env.TZ = timezone
  }
}

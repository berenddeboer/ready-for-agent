import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type FromWorker, ProcessID } from "@opencode/core/machine/wire"
import { commands } from "../src/lib/machine-commands.js"
import { expect, test } from "bun:test"

test("a failed start frees its output path without removing existing output", async () => {
  const home = await mkdtemp(join(tmpdir(), "machine-start-"))
  const outputFile = join(home, "output")
  const start = (argv: string[]) => {
    const { promise, resolve } = Promise.withResolvers<FromWorker>()
    const jobs = commands({
      home,
      resolveInHome: (path) => path,
      send: (reply) => {
        if (reply.type === "exit" || reply.type === "failed") resolve(reply)
      },
    })
    jobs.handle({
      type: "start",
      id: ProcessID.make(crypto.randomUUID()),
      argv,
      cwd: home,
      env: {},
      stdin: false,
      outputFile,
    })
    return promise.finally(jobs.stop)
  }
  try {
    expect(await start([join(home, "missing")])).toMatchObject({
      type: "failed",
      request: "start",
      message: expect.stringContaining("ENOENT"),
    })
    expect(await start(["/bin/sh", "-c", "printf saved"])).toMatchObject({
      type: "exit",
      code: 0,
    })
    expect(await start(["/bin/sh", "-c", "printf replaced"])).toMatchObject({
      type: "failed",
      message: expect.stringContaining("EEXIST"),
    })
    expect(await readFile(outputFile, "utf8")).toBe("saved")
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

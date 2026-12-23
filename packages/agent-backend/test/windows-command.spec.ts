import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { windowsCommand } from "../src/lib/windows-command.js"
import { afterEach, beforeEach, describe, expect, it } from "bun:test"

describe("windowsCommand", () => {
  let directory = ""
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "rfa-windows-command-"))
  })
  afterEach(() => rm(directory, { recursive: true, force: true }))

  const script = async (name: string, body: string) => {
    const path = join(directory, name)
    await writeFile(path, body)
    return () => path
  }
  const prompt = 'line one\nline "two" & echo %PATH%'

  it("leaves executables and missing commands unchanged", () => {
    for (const found of [null, "C:\\tools\\codex.exe"])
      expect(windowsCommand("codex", [prompt], {}, () => found)).toEqual({
        command: "codex",
        args: [prompt],
      })
  })

  it("starts the program behind an npm script without a shell", async () => {
    const find = await script(
      "codex.cmd",
      '@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
    )
    expect(windowsCommand("codex", ["exec", prompt], {}, find)).toEqual({
      command: "node",
      args: [
        join(directory, "node_modules/@openai/codex/bin/codex.js"),
        "exec",
        prompt,
      ],
    })
  })

  it("starts a native executable behind an npm script", async () => {
    const find = await script(
      "claude.cmd",
      '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n',
    )
    expect(windowsCommand("claude", [prompt], {}, find)).toEqual({
      command: join(
        directory,
        "node_modules/@anthropic-ai/claude-code/bin/claude.exe",
      ),
      args: [prompt],
    })
  })

  it("uses the shell only for other scripts with plain arguments", async () => {
    const find = await script("npm.cmd", '"%NODE_EXE%" "%NPM_CLI_JS%" %*\r\n')
    expect(windowsCommand("npm", ["ci", "--no-audit"], {}, find)).toEqual({
      command: "npm ci --no-audit",
      args: [],
      shell: true,
    })
    expect(() => windowsCommand("npm", [prompt], {}, find)).toThrow(
      "Cannot safely start the script",
    )
  })
})

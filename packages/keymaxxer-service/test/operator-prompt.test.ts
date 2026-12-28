import {
  addSecretPromptMessage,
  approvalPromptMessage,
  desktopNotificationCommand,
  repositoryOfSecret,
} from "../src/lib/operator-prompt.js"
import { describe, expect, test } from "bun:test"

describe("operator prompt messages", () => {
  test.each([
    ["github", "acme/widgets", "acme/widgets"],
    ["GitLab", "gitlab.com/acme/widgets", "gitlab.com/acme/widgets"],
    ["gitlab", "git.acme.com:8443/a/b", "git.acme.com:8443/a/b"],
    ["azure-devops", "org/My Project/repo", "org/My Project/repo"],
    ["azure-devops", "org/R&D (v2)", "org/R&D (v2)"],
    ["linear", "acme/widgets", undefined],
    ["github", "acme", undefined],
    ["github", "acme/widgets\nrun this", undefined],
    ["github", "acme/widgets\u202egnp", undefined],
    [null, null, undefined],
  ])("repository of a %s secret for %j", (provider, account, expected) => {
    expect(repositoryOfSecret({ provider, account })).toBe(expected)
  })

  test("names no repository when a command uses secrets of two", () => {
    const repositories = new Map([
      ["A", "acme/a"],
      ["B", "acme/b"],
    ])
    expect(approvalPromptMessage(["A", "OTHER"], repositories)).toContain(
      "for acme/a.",
    )
    expect(approvalPromptMessage(["A", "B"], repositories)).not.toContain(
      "acme",
    )
  })
})

test("the notification passes its message as one argument", () => {
  const message = addSecretPromptMessage("acme/widgets")
  expect(desktopNotificationCommand("linux", message)?.at(0)).toBe(
    "notify-send",
  )
  expect(desktopNotificationCommand("linux", message)?.at(-1)).toBe(message)
  expect(desktopNotificationCommand("darwin", message)?.at(0)).toBe("osascript")
  expect(desktopNotificationCommand("darwin", message)?.at(-1)).toBe(message)
  expect(desktopNotificationCommand("win32", message)).toBeUndefined()
})

test("only the Linux notification escapes markup", () => {
  const message = "for org/R&D <b>"
  expect(desktopNotificationCommand("linux", message)?.at(-1)).toBe(
    "for org/R&amp;D &lt;b&gt;",
  )
  expect(desktopNotificationCommand("darwin", message)?.at(-1)).toBe(message)
})

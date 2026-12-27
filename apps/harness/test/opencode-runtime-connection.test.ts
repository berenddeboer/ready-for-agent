import { toOpenCodeRuntimeConnection } from "../src/server/application.server.js"
import { expect, test } from "bun:test"

test("agents get every setting of the owned OpenCode server except its disposal", () => {
  const server = {
    baseUrl: "http://127.0.0.1:9",
    password: "synthetic-password",
    headers: { authorization: "Basic synthetic" },
    pid: 1,
    // Remote turns are refused without it.
    remoteSessionDirectory: "/state/remote-sessions",
    assertAvailable: () => undefined,
  }
  expect(
    toOpenCodeRuntimeConnection(
      { kind: "dedicated", baseUrl: server.baseUrl },
      { ...server, dispose: async () => {} },
    ),
  ).toEqual({ kind: "dedicated", server })
})

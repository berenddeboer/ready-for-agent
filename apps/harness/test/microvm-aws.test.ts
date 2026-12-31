import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createAwsClients,
  makeAwsConnector,
} from "../src/server/microvm-aws.js"
import {
  reconnectRemoteCheckout,
  suspendRecordedMicrovm,
} from "../src/server/remote-checkout.js"
import {
  AwsFailure,
  type AwsRequest,
  fakeClients,
  fakeTransport,
  makeMicrovmAws,
} from "./microvm-aws.fixture.js"
import { expect, setSystemTime, spyOn, test } from "bun:test"

const sydney = { profile: "runtime", region: "ap-southeast-2" } as const
const vm = { microvmIdentifier: "mvm-1" }
const outcome = (work: Promise<unknown>) =>
  work.then(
    () => "succeeded",
    (error: unknown) => Bun.inspect(error),
  )

test("shares clients only within one profile and region", async () => {
  const created: string[] = []
  const requests: AwsRequest[] = []
  const answer = (request: AwsRequest) => {
    requests.push(request)
    return { state: "RUNNING" }
  }
  const aws = makeAwsConnector({
    loadProfiles: async () => ({ runtime: {}, other: {} }),
    createClients: (target, profile) => {
      created.push(`${target.profile} ${target.region}`)
      return fakeClients(answer)(target, profile)
    },
  })
  const targets = [
    sydney,
    { ...sydney, region: "us-east-1" as const },
    { ...sydney, profile: "other" },
  ]
  for (const target of [...targets, ...targets])
    await aws(target)("GetMicrovm", vm)
  const names = targets.map(({ profile, region }) => `${profile} ${region}`)
  expect(created).toEqual(names)
  expect(requests.map(({ profile, region }) => `${profile} ${region}`)).toEqual(
    [...names, ...names],
  )
})

test.each([
  ["GetMicrovm", "ExpiredTokenException"],
  ["GetMicrovm", "UnrecognizedClientException"],
  ["GetMicrovm", "AccessDeniedException"],
  ["GetCallerIdentity", "ExpiredToken"],
] as const)("recovers from %s refused with %s", async (action, code) => {
  let created = 0
  let refused = true
  const aws = makeAwsConnector({
    loadProfiles: async () => ({ runtime: {} }),
    createClients: (target, profile) => {
      created += 1
      return fakeClients(() => {
        if (refused) throw new AwsFailure(code, 403)
        return {}
      })(target, profile)
    },
  })
  const call = aws(sydney)
  const request = () =>
    action === "GetMicrovm" ? call(action, vm) : call(action, {})
  const report = await outcome(request())
  expect(report).toContain(`AWS rejected ${action}. Check profile sign-in`)
  expect(report).not.toContain("synthetic detail")
  refused = false
  expect(await outcome(request())).toBe("succeeded")
  expect(created).toBe(2)
})

test("reports other failures without their details", async () => {
  const answers = [
    new AwsFailure("InternalServerException", 500),
    new Error("synthetic detail of a lost connection"),
  ]
  for (const failure of answers) {
    const aws = makeAwsConnector({
      loadProfiles: async () => ({ runtime: {} }),
      createClients: fakeClients(() => {
        throw failure
      }),
    })
    const report = await outcome(aws(sydney)("GetMicrovm", vm))
    expect(report).toContain("AWS GetMicrovm failed. Check the AWS profile")
    expect(report).not.toContain("synthetic detail")
  }
})

test("gives up at the deadline and sends nothing after it", async () => {
  const hanging = makeAwsConnector({
    timeoutMs: 20,
    loadProfiles: async () => ({ runtime: {} }),
    createClients: fakeClients(() => new Promise(() => undefined)),
  })
  expect(await outcome(hanging(sydney)("GetMicrovm", vm))).toContain("failed")

  let requests = 0
  const loading =
    Promise.withResolvers<Record<string, Record<string, string>>>()
  const slow = makeAwsConnector({
    timeoutMs: 20,
    loadProfiles: () => loading.promise,
    createClients: fakeClients(() => {
      requests += 1
    }),
  })
  expect(await outcome(slow(sydney)("TerminateMicrovm", vm))).toContain(
    "failed",
  )
  loading.resolve({ runtime: {} })
  await Bun.sleep(20)
  expect(requests).toBe(0)
})

/** The real credential providers on synthetic AWS files. */
async function withAwsFiles(
  body: (fixture: {
    write: (name: "config" | "credentials", text: string) => Promise<void>
    root: string
    /** The access key that signed a request, or the failure. */
    signer: (profile: string) => Promise<string>
  }) => Promise<void>,
  timeoutMs?: number,
) {
  const root = await mkdtemp(join(tmpdir(), "rfa-aws-files-"))
  const environment = {
    AWS_CONFIG_FILE: join(root, "config"),
    AWS_SHARED_CREDENTIALS_FILE: join(root, "credentials"),
    // Those of another identity, which must never be used.
    AWS_ACCESS_KEY_ID: "AKIAENVIRONMENT",
    AWS_SECRET_ACCESS_KEY: "synthetic",
    AWS_PROFILE: "other",
    AWS_EC2_METADATA_DISABLED: "true",
  }
  const original = Object.keys(environment).map(
    (name) => [name, process.env[name]] as const,
  )
  Object.assign(process.env, environment)
  let signer = ""
  const aws = makeAwsConnector({
    timeoutMs,
    createClients: (target, profile) =>
      createAwsClients(
        target,
        profile,
        fakeTransport(target, ({ accessKeyId }) => {
          signer = accessKeyId
        }),
      ),
  })
  try {
    await body({
      root,
      write: (name, text) => writeFile(join(root, name), text),
      signer: async (profile) => {
        const result = await outcome(
          aws({ ...sydney, profile })("GetMicrovm", vm),
        )
        return result === "succeeded" ? signer : result
      },
    })
  } finally {
    for (const [name, value] of original)
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    await rm(root, { recursive: true, force: true })
  }
}

const keys = (profile: string, id: string) =>
  `[${profile}]\naws_access_key_id = ${id}\naws_secret_access_key = synthetic\n`

test("signs with the configured profile and follows its changes", () =>
  withAwsFiles(async ({ signer, write }) => {
    await write("credentials", keys("runtime", "AKIAONE") + keys("b", "AKIAB"))
    expect(await signer("runtime")).toBe("AKIAONE")
    expect(await signer("b")).toBe("AKIAB")
    await write("credentials", keys("runtime", "AKIATWO"))
    expect(await signer("runtime")).toBe("AKIATWO")
    expect(await signer("b")).toContain("does not exist on this machine")
  }))

test("asks a credential process again unless its credentials last", () =>
  withAwsFiles(async ({ root, signer, write }) => {
    const process = async (name: string, expiration: string) => {
      const runs = join(root, `${name}-runs`)
      await writeFile(
        join(root, name),
        `#!/bin/sh
echo run >> '${runs}'
echo '{"Version":1,"AccessKeyId":"AKIA'$(wc -l < '${runs}' | tr -d ' ')'","SecretAccessKey":"synthetic"${expiration}}'
`,
        { mode: 0o700 },
      )
      return `[profile ${name}]\ncredential_process = ${join(root, name)}\n`
    }
    const inAnHour = new Date(Date.now() + 3_600_000).toISOString()
    await write(
      "config",
      (await process("lasting", `,"Expiration":"${inAnHour}"`)) +
        (await process("unknown", "")),
    )
    try {
      expect(await signer("lasting")).toBe("AKIA1")
      expect(await signer("unknown")).toBe("AKIA1")
      setSystemTime(Date.now() + 61_000)
      expect(await signer("lasting")).toBe("AKIA1")
      expect(await signer("unknown")).toBe("AKIA2")
    } finally {
      setSystemTime()
    }
  }))

test("assumes a role with its source profile", () =>
  withAwsFiles(async ({ signer, write }) => {
    await write(
      "config",
      "[profile runtime]\nrole_arn = arn:aws:iam::123456789012:role/synthetic\nsource_profile = base\n",
    )
    await write("credentials", keys("base", "AKIAONE"))
    expect(await signer("runtime")).toBe("ROLEOFAKIAONE")
  }))

test("recovers from a credential process that hung", () =>
  withAwsFiles(async ({ root, signer, write }) => {
    const script = join(root, "process")
    const hung = join(root, "hung")
    await writeFile(
      script,
      `#!/bin/sh
if [ ! -e '${hung}' ]; then touch '${hung}'; exec sleep 5; fi
echo '{"Version":1,"AccessKeyId":"AKIAONE","SecretAccessKey":"synthetic"}'
`,
      { mode: 0o700 },
    )
    await write("config", `[profile runtime]\ncredential_process = ${script}\n`)
    expect(await signer("runtime")).toContain("AWS GetMicrovm failed")
    expect(await signer("runtime")).toBe("AKIAONE")
  }, 1_000))

test("asks to sign in again and never uses another identity", () =>
  withAwsFiles(async ({ root, signer, write }) => {
    await write(
      "config",
      `[sso-session synthetic]
sso_start_url = https://synthetic.example.com
sso_region = us-east-1
[profile signed-out]
sso_session = synthetic
sso_account_id = 123456789012
sso_role_name = Synthetic
[profile failing]
credential_process = sh -c "echo synthetic-secret >&2; exit 1"
[profile without-credentials]
region = us-east-1
`,
    )
    for (const profile of ["signed-out", "failing", "without-credentials"]) {
      const report = await signer(profile)
      expect(report).toContain("was not sent")
      expect(report).toContain("Sign in to it again")
      expect(report).not.toContain("synthetic")
    }
    await rm(join(root, "config"))
    expect(await signer("failing")).toContain("does not exist")
  }))

test("reaches AWS through the proxy of the host", () =>
  withAwsFiles(async ({ write }) => {
    await write("credentials", keys("runtime", "AKIAONE"))
    const received = Promise.withResolvers<string>()
    const proxy = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket, data) {
          received.resolve(data.toString().split("\r\n")[0] ?? "")
          socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n")
        },
      },
    })
    const { HTTPS_PROXY } = process.env
    process.env.HTTPS_PROXY = `http://127.0.0.1:${proxy.port}`
    try {
      const request = makeAwsConnector()(sydney)("GetMicrovm", vm)
      expect(await outcome(request)).toContain("AWS GetMicrovm failed")
      expect(await received.promise).toMatch(
        /^CONNECT [a-z-]+\.ap-southeast-2\.[a-z.]+:443 /,
      )
    } finally {
      if (HTTPS_PROXY === undefined) delete process.env.HTTPS_PROXY
      else process.env.HTTPS_PROXY = HTTPS_PROXY
      proxy.stop(true)
    }
  }))

test("suspends and resumes without starting a process", async () => {
  const root = await mkdtemp(join(tmpdir(), "rfa-aws-cycle-"))
  const { aws, calls, conflicts } = makeMicrovmAws()
  const spawn = spyOn(Bun, "spawn")
  try {
    const microvm = {
      attempt: {
        id: "rfa-1",
        vmId: "mvm-1",
        settings: {
          ...sydney,
          architecture: "ARM_64",
          memoryMiB: 4096,
          lifetimeSeconds: 28_800,
        } as const,
      },
      attemptsDirectory: root,
      saveAttempt: async () => undefined,
      aws,
    }
    await suspendRecordedMicrovm(microvm)
    await reconnectRemoteCheckout({
      ...microvm,
      openCode: { baseUrl: "http://127.0.0.1:1", headers: {} },
      project: "owner/repo",
      sendCredential: async () => undefined,
      connectCheckout: async () => ({
        isAlive: async () => true,
        close: () => undefined,
      }),
    })
    expect(spawn).not.toHaveBeenCalled()
    const actions = (await calls())
      .split("\n")
      .map((call) => call.split(" ")[0])
    expect(actions).toEqual([
      "GetMicrovm",
      "SuspendMicrovm",
      "GetMicrovm",
      "GetMicrovm",
      "ResumeMicrovm",
      "GetMicrovm",
    ])
    expect(await conflicts()).toBe("")
  } finally {
    spawn.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

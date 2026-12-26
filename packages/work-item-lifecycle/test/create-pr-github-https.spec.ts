import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BunServices } from "@effect/platform-bun"
import { Effect, Layer, Logger } from "effect"
import { AgentBackend } from "@ready-for-agent/agent-backend"
import { AzureDevOpsService } from "@ready-for-agent/azure-devops-service"
import {
  makeRepositoryRecord,
  stubDbServiceLayer,
  testRepositoryId,
} from "@ready-for-agent/db-service/test"
import { GitHubService } from "@ready-for-agent/github-service"
import { GitLabService } from "@ready-for-agent/gitlab-service"
import { KeymaxxerService } from "@ready-for-agent/keymaxxer-service"
import {
  createPr,
  makeWorkItemId,
  stubActiveAgentBackendLayer,
  stubLinearServiceLayer,
  workItemBranchName,
} from "../src/index.js"
import { describe, expect, it } from "bun:test"

const SECRET_NAME = "GITHUB_TOKEN_ACME_WIDGETS"
// Long enough that plain `base64` wraps its output, like a fine-grained token.
const REPOSITORY_TOKEN = `github_pat_${"r".repeat(82)}`
const OPERATOR_TOKEN = `github_pat_${"o".repeat(82)}`
const basic = (token: string) =>
  Buffer.from(`x-access-token:${token}`).toString("base64")

const exec = async (args: string[], cwd: string) => {
  const child = Bun.spawn(args, { cwd, stdout: "pipe", stderr: "pipe" })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (code !== 0) throw new Error(`${args.join(" ")}: ${stderr}`)
  return stdout.trim()
}

/** Git's own smart-HTTP server behind TLS; like GitHub, it only takes Basic. */
const serveGit = async (root: string, acceptedToken: string) => {
  const key = join(root, "key.pem")
  const cert = join(root, "cert.pem")
  await exec(
    `openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -addext subjectAltName=DNS:localhost -keyout ${key} -out ${cert}`.split(
      " ",
    ),
    root,
  )
  const authorizations: Array<string | null> = []
  const server = Bun.serve({
    port: 0,
    tls: { key: Bun.file(key), cert: Bun.file(cert) },
    async fetch(request) {
      const authorization = request.headers.get("authorization")
      authorizations.push(authorization)
      if (authorization !== `Basic ${basic(acceptedToken)}`)
        return new Response("denied", {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="GitHub"' },
        })
      const url = new URL(request.url)
      const backend = Bun.spawn(["git", "http-backend"], {
        env: {
          PATH: process.env.PATH,
          GIT_PROJECT_ROOT: join(root, "remote"),
          GIT_HTTP_EXPORT_ALL: "1",
          REMOTE_USER: "x-access-token",
          REQUEST_METHOD: request.method,
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          CONTENT_TYPE: request.headers.get("content-type") ?? "",
          HTTP_CONTENT_ENCODING: request.headers.get("content-encoding") ?? "",
        },
        stdin: await request.arrayBuffer().then((body) => new Uint8Array(body)),
        stdout: "pipe",
        stderr: "ignore",
      })
      const output = Buffer.from(await new Response(backend.stdout).bytes())
      const split = output.indexOf("\r\n\r\n")
      const headers = new Headers()
      let status = 200
      for (const line of output.subarray(0, split).toString().split("\r\n")) {
        const colon = line.indexOf(":")
        const name = line.slice(0, colon)
        const value = line.slice(colon + 1).trim()
        if (name === "Status") status = Number.parseInt(value, 10)
        else headers.set(name, value)
      }
      return new Response(new Uint8Array(output.subarray(split + 4)), {
        status,
        headers,
      })
    },
  })
  return { server, cert, authorizations }
}

/** Run Create PR with the operator's own credentials configured everywhere. */
const publish = async (
  acceptedToken: string,
  assert: (result: {
    exit: { ok: true; number: number } | { ok: false; error: unknown }
    localOid: string
    remoteOid: string
    authorizations: Array<string | null>
    exposed: string
    config: { before: string; after: string }
  }) => void,
) => {
  const root = await mkdtemp(join(tmpdir(), "rfa-create-pr-https-"))
  const worktree = join(root, "worktree")
  const home = join(root, "home")
  const bare = join(root, "remote/acme/widgets.git")
  const trace = join(root, "trace")
  const { server, cert, authorizations } = await serveGit(root, acceptedToken)
  try {
    const forgeHost = `localhost:${server.port}`
    const workItemId = makeWorkItemId()
    const branch = workItemBranchName({
      projectPath: "acme/widgets",
      issueNumber: 180,
      workItemId,
    })
    await mkdir(home)
    await exec(["git", "init", "-q", "--bare", bare], root)
    await exec(["git", "init", "-q", "-b", branch, worktree], root)
    const git = (...args: string[]) => exec(["git", ...args], worktree)
    await git(
      ...["-c", "user.name=T", "-c", "user.email=t@example.com"],
      ...["-c", "commit.gpgsign=false"],
      ...["commit", "-q", "--allow-empty", "-m", "feat: widgets"],
    )
    await git("remote", "add", "origin", "git@localhost:acme/widgets.git")
    await git("config", `branch.${branch}.remote`, "origin")
    await git("config", `branch.${branch}.merge`, "refs/heads/main")

    await writeFile(
      join(home, ".netrc"),
      `machine localhost login x-access-token password ${OPERATOR_TOKEN}\n`,
      { mode: 0o600 },
    )
    await writeFile(
      join(home, ".gitconfig"),
      `[credential "https://${forgeHost}"]
  helper = "!printf 'username=x-access-token\\\\npassword=${OPERATOR_TOKEN}\\\\n'; :"
[http "https://${forgeHost}/"]
  extraheader = Authorization: Basic ${basic(OPERATOR_TOKEN)}
[url "${bare}"]
  insteadOf = https://${forgeHost}/acme/widgets
[url "${root}/remote/"]
  pushInsteadOf = https://${forgeHost}/
`,
    )

    const configPath = join(worktree, ".git/config")
    const before = await readFile(configPath, "utf8")
    const commands: string[] = []
    const logs: unknown[] = []
    const unused = <S>() => ({}) as S

    const exit = await Effect.runPromise(
      createPr({
        workItemId,
        repositoryId: testRepositoryId,
        issueNumber: 180,
        issueTitle: "Widgets",
        agentBackend: "opencode",
        model: "opencode/test-model",
        thinkingLevel: "high",
        reviewModel: "opencode/test-model",
        reviewThinkingLevel: "high",
        worktreePath: worktree,
        startingCommitOid: null,
        completionSummary: null,
        publicationTitle: "feat: widgets",
        publicationBody: "Adds widgets.",
        sessionId: "ses_implement_session",
      }).pipe(
        Effect.match({
          onSuccess: (result) => ({
            ok: true as const,
            number: result.pullRequestNumber,
          }),
          onFailure: (error) => ({ ok: false as const, error }),
        }),
        Effect.provide(
          Layer.mergeAll(
            stubDbServiceLayer({
              listRepositories: Effect.succeed([
                makeRepositoryRecord({ forgeHost, localPath: worktree }),
              ]),
            }),
            Layer.succeed(GitHubService, {
              ...unused<typeof GitHubService.Service>(),
              findOpenPullRequestNumber: () => Effect.succeed(null),
              createDraftPullRequest: () => Effect.succeed(180),
              updateOpenDraftPullRequestCopy: () => Effect.succeed(null),
            }),
            Layer.succeed(
              GitLabService,
              unused<typeof GitLabService.Service>(),
            ),
            Layer.succeed(
              AzureDevOpsService,
              unused<typeof AzureDevOpsService.Service>(),
            ),
            Layer.succeed(AgentBackend, {
              ...unused<typeof AgentBackend.Service>(),
              continueTurn: () => Effect.die("must not ask the agent"),
            }),
            Layer.succeed(KeymaxxerService, {
              ...unused<typeof KeymaxxerService.Service>(),
              findSecret: () => Effect.succeed(SECRET_NAME),
              runWithSecrets: (input) =>
                Effect.promise(() => {
                  commands.push(input.command)
                  return new Promise((resolve, reject) => {
                    const child = spawn("bash", ["-c", input.command], {
                      cwd: input.cwd,
                      env: {
                        PATH: process.env.PATH,
                        HOME: home,
                        GIT_SSL_CAINFO: cert,
                        // Records the arguments of every process Git starts.
                        GIT_TRACE: trace,
                        [SECRET_NAME]: REPOSITORY_TOKEN,
                      },
                    })
                    let stdout = ""
                    let stderr = ""
                    child.stdout.on("data", (chunk) => (stdout += chunk))
                    child.stderr.on("data", (chunk) => (stderr += chunk))
                    child.once("error", reject)
                    child.once("close", (code) =>
                      resolve({ exitCode: code ?? 1, stdout, stderr }),
                    )
                  })
                }),
            }),
            stubActiveAgentBackendLayer(),
            stubLinearServiceLayer(),
            Logger.layer([Logger.make(({ message }) => logs.push(message))]),
          ),
        ),
        Effect.provide(BunServices.layer),
      ),
    )

    const processArguments = await readFile(trace, "utf8")
    expect(processArguments).toContain("remote-https")
    const after = await readFile(configPath, "utf8")
    assert({
      exit,
      localOid: await git("rev-parse", "HEAD"),
      remoteOid: await exec(
        [
          "git",
          "for-each-ref",
          "--format=%(objectname)",
          `refs/heads/${branch}`,
        ],
        bare,
      ),
      authorizations,
      exposed: [
        ...commands,
        processArguments,
        after,
        JSON.stringify(logs),
        Bun.inspect(exit),
      ].join("\n"),
      config: { before, after },
    })
  } finally {
    await server.stop(true)
    await rm(root, { recursive: true, force: true })
  }
}

const expectNoCredentials = (text: string) => {
  for (const token of [REPOSITORY_TOKEN, OPERATOR_TOKEN]) {
    expect(text).not.toContain(token)
    expect(text).not.toContain(basic(token))
  }
}

describe("Create PR push to GitHub over HTTPS", () => {
  it("updates the remote branch using only the repository token", () =>
    publish(REPOSITORY_TOKEN, (result) => {
      expect(result.exit).toEqual({ ok: true, number: 180 })
      expect(result.remoteOid).toBe(result.localOid)
      expect(new Set(result.authorizations)).toEqual(
        new Set([`Basic ${basic(REPOSITORY_TOKEN)}`]),
      )
      expect(result.config.after).toBe(result.config.before)
      expectNoCredentials(result.exposed)
    }))

  it("stops when the repository token is rejected, even if the operator's own would work", () =>
    publish(OPERATOR_TOKEN, (result) => {
      expect(result.exit).toMatchObject({
        ok: false,
        error: {
          _tag: "CreatePrCredentialError",
          message: `GitHub rejected the push using ${SECRET_NAME} for acme/widgets.`,
        },
      })
      expect(result.remoteOid).toBe("")
      expect(result.authorizations).not.toContain(
        `Basic ${basic(OPERATOR_TOKEN)}`,
      )
      expect(result.config.after).toBe(result.config.before)
      expectNoCredentials(result.exposed)
    }))
})

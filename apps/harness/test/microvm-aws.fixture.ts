import { LambdaMicrovmsClient } from "@aws-sdk/client-lambda-microvms"
import { STSClient } from "@aws-sdk/client-sts"
import {
  type HttpRequest,
  HttpResponse as SdkResponse,
} from "@smithy/core/protocols"
import {
  type createAwsClients,
  makeAwsConnector,
} from "../src/server/microvm-aws.js"

/** One request as AWS receives it. */
export type AwsRequest = {
  readonly action: string
  readonly profile: string
  readonly region: string
  /** The MicroVM, or the image ARN and version. */
  readonly resource: string
  /** Whose credentials signed it. */
  readonly accessKeyId: string
  readonly body: string
}

/** AWS answers with an error code. */
export class AwsFailure extends Error {
  constructor(
    readonly code: string,
    readonly status = 400,
  ) {
    super(`synthetic detail of ${code}`)
  }
}

const actionOf = ({ method, path }: HttpRequest) => {
  const [, , collection, id, ...rest] = path.split("/").map(decodeURIComponent)
  if (collection === undefined || collection === "")
    return { action: "GetCallerIdentity", resource: "" }
  const resource = [id, ...rest].filter((part) => part !== undefined).join(" ")
  if (collection === "microvm-images")
    return {
      action: rest.length ? "GetMicrovmImageVersion" : "GetMicrovmImage",
      resource,
    }
  if (id === undefined) return { action: "RunMicrovm", resource }
  const operation = {
    "auth-token": "CreateMicrovmAuthToken",
    suspend: "SuspendMicrovm",
    resume: "ResumeMicrovm",
  }[rest[0] ?? ""]
  return {
    action:
      operation ?? (method === "DELETE" ? "TerminateMicrovm" : "GetMicrovm"),
    resource: id,
  }
}

type Answer = (request: AwsRequest) => unknown
type Target = Parameters<typeof createAwsClients>[0]

/**
 * A transport whose requests never leave this process. `answer` returns the
 * response body or throws; anything but an AwsFailure is a lost connection.
 */
export const fakeTransport = (
  { profile, region }: Target,
  answer: Answer,
): NonNullable<Parameters<typeof createAwsClients>[2]> => ({
  handle: async (request) => {
    const { action, resource } = actionOf(request)
    const sts = action === "GetCallerIdentity"
    const respond = (statusCode: number, text: string, errorType?: string) => ({
      response: new SdkResponse({
        statusCode,
        headers: {
          "content-type": sts ? "text/xml" : "application/json",
          ...(errorType ? { "x-amzn-errortype": errorType } : {}),
        },
        body: new Response(text).body,
      }),
    })
    const accessKeyId =
      /Credential=([^/]+)/.exec(request.headers.authorization ?? "")?.[1] ?? ""
    const sent =
      request.body instanceof Uint8Array
        ? new TextDecoder().decode(request.body)
        : String(request.body ?? "")
    // Credentials of a role name the credentials that assumed it.
    if (sent.includes("Action=AssumeRole"))
      return respond(
        200,
        `<AssumeRoleResponse><AssumeRoleResult><Credentials><AccessKeyId>ROLEOF${accessKeyId}</AccessKeyId><SecretAccessKey>synthetic</SecretAccessKey><SessionToken>synthetic</SessionToken><Expiration>${new Date(Date.now() + 3_600_000).toISOString()}</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`,
      )
    try {
      const body = await answer({
        action,
        profile,
        region,
        resource,
        accessKeyId,
        body: sent,
      })
      return respond(
        200,
        sts
          ? `<GetCallerIdentityResponse><GetCallerIdentityResult><Account>${body}</Account></GetCallerIdentityResult></GetCallerIdentityResponse>`
          : JSON.stringify(body ?? {}),
      )
    } catch (error) {
      if (!(error instanceof AwsFailure)) throw error
      const { code, message, status } = error
      return respond(
        status,
        sts
          ? `<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code><Message>${message}</Message></Error></ErrorResponse>`
          : JSON.stringify({ message }),
        code,
      )
    }
  },
})

/** SDK clients on that transport, with credentials that need no profile. */
export const fakeClients =
  (answer: Answer): typeof createAwsClients =>
  (target) => {
    const config = {
      region: target.region,
      maxAttempts: 1,
      credentials: { accessKeyId: "AKIAFIXTURE", secretAccessKey: "synthetic" },
      requestHandler: fakeTransport(target, answer),
    }
    return {
      microvms: new LambdaMicrovmsClient(config),
      sts: new STSClient(config),
    }
  }

/** AWS for any profile, answered by a function. */
export const fakeAws = (answer: Answer) =>
  makeAwsConnector({
    loadProfiles: async () => ({ runtime: {} }),
    createClients: fakeClients(answer),
  })

/** How AWS writes a time in its responses. */
export const seconds = (at: Date) => at.getTime() / 1000

/**
 * An AWS that knows one MicroVM and enforces its transitions: suspending
 * needs a running MicroVM, resuming a suspended one.
 */
export const makeMicrovmAws = (
  startedAt = new Date("2026-12-24T00:00:00Z"),
) => {
  let state = "RUNNING"
  let started = startedAt
  let ended = new Date("2026-12-24T01:00:00Z")
  let offline = false
  let stuck = false
  const calls: string[] = []
  const conflicts: string[] = []
  const become = (from: string, action: string, to: string) => {
    if (state !== from) {
      conflicts.push(`${action} while ${state}`)
      throw new AwsFailure("ConflictException", 409)
    }
    state = to
  }
  const aws = fakeAws(({ action, profile, region }) => {
    calls.push(`${action} ${profile} ${region}`)
    if (offline) throw new Error("offline")
    switch (action) {
      case "GetMicrovm":
        return {
          state,
          startedAt: seconds(started),
          ...(state === "TERMINATED" ? { terminatedAt: seconds(ended) } : {}),
        }
      case "SuspendMicrovm":
        return become("RUNNING", action, "SUSPENDED")
      case "ResumeMicrovm":
        return become("SUSPENDED", action, "RUNNING")
      case "TerminateMicrovm":
        if (stuck) throw new AwsFailure("InternalServerException", 500)
        state = "TERMINATED"
        return
      default:
        throw new AwsFailure("ValidationException")
    }
  })
  return {
    aws,
    state: async () => state,
    become: async (next: string) => {
      state = next
    },
    /** When AWS says the MicroVM started. */
    started: async (at: Date) => {
      started = at
    },
    /** When AWS says the MicroVM ended, once it has. */
    ends: async (at: Date) => {
      ended = at
    },
    calls: async () => calls.join("\n"),
    /** How often an action was requested. */
    count: async (action: string) =>
      calls.filter((call) => call.startsWith(`${action} `)).length,
    /** Requests AWS refuses because of the MicroVM's state. */
    conflicts: async () => conflicts.join("\n"),
    /** The Harness host cannot reach AWS. */
    offline: async (on: boolean) => {
      offline = on
    },
    /** AWS refuses to terminate. */
    stuck: async (on: boolean) => {
      stuck = on
    },
  }
}

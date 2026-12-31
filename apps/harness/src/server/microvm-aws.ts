import {
  CreateMicrovmAuthTokenCommand,
  type CreateMicrovmAuthTokenCommandInput,
  GetMicrovmCommand,
  type GetMicrovmCommandInput,
  GetMicrovmImageCommand,
  type GetMicrovmImageCommandInput,
  GetMicrovmImageVersionCommand,
  type GetMicrovmImageVersionCommandInput,
  LambdaMicrovmsClient,
  ResumeMicrovmCommand,
  type ResumeMicrovmCommandInput,
  RunMicrovmCommand,
  type RunMicrovmCommandInput,
  SuspendMicrovmCommand,
  type SuspendMicrovmCommandInput,
  TerminateMicrovmCommand,
  type TerminateMicrovmCommandInput,
} from "@aws-sdk/client-lambda-microvms"
import {
  GetCallerIdentityCommand,
  type GetCallerIdentityCommandInput,
  STSClient,
} from "@aws-sdk/client-sts"
import { fromIni } from "@aws-sdk/credential-provider-ini"
import { defaultProvider } from "@aws-sdk/credential-provider-node"
import { parseKnownFiles } from "@smithy/core/config"
import type { HttpHandler } from "@smithy/core/protocols"
import { FetchHttpHandler } from "@smithy/fetch-http-handler"
import type { RemoteExecution } from "@ready-for-agent/db-service"

/** AWS refused the request, so it had no effect. */
export class AwsRequestRejected extends Error {}

type Target = Pick<RemoteExecution, "profile" | "region">
type Clients = {
  readonly microvms: LambdaMicrovmsClient
  readonly sts: STSClient
}
type Transport = Pick<HttpHandler, "handle">
type Profile = Readonly<Record<string, string | undefined>>
type Profiles = Readonly<Record<string, Profile | undefined>>

type Inputs = {
  GetCallerIdentity: GetCallerIdentityCommandInput
  GetMicrovmImage: GetMicrovmImageCommandInput
  GetMicrovmImageVersion: GetMicrovmImageVersionCommandInput
  RunMicrovm: RunMicrovmCommandInput
  GetMicrovm: GetMicrovmCommandInput
  CreateMicrovmAuthToken: CreateMicrovmAuthTokenCommandInput
  SuspendMicrovm: SuspendMicrovmCommandInput
  ResumeMicrovm: ResumeMicrovmCommandInput
  TerminateMicrovm: TerminateMicrovmCommandInput
}
type Options = { readonly abortSignal: AbortSignal }
type Requests = {
  readonly [A in keyof Inputs]: (
    clients: Clients,
    input: Inputs[A],
    options: Options,
  ) => Promise<object>
}

const requests: Requests = {
  GetCallerIdentity: ({ sts }, input, options) =>
    sts.send(new GetCallerIdentityCommand(input), options),
  GetMicrovmImage: ({ microvms }, input, options) =>
    microvms.send(new GetMicrovmImageCommand(input), options),
  GetMicrovmImageVersion: ({ microvms }, input, options) =>
    microvms.send(new GetMicrovmImageVersionCommand(input), options),
  RunMicrovm: ({ microvms }, input, options) =>
    microvms.send(new RunMicrovmCommand(input), options),
  GetMicrovm: ({ microvms }, input, options) =>
    microvms.send(new GetMicrovmCommand(input), options),
  CreateMicrovmAuthToken: ({ microvms }, input, options) =>
    microvms.send(new CreateMicrovmAuthTokenCommand(input), options),
  SuspendMicrovm: ({ microvms }, input, options) =>
    microvms.send(new SuspendMicrovmCommand(input), options),
  ResumeMicrovm: ({ microvms }, input, options) =>
    microvms.send(new ResumeMicrovmCommand(input), options),
  TerminateMicrovm: ({ microvms }, input, options) =>
    microvms.send(new TerminateMicrovmCommand(input), options),
}

/** Calls AWS for one profile and region. Callers validate what it returns. */
export type AwsCall = <A extends keyof Inputs>(
  action: A,
  input: Inputs[A],
) => Promise<Record<string, unknown>>
export type ConnectAws = (target: Target) => AwsCall

const rejections = new Set([
  "AccessDeniedException",
  "UnauthorizedException",
  "ExpiredTokenException",
  "UnrecognizedClientException",
  // The names STS uses.
  "AccessDenied",
  "ExpiredToken",
  "InvalidClientTokenId",
])

/** The SDK would print failed refreshes, with details from the provider. */
const silent = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

const credentialSettings = [
  "role_arn",
  "aws_access_key_id",
  "web_identity_token_file",
  "credential_process",
  "sso_session",
  "sso_start_url",
  "sso_account_id",
  "login_session",
]

/**
 * The profile's own credentials, never those of the environment. The SDK
 * refreshes them before they expire.
 */
function profileCredentials(
  name: string,
  profile: Profile,
  requestHandler: Transport,
) {
  const init = {
    profile: name,
    logger: silent,
    clientConfig: { requestHandler },
  }
  // Like the AWS CLI, a profile without credentials uses the host's role.
  const create = credentialSettings.some((key) => profile[key] !== undefined)
    ? () => fromIni(init)
    : () => defaultProvider(init)
  let provider = create()
  let renewAt = Number.POSITIVE_INFINITY
  const credentials: ReturnType<typeof fromIni> = async (options) => {
    if (Date.now() >= renewAt) {
      provider = create()
      renewAt = Number.POSITIVE_INFINITY
    }
    const resolved = await provider(options)
    // A credential_process need not say when its credentials expire.
    if (resolved.expiration === undefined)
      renewAt = Math.min(renewAt, Date.now() + 60_000)
    return resolved
  }
  // Without this the SDK keeps credentials that have no expiry forever.
  return Object.assign(credentials, { memoized: true })
}

export function createAwsClients(
  { profile: name, region }: Target,
  profile: Profile,
  // Unlike the SDK's default, fetch follows HTTPS_PROXY and NO_PROXY.
  requestHandler: Transport = new FetchHttpHandler(),
): Clients {
  const config = {
    profile: name,
    region,
    requestHandler,
    credentials: profileCredentials(name, profile, requestHandler),
  }
  return {
    microvms: new LambdaMicrovmsClient(config),
    sts: new STSClient(config),
  }
}

/** Settle with the work, or with the signal when that comes first. */
const within = <T>(signal: AbortSignal, work: Promise<T>) =>
  new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort))
  })

/**
 * Call AWS in this process. Requests for the same profile and region share
 * clients until the AWS configuration changes or AWS refuses the credentials,
 * so signing in again needs no restart. Nothing is read before the first call.
 */
export function makeAwsConnector({
  loadProfiles = () => parseKnownFiles({ ignoreCache: true }),
  createClients = createAwsClients,
  timeoutMs = 60_000,
}: {
  loadProfiles?: () => Promise<Profiles>
  createClients?: (target: Target, profile: Profile) => Clients
  timeoutMs?: number
} = {}): ConnectAws {
  const pool = new Map<string, { profiles: string; clients: Clients }>()
  return ({ profile, region }) => {
    const key = JSON.stringify([profile, region])
    const connect = async () => {
      const loaded = await loadProfiles()
      const settings = loaded[profile]
      if (settings === undefined)
        throw new AwsRequestRejected(
          "The AWS profile in Harness Settings does not exist on this machine.",
        )
      const profiles = JSON.stringify(loaded)
      const known = pool.get(key)
      if (known?.profiles === profiles) return known.clients
      const clients = createClients({ profile, region }, settings)
      pool.set(key, { profiles, clients })
      return clients
    }
    return async (action, input) => {
      const abortSignal = AbortSignal.timeout(timeoutMs)
      let used: Clients | undefined
      try {
        return await within(
          abortSignal,
          (async () => {
            used = await connect()
            abortSignal.throwIfAborted()
            return { ...(await requests[action](used, input, { abortSignal })) }
          })(),
        )
      } catch (error) {
        if (error instanceof AwsRequestRejected) throw error
        const name = error instanceof Error ? error.name : ""
        // Their messages can hold account details, so report none of them.
        const unsigned = /^(CredentialsProvider|TokenProvider)Error$/.test(name)
        if (unsigned || rejections.has(name)) {
          if (pool.get(key)?.clients === used) pool.delete(key)
          throw new AwsRequestRejected(
            unsigned
              ? `AWS ${action} was not sent: the AWS profile in Harness Settings has no valid credentials. Sign in to it again and check the network.`
              : `AWS rejected ${action}. Check profile sign-in and permissions.`,
          )
        }
        // Credentials that never arrive would hold up every later call.
        if (abortSignal.aborted && pool.get(key)?.clients === used)
          pool.delete(key)
        throw new Error(
          `AWS ${action} failed. Check the AWS profile, region, image and network.`,
        )
      }
    }
  }
}

/** The clients every remote checkout of this process shares. */
export const connectAws = makeAwsConnector()

import {
  appendFileSync,
  copyFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"

const [, , service, action, ...args] = process.argv
const option = (name: string) => args[args.indexOf(`--${name}`) + 1]
const account = "123456789012"
const region = option("region")
// Deletion refers to a stack by its ARN.
const stackName = args.includes("--stack-name") ? option("stack-name") : ""
const name = stackName.split("/")[1] ?? stackName
const stack = `stack-${name}`
const stackId = `arn:aws:cloudformation:${region}:${account}:stack/${name}/id`
const pending = `change-set-${name}`
const changeSetId = `arn:aws:cloudformation:${region}:${account}:changeSet/${name}/id`
const send = (value: unknown) => process.stdout.write(JSON.stringify(value))
const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8"))
const lines = (file: string) =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []
const stacks = () =>
  readdirSync(".")
    .filter((file) => file.startsWith("stack-") && !file.endsWith(".inputs"))
    .map(readJson)
const imageArn = (image: string) =>
  `arn:aws:lambda:${region}:${account}:microvm-image:${image}`
/** AWS looks images up by ARN and refuses their names. */
const requestedImage = () => {
  const identifier = option("image-identifier")
  const image = identifier.split(":").at(-1) ?? ""
  if (identifier !== imageArn(image))
    fail("ValidationException", `Invalid ARN format: ${identifier}`)
  return image
}
function fail(Code: string, Message = "synthetic-secret"): never {
  process.stderr.write(JSON.stringify({ Code, Message }))
  process.exit(254)
}

appendFileSync("calls", `${JSON.stringify([service, action, ...args])}\n`)
if (action === process.env.DENY)
  fail("AccessDeniedException", process.env.DENIAL_MESSAGE)
switch (action) {
  case "get-caller-identity": {
    // "accounts" maps profiles to accounts. An empty one cannot sign in.
    const profile = args.find((arg) => arg.startsWith("--profile="))?.slice(10)
    const accounts = existsSync("accounts") ? readJson("accounts") : {}
    const Account = accounts[profile ?? ""] ?? account
    if (!Account) fail("ExpiredToken")
    send({ Account })
    break
  }
  case "get-microvm-image": {
    const image = requestedImage()
    if (!existsSync(`stack-${image}`)) fail("ResourceNotFoundException")
    send({
      imageArn: imageArn(image),
      name: image,
      state: process.env.IMAGE_STATE ?? "CREATED",
      latestActiveImageVersion:
        process.env.IMAGE_STATE === "CREATE_FAILED" ? undefined : "1.0",
    })
    break
  }
  case "get-microvm-image-version": {
    const inputs = readJson(`stack-${requestedImage()}.inputs`)
    const parameter = (key: string) =>
      inputs.args
        .find((arg: string) => arg.startsWith(`${key}=`))
        ?.slice(key.length + 1)
    send({
      cpuConfigurations: [{ architecture: parameter("Architecture") }],
      resources: [{ minimumMemoryInMiB: Number(parameter("MemoryMiB")) }],
      codeArtifact: { uri: parameter("ArtifactUri") },
    })
    break
  }
  case "list-microvms":
    send({ items: existsSync("microvms") ? readJson("microvms") : [] })
    break
  case "list-microvm-images":
    send({
      items: stacks()
        .filter(({ StackName }) => !StackName.endsWith("-build"))
        .map(({ StackName }) => ({ name: StackName, state: "CREATED" })),
    })
    break
  case "list-stack-resources": {
    const { Outputs = [] } = readJson(stack)
    const types: Record<string, string> = {
      Bucket: "AWS::S3::Bucket",
      BuildRoleArn: "AWS::IAM::Role",
      LogGroup: "AWS::Logs::LogGroup",
      ImageArn: "AWS::Lambda::MicrovmImage",
    }
    send({
      StackResourceSummaries: Outputs.flatMap(
        ({ OutputKey, OutputValue }: Record<string, string>) =>
          types[OutputKey]
            ? [
                {
                  ResourceType: types[OutputKey],
                  PhysicalResourceId: OutputValue,
                  ResourceStatus: "CREATE_COMPLETE",
                },
              ]
            : [],
      ),
    })
    break
  }
  case "list-objects-v2":
    send({ Contents: lines("objects").map((Key) => ({ Key })) })
    break
  case "delete-objects": {
    const { Objects } = JSON.parse(option("delete"))
    const keys = Objects.map(({ Key }: { Key: string }) => Key)
    writeFileSync(
      "objects",
      lines("objects")
        .filter((key) => !keys.includes(key))
        .map((key) => `${key}\n`)
        .join(""),
    )
    send({})
    break
  }
  case "delete-stack":
    if (name === process.env.FAIL_DELETE) break
    if (name.endsWith("-build") && lines("objects").length) break
    rmSync(stack)
    rmSync(`${stack}.inputs`, { force: true })
    appendFileSync("changes", `deleted ${name}\n`)
    break
  case "wait":
    if (existsSync(stack)) fail("WaiterError")
    break
  case "list-managed-microvm-image-versions":
    send({
      items: [
        { status: "DEPRECATED", imageVersion: "2" },
        {
          status: "AVAILABLE",
          imageVersion: process.env.BASE ?? "3",
          supportedCpuConfigurations: [
            { architecture: "ARM_64" },
            { architecture: "X86_64" },
          ],
        },
      ],
    })
    break
  case "describe-stacks":
    if (!stackName) {
      send({ Stacks: stacks() })
      break
    }
    if (!existsSync(stack))
      fail("ValidationError", `Stack with id ${name} does not exist`)
    send({ Stacks: [JSON.parse(readFileSync(stack, "utf8"))] })
    break
  case "list-change-sets":
    send({
      Summaries: existsSync(pending) ? [{ ChangeSetId: changeSetId }] : [],
    })
    break
  case "describe-change-set":
    if (option("change-set-name") !== changeSetId) fail("ChangeSetNotFound")
    send(JSON.parse(readFileSync(pending, "utf8")))
    break
  case "deploy": {
    const template = readFileSync(option("template-file"), "utf8")
    const support = template.includes("AWS::S3::Bucket")
    const identity = {
      StackName: name,
      StackId: stackId,
      Tags: [{ Key: "ManagedBy", Value: option("tags").split("=")[1] }],
    }
    if (
      name === process.env.DENY_EXECUTE ||
      name === process.env.FAIL_VALIDATION
    ) {
      writeFileSync(pending, JSON.stringify(identity))
      writeFileSync(
        stack,
        JSON.stringify({
          StackName: name,
          StackId: stackId,
          StackStatus: "REVIEW_IN_PROGRESS",
        }),
      )
      if (name === process.env.FAIL_VALIDATION) fail("ValidationError")
      fail("AccessDenied")
    }
    if (name === process.env.FAIL_STACK) {
      writeFileSync(
        stack,
        JSON.stringify({ ...identity, StackStatus: "ROLLBACK_COMPLETE" }),
      )
      fail("WaiterError")
    }
    // CloudFormation compares contents, not where the template file is.
    const inputs = JSON.stringify({
      template,
      args: args.filter((arg) => arg !== option("template-file")),
    })
    if (
      existsSync(`${stack}.inputs`) &&
      readFileSync(`${stack}.inputs`, "utf8") === inputs
    ) {
      if (!args.includes("--no-fail-on-empty-changeset")) fail("EmptyChangeSet")
      process.stdout.write("No changes to deploy.\n")
      break
    }
    const outputs = support
      ? {
          Bucket: "private-build",
          BuildRoleArn: `arn:aws:iam::${account}:role/build`,
          LogGroup: "/ready-for-agent/microvm-build",
        }
      : {
          ImageArn: imageArn(name),
          ImageVersion: process.env.OMIT_VERSION
            ? undefined
            : (process.env.VERSION ?? "1.0"),
        }
    writeFileSync(`${stack}.inputs`, inputs)
    writeFileSync(
      stack,
      JSON.stringify({
        ...identity,
        Outputs: Object.entries(outputs).map(([OutputKey, OutputValue]) => ({
          OutputKey,
          OutputValue,
        })),
      }),
    )
    appendFileSync("changes", `${name}\n`)
    process.stdout.write(`Successfully deployed stack ${name}\n`)
    break
  }
  case "put-object":
    copyFileSync(option("body"), "uploaded.zip")
    if (!lines("objects").includes(option("key")))
      appendFileSync("objects", `${option("key")}\n`)
    break
  default:
    fail("UnexpectedOperation")
}

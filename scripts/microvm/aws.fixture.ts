import {
  appendFileSync,
  copyFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs"

const [, , service, action, ...args] = process.argv
const option = (name: string) => args[args.indexOf(`--${name}`) + 1]
const account = "123456789012"
const region = option("region")
const name = option("stack-name")
const stack = `stack-${name}`
const stackId = `arn:aws:cloudformation:${region}:${account}:stack/${name}/id`
const pending = `change-set-${name}`
const changeSetId = `arn:aws:cloudformation:${region}:${account}:changeSet/${name}/id`
const send = (value: unknown) => process.stdout.write(JSON.stringify(value))
function fail(Code: string, Message = "synthetic-secret"): never {
  process.stderr.write(JSON.stringify({ Code, Message }))
  process.exit(254)
}

appendFileSync("calls", `${JSON.stringify([service, action, ...args])}\n`)
if (action === process.env.DENY)
  fail("AccessDeniedException", process.env.DENIAL_MESSAGE)
switch (action) {
  case "get-caller-identity":
    send({ Account: account })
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
        JSON.stringify({ StackId: stackId, StackStatus: "REVIEW_IN_PROGRESS" }),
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
    const inputs = JSON.stringify({ template, args })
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
          ImageArn: `arn:aws:lambda:${region}:${account}:microvm-image:${name}`,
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
    break
  default:
    fail("UnexpectedOperation")
}

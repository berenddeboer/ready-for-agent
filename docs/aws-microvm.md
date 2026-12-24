# Provision a Lambda MicroVM worker image

Use a trusted [prepared checkout](../CONTRIBUTING.md#install-with-mise), the
pinned Bun version and AWS CLI v2 with `lambda-microvms` and JSON error support
(tested with 2.44.5). Authenticate an administrative profile. This proof of
concept assumes one operator running setup sequentially. Manage the images
through their CloudFormation stacks; concurrent runs and manual image changes
in AWS are unsupported.

Choose a region in the standard `aws` partition where Lambda MicroVMs are
available. Setup uses an `arn:aws:lambda:` base image ARN, so it does not
support AWS GovCloud (US) or AWS China regions.

```sh
bun scripts/provision-aws.ts --profile build-admin --account 123456789012 \
  --region ap-southeast-2 --architecture ARM_64 --memory-mib 4096
```

Replace the profile and account. Quote names with spaces, for example
`--profile 'build admin'`. For names starting with a hyphen, use an equals
sign, for example `--profile=-build-admin`. Setup verifies the account with
STS before writing.
Sydney, ARM64 and 4096 MiB (2 baseline vCPU) are the defaults.
`X86_64` and 512, 1024, 2048 or 8192 MiB are also supported where available.

1. Deploy the shared regional [support stack](../scripts/microvm/build.yaml),
   `ready-for-agent-microvm-build`. It owns a private S3 bucket, a build role
   and the `/ready-for-agent/microvm-build` CloudWatch log group.
2. Select the latest available compatible `al2023-1` base and upload the ZIP
   under `worker/<sha256>.zip`. It contains the Dockerfile, bundled checkout
   service, Machine worker and its WebAssembly dependency.
3. Deploy the [image stack](../scripts/microvm/image.yaml) for the selected
   architecture and memory size, for example `ready-for-agent-arm-64-4096`.
   CloudFormation manages the [MicroVM image](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-lambda-microvmimage.html),
   waits for deployment and handles rollback. All image and runtime lifecycle
   hooks are disabled. The worker remains unpaired; keep the checkout,
   credentials and pairing material out of setup.

Repeat the command to apply a new worker package or managed base version.
Identical packages use the same S3 key. An empty change set succeeds without
rebuilding the image. Keep the stacks' `ManagedBy` tags intact.

Progress goes to stderr. Save the JSON from stdout. Use the MicroVM image
ARN (`imageArn`) and its active version (`imageVersion`) together to select
the image. `stackId` identifies the support stack and `imageStackId`
identifies the image stack. The output also records the target, size, base,
artifact, bucket, build role and log group. Setup does not launch a MicroVM
or change Harness settings.

## Remote Work Items

Start one with the `implementRemotely` GraphQL mutation. There is no action in
the issue menu yet. The request is rejected, without creating a Work Item or a
MicroVM, unless remote execution is configured, GitHub is the Issue Tracker,
OpenCode is the effective Agent Backend and the default branch has a root
`mise.toml` with a `bootstrap` task. The usual start rules also apply.

A remote Work Item takes no local machine capacity. It launches and bootstraps
its MicroVM, then implements, runs the pre-commit hook and reviews there with
the usual models and limits. The OpenCode server and the Session history stay
on the Harness host. For now it stops at Commit with a failed Step Run because
publishing from a MicroVM is not supported yet. **The MicroVM keeps running
and accruing charges** until you Reset the Work Item, stop the Harness normally
or its lifetime ends. Abandon does not terminate it yet. An Issue that needs no
repository change is closed as usual, which also ends its MicroVM.

The Session can only use tools that work in its checkout. Keymaxxer, browser
and other MCP tools run on the Harness host, so they are refused. The agent
receives the stored Issue title and body, but not its comments.

If the MicroVM disconnects, the running step fails with "is not connected" and
nothing falls back to the host. The Harness cannot reconnect yet, including
after a restart; Reset the Work Item to start again on a new MicroVM.

Redeploy the worker image after upgrading. Older images predate checkout
startup, or do not give agent commands and hooks the tools installed by
`mise install`. The Harness uses the active version of the image matching its saved
region, architecture and memory. Runtime uses the saved profile and maximum
lifetime. A launch opens AWS HTTP ingress and internet
egress; the Machine connection reaches the authenticated AWS endpoint from
the host. The OpenCode listener stays on loopback.

Launch requires the Repository's GitHub token in Keymaxxer. The host also needs
`curl` and AWS CLI v2. The GitHub default branch must contain a root `mise.toml`
with a `bootstrap` task. The Harness clones that branch's commit into a fresh
checkout, creates the ordinary implementation branch, and runs `mise install`
then `mise run bootstrap`. The token retains its GitHub expiry.

Each launch is recorded against its Work Item in the Harness database with
the VM identity, settings and last observed state. A journal of the launch
request and AWS observations, without credentials, is saved under
`${XDG_STATE_HOME:-$HOME/.local/state}/ready-for-agent/microvm-attempts/`.
Failed or interrupted startup terminates the VM if one was identified. Reset
and retrying a launch first terminate any MicroVM still recorded as running. If termination
cannot be confirmed, check the reported VM in AWS.

## Access

Use separate AWS profiles for setup and routine operation.

- **Administrator:** allow `cloudformation:DescribeStacks`,
  `cloudformation:GetTemplateSummary`, `cloudformation:CreateChangeSet`,
  `cloudformation:ListChangeSets`, `cloudformation:DescribeChangeSet` and
  `cloudformation:ExecuteChangeSet` for the stacks and their change sets.
  Both deployments pass the `ManagedBy` tag to
  [CreateChangeSet](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awscloudformation.html#list_cloudformation-operation-CreateChangeSet).
  Grant `cloudformation:TagResource` and `cloudformation:UntagResource`
  on the stacks and their change sets.
  For troubleshooting, allow `cloudformation:DescribeEvents` on change sets
  and `cloudformation:DescribeStackEvents` on stacks. The CLI uses
  `CAPABILITY_IAM` for the support stack. Allow creation,
  inspection, tagging, updates and rollback of its bucket and public access
  block, log group, IAM role and inline policy. Allow `s3:PutObject` under
  the bucket's `worker/` prefix and `iam:PassRole` for the build role to
  `lambda.amazonaws.com`. Grant `logs:FilterLogEvents` on the build log group.
- **Image deployment:** the administrative profile needs
  `lambda:ListManagedMicrovmImageVersions` for the managed base. Grant
  [`lambda:CreateMicrovmImage`](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awslambda.html#list_lambda-action-CreateMicrovmImage)
  in a separate administrator-only statement with `"Resource": "*"` because
  AWS does not support scoping this action to an image ARN.
  For the target image, allow `lambda:UpdateMicrovmImage`,
  `lambda:GetMicrovmImage`, `lambda:GetMicrovmImageVersion`,
  `lambda:DeleteMicrovmImageVersion`, `lambda:DeleteMicrovmImage`,
  `lambda:TagResource`, `lambda:UntagResource` and `lambda:ListTags`.
  CloudFormation needs deletion permissions for rollback as well as cleanup.
- **Build role:** Lambda assumes this role to read the worker ZIP and write
  build logs. The support template limits access to those resources.
- **Routine operator:** grant `lambda:GetMicrovmImage`,
  `lambda:GetMicrovmImageVersion`, `lambda:RunMicrovm`, `lambda:GetMicrovm`,
  `lambda:CreateMicrovmAuthToken`, `lambda:SuspendMicrovm`,
  `lambda:ResumeMicrovm` and `lambda:TerminateMicrovm` for the selected
  image. No CloudFormation, S3, IAM, image write or role passing access is
  needed. Omit the execution role when launching.

Both profiles need `lambda:PassNetworkConnector` for managed internet
egress. The routine profile also uses it for AWS HTTP ingress. [AWS lists no resource type for this action](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awslambda.html#list_lambda-action-PassNetworkConnector),
so grant it in a separate statement with `"Resource": "*"`.

## Verify, retry or clean up

To check the ZIP locally without AWS, use Docker with internet access and
support for the target platform. The Dockerfile checks Git, the shell, mise,
Bun and the worker's rejection of missing pairing input.

```sh
bun scripts/provision-aws.ts --verify-local
bun scripts/provision-aws.ts --verify-local --architecture X86_64
```

### Diagnose a failed deployment

For an access denial, check the administrative profile's session and any IAM
action named in the error. If AWS rejects `CreateChangeSet` before creating
a change set, there are no CloudFormation events for that attempt. Check the
change-set and tagging permissions above, then retry setup.

After account verification, `Failed step:` identifies where setup stopped.
For a failed upload, check `s3:PutObject` on the reported key and the bucket
owner.
For a stack failure, use the profile, region and stack name printed by setup:

```sh
stack=ready-for-agent-arm-64-4096
aws --profile build-admin --region ap-southeast-2 cloudformation \
  describe-stacks --stack-name "$stack" --query 'Stacks[0].[StackId,CreationTime,StackStatus,Tags]'
aws --profile build-admin --region ap-southeast-2 cloudformation \
  list-change-sets --stack-name "$stack" \
  --query 'Summaries[].[CreationTime,Status,ChangeSetId,StatusReason]'
```

[Pre-deployment validation](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/validate-stack-deployments.html)
can fail before any resource events or build logs exist. Match the change set
to the failed attempt by time and status. Copy its `ChangeSetId` ARN below
to see the reason and the failing resource or property:

```sh
change_set='REPLACE_WITH_CHANGE_SET_ARN'
aws --profile build-admin --region ap-southeast-2 cloudformation \
  describe-change-set --change-set-name "$change_set" \
  --query '[StackId,Tags,Status,StatusReason]'
aws --profile build-admin --region ap-southeast-2 cloudformation \
  describe-events --change-set-name "$change_set" \
  --query 'OperationEvents[].[LogicalResourceId,ValidationPath,ValidationStatusReason]'
```

If execution started, check the first resource failure and, for an image
build, the build role's trust, ZIP access and outbound downloads:

```sh
aws --profile build-admin --region ap-southeast-2 cloudformation \
  describe-stack-events --stack-name "$stack"
aws --profile build-admin --region ap-southeast-2 logs \
  filter-log-events --log-group-name /ready-for-agent/microvm-build
```

### Retry safely

Correct the cause and let CloudFormation finish or roll back. Keep the shared
support resources and artifacts when retrying an image build.

- `REVIEW_IN_PROGRESS`: the first deployment left a placeholder. Retry setup.
  If the stack is untagged, setup checks that at least one change set exists
  and every change set matches the stack ID and has
  `ManagedBy=ready-for-agent-microvm`. If setup cannot confirm ownership,
  inspect the stack and change sets above. Only remove an abandoned placeholder
  after confirming the account, region, stack ID and creation time match your
  failed setup and no unrelated change sets would be lost. If in doubt, leave
  it intact and check with the account administrator.
- `ROLLBACK_COMPLETE`: initial creation failed. Delete only the failed setup
  stack and wait for deletion before retrying.
- `UPDATE_ROLLBACK_FAILED`: keep the stack. Check the stack events and fix
  the resource or permission that blocked rollback. An administrator with
  `cloudformation:ContinueUpdateRollback` on the affected stack can then
  [continue the rollback](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-updating-stacks-continueupdaterollback.html).
  Use the verified stack ARN and repeat the status check until it reaches
  `UPDATE_ROLLBACK_COMPLETE`. If rollback fails again, check the new events.

  ```sh
  stack_id='REPLACE_WITH_VERIFIED_STACK_ARN'
  aws --profile build-admin --region ap-southeast-2 cloudformation \
    continue-update-rollback --stack-name "$stack_id"
  aws --profile build-admin --region ap-southeast-2 cloudformation \
    describe-stacks --stack-name "$stack_id" --query 'Stacks[0].StackStatus'
  ```

- `UPDATE_ROLLBACK_COMPLETE`: rerun setup with the existing stack.

For an abandoned placeholder or failed initial creation, use the verified
`StackId` ARN with the deletion commands below. Setup never deletes stacks
on its own.

### Manage storage costs

The regional support stack shares one log group across image sizes and
architectures. Reruns reuse it. Build logs do not expire automatically.
If you need a retention limit, set `RetentionInDays` on `BuildLogs` in the
support template according to your log policy before deploying. Shortening
retention also affects existing logs. The administrator needs
`logs:PutRetentionPolicy` to set the limit and `logs:DeleteRetentionPolicy`
to remove it.

Each distinct worker ZIP adds one S3 object. To prune old ZIPs, check the
`ArtifactUri` parameter of **every** image stack in the region and keep
those objects. Also keep ZIPs needed by pending changes, retries or rollbacks.
With `s3:ListBucket` and `s3:DeleteObject`, delete only individual objects
under `worker/` that you have confirmed are unused. Age alone does not
identify unused packages.

### Remove resources

Stored artifacts, snapshots and logs can incur charges. For removal, use
an administrator with `cloudformation:DeleteStack` and permission to remove
the managed resources. Confirm no jobs depend on the selected image. Delete
its **image stack** by ARN and wait for deletion:

```sh
stack_id='REPLACE_WITH_VERIFIED_STACK_ARN'
aws --profile build-admin --region ap-southeast-2 cloudformation \
  delete-stack --stack-name "$stack_id"
aws --profile build-admin --region ap-southeast-2 cloudformation \
  wait stack-delete-complete --stack-name "$stack_id"
```

Only after deleting **all** image stacks in that region, empty the reported
artifact bucket (`s3:ListBucket` and `s3:DeleteObject`), then delete
`ready-for-agent-microvm-build` using the same stack commands. This removes
the shared bucket, role and logs. Check stack events if deletion fails.

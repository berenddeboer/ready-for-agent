# Provision a Lambda MicroVM worker image

Remote execution needs a MicroVM image in your AWS account. The installed CLI
builds it from the settings saved in the Harness:

```sh
ready-for-agent sandbox status
ready-for-agent sandbox deploy --profile build-admin
```

Before the first deployment:

1. Install AWS CLI v2 with `lambda-microvms` and JSON error support (tested
   with 2.44.5) on the machine where you run the command.
2. Set up the [runtime and deployment profiles](#access) and sign in to both,
   for example with `aws sso login --profile build-admin`.
3. Start the Harness with `ready-for-agent --experimental` and save
   **Settings > Remote execution**: AWS profile, region, architecture, baseline
   capacity and lifetime. Saving changes nothing in AWS.

The commands read those settings from the running Harness each time
(`READY_FOR_AGENT_GRAPHQL_URL` selects another one), so they need no other
flags. Deploy again after changing the region, architecture or capacity. The
lifetime applies when a MicroVM starts and needs no deployment.

| Option | Effect |
| --- | --- |
| `--profile NAME` | Use this AWS profile once, for example an administrative one. Settings keep the runtime profile. Without it, the saved profile is used. |
| `--account ID` | Stop unless the profile belongs to this account. Meant for automation. |

Quote names with spaces, for example `--profile 'build admin'`. For names
starting with a hyphen, use an equals sign: `--profile=-build-admin`.

Every command first verifies with STS that the profile and the saved profile
belong to the same account, so both must be signed in on this machine. When
that fails nothing is changed.

This proof of concept assumes one operator running setup sequentially. Manage
the images through these commands or their CloudFormation stacks; concurrent
runs and manual image changes in AWS are unsupported. Regions outside the
standard `aws` partition, such as AWS GovCloud (US) and AWS China, are not
supported.

### Deploy

`sandbox deploy` shows the account, profile, region and image configuration,
and then:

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

The worker and templates come with the CLI release, so repeat the command after
upgrading Ready for Agent. That also applies a newer managed base version. It
recognises existing stacks. Identical packages use the same S3 key, and an
empty change set succeeds without rebuilding the image. Keep the stacks'
`ManagedBy` tags intact.

Progress goes to stderr and one JSON document to stdout. It contains the ARN
(`imageArn`) and active version (`imageVersion`) of the image, the target, base,
artifact, bucket, build role and log group. `stackId` identifies the support
stack and `imageStackId` the image stack. Deploying never launches a MicroVM
and does not change Harness settings.

On failure the exit code is 1 and the last line on stderr is a JSON document
with an error code, the reason and the failed step. See
[Verify, retry or clean up](#verify-retry-or-clean-up).

### Check the image

`sandbox status` changes nothing and needs only the
[runtime policy](#runtime-policy). Its JSON gives the target, a `state` and the
`nextAction`, if any:

| State | Meaning |
| --- | --- |
| `ready` | The Harness can launch the active version. `workerMatchesCli` is `false` when it was built by another release; deploy to update it. |
| `absent` | There is no image for these settings, or AWS is deleting it. |
| `building` | AWS is building it. An earlier active version stays in use. |
| `failed` | The build failed, or the image does not match the settings. |
| `inaccessible` | The profile may not read the image, so its state is unknown. The exit code is 1. |

## Remote Work Items

Pick **Implement remotely** from an Issue's kebab menu on Repos, call the MCP
`intake` tool with [`remote: true`](command-reference.md#implement-an-issue-remotely),
or use the `implementRemotely` GraphQL mutation. The menu shows the action only when the
Harness was started with `--experimental`, remote execution is configured,
GitHub is the Issue Tracker and OpenCode is the effective Agent Backend. If
anything else is missing, such as the bootstrap task, the start is refused with
the reason and can be retried. Remote Work Items carry a **Remote** badge.

The request is rejected, without creating a Work Item or a MicroVM, unless
remote execution is configured, GitHub is the Issue Tracker, OpenCode is the
effective Agent Backend and the default branch has a root `mise.toml` with a
`bootstrap` task. The usual start rules also apply.

The first start in a Repository fetches the default branch to check the
`bootstrap` task, which can take a while in a large Repository. Later starts
reuse a successful check until the Harness restarts, or the Repository or the
remote execution settings change. A failed check is repeated on the next start.

A remote Work Item takes no local machine capacity. It launches and bootstraps
its MicroVM, then implements, runs the pre-commit hook and reviews there with
the usual models and limits. The OpenCode server and the Session history stay
on the Harness host.

The MicroVM also commits and pushes, running the repository's Git hooks. Commits
use the Git `user.name` and `user.email` that apply to the Repository on the
Harness host; a launch fails when either is missing. The Harness itself opens
the draft pull request, watches its checks, marks it ready, and applies the
Merge Policy. An Issue that needs no repository change is closed without a pull
request.

Completing a Work Item terminates its MicroVM and waits for AWS to confirm it.
If AWS does not, the Work Item stays at Local Cleanup with the VM's identity in
the error, and Retry repeats only the cleanup. The Session history, statistics
and launch journal are kept.

Failed checks and merge conflicts are repaired in the same checkout and Session.
The Harness passes the end of each failed check's log to the agent, fetches the
pull request into the checkout, and pushes the repair from there with the
repository's Git hooks. The existing pull request is updated and its checks are
watched again. A repair that fails gets one recovery attempt. After that, a
failed check stops the step and a conflict needs a person. Once you fix either
on the pull request, the Work Item can continue without its MicroVM: use Retry
after a failed step, or Retry checks when a check was handed to you. A conflict
that was handed to you continues by itself once cleared.

The agent can read the pull request with `gh`. The Harness reruns checks and
updates the pull request, so the agent is told to leave both alone.

Automated reviews are assessed as they are for local work. The Harness reads the
reviewer's pull request comments, formal reviews and inline comments from GitHub
and passes the text to the agent as untrusted data.

- After a clean review, or one without blocking feedback, the Merge Policy and
  all other merge conditions apply as usual.
- When feedback needs a change, the agent commits it, the Harness pushes it and
  waits for fresh checks.
- An unfinished review of the current commit is rerun within the same limits as
  for local work.
- A finding that only a person can settle goes to Needs Human with the reason.

A review counts only for the commit it was made on. The Harness reads it again
after the assessment and starts over when the review or the pull request changed.
The Work Item goes to Needs Human, with the reason, when a reviewer ran but its
output is missing, cannot be tied to that run, cannot be read, or is longer than
100,000 characters including the pull request description. **Retry checks**
assesses the latest review. You can also merge the pull request yourself; the
Harness then completes the Work Item.

Remaining limitations:

- A reviewer that posts nothing when it finds nothing always needs a person,
  because a successful review job alone does not show a clean review. Configure
  it to post its conclusion.
- Only the [recognized reviewers](../packages/github-service/src/lib/automated-review-evidence.ts)
  are read. The agent does not see replies from people, so answer a question in
  the Session before Retry checks.
- When no reviewer ran on the current commit, the agent checks the findings of
  the earlier review against it.
- The agent does not edit the pull request's description or comment on it. Its
  reasons for declining feedback are in the Session.

**The Harness suspends a MicroVM that nothing has used for a minute.** That
covers waiting for checks, Pause, a handoff to a person, Provider Recovery and a
failed step, once the active command has finished. The Harness watches GitHub
from the host, so polling does not wake the MicroVM. The next step that needs
the checkout resumes the same MicroVM, with its files and Session. Suspension
stops baseline compute charges; snapshot charges can still apply.

A MicroVM still runs during an active step, including while its Agent Turn waits
for capacity or for an answer to a question the agent asked in the Session.

Suspension does not extend the maximum lifetime. When it ends, the next step
that needs the checkout fails and says that unpushed work is lost, and whether
the implementation branch was pushed. Nothing starts a replacement by itself,
and Autonomous Retry does not either. Your next Retry does:

- It clones again and bootstraps, on the pushed implementation branch when there
  is one and otherwise on the default branch, where implementation starts over.
- The same Session continues. The agent is told that unpushed files are gone.
- An existing pull request is kept. Retry first checks it again and only starts
  a new MicroVM when a repair, a review or a risk assessment needs one.

Retry after any other failure uses the original MicroVM, with its uncommitted
files. The one exception is a MicroVM with an
[outdated worker image](#recover-after-a-worker-upgrade).

### Recover after a worker upgrade

A MicroVM keeps the worker image it was launched with. When that image cannot
receive your current GitHub login, the step fails with "runs an earlier worker
image". Do not Reset the Work Item: that closes its pull request. Instead:

1. Decide whether you need anything that was not pushed. Those files and commits
   exist only on that MicroVM and are lost when it is replaced.
2. Run `ready-for-agent sandbox deploy`, and check with `sandbox status` that
   the image is `ready` and `workerMatchesCli` is `true`.
3. Use Retry. The Work Item, its history, pull request and Session are kept.

With a pull request, Retry first checks it again and replaces the MicroVM only
when a repair, a review or a risk assessment needs a checkout. The new one starts
from the pushed branch and implementation is not repeated. Without a pull
request, Retry replaces the MicroVM at once and implementation runs again, from
the pushed branch if there is one.

The old MicroVM is ended only once the new one works. When the active image is
still the one the old MicroVM runs, Retry launches nothing. When it is another
one that cannot receive the login either, the new MicroVM is terminated. In both
cases the step fails with the same advice, the old MicroVM is kept until its
lifetime ends, and you can Retry after deploying. If AWS does not confirm that the
old MicroVM ended after a successful replacement, work continues on the new one
and Local Cleanup ends the old one. Only your Retry starts a replacement;
Autonomous Retry can at most repeat one that failed for another reason, such as
its bootstrap. A lost connection or a rejected login never causes one.

Abandon and Reset end the MicroVM first and discard unpushed changes. If AWS does
not confirm the termination, the Work Item stays, the error names the MicroVM,
and you can repeat the action. Abandon needs a running step to be stopped first
and keeps the history. Reset stops the step itself and erases the history, but
keeps the MicroVM's usage records.

The Session can only use tools that work in its checkout. Browser
and other MCP tools run on the Harness host, so they are refused. The agent
receives the stored Issue title and body, but not its comments.

If the MicroVM disconnects, for example because the laptop slept or lost its
network, the running step fails with "is not connected" and its commands are
stopped. Nothing falls back to the host. Retry checks the MicroVM's state in
AWS, resumes it if needed and reconnects to the same checkout.

Stopping the Harness normally suspends its MicroVMs; one that is still being
prepared is terminated. After a crash, the next start reconnects to a MicroVM
that has work and suspends the others. Until the Harness runs again and reaches
AWS, a MicroVM it left running keeps accruing charges, up to its lifetime.

A Work Item that already has a pull request can finish without its MicroVM,
unless it needs a repair that you do not make yourself, an automated review has
to be assessed, or the Merge Policy asks the agent to assess the risk.

The Harness sends your current GitHub login each time it connects to a MicroVM.
If GitHub rejects it, the step fails and says so. Sign in again or change the
login, then use Retry.

Redeploy the worker image after upgrading, with `ready-for-agent sandbox
deploy`. Older images predate checkout
startup, ignore a pushed implementation branch, do not give agent commands and hooks the tools installed by
`mise install`, or refuse to reconnect after a suspension. Images from before the GitHub CLI login
cannot receive a newer login; the Harness refuses to launch those, and
[Retry replaces their MicroVMs](#recover-after-a-worker-upgrade). The Harness uses the active version of the image matching its saved
region, architecture and memory. Runtime uses the saved profile and maximum
lifetime. A launch opens AWS HTTP ingress and internet
egress; the Machine connection reaches the authenticated AWS endpoint from
the host. The OpenCode listener stays on loopback.

Launch requires a [GitHub CLI login](#github-access) and an AWS profile that is
signed in on the host. The Harness calls AWS itself, without the AWS CLI; you only
need the CLI for `ready-for-agent sandbox` and to sign in with `aws sso login`. It
uses the credentials of the saved profile, follows `HTTPS_PROXY` and `NO_PROXY`,
and notices a new sign-in or a changed profile without a restart. A
`source_profile` or `sso-session` that the profile refers to must have a name
without spaces. If your network needs its own certificate authority, start the
Harness with `NODE_EXTRA_CA_CERTS` set to the certificate file; it ignores
`AWS_CA_BUNDLE` and `ca_bundle`. The GitHub default branch must contain a root
`mise.toml` with a `bootstrap` task. The Harness clones that branch's commit into a fresh
checkout, creates the ordinary implementation branch or continues the pushed one,
and runs `mise bootstrap`. That installs the system packages, then the tools,
then runs the `bootstrap` task.

The worker image is a minimal Amazon Linux 2023 with little more than Git, `gh`,
curl, Bun and mise. Declare whatever else the Repository needs in its `mise.toml`:

```toml
[bootstrap.packages]
"dnf:libatomic" = "latest" # Node 26 does not start without it
"dnf:zip" = "latest"

[tasks.bootstrap]
run = "bun install --frozen-lockfile"
```

mise skips `dnf` packages on machines without `dnf`. The worker has no Docker, so
tests that start containers cannot run there.

Select the **Remote** badge to see each MicroVM's state, running and suspended
time, remaining lifetime and estimated baseline compute cost in US dollars, with
the gross savings from suspension. The figures are there before the first Agent
Turn and stay after the MicroVM ends. They come from the periods the Harness
observed and the AWS list prices recorded at launch, not from an AWS invoice.
Burst usage, snapshots and data transfer are excluded, and model costs are shown
separately under Session usage. "Unknown" means there is no record, for example
of the prices of MicroVMs launched before the Harness recorded them.
**Statistics** shows the [totals and the average per completed Work
Item](timing-statistics.md#remote-execution).

Each launch is recorded against its Work Item in the Harness database with
the VM identity, settings, rates, last observed state and the periods it was observed
running and suspended. A journal of the launch
request and AWS observations, without credentials, is saved under
`${XDG_STATE_HOME:-$HOME/.local/state}/ready-for-agent/microvm-attempts/`.
Failed or interrupted startup terminates the VM if one was identified. Reset
and retrying a launch first terminate any MicroVM still recorded as running. If termination
cannot be confirmed, check the reported VM in AWS.

## GitHub access

**A MicroVM gets your own GitHub token, with all of its permissions in every
repository it can reach, for as long as the token is valid.** Code in the
repository can read the token and has internet access, so use remote execution
only for repositories you trust.

The Harness takes the token from the active GitHub CLI account on its host
(`gh auth status --hostname github.com`), or from `GH_TOKEN` or `GITHUB_TOKEN`
when it was started with one. To give remote work less access, start the Harness
with `GH_TOKEN` set to a narrower token; its own local work then uses it too.
Start the OpenCode service with it as well for local agents. See
[Forge token scopes](forge-token-scopes.md) for what the workflow needs.

The token travels in the body of a request over the authenticated AWS HTTPS
endpoint, only to the MicroVM of that Work Item. There it is kept in a file only
the worker's user can read, for Git and `gh`. The Harness does not save or log
it. It is gone when the MicroVM is terminated, but stays valid on GitHub. If you
think it leaked, revoke the GitHub CLI under **Settings > Applications** on
GitHub and sign in again.

## OpenCode

Remote work uses your shared OpenCode service, or the server in
`READY_FOR_AGENT_OPENCODE_SERVER` when that is on the Harness host. Enable its
Machine support in the OpenCode configuration, usually
`~/.config/opencode/opencode.json`:

```json
{ "experimental": { "machines": true } }
```

The Harness reports when this is missing. It does not change the configuration.

## Access

Use two AWS profiles, so that operators who run jobs never hold deploy access:

- **Deployment profile** (`build-admin` in the examples): for the few
  administrators who run setup, repair stacks or remove them. Attach the
  deployment policy, plus the diagnosis, recovery and teardown policy when
  needed.
- **Runtime profile** (`rfa-operator` in the examples): for the Harness host.
  Attach only the runtime policy and select this profile in the Harness's
  remote execution settings.

Back each profile with a different IAM role or IAM Identity Center permission
set. Two profiles that resolve to the same identity give no separation.

### Whose permissions are used

- **CloudFormation uses the deploying caller's permissions.** Setup supplies
  no [CloudFormation service role](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-iam-servicerole.html),
  so submitting a change set is not enough. The caller also needs permission
  to create every resource in the templates, and to delete them because a
  failed creation rolls back with the same permissions. For example, without
  `logs:CreateLogGroup` the support stack fails, and without
  `logs:DeleteLogGroup` its rollback can fail too.
- **Lambda uses the build role** created by the support stack, only to read
  the worker ZIP and write build logs. The deploying caller passes this role
  to Lambda but does not assume it.
- **Setup does not use AWS CDK.** No CDK bootstrap stack or roles are needed.

### Example values

All identifiers in the policies are synthetic. Replace them consistently:

| Example value | Replace with |
| --- | --- |
| `123456789012` | Your account ID |
| `ap-southeast-2` | Your region, in ARNs and conditions |
| `ready-for-agent-arm-64-4096` | Your image: `ready-for-agent-<arm-64 or x86-64>-<memory MiB>` |

The image and its stack share a name. To allow more image sizes, add the ARNs
of each one. Keep the other names: setup fixes the support stack and log group
names, and CloudFormation adds a random suffix to the bucket and role names,
hence their trailing `*`.

### Deployment policy

This covers a normal deployment, updates and automatic rollback.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DeployStacks",
      "Effect": "Allow",
      "Action": [
        "cloudformation:DescribeStacks",
        "cloudformation:GetTemplateSummary",
        "cloudformation:CreateChangeSet",
        "cloudformation:ListChangeSets",
        "cloudformation:DescribeChangeSet",
        "cloudformation:ExecuteChangeSet"
      ],
      "Resource": [
        "arn:aws:cloudformation:ap-southeast-2:123456789012:stack/ready-for-agent-microvm-build/*",
        "arn:aws:cloudformation:ap-southeast-2:123456789012:stack/ready-for-agent-arm-64-4096/*"
      ]
    },
    {
      "Sid": "TagStacksAndChangeSets",
      "Effect": "Allow",
      "Action": ["cloudformation:TagResource", "cloudformation:UntagResource"],
      "Resource": [
        "arn:aws:cloudformation:ap-southeast-2:123456789012:stack/ready-for-agent-microvm-build/*",
        "arn:aws:cloudformation:ap-southeast-2:123456789012:stack/ready-for-agent-arm-64-4096/*",
        "arn:aws:cloudformation:ap-southeast-2:123456789012:changeSet/awscli-cloudformation-package-deploy-*/*"
      ]
    },
    {
      "Sid": "ManageArtifactBucket",
      "Effect": "Allow",
      "Action": [
        "s3:CreateBucket",
        "s3:DeleteBucket",
        "s3:ListBucket",
        "s3:GetBucketPublicAccessBlock",
        "s3:PutBucketPublicAccessBlock",
        "s3:GetBucketTagging",
        "s3:PutBucketTagging",
        "s3:ListTagsForResource",
        "s3:TagResource",
        "s3:UntagResource"
      ],
      "Resource": "arn:aws:s3:::ready-for-agent-microvm-build-artifacts-*"
    },
    {
      "Sid": "UploadWorkerPackage",
      "Effect": "Allow",
      "Action": "s3:PutObject",
      "Resource": "arn:aws:s3:::ready-for-agent-microvm-build-artifacts-*/worker/*"
    },
    {
      "Sid": "ManageBuildLogGroup",
      "Effect": "Allow",
      "Action": [
        "logs:CreateLogGroup",
        "logs:DeleteLogGroup",
        "logs:ListTagsForResource",
        "logs:TagResource",
        "logs:UntagResource"
      ],
      "Resource": [
        "arn:aws:logs:ap-southeast-2:123456789012:log-group:/ready-for-agent/microvm-build",
        "arn:aws:logs:ap-southeast-2:123456789012:log-group:/ready-for-agent/microvm-build:*"
      ]
    },
    {
      "Sid": "ManageBuildRole",
      "Effect": "Allow",
      "Action": [
        "iam:CreateRole",
        "iam:GetRole",
        "iam:UpdateRole",
        "iam:UpdateAssumeRolePolicy",
        "iam:DeleteRole",
        "iam:PutRolePolicy",
        "iam:GetRolePolicy",
        "iam:DeleteRolePolicy",
        "iam:ListRolePolicies",
        "iam:ListAttachedRolePolicies",
        "iam:TagRole",
        "iam:UntagRole"
      ],
      "Resource": "arn:aws:iam::123456789012:role/ready-for-agent-microvm-build-BuildRole-*"
    },
    {
      "Sid": "PassBuildRoleToLambda",
      "Effect": "Allow",
      "Action": "iam:PassRole",
      "Resource": "arn:aws:iam::123456789012:role/ready-for-agent-microvm-build-BuildRole-*",
      "Condition": {
        "StringEquals": { "iam:PassedToService": "lambda.amazonaws.com" }
      }
    },
    {
      "Sid": "SelectManagedBaseImage",
      "Effect": "Allow",
      "Action": "lambda:ListManagedMicrovmImageVersions",
      "Resource": "arn:aws:lambda:ap-southeast-2:aws:microvm-image:al2023-1"
    },
    {
      "Sid": "ManageWorkerImage",
      "Effect": "Allow",
      "Action": [
        "lambda:GetMicrovmImage",
        "lambda:GetMicrovmImageVersion",
        "lambda:UpdateMicrovmImage",
        "lambda:DeleteMicrovmImageVersion",
        "lambda:DeleteMicrovmImage",
        "lambda:ListTags",
        "lambda:TagResource",
        "lambda:UntagResource"
      ],
      "Resource": "arn:aws:lambda:ap-southeast-2:123456789012:microvm-image:ready-for-agent-arm-64-4096"
    },
    {
      "Sid": "CreateWorkerImage",
      "Effect": "Allow",
      "Action": "lambda:CreateMicrovmImage",
      "Resource": "*",
      "Condition": {
        "StringEquals": { "aws:RequestedRegion": "ap-southeast-2" }
      }
    },
    {
      "Sid": "UseInternetEgressForBuild",
      "Effect": "Allow",
      "Action": "lambda:PassNetworkConnector",
      "Resource": "*",
      "Condition": {
        "StringEquals": { "aws:RequestedRegion": "ap-southeast-2" }
      }
    },
    {
      "Sid": "FindLogGroups",
      "Effect": "Allow",
      "Action": "logs:DescribeLogGroups",
      "Resource": "*",
      "Condition": {
        "StringEquals": { "aws:RequestedRegion": "ap-southeast-2" }
      }
    }
  ]
}
```

Treat this policy as administrative. It can write any inline policy to the
build role and pass that role to Lambda, so its holder could give the role
more access than they have themselves.

The resource actions cover the properties the current templates set. They come
from the AWS authorization reference and CloudFormation resource schemas, and
have not been tested as a complete policy in a live account. If you change a
template, or stack events name another action, add that action for the same
resource. For log retention, see [Manage storage costs](#manage-storage-costs).

### Diagnosis, recovery and teardown policy

Attach this to the deployment profile **as well as** the deployment policy,
permanently or only while needed. Deleting a stack also needs the resource
deletion actions in the deployment policy.

| Statement | Used for |
| --- | --- |
| `DiagnoseStacks`, `DiagnoseChangeSets`, `ReadBuildLogs` | Finding why a deployment failed |
| `ContinueFailedRollback` | Recovering a stack in `UPDATE_ROLLBACK_FAILED` |
| `DeleteStacks` | Clearing a failed first deployment, or teardown |
| `DeleteWorkerPackages` | Pruning old ZIPs, or emptying the bucket before teardown |
| `ListStackResources`, `FindDependents` | `sandbox destroy`: showing what would be removed, and finding running MicroVMs and other images |

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DiagnoseStacks",
      "Effect": "Allow",
      "Action": "cloudformation:DescribeStackEvents",
      "Resource": [
        "arn:aws:cloudformation:ap-southeast-2:123456789012:stack/ready-for-agent-microvm-build/*",
        "arn:aws:cloudformation:ap-southeast-2:123456789012:stack/ready-for-agent-arm-64-4096/*"
      ]
    },
    {
      "Sid": "DiagnoseChangeSets",
      "Effect": "Allow",
      "Action": "cloudformation:DescribeEvents",
      "Resource": "arn:aws:cloudformation:ap-southeast-2:123456789012:changeSet/awscli-cloudformation-package-deploy-*/*"
    },
    {
      "Sid": "ReadBuildLogs",
      "Effect": "Allow",
      "Action": "logs:FilterLogEvents",
      "Resource": [
        "arn:aws:logs:ap-southeast-2:123456789012:log-group:/ready-for-agent/microvm-build",
        "arn:aws:logs:ap-southeast-2:123456789012:log-group:/ready-for-agent/microvm-build:*"
      ]
    },
    {
      "Sid": "ContinueFailedRollback",
      "Effect": "Allow",
      "Action": "cloudformation:ContinueUpdateRollback",
      "Resource": [
        "arn:aws:cloudformation:ap-southeast-2:123456789012:stack/ready-for-agent-microvm-build/*",
        "arn:aws:cloudformation:ap-southeast-2:123456789012:stack/ready-for-agent-arm-64-4096/*"
      ]
    },
    {
      "Sid": "DeleteStacks",
      "Effect": "Allow",
      "Action": "cloudformation:DeleteStack",
      "Resource": [
        "arn:aws:cloudformation:ap-southeast-2:123456789012:stack/ready-for-agent-microvm-build/*",
        "arn:aws:cloudformation:ap-southeast-2:123456789012:stack/ready-for-agent-arm-64-4096/*"
      ]
    },
    {
      "Sid": "DeleteWorkerPackages",
      "Effect": "Allow",
      "Action": "s3:DeleteObject",
      "Resource": "arn:aws:s3:::ready-for-agent-microvm-build-artifacts-*/worker/*"
    },
    {
      "Sid": "ListStackResources",
      "Effect": "Allow",
      "Action": "cloudformation:ListStackResources",
      "Resource": [
        "arn:aws:cloudformation:ap-southeast-2:123456789012:stack/ready-for-agent-microvm-build/*",
        "arn:aws:cloudformation:ap-southeast-2:123456789012:stack/ready-for-agent-arm-64-4096/*"
      ]
    },
    {
      "Sid": "FindDependents",
      "Effect": "Allow",
      "Action": [
        "cloudformation:DescribeStacks",
        "cloudformation:ListStacks",
        "lambda:ListMicrovms",
        "lambda:ListMicrovmImages"
      ],
      "Resource": "*",
      "Condition": {
        "StringEquals": { "aws:RequestedRegion": "ap-southeast-2" }
      }
    }
  ]
}
```

### Runtime policy

This is the complete policy for the runtime profile. It also covers
`sandbox status`. Jobs need no
CloudFormation, S3, CloudWatch Logs, IAM or image write access. MicroVMs launch
without an execution role, so `iam:PassRole` is not needed either.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "LaunchFromWorkerImage",
      "Effect": "Allow",
      "Action": [
        "lambda:GetMicrovmImage",
        "lambda:GetMicrovmImageVersion",
        "lambda:RunMicrovm"
      ],
      "Resource": "arn:aws:lambda:ap-southeast-2:123456789012:microvm-image:ready-for-agent-arm-64-4096"
    },
    {
      "Sid": "ConnectMonitorAndCleanUp",
      "Effect": "Allow",
      "Action": [
        "lambda:CreateMicrovmAuthToken",
        "lambda:GetMicrovm",
        "lambda:SuspendMicrovm",
        "lambda:ResumeMicrovm",
        "lambda:TerminateMicrovm"
      ],
      "Resource": "arn:aws:lambda:ap-southeast-2:123456789012:microvm-image:ready-for-agent-arm-64-4096"
    },
    {
      "Sid": "UseManagedNetworkConnectors",
      "Effect": "Allow",
      "Action": "lambda:PassNetworkConnector",
      "Resource": "*",
      "Condition": {
        "StringEquals": { "aws:RequestedRegion": "ap-southeast-2" }
      }
    }
  ]
}
```

- **Launch:** `sts:GetCallerIdentity`, which needs no permission, gives the
  account in the image ARN. `GetMicrovmImage` and `GetMicrovmImageVersion` check the image,
  `RunMicrovm` starts it and `PassNetworkConnector` attaches internet egress
  and AWS HTTP ingress.
- **Connection:** `CreateMicrovmAuthToken` issues the token for the MicroVM's
  HTTPS endpoint.
- **Monitoring:** `GetMicrovm` reads its state, at launch, before reconnecting
  and to confirm suspension and termination.
- **Pause and cleanup:** `TerminateMicrovm` ends the MicroVM.
  `SuspendMicrovm` and `ResumeMicrovm` pause and continue it.

AWS authorizes actions on a running MicroVM against its **image** ARN. This
profile can therefore connect to or terminate any MicroVM launched from that
image, including those of other operators.

### Where AWS requires a wildcard

The [Lambda authorization reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awslambda.html)
lists no resource type for `lambda:PassNetworkConnector` or
`lambda:CreateMicrovmImage`, and the
[CloudWatch Logs reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazoncloudwatchlogs.html)
lists none for `logs:DescribeLogGroups`. Naming an ARN for these would deny
the request, so each has its own statement with `"Resource": "*"`:

- `lambda:PassNetworkConnector` is needed by both profiles.
- `FindDependents` in the teardown policy is read-only, but covers every stack,
  MicroVM and MicroVM image in the region: `sandbox destroy` must see all of
  them to know that nothing else needs a resource.
- `lambda:CreateMicrovmImage` and `logs:DescribeLogGroups` are only for
  deployment. Never add them to the runtime policy.

The `aws:RequestedRegion` condition limits these statements to one region. It
does not limit which image or connector they apply to.
Other statements are limited by the region in their ARNs, except for S3 and
IAM, whose ARNs have none. Do not add the condition to the IAM statements: IAM
is a global service whose requests go to `us-east-1`, so they would be denied.

### Verify the active identity

Check which identity each profile uses before deploying or starting jobs:

```sh
aws --profile build-admin sts get-caller-identity
aws --profile rfa-operator sts get-caller-identity
```

`Account` must be the target account, and `Arn` must name a different role for
each profile. For example, the runtime profile might return
`arn:aws:sts::123456789012:assumed-role/ExampleRfaOperator/example-session`.

### Find a denied action

List the failed resources in the stack events, newest first:

```sh
aws --profile build-admin --region ap-southeast-2 cloudformation \
  describe-stack-events --stack-name ready-for-agent-microvm-build \
  --query "StackEvents[?ends_with(ResourceStatus, '_FAILED')].[Timestamp,LogicalResourceId,ResourceStatus,ResourceStatusReason]"
```

Start with the **earliest** failure of the latest attempt; later ones are often
cancellations. A denial in `ResourceStatusReason` names the identity, action
and resource, for example:

```text
User: arn:aws:sts::123456789012:assumed-role/ExampleDeployer/example-session
is not authorized to perform: logs:CreateLogGroup on resource:
arn:aws:logs:ap-southeast-2:123456789012:log-group:/ready-for-agent/microvm-build
```

Check that the identity is the deployment profile's, then allow the action on
that resource. `CREATE_FAILED` points to a missing creation permission and
`DELETE_FAILED` to one needed for rollback or teardown. If the message mentions
an explicit deny, a permissions boundary or a service control policy, adding
an allow here will not help; ask whoever manages that policy.

If a stack was deleted, use its ARN instead of its name. If there are no
events, see [Diagnose a failed deployment](#diagnose-a-failed-deployment).

## Verify, retry or clean up

To check the ZIP locally without AWS, use a
[prepared checkout](../CONTRIBUTING.md#install-with-mise) and Docker with
internet access and support for the target platform. The Dockerfile checks Git, the shell, mise,
Bun and the worker's rejection of missing pairing input.

```sh
bun scripts/provision-aws.ts --verify-local
bun scripts/provision-aws.ts --verify-local --architecture X86_64
```

From a checkout, the same script can also deploy that checkout's worker to the
same stacks. It does not read the Harness settings, so pass them yourself:

```sh
bun scripts/provision-aws.ts --profile build-admin --account 123456789012 \
  --region ap-southeast-2 --architecture ARM_64 --memory-mib 4096
```

### Diagnose a failed deployment

For an access denial, check the deployment profile's session and any IAM
action named in the error. If AWS rejects `CreateChangeSet` before creating
a change set, there are no CloudFormation events for that attempt. Check the
change-set and tagging permissions in the
[deployment policy](#deployment-policy), then retry setup.

`Failed step:` in the error identifies where setup stopped.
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
- `ROLLBACK_COMPLETE`: initial creation failed. [Remove](#remove-resources) the
  failed stack with `sandbox destroy`, adding `--build-resources` when it is the
  support stack, then retry.
- Any status ending in `_IN_PROGRESS`, other than `REVIEW_IN_PROGRESS`:
  CloudFormation is still working. Wait for it, then retry.
- `UPDATE_ROLLBACK_FAILED`: keep the stack. Check the stack events and fix
  the resource or permission that blocked rollback. With the
  [recovery policy](#diagnosis-recovery-and-teardown-policy) attached, the
  deployment profile can then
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
on its own; only `sandbox destroy` does.

### Manage storage costs

The regional support stack shares one log group across image sizes and
architectures. Reruns reuse it. Build logs do not expire automatically.
If you need a retention limit, set `RetentionInDays` on `BuildLogs` in the
support template according to your log policy before deploying. Shortening
retention also affects existing logs. The example policies
omit these permissions because the template sets no limit. Before deploying the
change, add `logs:PutRetentionPolicy` (to set a limit) and
`logs:DeleteRetentionPolicy` (to remove it) to the `ManageBuildLogGroup`
statement of the [deployment policy](#deployment-policy).

Each distinct worker ZIP adds one S3 object. To prune old ZIPs, check the
`ArtifactUri` parameter of **every** image stack in the region and keep
those objects. Also keep ZIPs needed by pending changes, retries or rollbacks.
With `s3:ListBucket` and `s3:DeleteObject`, delete only individual objects
under `worker/` that you have confirmed are unused. Age alone does not
identify unused packages.

### Remove resources

Stored artifacts, snapshots and logs can incur charges. For removal, use
the deployment profile with both the
[deployment](#deployment-policy) and
[teardown](#diagnosis-recovery-and-teardown-policy) policies.
The runtime profile cannot remove anything.

```sh
ready-for-agent sandbox destroy --profile build-admin
```

This shows the target and every resource, then asks you to type the region and
image name, for example `ap-southeast-2/ready-for-agent-arm-64-4096`. Any other
answer cancels without changes. Automation can pipe that answer to the command.

- It removes the image for the **saved** settings. For another size or
  architecture, select it in Settings first.
- It refuses when a MicroVM still uses the image, including a suspended one.
  Finish, Abandon or Reset those Work Items first.
- It refuses when it cannot verify that the stack belongs to Ready for Agent.
- It keeps the shared bucket, build role and build logs for the next deploy.

After the last image in a region, add `--build-resources` to remove those too,
with all worker packages and build logs. It also works when the image is already
gone. They stay when another image or a pending first build needs them, when the
bucket holds other files, or when this cannot be checked. The JSON on stdout
lists what was `removed` and `retained`, with the reason. The exit code is 1
when requested build resources were retained.

If a deletion does not finish, check the stack events, fix the cause and repeat
the command.

To delete a verified stack without the CLI, for example an abandoned
placeholder, use its ARN and wait for deletion:

```sh
stack_id='REPLACE_WITH_VERIFIED_STACK_ARN'
aws --profile build-admin --region ap-southeast-2 cloudformation \
  delete-stack --stack-name "$stack_id"
aws --profile build-admin --region ap-southeast-2 cloudformation \
  wait stack-delete-complete --stack-name "$stack_id"
```

Delete the support stack only after **all** image stacks in that region, and
empty its bucket first.

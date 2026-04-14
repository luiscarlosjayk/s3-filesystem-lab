# I Tried Amazon S3 Files with Lambda Functions — Yet Another Escape Hatch

**By Luis Carlos Osorio Jayk**
Originally published on LinkedIn, Apr 9, 2026 — [link](https://www.linkedin.com/pulse/i-tried-amazon-s3-files-lambda-functions-yet-another-osorio-jayk-rdo3c/).

![Cover image: Ferris and Mr.Bot accessing S3 filesystem](https://media.licdn.com/dms/image/v2/D5612AQEdZT4s5vKiqQ/article-cover_image-shrink_600_2000/B56Z1yaQNPHoAQ-/0/1775740978715?e=2147483647&v=beta&t=-ccS5txxZo8f9JHMKSuP5kJSBfYn0Cdqk_puNy7CmvI)

## Overview

On April 7, 2026, AWS launched S3 Files — a service enabling S3 buckets to be mounted as NFS file systems. I successfully deployed a Rust Lambda function reading and writing files through `/mnt/s3files` on a standard S3 bucket within two days, eliminating the need for S3 API calls or SDKs and using standard filesystem operations instead.

## What is S3 Files?

S3 Files applies an NFS layer (v4.1/4.2) over any S3 bucket. Users create a file system, configure mount targets in their VPC, and establish an access point. Any compute resource — Lambda, EC2, EKS, ECS — can then mount the bucket as a local filesystem.

The infrastructure uses Amazon EFS with S3 as the source of truth. Files under 128KB are cached on hot NVMe for sub-millisecond reads. Larger sequential reads bypass the cache and stream directly from S3 at no additional cost.

The consistency model follows NFS close-to-open semantics: writes become immediately visible within the same mount, syncing back to S3 in approximately 60 seconds.

## Why This Matters for Agentic AI

I have previously explored running Claude Code headless on Durable AWS Lambda and AWS Bedrock Agents. The critical missing component has been "shared mutable storage."

AI agents require:

- Writing intermediate results readable by other agents
- Sharing context through files rather than API calls
- Using POSIX filesystem tools (grep, sed, git)

AWS highlighted this in their announcement: "The file system supports concurrent access from multiple compute resources...making it ideal for interactive, shared workloads that mutate data, from agentic AI agents collaborating through file-based tools to ML training pipelines."

S3 Files achieves this with close-to-open consistency and 25,000 simultaneous connections, allowing multiple Lambda invocations to collaborate through shared S3-backed storage.

**Pricing advantages:** Only pay for hot cache ($0.30/GB-month) plus S3 storage ($0.023/GB-month), compared to EFS at $0.30/GB-month for all stored data.

## Vision: Self-Healing Infrastructure

I envision combining git worktrees, CodeCommit, S3 FileSystem, Lambda functions (Durable and standard), and Bedrock Agents, potentially with ECS or EKS for heavier workloads.

One scenario: errors trigger SNS topics, which invoke Lambda agents with codebase context via S3 filesystem. The agent inspects failing Lambda logs and traces, refactors code on worktrees, publishes fixes to CodeCommit, triggering CodePipeline deployments.

While theoretically possible before, this approach simplifies the architecture and eliminates extensive wiring. S3 PutObject events trigger integrated AWS service workflows.

## Implementation: CDK + Rust + No CloudFormation Support (Yet)

S3 Files launched with CLI and console support but lacks CloudFormation resources — meaning no CDK L1 constructs or `cdk deploy` support for S3 Files infrastructure.

### Two-Phase Deployment

**Phase 1:** CDK deploys infrastructure including VPC with private subnets, NAT gateway, security groups (NFS port 2049), versioned S3 bucket, and S3 Files service IAM role.

**Phase 2:** AWS CLI creates S3 Files resources (file system, mount targets per AZ, access point). The access point ARN becomes an environment variable for CDK Lambda deployment.

The Rust Lambda mounts S3 Files at `/mnt/s3files` via `FileSystemConfigs` — set through an L1 escape hatch since CDK's L2 only understands EFS access points.

## The IAM War Story

Most troubleshooting effort centered on IAM configuration.

The S3 Files service role requires a trust policy allowing `elasticfilesystem.amazonaws.com` to assume it. However, the trust policy MUST include conditions:

- `aws:SourceAccount` matching account ID
- `aws:SourceArn` matching `arn:aws:s3files:REGION:ACCOUNT:file-system/*`

Without these conditions, the file system remains stuck in "creating" status with the error: "Access denied: The provided role does not have permission to call s3:HeadObject."

Misleadingly, `s3:HeadObject` isn't a real IAM action — it's served by `s3:GetObject`. The error reflects missing trust policy conditions, not S3 permissions. Even with `s3:*` on `*`, the file system won't function without proper trust conditions.

This crucial detail isn't prominent in launch blog posts; I found it buried in the official IAM prerequisites documentation after multiple failed deployments.

## The Endpoint Surprise

The Rust SDK crate `aws-sdk-s3files` exists on crates.io, but the SDK's default endpoint resolver lacks the correct URL.

The endpoint isn't `s3files.us-east-1.amazonaws.com` (NXDOMAIN). It's `s3files.us-east-1.api.aws` — the newer `.api.aws` domain format.

I discovered this by running `aws s3files list-file-systems --debug` and inspecting the HTTP request. For the Rust SDK, explicit endpoint configuration is necessary:

```rust
let endpoint_url = format!("https://s3files.{region}.api.aws");

let config = aws_sdk_s3files::config::Builder::from(&sdk_config)
    .endpoint_url(&endpoint_url)
    .build();
```

## Data Engineering Applications

Beyond agentic AI, S3 Files benefits data pipelines. In my previous article on running DuckDB inside Lambda to query S3 Tables, a limitation was DuckDB's expectation of filesystem paths for certain operations.

S3 Files eliminates this friction. Mounting the bucket and pointing DuckDB at `/mnt/s3files/` allows straightforward operation without custom S3 filesystem adapters.

**Important caveat:** The 60-second sync delay suits batch workloads. Real-time applications should still use the S3 API directly.

## What's Missing

- No CloudFormation/CDK support (presumably coming soon)
- File system creation is slow (~2-5 minutes) with cryptic error messages
- IAM propagation delays prevent creating the role and file system in the same CloudFormation stack reliably
- Hard links unsupported (symlinks work fine)
- Cannot mount both EFS and S3 Files on the same Lambda

## Resources

I've open-sourced everything: https://github.com/luiscarlosjayk/s3-filesystem-lab

The repository includes:

- CDK infrastructure (TypeScript) with reusable Lambda builder pattern
- Rust Lambda writing and reading files via NFS mount
- Comprehensive documentation: deployment guide, S3 Files reference, troubleshooting
- Working IAM policies (more complete than those in blog posts)

### References

- [AWS News Blog — Launching S3 Files](https://aws.amazon.com/blogs/aws/launching-s3-files-making-s3-buckets-accessible-as-file-systems/)
- [S3 Files User Guide](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-files.html)
- [Mounting S3 Files on Lambda](https://docs.aws.amazon.com/lambda/latest/dg/configuration-filesystem-s3files.html)
- [S3 Files IAM Prerequisites](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-files-prereq-policies.html)
- [S3 Files Getting Started](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-files-getting-started.html)
- [S3 Files Product Page](https://aws.amazon.com/s3/features/files/)
- [aws-sdk-s3files Rust crate](https://crates.io/crates/aws-sdk-s3files)
- [All Things Distributed — Werner Vogels on S3 Files](https://www.allthingsdistributed.com/2026/04/s3-files-and-the-changing-face-of-s3.html)

---

## Update (2026-04-14)

Five days after the original article, AWS shipped `aws-cdk-lib@2.250.0` — and with it, native CDK support for S3 Files. Every workaround described above is now obsolete. Here's what changed and what the refreshed architecture looks like.

### Native L1 constructs

A new module, `aws-cdk-lib/aws-s3files`, ships four L1 constructs mapping directly to the CloudFormation resources AWS published alongside the service launch:

- `CfnFileSystem` → `AWS::S3Files::FileSystem`
- `CfnMountTarget` → `AWS::S3Files::MountTarget`
- `CfnAccessPoint` → `AWS::S3Files::AccessPoint`
- `CfnFileSystemPolicy` → `AWS::S3Files::FileSystemPolicy`

No L2 wrapper yet — the module README explicitly notes "no hand-written L2 constructs for this service." For now, L1 is enough.

### The Lambda wiring is no longer an escape hatch

The biggest quality-of-life improvement is a new factory on the existing `lambda.FileSystem` class:

```ts
lambda.FileSystem.fromS3FilesAccessPoint(accessPoint, "/mnt/s3files")
```

When passed as the `filesystem` prop on a `lambda.Function`, it automatically:

- Discovers the mount targets and adds them as CloudFormation dependencies (so Lambda creation waits for the mount to exist)
- Opens NFS (TCP 2049) from the Lambda's security group to the mount-target security group via `Connections` — no manual `addIngressRule` call
- Attaches scoped `s3files:ClientMount` and `s3files:ClientWrite` policies to the execution role, targeting the specific access point and filesystem ARNs
- Wires the `FileSystemConfigs` property on the underlying `CfnFunction` correctly

The `addPropertyOverride('FileSystemConfigs', ...)` escape hatch I used in the original implementation is gone. So is the handwritten inline IAM policy for the mount permissions.

### Collapsing two stacks into one

The original project had two CDK stacks (`infra` and `lab`) with a manual `aws s3files` CLI step wedged between them, plus an `S3_FILES_ACCESS_POINT_ARN` environment variable pulled from the console output to bridge the gap. Two reasons drove that split:

1. No CFN/L1 support meant the filesystem had to be created out-of-band by the CLI.
2. An earlier attempt using a custom-resource Lambda calling the S3 Files SDK hit IAM propagation races — the Lambda started before its execution role's new permissions had propagated.

Both reasons evaporate with L1 constructs. CloudFormation handles IAM-to-resource propagation for its own resources in the same stack, and there's no SDK-from-Lambda path in the control plane anymore. The new layout is a single stack: VPC, security groups, S3 bucket, service role, `CfnFileSystem` + `CfnMountTarget`s + `CfnAccessPoint`, and the Rust Lambda, all deployed together with one `cdk deploy`.

The `S3_FILES_ACCESS_POINT_ARN` env var is gone. The two-phase README section is gone. The `aws s3files create-file-system` step is gone.

### What still matters from the original article

A few of the hard-won lessons remain load-bearing:

- **Trust policy conditions are still required.** The service role must trust `elasticfilesystem.amazonaws.com` with both `aws:SourceAccount` and `aws:SourceArn` conditions. The "missing `s3:HeadObject`" error still trips people who skip them.
- **`CfnFileSystem.bucket` takes the bucket ARN,** not the bucket name — same quirk as the CLI's `--bucket` flag.
- **The SDK endpoint is still `s3files.<region>.api.aws`,** not `.amazonaws.com`. Irrelevant for CloudFormation (it uses its own endpoint discovery), but still relevant if you write any SDK-calling code — e.g., a helper Lambda that calls `list-file-systems` for diagnostics.
- **Mount targets still take ~5 minutes each.** CloudFormation waits for `creating`, not `available`, so if you invoke the Lambda immediately after `cdk deploy` finishes, the mount may not be live yet. Wait a minute or retry.

### End-to-end deploy

With the merged stack on 2.250.0 (or later), the full flow is:

```bash
npm ci
npm run cdk:deploy -- --profile <your-profile>
```

One command. ~10 minutes end-to-end, dominated by mount-target provisioning. The resulting stack has 45 resources — VPC, NAT, subnets, both SGs, bucket, service role, `CfnFileSystem`, two `CfnMountTarget`s, `CfnAccessPoint`, Lambda log group, Lambda — and `cdk destroy` tears it all down in one shot too.

The repository has been updated accordingly:

- `docs/deployment.md` — single-stack flow, one-command deploy
- `docs/troubleshooting.md` — current gotchas up top, the old two-phase issues archived at the bottom for historical reference
- `lib/stacks/s3-filesystem-lab.ts` — merged stack using the new L1 constructs
- `lib/constructs/lambda/*-lambda-function-builder.ts` — `withS3Files(accessPoint, path, bucket?)` now uses `fromS3FilesAccessPoint` internally

### Takeaway

When a brand-new AWS service launches without CloudFormation support, an `AwsCustomResource` or a custom-resource Lambda is a reasonable bridge — but it's worth checking back weekly. In this case, native support landed five business days after the service itself. The workaround code I wrote is now archival material; the production code is materially simpler than what I had to ship on day one.

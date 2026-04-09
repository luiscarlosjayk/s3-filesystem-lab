# S3 Filesystem Lab

![S3 Filesystem Lab](assets/s3-filesystem-thumbnail.jpg)

A playground for experimenting with [Amazon S3 Files](https://aws.amazon.com/s3/features/files/) — the new service that makes S3 buckets accessible as NFS file systems (launched April 7, 2026).

## What this project does

- Mounts an S3 bucket as a POSIX file system on a Rust Lambda function via NFS
- The Lambda writes files to `/mnt/s3files/` and reads them back — standard filesystem operations
- Files sync bidirectionally between the NFS mount and the S3 bucket (~60s delay)

## Architecture

```
Lambda (Rust, ARM64, 512MB)
  └── NFS mount at /mnt/s3files
        └── S3 Files Access Point
              └── S3 Files File System
                    └── S3 Bucket (versioned, SSE-S3)
```

**Two CDK stacks:**

| Stack | What it creates | Why separate |
|-------|----------------|--------------|
| **Infra** (`S3FileSystemLabInfraStack`) | VPC, subnets, NAT gateway, security groups (Lambda + NFS port 2049), S3 bucket (versioned, SSE-S3), S3 Files service IAM role | Networking and IAM resources are slow to create (~5 min) and rarely change. Keeping them separate avoids re-creating the VPC every time the Lambda changes. The service IAM role also needs time for IAM propagation before S3 Files can use it. |
| **Lab** (`S3FileSystemLabStack`) | Rust Lambda with S3 Files NFS mount configured via `FileSystemConfigs` (L1 escape hatch) | Fast to deploy (~30s). Only contains the Lambda and its IAM policies. |

**S3 Files resources** (file system, mount targets, access point) are created manually via AWS CLI — CDK doesn't have L1/L2 CloudFormation support yet (S3 Files launched April 7, 2026). Once AWS publishes the CloudFormation resource types, these can move into CDK.

### S3 Files CLI commands (quick reference)

```bash
# Create file system (bucket must have versioning enabled)
aws s3files create-file-system \
  --bucket "arn:aws:s3:::<bucket-name>" \
  --role-arn "arn:aws:iam::<account>:role/<service-role>" \
  --profile <your-profile>

# Create mount targets (one per private subnet, takes ~5 min)
aws s3files create-mount-target \
  --file-system-id <fs-id> \
  --subnet-id <subnet-id> \
  --security-groups <nfs-sg-id> \
  --profile <your-profile>

# Create access point (defines POSIX identity and root directory)
aws s3files create-access-point \
  --file-system-id <fs-id> \
  --posix-user "uid=1001,gid=1001" \
  --root-directory "path=/s3files,creationPermissions={ownerUid=1001,ownerGid=1001,permissions=0755}" \
  --profile <your-profile>
```

See [deployment guide](docs/deployment.md) for the full step-by-step.

## Project structure

```
├── cdk/                          # CDK infrastructure (TypeScript)
│   ├── bin/index.ts              # Stack definitions
│   ├── lib/stacks/               # Infra + Lab stacks
│   └── lib/constructs/           # Reusable Lambda builder pattern
├── src/lambda/rust/
│   └── s3-files-readwriter/      # Rust Lambda — writes + reads files via NFS
├── docs/
│   ├── deployment.md             # Step-by-step deployment guide
│   ├── s3-files-reference.md     # S3 Files technical reference
│   └── troubleshooting.md        # Common issues and solutions
└── README.md
```

## Quick start

See [docs/deployment.md](docs/deployment.md) for full instructions.

```bash
# 1. Deploy infrastructure -- Create networking, s3 bucket and iam resources
cd cdk && npm ci
npm run cdk:deploy:infra -- --profile <your-profile>

# 2. Create S3 Files resources via CLI (see deployment guide) -- Manually create s3 filesystem and mount-targets

# 3. Deploy Lambda -- Create lambda with filesystem access
npm run cdk:deploy:lab -- --profile <your-profile>

# 4. Test
aws lambda invoke \
  --function-name s3-filesystem-lab-dev-s3-files-readwriter \
  --payload '{"content": "Hello from S3 Files!", "filename": "test"}' \
  --cli-binary-format raw-in-base64-out \
  /tmp/response.json --profile <your-profile>
cat /tmp/response.json
```

## Docs

- **[Deployment Guide](docs/deployment.md)** — Step-by-step setup and deployment
- **[S3 Files Reference](docs/s3-files-reference.md)** — Technical deep-dive on S3 Files
- **[Troubleshooting](docs/troubleshooting.md)** — Common issues and solutions

## Tech stack

- **IaC**: AWS CDK v2 (TypeScript)
- **Runtime**: Rust on `provided.al2023` (ARM64)
- **Build**: cargo-lambda via `cargo-lambda-cdk`

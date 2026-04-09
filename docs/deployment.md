# Deployment Guide

## Prerequisites

- AWS CLI v2.34+ (with `s3files` subcommand support)
- Node.js 22+
- Rust toolchain + cargo-lambda
- CDK v2 bootstrapped in target account/region

## Overview

The project uses a two-phase deployment:

1. **CDK stacks** — deploy VPC, security groups, S3 bucket, IAM role, and Lambda
2. **AWS CLI** — create S3 Files resources (file system, mount targets, access point)

S3 Files resources are managed via CLI because CDK doesn't have L1/L2 support yet (S3 Files launched April 7, 2026). Once AWS publishes CloudFormation resource types for S3 Files, CDK will generate L1 constructs and the manual CLI steps can be replaced with CDK code. The Lambda's `FileSystemConfigs` is set via CDK using an L1 escape hatch (`addPropertyOverride`) with the access point ARN.

## Step 1: Configure environment

```bash
cd cdk
cp .env.example .env
```

Edit `.env`:
```
ENV_NAME=dev
AWS_REGION=us-east-1
AWS_PROFILE=<your-profile>
```

Install dependencies:
```bash
npm ci
```

## Step 2: Deploy infrastructure stack

```bash
npm run cdk:deploy:infra -- --profile <your-profile>
```

This creates:
- VPC with 2 AZs, 1 NAT gateway, public + private subnets
- Lambda security group
- NFS security group (allows port 2049 from Lambda SG)
- S3 bucket (versioned, SSE-S3)
- S3 Files service IAM role

Note the outputs — you'll need the subnet IDs and security group IDs.

## Step 3: Create S3 Files resources via CLI

### 3a. Create the file system

```bash
aws s3files create-file-system \
  --bucket "arn:aws:s3:::<bucket-name>" \
  --role-arn "arn:aws:iam::<account-id>:role/<service-role-name>" \
  --profile <your-profile> \
  --output json
```

Wait for it to become available:
```bash
aws s3files get-file-system \
  --file-system-id <fs-id> \
  --profile <your-profile> \
  --query "{status:status,msg:statusMessage}"
```

### 3b. Create mount targets (one per private subnet)

```bash
aws s3files create-mount-target \
  --file-system-id <fs-id> \
  --subnet-id <private-subnet-1-id> \
  --security-groups <nfs-sg-id> \
  --profile <your-profile>

aws s3files create-mount-target \
  --file-system-id <fs-id> \
  --subnet-id <private-subnet-2-id> \
  --security-groups <nfs-sg-id> \
  --profile <your-profile>
```

Mount targets take ~5 minutes to become available.

### 3c. Create access point

```bash
aws s3files create-access-point \
  --file-system-id <fs-id> \
  --posix-user "uid=1001,gid=1001" \
  --root-directory "path=/s3files,creationPermissions={ownerUid=1001,ownerGid=1001,permissions=0755}" \
  --profile <your-profile> \
  --output json
```

Note the `accessPointArn` from the output.

## Step 4: Set access point ARN in environment

Add the access point ARN from step 3c to `cdk/.env`:

```
S3_FILES_ACCESS_POINT_ARN=arn:aws:s3files:<region>:<account>:file-system/<fs-id>/access-point/<fsap-id>
```

This environment variable is read by CDK at deploy time (`cdk/bin/index.ts`).

## Step 5: Deploy lab stack

```bash
npm run cdk:deploy:lab -- --profile <your-profile>
```

This creates the Rust Lambda with S3 Files mounted at `/mnt/s3files`.

## Step 6: Test

```bash
aws lambda invoke \
  --function-name s3-filesystem-lab-dev-s3-files-readwriter \
  --payload '{"content": "Hello from S3 Files!", "filename": "test"}' \
  --cli-binary-format raw-in-base64-out \
  /tmp/response.json --profile <your-profile>

cat /tmp/response.json
```

Expected output:
```json
{
  "file_path": "/mnt/s3files/test.txt",
  "written_bytes": 20,
  "read_back": "Hello from S3 Files!",
  "write_matches_read": true,
  "files_in_dir": ["test.txt"]
}
```

Check S3 sync (~60 seconds after write):
```bash
aws s3 ls s3://<bucket-name>/ --recursive --profile <your-profile>
```

## Deploy commands reference

| Command | What it does |
|---------|-------------|
| `npm run cdk:deploy:all -- --profile <p>` | Deploy both stacks |
| `npm run cdk:deploy:infra -- --profile <p>` | Deploy infra stack only |
| `npm run cdk:deploy:lab -- --profile <p>` | Deploy lab stack only |
| `npm run cdk:destroy:lab -- --profile <p>` | Destroy lab stack |
| `npm run cdk:destroy:infra -- --profile <p>` | Destroy infra stack |
| `npm run cdk:destroy:all -- --profile <p>` | Destroy both stacks |

## Teardown

Destroy in reverse order:

```bash
# 1. Destroy lab stack (Lambda)
npm run cdk:destroy:lab -- --profile <your-profile>

# 2. Delete S3 Files resources via CLI
aws s3files delete-access-point --access-point-id <fsap-id> --profile <your-profile>
aws s3files delete-mount-target --mount-target-id <fsmt-id-1> --profile <your-profile>
aws s3files delete-mount-target --mount-target-id <fsmt-id-2> --profile <your-profile>
# Wait for mount targets to delete, then:
aws s3files delete-file-system --file-system-id <fs-id> --force-delete --profile <your-profile>

# 3. Destroy infra stack (VPC, bucket, role)
npm run cdk:destroy:infra -- --profile <your-profile>
```

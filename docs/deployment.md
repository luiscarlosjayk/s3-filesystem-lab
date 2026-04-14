# Deployment Guide

## Prerequisites

- Node.js 22+
- Rust toolchain + cargo-lambda
- CDK v2 bootstrapped in target account/region
- `aws-cdk-lib` >= 2.250.0 (ships the `aws-s3files` L1 constructs)

## Overview

Single-stack deployment. All resources — VPC, security groups, S3 bucket, service IAM role, S3 Files file system / mount targets / access point, and the Rust Lambda — are defined in one CDK stack and deployed together with one command.

> **Historical note:** Earlier versions of this project used a two-phase flow — deploy an infra stack, create S3 Files resources via the `aws s3files` CLI, then deploy a second lab stack. That workaround existed because CDK had no L1 support for `AWS::S3Files::*`. As of `aws-cdk-lib@2.250.0`, the L1 constructs (`CfnFileSystem`, `CfnMountTarget`, `CfnAccessPoint`) exist and `lambda.FileSystem.fromS3FilesAccessPoint(...)` handles the Lambda wiring natively, so the manual phase is gone.

## Step 1: Configure environment

```bash
cd cdk
cp .env.example .env
```

Edit `.env`:
```
ENV_NAME=dev
AWS_REGION=us-east-1
```

Install dependencies:
```bash
npm ci
```

## Step 2: Deploy

```bash
npm run cdk:deploy -- --profile <your-profile>
```

What this creates, in one stack:

- VPC with 2 AZs, 1 NAT gateway, public + private subnets
- Lambda SG + NFS SG (port 2049 ingress auto-wired by `fromS3FilesAccessPoint`)
- Versioned, SSE-S3 S3 bucket
- S3 Files service IAM role (trust principal `elasticfilesystem.amazonaws.com` with `aws:SourceAccount` + `aws:SourceArn` conditions)
- `AWS::S3Files::FileSystem` bound to the bucket ARN
- `AWS::S3Files::MountTarget` per private subnet
- `AWS::S3Files::AccessPoint` (uid/gid 1001, root `/s3files`, 0755)
- Rust Lambda with `/mnt/s3files` mounted via the access point

Mount targets take ~5 minutes each; end-to-end deploy is ~10 minutes.

## Step 3: Test

```bash
aws lambda invoke \
  --function-name s3-filesystem-lab-dev-s3-files-readwriter \
  --payload '{"content": "Hello from S3 Files!", "filename": "test"}' \
  --cli-binary-format raw-in-base64-out \
  --profile <your-profile> \
  /tmp/response.json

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

## Teardown

```bash
npm run cdk:destroy -- --profile <your-profile>
```

Single command — CloudFormation handles mount-target deletion ordering before the file system itself, and `autoDeleteObjects` empties the bucket.

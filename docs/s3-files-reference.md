# Amazon S3 Files — Technical Reference

> **Launched**: April 7, 2026 (GA, 34 regions)
> **Last updated**: April 9, 2026

This document captures everything needed to implement and operate Amazon S3 Files.
It is intended as a context primer for Claude Code sessions working on this project.

---

## Table of Contents

1. [Overview](#overview)
2. [Architecture](#architecture)
3. [Resource Model](#resource-model)
4. [API Operations](#api-operations)
5. [IAM Configuration](#iam-configuration)
6. [VPC & Networking](#vpc--networking)
7. [Lambda Integration](#lambda-integration)
8. [Data Synchronization](#data-synchronization)
9. [Performance](#performance)
10. [Pricing](#pricing)
11. [Known Limitations](#known-limitations)
12. [CDK Implementation Notes](#cdk-implementation-notes)
13. [Sources](#sources)

---

## Overview

Amazon S3 Files makes S3 buckets accessible as NFS file systems. It is built on
Amazon EFS infrastructure with S3 as the authoritative data store. Compute
resources (Lambda, EC2, EKS, ECS) mount the file system via NFS 4.1/4.2 and
interact with S3 data using standard POSIX file operations.

**Key characteristics:**
- NFS v4.1 and v4.2 protocol
- ~1ms latency for hot (cached) data
- Large sequential reads (>=128 KB) served directly from S3 at no extra file-system charge
- Close-to-open NFS consistency; writes sync back to S3 within ~60 seconds
- Up to 25,000 simultaneous connections per bucket
- Up to 10M+ IOPS and 4 TB/s+ aggregate read throughput per bucket

---

## Architecture

S3 Files uses a layered architecture with "stage and commit" semantics:

```
+--------------------------+
|   Compute (Lambda/EC2)   |
|    NFS 4.1 / 4.2 mount   |
+-----------+--------------+
            |
+-----------+--------------+
|     Mount Targets        |  <-- ENIs in VPC subnets (1 per AZ)
+-----------+--------------+
            |
+-----------+--------------+
|   High-Performance       |  <-- EFS-based hot cache layer
|   Storage (hot layer)    |      (files < 128KB cached here)
+-----------+--------------+
            |
+-----------+--------------+
|   Amazon S3 Bucket       |  <-- Source of truth
|   (versioned, encrypted) |
+--------------------------+
```

**Data hydration strategy:**
- **Small files (<128 KB)**: Both metadata and data imported to hot layer on first access
- **Larger files**: Metadata imported immediately; data fetched on-demand via direct S3 GET
- **Eviction**: Unused data evicts from hot layer after configurable period (default 30 days, range 1-365)

---

## Resource Model

Three resource types, created in this order:

### 1. File System
Links an S3 bucket (or prefix) to a shared file system.

### 2. Mount Target
A network interface (ENI) in a specific VPC subnet. Required for compute to reach the file system.
- Maximum 1 per Availability Zone
- Minimum 1 required for any access
- Takes ~5 minutes to create

### 3. Access Point
Application-specific entry point enforcing POSIX identity (UID/GID) and root directory.
- Each access point can restrict the visible subtree
- Enforces a specific POSIX user identity on all operations
- Lambda auto-creates a default access point (UID/GID 1000:1000, path `/lambda`) if none specified

---

## API Operations

The CLI subcommand is `aws s3files`. The SDK service name is `S3Files`.

### CreateFileSystem

```
Parameters (required):
  bucket    : string  -- S3 bucket ARN, pattern: arn:aws[a-zA-Z0-9-]*:s3:::.+
  roleArn   : string  -- IAM service role ARN

Parameters (optional):
  prefix      : string  -- S3 key prefix (0-1024 chars, must end with /)
  kmsKeyId    : string  -- KMS key ARN/ID/alias for encryption at rest
  clientToken : string  -- Idempotency token (1-64 chars)
  tags        : list    -- Key-value pairs (max 50)

Response:
  fileSystemId  : string  -- e.g. "fs-0abc123def456789a"
  fileSystemArn : string  -- e.g. "arn:aws:s3files:us-east-1:123456789012:file-system/fs-..."
  status        : string  -- available|creating|deleting|deleted|error|updating
  creationTime  : timestamp
  bucket, prefix, roleArn, kmsKeyId, clientToken, statusMessage, ownerId, name, tags
```

### CreateMountTarget

```
Parameters (required):
  fileSystemId   : string  -- File system ID or ARN
  subnetId       : string  -- pattern: subnet-[0-9a-f]{8,40}

Parameters (optional):
  securityGroups : list    -- Security group IDs (0-100), pattern: sg-[0-9a-f]{8,40}
  ipv4Address    : string  -- Specific IPv4 address in subnet
  ipv6Address    : string  -- Specific IPv6 address
  ipAddressType  : string  -- IPV4_ONLY (default) | IPV6_ONLY | DUAL_STACK

Response:
  mountTargetId      : string  -- e.g. "fsmt-0abc123def456789a"
  fileSystemId       : string
  subnetId           : string
  availabilityZoneId : string
  ipv4Address        : string
  ipv6Address        : string
  networkInterfaceId : string
  vpcId              : string
  securityGroups     : list
  status             : string  -- available|creating|deleting|deleted|error|updating
  statusMessage      : string
  ownerId            : string
```

### CreateAccessPoint

```
Parameters (required):
  fileSystemId : string  -- File system ID or ARN

Parameters (optional):
  posixUser : structure
    uid          : long (required)  -- 0 to 4294967295
    gid          : long (required)  -- 0 to 4294967295
    secondaryGids: list[long]
  rootDirectory : structure
    path : string (1-100 chars)
    creationPermissions : structure
      ownerUid    : long (required)
      ownerGid    : long (required)
      permissions : string (required) -- octal, 3-4 digits, e.g. "0755"
  clientToken : string
  tags        : list

Response:
  accessPointId  : string  -- e.g. "fsap-0abc123def456789a"
  accessPointArn : string
  fileSystemId   : string
  status         : string
  posixUser      : structure
  rootDirectory  : structure
  ownerId, clientToken, name, tags
```

### GetAccessPoint

```
Parameters (required):
  accessPointId : string  -- Access point ID or ARN

Response: same structure as CreateAccessPoint
```

### DeleteFileSystem

```
Parameters (required):
  fileSystemId : string

Parameters (optional):
  forceDelete : boolean  -- default false; if true, deletes even with pending exports (DATA LOSS RISK)

Response: empty
```

### DeleteMountTarget

```
Parameters (required):
  mountTargetId : string  -- pattern: fsmt-[0-9a-f]{17,40}

Response: empty
```

---

## IAM Configuration

S3 Files requires **two distinct IAM roles**:

### 1. Service Role (for S3 Files to access the bucket)

Used in `CreateFileSystem --role-arn`. Allows the S3 Files service to read/write the S3 bucket.

> **CRITICAL:** The trust policy MUST include `aws:SourceAccount` and `aws:SourceArn`
> conditions. Without them, the file system gets stuck in `creating` with
> "Access denied: s3:HeadObject" — even if the role has `s3:*` permissions.
> Source: [IAM prerequisites](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-files-prereq-policies.html)

**Trust policy:**
```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Service": "elasticfilesystem.amazonaws.com" },
    "Action": "sts:AssumeRole",
    "Condition": {
      "StringEquals": { "aws:SourceAccount": "ACCOUNT_ID" },
      "ArnLike": { "aws:SourceArn": "arn:aws:s3files:REGION:ACCOUNT_ID:file-system/*" }
    }
  }]
}
```

**Permission policy (official, from AWS docs):**
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "S3BucketPermissions",
      "Effect": "Allow",
      "Action": ["s3:ListBucket", "s3:ListBucketVersions"],
      "Resource": "arn:aws:s3:::BUCKET",
      "Condition": { "StringEquals": { "aws:ResourceAccount": "ACCOUNT_ID" } }
    },
    {
      "Sid": "S3ObjectPermissions",
      "Effect": "Allow",
      "Action": ["s3:AbortMultipartUpload", "s3:DeleteObject*", "s3:GetObject*", "s3:List*", "s3:PutObject*"],
      "Resource": "arn:aws:s3:::BUCKET/*",
      "Condition": { "StringEquals": { "aws:ResourceAccount": "ACCOUNT_ID" } }
    },
    {
      "Sid": "EventBridgeManage",
      "Effect": "Allow",
      "Action": ["events:DeleteRule", "events:DisableRule", "events:EnableRule", "events:PutRule", "events:PutTargets", "events:RemoveTargets"],
      "Resource": ["arn:aws:events:*:*:rule/DO-NOT-DELETE-S3-Files*"],
      "Condition": { "StringEquals": { "events:ManagedBy": "elasticfilesystem.amazonaws.com" } }
    },
    {
      "Sid": "EventBridgeRead",
      "Effect": "Allow",
      "Action": ["events:DescribeRule", "events:ListRuleNamesByTarget", "events:ListRules", "events:ListTargetsByRule"],
      "Resource": ["arn:aws:events:*:*:rule/*"]
    }
  ]
}
```

If using SSE-KMS, add:
```json
{
  "Sid": "UseKmsKeyWithS3Files",
  "Effect": "Allow",
  "Action": ["kms:GenerateDataKey", "kms:Encrypt", "kms:Decrypt", "kms:ReEncryptFrom", "kms:ReEncryptTo"],
  "Resource": "arn:aws:kms:REGION:ACCOUNT_ID:*",
  "Condition": {
    "StringLike": {
      "kms:ViaService": "s3.REGION.amazonaws.com",
      "kms:EncryptionContext:aws:s3:arn": ["arn:aws:s3:::BUCKET", "arn:aws:s3:::BUCKET/*"]
    }
  }
}
```

### 2. Client Role (Lambda execution role / EC2 instance profile)

Allows compute resources to mount and use the file system.

**Key IAM actions:**

| Action | Purpose |
|--------|---------|
| `s3files:ClientMount` | Required for any access (mount + read) |
| `s3files:ClientWrite` | Required for write operations |
| `s3files:ClientRootAccess` | Root user access (rarely needed) |

**For Lambda with direct S3 reads (files >=128 KB):**
```json
{
  "Effect": "Allow",
  "Action": ["s3:GetObject", "s3:GetObjectVersion"],
  "Resource": "arn:aws:s3:::BUCKET/*"
}
```

**Managed policy alternative:** `AmazonS3FilesClientFullAccess`

### ARN Formats

```
File System:  arn:aws:s3files:REGION:ACCOUNT:file-system/fs-XXXX
Access Point: arn:aws:s3files:REGION:ACCOUNT:file-system/fs-XXXX/access-point/fsap-XXXX
```

### Condition Keys

| Key | Use |
|-----|-----|
| `s3files:AccessPointArn` | Restrict client actions to a specific access point |

### File System Policies (Resource-Based)

Optional JSON policy (max 20,000 chars) attached to the file system itself.
Authorization requires "Allow" in **either** identity-based OR resource-based policy (not both).

---

## VPC & Networking

### Requirements
- Lambda/EC2 must be in the **same VPC** as mount targets
- Lambda subnets must be in the **same AZ** as mount targets
- VPC must have **DNS resolution enabled**

### Security Groups

Two security groups needed:

1. **Lambda Security Group** — attached to Lambda function
2. **NFS Security Group** — attached to mount targets
   - Inbound rule: TCP port **2049** from Lambda security group
   - This is the NFS protocol port

```
Lambda SG ──── port 2049 ────> NFS SG (on mount target)
```

### Mount Target Placement
- One per AZ where compute runs
- Each mount target creates an ENI in the specified subnet
- Place in private subnets (no public IP needed for the mount target)

---

## Lambda Integration

### Configuration
- Lambda file system config accepts: `{ Arn: accessPointArn, LocalMountPath: "/mnt/..." }`
- Mount path **must start with `/mnt/`**
- Lambda must be VPC-connected (same VPC as mount targets)
- A Lambda can mount **EFS or S3 Files, not both**
- File system attached on **next** function invocation after config change

### Recommended Lambda Settings
- Memory: **>=512 MB** for optimal direct S3 reads of large files
- The function reads/writes files using standard filesystem APIs (no SDK needed)

### Default Access Point (auto-created by console)
When using the Lambda console without specifying an access point:
- UID/GID: 1000:1000
- Root path: `/lambda`
- Permissions: 755

### CloudFormation Property
```yaml
FileSystemConfigs:
  - Arn: arn:aws:s3files:REGION:ACCOUNT:file-system/fs-XXX/access-point/fsap-XXX
    LocalMountPath: /mnt/s3files
```

---

## Data Synchronization

### Bidirectional Sync
- **File system -> S3**: ~60 seconds (changes accumulate, committed as atomic S3 PUTs)
- **S3 -> File system**: ~30 seconds (depends on S3 Event Notification delivery)
- Directory listing reflects within seconds

### Consistency Model
- **NFS operations**: Close-to-open consistency (standard NFS semantics)
- **S3 API operations**: Full atomic-PUT strong consistency
- **Conflict resolution**: S3 bucket is source of truth. If both NFS and S3 API modify the same file, NFS changes move to `.s3files-lost+found-{file-system-id}/`

### Important Gotchas
- **S3 API bypasses NFS locks**: File locks acquired via NFS are invisible to S3 API operations
- **Write sync delay**: ~60s matters for cross-protocol pipelines (NFS write -> S3 API read)
- **CloudWatch metrics** emitted for conflict detection

---

## Performance

### Read Performance
| Scenario | Throughput | Notes |
|----------|-----------|-------|
| Large sequential reads (>=128 KB) | Up to 3 GB/s per client | Direct from S3, free |
| Cached reads | ~4.7 GB/s | NVMe-equivalent from hot layer |
| Max read IOPS | 250,000 per bucket | |
| Small file read latency | Sub-ms to single-digit ms | Cache-hit dependent |

### Write Performance
| Scenario | Throughput | Notes |
|----------|-----------|-------|
| Large sequential writes | ~341 MB/s | Near-identical to EFS |
| Max write IOPS | 50,000 per bucket | |
| Small file writes (1KB) | ~11ms per op | ~24% slower than EFS |

### vs. EFS
- Large file I/O: Nearly identical
- Small file metadata operations: EFS is 24-34% faster
- S3 Files wins on cost for large datasets with small active working sets

### Scaling
- 10M+ file system IOPS per bucket
- 25,000+ simultaneous connections
- 4 TB/s+ aggregate read throughput
- Elastic scaling to petabytes

---

## Pricing

### Cost Dimensions (us-east-1)

| Dimension | Rate |
|-----------|------|
| High-performance storage (hot layer) | $0.30/GB-month |
| Reads from hot layer | $0.03/GB |
| Writes to hot layer | $0.06/GB |
| Large reads (>=128 KB, already synced) | **Free** (standard S3 GET pricing only) |
| Base S3 storage | Unchanged ($0.023/GB-month Standard) |

### Minimums
- **32 KB minimum per data operation** — reading a 1-byte file costs as if 32 KB
- **4 KB minimum for metadata operations** — directory listings, stat calls
- **First-read import**: Small cached files cost $0.06/GB (double read rate) on initial access

### Worked Examples

| Workload | Bucket Size | Active Set | Monthly Cost |
|----------|------------|------------|-------------|
| Dev team | 50 GB | 5 GB | ~$3.80 |
| Data analytics | 1 TB | 50 GB | ~$39 |
| ML training | 5 TB | 200 GB | ~$180 |

### vs. Alternatives

| Solution | 1TB data + 50GB active | Notes |
|----------|----------------------|-------|
| S3 Files | ~$40/month | Only charges for active cache |
| EFS Standard | ~$300/month | Charges all stored data |
| EBS gp3 | ~$80/month | Requires data copy management |
| S3 only | ~$23/month | No POSIX file system access |

---

## Known Limitations

### Not Supported
- Hard links (symlinks are fine)
- Glacier storage classes (requires prior S3 API restoration)
- S3 ACLs through mount (IAM + POSIX permissions govern instead)
- Custom `x-amz-meta-*` object metadata not visible via NFS
- Objects with trailing slashes in keys (not valid POSIX filenames)
- Mounting both EFS and S3 Files on the same Lambda

### Constraints
- S3 key length limit: 1,024 bytes (applies to paths)
- File system policy limit: 20,000 characters
- Directory renames: Expensive (copy-all-then-delete, avoid on large directories)
- System warns when mounts cover 50+ million objects

### Operational Gotchas
- Mount target creation takes ~5 minutes
- SSE-C encryption not compatible (must use SSE-S3 or SSE-KMS)
- S3 API completely ignores NFS file locks
- 60-second write sync window — not suitable for workloads requiring explicit fsync control
- 32 KB minimum per data op makes metadata-heavy workloads expensive

---

## CDK Implementation Notes

### Native L1 Support (aws-cdk-lib >= 2.250.0)

`aws-cdk-lib/aws-s3files` provides four L1 constructs:

| Class | CloudFormation resource |
|-------|------------------------|
| `CfnFileSystem` | `AWS::S3Files::FileSystem` |
| `CfnMountTarget` | `AWS::S3Files::MountTarget` |
| `CfnAccessPoint` | `AWS::S3Files::AccessPoint` |
| `CfnFileSystemPolicy` | `AWS::S3Files::FileSystemPolicy` |

L2 constructs do not exist yet (the README in the module states this explicitly).

### Lambda Integration

`aws-cdk-lib/aws-lambda` 2.250.0 ships `lambda.FileSystem.fromS3FilesAccessPoint(ap, mountPath)`, which:

- Resolves the mount targets via Access Point Reflection
- Wires `Connections` from the mount-target security groups (port 2049)
- Attaches `s3files:ClientMount` + `s3files:ClientWrite` IAM policies scoped to the access point and file system ARNs
- Ensures the Lambda waits for mount targets before it tries to attach

No `addPropertyOverride` escape hatch is needed — the L2 factory handles everything.

### Typical Stack Shape

```typescript
import * as s3files from 'aws-cdk-lib/aws-s3files';
import * as lambda from 'aws-cdk-lib/aws-lambda';

const fileSystem = new s3files.CfnFileSystem(this, 'FileSystem', {
  bucket: bucket.bucketArn,          // ARN, not name
  roleArn: serviceRole.roleArn,
  acceptBucketWarning: true,
});

privateSubnets.forEach((subnet, i) => {
  new s3files.CfnMountTarget(this, `MountTarget${i}`, {
    fileSystemId: fileSystem.ref,
    subnetId: subnet.subnetId,
    securityGroups: [nfsSg.securityGroupId],
  });
});

const accessPoint = new s3files.CfnAccessPoint(this, 'AccessPoint', {
  fileSystemId: fileSystem.ref,
  posixUser: { uid: '1001', gid: '1001' },
  rootDirectory: {
    path: '/s3files',
    creationPermissions: { ownerUid: '1001', ownerGid: '1001', permissions: '0755' },
  },
});

const fn = new lambda.Function(this, 'Fn', {
  // ...
  vpc,
  securityGroups: [lambdaSg],
  filesystem: lambda.FileSystem.fromS3FilesAccessPoint(accessPoint, '/mnt/s3files'),
});
```

### Resource Creation Order

CloudFormation infers the order from property references — no manual `addDependency` needed:

```
Bucket -> ServiceRole -> FileSystem -> MountTargets -> AccessPoint -> Lambda
```

### SDK Service Name (for helper code)

If you still need to call the S3 Files API directly (e.g., from a Lambda that inspects file system state), the AWS SDK client name is `S3Files` and actions use PascalCase: `CreateFileSystem`, `CreateMountTarget`, `CreateAccessPoint`. Remember the endpoint quirk — set `endpoint_url` to `https://s3files.<region>.api.aws`.

### Historical: AwsCustomResource pattern

Earlier versions of this project created S3 Files resources via `AwsCustomResource` / a Rust Lambda using `aws-sdk-s3files`. That approach is archived in `troubleshooting.md` and no longer used.

---

## Sources

### Official AWS Documentation
- [S3 Files Conceptual Overview](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-files.html)
- [Getting Started Tutorial](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-files-getting-started.html)
- [Mounting on Lambda (Lambda docs)](https://docs.aws.amazon.com/lambda/latest/dg/configuration-filesystem-s3files.html)
- [Mounting on Lambda (S3 docs)](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-files-mounting-lambda.html)
- [IAM Permissions Reference](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-files-security-iam.html)
- [S3 Pricing](https://aws.amazon.com/s3/pricing/)
- [S3 Files Product Page](https://aws.amazon.com/s3/features/files/)

### CLI Reference
- [s3files command index](https://docs.aws.amazon.com/cli/latest/reference/s3files/)
- [create-file-system](https://docs.aws.amazon.com/cli/latest/reference/s3files/create-file-system.html)
- [create-mount-target](https://docs.aws.amazon.com/cli/latest/reference/s3files/create-mount-target.html)
- [create-access-point](https://docs.aws.amazon.com/cli/latest/reference/s3files/create-access-point.html)
- [get-access-point](https://docs.aws.amazon.com/cli/latest/reference/s3files/get-access-point.html)
- [delete-file-system](https://docs.aws.amazon.com/cli/latest/reference/s3files/delete-file-system.html)
- [delete-mount-target](https://docs.aws.amazon.com/cli/latest/reference/s3files/delete-mount-target.html)

### API Reference
- [S3 Files API Operations](https://docs.aws.amazon.com/AmazonS3/latest/API/Type_API_Reference.html)

### Blog Posts & Deep-Dives
- [AWS News Blog — Launch Announcement](https://aws.amazon.com/blogs/aws/launching-s3-files-making-s3-buckets-accessible-as-file-systems/) — CLI walkthrough, architecture diagram
- [All Things Distributed (Werner Vogels)](https://www.allthingsdistributed.com/2026/04/s3-files-and-the-changing-face-of-s3.html) — Design decisions and tradeoffs
- [Last Week in AWS](https://www.lastweekinaws.com/blog/s3-is-not-a-filesystem-but-now-theres-one-in-front-of-it/) — Pricing breakdown, EFS comparison, cost gotchas
- [ComputingForGeeks — Setup Guide](https://computingforgeeks.com/amazon-s3-files-guide-setup-performance-pricing/) — Architecture, performance benchmarks, limitations
- [ComputingForGeeks — Pricing Calculator](https://computingforgeeks.com/amazon-s3-files-pricing-cost-calculator/) — Worked pricing examples
- [Classmethod/DevelopersIO](https://dev.classmethod.jp/en/articles/amazon-s3-files-ga-mount-and-compare-efs/) — EC2 mount walkthrough, EFS comparison benchmarks

# S3 Files CDK Deployment — Troubleshooting Guide

## Two-Phase Deployment Architecture

### Why two stacks?

The project uses two CloudFormation stacks:

1. **Infra Stack** (`S3FileSystemLabInfraStack`) — VPC, NAT gateway, security groups, S3 bucket, S3 Files service IAM role
2. **Lab Stack** (`S3FileSystemLabStack`) — S3 Files resources (file system, mount targets, access point), Lambda functions

**Reasons:**
- **VPC/NAT creation takes 3-5 minutes.** If the S3 Files custom resources fail, the entire stack rolls back — including the VPC. Splitting means infra deploys once and stays.
- **IAM propagation delay.** The S3 Files service role needs time for IAM to propagate globally. By creating the role in the infra stack, it has minutes of head start before the lab stack's custom resource calls `CreateFileSystem`.
- **Faster iteration.** When debugging S3 Files custom resources, only the lab stack needs to redeploy (~1-2 min vs. ~5+ min with VPC).

### Deploy commands

```bash
# Deploy everything (infra first due to dependency)
npm run cdk:deploy:all -- --profile <your-profile>

# Deploy individually
npm run cdk:deploy:infra -- --profile <your-profile>
npm run cdk:deploy:lab -- --profile <your-profile>

# Destroy (lab first, then infra)
npm run cdk:destroy:lab -- --profile <your-profile>
npm run cdk:destroy:infra -- --profile <your-profile>
```

---

## Issues Encountered & Solutions

### 1. `AwsCustomResource` — SDK doesn't include S3 Files client

**Error:** `Package @aws-sdk/client-s3files does not exist.`

**Cause:** CDK's `AwsCustomResource` uses a generic Node.js Lambda with a bundled AWS SDK. Since S3 Files launched April 7, 2026, the bundled SDK doesn't include the `S3Files` service client.

**Solution:** Replaced `AwsCustomResource` with a custom Rust Lambda using `aws-sdk-s3files` crate + CDK `cr.Provider` pattern. The Provider handles CloudFormation custom resource protocol (callbacks, retries); the Rust Lambda just returns success/failure.

---

### 2. S3 Files API endpoint resolution

**Error:** `service error` (generic, no useful details)

**Cause:** The `aws-sdk-s3files` Rust crate couldn't resolve the service endpoint. The default endpoint `s3files.us-east-1.amazonaws.com` **does not exist** (NXDOMAIN).

**Correct endpoint:** `https://s3files.{region}.api.aws` (uses the newer `.api.aws` domain)

**How we found it:**
```bash
aws s3files list-file-systems --debug 2>&1 | grep "Endpoint provider result"
# Output: https://s3files.us-east-1.api.aws
```

**Solution:** Configure the SDK client with an explicit endpoint URL:
```rust
let endpoint_url = format!("https://s3files.{region}.api.aws");
let s3files_config = aws_sdk_s3files::config::Builder::from(&sdk_config)
    .endpoint_url(&endpoint_url)
    .build();
let client = aws_sdk_s3files::Client::from_conf(s3files_config);
```

---

### 3. `CreateFileSystem` API accepts bucket ARN, not name

**Error:** `ResourceNotFoundException: The bucket you specified does not exist.` (when passing bucket name)

**Cause:** The S3 Files `CreateFileSystem` API expects the bucket **ARN** (e.g., `arn:aws:s3:::bucket-name`), not the bucket name.

**Confirmed by:**
```bash
aws s3files create-file-system help
# --bucket: "The Amazon Resource Name (ARN) of the S3 bucket..."
# pattern: (arn:aws[a-zA-Z0-9-]*:s3:::.+)
```

**Solution:** Use `bucket.bucketArn` in the CDK construct, not `bucket.bucketName`.

---

### 4. IAM propagation delay — `s3:HeadObject` access denied

**Error:** File system stuck in `creating` status with:
`Access denied: The provided role does not have permission to call s3:HeadObject on the provided bucket.`

**Cause:** Two issues combined:
1. The service role policy was missing `s3:HeadObject` (it's a separate IAM action, NOT matched by `s3:GetObject*`)
2. Even after fixing the policy, IAM propagation takes time. If the file system is created before IAM propagates, it gets permanently stuck in `creating` with the access denied error.

**Root cause:** The service role's trust policy and permissions must match the **exact official specification** from the [S3 Files IAM prerequisites](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-files-prereq-policies.html). Even having `s3:*` on `*` is not enough if the trust policy conditions are missing.

**Critical trust policy requirements:**
The trust policy MUST include conditions scoping to the account and S3 Files service:
```json
{
  "Effect": "Allow",
  "Principal": { "Service": "elasticfilesystem.amazonaws.com" },
  "Action": "sts:AssumeRole",
  "Condition": {
    "StringEquals": { "aws:SourceAccount": "ACCOUNT_ID" },
    "ArnLike": { "aws:SourceArn": "arn:aws:s3files:REGION:ACCOUNT_ID:file-system/*" }
  }
}
```

**Required S3 permissions (official, split by resource type):**

Bucket-level (resource = `arn:aws:s3:::BUCKET`):
```
s3:ListBucket
s3:ListBucketVersions
s3:GetBucketLocation
s3:GetBucketVersioning
s3:GetBucketNotification
s3:PutBucketNotification
```

Object-level (resource = `arn:aws:s3:::BUCKET/*`):
```
s3:AbortMultipartUpload
s3:DeleteObject*
s3:GetObject*
s3:List*
s3:PutObject*
```

Both should have condition: `"aws:ResourceAccount": "ACCOUNT_ID"`

**EventBridge permissions (scoped, not wildcard):**
```
events:DeleteRule, events:DisableRule, events:EnableRule,
events:PutRule, events:PutTargets, events:RemoveTargets
```
Resource: `arn:aws:events:*:*:rule/DO-NOT-DELETE-S3-Files*`
Condition: `"events:ManagedBy": "elasticfilesystem.amazonaws.com"`

Plus read-only EventBridge:
```
events:DescribeRule, events:ListRuleNamesByTarget,
events:ListRules, events:ListTargetsByRule
```
Resource: `arn:aws:events:*:*:rule/*`

**Solution:**
1. Updated service role to use the exact official trust policy with conditions
2. Updated permissions to match the exact official policy (split bucket vs object resources, with `aws:ResourceAccount` conditions)
3. Moved the service role to the **infra stack** so IAM has minutes to propagate before the file system is created
4. File system went to `available` status immediately after applying the correct policies

---

### 5. File system polling timeout

**Error:** `Timed out waiting for file system to become available`

**Cause:** The file system was stuck in `creating` due to the IAM issue above. The polling loop (60 attempts × 5s = 5 min) expired.

**Solution:** 
- Increased Lambda timeout to 14 minutes
- Increased polling to 150 attempts × 5s = 12.5 min
- Added IAM retry logic (see #4)

---

### 6. Service role trust principal

**Error:** File system creation fails silently

**Cause:** The trust policy used `efs.amazonaws.com` but the correct principal is `elasticfilesystem.amazonaws.com`.

**Solution:**
```typescript
assumedBy: new iam.ServicePrincipal("elasticfilesystem.amazonaws.com")
```

---

### 7. Stale CDK processes blocking deployment

**Error:** `Other CLIs (PID=XXXXX) are currently synthing to cdk.out.`

**Cause:** Previous deployment sub-agents left orphaned CDK processes running.

**Solution:**
```bash
pkill -f "cdk deploy.*--profile <your-profile>"
rm -rf cdk.out
```

---

## Orphaned Resource Cleanup

After failed deployments, resources may be orphaned (not managed by any stack):

```bash
# File systems
aws s3files list-file-systems --profile <your-profile> --output json
aws s3files delete-file-system --file-system-id fs-XXXX --force-delete --profile <your-profile>

# IAM role
aws iam delete-role-policy --role-name s3-filesystem-lab-dev-s3files-service-role \
  --policy-name S3FilesFileSystemServiceRoleDefaultPolicy1493B51A --profile <your-profile>
aws iam delete-role --role-name s3-filesystem-lab-dev-s3files-service-role --profile <your-profile>

# S3 bucket
aws s3 rb s3://s3-filesystem-lab-dev-files-bucket --force --profile <your-profile>

# Log groups
aws logs describe-log-groups --profile <your-profile> \
  --query "logGroups[?contains(logGroupName, 's3-filesystem-lab')].logGroupName" --output text \
  | tr '\t' '\n' \
  | while read lg; do aws logs delete-log-group --log-group-name "$lg" --profile <your-profile>; done

# Stacks in ROLLBACK_COMPLETE
aws cloudformation delete-stack --stack-name s3-filesystem-lab-dev-s3-filesystem-lab --profile <your-profile>
```

---

## Lambda Execution Role Permissions (readwriter Lambda)

Per the [official docs](https://docs.aws.amazon.com/lambda/latest/dg/configuration-filesystem-s3files.html), the Lambda execution role needs:

```json
{
  "s3files:ClientMount": "Required for any access (mount + read)",
  "s3files:ClientWrite": "Required for write operations",
  "s3:GetObject": "Required for direct S3 reads (files >= 128KB)",
  "s3:GetObjectVersion": "For version-aware direct reads"
}
```

The `S3FilesConsoleSetup` permissions (`ListFileSystems`, `GetFileSystem`, etc.) are **only needed for console users**, NOT for the Lambda execution role.

---

## Useful Debug Commands

```bash
# Check file system status and error message
aws s3files list-file-systems --profile <your-profile> --output json

# Get custom resource Lambda logs
LOG_GROUP="/aws/lambda/s3-filesystem-lab-dev-s3-files-custom-resource"
STREAM=$(aws logs describe-log-streams --log-group-name "$LOG_GROUP" \
  --order-by LastEventTime --descending --limit 1 --profile <your-profile> \
  --query 'logStreams[0].logStreamName' --output text)
aws logs get-log-events --log-group-name "$LOG_GROUP" \
  --log-stream-name "$STREAM" --profile <your-profile> \
  --query 'events[*].message' --output text

# Check CloudFormation failure events
aws cloudformation describe-stack-events \
  --stack-name s3-filesystem-lab-dev-s3-filesystem-lab --profile <your-profile> \
  --query "StackEvents[?ResourceStatus=='CREATE_FAILED'].[LogicalResourceId,ResourceStatusReason]" \
  --output table

# Test S3 Files endpoint
nslookup s3files.us-east-1.api.aws

# Find the actual endpoint the CLI uses
aws s3files list-file-systems --debug 2>&1 | grep "Endpoint provider result"
```

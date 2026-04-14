# S3 Files CDK Deployment — Troubleshooting Guide

## Current Architecture (aws-cdk-lib >= 2.250.0)

Single stack. Everything — VPC, SGs, bucket, service role, S3 Files filesystem/mount targets/access point, and the Rust Lambda — is created by one `cdk deploy` call using the native L1 constructs in `aws-cdk-lib/aws-s3files` plus `lambda.FileSystem.fromS3FilesAccessPoint(...)`.

See [`deployment.md`](./deployment.md) for the flow.

---

## Things That Can Still Go Wrong

### 1. Mount targets stuck in `creating`

**Symptom:** `cdk deploy` hangs on `MountTarget0` / `MountTarget1` for >10 minutes.

**Likely cause:** DNS resolution is off on the VPC, or private subnets lack egress (no NAT gateway).

**Fix:** Ensure the VPC has `enableDnsSupport` and `enableDnsHostnames` set and that mount-target subnets have a route to the NAT gateway (the CDK VPC construct used here sets both by default).

---

### 2. FileSystem creation fails with `s3:HeadObject access denied`

**Symptom:** CloudFormation event on `FileSystem`: *"The provided role does not have permission to call s3:HeadObject on the provided bucket."*

**Cause:** The service role trust policy is missing the required conditions. `s3:HeadObject` is NOT a real IAM action — the error reflects missing trust policy conditions, not S3 permissions.

**Fix:** The trust policy MUST include:
```json
{
  "Effect": "Allow",
  "Principal": { "Service": "elasticfilesystem.amazonaws.com" },
  "Action": "sts:AssumeRole",
  "Condition": {
    "StringEquals": { "aws:SourceAccount": "ACCOUNT_ID" },
    "ArnLike":     { "aws:SourceArn":     "arn:aws:s3files:REGION:ACCOUNT_ID:file-system/*" }
  }
}
```

The CDK code in `lib/stacks/s3-filesystem-lab.ts` already wires this — don't remove the `.withConditions(...)` call on the `ServicePrincipal`.

---

### 3. Trust principal must be `elasticfilesystem.amazonaws.com`

Not `efs.amazonaws.com`, not `s3files.amazonaws.com`. S3 Files uses EFS under the hood, so the service principal reflects that.

---

### 4. `CreateFileSystem` wants the bucket ARN, not the bucket name

If you're tweaking the L1 construct, pass `bucket.bucketArn` to `new s3files.CfnFileSystem({ bucket: ... })`. The prop is named `bucket` but it's an ARN. The CLI's `--bucket` flag has the same quirk.

---

### 5. Lambda times out on first invoke

Mount targets take ~5 minutes to become `available`. CloudFormation only waits for them to reach `creating` before moving on, so the Lambda may be created before the mount is fully online. If the Lambda is invoked immediately after `cdk deploy` finishes, the mount may not be ready yet and the Lambda's filesystem thread fails.

**Fix:** Wait 1-2 minutes after `cdk deploy` completes before the first invoke, or re-invoke once on failure.

---

### 6. Stale CDK processes blocking synth

```
Other CLIs (PID=XXXXX) are currently synthing to cdk.out.
```

Usually leftover from a crashed deploy.

```bash
pkill -f "cdk"
rm -rf cdk.out
```

---

## Orphaned Resource Cleanup

If a deploy fails mid-way and `cdk destroy` can't finish, clean up manually:

```bash
# File system + mount targets
aws s3files list-file-systems --profile <p>
aws s3files list-mount-targets --file-system-id fs-XXXX --profile <p>
aws s3files delete-mount-target --mount-target-id fsmt-XXXX --profile <p>
# Wait for mount targets to go away, then:
aws s3files delete-file-system --file-system-id fs-XXXX --force-delete --profile <p>

# IAM role
aws iam list-role-policies --role-name s3-filesystem-lab-dev-s3files-service-role --profile <p>
aws iam delete-role-policy --role-name ... --policy-name ... --profile <p>
aws iam delete-role --role-name s3-filesystem-lab-dev-s3files-service-role --profile <p>

# S3 bucket
aws s3 rb s3://s3-filesystem-lab-dev-files-bucket --force --profile <p>

# Stack in ROLLBACK_COMPLETE
aws cloudformation delete-stack --stack-name s3-filesystem-lab-dev-s3-filesystem-lab --profile <p>
```

---

## Lambda Execution Role Permissions

Handled automatically by `lambda.FileSystem.fromS3FilesAccessPoint(...)`, which attaches:

- `s3files:ClientMount` scoped to the access point ARN
- `s3files:ClientMount` + `s3files:ClientWrite` scoped to the file system ARN

You only need to add `s3:GetObject*` on the bucket if your Lambda also reads >=128KB objects directly via the S3 API (our `withS3Files(ap, path, bucket)` does this via `bucket.grantRead(role)` when a bucket is passed).

The `S3FilesConsoleSetup` permissions (`ListFileSystems`, `GetFileSystem`, etc.) are **only for console users**, not for the Lambda execution role.

---

## Useful Debug Commands

```bash
# File system status
aws s3files list-file-systems --profile <p> --output json
aws s3files get-file-system --file-system-id fs-XXXX --profile <p>

# Mount target status
aws s3files list-mount-targets --file-system-id fs-XXXX --profile <p>

# CloudFormation failure events
aws cloudformation describe-stack-events \
  --stack-name s3-filesystem-lab-dev-s3-filesystem-lab --profile <p> \
  --query "StackEvents[?ResourceStatus=='CREATE_FAILED'].[LogicalResourceId,ResourceStatusReason]" \
  --output table

# Lambda logs
aws logs tail /aws/lambda/s3-filesystem-lab-dev-s3-files-readwriter \
  --follow --profile <p>

# Verify endpoint (if debugging SDK-side code)
aws s3files list-file-systems --debug 2>&1 | grep "Endpoint provider result"
# Expected: https://s3files.<region>.api.aws
```

---

## Historical: Issues From the Pre-L1 Workaround (archived)

The sections below document issues hit when this project used a Rust custom-resource Lambda + `AwsCustomResource` to create S3 Files resources, before `aws-cdk-lib` 2.250.0. They're kept for reference but no longer apply to the current codebase.

### 1. `AwsCustomResource` — SDK didn't bundle `@aws-sdk/client-s3files`

Resolved by switching to a Rust Lambda using the `aws-sdk-s3files` crate + `cr.Provider`. Obsolete now that L1 constructs exist.

### 2. SDK endpoint resolution

The default endpoint `s3files.<region>.amazonaws.com` does not exist (NXDOMAIN). The correct one is `https://s3files.<region>.api.aws`. Still relevant if you write your own SDK-calling code (e.g., a helper Lambda) — set `endpoint_url` explicitly:

```rust
let endpoint_url = format!("https://s3files.{region}.api.aws");
let cfg = aws_sdk_s3files::config::Builder::from(&sdk_config)
    .endpoint_url(&endpoint_url)
    .build();
```

CloudFormation itself doesn't hit this — it uses its own endpoint discovery.

### 3. Two-phase stack split for IAM propagation

The old layout deployed an infra stack (role + VPC) first, waited, then deployed the lab stack whose custom-resource Lambda called `CreateFileSystem`. Needed because SDK calls from Lambda hit IAM before propagation completed. CloudFormation handles propagation for its own resources, so a single stack works now.

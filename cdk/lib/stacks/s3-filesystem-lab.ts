import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3files from "aws-cdk-lib/aws-s3files";
import { Construct } from "constructs";
import { getNamePrefixed } from "../utils/prefix";
import { RustLambdaFunctionBuilder } from "../constructs/lambda/rust-lambda-function-builder";
import { Environment } from "../types/environment";

export interface S3FileSystemLabStackProps extends cdk.StackProps {
    environment: Environment;
}

export class S3FileSystemLabStack extends cdk.Stack {
    constructor(
        scope: Construct,
        id: string,
        props: S3FileSystemLabStackProps,
    ) {
        super(scope, id, props);

        const { environment } = props;

        const removalPolicy =
            environment.envName === "prod"
                ? cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE
                : cdk.RemovalPolicy.DESTROY;

        /**
         * VPC
         */
        const vpc = new ec2.Vpc(this, "Vpc", {
            vpcName: getNamePrefixed("vpc", environment),
            maxAzs: 2,
            natGateways: 1,
            subnetConfiguration: [
                {
                    name: "Public",
                    subnetType: ec2.SubnetType.PUBLIC,
                    cidrMask: 24,
                },
                {
                    name: "Private",
                    subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
                    cidrMask: 24,
                },
            ],
        });

        /**
         * Security Groups
         */
        const lambdaSg = new ec2.SecurityGroup(this, "LambdaSg", {
            vpc,
            securityGroupName: getNamePrefixed("lambda-sg", environment),
            description: "Security group for Lambda functions",
        });

        const nfsSg = new ec2.SecurityGroup(this, "NfsSg", {
            vpc,
            securityGroupName: getNamePrefixed("nfs-sg", environment),
            description: "Security group for S3 Files mount targets (NFS)",
        });
        // Ingress from lambdaSg on 2049 is added automatically by
        // lambda.FileSystem.fromS3FilesAccessPoint when the Lambda attaches.

        /**
         * S3 Bucket (versioning required for S3 Files)
         */
        const bucket = new s3.Bucket(this, "FilesBucket", {
            bucketName: getNamePrefixed("files-bucket", environment),
            versioned: true,
            encryption: s3.BucketEncryption.S3_MANAGED,
            removalPolicy,
            autoDeleteObjects: removalPolicy === cdk.RemovalPolicy.DESTROY,
        });

        /**
         * S3 Files Service IAM Role
         */
        const s3FilesServiceRole = new iam.Role(this, "S3FilesServiceRole", {
            roleName: getNamePrefixed("s3files-service-role", environment),
            assumedBy: new iam.ServicePrincipal(
                "elasticfilesystem.amazonaws.com",
            ).withConditions({
                StringEquals: {
                    "aws:SourceAccount": cdk.Aws.ACCOUNT_ID,
                },
                ArnLike: {
                    "aws:SourceArn": `arn:aws:s3files:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:file-system/*`,
                },
            }),
        });

        s3FilesServiceRole.addToPolicy(
            new iam.PolicyStatement({
                sid: "S3BucketPermissions",
                effect: iam.Effect.ALLOW,
                actions: [
                    "s3:ListBucket",
                    "s3:ListBucketVersions",
                    "s3:GetBucketLocation",
                    "s3:GetBucketVersioning",
                    "s3:GetBucketNotification",
                    "s3:PutBucketNotification",
                ],
                resources: [bucket.bucketArn],
                conditions: {
                    StringEquals: {
                        "aws:ResourceAccount": cdk.Aws.ACCOUNT_ID,
                    },
                },
            }),
        );

        s3FilesServiceRole.addToPolicy(
            new iam.PolicyStatement({
                sid: "S3ObjectPermissions",
                effect: iam.Effect.ALLOW,
                actions: [
                    "s3:AbortMultipartUpload",
                    "s3:DeleteObject*",
                    "s3:GetObject*",
                    "s3:List*",
                    "s3:PutObject*",
                ],
                resources: [`${bucket.bucketArn}/*`],
                conditions: {
                    StringEquals: {
                        "aws:ResourceAccount": cdk.Aws.ACCOUNT_ID,
                    },
                },
            }),
        );

        s3FilesServiceRole.addToPolicy(
            new iam.PolicyStatement({
                sid: "EventBridgeManage",
                effect: iam.Effect.ALLOW,
                actions: [
                    "events:DeleteRule",
                    "events:DisableRule",
                    "events:EnableRule",
                    "events:PutRule",
                    "events:PutTargets",
                    "events:RemoveTargets",
                ],
                resources: ["arn:aws:events:*:*:rule/DO-NOT-DELETE-S3-Files*"],
                conditions: {
                    StringEquals: {
                        "events:ManagedBy": "elasticfilesystem.amazonaws.com",
                    },
                },
            }),
        );

        s3FilesServiceRole.addToPolicy(
            new iam.PolicyStatement({
                sid: "EventBridgeRead",
                effect: iam.Effect.ALLOW,
                actions: [
                    "events:DescribeRule",
                    "events:ListRuleNamesByTarget",
                    "events:ListRules",
                    "events:ListTargetsByRule",
                ],
                resources: ["arn:aws:events:*:*:rule/*"],
            }),
        );

        /**
         * S3 Files: FileSystem, MountTargets (one per private subnet), AccessPoint
         */
        const fileSystem = new s3files.CfnFileSystem(this, "FileSystem", {
            bucket: bucket.bucketArn,
            roleArn: s3FilesServiceRole.roleArn,
            acceptBucketWarning: true,
        });
        fileSystem.applyRemovalPolicy(removalPolicy);

        const privateSubnets = vpc.selectSubnets({
            subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
        }).subnets;

        privateSubnets.forEach((subnet, i) => {
            new s3files.CfnMountTarget(this, `MountTarget${i}`, {
                fileSystemId: fileSystem.ref,
                subnetId: subnet.subnetId,
                securityGroups: [nfsSg.securityGroupId],
            });
        });

        const accessPoint = new s3files.CfnAccessPoint(this, "AccessPoint", {
            fileSystemId: fileSystem.ref,
            posixUser: {
                uid: "1001",
                gid: "1001",
            },
            rootDirectory: {
                path: "/s3files",
                creationPermissions: {
                    ownerUid: "1001",
                    ownerGid: "1001",
                    permissions: "0755",
                },
            },
        });

        /**
         * Lambda Function — S3 Files ReadWriter
         */
        const readwriterLambda = new RustLambdaFunctionBuilder(
            this,
            "S3FilesReadWriterLambda",
            {
                name: "s3-files-readwriter",
                environment,
            },
        )
            .withLogGroup()
            .withManifest("s3-files-readwriter")
            .withMemorySize(512)
            .withEnvironmentVariables({
                RUST_LOG: environment.logLevel,
                RUST_ENV: environment.envName,
                MOUNT_PATH: "/mnt/s3files",
            })
            .withDuration(cdk.Duration.minutes(1))
            .withVpc(vpc, [lambdaSg])
            .withS3Files(accessPoint, "/mnt/s3files", bucket)
            .build();

        readwriterLambda.applyRemovalPolicy(removalPolicy);

        /**
         * Stack Exports
         */
        new cdk.CfnOutput(this, "ExportBucketName", {
            exportName: getNamePrefixed("files-bucket-name", environment),
            value: bucket.bucketName,
        });

        new cdk.CfnOutput(this, "ExportFileSystemId", {
            exportName: getNamePrefixed("s3files-filesystem-id", environment),
            value: fileSystem.ref,
        });

        new cdk.CfnOutput(this, "ExportAccessPointArn", {
            exportName: getNamePrefixed("s3files-access-point-arn", environment),
            value: accessPoint.attrAccessPointArn,
        });

        new cdk.CfnOutput(this, "ExportReadWriterLambdaArn", {
            exportName: getNamePrefixed(
                "s3-files-readwriter-lambda-arn",
                environment,
            ),
            value: readwriterLambda.functionArn,
        });
    }
}

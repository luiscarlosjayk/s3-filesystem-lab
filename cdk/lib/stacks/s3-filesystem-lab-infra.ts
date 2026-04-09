import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3 from "aws-cdk-lib/aws-s3";
import { Construct } from "constructs";
import { getNamePrefixed } from "../utils/prefix";
import { Environment } from "../types/environment";

export interface S3FileSystemLabInfraStackProps extends cdk.StackProps {
    environment: Environment;
}

export class S3FileSystemLabInfraStack extends cdk.Stack {
    public readonly vpc: ec2.IVpc;
    public readonly lambdaSg: ec2.ISecurityGroup;
    public readonly nfsSg: ec2.ISecurityGroup;
    public readonly bucket: s3.IBucket;
    public readonly s3FilesServiceRole: iam.Role;

    constructor(
        scope: Construct,
        id: string,
        props: S3FileSystemLabInfraStackProps,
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
        this.vpc = new ec2.Vpc(this, "Vpc", {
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
        this.lambdaSg = new ec2.SecurityGroup(this, "LambdaSg", {
            vpc: this.vpc,
            securityGroupName: getNamePrefixed("lambda-sg", environment),
            description: "Security group for Lambda functions",
        });

        this.nfsSg = new ec2.SecurityGroup(this, "NfsSg", {
            vpc: this.vpc,
            securityGroupName: getNamePrefixed("nfs-sg", environment),
            description: "Security group for S3 Files mount targets (NFS)",
        });

        this.nfsSg.addIngressRule(
            this.lambdaSg,
            ec2.Port.tcp(2049),
            "Allow NFS from Lambda",
        );

        /**
         * S3 Bucket (versioning required for S3 Files)
         */
        this.bucket = new s3.Bucket(this, "FilesBucket", {
            bucketName: getNamePrefixed("files-bucket", environment),
            versioned: true,
            encryption: s3.BucketEncryption.S3_MANAGED,
            removalPolicy,
            autoDeleteObjects: removalPolicy === cdk.RemovalPolicy.DESTROY,
        });

        /**
         * S3 Files Service IAM Role
         * Created here (infra stack) so IAM has time to propagate before
         * the lab stack creates the file system.
         */
        this.s3FilesServiceRole = new iam.Role(this, "S3FilesServiceRole", {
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

        // Bucket-level permissions (resource = bucket ARN, no /*)
        this.s3FilesServiceRole.addToPolicy(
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
                resources: [this.bucket.bucketArn],
                conditions: {
                    StringEquals: {
                        "aws:ResourceAccount": cdk.Aws.ACCOUNT_ID,
                    },
                },
            }),
        );

        // Object-level permissions (resource = bucket ARN/*)
        this.s3FilesServiceRole.addToPolicy(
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
                resources: [`${this.bucket.bucketArn}/*`],
                conditions: {
                    StringEquals: {
                        "aws:ResourceAccount": cdk.Aws.ACCOUNT_ID,
                    },
                },
            }),
        );

        // EventBridge — manage rules created by S3 Files
        this.s3FilesServiceRole.addToPolicy(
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

        // EventBridge — read rules
        this.s3FilesServiceRole.addToPolicy(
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
    }
}

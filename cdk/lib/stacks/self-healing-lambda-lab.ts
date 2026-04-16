import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3files from "aws-cdk-lib/aws-s3files";
import * as codecommit from "aws-cdk-lib/aws-codecommit";
import * as sns from "aws-cdk-lib/aws-sns";
import * as sqs from "aws-cdk-lib/aws-sqs";
import * as events from "aws-cdk-lib/aws-events";
import * as codebuild from "aws-cdk-lib/aws-codebuild";
import * as codepipeline from "aws-cdk-lib/aws-codepipeline";
import * as cpActions from "aws-cdk-lib/aws-codepipeline-actions";
import { FoundationModelIdentifier } from "aws-cdk-lib/aws-bedrock";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import { Construct } from "constructs";
import * as path from "node:path";
import { getNamePrefixed } from "../utils/prefix";
import { Environment } from "../types/environment";
import { RustLambdaFunctionBuilder } from "../constructs/lambda/rust-lambda-function-builder";
import { NodejsLambdaFunctionBuilder } from "../constructs/lambda/nodejs-lambda-function-builder";

export interface SelfHealingLambdaLabStackProps extends cdk.StackProps {
    environment: Environment;
}

export class SelfHealingLambdaLabStack extends cdk.Stack {
    constructor(
        scope: Construct,
        id: string,
        props: SelfHealingLambdaLabStackProps,
    ) {
        super(scope, id, props);

        const { environment } = props;

        const removalPolicy =
            environment.envName === "prod"
                ? cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE
                : cdk.RemovalPolicy.DESTROY;

        /**
         * VPC — dedicated, not shared with s3-filesystem-lab.
         */
        const vpc = new ec2.Vpc(this, "Vpc", {
            vpcName: getNamePrefixed("sh-vpc", environment),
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
         * Security Groups — Lambda egress + NFS mount target ingress.
         */
        const lambdaSg = new ec2.SecurityGroup(this, "LambdaSg", {
            vpc,
            securityGroupName: getNamePrefixed("sh-lambda-sg", environment),
            description: "Security group for self-healing tool Lambdas",
        });

        const nfsSg = new ec2.SecurityGroup(this, "NfsSg", {
            vpc,
            securityGroupName: getNamePrefixed("sh-nfs-sg", environment),
            description: "Security group for self-healing S3 Files mount targets",
        });

        /**
         * S3 Bucket — backing store for S3 Files. Versioning required.
         */
        const filesBucket = new s3.Bucket(this, "FilesBucket", {
            bucketName: getNamePrefixed("sh-files-bucket", environment),
            versioned: true,
            encryption: s3.BucketEncryption.S3_MANAGED,
            removalPolicy,
            autoDeleteObjects: removalPolicy === cdk.RemovalPolicy.DESTROY,
        });

        /**
         * S3 Files Service Role — trust policy MUST include aws:SourceAccount +
         * aws:SourceArn conditions, otherwise FileSystem creation fails.
         */
        const s3FilesServiceRole = new iam.Role(this, "S3FilesServiceRole", {
            roleName: getNamePrefixed(
                "sh-s3files-service-role",
                environment,
            ),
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
                resources: [filesBucket.bucketArn],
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
                resources: [`${filesBucket.bucketArn}/*`],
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
                resources: [
                    "arn:aws:events:*:*:rule/DO-NOT-DELETE-S3-Files*",
                ],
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
         * S3 Files: FileSystem, per-subnet MountTargets, and AccessPoint.
         * Access point root = /self-healing, uid/gid 1001, perms 0755.
         */
        const fileSystem = new s3files.CfnFileSystem(this, "FileSystem", {
            bucket: filesBucket.bucketArn,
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
                path: "/self-healing",
                creationPermissions: {
                    ownerUid: "1001",
                    ownerGid: "1001",
                    permissions: "0755",
                },
            },
        });

        /**
         * Target Lambda execution role — created in the main stack and exported
         * so the target-app CFN template (owned by the pipeline) can import it.
         */
        const targetLambdaRole = new iam.Role(this, "TargetLambdaRole", {
            roleName: getNamePrefixed("sh-target-lambda-role", environment),
            assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
            managedPolicies: [
                iam.ManagedPolicy.fromAwsManagedPolicyName(
                    "service-role/AWSLambdaBasicExecutionRole",
                ),
                iam.ManagedPolicy.fromAwsManagedPolicyName(
                    "service-role/AWSLambdaVPCAccessExecutionRole",
                ),
            ],
        });

        /**
         * CodeCommit repo — seeded on first create from cdk/seed/target-buggy/.
         * Subsequent deploys do NOT re-seed; Phase 2 pushes real files via
         * `aws codecommit create-commit`.
         */
        const targetRepo = new codecommit.Repository(this, "TargetRepo", {
            repositoryName: getNamePrefixed("sh-demo-target", environment),
            description:
                "Seed repo for the self-healing Lambda lab. Agent pushes fixes here.",
            code: codecommit.Code.fromDirectory(
                path.join(__dirname, "..", "..", "seed", "target-buggy"),
                "main",
            ),
        });
        targetRepo.applyRemovalPolicy(removalPolicy);

        /**
         * Artifact bucket — consumed by CodeBuild + CodePipeline in Phase 4.
         */
        const artifactBucket = new s3.Bucket(this, "ArtifactBucket", {
            bucketName: getNamePrefixed("sh-artifacts", environment),
            versioned: true,
            encryption: s3.BucketEncryption.S3_MANAGED,
            removalPolicy,
            autoDeleteObjects: removalPolicy === cdk.RemovalPolicy.DESTROY,
            blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
        });

        /**
         * SNS topic — orchestrator publishes healing results here.
         */
        const healedTopic = new sns.Topic(this, "HealedTopic", {
            topicName: getNamePrefixed("sh-healed", environment),
            displayName: "Self-healing Lambda — healing results",
        });

        /**
         * SQS DLQ — target Lambda async failures land here.
         * The starter Lambda (Phase 3) reads from this queue.
         */
        const targetDlq = new sqs.Queue(this, "TargetDlq", {
            queueName: getNamePrefixed("sh-target-dlq", environment),
            retentionPeriod: cdk.Duration.days(14),
            visibilityTimeout: cdk.Duration.minutes(6),
        });

        // The target Lambda (created by pipeline) needs permission to send to DLQ.
        // Grant via the target Lambda's execution role which we own.
        targetDlq.grantSendMessages(targetLambdaRole);

        /**
         * EventBridge rule — routes self-healing.demo events to the target Lambda.
         * The target Lambda is created by the pipeline with a predictable name.
         * Disabled by default; enable manually during demo.
         */
        const targetLambdaArn = `arn:aws:lambda:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:function:self-healing-demo-target`;

        const demoEventRule = new events.CfnRule(this, "DemoEventRule", {
            name: getNamePrefixed("sh-demo-event-rule", environment),
            description: "Routes self-healing demo events to the target Lambda",
            state: "DISABLED",
            eventPattern: {
                source: ["self-healing.demo"],
                "detail-type": ["test"],
            },
            targets: [
                {
                    id: "TargetLambda",
                    arn: targetLambdaArn,
                    retryPolicy: { maximumRetryAttempts: 0 },
                },
            ],
        });

        /**
         * CodeBuild project — compiles the Rust target Lambda via cargo-lambda.
         * Uses secondary artifacts: BuildOutput (template) + LambdaCode (bootstrap).
         */
        const buildProject = new codebuild.PipelineProject(
            this,
            "BuildProject",
            {
                projectName: getNamePrefixed("sh-build", environment),
                environment: {
                    buildImage:
                        codebuild.LinuxBuildImage.AMAZON_LINUX_2_5,
                    computeType: codebuild.ComputeType.MEDIUM,
                },
                buildSpec: codebuild.BuildSpec.fromSourceFilename(
                    "buildspec.yml",
                ),
                cache: codebuild.Cache.local(
                    codebuild.LocalCacheMode.CUSTOM,
                ),
                timeout: cdk.Duration.minutes(30),
            },
        );

        /**
         * CodePipeline — Source (CodeCommit) → Build (CodeBuild) → Deploy (CFN).
         */
        const sourceOutput = new codepipeline.Artifact("SourceOutput");
        const buildOutput = new codepipeline.Artifact("BuildOutput");
        const lambdaCodeOutput = new codepipeline.Artifact("LambdaCode");

        // CFN deploy role — can create/update Lambda + EventInvokeConfig in
        // the target-app stack, and read from the artifact bucket.
        const cfnDeployRole = new iam.Role(this, "CfnDeployRole", {
            roleName: getNamePrefixed("sh-cfn-deploy-role", environment),
            assumedBy: new iam.ServicePrincipal("cloudformation.amazonaws.com"),
        });

        cfnDeployRole.addToPolicy(
            new iam.PolicyStatement({
                actions: [
                    "lambda:CreateFunction",
                    "lambda:UpdateFunctionCode",
                    "lambda:UpdateFunctionConfiguration",
                    "lambda:DeleteFunction",
                    "lambda:GetFunction",
                    "lambda:GetFunctionConfiguration",
                    "lambda:AddPermission",
                    "lambda:RemovePermission",
                    "lambda:TagResource",
                    "lambda:UntagResource",
                    "lambda:ListTags",
                    "lambda:PutFunctionEventInvokeConfig",
                    "lambda:UpdateFunctionEventInvokeConfig",
                    "lambda:DeleteFunctionEventInvokeConfig",
                    "lambda:GetFunctionEventInvokeConfig",
                ],
                resources: [
                    `arn:aws:lambda:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:function:self-healing-demo-target`,
                    `arn:aws:lambda:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:function:self-healing-demo-target:*`,
                ],
            }),
        );

        cfnDeployRole.addToPolicy(
            new iam.PolicyStatement({
                actions: ["iam:PassRole"],
                resources: [targetLambdaRole.roleArn],
            }),
        );

        // EC2 permissions needed because the Lambda has VpcConfig.
        cfnDeployRole.addToPolicy(
            new iam.PolicyStatement({
                actions: [
                    "ec2:DescribeSubnets",
                    "ec2:DescribeSecurityGroups",
                    "ec2:DescribeVpcs",
                    "ec2:DescribeNetworkInterfaces",
                ],
                resources: ["*"],
            }),
        );

        artifactBucket.grantRead(cfnDeployRole);

        const targetAppStackName = "self-healing-demo-target-app";

        const pipeline = new codepipeline.Pipeline(this, "Pipeline", {
            pipelineName: getNamePrefixed("sh-pipeline", environment),
            artifactBucket,
            pipelineType: codepipeline.PipelineType.V2,
            stages: [
                {
                    stageName: "Source",
                    actions: [
                        new cpActions.CodeCommitSourceAction({
                            actionName: "CodeCommit",
                            repository: targetRepo,
                            output: sourceOutput,
                            branch: "main",
                            trigger:
                                cpActions.CodeCommitTrigger.EVENTS,
                        }),
                    ],
                },
                {
                    stageName: "Build",
                    actions: [
                        new cpActions.CodeBuildAction({
                            actionName: "Build",
                            project: buildProject,
                            input: sourceOutput,
                            outputs: [buildOutput, lambdaCodeOutput],
                        }),
                    ],
                },
                {
                    stageName: "Deploy",
                    actions: [
                        new cpActions.CloudFormationCreateUpdateStackAction(
                            {
                                actionName: "DeployTargetApp",
                                stackName: targetAppStackName,
                                templatePath:
                                    buildOutput.atPath("target.yaml"),
                                adminPermissions: false,
                                deploymentRole: cfnDeployRole,
                                parameterOverrides: {
                                    CodeS3Bucket:
                                        lambdaCodeOutput.bucketName,
                                    CodeS3Key:
                                        lambdaCodeOutput.objectKey,
                                    VpcId: vpc.vpcId,
                                    SubnetIds: cdk.Fn.join(
                                        ",",
                                        privateSubnets.map(
                                            (s) => s.subnetId,
                                        ),
                                    ),
                                    SecurityGroupId:
                                        lambdaSg.securityGroupId,
                                    ExecutionRoleArn:
                                        targetLambdaRole.roleArn,
                                    DlqArn: targetDlq.queueArn,
                                    EventBridgeRuleArn:
                                        demoEventRule.attrArn,
                                },
                                extraInputs: [lambdaCodeOutput],
                            },
                        ),
                    ],
                },
            ],
        });

        // Grant pipeline role CloudFormation permissions for the target-app stack.
        pipeline.role.addToPrincipalPolicy(
            new iam.PolicyStatement({
                actions: [
                    "cloudformation:CreateStack",
                    "cloudformation:UpdateStack",
                    "cloudformation:DeleteStack",
                    "cloudformation:DescribeStacks",
                    "cloudformation:DescribeStackEvents",
                    "cloudformation:GetTemplate",
                    "cloudformation:SetStackPolicy",
                    "cloudformation:ValidateTemplate",
                ],
                resources: [
                    `arn:aws:cloudformation:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:stack/${targetAppStackName}/*`,
                ],
            }),
        );

        void pipeline;

        /**
         * =====================================================================
         * Phase 3 — Self-healing orchestrator + tool Lambdas
         * =====================================================================
         *
         * Architecture:
         *   targetDlq ──SqsEventSource──▶ sh-starter (Rust)
         *                                    │ async-Invoke (Event)
         *                                    ▼
         *                          sh-orchestrator (Node.js/TS, Durable)
         *                                    │ sync Invoke per tool call
         *                                    ▼
         *                 ┌─────────────┬──────────────┬──────────────┐
         *                 │ sh-tool-    │ sh-tool-     │ sh-tool-     │
         *                 │ repo-read   │ repo-write   │ repo-list    │
         *                 │ repo-cc-snap│ logs-read    │ bedrock-     │
         *                 │ (mount)     │ (no mount)   │ converse     │
         *                 └─────────────┴──────────────┴──────────────┘
         *
         * Tool bodies are stubs in Step 1; fleshed out in Step 4.
         * Orchestrator body is a stub in Step 1; fleshed out in Step 5.
         * The starter has a real body so Step 3 can prove end-to-end wiring.
         */

        const targetLogGroup = `/aws/lambda/self-healing-demo-target`;
        const targetLogGroupArn = `arn:aws:logs:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:log-group:${targetLogGroup}:*`;
        const bedrockModelId = "us.anthropic.claude-sonnet-4-5-20250929-v1:0";

        /**
         * Shared S3 Files `FileSystem` — CDK 2.250.0 limitation: calling
         * `lambda.FileSystem.fromS3FilesAccessPoint(ap, ...)` twice on the
         * same access point collides on child constructs (`MountTargetSG0`).
         * Build it once and share across all 4 mount-bearing Lambdas.
         */
        const sharedFilesystem = cdk.aws_lambda.FileSystem.fromS3FilesAccessPoint(
            accessPoint,
            "/mnt/s3files",
        );

        /**
         * Mount-bearing Rust tool Lambdas — filesystem I/O tools.
         */
        const toolRepoRead = new RustLambdaFunctionBuilder(
            this,
            "ToolRepoReadLambda",
            { name: "sh-tool-repo-read", environment },
        )
            .withLogGroup()
            .withMemorySize(512)
            .withEnvironmentVariables({
                RUST_LOG: environment.logLevel,
                RUST_ENV: environment.envName,
                MOUNT_PATH: "/mnt/s3files",
            })
            .withDuration(cdk.Duration.seconds(30))
            .withVpc(vpc, [lambdaSg])
            .withFileSystem(sharedFilesystem, filesBucket)
            .build();
        toolRepoRead.applyRemovalPolicy(removalPolicy);

        const toolRepoWrite = new RustLambdaFunctionBuilder(
            this,
            "ToolRepoWriteLambda",
            { name: "sh-tool-repo-write", environment },
        )
            .withLogGroup()
            .withMemorySize(512)
            .withEnvironmentVariables({
                RUST_LOG: environment.logLevel,
                RUST_ENV: environment.envName,
                MOUNT_PATH: "/mnt/s3files",
            })
            .withDuration(cdk.Duration.seconds(30))
            .withVpc(vpc, [lambdaSg])
            .withFileSystem(sharedFilesystem, filesBucket)
            .build();
        toolRepoWrite.applyRemovalPolicy(removalPolicy);

        const toolRepoList = new RustLambdaFunctionBuilder(
            this,
            "ToolRepoListLambda",
            { name: "sh-tool-repo-list", environment },
        )
            .withLogGroup()
            .withMemorySize(512)
            .withEnvironmentVariables({
                RUST_LOG: environment.logLevel,
                RUST_ENV: environment.envName,
                MOUNT_PATH: "/mnt/s3files",
            })
            .withDuration(cdk.Duration.seconds(30))
            .withVpc(vpc, [lambdaSg])
            .withFileSystem(sharedFilesystem, filesBucket)
            .build();
        toolRepoList.applyRemovalPolicy(removalPolicy);

        const toolCodecommitSnapshot = new RustLambdaFunctionBuilder(
            this,
            "ToolCodecommitSnapshotLambda",
            { name: "sh-tool-codecommit-snapshot", environment },
        )
            .withLogGroup()
            .withMemorySize(512)
            .withEnvironmentVariables({
                RUST_LOG: environment.logLevel,
                RUST_ENV: environment.envName,
                MOUNT_PATH: "/mnt/s3files",
                TARGET_REPO_NAME: targetRepo.repositoryName,
            })
            .withDuration(cdk.Duration.seconds(60))
            .withVpc(vpc, [lambdaSg])
            .withFileSystem(sharedFilesystem, filesBucket)
            .attachInlinePolicy(
                new iam.Policy(this, "ToolCodecommitSnapshotPolicy", {
                    statements: [
                        new iam.PolicyStatement({
                            effect: iam.Effect.ALLOW,
                            actions: [
                                "codecommit:GetBranch",
                                "codecommit:GetFolder",
                                "codecommit:GetFile",
                                "codecommit:GetCommit",
                            ],
                            resources: [targetRepo.repositoryArn],
                        }),
                    ],
                }),
            )
            .build();
        toolCodecommitSnapshot.applyRemovalPolicy(removalPolicy);

        /**
         * Non-mount Rust tool Lambdas — logs + Bedrock.
         */
        const toolLogsRead = new RustLambdaFunctionBuilder(
            this,
            "ToolLogsReadLambda",
            { name: "sh-tool-logs-read", environment },
        )
            .withLogGroup()
            .withMemorySize(256)
            .withEnvironmentVariables({
                RUST_LOG: environment.logLevel,
                RUST_ENV: environment.envName,
                TARGET_LOG_GROUP: targetLogGroup,
            })
            .withDuration(cdk.Duration.seconds(30))
            .attachInlinePolicy(
                new iam.Policy(this, "ToolLogsReadPolicy", {
                    statements: [
                        new iam.PolicyStatement({
                            effect: iam.Effect.ALLOW,
                            actions: [
                                "logs:FilterLogEvents",
                                "logs:GetLogEvents",
                                "logs:DescribeLogStreams",
                            ],
                            resources: [targetLogGroupArn],
                        }),
                    ],
                }),
            )
            .build();
        toolLogsRead.applyRemovalPolicy(removalPolicy);

        const toolBedrockConverse = new RustLambdaFunctionBuilder(
            this,
            "ToolBedrockConverseLambda",
            { name: "sh-tool-bedrock-converse", environment },
        )
            .withLogGroup()
            .withMemorySize(512)
            .withEnvironmentVariables({
                RUST_LOG: environment.logLevel,
                RUST_ENV: environment.envName,
                BEDROCK_MODEL_ID: bedrockModelId,
            })
            .withDuration(cdk.Duration.seconds(120))
            .withBedrockFoundationalModels([
                FoundationModelIdentifier.ANTHROPIC_CLAUDE_SONNET_4_5_20250929_V1_0,
            ])
            .build();
        toolBedrockConverse.applyRemovalPolicy(removalPolicy);

        // Claude Sonnet 4.5 on Bedrock is fronted by AWS Marketplace: the
        // first Converse per role/model triggers a subscription check. Grant
        // the role the marketplace actions Bedrock asks for, otherwise the
        // 2nd+ iterations of the agent loop hit AccessDeniedException.
        toolBedrockConverse.role?.attachInlinePolicy(
            new cdk.aws_iam.Policy(this, "ToolBedrockMarketplacePolicy", {
                statements: [
                    new cdk.aws_iam.PolicyStatement({
                        effect: cdk.aws_iam.Effect.ALLOW,
                        resources: ["*"],
                        actions: [
                            "aws-marketplace:ViewSubscriptions",
                            "aws-marketplace:Subscribe",
                        ],
                    }),
                ],
            }),
        );

        /**
         * Orchestrator — Node.js 22.x Durable function. No VPC, no mount:
         * file I/O is delegated to tool Lambdas. Env vars give it the ARNs
         * it needs to Invoke each tool. Alias `live` provides the qualified
         * ARN that the starter targets (Durable requires qualified ARN).
         */
        const orchestrator = new NodejsLambdaFunctionBuilder(
            this,
            "OrchestratorLambda",
            { name: "sh-orchestrator", environment },
        )
            .withLogGroup()
            .withMemorySize(1024)
            .withRuntime(cdk.aws_lambda.Runtime.NODEJS_22_X)
            .withDurableConfig({
                executionTimeout: cdk.Duration.minutes(20),
                retentionPeriod: cdk.Duration.days(14),
            })
            .withEnvironmentVariables({
                LOG_LEVEL: environment.logLevel,
                ENV_NAME: environment.envName,
                TOOL_REPO_READ_ARN: toolRepoRead.functionArn,
                TOOL_REPO_WRITE_ARN: toolRepoWrite.functionArn,
                TOOL_REPO_LIST_ARN: toolRepoList.functionArn,
                TOOL_LOGS_READ_ARN: toolLogsRead.functionArn,
                TOOL_BEDROCK_CONVERSE_ARN: toolBedrockConverse.functionArn,
                TOOL_CODECOMMIT_SNAPSHOT_ARN:
                    toolCodecommitSnapshot.functionArn,
                BEDROCK_MODEL_ID: bedrockModelId,
                TARGET_LOG_GROUP: targetLogGroup,
            })
            .build();
        orchestrator.applyRemovalPolicy(removalPolicy);

        // Grant the orchestrator permission to invoke each tool Lambda.
        for (const tool of [
            toolRepoRead,
            toolRepoWrite,
            toolRepoList,
            toolLogsRead,
            toolBedrockConverse,
            toolCodecommitSnapshot,
        ]) {
            tool.grantInvoke(orchestrator.role!);
        }

        // Durable functions require a qualified ARN — create a `live` alias.
        const orchestratorAlias = orchestrator.addAlias("live");

        /**
         * Starter Lambda — consumes DLQ, async-invokes the orchestrator alias.
         * batchSize 1 so each failure maps to exactly one orchestrator run.
         */
        const starter = new RustLambdaFunctionBuilder(
            this,
            "StarterLambda",
            { name: "sh-starter", environment },
        )
            .withLogGroup()
            .withMemorySize(256)
            .withEnvironmentVariables({
                RUST_LOG: environment.logLevel,
                RUST_ENV: environment.envName,
                ORCHESTRATOR_ALIAS_ARN: orchestratorAlias.functionArn,
            })
            .withDuration(cdk.Duration.seconds(30))
            .withSQS(targetDlq)
            .build();
        starter.applyRemovalPolicy(removalPolicy);

        orchestratorAlias.grantInvoke(starter.role!);

        starter.addEventSource(
            new SqsEventSource(targetDlq, { batchSize: 1 }),
        );

        /**
         * Stack exports — consumed by the target-app CFN template in Phase 2/4.
         */
        new cdk.CfnOutput(this, "ExportVpcId", {
            exportName: getNamePrefixed("sh-vpc-id", environment),
            value: vpc.vpcId,
        });

        new cdk.CfnOutput(this, "ExportPrivateSubnetIds", {
            exportName: getNamePrefixed("sh-private-subnet-ids", environment),
            value: cdk.Fn.join(
                ",",
                privateSubnets.map((s) => s.subnetId),
            ),
        });

        new cdk.CfnOutput(this, "ExportLambdaSgId", {
            exportName: getNamePrefixed("sh-lambda-sg-id", environment),
            value: lambdaSg.securityGroupId,
        });

        new cdk.CfnOutput(this, "ExportTargetLambdaRoleArn", {
            exportName: getNamePrefixed(
                "sh-target-lambda-role-arn",
                environment,
            ),
            value: targetLambdaRole.roleArn,
        });

        new cdk.CfnOutput(this, "ExportArtifactBucketName", {
            exportName: getNamePrefixed(
                "sh-artifact-bucket-name",
                environment,
            ),
            value: artifactBucket.bucketName,
        });

        new cdk.CfnOutput(this, "ExportFilesBucketName", {
            exportName: getNamePrefixed("sh-files-bucket-name", environment),
            value: filesBucket.bucketName,
        });

        new cdk.CfnOutput(this, "ExportAccessPointArn", {
            exportName: getNamePrefixed("sh-access-point-arn", environment),
            value: accessPoint.attrAccessPointArn,
        });

        new cdk.CfnOutput(this, "ExportFileSystemId", {
            exportName: getNamePrefixed("sh-filesystem-id", environment),
            value: fileSystem.ref,
        });

        new cdk.CfnOutput(this, "ExportHealedTopicArn", {
            exportName: getNamePrefixed("sh-healed-topic-arn", environment),
            value: healedTopic.topicArn,
        });

        new cdk.CfnOutput(this, "ExportTargetRepoCloneUrl", {
            exportName: getNamePrefixed(
                "sh-target-repo-clone-url-http",
                environment,
            ),
            value: targetRepo.repositoryCloneUrlHttp,
        });

        new cdk.CfnOutput(this, "ExportTargetRepoName", {
            exportName: getNamePrefixed("sh-target-repo-name", environment),
            value: targetRepo.repositoryName,
        });

        new cdk.CfnOutput(this, "ExportTargetDlqArn", {
            exportName: getNamePrefixed("sh-target-dlq-arn", environment),
            value: targetDlq.queueArn,
        });

        new cdk.CfnOutput(this, "sh-orchestrator-alias-arn", {
            exportName: getNamePrefixed(
                "sh-orchestrator-alias-arn",
                environment,
            ),
            value: orchestratorAlias.functionArn,
        });

        new cdk.CfnOutput(this, "sh-starter-arn", {
            exportName: getNamePrefixed("sh-starter-arn", environment),
            value: starter.functionArn,
        });

        new cdk.CfnOutput(this, "ExportTargetDlqUrl", {
            exportName: getNamePrefixed("sh-target-dlq-url", environment),
            value: targetDlq.queueUrl,
        });
    }
}

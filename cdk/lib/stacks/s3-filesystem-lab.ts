import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as s3 from "aws-cdk-lib/aws-s3";
import { Construct } from "constructs";
import { getNamePrefixed } from "../utils/prefix";
import { RustLambdaFunctionBuilder } from "../constructs/lambda/rust-lambda-function-builder";
import { Environment } from "../types/environment";

export interface S3FileSystemLabStackProps extends cdk.StackProps {
    environment: Environment;
    vpc: ec2.IVpc;
    lambdaSg: ec2.ISecurityGroup;
    bucket: s3.IBucket;
    /**
     * S3 Files access point ARN (manually created via CLI until CDK L1 support arrives).
     * Format: arn:aws:s3files:REGION:ACCOUNT:file-system/fs-XXX/access-point/fsap-XXX
     */
    s3FilesAccessPointArn: string;
}

export class S3FileSystemLabStack extends cdk.Stack {
    constructor(
        scope: Construct,
        id: string,
        props: S3FileSystemLabStackProps,
    ) {
        super(scope, id, props);

        const { environment, vpc, lambdaSg, bucket, s3FilesAccessPointArn } =
            props;

        const removalPolicy =
            environment.envName === "prod"
                ? cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE
                : cdk.RemovalPolicy.DESTROY;

        /**
         * Lambda Function — S3 Files ReadWriter (mounts S3 Files, writes and reads back)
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
            .withS3Files(s3FilesAccessPointArn, "/mnt/s3files", bucket)
            .build();

        readwriterLambda.applyRemovalPolicy(removalPolicy);

        /**
         * Stack Exports
         */
        new cdk.CfnOutput(this, "ExportBucketName", {
            exportName: getNamePrefixed("files-bucket-name", environment),
            value: bucket.bucketName,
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

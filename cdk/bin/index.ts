#!/usr/bin/env node
import * as cdk from "aws-cdk-lib";
import { loadEnvFile } from "../lib/utils/load-env";
import { getEnvironment } from "../lib/config/environments";
import { getNamePrefixed } from "../lib/utils/prefix";
import { S3FileSystemLabInfraStack } from "../lib/stacks/s3-filesystem-lab-infra";
import { S3FileSystemLabStack } from "../lib/stacks/s3-filesystem-lab";

// Load .env file
loadEnvFile();

/**
 * Settings
 */
const AWS_ACCOUNT = process.env.AWS_ACCOUNT || process.env.CDK_DEFAULT_ACCOUNT;
const AWS_REGION = process.env.AWS_REGION || process.env.CDK_DEFAULT_REGION;
const PROJECT_OWNER = process.env.PROJECT_OWNER
    ? { OWNER: process.env.PROJECT_OWNER }
    : null;

const environment = getEnvironment();
const app = new cdk.App();
const env = {
    account: AWS_ACCOUNT,
    region: AWS_REGION,
};
const tags = {
    ...PROJECT_OWNER,
    APP: environment.appName,
    Name: environment.appName,
};

/**
 * Stacks
 */
const infraStackName = getNamePrefixed("s3-filesystem-lab-infra", environment);
const infraStack = new S3FileSystemLabInfraStack(app, "S3FileSystemLabInfraStack", {
    stackName: infraStackName,
    environment,
    env,
    tags: {
        ...tags,
        STACK: infraStackName,
    },
});

const labStackName = getNamePrefixed("s3-filesystem-lab", environment);
const _labStack = new S3FileSystemLabStack(app, "S3FileSystemLabStack", {
    stackName: labStackName,
    environment,
    env,
    tags: {
        ...tags,
        STACK: labStackName,
    },
    vpc: infraStack.vpc,
    lambdaSg: infraStack.lambdaSg,
    bucket: infraStack.bucket,
    s3FilesAccessPointArn: process.env.S3_FILES_ACCESS_POINT_ARN!,
});
_labStack.addDependency(infraStack);

app.synth();

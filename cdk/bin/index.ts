#!/usr/bin/env node
import * as cdk from "aws-cdk-lib";
import { loadEnvFile } from "../lib/utils/load-env";
import { getEnvironment } from "../lib/config/environments";
import { getNamePrefixed } from "../lib/utils/prefix";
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
 * Stack
 */
const stackName = getNamePrefixed("s3-filesystem-lab", environment);
new S3FileSystemLabStack(app, "S3FileSystemLabStack", {
    stackName,
    environment,
    env,
    tags: {
        ...tags,
        STACK: stackName,
    },
});

app.synth();

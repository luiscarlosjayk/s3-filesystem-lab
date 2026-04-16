import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejsLambda from 'aws-cdk-lib/aws-lambda-nodejs';
import { Construct } from 'constructs';
import * as nodePath from 'node:path';
import { LambdaFunctionBuilder } from './lambda-function-builder.base';
import type { Environment } from '../../types/environment';
import { NODEJS_BASEPATH, NODEJS_RUNTIME } from '../../utils/constants';

export interface NodejsLambdaFunctionProps {
    name: string;
    environment: Environment;
}

export class NodejsLambdaFunctionBuilder extends LambdaFunctionBuilder<nodejsLambda.NodejsFunction> {
    protected _entry: string;
    protected _handler: string;
    protected _bundling?: nodejsLambda.BundlingOptions;
    protected _projectRoot?: string;
    protected _depsLockFilePath?: string;

    constructor(scope: Construct, id: string, props: NodejsLambdaFunctionProps) {
        super(scope, id, props.name, props.environment);

        // Defaults
        this.withHandler('handler');
        this.withEntry(this._name);
        this.withRuntime(lambda.Runtime.NODEJS_LATEST);
    }

    withRuntime(runtime: lambda.Runtime): this {
        if (!Object.values(NODEJS_RUNTIME).includes(runtime)) {
            throw TypeError(`Expected a Nodejs runtime to be given. Got ${runtime.name} instead.`);
        }
        this._runtime = runtime;
        return this;
    }

    withHandler(handler: string): this {
        this._handler = handler;
        return this;
    }

    withEntry(path: string, basePath?: string): this {
        basePath = basePath ?? NODEJS_BASEPATH;
        const entryDir = nodePath.join(basePath, path);
        this._entry = nodePath.join(entryDir, 'index.ts');
        // Default projectRoot/lock to the entry's own directory when the entry
        // lives outside the CDK app root — otherwise NodejsFunction throws
        // PathNotUnderRoot.
        this._projectRoot = entryDir;
        this._depsLockFilePath = nodePath.join(entryDir, 'package-lock.json');
        return this;
    }

    withProjectRoot(projectRoot: string): this {
        this._projectRoot = projectRoot;
        return this;
    }

    withDepsLockFilePath(depsLockFilePath: string): this {
        this._depsLockFilePath = depsLockFilePath;
        return this;
    }

    withBundling(bundling: nodejsLambda.BundlingOptions): this {
        this._bundling = bundling;
        return this;
    }

    build() {
        if (!this._entry) {
            throw 'Expected entry to be defined.';
        }

        this._lambda = new nodejsLambda.NodejsFunction(this, `NodejsLambda${this._id}`, {
            runtime: this._runtime,
            functionName: this._lambdaName,
            handler: this._handler,
            entry: this._entry,
            projectRoot: this._projectRoot,
            depsLockFilePath: this._depsLockFilePath,
            timeout: this._duration,
            memorySize: this._memorySize,
            logGroup: this._logGroup,
            environment: this._environmentVariables,
            reservedConcurrentExecutions: this._concurrency,
            architecture: lambda.Architecture.ARM_64,
            role: this._role,
            vpc: this._vpc,
            vpcSubnets: this._vpcSubnets,
            securityGroups: this._securityGroups,
            layers: this._layers,
            bundling: this._bundling,
            systemLogLevelV2: this._systemLogLevel,
            applicationLogLevelV2: this._applicationLogLevel,
            loggingFormat: this._loggingFormat,
            durableConfig: this._durableConfig,
            filesystem: this._filesystem,
        });

        return this._lambda;
    }
}
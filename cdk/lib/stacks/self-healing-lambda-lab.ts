import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import { Environment } from "../types/environment";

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

        // Resources will be added in subsequent tasks.
        void removalPolicy;
    }
}

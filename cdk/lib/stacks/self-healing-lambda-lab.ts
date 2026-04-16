import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import { Construct } from "constructs";
import { getNamePrefixed } from "../utils/prefix";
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

        void lambdaSg; // consumed in later tasks
        void nfsSg;
    }
}

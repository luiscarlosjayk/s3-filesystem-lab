# Bedrock Marketplace access — gotcha

Claude Sonnet 4.5 (and some other newer Anthropic models on Bedrock) is served via **AWS Marketplace**. The first Converse call per invoking IAM role triggers a subscription handshake that Bedrock performs on your behalf — which means your role needs the Marketplace IAM actions, not just `bedrock:InvokeModel`.

## Required IAM on the invoking role

In addition to the usual `bedrock:InvokeModel` on the inference-profile + foundation-model ARNs, grant:

- `aws-marketplace:ViewSubscriptions`
- `aws-marketplace:Subscribe`

Both on `Resource: "*"`. Marketplace's `Subscribe` action does not support fine-grained resource ARNs here, and scoping to a product ARN produces the same denial error.

## Symptom without this

HTTP 403 `AccessDeniedException`, verbatim:

> Model access is denied due to IAM user or service role is not authorized to perform the required AWS Marketplace actions (aws-marketplace:ViewSubscriptions, aws-marketplace:Subscribe) to enable access to this model. Refer to the Amazon Bedrock documentation for further details. Your AWS Marketplace subscription for this model cannot be completed at this time. If you recently fixed this issue, try again after 2 minutes.

## Misleading signals that make this hard to diagnose

1. **`aws bedrock get-foundation-model-availability`** reports `authorizationStatus: AUTHORIZED`, `agreementAvailability.status: AVAILABLE`, `entitlementAvailability: AVAILABLE` — that's account-level and **not sufficient**. Each invoking principal also has to be able to complete the per-role subscription handshake.
2. **A different principal may succeed** — e.g. your admin CLI profile will invoke Converse fine at the same time the Lambda role fails. Admin roles implicitly have Marketplace actions; service roles don't.
3. **Propagation lag.** After attaching the policy, the first call may still fail for ~1–3 minutes. The error message even includes *"try again after 2 minutes"*. Wait and retry rather than re-deploying IAM.

## CDK snippet

```ts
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
```

In this repo: `cdk/lib/stacks/self-healing-lambda-lab.ts`, construct id `ToolBedrockMarketplacePolicy`.

## Does this apply to every Bedrock model?

No — only Marketplace-gated ones. Models with on-demand inference and no Marketplace agreement (e.g. Claude 3.5 Haiku) only need `bedrock:InvokeModel`. If in doubt:

```bash
aws bedrock get-foundation-model-availability \
  --model-id <modelId> --profile <p> --region <region>
```

If the output includes `agreementAvailability` at all, the model is Marketplace-gated and the role needs the two actions above.

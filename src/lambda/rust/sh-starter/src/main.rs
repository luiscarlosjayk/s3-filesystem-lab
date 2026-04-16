use aws_lambda_events::sqs::SqsEvent;
use aws_sdk_lambda::{Client as LambdaClient, types::InvocationType};
use aws_smithy_types::Blob;
use lambda_runtime::{service_fn, Error, LambdaEvent};
use serde::Serialize;
use std::env;
use tracing::{info, instrument, warn};
use tracing_subscriber::EnvFilter;

#[derive(Serialize)]
struct Response {
    invocations: usize,
}

#[instrument(skip(event, client, orchestrator_arn))]
async fn handle(
    event: LambdaEvent<SqsEvent>,
    client: &LambdaClient,
    orchestrator_arn: &str,
) -> Result<Response, Error> {
    let mut count = 0;
    for record in event.payload.records {
        let body = record.body.unwrap_or_default();
        if body.is_empty() {
            warn!(message_id = ?record.message_id, "Empty SQS body; skipping");
            continue;
        }
        info!(
            message_id = ?record.message_id,
            body_bytes = body.len(),
            orchestrator = %orchestrator_arn,
            "Invoking orchestrator async"
        );
        client
            .invoke()
            .function_name(orchestrator_arn)
            .invocation_type(InvocationType::Event)
            .payload(Blob::new(body.into_bytes()))
            .send()
            .await?;
        count += 1;
    }
    Ok(Response { invocations: count })
}

#[tokio::main]
async fn main() -> Result<(), Error> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .json()
        .init();

    let orchestrator_arn = env::var("ORCHESTRATOR_ALIAS_ARN")
        .map_err(|_| "ORCHESTRATOR_ALIAS_ARN env var missing")?;
    let config = aws_config::load_defaults(aws_config::BehaviorVersion::latest()).await;
    let client = LambdaClient::new(&config);

    lambda_runtime::run(service_fn(|event| {
        let client = client.clone();
        let arn = orchestrator_arn.clone();
        async move { handle(event, &client, &arn).await }
    }))
    .await
}

use lambda_runtime::{service_fn, Error, LambdaEvent};
use serde::Serialize;
use serde_json::Value;
use tracing::{info, instrument};
use tracing_subscriber::EnvFilter;

#[derive(Serialize)]
struct Response {
    ok: bool,
    stub: bool,
}

#[instrument(skip(event))]
async fn handler(event: LambdaEvent<Value>) -> Result<Response, Error> {
    info!(payload = ?event.payload, "sh-tool-codecommit-snapshot stub invoked");
    Ok(Response { ok: true, stub: true })
}

#[tokio::main]
async fn main() -> Result<(), Error> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .json()
        .init();
    lambda_runtime::run(service_fn(handler)).await
}

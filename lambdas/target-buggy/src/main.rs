use lambda_runtime::{service_fn, Error, LambdaEvent};
use serde::{Deserialize, Serialize};
use tracing::info;

/// BUG: This struct expects `user_id` (snake_case) but the EventBridge
/// payload sends `userId` (camelCase). Without `#[serde(rename = "userId")]`
/// or `#[serde(alias = "userId")]`, deserialization silently fails or panics.
#[derive(Debug, Deserialize)]
struct Payload {
    user_id: String,
}

#[derive(Debug, Serialize)]
struct Response {
    message: String,
    user_id: String,
}

async fn handler(event: LambdaEvent<Payload>) -> Result<Response, Error> {
    let payload = event.payload;
    info!(user_id = %payload.user_id, "Processing request");

    Ok(Response {
        message: format!("Successfully processed user {}", payload.user_id),
        user_id: payload.user_id,
    })
}

#[tokio::main]
async fn main() -> Result<(), Error> {
    tracing_subscriber::fmt()
        .json()
        .with_env_filter(
            tracing_subscriber::EnvFilter::from_default_env()
                .add_directive(tracing::Level::INFO.into()),
        )
        .init();

    lambda_runtime::run(service_fn(handler)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_happy_path_snake_case() {
        // This test passes because it uses the expected snake_case field name.
        let json = r#"{"user_id": "u_123"}"#;
        let payload: Payload = serde_json::from_str(json).unwrap();
        assert_eq!(payload.user_id, "u_123");
    }

    #[test]
    fn test_camel_case_fails() {
        // This demonstrates the bug: camelCase input fails deserialization.
        let json = r#"{"userId": "u_123"}"#;
        let result: Result<Payload, _> = serde_json::from_str(json);
        assert!(result.is_err(), "camelCase userId should fail without rename");
    }
}

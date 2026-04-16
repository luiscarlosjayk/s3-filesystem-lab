use base64::Engine;
use lambda_runtime::{Error, LambdaEvent, service_fn};
use serde::{Deserialize, Serialize};
use tokio::fs;
use tracing::{info, instrument, warn};
use tracing_subscriber::EnvFilter;

#[derive(Deserialize)]
struct Request {
    /// Absolute path to the file to read. Must be under the mount (/mnt/s3files).
    path: String,
}

#[derive(Serialize)]
#[serde(untagged)]
enum ResponseBody {
    Text {
        path: String,
        encoding: &'static str,
        content: String,
        bytes: usize,
    },
    Error {
        error: String,
    },
}

#[instrument(skip(event))]
async fn handler(event: LambdaEvent<Request>) -> Result<ResponseBody, Error> {
    let path = event.payload.path;
    info!(path = %path, "sh-tool-repo-read invoked");

    let bytes = match fs::read(&path).await {
        Ok(b) => b,
        Err(e) => {
            warn!(path = %path, error = %e, "read failed");
            return Ok(ResponseBody::Error {
                error: format!("read failed: {e}"),
            });
        }
    };
    let size = bytes.len();

    // Prefer UTF-8; fall back to base64 for binary content.
    match String::from_utf8(bytes) {
        Ok(text) => Ok(ResponseBody::Text {
            path,
            encoding: "utf8",
            content: text,
            bytes: size,
        }),
        Err(err) => {
            let encoded = base64::engine::general_purpose::STANDARD.encode(err.as_bytes());
            Ok(ResponseBody::Text {
                path,
                encoding: "base64",
                content: encoded,
                bytes: size,
            })
        }
    }
}

#[tokio::main]
async fn main() -> Result<(), Error> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .json()
        .init();
    lambda_runtime::run(service_fn(handler)).await
}

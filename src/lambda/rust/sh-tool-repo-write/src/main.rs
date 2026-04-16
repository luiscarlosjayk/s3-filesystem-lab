use base64::Engine;
use lambda_runtime::{Error, LambdaEvent, service_fn};
use serde::{Deserialize, Serialize};
use std::path::Path;
use tokio::fs;
use tracing::{info, instrument, warn};
use tracing_subscriber::EnvFilter;

#[derive(Deserialize)]
struct Request {
    /// Absolute path to the file to write. Must be under the mount (/mnt/s3files).
    path: String,
    /// File content (utf8 by default, or base64 if `encoding == "base64"`).
    content: String,
    /// Optional: "utf8" (default) or "base64".
    #[serde(default)]
    encoding: Option<String>,
}

#[derive(Serialize)]
#[serde(untagged)]
enum ResponseBody {
    Ok {
        path: String,
        bytes_written: usize,
    },
    Error {
        error: String,
    },
}

#[instrument(skip(event))]
async fn handler(event: LambdaEvent<Request>) -> Result<ResponseBody, Error> {
    let Request {
        path,
        content,
        encoding,
    } = event.payload;
    info!(path = %path, encoding = ?encoding, "sh-tool-repo-write invoked");

    let bytes = match encoding.as_deref() {
        Some("base64") => match base64::engine::general_purpose::STANDARD.decode(&content) {
            Ok(b) => b,
            Err(e) => {
                warn!(error = %e, "base64 decode failed");
                return Ok(ResponseBody::Error {
                    error: format!("base64 decode failed: {e}"),
                });
            }
        },
        _ => content.into_bytes(),
    };

    // Create parent directories if needed.
    if let Some(parent) = Path::new(&path).parent()
        && !parent.as_os_str().is_empty()
        && let Err(e) = fs::create_dir_all(parent).await
    {
        warn!(parent = %parent.display(), error = %e, "create_dir_all failed");
        return Ok(ResponseBody::Error {
            error: format!("create_dir_all failed: {e}"),
        });
    }

    let written = bytes.len();
    if let Err(e) = fs::write(&path, &bytes).await {
        warn!(path = %path, error = %e, "write failed");
        return Ok(ResponseBody::Error {
            error: format!("write failed: {e}"),
        });
    }

    Ok(ResponseBody::Ok {
        path,
        bytes_written: written,
    })
}

#[tokio::main]
async fn main() -> Result<(), Error> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .json()
        .init();
    lambda_runtime::run(service_fn(handler)).await
}

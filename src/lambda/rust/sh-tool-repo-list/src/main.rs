use lambda_runtime::{Error, LambdaEvent, service_fn};
use serde::{Deserialize, Serialize};
use tokio::fs;
use tracing::{info, instrument, warn};
use tracing_subscriber::EnvFilter;

#[derive(Deserialize)]
struct Request {
    /// Absolute path to the directory to list.
    path: String,
}

#[derive(Serialize)]
struct Entry {
    name: String,
    is_dir: bool,
    is_file: bool,
    size_bytes: Option<u64>,
}

#[derive(Serialize)]
#[serde(untagged)]
enum ResponseBody {
    Ok {
        path: String,
        entries: Vec<Entry>,
    },
    Error {
        error: String,
    },
}

#[instrument(skip(event))]
async fn handler(event: LambdaEvent<Request>) -> Result<ResponseBody, Error> {
    let path = event.payload.path;
    info!(path = %path, "sh-tool-repo-list invoked");

    let mut read_dir = match fs::read_dir(&path).await {
        Ok(r) => r,
        Err(e) => {
            warn!(path = %path, error = %e, "read_dir failed");
            return Ok(ResponseBody::Error {
                error: format!("read_dir failed: {e}"),
            });
        }
    };

    let mut entries = Vec::new();
    loop {
        match read_dir.next_entry().await {
            Ok(Some(e)) => {
                let name = e.file_name().to_string_lossy().into_owned();
                let (is_dir, is_file, size_bytes) = match e.metadata().await {
                    Ok(md) => (md.is_dir(), md.is_file(), Some(md.len())),
                    Err(_) => (false, false, None),
                };
                entries.push(Entry {
                    name,
                    is_dir,
                    is_file,
                    size_bytes,
                });
            }
            Ok(None) => break,
            Err(e) => {
                warn!(error = %e, "next_entry failed");
                break;
            }
        }
    }

    entries.sort_by(|a, b| a.name.cmp(&b.name));

    Ok(ResponseBody::Ok { path, entries })
}

#[tokio::main]
async fn main() -> Result<(), Error> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .json()
        .init();
    lambda_runtime::run(service_fn(handler)).await
}

use lambda_runtime::{service_fn, Error, LambdaEvent};
use serde::{Deserialize, Serialize};
use std::env;
use tracing::{info, instrument};
use tracing_subscriber::EnvFilter;

#[derive(Deserialize)]
struct Request {
    /// Content to write to the file. Defaults to a greeting.
    #[serde(default)]
    content: Option<String>,
    /// Filename (without extension). Defaults to a timestamp-based name.
    #[serde(default)]
    filename: Option<String>,
}

#[derive(Serialize)]
struct Response {
    file_path: String,
    written_bytes: usize,
    read_back: String,
    write_matches_read: bool,
    files_in_dir: Vec<String>,
}

#[instrument(skip(event))]
async fn handler(event: LambdaEvent<Request>) -> Result<Response, Error> {
    let mount_path = env::var("MOUNT_PATH").unwrap_or_else(|_| "/mnt/s3files".to_string());

    let timestamp = chrono::Utc::now().format("%Y%m%d-%H%M%S%.3f").to_string();
    let filename = event
        .payload
        .filename
        .unwrap_or_else(|| format!("readwriter-{timestamp}"));
    let content = event
        .payload
        .content
        .unwrap_or_else(|| format!("S3 Files readwriter test at {timestamp}"));

    let file_path = format!("{mount_path}/{filename}.txt");

    // Write
    info!(path = %file_path, bytes = content.len(), "Writing file");
    tokio::fs::write(&file_path, &content).await?;

    // Read back
    let read_back = tokio::fs::read_to_string(&file_path).await?;
    let write_matches_read = content == read_back;
    info!(matches = write_matches_read, "Read-back verification");

    // List directory
    let mut files = Vec::new();
    let mut dir = tokio::fs::read_dir(&mount_path).await?;
    while let Some(entry) = dir.next_entry().await? {
        if let Some(name) = entry.file_name().to_str() {
            files.push(name.to_string());
        }
    }
    files.sort();

    Ok(Response {
        file_path,
        written_bytes: content.len(),
        read_back,
        write_matches_read,
        files_in_dir: files,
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

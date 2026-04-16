//! Snapshot a branch of a CodeCommit repository onto the S3 Files mount.
//!
//! Walks the tree via `GetFolder` (recursive) and writes each file via `GetFile`.
//! Returns the commit SHA and file count.

use aws_sdk_codecommit::Client as CodeCommitClient;
use lambda_runtime::{Error, LambdaEvent, service_fn};
use serde::{Deserialize, Serialize};
use std::env;
use std::path::Path;
use tokio::fs;
use tracing::{info, instrument, warn};
use tracing_subscriber::EnvFilter;

#[derive(Deserialize)]
struct Request {
    /// Absolute target path on the mount (e.g. `/mnt/s3files/work/<execId>`).
    target_path: String,
    /// Branch name to snapshot (default "main").
    #[serde(default)]
    branch: Option<String>,
    /// Optional repo name override; defaults to TARGET_REPO_NAME env var.
    #[serde(default)]
    repo_name: Option<String>,
}

#[derive(Serialize)]
#[serde(untagged)]
enum ResponseBody {
    Ok {
        repo_name: String,
        branch: String,
        commit_id: String,
        file_count: usize,
        target_path: String,
    },
    Error {
        error: String,
    },
}

#[instrument(skip(event, client, default_repo))]
async fn handler(
    event: LambdaEvent<Request>,
    client: &CodeCommitClient,
    default_repo: &str,
) -> Result<ResponseBody, Error> {
    let Request {
        target_path,
        branch,
        repo_name,
    } = event.payload;

    let repo_name = repo_name.unwrap_or_else(|| default_repo.to_string());
    let branch = branch.unwrap_or_else(|| "main".to_string());

    info!(
        repo_name = %repo_name,
        branch = %branch,
        target_path = %target_path,
        "sh-tool-codecommit-snapshot invoked"
    );

    let branch_resp = match client
        .get_branch()
        .repository_name(&repo_name)
        .branch_name(&branch)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            warn!(error = ?e, "get_branch failed");
            return Ok(ResponseBody::Error {
                error: format!("get_branch failed: {e}"),
            });
        }
    };

    let commit_id = match branch_resp.branch().and_then(|b| b.commit_id()) {
        Some(c) => c.to_string(),
        None => {
            return Ok(ResponseBody::Error {
                error: "branch has no commit id".to_string(),
            });
        }
    };

    // Make sure the target directory exists.
    if let Err(e) = fs::create_dir_all(&target_path).await {
        return Ok(ResponseBody::Error {
            error: format!("create_dir_all({target_path}) failed: {e}"),
        });
    }

    let mut file_count = 0usize;
    let mut queue: Vec<String> = vec!["/".to_string()];
    while let Some(folder_path) = queue.pop() {
        let folder = match client
            .get_folder()
            .repository_name(&repo_name)
            .commit_specifier(&commit_id)
            .folder_path(&folder_path)
            .send()
            .await
        {
            Ok(f) => f,
            Err(e) => {
                warn!(path = %folder_path, error = ?e, "get_folder failed");
                return Ok(ResponseBody::Error {
                    error: format!("get_folder({folder_path}) failed: {e}"),
                });
            }
        };

        // Queue subfolders.
        for sub in folder.sub_folders() {
            if let Some(p) = sub.absolute_path() {
                queue.push(p.to_string());
            }
        }

        // Fetch each file and write to disk.
        for f in folder.files() {
            let Some(abs) = f.absolute_path() else {
                continue;
            };
            match client
                .get_file()
                .repository_name(&repo_name)
                .commit_specifier(&commit_id)
                .file_path(abs)
                .send()
                .await
            {
                Ok(fr) => {
                    let local = join_abs(&target_path, abs);
                    if let Some(parent) = Path::new(&local).parent() {
                        if let Err(e) = fs::create_dir_all(parent).await {
                            warn!(path = %parent.display(), error = %e, "create_dir_all failed");
                            return Ok(ResponseBody::Error {
                                error: format!("create_dir_all failed: {e}"),
                            });
                        }
                    }
                    let bytes = fr.file_content().as_ref();
                    if let Err(e) = fs::write(&local, bytes).await {
                        warn!(path = %local, error = %e, "write failed");
                        return Ok(ResponseBody::Error {
                            error: format!("write failed: {e}"),
                        });
                    }
                    file_count += 1;
                }
                Err(e) => {
                    warn!(path = %abs, error = ?e, "get_file failed");
                    return Ok(ResponseBody::Error {
                        error: format!("get_file({abs}) failed: {e}"),
                    });
                }
            }
        }

        // Note: symlinks and submodules are ignored — not needed for this lab.
    }

    Ok(ResponseBody::Ok {
        repo_name,
        branch,
        commit_id,
        file_count,
        target_path,
    })
}

/// Join a CodeCommit absolute_path (e.g. "src/main.rs" or "/src/main.rs") under
/// the mount target (e.g. "/mnt/s3files/work/<id>").
fn join_abs(target: &str, abs: &str) -> String {
    let trimmed = abs.trim_start_matches('/');
    if trimmed.is_empty() {
        target.trim_end_matches('/').to_string()
    } else {
        format!("{}/{}", target.trim_end_matches('/'), trimmed)
    }
}

#[tokio::main]
async fn main() -> Result<(), Error> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .json()
        .init();

    let default_repo = env::var("TARGET_REPO_NAME")
        .map_err(|_| "TARGET_REPO_NAME env var missing")?;
    let config = aws_config::load_defaults(aws_config::BehaviorVersion::latest()).await;
    let client = CodeCommitClient::new(&config);

    lambda_runtime::run(service_fn(|event| {
        let client = client.clone();
        let default_repo = default_repo.clone();
        async move { handler(event, &client, &default_repo).await }
    }))
    .await
}

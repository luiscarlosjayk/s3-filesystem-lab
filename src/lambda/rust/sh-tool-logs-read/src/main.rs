use aws_sdk_cloudwatchlogs::Client as LogsClient;
use lambda_runtime::{Error, LambdaEvent, service_fn};
use serde::{Deserialize, Serialize};
use std::env;
use tracing::{info, instrument, warn};
use tracing_subscriber::EnvFilter;

#[derive(Deserialize, Default)]
struct Request {
    /// Optional CloudWatch Logs filter pattern (e.g. '"ERROR"', "missing field").
    #[serde(default)]
    filter_pattern: Option<String>,
    /// Epoch millis lower bound. Defaults to now - 1 hour.
    #[serde(default)]
    start_time_ms: Option<i64>,
    /// Epoch millis upper bound. Defaults to now.
    #[serde(default)]
    end_time_ms: Option<i64>,
    /// Max events to return. Defaults to 50, capped at 200.
    #[serde(default)]
    max_events: Option<i32>,
}

#[derive(Serialize)]
struct Event {
    timestamp_ms: Option<i64>,
    message: String,
    log_stream: Option<String>,
}

#[derive(Serialize)]
#[serde(untagged)]
enum ResponseBody {
    Ok {
        log_group: String,
        events: Vec<Event>,
        truncated: bool,
    },
    Error {
        error: String,
    },
}

#[instrument(skip(event, client, log_group))]
async fn handler(
    event: LambdaEvent<Request>,
    client: &LogsClient,
    log_group: &str,
) -> Result<ResponseBody, Error> {
    let Request {
        filter_pattern,
        start_time_ms,
        end_time_ms,
        max_events,
    } = event.payload;

    let now_ms = chrono_millis();
    let start = start_time_ms.unwrap_or(now_ms - 3_600_000);
    let end = end_time_ms.unwrap_or(now_ms);
    let limit = max_events.unwrap_or(50).clamp(1, 200);

    info!(
        log_group,
        filter = ?filter_pattern,
        start, end, limit,
        "sh-tool-logs-read invoked",
    );

    let mut req = client
        .filter_log_events()
        .log_group_name(log_group)
        .start_time(start)
        .end_time(end)
        .limit(limit);
    if let Some(pat) = filter_pattern {
        req = req.filter_pattern(pat);
    }

    let resp = match req.send().await {
        Ok(r) => r,
        Err(e) => {
            warn!(error = %e, "filter_log_events failed");
            return Ok(ResponseBody::Error {
                error: format!("filter_log_events failed: {e}"),
            });
        }
    };

    let truncated = resp.next_token().is_some();
    let events = resp
        .events()
        .iter()
        .map(|ev| Event {
            timestamp_ms: ev.timestamp(),
            message: ev.message().unwrap_or("").to_string(),
            log_stream: ev.log_stream_name().map(str::to_string),
        })
        .collect();

    Ok(ResponseBody::Ok {
        log_group: log_group.to_string(),
        events,
        truncated,
    })
}

fn chrono_millis() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[tokio::main]
async fn main() -> Result<(), Error> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .json()
        .init();

    let log_group = env::var("TARGET_LOG_GROUP")
        .map_err(|_| "TARGET_LOG_GROUP env var missing")?;
    let config = aws_config::load_defaults(aws_config::BehaviorVersion::latest()).await;
    let client = LogsClient::new(&config);

    lambda_runtime::run(service_fn(|event| {
        let client = client.clone();
        let log_group = log_group.clone();
        async move { handler(event, &client, &log_group).await }
    }))
    .await
}

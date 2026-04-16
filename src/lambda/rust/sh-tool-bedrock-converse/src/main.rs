//! Thin wrapper around Bedrock Converse. Accepts JSON in the shape the orchestrator
//! produces (close to the TS SDK's shape) and returns the full response serialized
//! to JSON so the orchestrator can inspect `stop_reason`, content blocks, and usage.
//!
//! Supported content block variants: text, tool_use, tool_result.
//! Supported tool_result content variants: text, json.

use aws_sdk_bedrockruntime::Client as BedrockClient;
use aws_sdk_bedrockruntime::types::{
    ContentBlock, ConversationRole, InferenceConfiguration, Message, StopReason,
    SystemContentBlock, Tool, ToolConfiguration, ToolInputSchema, ToolResultBlock,
    ToolResultContentBlock, ToolResultStatus, ToolSpecification, ToolUseBlock,
};
use aws_smithy_types::Document;
use lambda_runtime::{Error, LambdaEvent, service_fn};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::env;
use tracing::{info, instrument, warn};
use tracing_subscriber::EnvFilter;

#[derive(Deserialize)]
struct Request {
    /// Optional override; defaults to BEDROCK_MODEL_ID env var.
    #[serde(default)]
    model_id: Option<String>,
    /// Optional system prompt.
    #[serde(default)]
    system: Option<String>,
    /// Conversation messages. Each: { role: "user"|"assistant", content: [...] }.
    messages: Vec<JsonMessage>,
    /// Inference knobs.
    #[serde(default)]
    inference_config: Option<InferenceCfg>,
    /// Tool definitions for tool-use mode.
    #[serde(default)]
    tool_config: Option<JsonToolConfig>,
}

#[derive(Deserialize)]
struct JsonMessage {
    role: String,
    /// Array of content blocks (text, tool_use, tool_result).
    content: Vec<Value>,
}

#[derive(Deserialize, Default)]
struct InferenceCfg {
    max_tokens: Option<i32>,
    temperature: Option<f32>,
    top_p: Option<f32>,
}

#[derive(Deserialize)]
struct JsonToolConfig {
    tools: Vec<JsonTool>,
}

#[derive(Deserialize)]
struct JsonTool {
    name: String,
    description: Option<String>,
    /// JSON schema for tool inputs.
    input_schema: Value,
}

#[derive(Serialize)]
struct Response {
    stop_reason: String,
    output: Value,
    usage: Value,
}

#[derive(Serialize)]
#[serde(untagged)]
enum Outcome {
    Ok(Response),
    Error { error: String },
}

#[instrument(skip(event, client, default_model_id))]
async fn handler(
    event: LambdaEvent<Request>,
    client: &BedrockClient,
    default_model_id: &str,
) -> Result<Outcome, Error> {
    let req = event.payload;
    let model_id = req.model_id.unwrap_or_else(|| default_model_id.to_string());
    info!(
        model_id = %model_id,
        messages = req.messages.len(),
        tools = req.tool_config.as_ref().map(|t| t.tools.len()).unwrap_or(0),
        "sh-tool-bedrock-converse invoked"
    );

    let messages = match build_messages(&req.messages) {
        Ok(m) => m,
        Err(e) => {
            warn!(error = %e, "message translation failed");
            return Ok(Outcome::Error { error: e });
        }
    };

    let mut call = client.converse().model_id(&model_id).set_messages(Some(messages));

    if let Some(sys) = req.system {
        call = call.system(SystemContentBlock::Text(sys));
    }

    if let Some(ic) = req.inference_config {
        let mut builder = InferenceConfiguration::builder();
        if let Some(m) = ic.max_tokens {
            builder = builder.max_tokens(m);
        }
        if let Some(t) = ic.temperature {
            builder = builder.temperature(t);
        }
        if let Some(p) = ic.top_p {
            builder = builder.top_p(p);
        }
        call = call.inference_config(builder.build());
    }

    if let Some(tc) = req.tool_config {
        let mut tools = Vec::new();
        for t in tc.tools {
            let schema_doc = json_to_document(&t.input_schema);
            let mut spec = ToolSpecification::builder()
                .name(t.name)
                .input_schema(ToolInputSchema::Json(schema_doc));
            if let Some(d) = t.description {
                spec = spec.description(d);
            }
            let spec = match spec.build() {
                Ok(s) => s,
                Err(e) => {
                    warn!(error = %e, "tool spec build failed");
                    return Ok(Outcome::Error {
                        error: format!("tool spec build failed: {e}"),
                    });
                }
            };
            tools.push(Tool::ToolSpec(spec));
        }
        let config = match ToolConfiguration::builder().set_tools(Some(tools)).build() {
            Ok(c) => c,
            Err(e) => {
                warn!(error = %e, "tool config build failed");
                return Ok(Outcome::Error {
                    error: format!("tool config build failed: {e}"),
                });
            }
        };
        call = call.tool_config(config);
    }

    let resp = match call.send().await {
        Ok(r) => r,
        Err(e) => {
            warn!(error = ?e, "Converse call failed");
            return Ok(Outcome::Error {
                error: format!("converse failed: {e}"),
            });
        }
    };

    let stop_reason = stop_reason_to_str(resp.stop_reason()).to_string();
    let output_json = match resp.output() {
        Some(out) => {
            // ConverseOutput is a union; the common case is ::Message(Message).
            match out {
                aws_sdk_bedrockruntime::types::ConverseOutput::Message(m) => message_to_json(m),
                other => json!({ "unknown_variant": format!("{other:?}") }),
            }
        }
        None => Value::Null,
    };
    let usage_json = resp
        .usage()
        .map(|u| {
            json!({
                "input_tokens": u.input_tokens(),
                "output_tokens": u.output_tokens(),
                "total_tokens": u.total_tokens(),
            })
        })
        .unwrap_or(Value::Null);

    Ok(Outcome::Ok(Response {
        stop_reason,
        output: output_json,
        usage: usage_json,
    }))
}

fn build_messages(msgs: &[JsonMessage]) -> Result<Vec<Message>, String> {
    let mut out = Vec::with_capacity(msgs.len());
    for m in msgs {
        let role = match m.role.as_str() {
            "user" => ConversationRole::User,
            "assistant" => ConversationRole::Assistant,
            other => return Err(format!("unknown role: {other}")),
        };
        let mut blocks = Vec::with_capacity(m.content.len());
        for b in &m.content {
            blocks.push(build_content_block(b)?);
        }
        let msg = Message::builder()
            .role(role)
            .set_content(Some(blocks))
            .build()
            .map_err(|e| format!("message build failed: {e}"))?;
        out.push(msg);
    }
    Ok(out)
}

fn build_content_block(v: &Value) -> Result<ContentBlock, String> {
    let obj = v
        .as_object()
        .ok_or_else(|| "content block must be an object".to_string())?;

    // Variant 1: { "text": "..." }
    if let Some(Value::String(t)) = obj.get("text") {
        return Ok(ContentBlock::Text(t.clone()));
    }
    // Variant 2: { "tool_use": { "tool_use_id" | "id", "name", "input" } }
    if let Some(tu) = obj.get("tool_use") {
        return build_tool_use(tu);
    }
    if let Some(t) = obj.get("type")
        && t == "tool_use"
    {
        return build_tool_use(v);
    }
    // Variant 3: { "tool_result": { "tool_use_id", "content": [ ... ], "status"? } }
    if let Some(tr) = obj.get("tool_result") {
        return build_tool_result(tr);
    }
    if let Some(t) = obj.get("type")
        && t == "tool_result"
    {
        return build_tool_result(v);
    }
    Err(format!("unsupported content block: {v}"))
}

fn build_tool_use(v: &Value) -> Result<ContentBlock, String> {
    let obj = v.as_object().ok_or_else(|| "tool_use must be object".to_string())?;
    let id = obj
        .get("tool_use_id")
        .or_else(|| obj.get("id"))
        .and_then(Value::as_str)
        .ok_or_else(|| "tool_use.id/tool_use_id missing".to_string())?;
    let name = obj
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| "tool_use.name missing".to_string())?;
    let input = obj.get("input").cloned().unwrap_or(Value::Null);
    let input_doc = json_to_document(&input);
    let tub = ToolUseBlock::builder()
        .tool_use_id(id)
        .name(name)
        .input(input_doc)
        .build()
        .map_err(|e| format!("tool_use build failed: {e}"))?;
    Ok(ContentBlock::ToolUse(tub))
}

fn build_tool_result(v: &Value) -> Result<ContentBlock, String> {
    let obj = v
        .as_object()
        .ok_or_else(|| "tool_result must be object".to_string())?;
    let id = obj
        .get("tool_use_id")
        .and_then(Value::as_str)
        .ok_or_else(|| "tool_result.tool_use_id missing".to_string())?;
    let status_str = obj.get("status").and_then(Value::as_str);
    let status = match status_str {
        Some("success") | None => ToolResultStatus::Success,
        Some("error") => ToolResultStatus::Error,
        Some(other) => return Err(format!("unknown tool_result.status: {other}")),
    };

    let content_arr = obj
        .get("content")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut content = Vec::with_capacity(content_arr.len());
    for entry in &content_arr {
        // Accept { "text": "..." } or { "json": <any> }
        if let Some(Value::String(t)) = entry.get("text") {
            content.push(ToolResultContentBlock::Text(t.clone()));
        } else if let Some(j) = entry.get("json") {
            content.push(ToolResultContentBlock::Json(json_to_document(j)));
        } else {
            // Fallback: serialize entry as a JSON block.
            content.push(ToolResultContentBlock::Json(json_to_document(entry)));
        }
    }
    // If no content was provided, treat the whole object (minus framing fields) as JSON.
    if content.is_empty() {
        content.push(ToolResultContentBlock::Json(json_to_document(v)));
    }

    let trb = ToolResultBlock::builder()
        .tool_use_id(id)
        .set_content(Some(content))
        .status(status)
        .build()
        .map_err(|e| format!("tool_result build failed: {e}"))?;
    Ok(ContentBlock::ToolResult(trb))
}

fn json_to_document(v: &Value) -> Document {
    match v {
        Value::Null => Document::Null,
        Value::Bool(b) => Document::Bool(*b),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Document::Number(aws_smithy_types::Number::NegInt(i))
            } else if let Some(u) = n.as_u64() {
                Document::Number(aws_smithy_types::Number::PosInt(u))
            } else if let Some(f) = n.as_f64() {
                Document::Number(aws_smithy_types::Number::Float(f))
            } else {
                Document::Null
            }
        }
        Value::String(s) => Document::String(s.clone()),
        Value::Array(arr) => Document::Array(arr.iter().map(json_to_document).collect()),
        Value::Object(obj) => {
            let mut map = std::collections::HashMap::with_capacity(obj.len());
            for (k, v) in obj {
                map.insert(k.clone(), json_to_document(v));
            }
            Document::Object(map)
        }
    }
}

fn document_to_json(d: &Document) -> Value {
    match d {
        Document::Null => Value::Null,
        Document::Bool(b) => Value::Bool(*b),
        Document::Number(n) => match n {
            aws_smithy_types::Number::PosInt(u) => json!(u),
            aws_smithy_types::Number::NegInt(i) => json!(i),
            aws_smithy_types::Number::Float(f) => {
                serde_json::Number::from_f64(*f).map(Value::Number).unwrap_or(Value::Null)
            }
        },
        Document::String(s) => Value::String(s.clone()),
        Document::Array(arr) => Value::Array(arr.iter().map(document_to_json).collect()),
        Document::Object(obj) => {
            let mut map = serde_json::Map::with_capacity(obj.len());
            for (k, v) in obj {
                map.insert(k.clone(), document_to_json(v));
            }
            Value::Object(map)
        }
    }
}

fn message_to_json(m: &Message) -> Value {
    let role = match m.role() {
        ConversationRole::User => "user",
        ConversationRole::Assistant => "assistant",
        other => other.as_str(),
    };
    let content: Vec<Value> = m.content().iter().map(content_block_to_json).collect();
    json!({ "role": role, "content": content })
}

fn content_block_to_json(c: &ContentBlock) -> Value {
    match c {
        ContentBlock::Text(t) => json!({ "text": t }),
        ContentBlock::ToolUse(tu) => json!({
            "tool_use": {
                "tool_use_id": tu.tool_use_id(),
                "name": tu.name(),
                "input": document_to_json(tu.input()),
            }
        }),
        ContentBlock::ToolResult(tr) => {
            let content: Vec<Value> = tr
                .content()
                .iter()
                .map(|b| match b {
                    ToolResultContentBlock::Text(t) => json!({ "text": t }),
                    ToolResultContentBlock::Json(d) => json!({ "json": document_to_json(d) }),
                    other => json!({ "unknown": format!("{other:?}") }),
                })
                .collect();
            let status = match tr.status() {
                Some(ToolResultStatus::Success) => "success",
                Some(ToolResultStatus::Error) => "error",
                _ => "success",
            };
            json!({
                "tool_result": {
                    "tool_use_id": tr.tool_use_id(),
                    "status": status,
                    "content": content,
                }
            })
        }
        other => json!({ "unknown_block": format!("{other:?}") }),
    }
}

fn stop_reason_to_str(sr: &StopReason) -> &'static str {
    match sr {
        StopReason::EndTurn => "end_turn",
        StopReason::MaxTokens => "max_tokens",
        StopReason::StopSequence => "stop_sequence",
        StopReason::ToolUse => "tool_use",
        StopReason::ContentFiltered => "content_filtered",
        StopReason::GuardrailIntervened => "guardrail_intervened",
        _ => "unknown",
    }
}

#[tokio::main]
async fn main() -> Result<(), Error> {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .json()
        .init();

    let default_model_id = env::var("BEDROCK_MODEL_ID")
        .map_err(|_| "BEDROCK_MODEL_ID env var missing")?;
    let config = aws_config::load_defaults(aws_config::BehaviorVersion::latest()).await;
    let client = BedrockClient::new(&config);

    lambda_runtime::run(service_fn(|event| {
        let client = client.clone();
        let default_model_id = default_model_id.clone();
        async move { handler(event, &client, &default_model_id).await }
    }))
    .await
}

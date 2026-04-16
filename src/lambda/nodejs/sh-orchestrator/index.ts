import { withDurableExecution } from "@aws/durable-execution-sdk-js";
import { buildSystemPrompt } from "./prompts.js";

/**
 * Phase 3 self-healing orchestrator.
 *
 * Invoked (via alias `live`) by the starter Lambda with the SQS body of a
 * DLQ record as its input. Runs a Durable Converse tool-use loop:
 *
 *   1. Snapshot the target repo onto the S3 Files mount under /mnt/s3files/work/<execId>
 *   2. Write failure.json alongside it.
 *   3. Loop: call sh-tool-bedrock-converse → on `tool_use` stop_reason, dispatch
 *      each tool_use block to its Lambda, append `tool_result` and continue.
 *   4. Terminate on `end_turn`, `max_tokens`, or iteration cap.
 *
 * Pushing the patched file, waiting on the pipeline, and notifying via SNS are
 * Phase 5's job. At end of Phase 3 the success condition is: patched main.rs
 * sitting under /mnt/s3files/work/<execId>/src/.
 */

const MAX_ITERATIONS = 30;
const MOUNT_WORK_ROOT = "/mnt/s3files/work";

// Tool definitions surfaced to Bedrock Converse. Names are what the model calls;
// they get mapped to concrete Lambda ARNs by `toolArnFor()`.
const TOOL_DEFINITIONS = [
    {
        name: "read_file",
        description:
            "Read the contents of a file on the mount. Returns { content, encoding, bytes }.",
        input_schema: {
            type: "object",
            properties: {
                path: {
                    type: "string",
                    description: "Absolute path to the file (under /mnt/s3files/).",
                },
            },
            required: ["path"],
        },
    },
    {
        name: "write_file",
        description:
            "Write (overwrite) a file on the mount. Creates parent dirs as needed.",
        input_schema: {
            type: "object",
            properties: {
                path: {
                    type: "string",
                    description: "Absolute path to the file (under /mnt/s3files/).",
                },
                content: {
                    type: "string",
                    description:
                        "File content (utf8 by default, or base64 if encoding='base64').",
                },
                encoding: {
                    type: "string",
                    enum: ["utf8", "base64"],
                    description: "Content encoding. Defaults to utf8.",
                },
            },
            required: ["path", "content"],
        },
    },
    {
        name: "list_dir",
        description:
            "List entries in a directory on the mount. Returns { entries: [{name, is_dir, is_file, size_bytes}] }.",
        input_schema: {
            type: "object",
            properties: {
                path: {
                    type: "string",
                    description: "Absolute path to the directory.",
                },
            },
            required: ["path"],
        },
    },
    {
        name: "read_logs",
        description:
            "Filter CloudWatch Logs for the target Lambda's log group. Returns { events: [{timestamp_ms, message, log_stream}], truncated }.",
        input_schema: {
            type: "object",
            properties: {
                filter_pattern: {
                    type: "string",
                    description:
                        'Optional CloudWatch Logs filter pattern (e.g. \'"ERROR"\' or "missing field").',
                },
                start_time_ms: {
                    type: "integer",
                    description: "Epoch millis lower bound. Defaults to now - 1h.",
                },
                end_time_ms: {
                    type: "integer",
                    description: "Epoch millis upper bound. Defaults to now.",
                },
                max_events: {
                    type: "integer",
                    description: "Max events to return (1-200). Defaults to 50.",
                },
            },
        },
    },
];

function env(name: string): string {
    const v = process.env[name];
    if (!v) throw new Error(`Missing env var: ${name}`);
    return v;
}

function toolArnFor(toolName: string): string {
    switch (toolName) {
        case "read_file":
            return env("TOOL_REPO_READ_ARN");
        case "write_file":
            return env("TOOL_REPO_WRITE_ARN");
        case "list_dir":
            return env("TOOL_REPO_LIST_ARN");
        case "read_logs":
            return env("TOOL_LOGS_READ_ARN");
        default:
            throw new Error(`Unknown tool: ${toolName}`);
    }
}

// Translate Converse tool_use.input (camelCase from the model) into the
// snake_case shape each tool Lambda's Request struct expects.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function buildToolInput(toolName: string, input: any): unknown {
    switch (toolName) {
        case "read_file":
            return { path: input?.path };
        case "write_file":
            return {
                path: input?.path,
                content: input?.content,
                encoding: input?.encoding,
            };
        case "list_dir":
            return { path: input?.path };
        case "read_logs":
            return {
                filter_pattern: input?.filter_pattern,
                start_time_ms: input?.start_time_ms,
                end_time_ms: input?.end_time_ms,
                max_events: input?.max_events,
            };
        default:
            throw new Error(`Unknown tool: ${toolName}`);
    }
}

function truncateForLog(value: unknown, max = 400): string {
    const s = typeof value === "string" ? value : JSON.stringify(value);
    return s.length <= max ? s : `${s.slice(0, max)}…(${s.length}b)`;
}

interface ContentBlock {
    text?: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    tool_use?: { tool_use_id: string; name: string; input: any };
    tool_result?: {
        tool_use_id: string;
        status: "success" | "error";
        content: Array<{ text?: string; json?: unknown }>;
    };
}

interface Message {
    role: "user" | "assistant";
    content: ContentBlock[];
}

interface ConverseResponse {
    stop_reason?: string;
    output?: { role?: string; content?: ContentBlock[] };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    usage?: any;
    error?: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const handler = withDurableExecution(async (event: any, context) => {
    const logGroup = env("TARGET_LOG_GROUP");
    const modelId = env("BEDROCK_MODEL_ID");
    const converseArn = env("TOOL_BEDROCK_CONVERSE_ARN");
    const snapshotArn = env("TOOL_CODECOMMIT_SNAPSHOT_ARN");
    const writeArn = env("TOOL_REPO_WRITE_ARN");

    // The execution ARN shape is …:function:sh-orchestrator/durable-execution/<id>
    // We only need a stable unique-per-execution directory name.
    const execArn = context.executionContext.durableExecutionArn;
    const execId = execArn.split("/").pop() || execArn.split(":").pop() || "unknown";
    const workDir = `${MOUNT_WORK_ROOT}/${execId}`;

    context.logger.info("orchestrator invoked", {
        execArn,
        workDir,
        eventPreview: truncateForLog(event),
    });

    // ---- Prepare context: hydrate repo + drop failure.json --------------

    const snapshotResult = await context.invoke(
        "snapshot-repo",
        snapshotArn,
        { target_path: workDir, branch: "main" },
    );
    context.logger.info("snapshot-repo complete", {
        snapshotResult: truncateForLog(snapshotResult),
    });

    // NOTE: Phase 5 will clean up /mnt/s3files/work/<execId>/ after the loop.
    const failureDoc = {
        dlqPayload: event,
        logGroup,
        execArn,
        snapshot: snapshotResult,
        generatedAt: new Date().toISOString(),
    };
    await context.invoke("write-failure-json", writeArn, {
        path: `${workDir}/failure.json`,
        content: JSON.stringify(failureDoc, null, 2),
    });

    // ---- Agent loop ------------------------------------------------------

    const systemPrompt = buildSystemPrompt(workDir, logGroup);
    const messages: Message[] = [
        {
            role: "user",
            content: [
                {
                    text:
                        `A DLQ message for the target Lambda has arrived. The repo is at ` +
                        `${workDir}/ and the failure record is at ${workDir}/failure.json. ` +
                        `Diagnose the bug and write a patched src/main.rs.`,
                },
            ],
        },
    ];

    for (let iter = 1; iter <= MAX_ITERATIONS; iter++) {
        const converseResp = (await context.invoke(
            `iter-${iter}-converse`,
            converseArn,
            {
                model_id: modelId,
                system: systemPrompt,
                messages,
                inference_config: { max_tokens: 4096, temperature: 0.0 },
                tool_config: { tools: TOOL_DEFINITIONS },
            },
        )) as ConverseResponse;

        if (converseResp.error) {
            context.logger.error("converse returned error", converseResp.error as unknown as Error);
            return {
                status: "error",
                stage: `iter-${iter}-converse`,
                reason: converseResp.error,
                workDir,
                iterations: iter,
            };
        }

        const stopReason = converseResp.stop_reason || "unknown";
        const assistantContent: ContentBlock[] = converseResp.output?.content ?? [];
        messages.push({ role: "assistant", content: assistantContent });

        context.logger.info(`iter-${iter} converse result`, {
            stopReason,
            blocks: assistantContent.length,
            usage: converseResp.usage,
        });

        if (stopReason === "end_turn") {
            return {
                status: "done",
                workDir,
                iterations: iter,
                finalUsage: converseResp.usage,
            };
        }
        if (stopReason === "max_tokens") {
            return {
                status: "aborted",
                reason: "max_tokens",
                workDir,
                iterations: iter,
            };
        }
        if (stopReason !== "tool_use") {
            return {
                status: "aborted",
                reason: `unexpected stop_reason: ${stopReason}`,
                workDir,
                iterations: iter,
            };
        }

        // Dispatch each tool_use block. Track a per-iteration counter so the
        // step name stays unique if the model happens to call the same tool
        // twice in one turn.
        const toolResultBlocks: ContentBlock[] = [];
        let toolIdx = 0;
        for (const block of assistantContent) {
            if (!block.tool_use) continue;
            toolIdx += 1;
            const { tool_use_id, name, input } = block.tool_use;
            const stepName = `iter-${iter}-tool-${toolIdx}-${name}`;

            let arn: string;
            let payload: unknown;
            try {
                arn = toolArnFor(name);
                payload = buildToolInput(name, input);
            } catch (e) {
                context.logger.warn("tool dispatch failed", { error: String(e), tool: name });
                toolResultBlocks.push({
                    tool_result: {
                        tool_use_id,
                        status: "error",
                        content: [{ text: `Unknown tool: ${name}` }],
                    },
                });
                continue;
            }

            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const toolResp = (await context.invoke(stepName, arn, payload)) as any;
            const isError = toolResp && typeof toolResp === "object" && "error" in toolResp;
            context.logger.info(`iter-${iter} tool ${name} complete`, {
                isError,
                preview: truncateForLog(toolResp),
            });

            toolResultBlocks.push({
                tool_result: {
                    tool_use_id,
                    status: isError ? "error" : "success",
                    content: isError
                        ? [{ text: String((toolResp as { error: unknown }).error) }]
                        : [{ json: toolResp }],
                },
            });
        }

        messages.push({ role: "user", content: toolResultBlocks });
    }

    return {
        status: "aborted",
        reason: "max_iterations",
        workDir,
        iterations: MAX_ITERATIONS,
    };
});

import { withDurableExecution } from "@aws/durable-execution-sdk-js";
import { SYSTEM_PROMPT } from "./prompts.js";

/**
 * Phase 3 stub orchestrator.
 *
 * Runs a single Durable `step` so we can validate DLQ → starter →
 * orchestrator → step checkpoint wiring end-to-end before writing the
 * real agent loop in Step 5.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const handler = withDurableExecution(async (event: any, context: any) => {
    const result = await context.step("stub", async () => ({
        ok: true,
        stub: true,
        receivedEvent: event,
        promptLen: SYSTEM_PROMPT.length,
    }));
    return result;
});

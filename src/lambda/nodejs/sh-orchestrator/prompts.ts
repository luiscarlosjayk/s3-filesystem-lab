/**
 * System prompt for the self-healing orchestrator's Bedrock Converse loop.
 *
 * Bundled by esbuild as TypeScript (not .md) so NodejsFunction packages
 * it into the Lambda deployment artifact without a custom loader.
 *
 * NOTE: This is a placeholder. Step 5 fills in the real prompt describing
 * tools, repo path, failure.json path, target log group, and constraints.
 */
export const SYSTEM_PROMPT = `You are a self-healing agent. Placeholder prompt — Step 5 replaces this.`;

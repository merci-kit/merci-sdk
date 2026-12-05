// @ts-check

/**
 * @file Shared tool-schema and XML tool-call wire helpers.
 * @version 0.12.0
 *
 * @description
 * Owns the shared `EMPTY_OBJECT_SCHEMA`, JAI V9 `mapToolsToConfig` projection,
 * and `<tool_call>` XML fallback extraction so backend adapters and tool
 * execution share one lower-layer source without `backends/adapters -> tools`.
 */
import { randomUUID } from 'node:crypto';
import { guardedParse } from '../support/json.mjs';
import { sdkWarn } from '../support/utils.mjs';

/** Frozen empty JSON schema, used wherever a tool declares no parameters. */
export const EMPTY_OBJECT_SCHEMA = Object.freeze({ type: 'object', properties: {} });

/**
 * Maps tool definitions onto the JAI V9 config shape: keeps only the wire
 * fields (name/description/parameters) and wraps each schema under
 * `parameters.schema`.
 * @param {{tools: Array<Record<string, unknown>>}} arg0 - Tool definitions; extra runtime-only fields are dropped, not sent.
 * @returns {Array<Object>}
 */
export function mapToolsToConfig({ tools }) {
    return (tools || []).map(({ name, description, parameters }) => ({
        name,
        description,
        parameters: { schema: parameters || EMPTY_OBJECT_SCHEMA }
    }));
}

/**
 * Extracts `<tool_call>` blocks from model text.
 * Malformed blocks are skipped with a warning (the model gets no silent loss).
 * @param {{text: string}} arg0 -
 * @returns {Array<{id: string, name: string, arguments: string}>}
 */
export function extractXmlToolCalls({ text }) {
    const toolCalls = [];
    const regex = /<tool_call>([\s\S]*?)<\/tool_call>/g;
    let match;
    while ((match = regex.exec(text)) !== null) {
        const parseResult = guardedParse({ input: match[1].trim() });
        if (!parseResult.success || !parseResult.data) {
            sdkWarn({ prefix: 'TOOLS', args: [`Malformed <tool_call> block skipped: ${parseResult.error || 'empty data'}`] });
            continue;
        }
        const callData = /** @type {{name?: string, arguments?: unknown}} */ (parseResult.data);
        if (callData.name) {
            toolCalls.push({
                id: `call_${randomUUID()}`,
                name: callData.name,
                arguments: typeof callData.arguments === 'string'
                    ? callData.arguments
                    : JSON.stringify(callData.arguments || {})
            });
        }
    }
    return toolCalls;
}

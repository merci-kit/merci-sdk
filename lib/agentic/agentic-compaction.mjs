// @ts-check

/**
 * @file Conversation history compaction, tool-pair cut alignment, and synthetic turn helpers.
 * @version 0.12.0
 *
 * @description
 * Owns context compaction for the shared agentic loop: cheap tool-result
 * clearing, tool-call/result pair boundary preservation, pinned-system-row
 * handling, LLM summarization with drop-oldest fallback, and synthetic user
 * message creation.
 */
import { LIMITS } from '../core/limit-config.mjs';
import { createSystemMessage, createUserMessage } from '../messaging/messages.mjs';
import { isGenuineUserTurn, isInjection } from '../messaging/unified-message.mjs';
import { isSystemRow } from '../messaging/row-shape.mjs';
import {
    INJECTION_META_KEY,
    SYNTHETIC_TURN_INJECTION,
    ProviderType
} from '../core/constants/index.mjs';
import { CONVERSATION_SUMMARY_MARKER, getConversationSummarySchema, CONVERSATION_SUMMARY_PROMPT } from '../core/prompts.mjs';
import { baseClientOf, estimateMessageTokens } from '../support/utils.mjs';
import { EVENTS, emitEvent } from '../core/events.mjs';
import { foldContext } from './context-fold.mjs';
import { toolCallsOfRow, toolResultAnswersOfRow } from './transfer.mjs';
import { isToolCallMessage, sessionEmitter, throwIfAborted } from './agentic-step-utils.mjs';

/** @typedef {import('./agentic-core.mjs').MessageRow} MessageRow */
/** @typedef {import('./agentic-core.mjs').Session} Session */
/** @typedef {import('./chat-session.mjs').ChatRow} ChatRow */

/** Placeholder a cleared tool result carries; a marker the model can read. */
export const CLEARED_TOOL_RESULT_PLACEHOLDER = '[tool output cleared to save context]';

/**
 * Creates a provider-shaped user message tagged as an SDK-synthetic turn so
 * compaction treats it as a valid continuation boundary.
 * @param {{provider?: string, content: string}} arg0
 * @returns {MessageRow}
 */
export function createSyntheticUserMessage({ provider = '', content }) {
    /** @type {MessageRow} */
    const msg = createUserMessage({ provider, content });
    msg[INJECTION_META_KEY] = SYNTHETIC_TURN_INJECTION;
    return msg;
}

/**
 * Matches a genuine user turn or an SDK-synthetic one (marked nudges/follow-ups
 * carry real continuation intent). Single predicate for the cut and post-fold
 * growth check.
 * @param {{m?: MessageRow|null}} [arg0]
 * @returns {boolean}
 */
export function isCompactionBoundary({ m } = {}) {
    if (!m) return false;
    return isGenuineUserTurn({ m })
        || (isInjection({ m }) && (m.type === 'user_message' || m.role === 'user'));
}

/**
 * Finds the last compaction boundary in `messages` so everything before it is
 * summarized while the latest turn and its tool round remain intact.
 * @param {{messages?: Array<MessageRow>}} [arg0]
 * @returns {number} cut index, or -1 when no user turn exists.
 */
export function findCompactionCut({ messages = [] } = {}) {
    let last = -1;
    for (let i = 0; i < messages.length; i++) {
        if (isCompactionBoundary({ m: messages[i] })) last = i;
    }
    return last;
}

/**
 * Default LLM conversation summarizer using `structuredLlmCall`. Uses a single
 * best-effort attempt so a failed summary degrades to drop-oldest instead of
 * hanging.
 * @param {{prefix: Array<MessageRow>, session: Session, signal?: AbortSignal|null, onUsage?: ((usage: Record<string, unknown>) => void)|null}} arg0
 * @returns {Promise<string>}
 */
export async function defaultSummarizer({ prefix, session, signal = null, onUsage = null }) {
    // Unwrap pooled client views so the summarizer session does not charge
    // BudgetPool a second time alongside `onUsage -> recordCompactionUsage`.
    const rawClient = session._memoryClient || session.client || session;
    const client = /** @type {import('./planning/planner-utils.mjs').StructuredClient} */ (baseClientOf({ client: rawClient }) || rawClient);
    const transcript = prefix
        .map(m => `${m.role || m.type}: ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')}`)
        .join('\n');

    const { structuredLlmCall } = await import('./planning/planner-utils.mjs');
    const data = /** @type {{summary?: string}|null|undefined} */ (await structuredLlmCall({
        client,
        model: session.model,
        systemMessage: CONVERSATION_SUMMARY_PROMPT,
        schema: getConversationSummarySchema(),
        prompt: transcript,
        label: 'CONVERSATION-SUMMARY',
        schemaName: 'summary',
        signal,
        maxAttempts: LIMITS.compaction_summarizer_attempts,
        onUsage,
    }));
    return data?.summary ?? '';
}

/**
 * Reports whether a conversation row represents a tool result across all
 * supported provider message shapes.
 * @param {{m?: MessageRow|null}} [arg0]
 * @returns {boolean}
 */
export function isToolResultMessage({ m } = {}) {
    if (!m || typeof m !== 'object') return false;
    if (m.role === 'tool' || m.type === 'tool_message' || m.type === 'tool_result_message') return true;
    if (m.role === 'user') {
        if (m.functionResponse) return true;
        if (Array.isArray(m.content) && m.content.some(b => b && b.type === 'tool_result')) return true;
        if (Array.isArray(m.parts) && m.parts.some(p => p && (p.functionResponse || p.toolResult))) return true;
    }
    return false;
}

/**
 * Replaces the content of every tool-result row except the last `keepRecent`
 * with a placeholder, keeping the row (role, id, name) so the call/result pair
 * stays valid. This is the cheap edit before an LLM fold: the model keeps the
 * shape of what happened and loses the payloads it no longer needs.
 * @param {{messages: Array<MessageRow>, keepRecent: number, placeholder: string}} arg0
 * @returns {{messages: Array<MessageRow>, cleared: number}}
 */
export function clearOldToolResults({ messages, keepRecent, placeholder }) {
    /** @type {number[]} */
    const results = [];
    messages.forEach((m, i) => { if (isToolResultMessage({ m })) results.push(i); });
    const drop = new Set(results.slice(0, Math.max(0, results.length - keepRecent)));
    if (drop.size === 0) return { messages, cleared: 0 };
    const textBlock = [{ type: 'text', text: placeholder }];
    const cleared = messages.map((m, i) => {
        if (!drop.has(i)) return m;
        if (m.type === 'tool_message' || (m.type === 'tool_result_message' && 'result' in m)) {
            return { ...m, result: placeholder };
        }
        if (Array.isArray(m.content) && m.content.some((b) => b && b.type === 'tool_result')) {
            return { ...m, content: m.content.map((b) => (b && b.type === 'tool_result' ? { ...b, content: textBlock } : b)) };
        }
        if (Array.isArray(m.parts) && m.parts.some((p) => p && (p.functionResponse || p.toolResult))) {
            return {
                ...m,
                parts: m.parts.map((p) => {
                    if (p && p.functionResponse) {
                        const { parts: _dropParts, ...fr } = /** @type {Record<string, unknown>} */ (p.functionResponse);
                        return { ...p, functionResponse: { ...fr, response: { content: placeholder } } };
                    }
                    if (p && p.toolResult) {
                        return { ...p, toolResult: { ...p.toolResult, response: { content: placeholder } } };
                    }
                    return p;
                }),
            };
        }
        if (m.functionResponse) {
            return { ...m, functionResponse: { ...m.functionResponse, response: { content: placeholder } } };
        }
        return { ...m, content: placeholder };
    });
    return { messages: cleared, cleared: drop.size };
}

/**
 * Adjusts a candidate cut index so a tool-call message is never separated from
 * its tool-result row(s).
 * @param {{messages: Array<MessageRow>, cut: number, minCut?: number}} arg0
 * @returns {number}
 */
export function adjustCutForToolPairs({ messages, cut, minCut = 1 }) {
    let idx = Math.min(Math.max(cut, minCut), messages.length);
    while (idx > minCut && isToolResultMessage({ m: messages[idx] })) {
        idx--;
    }
    if (isToolResultMessage({ m: messages[idx] }) || isToolCallMessage({ m: messages[idx] })) {
        while (idx > minCut && isToolCallMessage({ m: messages[idx - 1] })) {
            idx--;
        }
        if (idx === minCut && idx > 0 && isToolCallMessage({ m: messages[idx - 1] })) {
            while (idx < messages.length && isToolCallMessage({ m: messages[idx] })) {
                idx++;
            }
        }
    }
    while (idx < messages.length && isToolResultMessage({ m: messages[idx] })) {
        idx++;
    }
    return idx;
}

/**
 * Shifts `cut` backward (down to `minCut`) when any tool-result row in
 * `rows.slice(cut)` answers a tool call located in `rows.slice(0, cut)`.
 * Returns `-1` when no safe cut at or above `minCut` exists.
 * @param {{rows: Array<MessageRow>, cut: number, minCut: number}} arg0
 * @returns {number}
 */
export function alignCutForOrphanToolResults({ rows, cut, minCut }) {
    let idx = cut;
    if (idx < minCut || idx >= rows.length) return -1;
    /** @param {{call: {id: string|null, name: string|null}, ans: {id: string|null, name: string|null}}} arg0 */
    const matchesCall = ({ call, ans }) => (ans.id != null
        ? (call.id === ans.id || (call.id == null && ans.name != null && call.name === ans.name))
        : (ans.name != null ? call.name === ans.name : true));
    for (;;) {
        /** @type {Array<{id: string|null, name: string|null}>} */
        const seenCalls = [];
        let shifted = false;
        for (let i = idx; i < rows.length; i++) {
            seenCalls.push(...toolCallsOfRow(rows[i]));
            for (const ans of toolResultAnswersOfRow(rows[i])) {
                if (seenCalls.some((call) => matchesCall({ call, ans }))) continue;
                let callRow = -1;
                for (let j = idx - 1; j >= 0; j--) {
                    if (toolCallsOfRow(rows[j]).some((call) => matchesCall({ call, ans }))) {
                        callRow = j;
                        break;
                    }
                }
                if (callRow < 0) continue;
                if (callRow < minCut) return -1;
                idx = callRow;
                shifted = true;
                break;
            }
            if (shifted) break;
        }
        if (!shifted) return idx;
    }
}

/**
 * Compacts conversation history when token usage exceeds the configured
 * threshold. A history that already starts with the summary marker is never
 * re-summarized. Falls back to drop-oldest when the summarizer fails.
 * @param {{messages: Array<MessageRow>, compaction: Object|null|undefined, session: Session, signal: AbortSignal|null|undefined, onEvent: ((event: Record<string, unknown>) => void)|null|undefined, promptTokens?: number|null, onUsage?: ((usage: Record<string, unknown>) => void)|null, beforeSummarize?: (() => void)|null}} arg0 -
 *   `promptTokens` is the prompt size the backend reported for the last step
 *   (cache tokens included); it triggers compaction more accurately than a row
 *   estimate, which cannot see schemas or the system prompt. `onUsage` charges
 *   the summarizer's own call to the caller's budget. `beforeSummarize` runs
 *   only when an LLM summary is about to execute (after threshold & tool clear).
 * @returns {Promise<Array<MessageRow>>}
 */
export async function compactHistory({ messages, compaction, session, signal, onEvent, promptTokens = null, onUsage = null, beforeSummarize = null }) {
    if (!compaction || typeof compaction !== 'object') return messages;
    const opts = /** @type {{thresholdTokens?: number, keepRecent?: number, summarize?: Function, clearToolResults?: {keepRecent?: number, placeholder?: string}}} */ (compaction);
    const threshold = opts.thresholdTokens ?? LIMITS.compaction_threshold_tokens;
    // The cheap pass first: clearing old tool payloads may bring the history
    // under the threshold without an LLM call at all. After the edit the row
    // estimate is the only fresh measure, so the reported size no longer applies.
    let effectivePromptTokens = promptTokens;
    let clearedCount = 0;
    if (opts.clearToolResults && typeof opts.clearToolResults === 'object') {
        const keep = Number.isInteger(opts.clearToolResults.keepRecent) && /** @type {number} */ (opts.clearToolResults.keepRecent) >= 0
            ? /** @type {number} */ (opts.clearToolResults.keepRecent)
            : LIMITS.compaction_clear_tool_keep_recent;
        const placeholder = typeof opts.clearToolResults.placeholder === 'string' && opts.clearToolResults.placeholder.length > 0
            ? opts.clearToolResults.placeholder
            : CLEARED_TOOL_RESULT_PLACEHOLDER;
        const cleared = clearOldToolResults({ messages, keepRecent: keep, placeholder });
        if (cleared.cleared > 0) {
            if (typeof effectivePromptTokens === 'number' && Number.isFinite(effectivePromptTokens) && effectivePromptTokens > 0) {
                const saved = Math.max(0, estimateMessageTokens({ messages }) - estimateMessageTokens({ messages: cleared.messages }));
                effectivePromptTokens = Math.max(0, effectivePromptTokens - saved);
            }
            messages = cleared.messages;
            clearedCount = cleared.cleared;
        }
    }
    const used = typeof effectivePromptTokens === 'number' && Number.isFinite(effectivePromptTokens) && effectivePromptTokens > 0
        ? effectivePromptTokens
        : estimateMessageTokens({ messages });
    if (used <= threshold) return messages;
    const keepRecent = Number.isInteger(opts.keepRecent) && /** @type {number} */ (opts.keepRecent) >= 1
        ? /** @type {number} */ (opts.keepRecent)
        : LIMITS.compaction_keep_recent;
    // A host-supplied non-marker system row at index 0 is pinned context, not
    // history the fold may drop. Strip it once up front and run the full
    // compaction logic (marker detection, cut search, tail fold) on the rest,
    // then re-prepend it so 1st, 2nd, and Nth passes share identical indexing.
    const hasLeadingSystem = isSystemRow({ m: messages[0] });
    const pinned = hasLeadingSystem && !String(messages[0].content || '').includes(CONVERSATION_SUMMARY_MARKER)
        ? messages[0]
        : null;
    const work = pinned ? messages.slice(1) : messages;
    const hasSummaryMarker = isSystemRow({ m: work[0] }) && String(work[0].content || '').includes(CONVERSATION_SUMMARY_MARKER);
    if (hasSummaryMarker) {
        let boundaries = 0;
        for (const m of work) if (isCompactionBoundary({ m })) boundaries++;
        if (boundaries <= 1 && work.length <= keepRecent + 2) return messages;
    }
    let cut = findCompactionCut({ messages: work });
    /** @type {Array<MessageRow>|null} */
    let preserved = null;
    let foldInput = work;
    if (cut <= 1) {
        if (work.length <= keepRecent + 2) return messages;
        const userIdx = cut >= 0 ? cut : (hasSummaryMarker ? 1 : 0);
        const midStart = userIdx + 1;
        const tailCut = adjustCutForToolPairs({
            messages: work,
            cut: work.length - keepRecent,
            minCut: midStart + 1,
        });
        if (tailCut <= midStart || tailCut >= work.length) return messages;
        const alignedTailCut = alignCutForOrphanToolResults({
            rows: work,
            cut: tailCut,
            minCut: midStart + 1,
        });
        if (alignedTailCut < 0) return messages;
        preserved = hasSummaryMarker ? [work[userIdx]] : work.slice(0, userIdx + 1);
        foldInput = [
            ...(hasSummaryMarker && userIdx > 0 ? [work[0]] : []),
            ...work.slice(midStart),
        ];
        cut = (hasSummaryMarker && userIdx > 0 ? 1 : 0) + (alignedTailCut - midStart);
    } else {
        cut = alignCutForOrphanToolResults({
            rows: work,
            cut,
            minCut: hasSummaryMarker ? 2 : 1,
        });
        if (cut < 0) return messages;
    }

    throwIfAborted({ signal, message: 'Compaction aborted.' });
    beforeSummarize?.();
    /** @type {(prefix: Array<ChatRow>) => string|Promise<string>} */
    const summarize = typeof opts.summarize === 'function'
        ? /** @type {(prefix: Array<ChatRow>) => string|Promise<string>} */ (opts.summarize)
        : (p) => defaultSummarizer({ prefix: /** @type {Array<MessageRow>} */ (p), session, signal: signal ?? null, onUsage });
    const summaryProvider = session?.provider
        ?? (messages.some((m) => m && typeof m.type === 'string' && /^(system|user|assistant|tool)_message/.test(m.type)) ? ProviderType.JETBRAINS : '');
    const fold = await foldContext({
        rows: /** @type {Array<ChatRow>} */ (foldInput),
        cut,
        summarize,
        wrapSummary: ({ summary }) => /** @type {ChatRow} */ (createSystemMessage({
            provider: summaryProvider,
            content: `${CONVERSATION_SUMMARY_MARKER}\n\n${String(summary ?? '')}`,
        })),
        wrapMarker: ({ reason }) => /** @type {ChatRow} */ (createSystemMessage({
            provider: summaryProvider,
            content: `${CONVERSATION_SUMMARY_MARKER}\n\nEarlier conversation was dropped because summarization failed (${reason}). Continue from the remaining conversation.`,
        })),
    });
    if (!fold.folded) return messages;
    throwIfAborted({ signal, message: 'Compaction aborted.' });
    if (onEvent) onEvent({ type: EVENTS.STEP.COMPACTION, dropped: fold.dropped, summarized: fold.summarized, ...(clearedCount ? { cleared: clearedCount } : {}) });
    // Emitter twin: session-level subscribers see compaction without tapping the onEvent stream.
    emitEvent({ emitter: sessionEmitter({ session }), name: EVENTS.CLIENT.SESSION_HISTORY_COMPACTED, payload: {
        dropped: fold.dropped, summarized: fold.summarized, ...(clearedCount ? { cleared: clearedCount } : {})
    } });
    const foldedRows = /** @type {Array<MessageRow>} */ (fold.rows);
    const body = preserved ? [foldedRows[0], ...preserved, ...foldedRows.slice(1)] : foldedRows;
    return pinned ? [pinned, ...body] : body;
}

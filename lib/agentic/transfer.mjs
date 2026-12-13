// @ts-check
/**
 * @file transfer — the single cross-instance context-transfer primitive.
 * @version 0.12.0
 *
 * @description
 * One place that turns an engine's ordered upstream units into what the next
 * step sees: `stringify` (rendered text) or `ledger` (real message rows),
 * optionally windowed (`select`) and with the dropped prefix compacted
 * (`compact` → summary) or made visible as a loss marker. The ledger is the
 * canonical carrier; every mode is a renderer over it.
 *
 * Reuses the existing primitives — `stringifyTemplateValue`, `foldContext`,
 * `truncateForPrompt` and the message factories — so all four engines (DAG
 * step, StateMachine node, discussion turn, delegation) share one
 * implementation. The glue still owns WHEN it builds units and where it
 * attaches `{ text, rows }`; this module owns HOW they render.
 *
 * Order is invariant: units keep their original sequence (sorting a
 * conversation breaks the flow). `select` is a window, not a reorder.
 */

import { ConfigurationError } from '../core/errors.mjs';
import { createUserMessage } from '../messaging/messages.mjs';
import { foldContext } from './context-fold.mjs';
import { truncateForPrompt, stringifyTemplateValue } from '../support/utils.mjs';
import { LIMITS } from '../core/limit-config.mjs';

/**
 * One upstream unit handed to the transfer renderer. A step / node / agent turn
 * contributes its final output (for `stringify`) and/or its real message rows
 * (for `ledger`). `provider` is the provider those rows were shaped for.
 * @typedef {Object} TransferUnit
 * @property {string} id
 * @property {unknown} [output]
 * @property {unknown} [data]
 * @property {Array<import('./chat-session.mjs').ChatRow>} [messages]
 * @property {string} [provider]
 */

/**
 * The transfer option bag: a preset name plus the per-call overrides.
 * @typedef {Object} TransferOptions
 * @property {string} [preset]
 * @property {'stringify'|'ledger'} [mode]
 * @property {'all'|'tail'} [select]
 * @property {boolean} [compact]
 * @property {number} [tail]
 * @property {Function|null} [summarize]
 * @property {string} [markerLabel]
 */

/**
 * The normalized transfer policy.
 * @typedef {Object} TransferPolicy
 * @property {'stringify'|'ledger'} mode
 * @property {'all'|'tail'} select
 * @property {boolean} compact
 * @property {number} tail
 * @property {Function|null} summarize
 * @property {string} markerLabel
 */

/** Selectable transfer modes. */
export const TRANSFER_MODES = ['stringify', 'ledger'];

/** Selectable windowing strategies (order is always preserved). */
export const TRANSFER_SELECTS = ['all', 'tail'];

/** Default marker label used when a dropped prefix has no summary. */
export const TRANSFER_MARKER_LABEL = 'Earlier context omitted';

/**
 * Named presets. Compacted variants select a window (compaction requires
 * dropping something); `ledger-compact` is the default-window alias.
 * @type {Record<string, Partial<TransferPolicy>>}
 */
export const TRANSFER_PRESETS = Object.freeze({
    stringify: { mode: 'stringify', select: 'all', compact: false },
    ledger: { mode: 'ledger', select: 'all', compact: false },
    'ledger-selected': { mode: 'ledger', select: 'tail', compact: false },
    'ledger-compact': { mode: 'ledger', select: 'tail', compact: true },
    'ledger-selected-compact': { mode: 'ledger', select: 'tail', compact: true },
});

/**
 * Resolves a preset name or an option object into the canonical policy.
 * Unknown presets / modes / selects throw a `ConfigurationError` (fail loud at
 * the config boundary rather than silently rendering the wrong shape).
 * @param {{transfer?: string|TransferOptions|null}} [arg0]
 * @returns {TransferPolicy}
 */
export function normalizeTransfer({ transfer = null } = {}) {
    /** @type {Record<string, any>} */
    let raw;
    if (transfer == null) {
        raw = {};
    } else if (typeof transfer === 'string') {
        const preset = TRANSFER_PRESETS[transfer];
        if (!preset) {
            throw new ConfigurationError({ message: `Unknown transfer preset "${transfer}". Valid: ${Object.keys(TRANSFER_PRESETS).join(', ')}`, options: { option: 'transfer' } });
        }
        raw = { ...preset };
    } else if (typeof transfer === 'object') {
        const base = transfer.preset != null ? TRANSFER_PRESETS[transfer.preset] : null;
        if (transfer.preset != null && !base) {
            throw new ConfigurationError({ message: `Unknown transfer preset "${transfer.preset}". Valid: ${Object.keys(TRANSFER_PRESETS).join(', ')}`, options: { option: 'transfer' } });
        }
        raw = { ...(base ?? {}), ...transfer };
    } else {
        throw new ConfigurationError({ message: `transfer must be a preset name or an object (got ${typeof transfer})`, options: { option: 'transfer' } });
    }

    const mode = raw.mode ?? 'stringify';
    if (!TRANSFER_MODES.includes(mode)) {
        throw new ConfigurationError({ message: `transfer.mode must be one of ${TRANSFER_MODES.join('|')} (got ${JSON.stringify(mode)})`, options: { option: 'transfer' } });
    }
    const select = raw.select ?? 'all';
    if (!TRANSFER_SELECTS.includes(select)) {
        throw new ConfigurationError({ message: `transfer.select must be one of ${TRANSFER_SELECTS.join('|')} (got ${JSON.stringify(select)})`, options: { option: 'transfer' } });
    }
    const tail = Number.isFinite(raw.tail) && raw.tail > 0 ? Math.floor(raw.tail) : LIMITS.transfer_tail_rows;
    return {
        mode,
        select,
        compact: raw.compact === true,
        tail,
        summarize: raw.summarize ?? null,
        markerLabel: typeof raw.markerLabel === 'string' && raw.markerLabel ? raw.markerLabel : TRANSFER_MARKER_LABEL,
    };
}

/**
 * True when a row is a tool result — the continuation of an assistant tool
 * call. Covers the OAI `role:'tool'` shape and the shared typed rows
 * (`tool_message`, `tool_result_message`, `functionResponse` parts). A message
 * run that STARTS on one is dangling (its call is missing), so it cannot be
 * replayed as history and must be degraded to a digest instead.
 * @param {unknown} row
 * @returns {boolean}
 */
export function isToolResultRow(row) {
    if (!row || typeof row !== 'object') return false;
    const r = /** @type {Record<string, any>} */ (row);
    if (r.role === 'tool') return true;
    if (typeof r.type === 'string' && /tool_message|tool_result|tool_response/i.test(r.type)) return true;
    if (Array.isArray(r.parts) && r.parts.some((/** @type {any} */ p) => p && (p.functionResponse || p.toolResult))) return true;
    // The Anthropic shape keeps the result inside a user row's content blocks.
    if (Array.isArray(r.content)
        && r.content.some((/** @type {any} */ p) => p && (p.type === 'tool_result' || p.toolResult))) return true;
    return false;
}

/**
 * True when a row is a gateway tool-call row (`assistant_message_tool` or
 * `assistant_tool_call`). The gateway emits one row per tool call, so consecutive gateway
 * tool-call rows before any result belong to the same tool round.
 * @param {unknown} row
 * @returns {boolean}
 */
export function isJaiToolCallRow(row) {
    if (!row || typeof row !== 'object') return false;
    const type = /** @type {Record<string, unknown>} */ (row).type;
    return type === 'assistant_message_tool' || type === 'assistant_tool_call';
}

/**
 * Extracts every tool call declared by one message row across supported
 * backends (OAI `tool_calls`, AAI `content[].tool_use`, GAI
 * `parts[].functionCall`, and typed `assistant_message_tool`/`assistant_tool_call` rows).
 * @param {unknown} row
 * @returns {Array<{id: string|null, name: string|null}>}
 */
export function toolCallsOfRow(row) {
    if (!row || typeof row !== 'object') return [];
    const r = /** @type {Record<string, unknown>} */ (row);
    /** @type {Array<{id: string|null, name: string|null}>} */
    const out = [];
    if (Array.isArray(r.tool_calls) && r.tool_calls.length > 0) {
        for (const item of r.tool_calls) {
            if (!item || typeof item !== 'object') continue;
            const c = /** @type {{id?: unknown, name?: unknown, function?: {name?: unknown}|null}} */ (item);
            const id = c.id != null && c.id !== '' ? String(c.id) : null;
            const rawName = c.function?.name ?? c.name ?? null;
            const name = rawName != null && rawName !== '' ? String(rawName) : null;
            out.push({ id, name });
        }
    }
    if (Array.isArray(r.content)) {
        for (const item of r.content) {
            if (!item || typeof item !== 'object') continue;
            const b = /** @type {{type?: unknown, id?: unknown, name?: unknown}} */ (item);
            if (b.type !== 'tool_use') continue;
            const id = b.id != null && b.id !== '' ? String(b.id) : null;
            const name = b.name != null && b.name !== '' ? String(b.name) : null;
            out.push({ id, name });
        }
    }
    if (Array.isArray(r.parts)) {
        for (const item of r.parts) {
            if (!item || typeof item !== 'object') continue;
            const fc = /** @type {{functionCall?: {id?: unknown, name?: unknown}|null}} */ (item).functionCall;
            if (!fc) continue;
            const id = fc.id != null && fc.id !== '' ? String(fc.id) : null;
            const name = fc.name != null && fc.name !== '' ? String(fc.name) : null;
            out.push({ id, name });
        }
    }
    if (out.length === 0 && isJaiToolCallRow(r)) {
        const id = r.id != null && r.id !== '' ? String(r.id) : null;
        const rawName = r.toolName ?? r.name ?? null;
        const name = rawName != null && rawName !== '' ? String(rawName) : null;
        out.push({ id, name });
    }
    return out;
}

/**
 * Extracts every tool-result answer carried by one message row across supported
 * backends (OAI `role:'tool'`, AAI `content[].tool_result`, GAI
 * `parts[].functionResponse|toolResult`, and typed `tool_message`/`tool_result_message` rows).
 * @param {unknown} row
 * @returns {Array<{id: string|null, name: string|null}>}
 */
export function toolResultAnswersOfRow(row) {
    if (!row || typeof row !== 'object') return [];
    const r = /** @type {Record<string, unknown>} */ (row);
    /** @type {Array<{id: string|null, name: string|null}>} */
    const out = [];
    if (r.role === 'tool') {
        const rawId = r.tool_call_id ?? r.id ?? null;
        const id = rawId != null && rawId !== '' ? String(rawId) : null;
        const name = r.name != null && r.name !== '' ? String(r.name) : null;
        out.push({ id, name });
    }
    if (Array.isArray(r.content)) {
        for (const item of r.content) {
            if (!item || typeof item !== 'object') continue;
            const b = /** @type {{type?: unknown, tool_use_id?: unknown, id?: unknown, name?: unknown, toolResult?: {toolUseId?: unknown, id?: unknown, name?: unknown}|null}} */ (item);
            if (b.type === 'tool_result') {
                const rawId = b.tool_use_id ?? b.id ?? null;
                const id = rawId != null && rawId !== '' ? String(rawId) : null;
                const name = b.name != null && b.name !== '' ? String(b.name) : null;
                out.push({ id, name });
            } else if (b.toolResult && typeof b.toolResult === 'object') {
                const tr = b.toolResult;
                const rawId = tr.toolUseId ?? tr.id ?? null;
                const id = rawId != null && rawId !== '' ? String(rawId) : null;
                const name = tr.name != null && tr.name !== '' ? String(tr.name) : null;
                out.push({ id, name });
            }
        }
    }
    if (Array.isArray(r.parts)) {
        for (const item of r.parts) {
            if (!item || typeof item !== 'object') continue;
            const p = /** @type {{functionResponse?: {id?: unknown, toolUseId?: unknown, name?: unknown}|null, toolResult?: {id?: unknown, toolUseId?: unknown, name?: unknown}|null}} */ (item);
            const res = p.functionResponse ?? p.toolResult ?? null;
            if (!res || typeof res !== 'object') continue;
            const rawId = res.id ?? res.toolUseId ?? null;
            const id = rawId != null && rawId !== '' ? String(rawId) : null;
            const name = res.name != null && res.name !== '' ? String(res.name) : null;
            out.push({ id, name });
        }
    }
    if (out.length === 0 && typeof r.type === 'string' && /tool_message|tool_result|tool_response/i.test(r.type)) {
        const rawId = r.tool_call_id ?? r.id ?? null;
        const id = rawId != null && rawId !== '' ? String(rawId) : null;
        const rawName = r.toolName ?? r.name ?? null;
        const name = rawName != null && rawName !== '' ? String(rawName) : null;
        out.push({ id, name });
    }
    return out;
}

/**
 * True when every tool call in `rows` is matched by its tool result(s) without
 * leading orphan results, trailing unanswered calls, half-answered multi-calls,
 * or unmatched result ids. Consecutive gateway tool-call rows are allowed before
 * any result arrives in that round.
 * @param {{rows: Array<unknown>}} arg0
 * @returns {boolean}
 */
export function hasBalancedToolPairs({ rows }) {
    if (!Array.isArray(rows)) return false;
    /** @type {Array<{id: string|null, name: string|null}>} */
    const openCalls = [];
    let openCallsAreJai = false;
    let roundSawResult = false;
    for (const row of rows) {
        const calls = toolCallsOfRow(row);
        const answers = toolResultAnswersOfRow(row);
        const isResult = isToolResultRow(row) || answers.length > 0;
        if (calls.length > 0 && isResult) return false;
        if (isResult) {
            if (openCalls.length === 0 || answers.length === 0) return false;
            roundSawResult = true;
            for (const ans of answers) {
                if (openCalls.length === 0) return false;
                let idx = -1;
                if (ans.id != null) {
                    idx = openCalls.findIndex((c) => c.id === ans.id);
                    if (idx < 0 && ans.name != null) {
                        idx = openCalls.findIndex((c) => c.id == null && c.name === ans.name);
                    }
                } else if (ans.name != null) {
                    idx = openCalls.findIndex((c) => c.name === ans.name);
                } else {
                    idx = openCalls.findIndex((c) => c.id == null && c.name == null);
                }
                if (idx < 0) return false;
                openCalls.splice(idx, 1);
            }
            if (openCalls.length === 0) {
                roundSawResult = false;
                openCallsAreJai = false;
            }
        } else if (calls.length > 0) {
            const jaiRow = isJaiToolCallRow(row);
            if (openCalls.length > 0 && !(jaiRow && openCallsAreJai && !roundSawResult)) {
                return false;
            }
            openCallsAreJai = openCalls.length === 0 ? jaiRow : (openCallsAreJai && jaiRow);
            openCalls.push(...calls);
        } else if (openCalls.length > 0) {
            return false;
        }
    }
    return openCalls.length === 0;
}

/**
 * A model-visible digest of one unit: its output when present, else the last
 * assistant text in its rows, else its data. Truncated like the DAG intake.
 * @param {{unit: TransferUnit, maxChars?: number}} arg0
 * @returns {string}
 */
function digestText({ unit, maxChars = LIMITS.max_intake_output_chars }) {
    if (unit?.output != null) return truncateForPrompt({ text: stringifyTemplateValue({ value: unit.output }), maxChars });
    const rows = Array.isArray(unit?.messages) ? unit.messages : [];
    for (let i = rows.length - 1; i >= 0; i--) {
        const m = /** @type {any} */ (rows[i]);
        if (m && (m.role === 'assistant' || m.type === 'assistant_message_text') && m.content) {
            return truncateForPrompt({ text: stringifyTemplateValue({ value: m.content }), maxChars });
        }
        if (m && m.role === 'model' && Array.isArray(m.parts)) {
            const text = m.parts
                .filter((/** @type {{thought?: unknown, text?: unknown}|null|undefined} */ p) => Boolean(p && !p.thought && typeof p.text === 'string' && p.text.length > 0))
                .map((/** @type {{text?: string}} */ p) => p.text)
                .join('');
            if (text) return truncateForPrompt({ text, maxChars });
        }
    }
    const text = stringifyTemplateValue({ value: unit?.data ?? '' });
    return truncateForPrompt({ text, maxChars });
}

/**
 * The framed text for one unit, shared by `stringify` mode and unit
 * degradation so the two never drift.
 * @param {{unit: TransferUnit, maxChars?: number}} arg0
 * @returns {string}
 */
function unitText({ unit, maxChars = LIMITS.max_intake_output_chars }) {
    return `[Output from Step "${unit?.id ?? '?'}"]: \n${digestText({ unit, maxChars })}`;
}

/**
 * Rows for one unit. Same-backend rows replay verbatim (roles, types and tool
 * pairing preserved — the `fork` contract); a foreign backend or an unbalanced
 * tool-call/result unit degrades to a single user digest row.
 * @param {{unit: TransferUnit, target: string, maxChars?: number}} arg0
 * @returns {{rows: Array<Record<string, any>>, degraded: boolean}}
 */
function unitRows({ unit, target, maxChars }) {
    const msgs = Array.isArray(unit?.messages) ? unit.messages.filter(Boolean) : [];
    const sameBackend = !unit?.provider || unit.provider === target;
    const safePairs = msgs.length > 0 && hasBalancedToolPairs({ rows: msgs });
    if (sameBackend && safePairs) return { rows: msgs, degraded: false };
    const reason = !sameBackend ? `provider ${unit?.provider ?? 'unknown'} -> ${target}` : 'unbalanced tool round';
    return {
        rows: [createUserMessage({
            provider: target,
            content: `[Output from Step "${unit?.id ?? '?'}"]: [degraded digest: ${reason}]\n${digestText({ unit, maxChars })}`,
        })],
        degraded: true,
    };
}

/**
 * Renders the ordered upstream units into what the next step consumes.
 * @param {{units?: Array<TransferUnit>, transfer?: string|TransferOptions|null, targetProvider?: string|null, summarize?: ((rows: Array<import('./chat-session.mjs').ChatRow>) => Promise<string>|string)|null, maxChars?: number}} [arg0]
 * @returns {Promise<{policy: TransferPolicy, text: string, rows: Array<import('./chat-session.mjs').ChatRow>, dropped: number, summarized: boolean, degraded: number}>}
 */
export async function renderTransfer({ units = [], transfer = null, targetProvider = null, summarize = null, maxChars = LIMITS.max_intake_output_chars } = {}) {
    const policy = normalizeTransfer({ transfer });
    const list = (Array.isArray(units) ? units : []).filter((u) => u && typeof u === 'object');

    // D2: the window is a transfer-wide decision, not a ledger-mode one. It used to
    // sit below the mode branch, so `{mode:'stringify', select:'tail', tail:1}`
    // rendered everything and reported `dropped: 0`.
    let kept = list;
    /** @type {Array<TransferUnit>} */
    let dropped = [];
    if (policy.select === 'tail' && list.length > policy.tail) {
        dropped = list.slice(0, list.length - policy.tail);
        kept = list.slice(list.length - policy.tail);
    }

    // A summarizer is the caller's code: a throw degrades to the visible marker
    // rather than failing the transfer (the fold path follows the same rule).
    /** @param {Function} fn @returns {(rows: any[]) => Promise<string|null>} */
    const guarded = (fn) => async (rows) => {
        try {
            return (await fn(rows)) ?? null;
        } catch {
            return null;
        }
    };

    if (policy.mode === 'stringify') {
        /** @param {TransferUnit} unit */
        const textOf = (unit) => `\n${unitText({ unit, maxChars })}\n`;
        const rawSummarize = typeof policy.summarize === 'function'
            ? policy.summarize
            : (typeof summarize === 'function' ? summarize : null);
        const summarizeFn = rawSummarize ? guarded(rawSummarize) : null;
        let head = '';
        let summarized = false;
        if (dropped.length > 0) {
            const droppedText = dropped.map(textOf).join('');
            if (policy.compact && summarizeFn) {
                const summary = await summarizeFn([{ role: 'user', content: droppedText }]);
                if (summary) {
                    head = `\n[${policy.markerLabel}]\n${summary}\n`;
                    summarized = true;
                }
            }
            if (!summarized) {
                // Never drop silently: the same rule the ledger fold follows.
                const reason = policy.compact ? 'no summarizer configured' : 'not selected';
                head = `\n[${policy.markerLabel}]: ${dropped.length} earlier entries omitted (${reason}).\n`;
            }
        }
        return {
            policy,
            text: head + kept.map(textOf).join(''),
            rows: [],
            dropped: dropped.length,
            summarized,
            degraded: 0,
        };
    }

    if (!targetProvider) {
        throw new ConfigurationError({ message: 'renderTransfer: targetProvider is required for ledger transfer mode', options: { option: 'transfer' } });
    }
    const target = targetProvider;

    const rows = [];
    let degraded = 0;
    for (const unit of kept) {
        const r = unitRows({ unit, target, maxChars });
        if (r.degraded) degraded += 1;
        rows.push(...r.rows);
    }

    if (dropped.length === 0) {
        return { policy, text: '', rows, dropped: 0, summarized: false, degraded };
    }

    /** @type {Array<Record<string, any>>} */
    const droppedRows = [];
    for (const unit of dropped) {
        const r = unitRows({ unit, target, maxChars });
        if (r.degraded) degraded += 1;
        droppedRows.push(...r.rows);
    }

    // `foldContext` already degrades a throwing summarizer to its marker.
    const summarizeFn = typeof policy.summarize === 'function'
        ? policy.summarize
        : (typeof summarize === 'function' ? summarize : null);

    const fold = await foldContext({
        rows: [...droppedRows, ...rows],
        cut: droppedRows.length,
        summarize: policy.compact ? /** @type {((prefix: Array<import('./chat-session.mjs').ChatRow>) => string|Promise<string>)|null} */ (summarizeFn) : null,
        wrapSummary: (/** @type {(a: {summary: any}) => any} */ (({ summary }) => createUserMessage({ provider: target, content: `[${policy.markerLabel}]\n${summary}` }))),
        wrapMarker: (/** @type {(a: {n: number, reason: string}) => any} */ (({ n, reason }) => createUserMessage({ provider: target, content: `[${policy.markerLabel}]: ${n} earlier entries omitted (${reason}).` }))),
    });

    return { policy, text: '', rows: fold.rows, dropped: dropped.length, summarized: fold.summarized, degraded };
}

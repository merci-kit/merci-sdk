// @ts-check
/**
 * @file Row-shape predicates shared by the inbox, guardrails and context assembly.
 * @version 0.12.0
 *
 * @description
 * The two "is this a user row / a system row?" answers. A row written for one
 * backend marks the turn with `type`, for another with `role`; both spell the
 * same turn, so every reader asks these instead of re-deriving the disjunction.
 *
 * Internal: deliberately NOT re-exported from `unified-message.mjs`, because
 * `merci-sdk/messaging` maps to that file verbatim and its exports are
 * published API.
 */

/**
 * A loose row: any shape carrying the `type`/`role` marker.
 * @typedef {Record<string, unknown>} MessageRow
 */

/**
 * True when `m` is a user turn, whatever wire shape it uses.
 *
 * Deliberately broader than `isGenuineUserTurn`: a tool-result carrier is still
 * a user row on the Anthropic wire, and the inbox placement rule and the input
 * guardrail both want to see it as one.
 * @param {{m: MessageRow|null|undefined}} arg0
 * @returns {boolean}
 */
export function isUserRow({ m }) {
    return !!m && (m.type === 'user_message' || m.role === 'user');
}

/**
 * True when `m` is a system/developer row.
 *
 * Deliberately WITHOUT `developer_message`: `messaging/messages.mjs` treats that
 * separate variant on its own, and widening this predicate to match it would
 * change the context merge there.
 * @param {{m: MessageRow|null|undefined}} arg0
 * @returns {boolean}
 */
export function isSystemRow({ m }) {
    return !!m && (m.type === 'system_message' || m.role === 'system' || m.role === 'developer');
}

/**
 * Stringifies an arbitrary payload safely for compact row rendering.
 * @param {unknown} value
 * @returns {string}
 */
function safeStringify(value) {
    if (typeof value === 'string') return value;
    try {
        return JSON.stringify(value) ?? '';
    } catch {
        return String(value);
    }
}

/**
 * Extracts readable text from a message row across provider wire shapes
 * (plain string `content`, Gemini `parts`, native `tool_message`/`assistant_message_tool`,
 * and Anthropic/OAI `content` block arrays).
 * @param {{m: MessageRow|null|undefined}} arg0
 * @returns {string}
 */
export function extractRowText({ m }) {
    if (!m || typeof m !== 'object') return '';
    if (m.type === 'assistant_message_tool' || m.type === 'assistant_tool_call') {
        const rawName = typeof m.toolName === 'string' && m.toolName
            ? m.toolName
            : (typeof m.name === 'string' && m.name ? m.name : '?');
        const prefix = `[tool_call: ${rawName}]`;
        if (typeof m.content === 'string' && m.content) return `${prefix} ${m.content}`;
        if (m.content !== undefined && m.content !== null && m.content !== '') return `${prefix} ${safeStringify(m.content)}`;
        return prefix;
    }
    if (m.type === 'tool_message' || m.type === 'tool_result_message') {
        if (m.result !== undefined) return safeStringify(m.result);
        if (typeof m.content === 'string') return m.content;
        if (m.content !== undefined && m.content !== null) return safeStringify(m.content);
        return '';
    }
    if (typeof m.content === 'string' && m.content.length > 0) return m.content;
    if (Array.isArray(m.parts)) {
        /** @type {string[]} */
        const out = [];
        for (const rawPart of m.parts) {
            if (typeof rawPart === 'string') {
                if (rawPart) out.push(rawPart);
                continue;
            }
            if (!rawPart || typeof rawPart !== 'object') continue;
            const part = /** @type {Record<string, unknown>} */ (rawPart);
            if (typeof part.text === 'string' && part.text) out.push(part.text);
            if (part.functionCall && typeof part.functionCall === 'object') {
                const fc = /** @type {Record<string, unknown>} */ (part.functionCall);
                const name = typeof fc.name === 'string' && fc.name ? fc.name : '?';
                out.push(`[tool_call: ${name}]`);
            }
            if (part.functionResponse && typeof part.functionResponse === 'object') {
                const fr = /** @type {Record<string, unknown>} */ (part.functionResponse);
                const name = typeof fr.name === 'string' && fr.name ? fr.name : '?';
                const payload = fr.response !== undefined ? fr.response : fr.output;
                out.push(`[tool_result: ${name} -> ${safeStringify(payload ?? '')}]`);
            } else if (part.toolResult && typeof part.toolResult === 'object') {
                const tr = /** @type {Record<string, unknown>} */ (part.toolResult);
                const name = typeof tr.name === 'string' && tr.name ? tr.name : '?';
                const payload = tr.response !== undefined ? tr.response : (tr.output !== undefined ? tr.output : tr.content);
                out.push(`[tool_result: ${name} -> ${safeStringify(payload ?? '')}]`);
            }
        }
        return out.join(' ');
    }
    if (m.result !== undefined && m.content === undefined) return safeStringify(m.result);
    if (Array.isArray(m.content)) {
        /** @type {string[]} */
        const out = [];
        for (const rawBlock of m.content) {
            if (typeof rawBlock === 'string') {
                if (rawBlock) out.push(rawBlock);
                continue;
            }
            if (!rawBlock || typeof rawBlock !== 'object') continue;
            const block = /** @type {Record<string, unknown>} */ (rawBlock);
            if (block.type === 'tool_use') {
                const name = typeof block.name === 'string' && block.name ? block.name : '?';
                out.push(`[tool_use: ${name}]`);
            } else if (block.type === 'tool_result') {
                const raw = block.content;
                let body;
                if (typeof raw === 'string') {
                    body = raw;
                } else if (Array.isArray(raw)) {
                    const nested = raw
                        .map((entry) => {
                            if (typeof entry === 'string') return entry;
                            if (entry && typeof entry === 'object' && typeof (/** @type {Record<string, unknown>} */ (entry)).text === 'string') {
                                return String((/** @type {Record<string, unknown>} */ (entry)).text);
                            }
                            return '';
                        })
                        .filter(Boolean)
                        .join(' ');
                    body = nested || safeStringify(raw);
                } else {
                    body = safeStringify(raw ?? '');
                }
                out.push(`[tool_result: ${body}]`);
            } else if (typeof block.text === 'string' && block.text) {
                out.push(block.text);
            }
        }
        return out.length > 0 ? out.join(' ') : safeStringify(m.content);
    }
    if (m.content !== undefined && m.content !== null) {
        return typeof m.content === 'string' ? m.content : safeStringify(m.content);
    }
    return '';
}

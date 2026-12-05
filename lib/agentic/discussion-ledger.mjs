// @ts-check

/**
 * @file Discussion ledger, context assembly, pruning, summarization, and verdict parsing helpers.
 * @version 0.12.0
 */
import { createUserMessage, createAssistantMessage } from '../messaging/messages.mjs';
import { extractAndParseJson } from '../support/json.mjs';
import { MemoryComponent } from './memory/component.mjs';
import { CONVERSATION_SUMMARY_PROMPT, getConversationSummarySchema } from '../core/prompts.mjs';
import { isSdkFallbackOutput, fallbackKind, EMPTY_FALLBACK_CAUSE, SCHEMA_FALLBACK_CAUSE } from './agentic-core.mjs';
import { foldContext } from './context-fold.mjs';
import { normalizeTransfer, renderTransfer } from './transfer.mjs';
import { normalizeHandoff, goalBlockForHandoff } from './agent-context.mjs';
import { truncateForPrompt } from '../support/utils.mjs';
import { isAbortError, ConfigurationError } from '../core/errors.mjs';
import { LIMITS } from '../core/limit-config.mjs';
import { EVENTS } from '../core/events.mjs';

/** @typedef {import('./discussion-session.mjs').DiscussionSession} DiscussionSession */
/** @typedef {import('./discussion-session.mjs').DiscussionState} DiscussionState */
/** @typedef {import('./discussion-session.mjs').DiscussionAgent} DiscussionAgent */
/** @typedef {import('./discussion-session.mjs').LedgerEntry} LedgerEntry */
/** @typedef {import('./discussion-session.mjs').SummarizeOption} SummarizeOption */
/** @typedef {import('./discussion-session.mjs').TerminationOption} TerminationOption */
/** @typedef {import('./chat-session.mjs').ChatRow} ChatRow */
/** @typedef {import('./agent-context.mjs').AgentContext} AgentContext */
/** @typedef {import('../support/json.mjs').ParseResult} ParseResult */

/**
 * A substantive ledger entry is real content: not a pass/deferral, not empty,
 * not an SDK fallback, not an `[error: …]` record. Shared by judge's
 * empty-ledger guard and conclude's acceptance gate so the two can never
 * disagree about whether the discussion produced anything.
 * @param {LedgerEntry|undefined} entry
 * @returns {boolean}
 */
export function isSubstantiveEntry(entry) {
    if (!entry) return false;
    if (entry.pass === true) return false;
    const content = String(entry.content ?? '').trim();
    return content.length > 0 && !isSdkFallbackOutput({ text: entry.content }) && !content.startsWith('[error:');
}

/**
 * Index of the `}` that closes the `{` at `start`, or -1.
 * @param {{text: string, start: number}} arg0
 * @returns {number}
 */
export function closingBraceIndex({ text, start }) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === '"') inString = false;
        } else if (ch === '"') inString = true;
        else if (ch === '{') depth++;
        else if (ch === '}' && --depth === 0) return i;
    }
    return -1;
}

/**
 * E-6: every verdict-shaped object is read, never only the last one. Two that
 * disagree on `passed`, or a verdict that does not end the text, are malformed
 * and fail closed — a contribution's quoted verdict can never override the
 * judge's own.
 * @param {{content: unknown}} arg0
 * @returns {{success: boolean, data?: Record<string, unknown>}}
 */
export function extractVerdictJson({ content }) {
    const text = String(content ?? '');
    /** @type {Array<{parsed: {success: boolean, data: Record<string, unknown>}, data: Record<string, unknown>, end: number}>} */
    const found = [];
    for (let i = text.indexOf('{'); i !== -1;) {
        const end = closingBraceIndex({ text, start: i });
        const parsed = extractAndParseJson({ input: text.slice(i) });
        const data = parsed?.data;
        if (end !== -1 && parsed?.success && data && typeof data === 'object' && !Array.isArray(data)) {
            const record = /** @type {Record<string, unknown>} */ (data);
            if ('passed' in record || 'score' in record || 'revision' in record || 'reason' in record) {
                found.push({ parsed: { success: true, data: record }, data: record, end });
                i = text.indexOf('{', end + 1);
                continue;
            }
        }
        i = text.indexOf('{', i + 1);
    }
    // W2E-3: a verdict-shaped object with no `passed` (a score-only judgment)
    // is a different answer from one that says `passed`, so the two are a
    // conflict, and the chosen trailing verdict must say `passed` itself —
    // otherwise a quoted contribution decides the outcome.
    const passed = new Set(found.map((c) => ('passed' in c.data ? c.data.passed : undefined)));
    if (passed.size > 1) return { success: false };
    const last = found[found.length - 1];
    if (!last || typeof last.data.passed !== 'boolean') return { success: false };
    let trimmed = text.trim();
    if (trimmed.endsWith('```')) trimmed = trimmed.slice(0, -3).trimEnd();
    if (last.end !== trimmed.length - 1) return { success: false };
    return last.parsed;
}

/**
 * W4-5: the author a judge/aggregate turn is recorded under. A name an agent
 * already uses would make that agent replay the turn as its own — the same
 * collision `addAgent` refuses, reached through the per-call override instead.
 * @param {{name?: string|null, agents: Array<{name: string}>, fallback: string}} arg0
 * @returns {string}
 */
export function assertAuthorName({ name, agents, fallback }) {
    const author = name || fallback;
    if (agents.some((a) => a.name === author)) {
        throw new ConfigurationError({ message: `DiscussionSession: an agent named "${author}" already exists — the "${fallback}" turn would be read as its own. Pick another name.`, options: { option: 'name' } });
    }
    return author;
}

/**
 * W4-6: the stringify-path window. A per-call `tail` wins; then the transfer's
 * own window. An explicit non-positive tail means "no window" — the ledger path
 * maps it to the default row count, and that default must not window this path.
 * @param {{base: import('./transfer.mjs').TransferPolicy, raw: string|Record<string, unknown>|null|undefined, tail: number|null|undefined}} arg0
 * @returns {number|null}
 */
export function stringifyWindow({ base, raw, tail }) {
    if (Number.isFinite(tail)) return Number(tail) > 0 ? Math.floor(Number(tail)) : null;
    if (base.select !== 'tail') return null;
    const declared = raw && typeof raw === 'object' && Object.hasOwn(raw, 'tail') ? Number(raw.tail) : null;
    if (declared === null || !Number.isFinite(declared)) return base.tail;
    return declared > 0 ? Math.floor(declared) : null;
}

/**
 * Normalizes a termination condition (string token, token array, or predicate)
 * into a uniform `{ check(ledger) }` handle.
 * @param {{termination: TerminationOption}} arg0
 * @returns {{check: (ledger: Array<LedgerEntry>) => string|null}}
 */
export function normalizeTermination({ termination }) {
    if (termination == null) return { check: () => null };
    if (typeof termination === 'function') {
        return { check: (ledger) => (termination({ ledger }) ? 'termination condition met' : null) };
    }
    const tokens = (Array.isArray(termination) ? termination : [termination])
        .map((t) => String(t).trim()).filter(Boolean);
    return {
        check: (ledger) => {
            const last = ledger[ledger.length - 1];
            if (!last) return null;
            const text = String(last.content ?? '');
            const hit = tokens.find((tok) => tok && text.includes(tok));
            return hit ? `agent mentioned "${hit}"` : null;
        }
    };
}

/**
 * Builds the turn message array for an agent from the session's objective,
 * pruned summary/marker, ledger (via transfer or stringify path), and instruction.
 * @param {{session: DiscussionSession, state: DiscussionState, agent: DiscussionAgent, instruction?: string|null, tail?: number|null, summarize?: SummarizeOption, signal?: AbortSignal|null}} arg0
 * @returns {Promise<Array<ChatRow>>}
 */
export async function buildContext({ session, state, agent, instruction = null, tail = null, summarize = null, signal = null }) {
    /** @type {Array<ChatRow>} */
    const msgs = [];
    const handoff = normalizeHandoff({ handoff: agent.handoff ?? session._handoff });
    const goalBlock = goalBlockForHandoff({ ctx: session._agentContext, handoff });
    const provider = agent.provider ?? '';
    if (goalBlock) msgs.push(createUserMessage({ provider, content: goalBlock }));
    await state.summaryChain;
    if (handoff.context !== 'clean' && !state.ledgerView) {
        if (state.prunedSummary) {
            msgs.push(createUserMessage({ provider, content: `[Earlier discussion summary]: ${state.prunedSummary}` }));
        } else if (state.prunedCount > 0) {
            msgs.push(createUserMessage({ provider, content: `[Earlier discussion entries omitted]: ${state.prunedCount} entries pruned (ledger cap ${state.prunedCap}).` }));
        }
    }
    const ledger = handoff.context === 'clean' ? [] : (state.ledgerView ?? state.ledger);
    const rawTransfer = /** @type {string|Record<string, unknown>|null} */ (agent.transfer ?? session._transfer ?? null);
    const base = normalizeTransfer({ transfer: rawTransfer });
    if (base.mode === 'ledger') {
        msgs.push(...await renderLedgerTransfer({ session, state, agent, ledger, base, tail, summarize, signal }));
    } else {
        // E-7/W4-6: a stringify transfer's own window applies too; a non-positive
        // tail means no window, and an explicit markerLabel frames what it drops.
        // `compact` stays a ledger-renderer concern here: this path folds the
        // prefix only when the caller passes a `summarize`.
        const effectiveTail = stringifyWindow({ base, raw: rawTransfer, tail });
        const dropped = effectiveTail && ledger.length > effectiveTail ? ledger.length - effectiveTail : 0;
        const markerLabel = rawTransfer && typeof rawTransfer === 'object' && typeof rawTransfer.markerLabel === 'string' && rawTransfer.markerLabel
            ? rawTransfer.markerLabel
            : 'Earlier discussion entries omitted';
        let entries = ledger;
        if (dropped > 0) {
            const fold = await foldContext({
                rows: /** @type {Array<ChatRow>} */ (/** @type {unknown} */ (ledger)),
                cut: dropped,
                summarize: summarize
                    ? async (prefixRows) => (await summarizePrefix({ session, state, dropped: prefixRows.length, summarize, signal })) ?? ''
                    : null,
                wrapSummary: ({ summary }) => createUserMessage({ provider, content: `[Earlier discussion summary]: ${summary}` }),
                wrapMarker: ({ n, reason }) => createUserMessage({ provider, content: `[${markerLabel}]: ${n} entries (${reason}).` }),
            });
            if (fold.folded) msgs.push(fold.rows[0]);
            entries = /** @type {LedgerEntry[]} */ (/** @type {unknown} */ (fold.rows.slice(1)));
        }
        for (const entry of entries) {
            if (entry.pass === true) continue;
            if (entry.author === agent.name) {
                if (entry.content && String(entry.content).trim()) {
                    msgs.push(createAssistantMessage({ provider, content: entry.content, thoughtSignature: entry.thoughtSignature }));
                }
            } else {
                msgs.push(createUserMessage({ provider, content: `[${entry.author}]: ${entry.content}` }));
            }
        }
    }
    if (instruction) msgs.push(createUserMessage({ provider, content: instruction }));
    if (msgs.length === 0) msgs.push(createUserMessage({ provider, content: 'Begin.' }));
    return msgs;
}

/**
 * Ledger-mode context rows. Each ledger entry becomes one transfer unit
 * shaped for the target agent — own entries replay as assistant rows, peers
 * as `[author]: …` user rows — then the shared transfer primitive windows and
 * renders them. Passes and empty own entries contribute no row, so they are
 * dropped before windowing. A caller-supplied `summarize` (function | true |
 * {model}) is adapted to the renderer's row-based summarizer.
 * @param {{session: DiscussionSession, state: DiscussionState, agent: DiscussionAgent, ledger: Array<LedgerEntry>, base: import('./transfer.mjs').TransferPolicy, tail: number|null, summarize: SummarizeOption, signal?: AbortSignal|null}} arg0
 * @returns {Promise<Array<ChatRow>>}
 */
export async function renderLedgerTransfer({ session, state, agent, ledger, base, tail, summarize, signal = null }) {
    /** @type {import('./transfer.mjs').TransferPolicy} */
    const policy = { ...base, ...(tail ? { select: 'tail', tail } : {}) };
    /** @type {Array<import('./transfer.mjs').TransferUnit>} */
    const units = [];
    const provider = agent.provider ?? '';
    for (const entry of ledger) {
        if (entry.pass === true) continue;
        const own = entry.author === agent.name;
        if (own && !(entry.content && String(entry.content).trim())) continue;
        const content = own ? entry.content : `[${entry.author}]: ${entry.content}`;
        units.push({
            id: entry.author,
            output: content,
            provider,
            messages: [own
                ? createAssistantMessage({ provider, content: entry.content, thoughtSignature: entry.thoughtSignature })
                : createUserMessage({ provider, content })],
        });
    }
    const summarizeFn = summarize
        ? /** @param {Array<ChatRow>} rows */ async (rows) => (await doSummarize({
            session,
            state,
            text: rows.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n'),
            summarize,
            signal,
        })) ?? ''
        : null;
    const rendered = await renderTransfer({ units, transfer: policy, targetProvider: provider, summarize: summarizeFn });
    return rendered.rows;
}

/**
 * Summarizes the dropped prefix of the ledger incrementally using the session's
 * bounded summary cache.
 * @param {{session: DiscussionSession, state: DiscussionState, dropped: number, summarize: SummarizeOption, signal?: AbortSignal|null}} arg0
 * @returns {Promise<string|null>}
 */
export async function summarizePrefix({ session, state, dropped, summarize, signal = null }) {
    const boundary = state.ledger[dropped - 1];
    const prior = state.summaryCache.get(summarize);
    if (prior && prior.lastEntry === boundary) {
        state.summaryCache.delete(summarize);
        state.summaryCache.set(summarize, prior);
        return await prior.value;
    }
    const startIdx = prior ? state.ledger.indexOf(prior.lastEntry) + 1 : 0;
    const promise = (async () => {
        const priorText = prior ? await prior.value : null;
        const slice = state.ledger.slice(startIdx, dropped);
        if (slice.length === 0) return priorText;
        const delta = slice.map((e) => `[${e.author}]: ${e.content}`).join('\n');
        const text = priorText ? `${priorText}\n${delta}` : delta;
        return doSummarize({ session, state, text, summarize, signal });
    })();
    state.summaryCache.set(summarize, { lastEntry: boundary, value: promise });
    if (state.summaryCache.size > LIMITS.discussion_summary_cache_max) {
        const oldest = state.summaryCache.keys().next().value;
        if (oldest !== undefined) state.summaryCache.delete(oldest);
    }
    return await promise;
}

/**
 * Invokes a caller-supplied summarizer function or the structured LLM summary
 * call, returning null on non-abort failure.
 * @param {{session: DiscussionSession, state: DiscussionState, text: string, summarize: SummarizeOption, signal?: AbortSignal|null}} arg0
 * @returns {Promise<string|null>}
 */
export async function doSummarize({ session, state, text, summarize, signal = null }) {
    try {
        if (typeof summarize === 'function') return String((await summarize(text)) ?? '');
        const summarizeModel = summarize && typeof summarize === 'object' && 'model' in summarize && typeof summarize.model === 'string'
            ? summarize.model
            : null;
        const model = summarizeModel || state.agents[0]?.model || null;
        const { structuredLlmCall } = await import('./planning/planner-utils.mjs');
        const data = await structuredLlmCall({
            client: /** @type {import('./planning/planner-utils.mjs').StructuredClient} */ (session.client),
            model: model ?? undefined,
            systemMessage: CONVERSATION_SUMMARY_PROMPT,
            schema: getConversationSummarySchema(),
            schemaName: 'conversation_summary',
            prompt: text,
            maxAttempts: 1,
            sessionId: session._runCtx?.runId,
            signal: signal ?? undefined,
        });
        return typeof data?.summary === 'string' ? data.summary : '';
    } catch (err) {
        if (isAbortError({ err, signal })) throw err;
        return null;
    }
}

/**
 * Appends a single entry to the ledger and enforces the retention cap.
 * @param {{session: DiscussionSession, state: DiscussionState, entry: LedgerEntry}} arg0
 * @returns {void}
 */
export function appendLedgerEntry({ session, state, entry }) {
    state.ledger.push(entry);
    pruneLedger({ session, state });
}

/**
 * Evicts oldest ledger rows beyond `state.maxLedgerEntries`, emitting
 * `discussion:ledger_pruned` or enqueueing an incremental summary fold.
 * @param {{session: DiscussionSession, state: DiscussionState}} arg0
 * @returns {void}
 */
export function pruneLedger({ session, state }) {
    const max = state.maxLedgerEntries;
    if (state.ledger.length <= max) return;
    const dropped = state.ledger.length - max;
    const evicted = state.ledger.splice(0, dropped);
    state.prunedCount += dropped;
    state.prunedCap = max;
    state.summaryCache.clear();
    if (state.ledgerPruneMode === 'summarize' && state.ledgerSummarize !== false) {
        const prunedTotal = state.prunedCount;
        void enqueueSummary({ state, fn: () => foldEvicted({ session, state, evicted, cap: max, prunedTotal }) });
        return;
    }
    session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.LEDGER_PRUNED, payload: {
        dropped,
        prunedTotal: state.prunedCount,
        cap: max,
        summarized: false,
    } });
}

/**
 * Serializes summary fold jobs onto `state.summaryChain`.
 * @template T
 * @param {{state: DiscussionState, fn: () => Promise<T>}} arg0
 * @returns {Promise<T>}
 */
export function enqueueSummary({ state, fn }) {
    const run = state.summaryChain.then(fn, fn);
    state.summaryChain = run.then(() => undefined, () => undefined);
    return run;
}

/**
 * Folds evicted ledger entries into the retained rolling summary and emits
 * `discussion:ledger_pruned`.
 * @param {{session: DiscussionSession, state: DiscussionState, evicted: Array<LedgerEntry>, cap: number, prunedTotal: number, summarize?: SummarizeOption, signal?: AbortSignal|null}} arg0
 * @returns {Promise<{summarized: boolean, dropped: number, summary: string|null}>}
 */
export async function foldEvicted({ session, state, evicted, cap, prunedTotal, summarize = state.ledgerSummarize, signal = null }) {
    const delta = truncateForPrompt({ text: evicted.map((e) => `[${e.author}]: ${e.content}`).join('\n'), maxChars: LIMITS.discussion_summary_input_chars });
    const prior = state.prunedSummary;
    /** @type {string|null} */
    let summary = null;
    try {
        summary = await doSummarize({ session, state, text: prior ? `${prior}\n${delta}` : delta, summarize, signal });
    } catch (err) {
        if (isAbortError({ err, signal })) throw err;
        summary = null;
    }
    if (summary && String(summary).trim()) {
        summary = truncateForPrompt({ text: String(summary).trim(), maxChars: LIMITS.discussion_summary_chars });
        state.prunedSummary = summary;
    } else {
        summary = null;
    }
    session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.LEDGER_PRUNED, payload: {
        dropped: evicted.length,
        prunedTotal,
        cap,
        summarized: !!summary,
        ...(summary ? { summary } : {}),
    } });
    return { summarized: !!summary, dropped: evicted.length, summary: summary ?? state.prunedSummary };
}

/**
 * Stamps the current monotonic round id onto a ledger entry (`0` outside `discuss`).
 * @param {{state: DiscussionState, entry: LedgerEntry}} arg0
 * @returns {void}
 */
export function stampTurn({ state, entry }) {
    entry.turn = state.turn > 0 ? state.round : 0;
}

/**
 * Commits an entry to the ledger and emits agent pass/finish plus ledger entry events.
 * @param {{session: DiscussionSession, state: DiscussionState, entry: LedgerEntry}} arg0
 * @returns {LedgerEntry}
 */
export function commitEntry({ session, state, entry }) {
    stampTurn({ state, entry });
    appendLedgerEntry({ session, state, entry });
    const index = state.ledger.length - 1;
    if (entry.pass === true) {
        session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.AGENT_PASS, payload: { agent: entry.author, type: entry.type, turn: state.turn } });
    } else {
        session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.AGENT_FINISH, payload: { agent: entry.author, content: entry.content, type: entry.type, turn: state.turn } });
    }
    session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.LEDGER_ENTRY, payload: { author: entry.author, type: entry.type, index, turn: state.turn } });
    return entry;
}

/**
 * Appends an entry to the ledger and emits `discussion:ledger_entry` without
 * emitting `agent_finish`/`agent_pass`.
 * @param {{session: DiscussionSession, state: DiscussionState, entry: LedgerEntry}} arg0
 * @returns {LedgerEntry}
 */
export function pushEntry({ session, state, entry }) {
    stampTurn({ state, entry });
    appendLedgerEntry({ session, state, entry });
    const index = state.ledger.length - 1;
    session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.LEDGER_ENTRY, payload: { author: entry.author, type: entry.type, index, turn: state.turn } });
    return entry;
}

/**
 * Maps an SDK fallback output string to a human-readable error cause.
 * @param {{content: string}} arg0
 * @returns {string}
 */
export function fallbackCause({ content }) {
    const kind = fallbackKind({ text: content });
    if (kind === 'schema') return SCHEMA_FALLBACK_CAUSE;
    return kind === 'empty' ? EMPTY_FALLBACK_CAUSE : 'iteration limit reached';
}

/**
 * Records a non-abort agent error on the ledger (unless deferred) and emits
 * `discussion:agent_error`.
 * @param {{session: DiscussionSession, state: DiscussionState, name: string, type: string, err: unknown, signal?: AbortSignal|null, deferred?: boolean}} arg0
 * @returns {LedgerEntry}
 */
export function recordAgentError({ session, state, name, type, err, signal, deferred = false }) {
    if (isAbortError({ err, signal })) throw err;
    const message = err instanceof Error ? err.message : String(/** @type {{message?: unknown}|null} */ (err && typeof err === 'object' ? err : null)?.message ?? err);
    session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.AGENT_ERROR, payload: { agent: name, type, error: message, turn: state.turn } });
    /** @type {LedgerEntry} */
    const entry = { author: name, content: `[error: ${message}]`, type, thoughtSignature: null };
    return deferred ? entry : commitEntry({ session, state, entry });
}

/**
 * Public seeding seam for restoring rows into the ledger without pruning.
 * @param {{state: DiscussionState, entries: Array<LedgerEntry>}} arg0
 * @returns {number}
 */
export function appendLedger({ state, entries }) {
    if (!Array.isArray(entries)) {
        throw new ConfigurationError({ message: 'appendLedger: entries must be an array.', options: { option: 'entries' } });
    }
    entries.forEach((entry, i) => {
        if (!entry || typeof entry !== 'object' || typeof entry.author !== 'string' || typeof entry.content !== 'string' || !('thoughtSignature' in entry)) {
            throw new ConfigurationError({ message: `appendLedger: entry ${i} must be { author: string, content: string, thoughtSignature } .`, options: { option: 'entries' } });
        }
    });
    const seedMax = LIMITS.discussion_ledger_seed_max;
    if (state.ledger.length + entries.length > seedMax) {
        throw new ConfigurationError({ message: `appendLedger: refusing to restore ${entries.length} row(s) onto a ledger of ${state.ledger.length}; the seed seam holds at most ${seedMax} rows.`, options: { option: 'entries' } });
    }
    let maxSeededTurn = state.round;
    for (const entry of entries) {
        const copy = { ...entry };
        state.ledger.push(copy);
        if (typeof copy.turn === 'number' && Number.isFinite(copy.turn) && copy.turn > maxSeededTurn) {
            maxSeededTurn = Math.floor(copy.turn);
        }
    }
    state.round = Math.max(state.round, maxSeededTurn);
    return entries.length;
}

/**
 * Folds the oldest ledger entries into a retained rolling summary on demand.
 * @param {{session: DiscussionSession, state: DiscussionState, summarize?: SummarizeOption, keep?: number, signal?: AbortSignal}} arg0
 * @returns {Promise<{summarized: boolean, dropped: number, summary: string|null}>}
 */
export async function summarizeLedger({ session, state, summarize = true, keep, signal }) {
    const cap = typeof keep === 'number' && Number.isFinite(keep) && keep >= 0
        ? Math.floor(keep)
        : state.maxLedgerEntries;
    if (!Number.isFinite(cap)) {
        return { summarized: false, dropped: 0, summary: state.prunedSummary };
    }
    const cut = state.ledger.length - cap;
    if (cut <= 0) {
        return { summarized: false, dropped: 0, summary: state.prunedSummary };
    }
    const evicted = state.ledger.splice(0, cut);
    state.prunedCount += evicted.length;
    state.prunedCap = cap;
    state.summaryCache.clear();
    return enqueueSummary({ state, fn: () => foldEvicted({ session, state, evicted, cap, prunedTotal: state.prunedCount, summarize, signal }) });
}

/**
 * Best-effort persistence of a substantive conclusion to the configured memory provider.
 * @param {{session: DiscussionSession, entry: LedgerEntry|null|undefined}} arg0
 * @returns {Promise<void>}
 */
export async function persistConclusion({ session, entry }) {
    if (!session._memoryProvider || !entry?.content) return;
    try {
        const memory = new MemoryComponent({ provider: session._memoryProvider });
        await memory.save({ args: { content: String(entry.content), category: 'discussion' } });
    } catch {
        return;
    }
}

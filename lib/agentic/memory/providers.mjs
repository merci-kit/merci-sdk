// @ts-check
/**
 * @file Memory providers + block renderers.
 * @version 0.12.0
 *
 * @description
 * The storage tier: MemoryProvider (base contract), LocalFileMemoryProvider
 * (JSON-file bank with an optional vector/embedding tier) and
 * CompositeMemoryProvider (fan-out across named banks). Also exports the two
 * renderers (formatFactBullets / buildMemoryBlock) shared by the manager and
 * the component engine.
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
    DEFAULT_MEMORY_FILE_PATH,
    DEFAULT_MEMORY_SQLITE_PATH,
    LOG_PREFIX_MEMORY,
    DEFAULT_MEMORY_CATEGORY,
    MEMORY_FACT_ID_PREFIX,
    DEFAULT_MEMORY_BANK_NAME,
    DEFAULT_MEMORY_BANK_DESC,
    COMPOSITE_MEMORY_BANK_NAME,
    COMPOSITE_MEMORY_BANK_DESC
} from '../../core/constants/index.mjs';
import { LIMITS } from '../../core/limit-config.mjs';
import { sdkLog, sdkWarn, truncateForPrompt, cosineSimilarity } from '../../support/utils.mjs';
import { ConfigurationError, MemoryError, isAbortError } from '../../core/errors.mjs';
import { COGNITIVE_MEMORY_PROMPTS, escapeUntrustedFence } from '../../core/prompts.mjs';
import { validateStrict } from '../../support/json.mjs';
import { readStoredJson, writeJsonAtomic, quarantineFile } from '../../support/fs-store.mjs';
import { withFileLock } from '../../support/file-lock.mjs';

const MEMORY_BANK_SCHEMA = {
    type: 'object',
    properties: {
        facts: { type: 'array' },
        lastSyncedTurnIndex: { type: 'number' },
        history: { type: 'array' }
    }
};

const MEMORY_BANK_VERSION = 1;

/**
 * One stored fact.
 * @typedef {Object} MemoryFact
 * @property {string} id
 * @property {string} content
 * @property {string} [category]
 * @property {number} [timestamp]
 * @property {Array<number>} [embedding]
 * @property {number} [dimension]
 * @property {string} [embeddingModel]
 * @property {string|null} [sessionKey]
 * @property {number} [score] - Ranking weight added by query().
 */

/**
 * Per-call store options a manager passes through.
 * @typedef {Object} MemoryStoreOptions
 * @property {string|null} [sessionKey]
 * @property {boolean} [deferSave] - Skip the per-call save; the caller writes once
 *   after a batch (a distill of N facts must not rewrite the bank N times).
 */

/**
 * A provider the composite fan-out drives. Structural: a duck-typed provider is
 * legal (the manager's contract is the five methods), and the persistence hooks
 * are whatever the provider does.
 * @typedef {Object} CompositeProvider
 * @property {string} name
 * @property {string} [description]
 * @property {Function} load
 * @property {Function} save
 * @property {Function} query
 * @property {Function} store
 * @property {Function} delete
 * @property {Function} clear
 * @property {Function} [getBankDescriptions]
 * @property {number} [lastSyncedTurnIndex]
 */

/**
 * Options accepted by `new LocalFileMemoryProvider(...)`.
 * @typedef {Object} LocalFileMemoryProviderOptions
 * @property {string} [filePath]
 * @property {string} [name]
 * @property {string} [description]
 * @property {Function|null} [embedder]
 * @property {string|null} [embeddingModel] - Optional model id stamped on embeddings so model drift triggers re-embedding.
 * @property {number} [embedRetryCooldownMs] - Base cooldown (ms) before retrying a transiently failed fact embedding.
 * @property {Function|null} [reranker] - Opt-in `({ text, facts }) => Promise<Array<MemoryFact>>`, reorders the top candidates only.
 */


/**
 * @param {{embedder: Function, text: string|Array<string>}} arg0
 * @returns {Promise<unknown>}
 */
async function safeEmbed({ embedder, text }) {
    try {
        return await embedder(text);
    } catch (err) {
        if (isAbortError({ err })) throw err;
        return null;
    }
}


/**
 * @param {{value: unknown}} arg0 -
 * @returns {string}
 */
export function escapePromptField({ value }) {
    return String(value ?? '').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
}


/**
 * Formats stored facts as single-line bullets for memory blocks and
 * distillation history. CR/LF and closing untrusted-fence tags in every
 * field are escaped.
 * @param {{facts: Array<MemoryFact>, bank?: string|null}} arg0 - [{ id, content, ... }].
 * @returns {string}
 */
export function formatFactBullets({ facts, bank = null }) {
    let block = '';
    for (const fact of facts) {
        const id = escapePromptField({ value: escapeUntrustedFence({ value: fact.id }) });
        const bankTag = bank ? ` [bank: ${escapePromptField({ value: escapeUntrustedFence({ value: bank }) })}]` : '';
        const content = escapePromptField({ value: escapeUntrustedFence({ value: fact.content }) });
        block += `* [id: ${id}]${bankTag} ${content}\n`;
    }
    return block;
}


/**
 * unsynced-turns lag warning + footer.
 * @param {{facts: Array<MemoryFact>, gap?: number, lastSync?: number, currentCount?: number}} arg0 -
 * @returns {string}
 */
export function buildMemoryBlock({ facts, gap = 0, lastSync = 0, currentCount = 0 }) {
    const prompts =  (COGNITIVE_MEMORY_PROMPTS);
    let block = prompts.MEMORY_BLOCK_HEADER + formatFactBullets({ facts });
    if (gap > 0) block += prompts.MEMORY_LAG_WARNING({ gap, lastSync, currentCount });
    block += prompts.MEMORY_BLOCK_FOOTER;
    return block;
}

const MANAGER_PROVIDER_METHODS = ['load', 'save', 'query', 'store', 'getBankDescriptions'];
export const ENGINE_PROVIDER_METHODS = ['query', 'store'];


/**
 * methods. `requiredMethods` defaults to the full MemoryManager contract.
 * @param {{provider: Object, owner: string, requiredMethods?: Array<string>}} arg0 -
 */
export function assertProvider({ provider, owner, requiredMethods = MANAGER_PROVIDER_METHODS }) {
    if (provider instanceof MemoryProvider) return;
    const candidate = /** @type {Record<string, unknown>} */ (provider);
    const missing = requiredMethods.filter(m => typeof candidate?.[m] !== 'function');
    if (missing.length > 0) {
        throw new ConfigurationError({ message: `${owner} requires a MemoryProvider or a duck-typed provider implementing: ${missing.join(', ')}.`, options: { option: 'provider' } });
    }
}


/**
 * Base memory provider contract. Subclasses override the persistence + query
 * behavior; the vector tier (`embed`) is optional and degrades to lexical/recency.
 */
export class MemoryProvider {
    /**
     * @param {Object} [options]
     * @param {string} [options.filePath] - JSON bank path.
     * @param {string} [options.name] - Bank name.
     * @param {string} [options.description]
     * @param {Function} [options.embedder] - Provider-level embedder.
     */
        constructor() {
        this.name = DEFAULT_MEMORY_BANK_NAME;
        this.description = DEFAULT_MEMORY_BANK_DESC;
    }

    
    /**
     * Human-readable bank roster (name: description lines).
     * @returns {string}
     */
        getBankDescriptions() {
        return `- "${this.name}": ${this.description}\n`;
    }

    
    /**
     * Loads the provider's facts from persistence.
     * @returns {Promise<void>}
     */
        async load() {}
    
    /**
     * Persists the current facts (throws on write failure).
     * @returns {Promise<void>}
     */
        async save() {}
    
    /**
     * @param {{text: string, limit?: number, embedder?: Function|null, sessionKey?: string|null}} arg0 -
     * @returns {Promise<Array<MemoryFact>>} facts, optionally with a `.score`.
     */
        async query({ text, limit = 5, embedder = null, sessionKey = null }) { return []; }
    
    /**
     * @param {{content: string, category?: string, targetBanks?: Array<string>, embedder?: Function|null, opts?: MemoryStoreOptions}} arg0 -
     * @returns {Promise<MemoryFact|null>} the stored fact, or null on failure.
     */
        async store({ content, category, targetBanks, embedder, opts }) { return null; }
    
    /**
     * @param {{id: string}} arg0 -
     * @returns {Promise<boolean>} whether anything was deleted.
     */
        async delete({ id }) { return false; }
    
    /**
     * Clears all facts.
     * @returns {Promise<void>}
     */
        async clear() {}
    
    /**
     * Embeds text (optional vector tier).
     * @param {string} text
     * @returns {Promise<Array<number>|null>}
     */
        async embed(text) { return null; }

    
    /** Legacy persisted sync checkpoint (0 when unset). */
        get lastSyncedTurnIndex() { return 0; }
    
    /** Legacy persisted sync checkpoint setter (no-op on the base class). */
        set lastSyncedTurnIndex(val) {}
}


/**
 * File-backed memory bank: one JSON file of facts with atomic saves. Query is
 * vector-first (optional embedder, cosine-ranked) then lexical token overlap,
 * then recency. Facts cap at LIMITS.memory_max_facts_per_bank (oldest evicted).
 * @extends {MemoryProvider}
 */
export class LocalFileMemoryProvider extends MemoryProvider {
    
    /**
      * @param {{options?: LocalFileMemoryProviderOptions}} arg0
     */
        constructor({ options = {} } = {}) {
        super();
        this.filePath = /** @type {string} */ (options.filePath || DEFAULT_MEMORY_FILE_PATH);
        this.name = /** @type {string} */ (options.name || DEFAULT_MEMORY_BANK_NAME);
        this.description = /** @type {string} */ (options.description || DEFAULT_MEMORY_BANK_DESC);
        
        /** @type {Array<MemoryFact>} */
                this.facts = [];
        this.embedder = /** @type {Function|null} */ (options.embedder || null);
        this.embeddingModel = typeof options.embeddingModel === 'string' && options.embeddingModel.trim() ? options.embeddingModel.trim() : null;
        this.reranker = typeof options.reranker === 'function' ? options.reranker : null;
        this._lastSyncedTurnIndex = 0;
        this._loaded = false;
        this._loadPromise = null;
        this._deletedIds = /** @type {Set<string>} */ (new Set());
        this._cleared = false;
        this.#saveChain = Promise.resolve();
        this._embedRetryCooldownMs = typeof options.embedRetryCooldownMs === 'number' && Number.isFinite(options.embedRetryCooldownMs) && options.embedRetryCooldownMs > 0
            ? options.embedRetryCooldownMs
            : null;
        /** @type {Map<string, {attempts: number, nextRetryAt: number}>} */
        this._embedRetry = new Map();
        /**
         * The bank's audit trail (B3): one bounded row per add / rewrite / forget,
         * with the value before and after and who did it. The artifact manifest
         * (`artifacts.mjs`) is the prior art for this shape.
         * @type {Array<{event: 'add'|'update'|'delete'|'clear'|'evict', id: string, old: string|null, new: string|null, actor: string|null, ts: number}>}
         */
        this._history = [];
    }

    #saveChain;

    /**
     * Resolves the active embedding model id from the call embedder or provider config.
     * @param {{embedder?: Function|null}} [arg0]
     * @returns {string|null}
     */
    #activeEmbeddingModel({ embedder = null } = {}) {
        const fromEmbedder = /** @type {{embeddingModel?: unknown}|null} */ (/** @type {unknown} */ (embedder))?.embeddingModel;
        if (typeof fromEmbedder === 'string' && fromEmbedder.trim()) return fromEmbedder.trim();
        return this.embeddingModel;
    }

    /**
     * Records one failed embedding attempt with bounded exponential cooldown.
     * @param {{id: string, now: number}} arg0
     */
    #recordEmbedFailure({ id, now }) {
        const prev = this._embedRetry.get(id);
        const attempts = (prev?.attempts ?? 0) + 1;
        const baseCooldown = this._embedRetryCooldownMs ?? LIMITS.circuit_cooldown_ms;
        const mult = 2 ** Math.min(attempts - 1, 4);
        this._embedRetry.set(id, { attempts, nextRetryAt: now + baseCooldown * mult });
    }

    
    /** Persisted sync checkpoint (turn index). */
        get lastSyncedTurnIndex() {
        return this._lastSyncedTurnIndex;
    }

    
    /** Persisted sync checkpoint setter. */
        set lastSyncedTurnIndex(val) {
        this._lastSyncedTurnIndex = val;
    }

    /**
     * The bank's audit trail, oldest first: what was added, rewritten or forgotten,
     * with the value on both sides and the session that did it.
     * @returns {Array<{event: string, id: string, old: string|null, new: string|null, actor: string|null, ts: number}>}
     */
        get history() {
        return this._history.map((row) => ({ ...row }));
    }

    /**
     * Appends one audit row, bounded to LIMITS.memory_max_history_rows.
     * @param {{event: 'add'|'update'|'delete'|'clear'|'evict', id: string, oldValue?: string|null, newValue?: string|null, actor?: string|null}} arg0
     */
        _appendHistory({ event, id, oldValue = null, newValue = null, actor = null }) {
        this._history.push({
            event,
            id,
            old: oldValue === null || oldValue === undefined ? null : String(oldValue),
            new: newValue === null || newValue === undefined ? null : String(newValue),
            actor: typeof actor === 'string' && actor.trim() ? actor : null,
            ts: Date.now(),
        });
        if (this._history.length > LIMITS.memory_max_history_rows) {
            this._history = this._history.slice(-LIMITS.memory_max_history_rows);
        }
    }

    
    /**
     * Loads facts + checkpoint from disk (idempotent; a missing file starts
     * fresh). A corrupt or version-mismatched bank is quarantined and the
     * provider starts empty.
     * @returns {Promise<void>}
     */
        async load() {
        if (this._loaded) return;
        if (this._loadPromise) return this._loadPromise;
        this._loadPromise = this._loadNow().finally(() => {
            this._loadPromise = null;
        });
        return this._loadPromise;
    }

    /** @returns {Promise<void>} */
    async _loadNow() {
        if (this._loaded) return;
        const read = await readStoredJson({ filePath: this.filePath, schema: MEMORY_BANK_SCHEMA, version: MEMORY_BANK_VERSION });
        if (read.status === 'missing') {
            this.facts = [];
            this._lastSyncedTurnIndex = 0;
            this._loaded = true;
            sdkLog({ prefix: LOG_PREFIX_MEMORY, args: [`No existing memory file found for bank '${this.name}'. Starting fresh at ${this.filePath}`] });
            return;
        }
        if (read.status === 'corrupt') {
            await this.#quarantine(read.kind === 'version'
                ? `has unsupported version ${read.reason}`
                : `is corrupt (${read.reason})`);
            this.facts = [];
            this._lastSyncedTurnIndex = 0;
            this._loaded = true;
            return;
        }
        const data = /** @type {Record<string, unknown>} */ (read.value ?? {});
        this._history = Array.isArray(data.history) ? data.history.slice(-LIMITS.memory_max_history_rows) : [];
        this._deletedIds = new Set(this._readTombstones({ data }));
        this.facts = (/** @type {Array<MemoryFact>} */ (Array.isArray(data.facts) ? data.facts : []))
            .filter(f => !(f && f.id !== undefined && this._deletedIds.has(f.id)));
        this._lastSyncedTurnIndex = typeof data.lastSyncedTurnIndex === 'number' ? data.lastSyncedTurnIndex : 0;
        this._loaded = true;
        sdkLog({ prefix: LOG_PREFIX_MEMORY, args: [`Loaded ${this.facts.length} facts from bank '${this.name}' (${this.filePath})`] });
    }

    
    /**
     * Moves a corrupt bank aside and warns. Quarantine failure is logged, not
     * thrown: the caller still starts empty rather than failing the memory tier.
     * @param {string} reason
     * @returns {Promise<void>}
     */
        async #quarantine(reason) {
        await quarantineFile({ filePath: this.filePath, reason, onQuarantine: ({ path, ok, error }) => {
            if (ok) {
                sdkWarn({ prefix: LOG_PREFIX_MEMORY, args: [`Memory bank '${this.filePath}' ${reason}; quarantined to '${path}' — starting empty.`] });
            } else {
                sdkWarn({ prefix: LOG_PREFIX_MEMORY, args: [`Memory bank '${this.filePath}' ${reason}; quarantine failed: ${error?.message} — starting empty.`] });
            }
        } });
    }

    
    /**
     * Deletion tombstones carried by a persisted bank payload.
     * @param {{data: Record<string, unknown>|null|undefined}} arg0
     * @returns {Array<string>}
     */
        _readTombstones({ data }) {
        return Array.isArray(data?.deletedIds) ? data.deletedIds.filter((id) => typeof id === 'string') : [];
    }

    
    /**
     * Most-recent tombstones, capped so a long-lived bank cannot grow without
     * bound.
     * ponytail: cap of LIMITS.memory_max_facts_per_bank; an evicted tombstone could
     * only be resurrected by a writer stale by that many deletions.
     * @returns {Array<string>}
     */
        _boundedTombstones() {
        return Array.from(this._deletedIds).slice(-LIMITS.memory_max_facts_per_bank);
    }

    /**
     * Merges a persisted bank payload from disk or SQLite into this provider's
     * in-memory facts, deletion tombstones, and audit trail. On `fact.id`
     * collision, keeps the newer `timestamp` and preserves any non-null
     * embedding so a stale writer never clobbers another writer's backfill.
     * @param {{diskData: Record<string, unknown>|null|undefined}} arg0
     * @returns {void}
     */
    _mergeDiskPayload({ diskData }) {
        if (!diskData || typeof diskData !== 'object' || !Array.isArray(diskData.facts)) return;
        for (const id of this._readTombstones({ data: diskData })) this._deletedIds.add(id);
        if (this._deletedIds.size > 0) {
            this.facts = this.facts.filter(f => !this._deletedIds.has(f.id));
        }
        /** @type {Map<string, number>} */
        const byId = new Map();
        for (let i = 0; i < this.facts.length; i++) byId.set(this.facts[i].id, i);
        for (const rawFact of /** @type {Array<MemoryFact>} */ (diskData.facts)) {
            if (!rawFact || rawFact.id === undefined || this._deletedIds.has(rawFact.id)) continue;
            const existingIdx = byId.get(rawFact.id);
            if (existingIdx === undefined) {
                byId.set(rawFact.id, this.facts.length);
                this.facts.push(rawFact);
                continue;
            }
            const local = this.facts[existingIdx];
            const diskTs = typeof rawFact.timestamp === 'number' ? rawFact.timestamp : 0;
            const localTs = typeof local.timestamp === 'number' ? local.timestamp : 0;
            const winner = diskTs > localTs ? { ...rawFact } : { ...local };
            const loser = diskTs > localTs ? local : rawFact;
            if (!Array.isArray(winner.embedding) && Array.isArray(loser.embedding)) {
                winner.embedding = loser.embedding;
                if (typeof loser.dimension === 'number') winner.dimension = loser.dimension;
                if (typeof loser.embeddingModel === 'string') winner.embeddingModel = loser.embeddingModel;
            }
            this.facts[existingIdx] = winner;
        }
        // Merge the other writer's audit rows into ours (oldest first, by ts
        // then insertion) so a concurrent writer's edit is not lost (B3/B5).
        const diskHistory = Array.isArray(diskData.history) ? diskData.history : [];
        if (diskHistory.length > 0) {
            const rowKey = (/** @type {{ts?: number, event?: string, id?: string, new?: string|null}} */ row) => `${row.ts}|${row.event}|${row.id}|${row.new ?? ''}`;
            const seen = new Set(this._history.map(rowKey));
            const merged = [...this._history, ...diskHistory.filter((row) => row && typeof row === 'object' && !seen.has(rowKey(row)))]
                .sort((a, b) => (a.ts || 0) - (b.ts || 0));
            this._history = merged.slice(-LIMITS.memory_max_history_rows);
        }
        if (this.facts.length > LIMITS.memory_max_facts_per_bank) {
            this.facts.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
            const evicted = this.facts.splice(LIMITS.memory_max_facts_per_bank);
            for (const gone of evicted) {
                this._appendHistory({
                    event: 'evict',
                    id: String(gone?.id ?? ''),
                    oldValue: typeof gone?.content === 'string' ? gone.content : null,
                });
            }
        }
    }

    
    /**
     * Persists facts + checkpoint atomically (tmp file + rename). Throws on
     * write failure — the manager only advances its checkpoint after success.
     * Saves are serialized per instance.
     * @returns {Promise<void>}
     */
        save() {
        const task = this.#saveChain.then(() => this._saveNow(), () => this._saveNow());
        this.#saveChain = task.then(() => {}, () => {});
        return task;
    }

    
    /**
     * Runs `fn` under the shared exclusive lock on the bank file. Two
     * providers on the same file would otherwise each read, merge and write
     * concurrently, and the slower writer's merge is lost (B5).
     * @template T
     * @param {() => Promise<T>} fn
     * @returns {Promise<T>}
     */
    async #runExclusive(fn) {
        return withFileLock({
            path: this.filePath,
            fn,
            timeoutMs: LIMITS.memory_lock_timeout_ms,
            retryMs: LIMITS.memory_lock_retry_ms,
            staleMs: LIMITS.memory_lock_stale_ms,
            label: `Memory bank '${this.filePath}'`,
            option: 'filePath'
        });
    }

    /**
     * @returns {Promise<void>}
     */
        async _saveNow() {
        await this.#runExclusive(() => this.#saveLocked());
    }

    /**
     * The read-merge-write of the bank. Runs under the file lock.
     * @returns {Promise<void>}
     */
        async #saveLocked() {
        if (!this._cleared) {
            const read = await readStoredJson({ filePath: this.filePath, schema: MEMORY_BANK_SCHEMA, version: MEMORY_BANK_VERSION });
            if (read.status === 'corrupt') {
                const reason = read.kind === 'version'
                    ? `has unsupported version ${read.reason}`
                    : `is corrupt (${read.reason})`;
                await this.#quarantine(reason);
                throw new MemoryError({
                    message: `Refusing to overwrite memory bank '${this.filePath}': file ${reason} (quarantined).`,
                    options: { layer: 'L2', context: { filePath: this.filePath } }
                });
            }
            if (read.status === 'ok' && read.value && typeof read.value === 'object') {
                this._mergeDiskPayload({ diskData: /** @type {Record<string, unknown>} */ (read.value) });
            }
        }
        /** @type {Record<string, unknown>} */
        const data = {
            version: MEMORY_BANK_VERSION,
            facts: this.facts,
            lastSyncedTurnIndex: this._lastSyncedTurnIndex
        };
        const tombstones = this._boundedTombstones();
        if (tombstones.length > 0) data.deletedIds = tombstones;
        if (this._history.length > 0) data.history = this._history.slice(-LIMITS.memory_max_history_rows);
        await writeJsonAtomic({ filePath: this.filePath, data });
        this._cleared = false;
        sdkLog({ prefix: LOG_PREFIX_MEMORY, args: [`Saved ${this.facts.length} facts to bank '${this.name}' (${this.filePath})`] });
    }

    
    /**
     * lexical token-overlap, then recency. Returns up to `limit` facts.
     * @param {{text: string, limit?: number, embedder?: Function|null, sessionKey?: string|null}} arg0 -
     * @returns {Promise<Array<MemoryFact>>} facts, each with a `.score` when ranked.
     */
        async query({ text, limit = LIMITS.memory_query_limit, embedder = null, sessionKey = null }) {
        await this.load();
        if (!this.facts || this.facts.length === 0) return [];
        if (limit <= 0) return [];

        const scopedFacts = (typeof sessionKey === 'string' && sessionKey.length > 0)
            ? this.facts.filter(f => f.sessionKey == null || f.sessionKey === sessionKey)
            : this.facts;
        if (scopedFacts.length === 0) return [];

        const useEmbedder = embedder || this.embedder;
        /** @type {Array<number>|null} */
        let qv = null;
        if (useEmbedder && text && typeof text === 'string') {
            await this._backfillEmbeddings({ embedder: useEmbedder });
            const rawQv = await safeEmbed({ embedder: useEmbedder, text });
            if (Array.isArray(rawQv) && rawQv.length > 0) {
                qv = rawQv;
                const expectedDim = rawQv.length;
                if (scopedFacts.some(f => Array.isArray(f.embedding) && f.embedding.length !== expectedDim)) {
                    await this._backfillEmbeddings({ embedder: useEmbedder, expectedDimension: expectedDim });
                }
            }
        }

        const scored = scopedFacts.map(fact => ({ fact, score: 0 }));

        if (qv) {
            const activeModel = this.#activeEmbeddingModel({ embedder: useEmbedder });
            for (const item of scored) {
                if (!Array.isArray(item.fact.embedding) || item.fact.embedding.length !== qv.length) continue;
                if (activeModel !== null && item.fact.embeddingModel !== activeModel) continue;
                const sim = cosineSimilarity({ a: item.fact.embedding, b: qv });
                if (sim > 0) item.score += sim;
            }
        }

        if (text && typeof text === 'string') {
            const queryTokens = text.toLowerCase().split(/\s+/).filter(t => t.length >= LIMITS.memory_query_min_token_length);
            if (queryTokens.length > 0) {
                for (const item of scored) {
                    const factText = String(item.fact.content || '').toLowerCase();
                    let overlap = 0;
                    for (const token of queryTokens) {
                        if (factText.includes(token)) overlap++;
                    }
                    if (overlap > 0) item.score += overlap / queryTokens.length;
                }
            }
        }

        const ranked = scored
            .filter(item => item.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, limit);
        let candidates = ranked;
        if (this.reranker && ranked.length > 1) {
            try {
                const reranked = await this.reranker({ text, facts: ranked.map(item => item.fact) });
                if (Array.isArray(reranked)) {
                    const byFact = new Map(ranked.map(item => [item.fact, item]));
                    /** @type {Array<{fact: MemoryFact, score: number}>} */
                    const kept = [];
                    for (const fact of reranked) {
                        const item = byFact.get(fact);
                        if (item && !kept.includes(item)) kept.push(item);
                    }
                    // A reranker may reorder, never add or drop: a partial list keeps the original.
                    if (kept.length === ranked.length) candidates = kept;
                }
            } catch (err) {
                if (isAbortError({ err })) throw err;
                // A failed reranker degrades to the original order; the query still answers.
            }
        }
        const results = candidates.map(item => ({ ...item.fact, score: item.score }));
        if (results.length > 0) return results;

        return [...scopedFacts]
            .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
            .slice(0, limit);
    }

    
    /**
     * timestamp), optionally embedding it, and persists the bank.
     * @param {{content: string, category?: string, targetBanks?: Array<string>, embedder?: Function|null, opts?: MemoryStoreOptions}} arg0 -
     *   facts dedupe only against the SAME session's facts. Direct callers keep
     *   the global content dedupe.
     * @returns {Promise<MemoryFact|null>} the stored/refreshed fact.
     */
        async store({ content, category = DEFAULT_MEMORY_CATEGORY, targetBanks = [], embedder = null, opts = {} }) {
        await this.load();
        if (!content || typeof content !== 'string') return null;

        const cleanContent = truncateForPrompt({ text: content.trim(), maxChars: LIMITS.memory_fact_max_chars });
        const sessionKey = typeof opts?.sessionKey === 'string' ? opts.sessionKey : null;
        const existing = this.facts.find(f =>
            String(f.content || '').trim().toLowerCase() === cleanContent.toLowerCase()
            && (sessionKey === null || f.sessionKey === sessionKey));
        if (existing) {
            existing.timestamp = Date.now();
            this._appendHistory({ event: 'update', id: String(existing.id), oldValue: existing.content, newValue: cleanContent, actor: sessionKey });
            if (!opts?.deferSave) await this.save();
            return existing;
        }

        /** @type {MemoryFact} */
        const fact = {
            id: `${MEMORY_FACT_ID_PREFIX}${this.name}_${randomUUID()}`,
            content: cleanContent,
            category: String(category ?? '').trim(),
            timestamp: Date.now()
        };
        if (sessionKey !== null) fact.sessionKey = sessionKey;
        const useEmbedder = embedder || this.embedder;
        if (useEmbedder) {
            const emb = await safeEmbed({ embedder: useEmbedder, text: cleanContent });
            if (Array.isArray(emb) && emb.length > 0) {
                fact.embedding = emb;
                fact.dimension = emb.length;
                const activeModel = this.#activeEmbeddingModel({ embedder: useEmbedder });
                if (activeModel !== null) fact.embeddingModel = activeModel;
            }
        }
        this.facts.push(fact);
        this._appendHistory({ event: 'add', id: String(fact.id), newValue: cleanContent, actor: sessionKey });
        if (this.facts.length > LIMITS.memory_max_facts_per_bank) {
            this.facts.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
            const evicted = this.facts.splice(LIMITS.memory_max_facts_per_bank);
            // An evicted fact is a fact the bank forgot; the trail says so (B3).
            for (const gone of evicted) {
                this._appendHistory({ event: 'evict', id: String(gone?.id ?? ''), oldValue: typeof gone?.content === 'string' ? gone.content : null, actor: sessionKey });
            }
        }
        if (!opts?.deferSave) await this.save();
        return fact;
    }

    
    /**
     * @param {{id: string, opts?: MemoryStoreOptions}} arg0 -
     * @returns {Promise<boolean>}
     */
        async delete({ id, opts = {} }) {
        await this.load();
        const initialLen = this.facts.length;
        const removed = this.facts.find(f => f.id === id);
        this.facts = this.facts.filter(f => f.id !== id);
        const changed = this.facts.length !== initialLen;
        if (changed) {
            this._deletedIds.add(id);
            this._embedRetry.delete(id);
            this._appendHistory({
                event: 'delete',
                id: String(id),
                oldValue: typeof removed?.content === 'string' ? removed.content : null,
                actor: typeof opts?.sessionKey === 'string' ? opts.sessionKey : null,
            });
            if (!opts?.deferSave) await this.save();
        }
        return changed;
    }

    
    /**
     * Empties the bank and resets the checkpoint.
     * @param {{opts?: {sessionKey?: string}}} [arg0] - `sessionKey` is recorded as the
     *   actor on the trail rows, like `delete`.
     * @returns {Promise<void>}
     */
        async clear({ opts = /** @type {{sessionKey?: string}} */ ({}) } = {}) {
        await this.load();
        const forgotten = this.facts.filter((f) => f && f.id !== undefined);
        for (const f of forgotten) {
            this._deletedIds.add(f.id);
            this._appendHistory({
                event: 'clear',
                id: String(f.id),
                oldValue: typeof f.content === 'string' ? f.content : null,
                actor: typeof opts?.sessionKey === 'string' ? opts.sessionKey : null,
            });
        }
        // A clear larger than the trail bound would lose the tail of what it forgot;
        // one summary row (written last, so the cap keeps it) names the size.
        if (forgotten.length > LIMITS.memory_max_history_rows) {
            this._appendHistory({ event: 'clear', id: '*', newValue: `${forgotten.length} facts`, actor: typeof opts?.sessionKey === 'string' ? opts.sessionKey : null });
        }
        this.facts = [];
        this._embedRetry.clear();
        this._lastSyncedTurnIndex = 0;
        this._cleared = true;
        await this.save();
    }

    
    /**
     * Backfills missing or stale (dimension/model mismatch) embeddings with
     * per-item fallback for non-batch embedders and bounded retry cooldowns.
     * @param {{embedder?: Function|null, expectedDimension?: number|null}} [arg0]
     * @returns {Promise<void>}
     */
        async _backfillEmbeddings({ embedder = null, expectedDimension = null } = {}) {
        const useEmbedder = embedder || this.embedder;
        if (!useEmbedder) return;
        const activeModel = this.#activeEmbeddingModel({ embedder: useEmbedder });
        const now = Date.now();
        if (this._embedRetry.size > 0) {
            const liveIds = new Set(this.facts.map(f => f.id));
            for (const id of this._embedRetry.keys()) {
                if (!liveIds.has(id)) this._embedRetry.delete(id);
            }
        }
        const stale = this.facts.filter(f => {
            const retry = this._embedRetry.get(f.id);
            if (retry && now < retry.nextRetryAt) return false;
            if (!Array.isArray(f.embedding) || f.embedding.length === 0) return true;
            if (expectedDimension !== null && f.embedding.length !== expectedDimension) return true;
            if (activeModel !== null && f.embeddingModel !== activeModel) return true;
            return false;
        });
        if (stale.length === 0) return;
        let changed = false;
        const BATCH = LIMITS.memory_embed_batch;
        for (let i = 0; i < stale.length; i += BATCH) {
            const slice = stale.slice(i, i + BATCH);
            /** @type {Array<unknown>} */
            let embeddings;
            if (slice.length === 1) {
                embeddings = [await safeEmbed({ embedder: useEmbedder, text: slice[0].content })];
            } else {
                const batchResult = await safeEmbed({ embedder: useEmbedder, text: slice.map(f => f.content) });
                const isVectorBatch = Array.isArray(batchResult)
                    && batchResult.length === slice.length
                    && batchResult.every(e => e === null || Array.isArray(e));
                embeddings = isVectorBatch
                    ? batchResult
                    : await Promise.all(slice.map(f => safeEmbed({ embedder: useEmbedder, text: f.content })));
            }
            const stamp = Date.now();
            for (let j = 0; j < slice.length; j++) {
                const emb = embeddings[j];
                const validVector = Array.isArray(emb)
                    && emb.length > 0
                    && (expectedDimension === null || emb.length === expectedDimension);
                if (validVector) {
                    slice[j].embedding = emb;
                    slice[j].dimension = emb.length;
                    if (activeModel !== null) slice[j].embeddingModel = activeModel;
                    else delete slice[j].embeddingModel;
                    this._embedRetry.delete(slice[j].id);
                    changed = true;
                } else {
                    this.#recordEmbedFailure({ id: slice[j].id, now: stamp });
                }
            }
        }
        if (changed) {
            try {
                await this.save();
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                sdkLog({ prefix: LOG_PREFIX_MEMORY, args: [`Failed to persist backfilled embeddings for bank '${this.name}': ${message}`] });
            }
        }
    }
}


/**
 * SQLite-backed memory bank. Same fact/query/history contract as
 * `LocalFileMemoryProvider`; the bank is one row in a `memory_bank` table, so
 * a save is a single transaction and two processes cannot lose each other's
 * merge. `node:sqlite` is imported lazily, so a file-backed user never sees
 * its ExperimentalWarning.
 *
 * Requires Node ≥22.13 (`engines` enforces it).
 * @extends {LocalFileMemoryProvider}
 */
export class SqliteMemoryProvider extends LocalFileMemoryProvider {
    /**
     * @param {{options?: LocalFileMemoryProviderOptions & {busyTimeoutMs?: number}}} arg0
     */
        constructor({ options = {} } = {}) {
        super({ options });
        this.filePath = /** @type {string} */ (options.filePath || DEFAULT_MEMORY_SQLITE_PATH);
        this.busyTimeoutMs = Number(options.busyTimeoutMs ?? LIMITS.memory_busy_timeout_ms);
        this._loaded = false;
        this._cleared = false;
        /** @type {import('node:sqlite').DatabaseSync|null} */
        this._db = null;
    }

    /** @type {Promise<import('node:sqlite').DatabaseSync>|null} */
    #openPromise = null;

    /** Opens the database once and creates the bank table. @returns {Promise<import('node:sqlite').DatabaseSync>} */
    async #open() {
        if (this._db) return this._db;
        if (this.#openPromise) return this.#openPromise;
        this.#openPromise = (async () => {
            if (this.filePath !== ':memory:') {
                mkdirSync(dirname(this.filePath), { recursive: true });
            }
            const { DatabaseSync } = await import('node:sqlite');
            const db = new DatabaseSync(this.filePath);
            db.exec('PRAGMA journal_mode = WAL;');
            db.exec(`PRAGMA busy_timeout = ${Number.isFinite(this.busyTimeoutMs) ? this.busyTimeoutMs : LIMITS.memory_busy_timeout_ms};`);
            db.exec('CREATE TABLE IF NOT EXISTS memory_bank (name TEXT PRIMARY KEY, version INTEGER NOT NULL, payload TEXT NOT NULL, updated_at INTEGER NOT NULL);');
            this._db = db;
            return db;
        })().finally(() => {
            this.#openPromise = null;
        });
        return this.#openPromise;
    }

    /** @returns {Promise<void>} */
    async _loadNow() {
        if (this._loaded) return;
        const db = await this.#open();
        const row = /** @type {{version?: number, payload?: string}|undefined} */ (db.prepare('SELECT version, payload FROM memory_bank WHERE name = ?').get(this.name));
        if (!row || typeof row.payload !== 'string') {
            this.facts = [];
            this._lastSyncedTurnIndex = 0;
            this._loaded = true;
            sdkLog({ prefix: LOG_PREFIX_MEMORY, args: [`No existing SQLite memory bank '${this.name}' at ${this.filePath}. Starting fresh.`] });
            return;
        }
        const parsed = validateStrict({ input: row.payload, schema: MEMORY_BANK_SCHEMA });
        if (!parsed.success || row.version !== MEMORY_BANK_VERSION) {
            sdkWarn({ prefix: LOG_PREFIX_MEMORY, args: [`SQLite memory bank '${this.name}' is corrupt or has version ${row.version}; dropping the row and starting empty.`] });
            db.prepare('DELETE FROM memory_bank WHERE name = ?').run(this.name);
            this.facts = [];
            this._lastSyncedTurnIndex = 0;
            this._loaded = true;
            return;
        }
        const data = /** @type {Record<string, unknown>} */ (parsed.data ?? {});
        this._history = Array.isArray(data.history) ? data.history.slice(-LIMITS.memory_max_history_rows) : [];
        this._deletedIds = new Set(this._readTombstones({ data }));
        this.facts = (/** @type {Array<MemoryFact>} */ (Array.isArray(data.facts) ? data.facts : []))
            .filter(f => !(f && f.id !== undefined && this._deletedIds.has(f.id)));
        this._lastSyncedTurnIndex = typeof data.lastSyncedTurnIndex === 'number' ? data.lastSyncedTurnIndex : 0;
        this._loaded = true;
        sdkLog({ prefix: LOG_PREFIX_MEMORY, args: [`Loaded ${this.facts.length} facts from SQLite bank '${this.name}' (${this.filePath})`] });
    }

    /**
     * Persists the bank in one transaction. The read-merge-write shares
     * `_mergeDiskPayload` with the file provider and honors `_cleared`.
     * @returns {Promise<void>}
     */
    async _saveNow() {
        const db = await this.#open();
        let inTx = false;
        try {
            db.exec('BEGIN IMMEDIATE');
            inTx = true;
            if (!this._cleared) {
                const row = /** @type {{version?: number, payload?: string}|undefined} */ (db.prepare('SELECT version, payload FROM memory_bank WHERE name = ?').get(this.name));
                if (row) {
                    if (row.version !== MEMORY_BANK_VERSION) {
                        throw new MemoryError({
                            message: `Refusing to overwrite SQLite memory bank '${this.name}': row has unsupported version ${row.version} (expected ${MEMORY_BANK_VERSION}).`,
                            options: { layer: 'L2', context: { filePath: this.filePath, name: this.name, version: row.version } },
                        });
                    }
                    const other = typeof row.payload === 'string'
                        ? validateStrict({ input: row.payload, schema: MEMORY_BANK_SCHEMA })
                        : { success: false, data: null };
                    if (!other.success || !other.data || typeof other.data !== 'object') {
                        throw new MemoryError({
                            message: `Refusing to overwrite SQLite memory bank '${this.name}': stored payload is corrupt.`,
                            options: { layer: 'L2', context: { filePath: this.filePath, name: this.name } },
                        });
                    }
                    this._mergeDiskPayload({ diskData: /** @type {Record<string, unknown>} */ (other.data) });
                }
            }
            const payload = JSON.stringify({
                version: MEMORY_BANK_VERSION,
                facts: this.facts,
                lastSyncedTurnIndex: this._lastSyncedTurnIndex,
                history: this._history.slice(-LIMITS.memory_max_history_rows),
                deletedIds: this._boundedTombstones(),
            });
            db.prepare('INSERT INTO memory_bank (name, version, payload, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET version = excluded.version, payload = excluded.payload, updated_at = excluded.updated_at')
                .run(this.name, MEMORY_BANK_VERSION, payload, Date.now());
            db.exec('COMMIT');
            inTx = false;
            this._cleared = false;
        } catch (err) {
            if (inTx) {
                try { db.exec('ROLLBACK'); } catch { /* preserve original error */ }
            }
            throw err;
        }
    }

    /** Closes the database handle (idempotent). */
        close() {
        this.#openPromise = null;
        if (this._db) {
            this._db.close();
            this._db = null;
        }
    }
}


/**
 * Fan-out memory provider across named banks. Queries merge + dedupe all
 * banks (score-ranked when any fact is scored, else recency); store routes to
 * `targetBanks` (defaulting to the default bank).
 * @extends {MemoryProvider}
 */
export class CompositeMemoryProvider extends MemoryProvider {
    
    /** @param {{providers?: Array<CompositeProvider>, defaultBankName?: string|null}} arg0 */
    constructor({ providers = [], defaultBankName = null } = {}) {
        super();
        this.providers = /** @type {Map<string, CompositeProvider>} */ (new Map());
        for (const p of providers) {
            this.providers.set(p.name, p);
        }
        this.defaultBankName = /** @type {string} */ (defaultBankName || (providers.length > 0 ? providers[0].name : DEFAULT_MEMORY_BANK_NAME));
        this.name = COMPOSITE_MEMORY_BANK_NAME;
        this.description = COMPOSITE_MEMORY_BANK_DESC;
    }

    
    /** The default bank's persisted sync checkpoint. */
        get lastSyncedTurnIndex() {
        const defaultProvider = this.providers.get(this.defaultBankName);
        return defaultProvider ? (defaultProvider.lastSyncedTurnIndex ?? 0) : 0;
    }

    
    /** Sets the default bank's persisted sync checkpoint. */
        set lastSyncedTurnIndex(val) {
        const defaultProvider = this.providers.get(this.defaultBankName);
        if (defaultProvider) defaultProvider.lastSyncedTurnIndex = val;
    }

    
    /**
     * Combined bank roster across all providers.
     * @returns {string}
     */
        getBankDescriptions() {
        let desc = '';
        for (const [name, p] of this.providers.entries()) {
            desc += `- "${name}": ${p.description ?? ''}\n`;
        }
        return desc;
    }

    
    /**
     * error when EVERY bank failed.
     * @param {{op: string, names: Array<string>, settled: Array<PromiseSettledResult<any>>, throwOnAll?: boolean}} arg0 -
     */
        #reportBankFailures({ op, names, settled, throwOnAll = false }) {
        let failures = 0;
        
        /** @type {unknown} */
                let firstError = null;
        settled.forEach((result, i) => {
            if (result.status !== 'rejected') return;
            failures++;
            if (firstError === null) firstError = result.reason;
            const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
            sdkWarn({ prefix: LOG_PREFIX_MEMORY, args: [`Memory bank '${names[i]}' ${op} failed: ${message}`] });
        });
        if (throwOnAll && failures === settled.length && failures > 0) throw firstError;
    }

    
    /**
     * Loads every bank, isolating per-bank failures.
     * @returns {Promise<void>}
     */
        async load() {
        const entries = Array.from(this.providers.entries());
        const settled = await Promise.allSettled(entries.map(([, p]) => p.load()));
        this.#reportBankFailures({ op: 'load', names: entries.map(([name]) => name), settled, throwOnAll: true });
    }

    
    /**
     * Saves every bank, isolating per-bank failures.
     * @returns {Promise<void>}
     */
        async save() {
        const entries = Array.from(this.providers.entries());
        const settled = await Promise.allSettled(entries.map(([, p]) => p.save()));
        this.#reportBankFailures({ op: 'save', names: entries.map(([name]) => name), settled, throwOnAll: true });
    }

    
    /**
     * the higher-scoring duplicate), then ranks by score (when any fact is
     * scored) or recency. A failing bank only warns.
     * @param {{text: string, limit?: number, embedder?: Function|null, sessionKey?: string|null}} arg0 -
     * @returns {Promise<Array<MemoryFact>>}
     */
        async query({ text, limit = LIMITS.memory_query_limit, embedder = null, sessionKey = null }) {
        const entries = Array.from(this.providers.entries());
        const settled = await Promise.allSettled(entries.map(([, p]) => p.query({ text, limit, embedder, sessionKey })));
        this.#reportBankFailures({ op: 'query', names: entries.map(([name]) => name), settled, throwOnAll: true });
        const flat = [];
        for (const result of settled) {
            if (result.status === 'fulfilled') flat.push(...(result.value || []));
        }

        const indexByContent = new Map();
        const deduped = [];
        for (const fact of flat) {
            const normalized = String(fact.content || '').toLowerCase().trim();
            const existingIdx = indexByContent.get(normalized);
            if (existingIdx === undefined) {
                indexByContent.set(normalized, deduped.length);
                deduped.push(fact);
            } else if ((fact.score || 0) > (deduped[existingIdx].score || 0)) {
                deduped[existingIdx] = fact;
            }
        }

        const hasScored = deduped.some(f => typeof f.score === 'number' && f.score > 0);
        if (hasScored) {
            return deduped.sort((a, b) => (b.score || 0) - (a.score || 0)).slice(0, limit);
        }
        return deduped.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0)).slice(0, limit);
    }

    
    /**
     * @param {{content: string, category?: string, targetBanks?: Array<string>, embedder?: Function|null, opts?: MemoryStoreOptions}} arg0 -
     * @returns {Promise<MemoryFact|null>} the first stored fact, or null.
     */
        async store({ content, category, targetBanks = [], embedder = null, opts = {} }) {
        let targets = Array.isArray(targetBanks) ? targetBanks : [targetBanks];
        if (targets.length === 0) targets = [this.defaultBankName];

        const storedFacts = [];
        let firstError = null;
        for (const t of targets) {
            let provider = this.providers.get(t);
            if (!provider) {
                sdkLog({ prefix: LOG_PREFIX_MEMORY, args: [`Warning: Target bank '${t}' not found. Routing to default.`] });
                provider = this.providers.get(this.defaultBankName);
            }
            if (!provider) continue;
            try {
                const fact = await provider.store({ content, category, targetBanks: [], embedder, opts });
                if (fact) storedFacts.push(fact);
            } catch (err) {
                if (firstError === null) firstError = err;
                const message = err instanceof Error ? err.message : String(err);
                sdkWarn({ prefix: LOG_PREFIX_MEMORY, args: [`Memory bank '${provider.name}' store failed: ${message}`] });
            }
        }
        if (storedFacts.length > 0) return storedFacts[0];
        if (firstError) throw firstError;
        return null;
    }

    
    /**
     * @param {{id: string, opts?: MemoryStoreOptions}} arg0 -
     * @returns {Promise<boolean>} whether anything was deleted.
     */
        async delete({ id, opts = {} }) {
        let deletedAny = false;
        let firstError = null;
        for (const [name, p] of this.providers.entries()) {
            try {
                if (await p.delete({ id, opts })) deletedAny = true;
            } catch (err) {
                if (firstError === null) firstError = err;
                const message = err instanceof Error ? err.message : String(err);
                sdkWarn({ prefix: LOG_PREFIX_MEMORY, args: [`Memory bank '${name}' delete failed: ${message}`] });
            }
        }
        if (!deletedAny && firstError) throw firstError;
        return deletedAny;
    }

    
    /**
     * Clears every bank, isolating per-bank failures.
     * @returns {Promise<void>}
     */
        async clear() {
        const entries = Array.from(this.providers.entries());
        const settled = await Promise.allSettled(entries.map(([, p]) => p.clear()));
        this.#reportBankFailures({ op: 'clear', names: entries.map(([name]) => name), settled, throwOnAll: true });
    }
}

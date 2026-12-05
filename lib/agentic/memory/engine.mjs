// @ts-check
/**
 * @file ProviderMemoryEngine — the memory component's engine.
 * @version 0.12.0
 *
 * @description
 * Adapts a MemoryProvider (query/store contract) to the component's load/save
 * tool calls: load renders relevant facts as a system block, save stores a
 * fact. Accepts any object exposing the provider contract, not just
 * MemoryProvider subclasses.
 */

import { DEFAULT_MEMORY_CATEGORY } from '../../core/constants/index.mjs';
import { assertProvider, buildMemoryBlock, ENGINE_PROVIDER_METHODS } from './providers.mjs';




/**
 * The provider contract the engine drives: recall for a query, persist a fact.
 * `MemoryProvider` is the built-in; a duck type with these methods fits (that is
 * exactly what `assertProvider` checks), so the type is structural.
 * @typedef {Object} EngineProvider
 * @property {(() => Promise<unknown>)} [load]
 * @property {(arg0: {text: string, limit?: number, embedder?: Function|null, sessionKey?: string|null}) => Promise<Array<import('./providers.mjs').MemoryFact>>} query
 * @property {(arg0: {content: string, category?: string, targetBanks?: Array<string>, embedder?: Function|null, opts?: Object}) => Promise<import('./providers.mjs').MemoryFact|null>} store
 */

/**
 * Memory engine over a single provider. `load` queries and renders a block;
 * `save` stores a fact (with an optional session-scoped embedder threaded
 * per-call so the shared provider is never mutated).
 */
export class ProviderMemoryEngine {
    /** @type {EngineProvider} */
    provider;
    /** @type {Function|null} */
    embedder;
    /** @type {string|(() => string|null|undefined)|null} */
    #sessionId;
    /** @type {'session'|'shared'} */
    #scope;

    /**
     * @param {{provider: EngineProvider, embedder?: Function|null, sessionId?: string|(() => string|null|undefined)|null, scope?: 'session'|'shared'}} arg0
     */
        constructor({ provider, embedder = null, sessionId = null, scope = 'session' }) {
        assertProvider({ provider, owner: 'ProviderMemoryEngine', requiredMethods: ENGINE_PROVIDER_METHODS });
        this.provider = provider;
        this.embedder = embedder;
        this.#sessionId = sessionId ?? null;
        this.#scope = scope === 'shared' ? 'shared' : 'session';
    }

    /**
     * Resolves the active session key for scoping (`null` when shared or unset).
     * @returns {string|null}
     */
    #resolveSessionKey() {
        if (this.#scope === 'shared') return null;
        const raw = typeof this.#sessionId === 'function' ? this.#sessionId() : this.#sessionId;
        return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
    }

    /**
     * system block (or null when nothing matches).
     * @param {{query: string, limit?: number, ctx?: Record<string, unknown>}} arg0 -
     * @returns {Promise<string|null>}
     */
        async load({ query, limit, ctx = {} }) {
        await ( (this.provider)).load?.();
        const facts = await ( (this.provider)).query({
            text: query || '',
            ...(limit !== undefined ? { limit } : {}),
            embedder: this.embedder,
            sessionKey: this.#resolveSessionKey(),
        });
        if (!facts || facts.length === 0) return null;
        return buildMemoryBlock({ facts });
    }

    /**
     * @param {{data?: string|Record<string, unknown>, content?: string, opts?: import('./providers.mjs').MemoryStoreOptions, ctx?: Record<string, unknown>}} arg0 -
     * @returns {Promise<{success: boolean, id?: string, error?: string}>}
     */
        async save({ data, content: directContent, opts, ctx = {} } = {}) {
        const record = data && typeof data === 'object' ? /** @type {Record<string, unknown>} */ (data) : null;
        const content = typeof data === 'string'
            ? data
            : (typeof record?.content === 'string' ? record.content : (typeof directContent === 'string' ? directContent : ''));
        if (!content) return { success: false, error: 'No content provided to store.' };
        const category = (typeof record?.category === 'string' && record.category) || DEFAULT_MEMORY_CATEGORY;
        const targetBanks = Array.isArray(record?.targetBanks) ? /** @type {Array<string>} */ (record.targetBanks) : [];
        const baseOpts = opts ?? (record?.opts && typeof record.opts === 'object' ? /** @type {import('./providers.mjs').MemoryStoreOptions} */ (record.opts) : undefined);
        const sessionKey = this.#resolveSessionKey();
        const storeOpts = (sessionKey !== null && baseOpts?.sessionKey === undefined)
            ? { ...baseOpts, sessionKey }
            : baseOpts;
        const fact = await ( (this.provider)).store({
            content,
            category,
            targetBanks,
            embedder: this.embedder,
            ...(storeOpts !== undefined ? { opts: storeOpts } : {}),
        });
        return { success: !!fact, id: fact?.id };
    }
}

// @ts-check
/**
 * @file Knowledge retrieval — seed, expand, rank.
 * @version 0.25.0
 *
 * @description
 * Turns a query into a *bounded* subgraph. Three seed channels (lexical,
 * optional vector, explicit ids) feed a traversal that expands structural
 * edges freely and semantic edges once, then a ranking that damps hubs.
 *
 * The hub damping is the point. A `document` node is reachable from everything,
 * so an undamped score returns the map instead of the answer. The divisor is
 * logarithmic rather than `1/(1+degree)`: a literal reciprocal would make
 * degree dominate similarity and bury a legitimately central node.
 *
 * Nothing here calls a model. The embedder, when supplied, accepts either the
 * memory-style `(text)` seam `withMemory` binds or the client-style `({ input })`
 * seam.
 */

import { LIMITS } from '../../core/limit-config.mjs';
import { ConfigurationError, isAbortError } from '../../core/errors.mjs';
import { cosineSimilarity, sdkWarn } from '../../support/utils.mjs';
import { STRUCTURAL_RELATIONS, graphSha, isSemanticRel } from './model.mjs';

const STOPWORDS = new Set(('a an the this that these those it its they them their he she his her we us our you your and or but nor so yet for if then than as at by from in into of off on onto out over per to up upon via with within without under above below between among during before after since until while when where which who whom whose what how why whether not no only also such any all each every both either neither some more most other same own few many much several here there now thus hence therefore however moreover furthermore additionally finally firstly secondly lastly').split(' '));

/**
 * One ranked node with the score that placed it.
 * @typedef {Object} RankedNode
 * @property {import('./model.mjs').KnowledgeNode} node
 * @property {number} score
 * @property {number} similarity
 */

/**
 * @typedef {(arg: {graph: import('./model.mjs').KnowledgeGraph|null|undefined, nodes: import('./model.mjs').KnowledgeNode[], text: string, ids: string[], query: string[]}) => Map<string, number>} KnowledgeScorer
 */

/**
 * @typedef {(edge: import('./model.mjs').KnowledgeEdge) => boolean} KnowledgeEdgeFilter
 */

/**
 * Options for the BM25 lexical channel, `bm25GraphScores`, and `bm25Scorer`.
 * @typedef {Object} Bm25Options
 * @property {number} [k1] - term-frequency saturation (`>= 0`, default `1.2`)
 * @property {number} [b] - length normalisation in `[0, 1]` (default `0.75`)
 * @property {'none'|'fold'} [normalize] - diacritic folding mode (default `'none'`)
 * @property {number} [ngrams] - maximum n-gram width (`>= 1` integer, default `1`)
 * @property {ReadonlyArray<string>} [fields] - node fields included in the haystack
 * @property {boolean} [phrasesOnly] - when `ngrams > 1`, keep only the widest multi-word n-grams
 */

/** Fields a node contributes to the lexical haystack, in matching order. */
export const HAYSTACK_FIELDS = Object.freeze(['label', 'text', 'terms', 'tags']);

/**
 * @typedef {Object} Bm25CorpusStats
 * @property {Map<string, Map<string, number>>} postings
 * @property {Map<string, number>} lengths
 * @property {number} documents
 * @property {number} average
 */

/**
 * Cached per-graph retrieval index, verified against `graphSha`.
 * `postings` carries the term frequency, so BM25 needs no second pass over the
 * text; `df` is `postings.get(token).size` and `documents`/`average` close the
 * BM25 parameter set. Non-default tokenisations live in `variants` and drop
 * automatically when `graphSha` changes.
 * @typedef {Object} GraphQueryIndex
 * @property {string} sha
 * @property {Map<string, import('./model.mjs').KnowledgeNode>} byId
 * @property {Map<string, Map<string, number>>} postings
 * @property {Map<string, number>} lengths
 * @property {number} documents
 * @property {number} average
 * @property {Map<string, number>} indegree
 * @property {Map<string, Bm25CorpusStats>} variants
 */

/** @type {WeakMap<object, GraphQueryIndex>} */
const QUERY_INDEX_CACHE = new WeakMap();

/**
 * Validates and resolves BM25 knobs once so `bm25GraphScores`, `bm25Scorer`,
 * `seedNodes` and `KnowledgeComponent` enforce one fail-closed contract.
 * @param {{options?: Bm25Options|null}} [arg0] -
 * @returns {{k1: number, b: number, normalize: 'none'|'fold', ngrams: number, fields: ReadonlyArray<string>, phrasesOnly: boolean}}
 */
export function normalizeBm25Options({ options = null } = {}) {
    if (options !== null && options !== undefined && (typeof options !== 'object' || Array.isArray(options))) {
        throw new ConfigurationError({ message: 'Knowledge bm25 options must be a plain object.', options: { option: 'bm25' } });
    }
    const raw = options ?? {};
    const k1 = raw.k1 ?? 1.2;
    const b = raw.b ?? 0.75;
    const normalize = raw.normalize ?? 'none';
    const ngrams = raw.ngrams ?? 1;
    const fields = raw.fields ?? HAYSTACK_FIELDS;
    const phrasesOnly = raw.phrasesOnly === true;
    if (typeof k1 !== 'number' || !Number.isFinite(k1) || k1 < 0) {
        throw new ConfigurationError({ message: `Invalid BM25 k1 '${String(k1)}': expected a finite number >= 0.`, options: { option: 'bm25' } });
    }
    if (typeof b !== 'number' || !Number.isFinite(b) || b < 0 || b > 1) {
        throw new ConfigurationError({ message: `Invalid BM25 b '${String(b)}': expected a finite number in [0, 1].`, options: { option: 'bm25' } });
    }
    if (normalize !== 'none' && normalize !== 'fold') {
        throw new ConfigurationError({ message: `Unknown BM25 normalize mode '${String(normalize)}'.`, options: { option: 'bm25' } });
    }
    if (typeof ngrams !== 'number' || !Number.isInteger(ngrams) || ngrams < 1) {
        throw new ConfigurationError({ message: `Invalid BM25 ngrams '${String(ngrams)}': expected an integer >= 1.`, options: { option: 'bm25' } });
    }
    if (!Array.isArray(fields) || fields.some((field) => typeof field !== 'string' || field.length === 0)) {
        throw new ConfigurationError({ message: 'Invalid BM25 fields: expected an array of non-empty field names.', options: { option: 'bm25' } });
    }
    return { k1, b, normalize, ngrams, fields, phrasesOnly };
}

/**
 * Whether a node is retired (`status: 'deprecated'` or carries a non-empty `supersededBy`).
 * @param {{node?: import('./model.mjs').KnowledgeNode|null}} arg0 -
 * @returns {boolean}
 */
export function isRetiredNode({ node }) {
    return node?.status === 'deprecated'
        || (typeof node?.supersededBy === 'string' && node.supersededBy.trim().length > 0);
}

/**
 * The scalar values inside a record's open `fields`, whatever they are called.
 * @param {{value: unknown}} arg0 -
 * @returns {Array<string>}
 */
function leafValues({ value }) {
    if (value === null || value === undefined) return [];
    return typeof value === 'object' ? Object.values(value).flatMap((entry) => leafValues({ value: entry })) : [String(value)];
}

/**
 * The text a node is searched by. One helper so the index and the scorer cannot
 * disagree about which fields count.
 * @param {{node?: import('./model.mjs').KnowledgeNode|null, fields?: ReadonlyArray<string>}} [arg0] -
 * @returns {string}
 */
export function haystackOf({ node = null, fields = HAYSTACK_FIELDS } = {}) {
    if (!node || !Array.isArray(fields)) return '';
    /** @type {Array<string>} */
    const parts = [];
    for (const field of fields) {
        const value = node?.[/** @type {keyof import('./model.mjs').KnowledgeNode} */ (field)];
        if (Array.isArray(value)) parts.push(value.join(' '));
        else if (typeof value === 'string') parts.push(value);
        // What a record says is its field values, so they are searched as its text.
        if (field === 'text' && node.fields) parts.push(leafValues({ value: node.fields }).join(' '));
    }
    return parts.join(' ');
}

/**
 * Inverted index with term frequencies: token -> node id -> tf, plus each node's
 * filtered token count. This is the whole BM25 corpus state; `df` is the size of
 * a token's bucket.
 * @param {{nodes?: Array<import('./model.mjs').KnowledgeNode>, normalize?: 'none'|'fold', ngrams?: number, fields?: ReadonlyArray<string>}} [arg0] -
 * @returns {Bm25CorpusStats}
 */
function bm25IndexOf({ nodes = [], normalize = 'none', ngrams = 1, fields = HAYSTACK_FIELDS } = {}) {
    /** @type {Map<string, Map<string, number>>} */
    const postings = new Map();
    /** @type {Map<string, number>} */
    const lengths = new Map();
    let total = 0;
    for (const node of nodes) {
        const tokens = tokensOf({ text: haystackOf({ node, fields }), normalize, ngrams });
        lengths.set(node.id, tokens.length);
        total += tokens.length;
        /** @type {Map<string, number>} */
        const counts = new Map();
        for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
        for (const [token, tf] of counts) {
            let ids = postings.get(token);
            if (!ids) {
                ids = new Map();
                postings.set(token, ids);
            }
            ids.set(node.id, tf);
        }
    }
    const documents = nodes.length;
    return { postings, lengths, documents, average: documents > 0 ? total / documents : 1 };
}

/**
 * Returns the cached inverted index (token -> node id -> tf), node map, token
 * lengths and inbound degree map for `graph`, rebuilding automatically if
 * `graph` was mutated in place.
 * @param {{graph?: import('./model.mjs').KnowledgeGraph|null}} [arg0] -
 * @returns {GraphQueryIndex}
 */
export function queryIndexOf({ graph = null } = {}) {
    const sha = graph ? graphSha({ graph }) : '';
    if (graph && typeof graph === 'object') {
        const cached = QUERY_INDEX_CACHE.get(graph);
        if (cached && cached.sha === sha) return cached;
    }
    /** @type {Map<string, import('./model.mjs').KnowledgeNode>} */
    const byId = new Map();
    for (const node of graph?.nodes ?? []) byId.set(node.id, node);
    const { postings, lengths, documents, average } = bm25IndexOf({ nodes: /** @type {Array<import('./model.mjs').KnowledgeNode>} */ (graph?.nodes ?? []) });
    /** @type {Map<string, number>} */
    const indegree = new Map();
    for (const edge of graph?.edges ?? []) indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
    const index = { sha, byId, postings, lengths, documents, average, indegree, variants: new Map() };
    if (graph && typeof graph === 'object') QUERY_INDEX_CACHE.set(graph, index);
    return index;
}

/**
 * @param {{text: string, normalize?: 'none'|'fold', ngrams?: number, stopwords?: ReadonlySet<string>}} arg0 -
 * @returns {Array<string>}
 */
export function tokensOf({ text, normalize = 'none', ngrams = 1, stopwords = STOPWORDS }) {
    const value = String(text ?? '')
        .replace(/[’']/g, "'");
    const folded = normalize === 'fold'
        ? value.normalize('NFD').replace(/\p{Diacritic}/gu, '')
        : value;
    const tokens = folded
        .toLowerCase()
        .split(/[^\p{L}\p{N}']+/u)
        .filter((token) => token.length > 1 && !stopwords.has(token));
    const size = Math.max(1, Number.isInteger(ngrams) ? ngrams : 1);
    if (size === 1) return tokens;
    const out = [...tokens];
    for (let width = 2; width <= size; width++) {
        for (let index = 0; index + width <= tokens.length; index++) {
            out.push(tokens.slice(index, index + width).join(' '));
        }
    }
    return out;
}

/**
 * BM25 scores aligned with `documents`. Strings use the default tokenizer;
 * callers that need folding or n-grams pass token arrays from `tokensOf`.
 * @param {{documents: Array<Array<string>|string>, query: Array<string>|string, k1?: number, b?: number}} arg0 -
 * @returns {number[]}
 */
export function bm25Scores({ documents = [], query, k1 = 1.2, b = 0.75 }) {
    const docs = documents.map((document) => Array.isArray(document) ? document : tokensOf({ text: document }));
    const terms = Array.isArray(query) ? query : tokensOf({ text: query });
    if (!docs.length || terms.length === 0) return docs.map(() => 0);
    const average = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length || 1;
    const df = new Map();
    for (const doc of docs) for (const term of new Set(doc)) df.set(term, (df.get(term) ?? 0) + 1);
    const total = docs.length;
    return docs.map((doc) => {
        const counts = new Map();
        for (const term of doc) counts.set(term, (counts.get(term) ?? 0) + 1);
        let score = 0;
        for (const term of terms) {
            const tf = counts.get(term) ?? 0;
            if (!tf) continue;
            const idf = Math.log(1 + (total - (df.get(term) ?? 0) + 0.5) / ((df.get(term) ?? 0) + 0.5));
            score += (idf * (tf * (k1 + 1))) / (tf + k1 * (1 - b + b * (doc.length / average)));
        }
        return score;
    });
}

/**
 * The BM25 corpus statistics for one tokenisation, stored on the cached
 * `GraphQueryIndex` so every variant drops automatically when `graphSha` changes.
 * @param {{graph: import('./model.mjs').KnowledgeGraph, index: GraphQueryIndex, normalize: 'none'|'fold', ngrams: number, fields: ReadonlyArray<string>}} arg0 -
 * @returns {Bm25CorpusStats}
 */
function bm25StatsFor({ graph, index, normalize, ngrams, fields }) {
    const isDefaultFields = fields === HAYSTACK_FIELDS
        || (fields.length === HAYSTACK_FIELDS.length && fields.every((field, idx) => field === HAYSTACK_FIELDS[idx]));
    if (normalize === 'none' && ngrams === 1 && isDefaultFields) return index;
    const key = JSON.stringify([normalize, ngrams, fields]);
    const cached = index.variants.get(key);
    if (cached) return cached;
    const stats = bm25IndexOf({ nodes: graph.nodes ?? [], normalize, ngrams, fields });
    // Keep per-snapshot variants bounded without adding a tunable limit.
    if (index.variants.size >= 16) {
        const oldest = index.variants.keys().next().value;
        if (oldest !== undefined) index.variants.delete(oldest);
    }
    index.variants.set(key, stats);
    return stats;
}

/**
 * Keeps only the widest multi-word n-grams present in `tokens`.
 * @param {{tokens: Array<string>}} arg0 -
 * @returns {Array<string>}
 */
function widestPhraseTerms({ tokens }) {
    const multi = tokens.filter((token) => token.includes(' '));
    if (multi.length === 0) return [];
    let widest = 0;
    for (const token of multi) {
        const spaces = token.split(' ').length - 1;
        if (spaces > widest) widest = spaces;
    }
    return multi.filter((token) => token.split(' ').length - 1 === widest);
}

/**
 * BM25 scores over a knowledge graph, one entry per matching node. Uses the
 * cached index (term frequencies included) when the caller keeps the default
 * tokenisation; folded n-grams or a custom field list cache on the same
 * `graphSha` index entry. Corpus statistics cover every node, retired ones
 * included; a retired node never *scores* unless `includeDeprecated` is set.
 *
 * `phrasesOnly` drops the shorter n-grams and keeps the widest ones that contain
 * a space, which is how a folded bigram or trigram query stays a phrase instead
 * of also matching its words separately.
 *
 * The score is the standard Lucene form, which is non-negative for every term:
 * a query made only of ubiquitous terms yields small positive scores rather
 * than zero, so it cannot silently lose every seed.
 * @param {{graph?: import('./model.mjs').KnowledgeGraph|null, text?: string, k1?: number, b?: number, normalize?: 'none'|'fold', ngrams?: number, fields?: ReadonlyArray<string>, includeDeprecated?: boolean, phrasesOnly?: boolean}} [arg0] -
 * @returns {Map<string, number>} node id -> score, only for nodes that matched a term
 */
export function bm25GraphScores({ graph = null, text = '', k1 = 1.2, b = 0.75, normalize = 'none', ngrams = 1, fields = HAYSTACK_FIELDS, includeDeprecated = false, phrasesOnly = false } = {}) {
    const opts = normalizeBm25Options({ options: { k1, b, normalize, ngrams, fields, phrasesOnly } });
    const tokens = tokensOf({ text, normalize: opts.normalize, ngrams: opts.ngrams });
    const terms = opts.phrasesOnly && opts.ngrams > 1 ? widestPhraseTerms({ tokens }) : tokens;
    if (!graph || terms.length === 0) return new Map();
    const index = queryIndexOf({ graph });
    const stats = bm25StatsFor({ graph, index, normalize: opts.normalize, ngrams: opts.ngrams, fields: opts.fields });
    const { postings, lengths, documents } = stats;
    const average = stats.average || 1;
    /** @type {Map<string, number>} */
    const scores = new Map();
    for (const term of terms) {
        const bucket = postings.get(term);
        if (!bucket || bucket.size === 0) continue;
        const df = bucket.size;
        const idf = Math.log(1 + (documents - df + 0.5) / (df + 0.5));
        for (const [id, tf] of bucket) {
            const node = index.byId.get(id);
            if (!node) continue;
            if (!includeDeprecated && isRetiredNode({ node })) continue;
            const length = lengths.get(id) ?? 0;
            const contribution = (idf * (tf * (opts.k1 + 1))) / (tf + opts.k1 * (1 - opts.b + opts.b * (length / average)));
            scores.set(id, (scores.get(id) ?? 0) + contribution);
        }
    }
    return scores;
}

/**
 * A `KnowledgeScorer` backed by `bm25GraphScores`: the shipped form of the
 * scorer closure `docs/MIGRATION.md` used to ask callers to write.
 *
 * `query` binds a fixed query string, for a scorer that seeds a *topic* when the
 * turn carries no text of its own (the text argument wins nothing then, because
 * there is none). Without it the scorer scores the caller's text. When
 * `includeDeprecated` is omitted, it follows whether the caller passed retired
 * nodes in `nodes`.
 * @param {{k1?: number, b?: number, normalize?: 'none'|'fold', ngrams?: number, fields?: ReadonlyArray<string>, includeDeprecated?: boolean, phrasesOnly?: boolean, query?: string|null}} [arg0] -
 * @returns {KnowledgeScorer}
 */
export function bm25Scorer({ k1 = 1.2, b = 0.75, normalize = 'none', ngrams = 1, fields = HAYSTACK_FIELDS, includeDeprecated = undefined, phrasesOnly = false, query = null } = {}) {
    const opts = normalizeBm25Options({ options: { k1, b, normalize, ngrams, fields, phrasesOnly } });
    const bound = typeof query === 'string' && query.trim().length > 0 ? query : null;
    return ({ graph, nodes, text }) => bm25GraphScores({
        graph,
        text: bound ?? text,
        ...opts,
        includeDeprecated: includeDeprecated ?? (Array.isArray(nodes) && nodes.some((node) => isRetiredNode({ node }))),
    });
}

/**
 * Overlap score in [0, 1]: how much of the query the node covers.
 * @param {{query: Array<string>, text: string}} arg0 -
 * @returns {number}
 */
export function lexicalScore({ query, text }) {
    if (query.length === 0) return 0;
    const have = new Set(tokensOf({ text }));
    if (have.size === 0) return 0;
    let hit = 0;
    for (const token of query) if (have.has(token)) hit++;
    return hit / query.length;
}

/**
 * @param {{node?: import('./model.mjs').KnowledgeNode|null}} arg0 -
 * @returns {number}
 */
export function salienceWeight({ node }) {
    switch (node?.salience) {
        case 'core': return 1;
        case 'scope': return 0.8;
        case 'support': return 0.5;
        case 'fluff': return 0.15;
        default: return 0.7;
    }
}

/**
 * @param {{node?: import('./model.mjs').KnowledgeNode|null}} arg0 -
 * @returns {number}
 */
export function confidenceWeight({ node }) {
    switch (node?.confidence) {
        case 'high': return 1;
        case 'low': return 0.5;
        case 'medium': return 0.8;
        default: return 0.8;
    }
}

/**
 * Evidence tier, keeping the corpus's hedging in the ranking.
 * @param {{node?: import('./model.mjs').KnowledgeNode|null}} arg0 -
 * @returns {number}
 */
export function tierWeight({ node }) {
    switch (node?.tier) {
        case 'F': return 1;
        case 'A': return 0.8;
        case 'R': return 0.6;
        case 'P': return 0.3;
        default: return 1;
    }
}

/**
 * @param {{indegree: number}} arg0 -
 * @returns {number}
 */
export function hubDivisor({ indegree }) {
    return 1 + Math.log(1 + Math.max(0, indegree));
}

/**
 * Ranks candidates by similarity, salience, confidence and tier, damped by
 * inbound degree unless the caller supplies an already-calibrated ranking.
 * @param {{graph?: import('./model.mjs').KnowledgeGraph|null, candidates?: import('./model.mjs').KnowledgeNode[], similarity?: Map<string, number>, limit?: number, hubDamping?: boolean, tiePriority?: ReadonlySet<string>|null}} arg0 -
 * @returns {Array<RankedNode>}
 */
export function rankNodes({ graph = null, candidates = [], similarity = new Map(), limit = LIMITS.knowledge_query_max_nodes, hubDamping = true, tiePriority = null } = {}) {
    const indegree = hubDamping && graph ? queryIndexOf({ graph }).indegree : new Map();
    const ranked = candidates.map((node) => {
        const sim = similarity.get(node.id) ?? 0;
        const divisor = hubDamping ? hubDivisor({ indegree: indegree.get(node.id) ?? 0 }) : 1;
        const score = (sim * salienceWeight({ node }) * confidenceWeight({ node }) * tierWeight({ node })) / divisor;
        return { node, score, similarity: sim };
    });
    ranked.sort((a, b) => (b.score - a.score)
        || Number(Boolean(tiePriority?.has(b.node.id))) - Number(Boolean(tiePriority?.has(a.node.id)))
        || String(a.node.id).localeCompare(String(b.node.id)));
    return ranked.slice(0, limit);
}

/**
 * Calls either the memory-style `(text) => number[]` contract or the
 * client-style `({ input }) => number[]` contract. Propagates `AbortError`
 * immediately and warns before degrading to lexical recall on unexpected failure.
 * @param {{embedder: Function, text: string}} arg0
 * @returns {Promise<Array<number>|null>}
 */
async function invokeEmbedder({ embedder, text }) {
    /** @type {unknown} */
    let firstError = null;
    try {
        const direct = await embedder(text);
        if (Array.isArray(direct) && direct.length > 0 && typeof direct[0] === 'number') return direct;
    } catch (err) {
        if (isAbortError({ err })) throw err;
        // Only retry with the `{ input }` contract when the string call failed
        // with a TypeError; transient HTTP/network failures must not trigger a
        // duplicate request with a different payload shape.
        if (!(err instanceof TypeError)) {
            const reason = err instanceof Error ? err.message : String(err);
            sdkWarn({ prefix: '[Knowledge]', args: [`Knowledge query embedder failed; degrading to lexical recall: ${reason}`] });
            return null;
        }
        firstError = err;
    }
    try {
        const wrapped = await embedder({ input: text });
        if (Array.isArray(wrapped) && wrapped.length > 0 && typeof wrapped[0] === 'number') return wrapped;
        if (firstError) {
            const reason = firstError instanceof Error ? firstError.message : String(firstError);
            sdkWarn({ prefix: '[Knowledge]', args: [`Knowledge query embedder failed; degrading to lexical recall: ${reason}`] });
        }
        return null;
    } catch (err) {
        if (isAbortError({ err })) throw err;
        const reason = err instanceof Error ? err.message : String(err);
        sdkWarn({ prefix: '[Knowledge]', args: [`Knowledge query embedder failed; degrading to lexical recall: ${reason}`] });
        return null;
    }
}

/**
 * Picks seed nodes from three channels. Explicit ids win; lexical runs on
 * label + text + terms; the embedder, when present, adds cosine similarity.
 * A caller scorer returns a Map<id, score>; its positive maximum is normalised
 * to 1 before fusion so BM25 or another scale cannot drown explicit-id hits.
 * `lexical` selects the built-in channel: `'overlap'` (default, today's
 * coverage ratio) or `'bm25'`, whose scores are also normalised by their
 * positive maximum so the channel keeps its `(0, 1]` range. `bm25` carries the
 * BM25 knobs and the tokenisation used by that channel.
 * @param {{graph?: import('./model.mjs').KnowledgeGraph|null, text?: string, ids?: Array<string>, embedder?: Function|null, limit?: number, scorer?: KnowledgeScorer|null, includeDeprecated?: boolean, lexical?: 'overlap'|'bm25', bm25?: Bm25Options|null}} arg0 -
 * @returns {Promise<{seeds: Array<string>, similarity: Map<string, number>, scoredIds: Array<string>}>}
 */
export async function seedNodes({ graph, text = '', ids = [], embedder = null, limit = 12, scorer = null, includeDeprecated = false, lexical = 'overlap', bm25 = null } = {}) {
    if (!['overlap', 'bm25'].includes(lexical)) throw new Error(`Unknown lexical scorer '${lexical}'.`);
    const bm25Options = lexical === 'bm25' ? normalizeBm25Options({ options: bm25 }) : null;
    const { byId, postings } = queryIndexOf({ graph });
    /** @type {Map<string, number>} */
    const similarity = new Map();
    /** @type {Array<string>} */
    const seeds = [];
    /** @param {string} id @returns {boolean} */
    const eligible = (id) => {
        const node = byId.get(id);
        return Boolean(node && (includeDeprecated || !isRetiredNode({ node })));
    };
    const add = (/** @type {{id: string, score: number}} */ { id, score }) => {
        if (!eligible(id)) return;
        similarity.set(id, Math.max(similarity.get(id) ?? 0, score));
        if (!seeds.includes(id)) seeds.push(id);
    };

    for (const id of ids) add({ id: String(id), score: 1 });

    const query = tokensOf({ text });
    if (lexical === 'bm25') {
        // Do not gate on unfolded `query`: NFD-decomposed folded text can produce
        // zero unfolded tokens while folding cleanly inside `bm25GraphScores`.
        if (String(text ?? '').trim().length > 0 && bm25Options) {
            const scored = bm25GraphScores({ graph, text, includeDeprecated, ...bm25Options });
            let maximum = 0;
            for (const [id, value] of scored) {
                if (eligible(id) && Number.isFinite(value) && value > maximum) maximum = value;
            }
            if (maximum > 0) {
                const ranked = [...scored]
                    .filter(([id, score]) => eligible(id) && Number.isFinite(score) && score > 0)
                    .map(([id, score]) => ({ id, score: score / maximum }))
                    .sort((a, b) => (b.score - a.score) || a.id.localeCompare(b.id));
                for (const hit of ranked.slice(0, limit)) add({ id: hit.id, score: hit.score });
            }
        }
    } else if (query.length > 0) {
        /** @type {Map<string, number>} */
        const hits = new Map();
        for (const token of query) {
            const matched = postings.get(token);
            if (!matched) continue;
            for (const id of matched.keys()) hits.set(id, (hits.get(id) ?? 0) + 1);
        }
        /** @type {Array<{id: string, score: number}>} */
        const lexical = [];
        for (const [id, count] of hits) {
            if (!eligible(id)) continue;
            lexical.push({ id, score: count / query.length });
        }
        lexical.sort((a, b) => (b.score - a.score) || a.id.localeCompare(b.id));
        for (const hit of lexical.slice(0, limit)) add({ id: hit.id, score: hit.score });
    }

    if (embedder && query.length > 0) {
        const vector = await invokeEmbedder({ embedder, text });
        if (vector) {
            for (const node of graph?.nodes ?? []) {
                if (!includeDeprecated && isRetiredNode({ node })) continue;
                if (!Array.isArray(node.embedding) || node.embedding.length !== vector.length) continue;
                const score = cosineSimilarity({ a: vector, b: node.embedding });
                if (score > 0) add({ id: node.id, score: Math.max(similarity.get(node.id) ?? 0, score) });
            }
        }
    }

    const scorerIds = new Set();
    const scoredIds = [];
    if (scorer) {
        const eligibleNodes = includeDeprecated
            ? (graph?.nodes ?? [])
            : (graph?.nodes ?? []).filter((node) => !isRetiredNode({ node }));
        const scored = await scorer({ graph, nodes: eligibleNodes, text, ids, query });
        if (!(scored instanceof Map)) throw new Error('A knowledge scorer must return a Map of node id to score.');
        let maximum = 0;
        for (const [id, value] of scored) {
            if (eligible(id) && Number.isFinite(value) && value > maximum) maximum = value;
        }
        for (const [id, value] of scored) {
            if (eligible(id) && Number.isFinite(value) && value > 0) {
                scorerIds.add(id);
                scoredIds.push(id);
                add({ id, score: value / maximum });
            }
        }
    }

    const uniqueSeeds = [...new Set(seeds)];
    const orderedSeeds = scorer
        ? uniqueSeeds.sort((left, right) => {
            const byScore = (similarity.get(right) ?? 0) - (similarity.get(left) ?? 0);
            return byScore || Number(scorerIds.has(right)) - Number(scorerIds.has(left));
        })
        : uniqueSeeds;
    return { seeds: orderedSeeds.slice(0, limit), similarity, scoredIds };
}

/**
 * Bounded BFS. Structural edges expand freely; a semantic edge is followed once
 * per node, so one judgement cannot pull in a whole neighbourhood. `edgeFilter`
 * must be a pure predicate; it runs before adjacency is built and again when
 * surviving edges are returned. Edge `weight` has no built-in meaning.
 * @param {{graph?: import('./model.mjs').KnowledgeGraph|null, seeds?: Array<string>, depth?: number, maxNodes?: number, depths?: Map<string, number>|null, edgeFilter?: KnowledgeEdgeFilter|null, direction?: 'both'|'outgoing'|'incoming', includeDeprecated?: boolean}} arg0 -
 * @returns {Array<string>}
 */
export function expandSubgraph({ graph = null, seeds = [], depth = LIMITS.knowledge_query_default_depth, maxNodes = LIMITS.knowledge_query_max_nodes, depths = null, edgeFilter = null, direction = 'both', includeDeprecated = false } = {}) {
    if (!['both', 'outgoing', 'incoming'].includes(direction)) throw new Error(`Unknown traversal direction '${direction}'.`);
    const maxDepth = Math.min(depth, LIMITS.knowledge_query_max_depth);
    const retiredIds = includeDeprecated
        ? null
        : new Set((graph?.nodes ?? []).filter((node) => isRetiredNode({ node })).map((node) => node.id));
    const adjacency = new Map();
    for (const edge of graph?.edges ?? []) {
        if (edgeFilter && !edgeFilter(edge)) continue;
        if (direction !== 'incoming') {
            if (!adjacency.has(edge.from)) adjacency.set(edge.from, []);
            adjacency.get(edge.from).push({ edge, other: edge.to });
        }
        if (direction !== 'outgoing') {
            if (!adjacency.has(edge.to)) adjacency.set(edge.to, []);
            adjacency.get(edge.to).push({ edge, other: edge.from });
        }
    }
    // The cap applies to the seeds too: a caller that passes more seeds than the
    // cap got more nodes than it asked for.
    const capped = [...new Set(seeds)]
        .filter((id) => !retiredIds?.has(id))
        .slice(0, Math.max(1, maxNodes));
    for (const id of capped) if (depths) depths.set(id, 0);
    const seen = new Set(capped);
    const semanticUsed = new Set();
    let frontier = [...capped];
    for (let level = 0; level < maxDepth && frontier.length > 0 && seen.size < maxNodes; level++) {
        const next = [];
        for (const current of frontier) {
            for (const { edge, other } of adjacency.get(current) ?? []) {
                if (seen.has(other) || retiredIds?.has(other)) continue;
                // A relation the data itself proves (`customer_id` → customer) is
                // structure, whatever the corpus calls it.
                const structural = STRUCTURAL_RELATIONS.includes(edge.rel) || (edge.origin === 'mechanical' && !isSemanticRel({ rel: edge.rel }));
                if (!structural) {
                    if (semanticUsed.has(current)) continue;
                    semanticUsed.add(current);
                }
                seen.add(other);
                if (depths) depths.set(other, level + 1);
                next.push(other);
                if (seen.size >= maxNodes) break;
            }
            if (seen.size >= maxNodes) break;
        }
        frontier = next;
    }
    return [...seen];
}

/**
 * The bounded neighbourhood of one node, for the explicit-id query form.
 * @param {{graph?: import('./model.mjs').KnowledgeGraph|null, id?: string, depth?: number, maxNodes?: number, edgeFilter?: KnowledgeEdgeFilter|null, direction?: 'both'|'outgoing'|'incoming', includeDeprecated?: boolean}} arg0 -
 * @returns {{node: import('./model.mjs').KnowledgeNode, nodes: import('./model.mjs').KnowledgeNode[], edges: Array<import('./model.mjs').KnowledgeEdge>}}
 */
export function queryGraph({ graph = null, id = '', depth = 1, maxNodes = LIMITS.knowledge_query_max_nodes, edgeFilter = null, direction = 'both', includeDeprecated = false } = {}) {
    if (!['both', 'outgoing', 'incoming'].includes(direction)) throw new Error(`Unknown traversal direction '${direction}'.`);
    const byId = new Map((graph?.nodes ?? []).map((node) => /** @type {[string, import('./model.mjs').KnowledgeNode]} */ ([node.id, node])));
    const node = byId.get(id);
    if (!node || (!includeDeprecated && isRetiredNode({ node }))) throw new Error(`Node not found: ${id}`);
    const maxDepth = Math.min(depth, LIMITS.knowledge_query_max_depth);
    const cap = Math.max(1, maxNodes);
    const seen = new Set([id]);
    let frontier = [id];
    /** @type {import('./model.mjs').KnowledgeEdge[]} */
    const edges = [];
    for (let level = 0; level < maxDepth && frontier.length > 0 && seen.size < cap; level++) {
        const next = [];
        for (const current of frontier) {
            for (const edge of graph?.edges ?? []) {
                if (edgeFilter && !edgeFilter(edge)) continue;
                let other = null;
                if (direction !== 'incoming' && edge.from === current) other = edge.to;
                if (direction !== 'outgoing' && edge.to === current) other = edge.from;
                if (other === null) continue;
                const otherNode = byId.get(other);
                if (!otherNode || (!includeDeprecated && isRetiredNode({ node: otherNode }))) continue;
                if (!edges.includes(edge)) edges.push(edge);
                if (seen.has(other)) continue;
                seen.add(other);
                next.push(other);
                if (seen.size >= cap) break;
            }
            if (seen.size >= cap) break;
        }
        frontier = next;
    }
    return { node, nodes: /** @type {import('./model.mjs').KnowledgeNode[]} */ ([...seen].map((nodeId) => byId.get(nodeId)).filter(Boolean)), edges: edges.filter((edge) => seen.has(edge.from) && seen.has(edge.to)) };
}

/**
 * The whole read path: seed → expand → rank. Returns the ranked nodes plus
 * every edge whose both ends survived.
 * @param {{graph?: import('./model.mjs').KnowledgeGraph|null, text?: string, ids?: Array<string>, embedder?: Function|null, depth?: number, limit?: number, scorer?: KnowledgeScorer|null, edgeFilter?: KnowledgeEdgeFilter|null, direction?: 'both'|'outgoing'|'incoming', hubDamping?: boolean, includeDeprecated?: boolean, lexical?: 'overlap'|'bm25', bm25?: Bm25Options|null}} arg0 -
 * @returns {Promise<{nodes: Array<RankedNode>, edges: import('./model.mjs').KnowledgeEdge[], seeds: Array<string>}>}
 */
export async function retrieveSubgraph({ graph, text = '', ids = [], embedder = null, depth, limit, scorer = null, edgeFilter = null, direction = 'both', hubDamping = true, includeDeprecated = false, lexical = 'overlap', bm25 = null } = {}) {
    const maxNodes = limit ?? LIMITS.knowledge_query_max_nodes;
    const { seeds, similarity, scoredIds } = await seedNodes({ graph, text, ids, embedder, scorer, includeDeprecated, lexical, bm25 });
    if (seeds.length === 0) return { nodes: [], edges: [], seeds: [] };
    const idSet = new Set(seeds);
    const cappedSeeds = seeds.filter((id) => idSet.has(id)).slice(0, maxNodes);
    /** @type {Map<string, number>} */
    const depths = new Map();
    const idsInScope = new Set(expandSubgraph({ graph, seeds: cappedSeeds, depth, maxNodes, depths, edgeFilter, direction, includeDeprecated }));
    // A node reached through structure inherits a decayed seed score. Without it
    // every expanded node scored 0 and the "ranking" was an id sort.
    const bestSeed = Math.max(0, ...cappedSeeds.map((id) => similarity.get(id) ?? 0));
    for (const id of idsInScope) {
        if (similarity.has(id)) continue;
        similarity.set(id, bestSeed * Math.pow(0.5, Math.max(1, depths.get(id) ?? 1)));
    }
    const candidates = (graph?.nodes ?? []).filter((node) => idsInScope.has(node.id) && (includeDeprecated || !isRetiredNode({ node })));
    const ranked = rankNodes({ graph, candidates, similarity, limit: maxNodes, hubDamping, tiePriority: new Set(scoredIds) });
    const keep = new Set(ranked.map((entry) => entry.node.id));
    const edges = (graph?.edges ?? []).filter((edge) => keep.has(edge.from) && keep.has(edge.to) && (!edgeFilter || edgeFilter(edge)));
    return { nodes: ranked, edges, seeds };
}

// @ts-check
/**
 * @file The knowledge capability component: ASG + wiki as one capability.
 * @version 0.25.0
 *
 * @description
 * A `LoadableComponent`, so it plugs into a session through the same
 * `withCapability` seam memory and todos use.
 *
 * Two deliberate choices:
 *   - the step block is **volatile** (the builder marks it so), because it is
 *     keyed on the last user turn and must not enter the cached prompt prefix;
 *   - the block is a *rendered subgraph*, never the graph. A 600-node graph
 *     pasted into a prompt is worse than a section map plus a query tool.
 *
 * `load` answers a query; `save` applies a validated patch. A model is called
 * only through what the caller supplied: a decision gate, for an agent-authored
 * non-structural edge and for shape questions under `ontology: 'auto'`, and
 * `extract`, for a document without text. See docs/KNOWLEDGE.md.
 */

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { writeJsonAtomic } from '../../support/fs-store.mjs';
import { deepFreeze } from '../../support/object.mjs';
import { ConfigurationError } from '../../core/errors.mjs';
import { CAPABILITY, CAPABILITY_REGISTRY, KNOWLEDGE_PATCH_TOOL_NAME, KNOWLEDGE_QUERY_TOOL_NAME } from '../../core/constants/capability.mjs';
import { LIMITS } from '../../core/limit-config.mjs';
import { LoadableComponent } from '../../core/loadable.mjs';
import { EVENTS } from '../../core/events.mjs';
import { GENERIC_PROFILE, KNOWLEDGE_SCHEMA, STRUCTURAL_RELATIONS, applyPatch, extendVocabulary, graphSha, mergeEntities, profileDefinitionOf, resolveProfile, temporalView, validateGraph } from './model.mjs';
import { appendKnowledgeLog, graphTextSize, readWikiSha, renderFencedPage, renderKnowledgeBlock, renderWiki } from './render.mjs';
import { lintGraph } from './lint.mjs';
import { withFileLock } from '../../support/file-lock.mjs';
import { adoptOntology, adoptedProfile, knowledgePaths, loadGraph, promotableRelations, saveGraph } from './store.mjs';
import { ontologySha } from './profile.mjs';
import { coverShape, evolveShape, mergeShapes, proposeExtension, proposeShape, refineShape, shapeFor, shapeWarnings } from './shape.mjs';
import { isRetiredNode, normalizeBm25Options, queryGraph, retrieveSubgraph } from './query.mjs';
import { documentInput, markdownFiles, mergeFragment, surfaceFragment, surfaceShape } from './adapters.mjs';
import { extractUnread, readDocuments } from './documents.mjs';
import { linkDocuments } from './link.mjs';

/**
 * The slice of a `DecisionGate` the knowledge layer reads: one yes/no call per
 * agent-authored semantic edge, and `choose` — when the gate has it — for the
 * shape questions a measurement leaves open under `ontology: 'auto'`.
 * @typedef {Object} KnowledgeGate
 * @property {import('./shape.mjs').ShapeGate['choose']} [choose]
 * @property {(arg0: {state: unknown, question: {question: string}}) => Promise<{verdict?: boolean|null, certainty?: number|null, escalated?: boolean|null, reason?: string|null}>} gate
 */

/**
 * The loose row shape this component inspects. Only these fields are read, so a
 * provider-specific row is structurally acceptable.
 * @typedef {Object} KnowledgeRowLike
 * @property {string} [role]
 * @property {string} [type]
 * @property {string|Array<{text?: string}>} [content]
 * @property {Array<{text?: string}>} [parts]
 * @property {unknown} [merciInjection]
 */

/**
 * The last non-injection user text in the row array.
 * @param {{messages: KnowledgeRowLike[]}} arg0 -
 * @returns {string}
 */
function lastUserText({ messages }) {
    for (let index = (messages ?? []).length - 1; index >= 0; index--) {
        const row = messages[index];
        if (!row) continue;
        if (row.role !== 'user' && row.type !== 'user_message') continue;
        if (row.merciInjection) continue;
        if (typeof row.content === 'string') return row.content;
        if (Array.isArray(row.parts)) return (/** @type {Array<{text?: string}>} */ (row.parts)).map((/** @type {{text?: string}} */ part) => part?.text ?? '').join(' ');
    }
    return '';
}

/**
 * Produces a path-safe single directory segment for session-scoped storage.
 * Safe identifiers stay readable; unsafe characters or traversal sequences
 * are sanitized and suffixed with a short hash to prevent collisions.
 * @param {{value: string}} arg0
 * @returns {string}
 */
function sanitizeSessionSegment({ value }) {
    const raw = value.trim();
    if (/^[a-zA-Z0-9_-]+$/.test(raw)) return raw;
    const clean = raw.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, LIMITS.workspace_key_prefix_chars) || 'session';
    const hash = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, LIMITS.session_hash_chars);
    return `${clean}-${hash}`;
}

/**
 * The knowledge capability.
 * @extends {LoadableComponent}
 */
export class KnowledgeComponent extends LoadableComponent {
    /**
     * @param {{dir?: string, scope?: 'session'|'shared', sessionId?: string|(() => string|null|undefined)|null, graph?: import('./model.mjs').KnowledgeGraph|null, profile?: string|object|null, preload?: boolean, embedder?: Function|null, gate?: KnowledgeGate|null, gatePolicy?: 'closed'|'open', ontology?: 'auto'|'adopted'|null, surfaces?: Array<string>, seed?: Record<string, unknown>|null, sources?: Record<string, string>|null, extract?: ((arg0: {path: string, name: string}) => Promise<string>)|null, view?: 'asg'|'wiki', access?: 'read-only'|'read-write', persist?: boolean, scorer?: import('./query.mjs').KnowledgeScorer|null, edgeFilter?: import('./query.mjs').KnowledgeEdgeFilter|null, direction?: 'both'|'outgoing'|'incoming', hubDamping?: boolean, lexical?: 'overlap'|'bm25', bm25?: import('./query.mjs').Bm25Options|null, eventEmitter?: import('node:events').EventEmitter|null}} arg0 -
     */
    constructor({ dir = '.knowledge', scope = 'shared', sessionId = null, graph = null, profile = null, preload = false, embedder = null, gate = null, gatePolicy = 'closed', ontology = null, surfaces = ['document'], seed = null, sources = null, extract = null, view = 'asg', access = 'read-write', persist = true, scorer = null, edgeFilter = null, direction = 'both', hubDamping = true, lexical = 'overlap', bm25 = null, eventEmitter = null } = {}) {
        if (!['read-only', 'read-write'].includes(access)) throw new ConfigurationError({ message: `Unknown knowledge access '${access}'.` });
        if (!['both', 'outgoing', 'incoming'].includes(direction)) throw new ConfigurationError({ message: `Unknown traversal direction '${direction}'.` });
        if (!['overlap', 'bm25'].includes(lexical)) throw new ConfigurationError({ message: `Unknown knowledge lexical channel '${lexical}'.`, options: { option: 'lexical' } });
        if (bm25 !== null && bm25 !== undefined) normalizeBm25Options({ options: bm25 });
        super({
            id: CAPABILITY.KNOWLEDGE,
            loadToolName: KNOWLEDGE_QUERY_TOOL_NAME,
            saveToolName: KNOWLEDGE_PATCH_TOOL_NAME,
            announce: CAPABILITY_REGISTRY[CAPABILITY.KNOWLEDGE]?.announce ?? null,
            eventEmitter,
            loadDescription: 'Read a bounded subgraph of the knowledge graph. Pass an id for a neighbourhood, or a query for a ranked reading set. Never request the whole graph.',
            saveDescription: 'Apply a knowledge patch: add or update nodes and edges. A custom relation (x-*) needs a note; endpoints must exist.',
            loadParameters: {
                type: 'object',
                properties: {
                    id: { type: 'string', description: 'Node id to centre on.' },
                    query: { type: 'string', description: 'Free-text query for a ranked reading set.' },
                    depth: { type: 'number', description: 'Traversal depth (bounded by the runtime limit).' },
                    budget: { type: 'number', description: 'Character budget for the rendered answer.' },
                    asOf: { type: 'string', description: 'Read the graph as it stood at this RFC 3339 instant; nodes outside their validity window are hidden.' },
                    page: { type: 'boolean', description: 'Return the wiki page for `id` instead of a subgraph.' },
                    includeDeprecated: { type: 'boolean', description: 'Include deprecated and superseded nodes in results.' }
                },
                required: []
            },
            saveParameters: {
                type: 'object',
                properties: {
                    nodes: { type: 'array', items: { type: 'object' }, description: 'Nodes to add.' },
                    edges: { type: 'array', items: { type: 'object' }, description: 'Edges to add: {from, to, rel, note}.' },
                    updateNodes: { type: 'array', items: { type: 'object' }, description: 'Existing nodes to update.' },
                    removeNodes: { type: 'array', items: { type: 'string' } },
                    removeEdges: { type: 'array', items: { type: 'string' } }
                },
                required: []
            }
        });
        this._baseDir = dir ?? '.knowledge';
        /** @type {'session'|'shared'} */
        this.scope = scope === 'session' ? 'session' : 'shared';
        /** @type {string|(() => string|null|undefined)|null} */
        this._sessionId = sessionId ?? null;
        /** @type {string|null} */
        this._dirOverride = null;
        this.profile = profile;
        this.preload = preload === true;
        this.view = view === 'wiki' ? 'wiki' : 'asg';
        this.readOnly = access === 'read-only' || view === 'wiki';
        this.persist = persist !== false;
        this.scorer = typeof scorer === 'function' ? scorer : null;
        this.edgeFilter = typeof edgeFilter === 'function' ? edgeFilter : null;
        this.direction = direction;
        this.hubDamping = hubDamping !== false;
        this.embedder = embedder;
        this.gate = gate;
        // 'overlap' keeps the shipped coverage ratio; 'bm25' selects the
        // lexical channel backed by the cached term-frequency index. Opt-in on
        // purpose: the default seed order is a tested contract.
        /** @type {'overlap'|'bm25'} */
        this.lexical = lexical;
        /** @type {import('./query.mjs').Bm25Options|null} */
        this.bm25 = bm25 ?? null;
        // 'closed': only an explicit `verdict: true` admits an edge. A gate that
        // could not calibrate returns null, and "could not decide" must not read
        // as "yes". 'open' restores the permissive reading.
        /** @type {'closed'|'open'} */
        this.gatePolicy = gatePolicy === 'open' ? 'open' : 'closed';
        this.surfaces = Array.isArray(surfaces) ? surfaces : ['document'];
        /** @type {Record<string, unknown>|null} */
        this.seed = seed && typeof seed === 'object' ? seed : null;
        // Structured data is always inspected and shaped. 'auto' also shapes
        // prose and wiki pages and may ask the gate; 'adopted' validates against
        // ontology.json and decomposes with the shape that was reviewed.
        this.ontology = ontology === 'auto' || ontology === 'adopted' ? ontology : null;
        /** @type {{name: string, kinds: Array<string>, relations: Array<string>, levels?: Array<string>, shape?: import('./shape.mjs').KnowledgeShape, version: number, proposalSha: string|null}|null} */
        this._adopted = null;
        /** @type {import('./profile.mjs').OntologyProposal|null} */
        this.proposal = null;
        this.sources = sources ?? null;
        // Turns a document without text — a PDF, a scan — into text, e.g. with
        // `ingestDocument`. Without it such a document is named as unread.
        this.extract = typeof extract === 'function' ? extract : null;
        /** The adopted ontology plus what later data added and nobody reviewed yet.
         * @type {NonNullable<KnowledgeComponent['_adopted']>|null} */
        this._extended = null;
        /** @type {import('./model.mjs').KnowledgeGraph|null} */
        this._graph = graph ?? null;
        this._loaded = graph ? true : false;
        /** @type {string|null} */
        this._loadedSha = null;
        this._loadedFromStore = false;
        this._readOnlyReady = false;
        /** @type {Array<{name: string, reason: string}>} */
        this._unread = [];
        /** @type {Promise<void>|null} */
        this._hydrating = null;
        this._persistChain = Promise.resolve();
    }

    /**
     * Active storage directory. When `scope` is `'session'` and a `sessionId`
     * (or lazy getter) is supplied, resolves lazily under `<baseDir>/sessions/<id>`.
     * @returns {string}
     */
    get dir() {
        if (this._dirOverride !== null) return this._dirOverride;
        if (this.scope !== 'session') return this._baseDir;
        const raw = typeof this._sessionId === 'function' ? this._sessionId() : this._sessionId;
        const key = typeof raw === 'string' && raw.trim() ? raw.trim() : null;
        return key ? join(this._baseDir, 'sessions', sanitizeSessionSegment({ value: key })) : this._baseDir;
    }

    /** @param {string} value */
    set dir(value) {
        this._dirOverride = value;
    }

    /**
     * The graph, hydrated from disk on first use. Never null: an absent store is
     * an empty graph, which is the normal first step rather than an error.
     * @returns {Promise<import('./model.mjs').KnowledgeGraph>}
     */
    async graph() {
        // Hydration awaits: a concurrent caller must wait for it, not read the
        // graph before its surfaces are in.
        if (!this._loaded) await (this._hydrating ??= this._hydrate().finally(() => { this._hydrating = null; }));
        if (this.readOnly && !this._readOnlyReady) {
            const graph = /** @type {import('./model.mjs').KnowledgeGraph} */ (structuredClone(this._graph));
            const guard = validateGraph({ graph, profile: this._profileFor({ graph }), sources: this.sources, sourcePolicy: 'error' });
            if (guard.status === 'fail') {
                throw new ConfigurationError({ message: `The read-only knowledge graph validator refuses: ${guard.findings.filter((finding) => finding.severity === 'error').map((finding) => finding.code).join(', ')}.` });
            }
            this._graph = deepFreeze({ value: graph });
            this._readOnlyReady = true;
        }
        return /** @type {import('./model.mjs').KnowledgeGraph} */ (this._graph);
    }

    /** Loads the store, or builds the graph from the seeded surfaces. */
    async _hydrate() {
        const read = this.persist ? await loadGraph({ dir: this.dir }) : null;
        this._graph = read?.status === 'ok' ? /** @type {import('./model.mjs').KnowledgeGraph} */ (read.graph) : emptyGraph({ profile: this.profile });
        this._loadedFromStore = read?.status === 'ok';
        this._loadedSha = read?.status === 'ok' ? graphSha({ graph: read.graph }) : null;
        if (this.ontology === 'adopted' && this.persist) this._adopted = await adoptedProfile({ dir: this.dir });
        const stored = this._graph.ontology?.status === 'extended' ? this._graph.profileDefinition : null;
        if (this._adopted && stored) this._extended = { ...this._adopted, kinds: [...new Set([...this._adopted.kinds, ...stored.kinds])], relations: [...new Set([...this._adopted.relations, ...stored.relations])] };
        if ((this._graph.nodes?.length ?? 0) === 0 && this.seed) await this._ingestSeededSurfaces();
        this._loaded = true;
    }

    /**
     * Builds the graph from the surfaces that were given a seed. Only runs when
     * the store is empty, so a resumed graph is never re-derived from stale input.
     * @returns {Promise<number>} how many surfaces were ingested
     */
    async _ingestSeededSurfaces() {
        let ingested = 0;
        const graph = /** @type {import('./model.mjs').KnowledgeGraph} */ (this._graph);
        const wiki = this.seed?.wiki;
        const seededProfile = wiki && typeof wiki === 'object' && !Array.isArray(wiki) ? /** @type {{profile?: string|object|null}} */ (wiki).profile : null;
        const profile = this.profile ?? this._adopted ?? seededProfile ?? null;
        if (graph.nodes.length === 0 && profile) {
            const resolved = resolveProfile({ profile });
            graph.profile = resolved.name;
            graph.profileDefinition = profileDefinitionOf({ profile: resolved });
        }
        for (const surface of this.surfaces) {
            const input = this.seed?.[surface];
            if (input === null || input === undefined) continue;
            await this._ingestSurface({ graph, surface, input, profile });
            ingested++;
        }
        return ingested;
    }

    /**
     * Inspect, decide, decompose: one surface into the graph.
     *
     * A vocabulary somebody promised — an explicit `profile`, an adopted
     * ontology — is used as it is. Otherwise the input is measured, the shape is
     * derived from it, and the graph's vocabulary grows by exactly the kinds and
     * relations the data produced.
     * @param {{graph: import('./model.mjs').KnowledgeGraph, surface: string, input: unknown, profile?: string|object|null}} arg0 -
     * @returns {Promise<void>}
     */
    async _ingestSurface({ graph, surface, input: given, profile = null }) {
        let input = given;
        this._unread = [];
        if (surface === 'document') {
            const options = documentInput({ input });
            const read = options.sources ?? readDocuments({ paths: options.paths ?? [], encoding: options.encoding, tolerant: this.extract !== null });
            const sources = this.extract ? await extractUnread({ sources: read, extract: this.extract }) : read;
            this._unread = sources.flatMap(({ name, unread }) => (unread === undefined ? [] : [{ name, reason: unread }]));
            input = { ...options, sources };
        } else if (surface === 'wiki') {
            const dir = typeof input === 'string' ? input : /** @type {{dir?: string}} */ (input ?? {}).dir ?? '.';
            /** @type {Array<string>} */
            const skipped = [];
            markdownFiles({ dir, skipped });
            this._unread = skipped.map((name) => ({ name, reason: 'is not markdown; ingest it with the document surface' }));
        }
        if (profile) {
            const adopted = profile === this._adopted ? this._extended ?? this._adopted : null;
            let shape = adopted?.shape ?? null;
            const decided = shape ? surfaceShape({ surface, input, prose: Boolean(shape.outline) }) : null;
            const extension = adopted && shape && decided?.shape.collections.length ? coverShape({ base: shape, shape: decided.shape }) : null;
            if (adopted && extension && decided) {
                // Refusing what the promise does not mention would lose it. It is
                // read as measured, marked, and proposed for review.
                shape = extension.shape;
                this.proposal = proposeExtension({ adopted, shape, report: decided.report, text: true });
                this._extended = { ...adopted, kinds: this.proposal.profile.kinds, relations: this.proposal.profile.relations, shape };
                extendVocabulary({ graph, nodes: this.proposal.kinds, edges: this.proposal.relations });
                graph.ontology = { status: 'extended', sha: this.proposal.sha, kinds: this._extended.kinds.length, relations: this._extended.relations.length };
            }
            mergeFragment({ graph, fragment: surfaceFragment({ surface, input, profile: this._extended && adopted ? this._extended : profile, shape }) });
            linkDocuments({ graph, shape });
            return;
        }
        const auto = this.ontology === 'auto';
        const decided = surfaceShape({ surface, input, prose: auto });
        const fresh = graph.nodes.length === 0;
        if (!decided) {
            mergeFragment({ graph, fragment: surfaceFragment({ surface, input, shape: null }) });
            linkDocuments({ graph, shape: this.proposal?.shape ?? null });
            // A derived vocabulary also has to cover the session's own surfaces.
            if (graph.ontology?.status === 'proposed') this._recordProposal({ graph });
            return;
        }
        const { gate } = this;
        if (auto && gate?.choose) {
            const choose = gate.choose.bind(gate);
            decided.shape = await refineShape({ ...decided, gate: { choose } });
        }
        const proposal = proposeShape(decided);
        // Built with the generic text kinds available, so a short document keeps
        // its paragraphs; the vocabulary recorded below lists what was used.
        const fragment = surfaceFragment({ surface, input, shape: decided.shape, profile: proposeShape({ ...decided, base: GENERIC_PROFILE }).profile });
        if (fresh && auto) {
            graph.profile = proposal.profile.name;
            graph.profileDefinition = profileDefinitionOf({ profile: resolveProfile({ profile: proposal.profile }) });
        }
        mergeFragment({ graph, fragment: { ...fragment, profile: undefined, profileDefinition: undefined } });
        extendVocabulary({ graph, nodes: proposal.kinds, edges: proposal.relations });
        const shape = mergeShapes({ left: this.proposal?.shape ?? null, right: decided.shape });
        this.proposal = { ...proposal, shape };
        linkDocuments({ graph, shape });
        this._recordProposal({ graph });
    }

    /**
     * Records the derived shape as a proposal, never as an adoption: the graph
     * says which shape produced it and that the shape is not yet promised. The
     * proposal covers every kind in the graph, so adopting it validates the graph.
     * @param {{graph: import('./model.mjs').KnowledgeGraph}} arg0 -
     */
    _recordProposal({ graph }) {
        extendVocabulary({ graph, nodes: graph.nodes, edges: graph.edges });
        if (!this.proposal) return;
        const { kinds, relations } = /** @type {NonNullable<import('./model.mjs').KnowledgeGraph['profileDefinition']>} */ (graph.profileDefinition);
        const evidence = [...this.proposal.kinds];
        for (const [kind, support] of Object.entries(graph.stats?.kinds ?? {})) if (!evidence.some((entry) => entry.kind === kind)) evidence.push({ kind, support, why: `${support} node(s) in the graph` });
        this.proposal.kinds = evidence;
        const generic = new Set(GENERIC_PROFILE.kinds);
        this.proposal.profile = {
            ...this.proposal.profile,
            kinds: [...new Set([...evidence.map((entry) => entry.kind), ...kinds.filter((kind) => !generic.has(kind))])],
            relations: [...relations]
        };
        if (this.proposal.shape) this.proposal.warnings = shapeWarnings({ shape: this.proposal.shape, kinds: this.proposal.profile.kinds });
        this.proposal.sha = ontologySha({ proposal: this.proposal });
        graph.ontology = { status: 'proposed', sha: this.proposal.sha, kinds: this.proposal.profile.kinds.length, relations: relations.length };
    }

    /**
     * Proposes a vocabulary and a shape for an explicit corpus, without touching
     * the store. Deterministic: the same corpus yields the same proposal, which
     * is what makes adoption reviewable.
     * @param {{sources?: Array<{id: string, name: string, text: string, path?: string|null}>}} [arg0] -
     * @returns {import('./profile.mjs').OntologyProposal}
     */
    propose({ sources = [] } = {}) {
        const decided = /** @type {NonNullable<ReturnType<typeof shapeFor>>} */ (shapeFor({ sources, outline: true }));
        const proposal = proposeShape(decided);
        this.proposal = proposal;
        return proposal;
    }

    /**
     * Measures newer data against the adopted shape and proposes the extension:
     * what is new, what a too-small first sample got refitted to, and where the
     * data disagrees with the promise. Nothing changes until `adopt()` — pass
     * `expected` to refuse if somebody else adopted in between. Give it the data
     * the new files refer to as well, or the links to it cannot be measured.
     * @param {{sources?: Array<{id: string, name: string, text: string, path?: string|null}>}} [arg0] -
     * @returns {Promise<{proposal: import('./profile.mjs').OntologyProposal, changes: Array<import('./shape.mjs').ShapeChange>, expected: string|null}>}
     */
    async evolve({ sources = [] } = {}) {
        const adopted = await adoptedProfile({ dir: this.dir });
        if (!adopted?.shape) throw new ConfigurationError({ message: 'evolve extends an adopted shape, and this store has none: use propose() and adopt() first.', options: { option: 'dir' } });
        const decided = /** @type {NonNullable<ReturnType<typeof shapeFor>>} */ (shapeFor({ sources, outline: true }));
        const { shape, changes } = evolveShape({ base: adopted.shape, shape: decided.shape });
        const proposal = proposeExtension({ adopted, shape, report: decided.report });
        this.proposal = proposal;
        return { proposal, changes, expected: adopted.proposalSha };
    }

    /**
     * Adopts the current (or given) proposal as the vocabulary. Versioned and
     * compare-and-swappable: this is the reviewed act that turns a measurement
     * into a promise every later graph is validated against.
     * @param {{proposal?: import('./profile.mjs').OntologyProposal|null, expected?: string|null}} arg0 -
     * @returns {Promise<{version: number, sha: string, path: string, adopted: Array<string>}>}
     */
    async adopt({ proposal = null, expected = null } = {}) {
        if (this.readOnly) throw new ConfigurationError({ message: 'Read-only knowledge does not accept ontology adoption.' });
        if (!this.persist) throw new ConfigurationError({ message: 'Non-persistent knowledge does not accept ontology adoption.' });
        const chosen = proposal ?? this.proposal;
        if (!chosen) throw new Error('adopt needs a proposal: call propose() or pass one.');
        const result = await adoptOntology({ dir: this.dir, proposal: chosen, expected });
        this._adopted = await adoptedProfile({ dir: this.dir });
        // Nodes read before this adoption may use kinds it did not take over.
        const pending = [...new Set((this._graph?.nodes ?? []).map((node) => node.kind))].filter((kind) => !this._adopted?.kinds.includes(kind));
        this._extended = this._adopted && this._extended && pending.length > 0 ? { ...this._adopted, kinds: [...this._adopted.kinds, ...pending] } : null;
        return result;
    }

    /**
     * The vocabulary this component validates against: the caller's explicit
     * profile, then the adopted ontology, then a stored graph's own shape.
     * @param {{graph?: import('./model.mjs').KnowledgeGraph|null}} arg0 -
     * @returns {import('./model.mjs').KnowledgeGraph|string|object|null|undefined}
     */
    _profileFor({ graph }) {
        return this.profile ?? this._extended ?? this._adopted ?? undefined;
    }

    /**
     * Ingests one surface into an already-hydrated graph. The public way to add
     * data after construction; `seed` is the constructor shorthand.
     * @param {{surface?: string, input?: unknown}} arg0 -
     * @returns {Promise<{surface: string, nodes: number, edges: number, unread: Array<{name: string, reason: string}>}>}
     *   `unread` names every file that is in the graph without its content.
     */
    async ingest({ surface = '', input = null } = /** @type {{surface?: string, input?: unknown}} */ ({})) {
        if (this.readOnly) throw new ConfigurationError({ message: 'Read-only knowledge does not accept ingestion.' });
        const graph = await this.graph();
        const before = { nodes: graph.nodes.length, edges: graph.edges.length };
        await this._ingestSurface({ graph, surface, input, profile: this.profile ?? this._adopted });
        this._graph = graph;
        return { surface, nodes: graph.nodes.length - before.nodes, edges: graph.edges.length - before.edges, unread: this._unread };
    }

    /**
     * States which documents replace one another, oldest first. The older ones
     * are retired as a whole and stay readable with `includeDeprecated`. Only a
     * caller can know this, so nothing is retired without it; the statement is
     * kept with the graph and an empty list takes it back. Persisted by `save()`.
     * @param {{versions: ReadonlyArray<ReadonlyArray<string>>}} arg0 - documents by path, name or source id
     * @returns {Promise<{retired: number}>}
     */
    async supersede({ versions }) {
        if (this.readOnly) throw new ConfigurationError({ message: 'Read-only knowledge does not accept document versions.' });
        const graph = await this.graph();
        linkDocuments({ graph, shape: this._adopted?.shape ?? this.proposal?.shape ?? null, versions });
        return { retired: graph.nodes.filter((node) => isRetiredNode({ node })).length };
    }

    async shouldInjectStep(ctx = {}) {
        if (!this.preload) return false;
        const graph = await this.graph();
        return (graph?.nodes?.length ?? 0) > 0;
    }

    /**
     * Wiki-only mode authors nothing: the corpus is imported and read, and no
     * patch tool is registered. `withCapability` drops a null tool.
     */
    toSaveTool() {
        return this.readOnly ? null : super.toSaveTool();
    }

    /** @param {{messages?: KnowledgeRowLike[], runContext?: import('../../core/events.mjs').RunContext|null}} [ctx] */
    async stepBlock(ctx = {}) {
        const graph = await this.graph();
        if (!graph?.nodes?.length) return null;
        const text = lastUserText({ messages: ctx?.messages ?? [] });
        const result = text ? await retrieveSubgraph({ graph, text, embedder: this.embedder, scorer: this.scorer, edgeFilter: this.edgeFilter, direction: this.direction, hubDamping: this.hubDamping, lexical: this.lexical, bm25: this.bm25 }) : null;
        const block = renderKnowledgeBlock({ graph, result });
        if (block) this._emit({ name: EVENTS.LOADABLE?.LOAD ?? 'knowledge:injected', payload: { nodes: result?.nodes?.length ?? 0, size: graphTextSize({ graph }) }, runContext: ctx?.runContext ?? null });
        return block;
    }

    /**
     * Query path. `page: true` returns one node's wiki view; an `id` returns its
     * neighbourhood; otherwise a ranked reading set for `query`.
     * @param {Record<string, unknown>} [args] -
     * @returns {Promise<string|null>}
     */
    async load(args = {}) {
        const loaded = await this.graph();
        if (!loaded?.nodes?.length) return 'The knowledge graph is empty.';
        // An `asOf` read is the graph as it stood then: validity windows are
        // applied before any page or traversal, and an empty argument keeps the
        // historical (unfiltered) behaviour.
        if (args.asOf !== undefined && !Number.isFinite(Date.parse(String(args.asOf)))) {
            throw new ConfigurationError({ message: `knowledge load: asOf '${String(args.asOf)}' is not an RFC 3339 instant.`, options: { option: 'asOf' } });
        }
        const graph = args.asOf ? temporalView({ graph: loaded, at: String(args.asOf) }) : loaded;
        if (!graph?.nodes?.length) return 'No node is valid at that instant.';
        const budget = Number.isFinite(args.budget) ? Number(args.budget) : LIMITS.knowledge_query_budget_chars;
        const includeDeprecated = args.includeDeprecated === true;

        if (args.page && args.id) {
            const node = graph.nodes.find((candidate) => candidate.id === args.id);
            if (!node || (!includeDeprecated && isRetiredNode({ node }))) return `No node ${args.id}.`;
            return renderFencedPage({ graph, node, budget: Math.max(0, budget) });
        }

        if (args.id) {
            const target = graph.nodes.find((candidate) => candidate.id === args.id);
            if (!target || (!includeDeprecated && isRetiredNode({ node: target }))) return `No node ${args.id}.`;
            const found = queryGraph({ graph, id: String(args.id), depth: Number.isFinite(args.depth) ? Number(args.depth) : LIMITS.knowledge_query_default_depth, edgeFilter: this.edgeFilter, direction: this.direction, includeDeprecated });
            const ranked = found.nodes.map((node) => ({ node, score: 1, similarity: 1 }));
            return renderKnowledgeBlock({ graph, result: { nodes: ranked, edges: found.edges }, budget });
        }

        const result = await retrieveSubgraph({ graph, text: String(args.query ?? ''), depth: Number.isFinite(args.depth) ? Number(args.depth) : undefined, limit: LIMITS.knowledge_query_max_nodes, embedder: this.embedder, scorer: this.scorer, edgeFilter: this.edgeFilter, direction: this.direction, hubDamping: this.hubDamping, includeDeprecated, lexical: this.lexical, bm25: this.bm25 });
        if (result.nodes.length === 0) return renderKnowledgeBlock({ graph, result: null, budget }) ?? 'No node matched the query.';
        return renderKnowledgeBlock({ graph, result, budget, query: String(args.query ?? '') });
    }

    /**
     * Write path: gate the authored semantic edges, apply, validate, persist,
     * render the wiki. Returns the validation envelope, not just "ok".
     * @param {{args?: Record<string, unknown>, options?: Record<string, unknown>}} arg0 -
     * @returns {Promise<{status: string, summary: {nodes: number, edges: number, errors: number, warnings: number}, findings: Array<import('./model.mjs').KnowledgeFinding>, promoted: Array<{rel: string, notes: number}>}>}
     */
    async save({ args = {} } = {}) {
        if (this.readOnly) throw new ConfigurationError({ message: 'Read-only knowledge does not accept patches.' });
        // The whole read-modify-write runs inside the serialisation chain: two
        // patches from one parallel tool round must not lose an update.
        return this._serialize(async () => {
            const current = await this.graph();
            // Run async LLM admission BEFORE taking the cross-process file lock:
            // awaiting a slow gate inside the lock starves concurrent writers.
            const patch = await this._admit({ graph: current, patch: args });
            // The same lock `syncCorpus` takes: the stale check below is a
            // compare-and-swap only if no other writer can land between the read
            // and the write, including another component or another process.
            const run = async () => {
                // One read for the whole mutation: a setLimits() landing between the
                // pre-write validation and the post-write one would otherwise report
                // a promotion that never happened.
                const promoteAfter = LIMITS.knowledge_promote_after;
                // A corpus sync writes the store outside this component. Writing the
                // cached graph now would erase its nodes, so the file must still hold
                // the graph this component loaded. The baseline is recorded at load
                // time: an empty store has no sha, but a later sync still has to be
                // detected.
                await this._assertStoreFresh();
                // Apply to a copy and validate the copy, then adopt it: a refused
                // patch must leave `graph()` and the store exactly as they were.
                const graph = structuredClone(current);
                applyPatch({ graph, patch, profile: this._profileFor({ graph }), sources: this.sources });
                // Validate before the write with the same policy `read-only` reload
                // enforces, so a saved graph can never crash `access: 'read-only'`.
                const guard = validateGraph({ graph, profile: this._profileFor({ graph }), sources: this.sources, promoteAfter, sourcePolicy: 'error' });
                if (guard.status === 'fail') {
                    const codes = guard.findings.filter((finding) => finding.severity === 'error').map((finding) => finding.code);
                    throw new ConfigurationError({ message: `The patch produced a graph the validator refuses: ${codes.join(', ')}.` });
                }
                this._graph = graph;
                const promoted = promotableRelations({ graph, promoteAfter });
                if (this.persist) {
                    const { dir } = knowledgePaths({ dir: this.dir });
                    await saveGraph({ dir, graph });
                    renderWiki({ graph, dir });
                    this._loadedFromStore = true;
                    this._loadedSha = graphSha({ graph });
                }
                const validation = validateGraph({ graph, profile: this._profileFor({ graph }), sources: this.sources, wikiSha: this.persist ? readWikiSha({ dir: this.dir }) : null, promoteAfter, sourcePolicy: 'error' });
                if (this.persist) {
                    await writeJsonAtomic({ filePath: join(this.dir, 'validate.json'), data: validation });
                    const addedNodes = Array.isArray(patch.nodes) ? patch.nodes.length : 0;
                    const updatedNodes = Array.isArray(patch.updateNodes) ? patch.updateNodes.length : 0;
                    const removedNodes = Array.isArray(patch.removeNodes) ? patch.removeNodes.length : 0;
                    const addedEdges = Array.isArray(patch.edges) ? patch.edges.length : 0;
                    const removedEdges = Array.isArray(patch.removeEdges) ? patch.removeEdges.length : 0;
                    await appendKnowledgeLog({
                        dir: this.dir,
                        action: 'patch',
                        summary: `Applied patch (+${addedNodes}/~${updatedNodes}/-${removedNodes} nodes, +${addedEdges}/-${removedEdges} edges; status: ${validation.status})`,
                        details: {
                            nodes: validation.summary.nodes,
                            edges: validation.summary.edges,
                            errors: validation.summary.errors,
                            warnings: validation.summary.warnings
                        },
                        timestamp: graph.updatedAt
                    });
                }
                this._emit({ name: EVENTS.LOADABLE?.SAVE ?? 'knowledge:patched', payload: { status: validation.status, nodes: validation.summary.nodes }, runContext: null });
                return { status: validation.status, summary: validation.summary, findings: validation.findings, promoted };
            };
            if (!this.persist) return run();
            const { graphPath } = knowledgePaths({ dir: this.dir });
            return withFileLock({ path: graphPath, fn: run, option: 'dir' });
        });
    }

    /**
     * Runs semantic integrity linting over the current graph and optionally
     * records the result in `log.md`.
     * @param {{asOf?: Date|string|number, strict?: boolean, log?: boolean}} [arg0] -
     * @returns {Promise<import('./lint.mjs').KnowledgeLintReport>}
     */
    async lint({ asOf = new Date(), strict = false, log = false } = {}) {
        const graph = await this.graph();
        const report = lintGraph({ graph, asOf, strict });
        if (log && this.dir && !this.readOnly && this.persist) {
            const errors = report.findings.filter((item) => item.severity === 'error').length;
            const warnings = report.findings.filter((item) => item.severity === 'warning').length;
            await appendKnowledgeLog({
                dir: this.dir,
                action: 'lint',
                summary: `Lint ${report.ok ? 'passed' : 'failed'} (${report.findings.length} finding(s): ${errors} error(s), ${warnings} warning(s))`,
                details: report.counts,
                timestamp: report.asOf
            });
        }
        return report;
    }

    /**
     * Deterministically merges duplicate entities into `targetId`, validating
     * and persisting atomically under the graph file lock and appending to
     * `log.md`.
     * @param {{targetId?: string, sourceIds?: ReadonlyArray<string>, reason?: string, mergedAt?: Date|string|number}} [arg0] -
     * @returns {Promise<{graph: import('./model.mjs').KnowledgeGraph, mergedIds: string[], redirectedEdges: number, removedSelfLoops: number}>}
     */
    async mergeEntities({ targetId = '', sourceIds = [], reason = 'merged', mergedAt = new Date() } = {}) {
        if (this.readOnly) throw new ConfigurationError({ message: 'Read-only knowledge does not accept entity merges.' });
        return this._serialize(async () => {
            const current = await this.graph();
            const run = async () => {
                const promoteAfter = LIMITS.knowledge_promote_after;
                await this._assertStoreFresh();
                const result = mergeEntities({
                    graph: current,
                    targetId,
                    sourceIds,
                    reason,
                    mergedAt,
                    profile: this._profileFor({ graph: current }),
                    sources: this.sources
                });
                const guard = validateGraph({
                    graph: result.graph,
                    profile: this._profileFor({ graph: result.graph }),
                    sources: this.sources,
                    promoteAfter,
                    sourcePolicy: 'error'
                });
                if (guard.status === 'fail') {
                    const codes = guard.findings.filter((finding) => finding.severity === 'error').map((finding) => finding.code);
                    throw new ConfigurationError({ message: `The entity merge produced a graph the validator refuses: ${codes.join(', ')}.` });
                }
                this._graph = result.graph;
                if (this.persist) {
                    const { dir } = knowledgePaths({ dir: this.dir });
                    await saveGraph({ dir, graph: result.graph });
                    renderWiki({ graph: result.graph, dir });
                    this._loadedFromStore = true;
                    this._loadedSha = graphSha({ graph: result.graph });
                    const validation = validateGraph({
                        graph: result.graph,
                        profile: this._profileFor({ graph: result.graph }),
                        sources: this.sources,
                        wikiSha: readWikiSha({ dir }),
                        promoteAfter,
                        sourcePolicy: 'error'
                    });
                    await writeJsonAtomic({ filePath: join(dir, 'validate.json'), data: validation });
                    await appendKnowledgeLog({
                        dir,
                        action: 'merge',
                        summary: `Merged ${result.mergedIds.join(', ')} into ${targetId}`,
                        details: {
                            targetId,
                            mergedIds: result.mergedIds,
                            redirectedEdges: result.redirectedEdges,
                            removedSelfLoops: result.removedSelfLoops,
                            reason
                        },
                        timestamp: result.graph.updatedAt
                    });
                }
                this._emit({ name: EVENTS.LOADABLE?.SAVE ?? 'knowledge:patched', payload: { status: guard.status, nodes: result.graph.nodes.length }, runContext: null });
                return result;
            };
            if (!this.persist) return run();
            const { graphPath } = knowledgePaths({ dir: this.dir });
            return withFileLock({ path: graphPath, fn: run, option: 'dir' });
        });
    }

    /**
     * Verifies the on-disk graph still matches what this component loaded or holds.
     * @returns {Promise<void>}
     */
    async _assertStoreFresh() {
        if (!this.persist) return;
        const stored = await loadGraph({ dir: this.dir });
        const storedSha = stored.status === 'ok' && stored.graph ? graphSha({ graph: stored.graph }) : null;
        const changed = storedSha === null ? this._loadedFromStore : (!this._loadedFromStore || storedSha !== this._loadedSha);
        // A store that holds exactly the in-memory graph loses nothing on write,
        // e.g. a component built with an explicit graph that was saved first.
        if (changed && (storedSha === null || storedSha !== graphSha({ graph: /** @type {import('./model.mjs').KnowledgeGraph} */ (this._graph) }))) {
            throw new ConfigurationError({ message: 'The knowledge store changed underneath this component; reload before saving.' });
        }
    }

    /**
     * Decision-gate admission for agent-authored edges. A structural relation is
     * proved by a parse, so it is never gated; every other relation a patch
     * carries is. With no gate configured this is a pass-through.
     * @param {{graph?: import('./model.mjs').KnowledgeGraph|null, patch?: import('./model.mjs').KnowledgePatch|null}} arg0 -
     * @returns {Promise<import('./model.mjs').KnowledgePatch>}
     */
    async _admit({ graph = null, patch = null } = {}) {
        if (!patch) throw new Error('_admit needs a patch.');
        if (!this.gate || !Array.isArray(patch.edges) || patch.edges.length === 0) return patch;
        // The patch may introduce the very nodes its edges point at, so admission
        // must see the post-patch node set, not the pre-patch one.
        const byId = new Map([
            ...(graph?.nodes ?? []).map((/** @type {import('./model.mjs').KnowledgeNode} */ node) => /** @type {[string, any]} */ ([node.id, node])),
            ...(Array.isArray(patch.nodes) ? patch.nodes : []).map((node) => /** @type {[string, import('./model.mjs').KnowledgeNode]} */ ([node.id, node]))
        ]);
        /** @type {NonNullable<import('./model.mjs').KnowledgePatch['edges']>} */
        const kept = [];
        for (const edge of patch.edges) {
            // A caller-supplied `origin` is not evidence: an agent could claim
            // 'mechanical' to skip the gate. Every patch edge except a relation
            // a parse proved is admitted here through the gate, so a declared or
            // promoted relation is treated exactly like its `x-` form. A
            // structural relation authored in a patch stays ungated: `_admit`
            // only sees agent patches, and gating every parse-written corpus
            // edge would multiply spend. That residual is deliberate.
            const gated = !STRUCTURAL_RELATIONS.includes(String(edge?.rel ?? ''));
            if (!gated) { kept.push(edge); continue; }
            const from = byId.get(edge?.from);
            const to = byId.get(edge?.to);
            if (!from || !to) { kept.push(edge); continue; }
            const verdict = await this.gate.gate({
                state: { from: from.label, rel: edge.rel, to: to.label },
                question: { question: `Does "${from.label ?? edge.from}" ${edge.rel} "${to.label ?? edge.to}"? Answer yes or no.` }
            });
            const decision = verdict?.verdict;
            // An escalated answer is the gate saying it could not calibrate, so
            // under 'closed' it is not a yes; 'open' restores the permissive read.
            const admitted = this.gatePolicy === 'open' ? decision !== false : decision === true && verdict?.escalated !== true;
            if (!admitted) {
                this._emit({
                    name: 'knowledge:edge_rejected',
                    payload: { from: edge.from, to: edge.to, rel: edge.rel, reason: verdict?.reason ?? (decision == null ? 'gate could not decide' : 'below threshold') },
                    runContext: null
                });
                continue;
            }
            kept.push(edge);
        }
        return { ...patch, edges: kept };
    }

    /**
     * @template T
     * @param {() => Promise<T>} work -
     * @returns {Promise<T>}
     */
    _serialize(work) {
        const next = this._persistChain.then(work, work);
        this._persistChain = next.then(() => undefined, () => undefined);
        return next;
    }
}

/**
 * @param {{profile?: string|object|null}} arg0 -
 * @returns {import('./model.mjs').KnowledgeGraph}
 */
export function emptyGraph({ profile = null } = {}) {
    const resolved = resolveProfile({ profile });
    return {
        schema: KNOWLEDGE_SCHEMA,
        version: 1,
        tool: 'knowledge',
        title: 'Knowledge graph',
        profile: resolved.name,
        profileDefinition: profileDefinitionOf({ profile: resolved }),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        sources: [],
        nodes: [],
        edges: [],
        stats: { nodes: 0, edges: 0, kinds: {}, relations: {}, coverage: 0 }
    };
}

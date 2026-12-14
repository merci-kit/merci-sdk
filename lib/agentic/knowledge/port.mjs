// @ts-check
/**
 * @file The read-before-plan port and optional opt-in write-back seam between
 * control-graph runners and the knowledge graph.
 * @version 0.25.0
 *
 * @description
 * `createEngineRunner({ knowledge })` accepts a resolver
 * `({ item, attempt, signal, client, budgetPool, runContext }) => string|null`.
 * This adapter is the knowledge-layer side of that seam: it turns the item's
 * title, description and labels into the query and delegates to
 * `KnowledgeComponent.stepBlock`, so the block is budgeted, ranked and fenced
 * exactly like the one a chat turn receives.
 *
 * By default the port is strictly read-only (`canWriteBack: false`, no
 * `recordOutcome`). Opting in via `writeBack: true` (or `{ enabled,
 * defaultKind, decisionGate, gatePolicy }`) attaches `recordOutcome(...)`,
 * which writes validated authored nodes through `KnowledgeComponent.save()`.
 */

import { AbortedError, ConfigurationError } from '../../core/errors.mjs';
import { LIMITS } from '../../core/limit-config.mjs';
import { KnowledgeComponent } from './component.mjs';
import { isMechanicalNode, resolveProfile, storedProfile, temporalView } from './model.mjs';
import { slug } from './build.mjs';
import { isRetiredNode, queryGraph, retrieveSubgraph } from './query.mjs';
import { renderKnowledgeBlock } from './render.mjs';

/** Kinds representing document structure rather than semantic claims/outcomes. */
const STRUCTURAL_KINDS = new Set([
    'document', 'part', 'book', 'chapter', 'article', 'section', 'subsection', 'paragraph'
]);

/**
 * @typedef {Object} KnowledgePortComponentLike
 * @property {Function} stepBlock
 * @property {Function} [load]
 * @property {Function} [graph]
 * @property {Function} [save]
 * @property {string} [dir]
 * @property {string|object|null} [profile]
 * @property {'auto'|'adopted'|null} [ontology]
 * @property {Record<string, string>|null} [sources]
 * @property {Array<string>} [surfaces]
 * @property {Record<string, unknown>|null} [seed]
 * @property {Function|null} [embedder]
 * @property {import('./query.mjs').KnowledgeScorer|null} [scorer]
 * @property {import('./query.mjs').KnowledgeEdgeFilter|null} [edgeFilter]
 * @property {'both'|'outgoing'|'incoming'} [direction]
 * @property {boolean} [hubDamping]
 * @property {'overlap'|'bm25'} [lexical]
 * @property {import('./query.mjs').Bm25Options|null} [bm25]
 * @property {import('node:events').EventEmitter|null} [eventEmitter]
 * @property {import('./component.mjs').KnowledgeGate|null} [gate]
 * @property {'closed'|'open'} [gatePolicy]
 * @property {boolean} [readOnly]
 * @property {boolean} [persist]
 * @property {{name: string, kinds: Array<string>, relations: Array<string>, levels?: Array<string>, version: number, proposalSha: string|null}|null} [_adopted]
 */

/**
 * @typedef {Object} KnowledgePortWriteBackOptions
 * @property {boolean} [enabled]
 * @property {string} [defaultKind]
 * @property {import('./component.mjs').KnowledgeGate|null} [decisionGate]
 * @property {'closed'|'open'} [gatePolicy]
 */

/**
 * @typedef {Object} KnowledgePortQueryArgs
 * @property {string} [query]
 * @property {string} [id]
 * @property {number} [depth]
 * @property {number} [budget]
 * @property {string} [asOf]
 * @property {boolean} [includeDeprecated]
 */

/**
 * @typedef {Object} KnowledgePortQueryResult
 * @property {Array<import('./model.mjs').KnowledgeNode>} nodes
 * @property {Array<import('./model.mjs').KnowledgeEdge>} edges
 * @property {Array<import('./query.mjs').RankedNode>} ranked
 * @property {string|null} block
 */

/**
 * @typedef {Object} KnowledgeOutcomeInput
 * @property {string} [id]
 * @property {string} [kind]
 * @property {string} title
 * @property {string} text
 * @property {string} [runId]
 * @property {string} [stepId]
 * @property {string} [itemId]
 * @property {string} [status]
 * @property {string} [confidence]
 * @property {string} [supersedes]
 * @property {string} [supersededBy]
 * @property {string[]} [derivedFrom]
 * @property {Array<Partial<import('./model.mjs').KnowledgeEdge> & {from: string, to: string, rel: string}>} [edges]
 * @property {Record<string, unknown>} [meta]
 * @property {AbortSignal} [signal]
 */

/**
 * @typedef {Object} KnowledgeOutcomeResult
 * @property {string} status
 * @property {boolean} admitted
 * @property {string|null} id
 * @property {import('./model.mjs').KnowledgeNode|null} node
 * @property {string|null} [reason]
 * @property {{nodes: number, edges: number, errors: number, warnings: number}} summary
 * @property {Array<import('./model.mjs').KnowledgeFinding>} findings
 * @property {Array<{rel: string, notes: number}>} promoted
 */

/**
 * @typedef {((arg0?: {item?: {title?: string, description?: string|null, labels?: string[]}|null, runContext?: import('../../core/events.mjs').RunContext|null}) => Promise<string|null>) & {
 *   canWriteBack: boolean,
 *   query: (arg0?: KnowledgePortQueryArgs) => Promise<KnowledgePortQueryResult>,
 *   recordOutcome?: (arg0?: KnowledgeOutcomeInput) => Promise<KnowledgeOutcomeResult>
 * }} KnowledgePort
 */

/**
 * Normalises and validates the opt-in `writeBack` option.
 * @param {{writeBack?: boolean|KnowledgePortWriteBackOptions|null}} arg0 -
 * @returns {{enabled: boolean, defaultKind: string|null, decisionGate: import('./component.mjs').KnowledgeGate|null, gatePolicy: 'closed'|'open'|null}}
 */
function normalizeWriteBack({ writeBack = false } = {}) {
    if (!writeBack) {
        return { enabled: false, defaultKind: null, decisionGate: null, gatePolicy: null };
    }
    if (writeBack === true) {
        return { enabled: true, defaultKind: null, decisionGate: null, gatePolicy: null };
    }
    if (typeof writeBack !== 'object' || Array.isArray(writeBack)) {
        throw new ConfigurationError({
            message: 'createKnowledgePort: writeBack must be a boolean or an options object.',
            options: { option: 'writeBack' }
        });
    }
    const enabled = writeBack.enabled !== false;
    let defaultKind = null;
    if (writeBack.defaultKind !== undefined && writeBack.defaultKind !== null) {
        if (typeof writeBack.defaultKind !== 'string' || !writeBack.defaultKind.trim()) {
            throw new ConfigurationError({
                message: 'createKnowledgePort: writeBack.defaultKind must be a non-empty string.',
                options: { option: 'writeBack' }
            });
        }
        defaultKind = writeBack.defaultKind.trim();
    }
    let decisionGate = null;
    if (writeBack.decisionGate !== undefined && writeBack.decisionGate !== null) {
        if (typeof writeBack.decisionGate !== 'object' || typeof writeBack.decisionGate.gate !== 'function') {
            throw new ConfigurationError({
                message: 'createKnowledgePort: writeBack.decisionGate needs a gate({ state, question }) method.',
                options: { option: 'decisionGate' }
            });
        }
        decisionGate = writeBack.decisionGate;
    }
    const gatePolicy = writeBack.gatePolicy === 'open' || writeBack.gatePolicy === 'closed'
        ? writeBack.gatePolicy
        : null;
    return { enabled, defaultKind, decisionGate, gatePolicy };
}

/**
 * Throws `AbortedError` when `signal` is already aborted.
 * @param {{signal?: AbortSignal|null}} arg0 -
 */
function assertNotAborted({ signal = null } = {}) {
    if (!signal?.aborted) return;
    throw new AbortedError({ message: 'Knowledge outcome write-back was aborted.', options: { cause: signal.reason } });
}

/**
 * Resolves the outcome node kind against the active profile vocabulary.
 * @param {{kind?: string, defaultKind?: string|null, profile: import('./model.mjs').KnowledgeProfile}} arg0 -
 * @returns {string}
 */
function resolveOutcomeKind({ kind, defaultKind = null, profile }) {
    if (typeof kind === 'string' && kind.trim().length > 0) return kind.trim();
    if (typeof defaultKind === 'string' && defaultKind.trim().length > 0) return defaultKind.trim();
    if (profile.kinds.includes('claim')) return 'claim';
    if (profile.kinds.includes('concept')) return 'concept';
    const semantic = profile.kinds.find((candidate) => !STRUCTURAL_KINDS.has(candidate));
    return semantic ?? profile.kinds[0] ?? 'claim';
}

/**
 * Builds a deterministic, `SAFE_ID`-compliant outcome node id when the caller
 * omitted an explicit `id`, deduplicating against `existingIds`.
 * @param {{id?: string, runId?: string, stepId?: string, itemId?: string, title: string, existingIds: Set<string>}} arg0 -
 * @returns {string}
 */
function resolveOutcomeId({ id, runId, stepId, itemId, title, existingIds }) {
    if (id !== undefined) return String(id);
    const parts = [runId, stepId, itemId]
        .filter((value) => typeof value === 'string' && value.trim().length > 0)
        .map((value) => slug({ value: String(value) }).slice(0, 24))
        .filter(Boolean);
    if (parts.length === 0) {
        const titleSlug = slug({ value: title }).slice(0, 32);
        if (titleSlug) parts.push(titleSlug);
    }
    const base = parts.length > 0 ? `outcome-${parts.join('-')}` : 'outcome-node';
    if (!existingIds.has(base)) return base;
    let suffix = 2;
    while (existingIds.has(`${base}-${suffix}`)) suffix++;
    return `${base}-${suffix}`;
}

/**
 * @param {{
 *   component?: KnowledgePortComponentLike|null,
 *   dir?: string|null,
 *   profile?: string|object|null,
 *   ontology?: 'auto'|'adopted'|null,
 *   sources?: Record<string, string>|null,
 *   embedder?: Function|null,
 *   writeBack?: boolean|KnowledgePortWriteBackOptions|null
 * }} [arg0] -
 * @returns {KnowledgePort}
 */
export function createKnowledgePort({
    component = null,
    dir = null,
    profile = null,
    ontology = null,
    sources = null,
    embedder = null,
    writeBack = false
} = {}) {
    const wb = normalizeWriteBack({ writeBack });
    const hasDir = typeof dir === 'string' && dir.trim().length > 0;
    if (component !== null && component !== undefined) {
        if (typeof component.stepBlock !== 'function') {
            throw new ConfigurationError({
                message: 'createKnowledgePort needs a KnowledgeComponent (or any object with stepBlock).',
                options: { option: 'component' }
            });
        }
    } else if (!hasDir) {
        throw new ConfigurationError({
            message: 'createKnowledgePort needs a KnowledgeComponent (or any object with stepBlock).',
            options: { option: 'component' }
        });
    }

    const resolvedDir = hasDir ? dir.trim() : (typeof component?.dir === 'string' ? component.dir : null);
    const buildComponent = ({ access = /** @type {'read-only'|'read-write'} */ ('read-only'), gate = /** @type {import('./component.mjs').KnowledgeGate|null} */ (null), gatePolicy = /** @type {'closed'|'open'} */ ('closed') } = {}) =>
        new KnowledgeComponent({
            dir: resolvedDir ?? undefined,
            profile: profile ?? component?.profile ?? null,
            ontology: ontology ?? component?.ontology ?? null,
            sources: sources ?? component?.sources ?? null,
            surfaces: component?.surfaces ?? ['document'],
            seed: component?.seed ?? null,
            embedder: embedder ?? component?.embedder ?? null,
            scorer: component?.scorer ?? null,
            edgeFilter: component?.edgeFilter ?? null,
            direction: component?.direction ?? 'both',
            hubDamping: component?.hubDamping !== false,
            lexical: component?.lexical ?? 'overlap',
            bm25: component?.bm25 ?? null,
            eventEmitter: component?.eventEmitter ?? null,
            gate,
            gatePolicy,
            access,
            persist: true
        });

    /** @type {KnowledgePortComponentLike} */
    let activeComponent = component ?? buildComponent({
        access: wb.enabled ? 'read-write' : 'read-only',
        gate: wb.decisionGate,
        gatePolicy: wb.gatePolicy ?? 'closed'
    });

    /** @type {KnowledgePortComponentLike|null} */
    let writer = null;
    if (wb.enabled) {
        const needsSeparateWriter = component !== null
            && (component.readOnly === true
                || typeof component.save !== 'function'
                || (wb.decisionGate !== null && component.gate !== wb.decisionGate)
                || (wb.gatePolicy !== null && component.gatePolicy !== wb.gatePolicy));
        if (needsSeparateWriter) {
            if (!resolvedDir || component?.persist === false) {
                throw new ConfigurationError({
                    message: 'createKnowledgePort with writeBack requires a writable KnowledgeComponent or a persistent dir.',
                    options: { option: 'writeBack' }
                });
            }
            writer = buildComponent({
                access: 'read-write',
                gate: wb.decisionGate ?? component?.gate ?? null,
                gatePolicy: wb.gatePolicy ?? component?.gatePolicy ?? 'closed'
            });
            // Keep reads coherent with writes when the caller supplied a KnowledgeComponent.
            if (component instanceof KnowledgeComponent) activeComponent = writer;
        } else {
            writer = activeComponent;
        }
    }

    /**
     * @param {{item?: {title?: string, description?: string|null, labels?: string[]}|null, runContext?: import('../../core/events.mjs').RunContext|null}} [arg0] -
     * @returns {Promise<string|null>}
     */
    const readBlock = async ({ item = null, runContext = null } = {}) => {
        const text = [
            typeof item?.title === 'string' ? item.title : '',
            typeof item?.description === 'string' ? item.description : '',
            ...(Array.isArray(item?.labels) ? item.labels.map(String) : [])
        ].filter((part) => part.trim()).join('\n');
        if (!text) return null;
        return activeComponent.stepBlock({ messages: [{ role: 'user', content: text }], runContext });
    };

    /**
     * Structured query against the port's active knowledge component.
     * @param {KnowledgePortQueryArgs} [arg0] -
     * @returns {Promise<KnowledgePortQueryResult>}
     */
    const query = async ({ query: queryText = '', id = undefined, depth = undefined, budget = undefined, asOf = undefined, includeDeprecated = false } = {}) => {
        if (typeof activeComponent.graph !== 'function') {
            const block = typeof activeComponent.load === 'function'
                ? await activeComponent.load({ query: queryText, id, depth, budget, asOf, includeDeprecated })
                : (queryText ? await activeComponent.stepBlock({ messages: [{ role: 'user', content: String(queryText) }] }) : null);
            return { nodes: [], edges: [], ranked: [], block: typeof block === 'string' ? block : null };
        }
        const loaded = /** @type {import('./model.mjs').KnowledgeGraph} */ (await activeComponent.graph());
        if (!loaded?.nodes?.length) return { nodes: [], edges: [], ranked: [], block: null };
        if (asOf !== undefined && !Number.isFinite(Date.parse(String(asOf)))) {
            throw new ConfigurationError({
                message: `knowledge port query: asOf '${String(asOf)}' is not an RFC 3339 instant.`,
                options: { option: 'asOf' }
            });
        }
        const graph = asOf ? temporalView({ graph: loaded, at: String(asOf) }) : loaded;
        if (!graph?.nodes?.length) return { nodes: [], edges: [], ranked: [], block: null };
        const effectiveBudget = Number.isFinite(budget) ? Number(budget) : LIMITS.knowledge_query_budget_chars;

        if (id !== undefined && String(id).length > 0) {
            const targetId = String(id);
            const includeRetired = includeDeprecated === true;
            const present = graph.nodes.some((candidate) => candidate.id === targetId && (includeRetired || !isRetiredNode({ node: candidate })));
            if (!present) return { nodes: [], edges: [], ranked: [], block: null };
            const found = queryGraph({
                graph,
                id: targetId,
                depth: Number.isFinite(depth) ? Number(depth) : LIMITS.knowledge_query_default_depth,
                edgeFilter: activeComponent.edgeFilter ?? null,
                direction: activeComponent.direction ?? 'both',
                includeDeprecated: includeRetired
            });
            const ranked = found.nodes.map((node) => ({ node, score: 1, similarity: 1 }));
            const block = renderKnowledgeBlock({ graph, result: { nodes: ranked, edges: found.edges }, budget: effectiveBudget });
            return { nodes: found.nodes, edges: found.edges, ranked, block };
        }

        const result = await retrieveSubgraph({
            graph,
            text: String(queryText ?? ''),
            depth: Number.isFinite(depth) ? Number(depth) : undefined,
            limit: LIMITS.knowledge_query_max_nodes,
            embedder: activeComponent.embedder ?? null,
            scorer: activeComponent.scorer ?? null,
            edgeFilter: activeComponent.edgeFilter ?? null,
            direction: activeComponent.direction ?? 'both',
            hubDamping: activeComponent.hubDamping !== false,
            includeDeprecated: includeDeprecated === true,
            lexical: activeComponent.lexical ?? 'overlap',
            bm25: activeComponent.bm25 ?? null
        });
        const nodes = result.nodes.map((entry) => entry.node);
        const block = result.nodes.length > 0
            ? renderKnowledgeBlock({ graph, result, budget: effectiveBudget, query: String(queryText ?? '') })
            : renderKnowledgeBlock({ graph, result: null, budget: effectiveBudget });
        return { nodes, edges: result.edges, ranked: result.nodes, block };
    };

    const port = /** @type {KnowledgePort} */ (Object.assign(readBlock, {
        canWriteBack: wb.enabled,
        query
    }));

    if (wb.enabled && writer !== null) {
        let writeChain = Promise.resolve();
        /**
         * Serializes port-level writes so CAS retries reload cleanly without racing.
         * @param {() => Promise<KnowledgeOutcomeResult>} work -
         * @returns {Promise<KnowledgeOutcomeResult>}
         */
        const serializeWrite = (work) => {
            const next = writeChain.then(work, work);
            writeChain = next.then(() => undefined, () => undefined);
            return next;
        };

        /**
         * Persists one authored control-graph outcome into the knowledge graph via
         * `KnowledgeComponent.save()`, enforcing `validateGraph`, B1 ontology
         * constraints, `DecisionGate` admission, and `withFileLock` serialization.
         * @param {KnowledgeOutcomeInput} [arg0] -
         * @returns {Promise<KnowledgeOutcomeResult>}
         */
        port.recordOutcome = ({
            id = undefined,
            kind = undefined,
            title = '',
            text = '',
            runId = undefined,
            stepId = undefined,
            itemId = undefined,
            status = undefined,
            confidence = undefined,
            supersedes = undefined,
            supersededBy = undefined,
            derivedFrom = undefined,
            edges = undefined,
            meta = undefined,
            signal = undefined
        } = /** @type {KnowledgeOutcomeInput} */ ({})) => serializeWrite(async () => {
            assertNotAborted({ signal });
            if (typeof title !== 'string' || !title.trim()) {
                throw new ConfigurationError({
                    message: 'recordOutcome requires a non-empty title.',
                    options: { option: 'title' }
                });
            }
            if (typeof text !== 'string') {
                throw new ConfigurationError({
                    message: 'recordOutcome requires a string text.',
                    options: { option: 'text' }
                });
            }
            if (supersedes !== undefined && supersedes !== null && typeof supersedes !== 'string') {
                throw new ConfigurationError({
                    message: 'recordOutcome: supersedes must be a string when supplied.',
                    options: { option: 'supersedes' }
                });
            }
            if (supersededBy !== undefined && supersededBy !== null && typeof supersededBy !== 'string') {
                throw new ConfigurationError({
                    message: 'recordOutcome: supersededBy must be a string when supplied.',
                    options: { option: 'supersededBy' }
                });
            }
            const cleanTitle = title.trim();
            const cleanText = text;
            const cleanSupersedes = typeof supersedes === 'string' && supersedes.trim() ? supersedes.trim() : null;
            const cleanSupersededBy = typeof supersededBy === 'string' && supersededBy.trim() ? supersededBy.trim() : null;
            const recordedAt = new Date().toISOString();
            const resolvedGate = wb.decisionGate ?? writer?.gate ?? null;
            const resolvedGatePolicy = wb.gatePolicy ?? writer?.gatePolicy ?? 'closed';
            let gateChecked = false;
            const maxAttempts = LIMITS.default_retry_limit + 1;

            for (let attempt = 0; attempt < maxAttempts; attempt++) {
                assertNotAborted({ signal });
                const activeWriter = /** @type {KnowledgePortComponentLike} */ (writer);
                const current = /** @type {import('./model.mjs').KnowledgeGraph} */ (
                    typeof activeWriter.graph === 'function' ? await activeWriter.graph() : { nodes: [], edges: [], sources: [] }
                );
                const profileInput = activeWriter.profile ?? activeWriter._adopted ?? storedProfile({ graph: current });
                const activeProfile = resolveProfile({ profile: profileInput });
                const existingIds = new Set((current.nodes ?? []).map((candidate) => candidate.id));
                const nodeId = resolveOutcomeId({ id, runId, stepId, itemId, title: cleanTitle, existingIds });
                const nodeKind = resolveOutcomeKind({ kind, defaultKind: wb.defaultKind, profile: activeProfile });

                /** @type {Record<string, unknown>} */
                const outcomeMeta = {
                    ...(meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {}),
                    ...(runId !== undefined ? { runId } : {}),
                    ...(stepId !== undefined ? { stepId } : {}),
                    ...(itemId !== undefined ? { itemId } : {}),
                    ...(status !== undefined ? { status } : {}),
                    ...(cleanSupersedes !== null ? { supersedes: cleanSupersedes } : {}),
                    recordedAt
                };

                const baseDerivedFrom = Array.isArray(derivedFrom) ? [...derivedFrom] : [];
                if (cleanSupersedes !== null && existingIds.has(cleanSupersedes) && !baseDerivedFrom.includes(cleanSupersedes)) {
                    baseDerivedFrom.push(cleanSupersedes);
                }

                /** @type {import('./model.mjs').KnowledgeNode} */
                const node = {
                    id: nodeId,
                    kind: nodeKind,
                    label: cleanTitle,
                    text: cleanText,
                    origin: 'authored',
                    derived: true,
                    derivedFrom: baseDerivedFrom,
                    ...(confidence !== undefined ? { confidence } : {}),
                    ...(cleanSupersededBy !== null ? { supersededBy: cleanSupersededBy } : {}),
                    meta: outcomeMeta
                };

                if (resolvedGate !== null && !gateChecked) {
                    const verdict = await resolvedGate.gate({
                        state: {
                            id: node.id,
                            kind: node.kind,
                            title: cleanTitle,
                            text: cleanText,
                            runId: runId ?? null,
                            stepId: stepId ?? null,
                            itemId: itemId ?? null,
                            status: status ?? null
                        },
                        question: {
                            question: `Should outcome "${cleanTitle}" (${node.kind}) be admitted into the knowledge graph? Answer yes or no.`
                        }
                    });
                    assertNotAborted({ signal });
                    gateChecked = true;
                    const decision = verdict?.verdict;
                    const admitted = resolvedGatePolicy === 'open'
                        ? decision !== false
                        : decision === true && verdict?.escalated !== true;
                    if (!admitted) {
                        return {
                            status: 'rejected',
                            admitted: false,
                            id: null,
                            node: null,
                            reason: verdict?.reason ?? (decision == null ? 'gate could not decide' : 'below threshold'),
                            summary: {
                                nodes: current.nodes?.length ?? 0,
                                edges: current.edges?.length ?? 0,
                                errors: 0,
                                warnings: 0
                            },
                            findings: [],
                            promoted: []
                        };
                    }
                }

                const supersededTarget = cleanSupersedes !== null && cleanSupersedes !== nodeId
                    ? (current.nodes ?? []).find((candidate) => candidate.id === cleanSupersedes) ?? null
                    : null;
                const updateNodes = supersededTarget !== null && !isMechanicalNode({ node: supersededTarget })
                    ? [{ id: supersededTarget.id, supersededBy: nodeId }]
                    : [];

                /** @type {import('./model.mjs').KnowledgePatch} */
                const patch = {
                    nodes: [node],
                    ...(updateNodes.length > 0 ? { updateNodes } : {}),
                    ...(Array.isArray(edges) && edges.length > 0 ? { edges } : {})
                };

                try {
                    const saved = /** @type {{status: string, summary: {nodes: number, edges: number, errors: number, warnings: number}, findings: Array<import('./model.mjs').KnowledgeFinding>, promoted: Array<{rel: string, notes: number}>}} */ (
                        await /** @type {Function} */ (activeWriter.save)({ args: patch })
                    );
                    return {
                        status: saved.status,
                        admitted: true,
                        id: node.id,
                        node,
                        summary: saved.summary,
                        findings: saved.findings,
                        promoted: saved.promoted
                    };
                } catch (error) {
                    const staleStore = error instanceof ConfigurationError
                        && /changed underneath/i.test(error.message)
                        && resolvedDir !== null
                        && activeWriter.persist !== false;
                    if (!staleStore || attempt + 1 >= maxAttempts) throw error;
                    const reloaded = buildComponent({
                        access: 'read-write',
                        gate: resolvedGate,
                        gatePolicy: resolvedGatePolicy
                    });
                    if (activeComponent === activeWriter) activeComponent = reloaded;
                    writer = reloaded;
                }
            }
            throw new ConfigurationError({
                message: 'recordOutcome exhausted reload retries after concurrent knowledge store updates.',
                options: { option: 'writeBack' }
            });
        });
    }

    return port;
}

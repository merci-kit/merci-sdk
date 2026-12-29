// @ts-check
/**
 * @file Links between documents — one record, one document, explicit relations.
 * @version 0.32.0
 *
 * @description
 * A record is identified by its document *and* its id. `T1` in one version of an
 * annex and `T1` in the next are two nodes, whatever they have in common, so no
 * value of one can ever be read as a value of the other. What connects documents
 * is always an edge:
 *
 *   references    resolve inside their own document first, then in the others; an
 *                 id several documents hold is linked in each of them;
 *   counterpart   the same id, or the same section of a text, in another document
 *                 whose content matches; the note says what differs, and nothing
 *                 about which came first;
 *   supersededBy  only for documents somebody *stated* to be versions of one
 *                 another. The data can suggest an order; it never decides one.
 *
 * It works on the finished graph, so documents ingested one by one end up linked
 * exactly like documents ingested together.
 */

import { ConfigurationError } from '../../core/errors.mjs';
import { LIMITS } from '../../core/limit-config.mjs';
import { nodeKey } from './build.mjs';
import { MAPPING_KEY, knownId, leavesOf, sameRecords } from './inspect.mjs';
import { isMechanicalNode, mergeEdges, sourceIdentity, statsOf } from './model.mjs';
import { isRetiredNode } from './query.mjs';

/** @typedef {import('./model.mjs').KnowledgeNode} KnowledgeNode */
/** @typedef {import('./model.mjs').KnowledgeEdge} KnowledgeEdge */
/** @typedef {import('./model.mjs').KnowledgeGraph} KnowledgeGraph */

/** The relation between records that carry one id in two documents. */
export const COUNTERPART = 'counterpart';

/** @param {{node: KnowledgeNode}} arg0 */
const documentOf = ({ node }) => String(node.source?.sourceId ?? '');

/** @template T @param {{map: Map<string, Array<T>>, key: string, value: T}} arg0 */
function append({ map, key, value }) {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
}

/** What differs between two records, for a reader who has only the edge.
 * @param {{before: KnowledgeNode, after: KnowledgeNode}} arg0 @returns {string} */
function differencesOf({ before, after }) {
    const [left, right] = [before, after].map((node) => leavesOf({ fields: node.fields ?? {} }));
    const show = (/** @type {unknown} */ value) => (value === undefined ? '—' : typeof value === 'object' ? JSON.stringify(value) : String(value));
    const changes = [...new Set([...left.keys(), ...right.keys()])]
        .filter((name) => show(left.get(name)) !== show(right.get(name)))
        .map((name) => `${name} is ${show(right.get(name))} here, ${show(left.get(name))} there`);
    if ((before.text ?? '') !== (after.text ?? '')) changes.push('text');
    return (changes.length > 0 ? `differs: ${changes.join('; ')}` : 'the same').slice(0, LIMITS.knowledge_shape_fields_chars);
}

/**
 * A caller's version lists as source identities. A name that fits no document,
 * or several, is refused: guessing here would retire the wrong one.
 * @param {{sources: ReadonlyArray<import('./model.mjs').KnowledgeSourceRecord>, versions: ReadonlyArray<ReadonlyArray<string>>}} arg0 @returns {string[][]}
 */
export function statedVersions({ sources, versions }) {
    const seen = new Set();
    return versions.map((list) => list.map((name) => {
        const found = sources.filter((source) => [source.id, source.path, source.name].includes(name) || sourceIdentity({ source }) === sourceIdentity({ source: { id: '', path: name } }));
        const identity = found.length === 1 ? sourceIdentity({ source: found[0] }) : null;
        if (identity === null || seen.has(identity)) {
            const reason = found.length === 0 ? 'no such document' : found.length > 1 ? 'several documents have that name, use the path' : 'it is listed twice';
            throw new ConfigurationError({ message: `versions names '${name}': ${reason}.`, options: { option: 'versions' } });
        }
        seen.add(identity);
        return identity;
    }));
}

/**
 * Retires the older documents of each stated version list as a whole: a node
 * points at what replaces it in the newest document, and one with no successor
 * there is deprecated. The statement stays on the graph and holds for later
 * ingests.
 * @param {{graph: KnowledgeGraph, versions: ReadonlyArray<ReadonlyArray<string>>|null}} arg0 @returns {void}
 */
function applyVersions({ graph, versions }) {
    const sources = graph.sources ?? [];
    if (versions) {
        const stated = statedVersions({ sources, versions });
        const touched = new Set((graph.versions ?? []).flat());
        const ids = new Set(sources.filter((source) => touched.has(sourceIdentity({ source }))).map((source) => source.id));
        for (const node of graph.nodes) {
            if (!ids.has(documentOf({ node })) || !isMechanicalNode({ node })) continue;
            delete node.status;
            if (!node.annotations?.includes('supersededBy')) delete node.supersededBy;
        }
        graph.versions = stated;
    }
    const idOf = new Map(sources.map((source) => [sourceIdentity({ source }), source.id]));
    for (const list of graph.versions ?? []) {
        // A document that left the graph takes no part; the others keep their order.
        const present = list.flatMap((identity) => idOf.get(identity) ?? []);
        const newest = present.pop();
        if (newest === undefined || present.length === 0) continue;
        /** @type {Map<string, Array<KnowledgeNode>>} */
        const heirs = new Map();
        const names = (/** @type {KnowledgeNode} */ node) => (node.source?.key !== undefined ? [`key ${node.kind} ${node.source.key}`]
            : node.source?.anchor === 'document' ? ['document'] : [`same ${nodeKey({ node })}`, `label ${node.kind} ${node.label}`]);
        const older = new Set(present);
        for (const node of graph.nodes) if (documentOf({ node }) === newest && isMechanicalNode({ node })) for (const key of names(node)) append({ map: heirs, key, value: node });
        for (const node of graph.nodes) {
            if (!older.has(documentOf({ node })) || !isMechanicalNode({ node }) || node.annotations?.includes('supersededBy')) continue;
            const heir = names(node).map((key) => heirs.get(key)).find((found) => found?.length === 1)?.[0];
            delete node.status;
            delete node.supersededBy;
            if (heir) node.supersededBy = heir.id;
            else node.status = 'deprecated';
        }
    }
}

/**
 * Links every record to its counterparts in other documents. Each document is
 * compared with the ones before it, nearest first, until its ids are accounted
 * for; a pair whose content does not match shares ids and nothing else.
 * @param {{graph: KnowledgeGraph, records: ReadonlyArray<KnowledgeNode>, kindOf: (node: KnowledgeNode) => string}} arg0
 * @returns {Array<Omit<KnowledgeEdge, 'id'>>}
 */
function counterparts({ graph, records, kindOf }) {
    const rank = new Map((graph.sources ?? []).map((source, index) => [source.id, index]));
    const identity = new Map((graph.sources ?? []).map((source) => [source.id, sourceIdentity({ source })]));
    const chain = new Map((graph.versions ?? []).flatMap((list, index) => list.map((entry) => [entry, index])));
    const stated = (/** @type {{left: string, right: string}} */ { left, right }) => {
        const at = chain.get(identity.get(left) ?? '');
        return at !== undefined && at === chain.get(identity.get(right) ?? '');
    };
    /** @type {Map<string, Map<string, Map<string, KnowledgeNode>>>} */
    const kinds = new Map();
    for (const node of records) {
        const key = node.source?.key;
        if (key === undefined) continue;
        const kind = kindOf(node);
        if (!kinds.has(kind)) kinds.set(kind, new Map());
        const documents = /** @type {Map<string, Map<string, KnowledgeNode>>} */ (kinds.get(kind));
        if (!documents.has(documentOf({ node }))) documents.set(documentOf({ node }), new Map());
        const held = /** @type {Map<string, KnowledgeNode>} */ (documents.get(documentOf({ node })));
        if (!held.has(key)) held.set(key, node);
    }
    /** @type {Array<Omit<KnowledgeEdge, 'id'>>} */
    const edges = [];
    for (const documents of kinds.values()) {
        const ordered = [...documents.keys()].sort((left, right) => (rank.get(left) ?? 0) - (rank.get(right) ?? 0));
        /** @type {Map<string, Array<string>>} */
        const holders = new Map();
        for (const document of ordered) {
            const mine = /** @type {Map<string, KnowledgeNode>} */ (documents.get(document));
            const open = new Set([...mine.keys()].filter((key) => holders.has(key)));
            const before = [...new Set([...open].flatMap((key) => holders.get(key) ?? []))].sort((left, right) => (rank.get(right) ?? 0) - (rank.get(left) ?? 0));
            for (const other of before) {
                if (open.size === 0) break;
                const theirs = /** @type {Map<string, KnowledgeNode>} */ (documents.get(other));
                if (![...open].some((key) => theirs.has(key))) continue;
                const shared = [...mine.keys()].filter((key) => theirs.has(key));
                const pairs = shared.map((key) => /** @type {[KnowledgeNode, KnowledgeNode]} */ ([theirs.get(key), mine.get(key)]));
                const versions = stated({ left: document, right: other });
                // A retired document answers for its successors only.
                if (!versions && pairs.some((pair) => pair.some((node) => isRetiredNode({ node })))) continue;
                if (!versions && !sameRecords({ keys: shared, pairs: pairs.map(([left, right]) => [contentOf({ node: left }), contentOf({ node: right })]) })) continue;
                for (const [left, right] of pairs) {
                    const key = String(right.source?.key);
                    if (!open.delete(key)) continue;
                    edges.push({ from: right.id, to: left.id, rel: COUNTERPART, origin: 'mechanical', confidence: 'high', note: `${key} in another document: ${differencesOf({ before: left, after: right })}` });
                }
            }
            for (const key of mine.keys()) append({ map: holders, key, value: document });
        }
    }
    return edges;
}

/** @param {{left: ReadonlyMap<string, number>, right: ReadonlyMap<string, number>}} arg0 @returns {number} shared words, 0..1 */
function likeness({ left, right }) {
    let shared = 0;
    let all = 0;
    for (const [word, times] of left) { shared += Math.min(times, right.get(word) ?? 0); all += times; }
    for (const times of right.values()) all += times;
    return all === 0 ? 0 : (2 * shared) / all;
}

/**
 * Links the sections of texts that are versions or copies of one another. Two
 * texts match when the sections they both have say mostly the same; a shared
 * title such as "Payment" is not enough.
 * @param {{graph: KnowledgeGraph}} arg0 @returns {Array<Omit<KnowledgeEdge, 'id'>>}
 */
function sectionCounterparts({ graph }) {
    /** @typedef {{node: KnowledgeNode, blocks: Array<string>, words: Map<string, number>}} Section */
    const byId = new Map(graph.nodes.map((node) => [node.id, node]));
    /** @type {Map<string, Map<string, Section|null>>} */
    const documents = new Map();
    /** @type {Map<string, Section>} */
    const sections = new Map();
    for (const node of graph.nodes) {
        const id = documentOf({ node });
        if (!isMechanicalNode({ node }) || node.text || node.source?.collection !== undefined || !node.id.startsWith(`${id}-s-`)) continue;
        const title = String(node.label ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
        const held = documents.get(id) ?? new Map();
        documents.set(id, held);
        const section = { node, blocks: [], words: new Map() };
        // A title used twice names neither section.
        held.set(title, held.has(title) ? null : section);
        sections.set(node.id, section);
    }
    if (documents.size < 2) return [];
    for (const edge of graph.edges) {
        const section = edge.rel === 'contains' ? sections.get(edge.from) : undefined;
        const block = section && byId.get(edge.to);
        if (!section || !block?.text || block.source?.collection !== undefined) continue;
        section.blocks.push(block.text);
        for (const word of block.text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) section.words.set(word, (section.words.get(word) ?? 0) + 1);
    }
    const stated = new Map((graph.versions ?? []).flatMap((list, index) => list.map((entry) => [entry, index])));
    const chain = new Map((graph.sources ?? []).map((source) => [source.id, stated.get(sourceIdentity({ source }))]));
    const order = (graph.sources ?? []).map((source) => source.id).filter((id) => documents.has(id));
    const brief = (/** @type {Array<string>} */ blocks) => blocks.map((block) => `"${block.replace(/\s+/g, ' ')}"`).join(' ').slice(0, LIMITS.knowledge_shape_fields_chars / 2) || 'nothing';
    /** @type {Array<Omit<KnowledgeEdge, 'id'>>} */
    const edges = [];
    for (const [at, id] of order.entries()) {
        const mine = /** @type {Map<string, Section|null>} */ (documents.get(id));
        for (let before = at - 1; before >= 0; before--) {
            const theirs = /** @type {Map<string, Section|null>} */ (documents.get(order[before]));
            const pairs = [...mine].flatMap(([title, right]) => { const left = theirs.get(title); return left && right && (left.blocks.length > 0 || right.blocks.length > 0) ? [{ left, right }] : []; });
            if (pairs.length === 0) continue;
            const versions = chain.get(id) !== undefined && chain.get(id) === chain.get(order[before]);
            if (!versions && (pairs.some(({ left, right }) => isRetiredNode({ node: left.node }) || isRetiredNode({ node: right.node }))
                || pairs.reduce((sum, { left, right }) => sum + likeness({ left: left.words, right: right.words }), 0) / pairs.length < 0.6)) continue;
            for (const { left, right } of pairs) {
                const gone = left.blocks.filter((block) => !right.blocks.includes(block));
                const came = right.blocks.filter((block) => !left.blocks.includes(block));
                const change = gone.length + came.length === 0 ? 'the same' : `differs: ${brief(came)} here, ${brief(gone)} there`;
                edges.push({ from: right.node.id, to: left.node.id, rel: COUNTERPART, origin: 'mechanical', confidence: 'high', note: `${right.node.label} in another document: ${change}` });
            }
            break;
        }
    }
    return edges;
}

/** Everything a record says apart from its id, prose included. @type {WeakMap<KnowledgeNode, Map<string, unknown>>} */
const CONTENT = new WeakMap();

/** @param {{node: KnowledgeNode}} arg0 @returns {Map<string, unknown>} */
function contentOf({ node }) {
    let content = CONTENT.get(node);
    if (!content) {
        content = new Map([...leavesOf({ fields: node.fields ?? {} })].filter(([, value]) => typeof value === 'object' || String(value) !== node.source?.key));
        if (node.text) content.set('\u0000text', node.text);
        CONTENT.set(node, content);
    }
    return content;
}

/**
 * Edges for what the fields of a record refer to.
 * @param {{records: ReadonlyArray<KnowledgeNode>, graph: KnowledgeGraph, plans: ReadonlyMap<string, import('./shape.mjs').CollectionShape>, matched: ReadonlySet<string>}} arg0
 * @returns {Array<Omit<KnowledgeEdge, 'id'>>}
 */
function references({ records, graph, plans, matched }) {
    /** @type {Map<string, Array<KnowledgeNode>>} */
    const byCollection = new Map();
    for (const node of records) append({ map: byCollection, key: String(node.source?.collection), value: node });
    const roots = new Map(graph.nodes.filter((node) => node.source?.anchor === 'document').map((node) => [documentOf({ node }), node.id]));
    const names = new Map((graph.sources ?? []).map((source) => [source.id, source.name ?? source.id]));
    /** @type {Map<string, Map<string, Array<KnowledgeNode>>>} */
    const indexes = new Map();
    const holdersOf = (/** @type {{to: string, key: string, value: string}} */ { to, key, value }) => {
        const name = `${to}\u0000${key}`;
        let index = indexes.get(name);
        if (!index) {
            index = new Map();
            for (const node of byCollection.get(to) ?? []) {
                const held = key === MAPPING_KEY ? node.source?.key : leavesOf({ fields: node.fields ?? {} }).get(key);
                if (held !== undefined && held !== null) append({ map: index, key: String(held), value: node });
            }
            indexes.set(name, index);
        }
        return index.get(value) ?? [];
    };
    /** @type {Array<Omit<KnowledgeEdge, 'id'>>} */
    const edges = [];
    for (const node of records) {
        const document = documentOf({ node });
        for (const relation of plans.get(String(node.source?.collection))?.relations ?? []) {
            const raw = leavesOf({ fields: node.fields ?? {} }).get(relation.field);
            for (const value of (Array.isArray(raw) ? raw : [raw]).filter((entry) => entry !== undefined && entry !== null).map(String)) {
                const all = holdersOf({ ...relation, value });
                const own = all.find((candidate) => documentOf({ node: candidate }) === document);
                // History keeps its own references and takes part in nothing new.
                if (!own && isRetiredNode({ node })) continue;
                const live = [...new Map(all.filter((candidate) => !isRetiredNode({ node: candidate })).reverse().map((candidate) => [documentOf({ node: candidate }), candidate])).values()].reverse();
                const targets = own ? [own] : live.length > 0 ? live : all.slice(-1);
                const edge = { from: node.id, rel: relation.rel, origin: 'mechanical', note: `${relation.field} = ${value}` };
                if (targets.length === 0) edges.push({ ...edge, to: roots.get(document) ?? node.id, confidence: 'low', unresolved: true, targetAnchor: value });
                else if (targets.length === 1) edges.push({ ...edge, to: targets[0].id, confidence: 'high' });
                // Several documents hold the id: name each, choose none.
                else for (const target of targets) edges.push({ ...edge, to: target.id, confidence: matched.has(target.id) ? 'medium' : 'low', note: `${edge.note} in ${names.get(documentOf({ node: target }))}, one of ${targets.length} documents with that id` });
            }
        }
    }
    return edges;
}

/**
 * Connects the documents of a graph. Safe to run again after every change: it
 * first takes back the edges it wrote before, and never touches authored ones.
 * @param {{graph: KnowledgeGraph, shape?: import('./shape.mjs').KnowledgeShape|null, versions?: ReadonlyArray<ReadonlyArray<string>>|null}} arg0 -
 *   `versions` lists documents that replace one another, oldest first, by path,
 *   name or source id. Omit it to keep what was stated before.
 * @returns {KnowledgeGraph} the same graph
 */
export function linkDocuments({ graph, shape = null, versions = null }) {
    applyVersions({ graph, versions });
    const records = graph.nodes.filter((node) => node.source?.collection !== undefined && isMechanicalNode({ node }));
    // An older store may hold a vocabulary that cannot say `counterpart`.
    const known = graph.profileDefinition?.relations;
    const sayable = !known || known.includes(COUNTERPART);
    const texts = sayable ? sectionCounterparts({ graph }) : [];
    if (records.length === 0 && texts.length === 0 && !graph.edges.some((edge) => edge.rel === COUNTERPART)) return graph;
    const plans = new Map((shape?.collections ?? []).map((plan) => [plan.id, plan]));
    // A record read before its collection got a wider name joins it now.
    for (const node of plans.size > 0 ? records : []) {
        const source = /** @type {NonNullable<KnowledgeNode['source']>} */ (node.source);
        if (!plans.has(String(source.collection))) source.collection = knownId({ id: String(source.collection), fields: [...leavesOf({ fields: node.fields ?? {} }).keys()], collections: [...plans.values()] });
    }
    const byId = new Map(records.map((node) => [node.id, node]));
    const mine = (/** @type {KnowledgeEdge} */ edge) => {
        const from = byId.get(edge.from);
        if ((edge.origin ?? 'mechanical') !== 'mechanical') return false;
        if (edge.rel === COUNTERPART) return true;
        if (!from) return false;
        return (plans.get(String(from.source?.collection))?.relations ?? []).some((relation) => relation.rel === edge.rel && String(edge.note).startsWith(`${relation.field} = `));
    };
    const same = !sayable ? [] : counterparts({ graph, records, kindOf: (node) => plans.get(String(node.source?.collection))?.kind ?? node.kind });
    const matched = new Set(same.flatMap((edge) => [edge.from, edge.to]));
    const surfaces = (/** @type {Omit<KnowledgeEdge, 'id'>} */ edge) => ({ ...edge, ...(byId.get(edge.from)?.surface === 'data' ? { surface: 'data' } : {}) });
    graph.edges = mergeEdges({
        existing: graph.edges.filter((edge) => !mine(edge)),
        incoming: /** @type {Array<KnowledgeEdge>} */ ([...references({ records, graph, plans, matched }), ...same, ...texts].map(surfaces))
    });
    graph.stats = statsOf({ nodes: graph.nodes, edges: graph.edges });
    return graph;
}

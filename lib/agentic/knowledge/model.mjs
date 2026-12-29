// @ts-check
/**
 * @file Knowledge graph model — node kinds, relation vocabulary, validation,
 * patching and identity. Pure: no I/O, no model calls.
 * @version 0.25.0
 *
 * @description
 * The canonical store is `graph.json`: typed `nodes` and `edges` over
 * `sources`, an abstract *semantic* graph rather than a syntax tree. The
 * relation set is fixed at a core plus a namespaced escape (`x-<label>`) that
 * must carry a `note`, so the vocabulary can grow with the content without
 * losing machine-checkable meaning.
 *
 * Two invariants carry the whole design and are enforced here, not by
 * convention:
 *   1. every node has a `source` pointer or `derived: true` (never neither);
 *   2. every semantic edge explains itself with a `note`.
 *
 * Ported from the `decompose` skill's `legalgraph/v1` (field-compatible), with
 * three additions: an `origin` marker on edges, optional evidence `tier`, and
 * the wiki-facing node attributes (`when`/`notFor`/`boundaries`/`procedure`/
 * `epoch`) that a plain graph dump cannot carry.
 */

import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { ConfigurationError } from '../../core/errors.mjs';
import { LIMITS } from '../../core/limit-config.mjs';
import { HIERARCHY_RELATIONS, hierarchyOf } from './hierarchy.mjs';

/** Schema id carried by `graph.json`. */
export const KNOWLEDGE_SCHEMA = 'merci.knowledge/v1';

/** The schema id the legal-skills toolchain writes; accepted on import. */
export const LEGAL_GRAPH_SCHEMA = 'legalgraph/v1';

/** Current model version, bumped when a field changes meaning. */
export const KNOWLEDGE_VERSION = 1;

/**
 * A pointer to the exact place in a source a node came from.
 * @typedef {Object} KnowledgeSourceRef
 * @property {string} sourceId
 * @property {number} [start]
 * @property {number} [end]
 * @property {number} [line]
 * @property {string} [anchor]
 * @property {string} [collection] - the shape's collection a record belongs to
 * @property {string} [key] - the record's id inside this document; with `sourceId` it is the record's identity
 * @property {string} [path]
 * @property {string} [sha] - sha256 of the cited slice, stamped at authorship
 */

/**
 * One node of the graph.
 * @typedef {Object} KnowledgeNode
 * @property {string} id
 * @property {string} kind
 * @property {string} [label]
 * @property {string} [text]
 * @property {string} [summary]
 * @property {Record<string, unknown>} [meta]
 * @property {Record<string, unknown>} [fields] - the record's own data; its names come from the source, not from the SDK
 * @property {string[]} [notices] - what the builder could not take from this source, reported by the validator
 * @property {string} [salience]
 * @property {string} [confidence]
 * @property {string} [tier]
 * @property {KnowledgeSourceRef} [source]
 * @property {boolean} [derived]
 * @property {string[]} [derivedFrom]
 * @property {'mechanical'|'computed'|'authored'} [origin] - who owns the node
 * @property {string[]} [annotations] - patchable fields the agent changed
 * @property {string[]} [terms]
 * @property {string[]} [tags]
 * @property {string} [surface]
 * @property {string} [when]
 * @property {string[]} [notFor]
 * @property {string[]} [boundaries]
 * @property {string[]} [procedure]
 * @property {string} [epoch]
 * @property {number} [timestamp]
 * @property {number[]} [embedding]
 * @property {number} [score]
 * @property {string} [key] - content key, stable under reordering
 * @property {string[]} [headingPath] - ancestor section titles, root → nearest
 * @property {'draft'|'stable'|'deprecated'} [status] - OKF lifecycle
 * @property {string} [staleAfter] - OKF `stale_after`, an RFC 3339 instant
 * @property {string} [supersededBy] - OKF `superseded_by`, a path
 * @property {string} [validFrom] - internal validity window, RFC 3339
 * @property {string} [validTo] - internal validity window, RFC 3339 (exclusive)
 * @property {Array<{by: string, at: string}>} [verified] - OKF verification events
 * @property {string} [generatedBy] - OKF `generated.by` actor
 * @property {string} [generatedAt] - OKF `generated.at`, the last meaningful change
 * @property {string} [okfType] - the original OKF `type` when it maps to a kind
 * @property {string} [okfStatus] - an unknown OKF status, kept verbatim while the node reads as draft
 * @property {Record<string, unknown>} [okfExtras] - unknown OKF keys, kept for a lossless rewrite
 */

/**
 * One edge of the graph. `origin` says whether a parse, a formula or a
 * judgement produced it.
 * @typedef {Object} KnowledgeEdge
 * @property {string} id
 * @property {string} from
 * @property {string} to
 * @property {string} rel
 * @property {string} [note]
 * @property {string} [origin]
 * @property {number} [weight]
 * @property {string[]} [why]
 * @property {string[]} [kinds]
 * @property {string} [confidence]
 * @property {string} [surface]
 * @property {boolean} [unresolved]
 * @property {string} [targetAnchor]
 * @property {'positive'|'negative'} [polarity]
 * @property {string} [condition] - node id the assertion depends on
 * @property {Array<{sourceId: string, note?: string}>} [evidence]
 */

/** A source document recorded on the graph.
 * @typedef {Object} KnowledgeSourceRecord
 * @property {string} id
 * @property {string|null} [path]
 * @property {string} [name]
 * @property {number} [chars]
 * @property {string} [sha256]
 * @property {string} [resource] - the original OKF resource string, when imported
 */

/** Record of a deleted or merged authored node, preventing silent resurrection.
 * @typedef {Object} KnowledgeTombstone
 * @property {string} id
 * @property {string} deletedAt
 * @property {string} [kind]
 * @property {string} [reason]
 * @property {string} [mergedInto]
 */

/** The graph envelope, as persisted to `graph.json`.
 * @typedef {Object} KnowledgeGraph
 * @property {string} [schema]
 * @property {number} [version]
 * @property {string} [tool]
 * @property {string} [title]
 * @property {string} [profile]
 * @property {{name?: string, kinds: Array<string>, relations: Array<string>, levels?: Array<string>, constraints?: ProfileConstraints}} [profileDefinition]
 * @property {{levels?: string[], levelKinds?: Record<number, string>}} [hierarchy]
 * @property {string} [createdAt]
 * @property {string} [updatedAt]
 * @property {string} [sha]
 * @property {KnowledgeSourceRecord[]} sources
 * @property {KnowledgeNode[]} nodes
 * @property {KnowledgeEdge[]} edges
 * @property {KnowledgeTombstone[]} [tombstones]
 * @property {{nodes?: number, edges?: number, kinds?: Record<string, number>, relations?: Record<string, number>, coverage?: number}} [stats]
 * @property {{status: string, sha: string, kinds: number, relations: number}} [ontology]
 * @property {string[][]} [versions] - documents somebody stated to replace one another, oldest first, by source identity
 * @property {string} [builtAt] - when the corpus cache last rebuilt it
 * @property {string} [cacheKey] - the corpus key the build was made from
 * @property {{version?: string, description?: string, license?: string}} [okf] - OKF bundle metadata
 */

/** A patch the agent may write. It can add and remove, never reshape the vocabulary.
 * @typedef {Object} KnowledgePatch
 * @property {KnowledgeNode[]} [nodes]
 * @property {Array<Partial<KnowledgeEdge> & {from: string, to: string, rel: string}>} [edges]
 * @property {Array<{id: string, tags?: string[], terms?: string[], salience?: string, label?: string, confidence?: string, tier?: string, boundaries?: string[], origin?: 'authored'|'computed', supersededBy?: string}>} [updateNodes]
 * @property {string[]} [removeNodes]
 * @property {string[]} [removeEdges]
 * @property {string} [title]
 * @property {boolean} [restoreTombstoned]
 */

/**
 * One validation finding.
 * @typedef {Object} KnowledgeFinding
 * @property {'error'|'warning'} severity
 * @property {string} code
 * @property {string} message
 * @property {Array<string>} [ids]
 */

/** Salience ladder, most to least load-bearing. */
export const SALIENCE = Object.freeze(['core', 'scope', 'support', 'fluff']);

/** OKF lifecycle values; a missing value means `stable`. */
export const OKF_STATUSES = Object.freeze(['draft', 'stable', 'deprecated']);

/** Confidence ladder. */
export const CONFIDENCE = Object.freeze(['high', 'medium', 'low']);

/**
 * The only ids a node may carry. A wiki renderer turns an id into a filename, so
 * an id is a path segment: no separators, no traversal, no control characters.
 */
export const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * @param {{id: unknown}} arg0 -
 * @returns {boolean}
 */
export function isSafeId({ id }) {
    return typeof id === 'string' && SAFE_ID.test(id);
}

/** Evidence tiers, from the legal corpus (`F`ull-text verified → `P`rovisional). */
export const TIERS = Object.freeze(['F', 'A', 'R', 'P']);

/** Where an edge came from: a parse, a formula, or a judgement. */
export const EDGE_ORIGINS = Object.freeze(['mechanical', 'computed', 'authored']);

/**
 * The shapes an edge may take beyond "A rel B".
 *
 * - `binary`      — the plain assertion;
 * - `negative`    — `polarity: 'negative'`: the relation is asserted *not* to
 *                   hold (a rejected defence, a boundary);
 * - `conditional` — `condition: <nodeId>`: the assertion holds only under that
 *                   condition node;
 * - `evidenced`   — `evidence: [{sourceId}]`: several sources carry one edge,
 *                   instead of one duplicate edge per source.
 *
 * A shape is a closed menu: each one costs a validator rule, a renderer rule and
 * a traversal decision, so shapes are not invented at runtime.
 */
export const EDGE_SHAPES = Object.freeze(['binary', 'negative', 'conditional', 'evidenced']);

/** The only values `edge.polarity` may take. */
export const EDGE_POLARITIES = Object.freeze(['positive', 'negative']);

/**
 * Relations a structural/doc parse or an author may use without a note.
 * `x-<label>` is the only way to add one, and it must carry a note.
 */
export const CORE_RELATIONS = Object.freeze([
    'contains', 'part_of', 'defines', 'uses', 'mentions', 'references', 'obliges',
    'permits', 'prohibits', 'grants', 'conditions', 'excepts', 'remedies',
    'duplicates', 'conflicts_with', 'depends_on', 'qualifies', 'interprets',
    'demarcates', 'inhibits', 'couples', 'supports', 'answers', 'same_as', 'derived_from',
    'counterpart'
]);

/**
 * Semantic relations assert a reading, so they need a note. A relation appears in
 * exactly one of the two classes: `depends_on` is a judgement (who says A depends
 * on B?), `defines` and `mentions` are proved by the parse. The admission gate
 * admits every non-structural relation, not only these; this list still decides
 * which relations require a note.
 */
export const SEMANTIC_RELATIONS = Object.freeze([
    'uses', 'obliges', 'permits', 'prohibits', 'grants', 'conditions',
    'excepts', 'remedies', 'duplicates', 'conflicts_with', 'qualifies',
    'interprets', 'demarcates', 'inhibits', 'couples', 'supports', 'answers',
    'same_as', 'depends_on'
]);

/** Relations that expand freely during traversal (structure, not judgement). */
export const STRUCTURAL_RELATIONS = Object.freeze(['contains', 'part_of', 'defines', 'references', 'derived_from', 'mentions']);

/**
 * @typedef {{ domain?: readonly string[], range?: readonly string[], cardinality?: 'one' | 'many' }} RelationConstraint
 * @typedef {{ required?: readonly string[] }} KindConstraint
 * @typedef {{ relations?: Readonly<Record<string, RelationConstraint>>, kinds?: Readonly<Record<string, KindConstraint>> }} ProfileConstraints
 */

/**
 * @typedef {Object} KnowledgeProfile
 * @property {string} name
 * @property {ReadonlyArray<string>} kinds
 * @property {ReadonlyArray<string>} relations
 * @property {ReadonlyArray<string>} [levels] - optional root-to-leaf structural kind names
 * @property {ProfileConstraints} [constraints] - optional per-relation and per-kind schema constraints
 */

/** Domain-neutral vocabulary: documents, claims, evidence, work items. */
export const GENERIC_PROFILE = Object.freeze({
    name: 'generic',
    kinds: Object.freeze([
        'document', 'section', 'subsection', 'paragraph', 'statement', 'definition',
        'obligation', 'permission', 'prohibition', 'condition',
        'question', 'answer', 'fact', 'claim', 'evidence', 'issue', 'concept',
        'task', 'step', 'episode', 'artifact', 'note', 'source', 'boundary',
        'part', 'book', 'chapter', 'article'
    ]),
    relations: CORE_RELATIONS
});

/** The legal vocabulary the existing corpus uses (`legalgraph/v1`). */
export const LEGAL_PROFILE = Object.freeze({
    name: 'legal',
    kinds: Object.freeze([
        'document', 'part', 'section', 'subsection', 'paragraph', 'definition',
        'obligation', 'permission', 'prohibition', 'right', 'condition',
        'exception', 'remedy', 'fact', 'issue', 'concept', 'evidence',
        'question', 'answer', 'note', 'source', 'boundary'
    ]),
    relations: CORE_RELATIONS
});

/** Every shipped profile by name. */
export const PROFILES = Object.freeze({
    [GENERIC_PROFILE.name]: GENERIC_PROFILE,
    [LEGAL_PROFILE.name]: LEGAL_PROFILE
});

/** Segments forbidden in dot-path required field declarations. */
const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Validates and canonicalises optional per-relation and per-kind schema
 * constraints against a vocabulary's `kinds` and `relations`. Returns
 * `undefined` when no constraints are declared so omitted constraints leave
 * serialised shapes and hashes byte-identical.
 * @param {{constraints?: unknown, kinds: ReadonlyArray<string>, relations: ReadonlyArray<string>, freeze?: boolean}} arg0 -
 * @returns {ProfileConstraints|undefined}
 */
export function normalizeConstraints({ constraints, kinds, relations, freeze = false }) {
    if (constraints === undefined || constraints === null) return undefined;
    if (typeof constraints !== 'object' || Array.isArray(constraints)) {
        throw new ConfigurationError({ message: 'Knowledge profile constraints must be an object.', options: { option: 'constraints' } });
    }
    const raw = /** @type {Record<string, unknown>} */ (constraints);
    for (const key of Object.keys(raw)) {
        if (key !== 'relations' && key !== 'kinds') {
            throw new ConfigurationError({ message: `Unknown knowledge constraint section '${key}'. Expected 'relations' or 'kinds'.`, options: { option: 'constraints' } });
        }
    }
    const kindSet = new Set(kinds);
    const relationSet = new Set(relations);
    /** @type {Record<string, RelationConstraint>} */
    const normalizedRelations = {};
    if (raw.relations !== undefined) {
        if (!raw.relations || typeof raw.relations !== 'object' || Array.isArray(raw.relations)) {
            throw new ConfigurationError({ message: 'Knowledge constraints.relations must be an object.', options: { option: 'constraints' } });
        }
        const rawRels = /** @type {Record<string, unknown>} */ (raw.relations);
        for (const rel of Object.keys(rawRels).sort()) {
            if (!relationSet.has(rel)) {
                throw new ConfigurationError({ message: `Unknown relation '${rel}' in constraints.relations.`, options: { option: 'constraints' } });
            }
            const rule = rawRels[rel];
            if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
                throw new ConfigurationError({ message: `Constraint for relation '${rel}' must be an object.`, options: { option: 'constraints' } });
            }
            const rawRule = /** @type {Record<string, unknown>} */ (rule);
            for (const key of Object.keys(rawRule)) {
                if (key !== 'domain' && key !== 'range' && key !== 'cardinality') {
                    throw new ConfigurationError({ message: `Unknown constraint option '${key}' on relation '${rel}'.`, options: { option: 'constraints' } });
                }
            }
            /** @type {{domain?: readonly string[], range?: readonly string[], cardinality?: 'one'|'many'}} */
            const entry = {};
            for (const end of /** @type {const} */ (['domain', 'range'])) {
                if (rawRule[end] === undefined) continue;
                if (!Array.isArray(rawRule[end])) {
                    throw new ConfigurationError({ message: `Constraint '${rel}.${end}' must be an array of kind names.`, options: { option: 'constraints' } });
                }
                /** @type {Array<string>} */
                const list = [];
                for (const kind of rawRule[end]) {
                    if (typeof kind !== 'string' || !kindSet.has(kind)) {
                        throw new ConfigurationError({ message: `Unknown kind '${String(kind)}' in constraint '${rel}.${end}'.`, options: { option: 'constraints' } });
                    }
                    list.push(kind);
                }
                const unique = [...new Set(list)].sort();
                if (unique.length > 0) entry[end] = freeze ? Object.freeze(unique) : unique;
            }
            if (rawRule.cardinality !== undefined) {
                if (rawRule.cardinality !== 'one' && rawRule.cardinality !== 'many') {
                    throw new ConfigurationError({ message: `Invalid cardinality '${String(rawRule.cardinality)}' on relation '${rel}'. Expected 'one' or 'many'.`, options: { option: 'constraints' } });
                }
                entry.cardinality = rawRule.cardinality;
            }
            if (Object.keys(entry).length > 0) {
                normalizedRelations[rel] = freeze ? Object.freeze(entry) : entry;
            }
        }
    }

    /** @type {Record<string, KindConstraint>} */
    const normalizedKinds = {};
    if (raw.kinds !== undefined) {
        if (!raw.kinds || typeof raw.kinds !== 'object' || Array.isArray(raw.kinds)) {
            throw new ConfigurationError({ message: 'Knowledge constraints.kinds must be an object.', options: { option: 'constraints' } });
        }
        const rawKinds = /** @type {Record<string, unknown>} */ (raw.kinds);
        for (const kind of Object.keys(rawKinds).sort()) {
            if (!kindSet.has(kind)) {
                throw new ConfigurationError({ message: `Unknown kind '${kind}' in constraints.kinds.`, options: { option: 'constraints' } });
            }
            const rule = rawKinds[kind];
            if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
                throw new ConfigurationError({ message: `Constraint for kind '${kind}' must be an object.`, options: { option: 'constraints' } });
            }
            const rawRule = /** @type {Record<string, unknown>} */ (rule);
            for (const key of Object.keys(rawRule)) {
                if (key !== 'required') {
                    throw new ConfigurationError({ message: `Unknown constraint option '${key}' on kind '${kind}'.`, options: { option: 'constraints' } });
                }
            }
            if (rawRule.required !== undefined) {
                if (!Array.isArray(rawRule.required)) {
                    throw new ConfigurationError({ message: `Constraint '${kind}.required' must be an array of non-empty field names.`, options: { option: 'constraints' } });
                }
                /** @type {Array<string>} */
                const fields = [];
                for (const field of rawRule.required) {
                    if (typeof field !== 'string') {
                        throw new ConfigurationError({ message: `Required field on kind '${kind}' must be a non-empty string.`, options: { option: 'constraints' } });
                    }
                    const trimmed = field.trim();
                    const segments = trimmed.split('.');
                    if (!trimmed || segments.some((seg) => seg.length === 0 || seg !== seg.trim() || FORBIDDEN_PATH_SEGMENTS.has(seg))) {
                        throw new ConfigurationError({ message: `Invalid required field path '${field}' on kind '${kind}'.`, options: { option: 'constraints' } });
                    }
                    fields.push(trimmed);
                }
                const unique = [...new Set(fields)].sort();
                if (unique.length > 0) {
                    const entry = { required: freeze ? Object.freeze(unique) : unique };
                    normalizedKinds[kind] = freeze ? Object.freeze(entry) : entry;
                }
            }
        }
    }

    const hasRelations = Object.keys(normalizedRelations).length > 0;
    const hasKinds = Object.keys(normalizedKinds).length > 0;
    if (!hasRelations && !hasKinds) return undefined;
    /** @type {ProfileConstraints} */
    const result = {
        ...(hasRelations ? { relations: freeze ? Object.freeze(normalizedRelations) : normalizedRelations } : {}),
        ...(hasKinds ? { kinds: freeze ? Object.freeze(normalizedKinds) : normalizedKinds } : {})
    };
    return freeze ? Object.freeze(result) : result;
}

/**
 * Resolves a profile by name, or accepts a caller-supplied shape.
 * @param {{profile?: string|object|null}} arg0 -
 * @returns {KnowledgeProfile}
 */
export function resolveProfile({ profile = null } = {}) {
    if (!profile) return GENERIC_PROFILE;
    if (typeof profile === 'string') {
        const found = /** @type {Record<string, KnowledgeProfile>} */ (PROFILES)[profile];
        if (!found) throw new Error(`Unknown knowledge profile '${profile}'. Known: ${Object.keys(PROFILES).join(', ')}.`);
        return found;
    }
    const shaped = /** @type {KnowledgeProfile} */ (profile);
    if (!Array.isArray(shaped.kinds) || shaped.kinds.length === 0) {
        throw new Error('A knowledge profile needs a non-empty kinds array.');
    }
    let levels;
    if (shaped.levels !== undefined) {
        if (!Array.isArray(shaped.levels) || shaped.levels.some((level) => typeof level !== 'string' || level.trim().length === 0)) {
            throw new Error('Knowledge profile levels must be an array of non-empty kind names.');
        }
        levels = Object.freeze(shaped.levels.map((level) => level.trim()));
    }
    const kinds = Object.freeze([...shaped.kinds]);
    const relations = Object.freeze([...(shaped.relations ?? CORE_RELATIONS)]);
    const constraints = normalizeConstraints({ constraints: shaped.constraints, kinds, relations, freeze: true });
    return {
        name: String(shaped.name ?? 'custom'),
        kinds,
        relations,
        ...(levels ? { levels } : {}),
        ...(constraints ? { constraints } : {})
    };
}

/**
 * The serialisable vocabulary shape written into `graph.json` and `manifest.json`.
 * @param {{profile: KnowledgeProfile}} arg0 -
 * @returns {{name: string, kinds: Array<string>, relations: Array<string>, levels?: Array<string>, constraints?: ProfileConstraints}}
 */
export function profileDefinitionOf({ profile }) {
    const constraints = normalizeConstraints({
        constraints: profile.constraints,
        kinds: profile.kinds,
        relations: profile.relations
    });
    return {
        name: profile.name,
        kinds: [...profile.kinds],
        relations: [...profile.relations],
        ...(profile.levels ? { levels: [...profile.levels] } : {}),
        ...(constraints ? { constraints } : {})
    };
}

/**
 * The assertion a graph dedupes edges by: its content, not its id. Polarity,
 * condition, weight and evidence make two assertions different; an evidence
 * list is a set, so its order carries no meaning.
 * @param {Partial<KnowledgeEdge>|null} edge
 * @returns {string}
 */
export function assertionOf(edge) {
    const evidence = Array.isArray(edge?.evidence)
        ? edge.evidence.map((item) => `${item?.sourceId ?? ''}\u0000${item?.note ?? ''}`).sort().join('\u0001')
        : '';
    return [
        edge?.from ?? '', edge?.rel ?? '', edge?.to ?? '', edge?.note ?? '',
        edge?.polarity ?? '', edge?.condition ?? '', edge?.weight ?? '', evidence
    ].join('\u0000');
}

/**
 * Allocates a unique edge id (`E<n>`, suffixing `b` on collision). Keeps
 * `preferred` when supplied and unused.
 * @param {{edgeIds: Set<string>, preferred?: string, start?: number}} arg0 -
 * @returns {string}
 */
export function nextEdgeId({ edgeIds, preferred = undefined, start = edgeIds.size + 1 }) {
    let id = preferred;
    if (!id || edgeIds.has(id)) {
        id = `E${start}`;
        while (edgeIds.has(id)) id = `${id}b`;
    }
    return id;
}

/**
 * Merges `incoming` edges onto `existing`, deduping by assertion content and
 * preferring non-mechanical edges over mechanical twins while allocating unique
 * edge ids.
 * @param {{existing?: Array<KnowledgeEdge>, incoming?: Array<Partial<KnowledgeEdge> & {from: string, to: string, rel: string}>, validNodeIds?: ReadonlySet<string>|null, defaultOrigin?: 'mechanical'|'computed'|'authored'}} [arg0] -
 * @returns {Array<KnowledgeEdge>}
 */
export function mergeEdges({ existing = [], incoming = [], validNodeIds = null, defaultOrigin = undefined } = {}) {
    /** @type {Map<string, KnowledgeEdge>} */
    const byAssertion = new Map();
    /** @param {{previous: Partial<KnowledgeEdge>, next: Partial<KnowledgeEdge>}} arg0 */
    const beats = ({ previous, next }) => (previous.origin ?? 'mechanical') === 'mechanical' && (next.origin ?? 'mechanical') !== 'mechanical';
    for (const edge of existing) {
        if (!edge) continue;
        const key = assertionOf(edge);
        const previous = byAssertion.get(key);
        if (!previous || beats({ previous, next: edge })) byAssertion.set(key, edge);
    }
    /** @type {Set<string>} */
    const edgeIds = new Set([...byAssertion.values()].map((edge) => edge.id));
    for (const edge of incoming) {
        if (!edge) continue;
        if (validNodeIds && (!validNodeIds.has(edge.from) || !validNodeIds.has(edge.to) || (edge.condition !== undefined && !validNodeIds.has(edge.condition)))) continue;
        const candidate = defaultOrigin ? { origin: defaultOrigin, ...edge } : edge;
        const key = assertionOf(candidate);
        const previous = byAssertion.get(key);
        if (previous && !beats({ previous, next: candidate })) continue;
        if (previous?.id) edgeIds.delete(previous.id);
        const id = nextEdgeId({ edgeIds, preferred: candidate.id });
        edgeIds.add(id);
        byAssertion.set(key, /** @type {KnowledgeEdge} */ ({ ...candidate, id }));
    }
    return [...byAssertion.values()];
}

/**
 * Resolves the kind for a one-based structural level. Explicit levelKinds win,
 * then hierarchy/profile level arrays, then neutral section/subsection defaults.
 * The result is clamped to the profile vocabulary and prefers a non-document kind.
 * @param {{profile?: string|KnowledgeProfile|null, hierarchy?: {levels?: ReadonlyArray<string>, levelKinds?: Record<number, string>}|null, level?: number}} arg0
 * @returns {string}
 */
export function levelKindsFor({ profile = null, hierarchy = null, level = 1 } = {}) {
    const resolved = typeof profile === 'string' ? resolveProfile({ profile }) : profile;
    const kinds = resolved?.kinds ?? GENERIC_PROFILE.kinds;
    const depth = Number.isFinite(level) ? Math.max(1, Math.trunc(Number(level))) : 1;
    const explicit = hierarchy?.levelKinds?.[depth];
    const declared = Array.isArray(hierarchy?.levels) ? hierarchy.levels[depth - 1] : undefined;
    const profileLevel = Array.isArray(resolved?.levels) ? resolved.levels[depth - 1] : undefined;
    const candidate = [explicit, declared, profileLevel].find((value) => typeof value === 'string' && value.trim().length > 0)?.trim()
        ?? (depth <= 2 ? 'section' : 'subsection');
    if (candidate !== 'document' && kinds.includes(candidate)) return candidate;
    return ['section', 'subsection', 'part'].find((kind) => kinds.includes(kind))
        ?? kinds.find((kind) => kind !== 'document')
        ?? kinds[0]
        ?? 'section';
}

/**
 * @param {{profile: KnowledgeProfile, kind: string}} arg0 -
 * @returns {boolean}
 */
export function isKnownKind({ profile, kind }) {
    return profile.kinds.includes(String(kind));
}

/**
 * @param {{profile: KnowledgeProfile, rel: string}} arg0 -
 * @returns {boolean}
 */
export function isKnownRel({ profile, rel }) {
    const value = String(rel ?? '');
    return profile.relations.includes(value) || isCustomRel({ rel: value });
}

/** `x-` plus a label. `x-` alone is not a relation.
 * @param {{rel?: string}} arg0 -
 * @returns {boolean}
 */
export function isCustomRel({ rel }) {
    return /^x-\S/.test(String(rel ?? ''));
}

/**
 * @param {{rel: string}} arg0 -
 * @returns {boolean}
 */
export function isSemanticRel({ rel }) {
    const value = String(rel ?? '');
    return SEMANTIC_RELATIONS.includes(value) || isCustomRel({ rel: value });
}

/** A note must say something; `'   '` used to satisfy the custom-relation rule.
 * @param {{edge?: {note?: string}|null}} arg0 -
 * @returns {boolean}
 */
export function hasNote({ edge }) {
    return typeof edge?.note === 'string' && edge.note.trim().length > 0;
}

/**
 * The profile a stored graph declares about itself. A `legalgraph/v1` file is
 * the legal toolchain's own schema, so it is read as the legal profile even
 * though it carries no `profile` field.
 * @param {{graph?: import('./model.mjs').KnowledgeGraph|null}} arg0 -
 * @returns {string|{name: string, kinds: Array<string>, relations: Array<string>, levels?: Array<string>, constraints?: ProfileConstraints}|null}
 */
export function storedProfile({ graph }) {
    // A graph built from a derived or caller-supplied shape carries the shape
    // itself. Storing only its name made the graph unable to re-validate itself:
    // `resolveProfile('derived')` knows no such name.
    const definition = graph?.profileDefinition;
    if (definition && Array.isArray(definition.kinds) && definition.kinds.length > 0) {
        const relations = definition.relations ?? [...CORE_RELATIONS];
        const constraints = definition.constraints !== undefined
            ? normalizeConstraints({ constraints: definition.constraints, kinds: definition.kinds, relations })
            : undefined;
        return {
            name: String(definition.name ?? graph.profile ?? 'custom'),
            kinds: definition.kinds,
            relations,
            ...(Array.isArray(definition.levels) ? { levels: definition.levels } : {}),
            ...(constraints ? { constraints } : {})
        };
    }
    if (graph?.schema === LEGAL_GRAPH_SCHEMA) return 'legal';
    return typeof graph?.profile === 'string' && graph.profile ? graph.profile : null;
}

/**
 * Adds the kinds and relations a builder emitted to the graph's own vocabulary.
 * Only for a vocabulary nobody promised: an explicit or adopted one is never
 * widened, so data that does not fit it stays a validation error.
 * @param {{graph: KnowledgeGraph, nodes?: ReadonlyArray<{kind: string}>, edges?: ReadonlyArray<{rel: string}>}} arg0 -
 * @returns {KnowledgeGraph} the same graph
 */
export function extendVocabulary({ graph, nodes = [], edges = [] }) {
    const current = profileDefinitionOf({ profile: resolveProfile({ profile: storedProfile({ graph }) }) });
    const kinds = [...new Set([...current.kinds, ...nodes.map((node) => node.kind)])];
    const relations = [...new Set([...current.relations, ...edges.map((edge) => edge.rel).filter((rel) => !isCustomRel({ rel }))])];
    if (kinds.length === current.kinds.length && relations.length === current.relations.length) return graph;
    // A shipped name must keep meaning the shipped vocabulary.
    const name = current.name in PROFILES ? 'derived' : current.name;
    graph.profile = name;
    graph.profileDefinition = { ...current, name, kinds, relations };
    return graph;
}

/**
 * Who owns a node: the builder, which replaces it on every rebuild, or the
 * agent, whose work is carried only while its evidence survives.
 *
 * Until a node records `origin` explicitly, `derived: true` is the only claim of
 * agent ownership — everything else came out of the mechanical pass.
 * @param {{node?: {origin?: unknown, derived?: unknown}|null}} arg0 -
 * @returns {string}
 */
export function nodeOrigin({ node } = {}) {
    if (node?.origin) return String(node.origin);
    return node?.derived === true ? 'authored' : 'mechanical';
}

/**
 * @param {{node?: {origin?: unknown, derived?: unknown}|null}} arg0 -
 * @returns {boolean}
 */
export function isMechanicalNode({ node } = {}) {
    return nodeOrigin({ node }) === 'mechanical';
}

/**
 * One source's identity: its normalised path, or its id when it has no path.
 *
 * The input index (`S1`, `S2`) is not identity: a caller may list the same
 * corpus in another order, or spell one file two ways. Paths are normalised
 * (`\` → `/`, NFC, `.`/`..` resolved lexically) but never resolved against the
 * filesystem — an absolute path would make the store non-portable, and the corpus
 * is often described relative to where the caller runs.
 * @param {{source?: {path?: string|null, id?: unknown}|null}} arg0 -
 * @returns {string}
 */
export function sourceIdentity({ source } = {}) {
    const path = typeof source?.path === 'string' ? source.path.trim() : '';
    if (!path) return String(source?.id ?? '');
    const normalised = posix.normalize(path.replace(/\\/g, '/').normalize('NFC'));
    if (!normalised || normalised === '.' || normalised === './') return String(source?.id ?? '');
    return normalised;
}

/**
 * Stable hash of the graph's content. `createdAt`/`stats` are excluded on
 * purpose: a re-render must not change the identity of an unchanged graph. The
 * shape is included: a retitled, re-profiled or re-hierarchised graph is a
 * different graph even when every node is byte-identical.
 * @param {{graph?: KnowledgeGraph|null}} arg0 -
 * @returns {string}
 */
export function graphSha({ graph }) {
    const rawDef = graph?.profileDefinition ?? null;
    let profileDefinition = rawDef;
    if (rawDef && rawDef.constraints !== undefined && Array.isArray(rawDef.kinds)) {
        const normalized = normalizeConstraints({
            constraints: rawDef.constraints,
            kinds: rawDef.kinds,
            relations: Array.isArray(rawDef.relations) ? rawDef.relations : CORE_RELATIONS
        });
        const copy = { ...rawDef };
        if (normalized) copy.constraints = normalized;
        else delete copy.constraints;
        profileDefinition = copy;
    }
    const tombstones = Array.isArray(graph?.tombstones) && graph.tombstones.length > 0 ? graph.tombstones : null;
    const payload = JSON.stringify({
        title: graph?.title ?? '',
        profile: graph?.profile ?? '',
        profileDefinition,
        hierarchy: graph?.hierarchy
            ? { levels: graph.hierarchy.levels ?? [], levelKinds: graph.hierarchy.levelKinds ?? {} }
            : null,
        nodes: graph?.nodes ?? [],
        edges: graph?.edges ?? [],
        sources: graph?.sources ?? [],
        ...(tombstones ? { tombstones } : {})
    });
    return createHash('sha256').update(payload, 'utf8').digest('hex');
}

/**
 * Counts nodes, edges, kinds and relation usage.
 * @param {{nodes: KnowledgeNode[], edges: KnowledgeEdge[]}} arg0 -
 */
export function statsOf({ nodes, edges }) {
    /** @type {Record<string, number>} */
    const kinds = {};
    /** @type {Record<string, number>} */
    const relations = {};
    for (const node of nodes) kinds[node.kind] = (kinds[node.kind] || 0) + 1;
    for (const edge of edges) relations[edge.rel] = (relations[edge.rel] || 0) + 1;
    return { nodes: nodes.length, edges: edges.length, kinds, relations, coverage: nodes.filter((node) => node.source).length };
}

/**
 * The per-node checks of `validateGraph`, in its order. Extracted so a patch
 * refuses exactly what the validator refuses; `ids` accumulates the ids seen,
 * which is how a duplicate is caught.
 * @param {{node: KnowledgeNode, ids: Set<string>, profile: KnowledgeProfile, sources?: Record<string, string>|null}} arg0 -
 * @returns {Array<KnowledgeFinding>}
 */
export function nodeErrors({ node, ids, profile, sources = null }) {
    /** @type {Array<KnowledgeFinding>} */
    const findings = [];
    if (!node?.id) findings.push({ severity: 'error', code: 'node-id', message: 'Node without id.' });
    else if (ids.has(node.id)) findings.push({ severity: 'error', code: 'node-duplicate', message: `Duplicate node id ${node.id}.`, ids: [node.id] });
    else if (!isSafeId({ id: node.id })) findings.push({ severity: 'error', code: 'node-id-unsafe', message: `Node id ${node.id} is not a safe path segment.`, ids: [node.id] });
    else ids.add(node.id);
    if (!isKnownKind({ profile, kind: node?.kind })) {
        findings.push({ severity: 'error', code: 'node-kind', message: `Unknown node kind ${node?.kind} (profile ${profile.name}).`, ids: [node?.id] });
    }
    if (!node?.label) findings.push({ severity: 'warning', code: 'node-label', message: `Node ${node?.id} has no label.`, ids: [node?.id] });
    if (!node?.source && !node?.derived) {
        findings.push({ severity: 'error', code: 'node-source', message: `Node ${node?.id} has no source pointer and is not derived.`, ids: [node?.id] });
    }
    if (node?.source) {
        if (typeof node.source.sourceId !== 'string') {
            findings.push({ severity: 'error', code: 'node-source', message: `Node ${node.id} has a source with no sourceId.`, ids: [node.id] });
        } else if (!node.source.sourceId) {
            findings.push({ severity: 'error', code: 'source-registry', message: `Node ${node.id} has an invalid sourceId.`, ids: [node.id] });
        }
        const start = node.source.start;
        const end = node.source.end;
        const hasStart = start !== undefined;
        const hasEnd = end !== undefined;
        const validStart = typeof start === 'number' && Number.isFinite(start);
        const validEnd = typeof end === 'number' && Number.isFinite(end);
        if (hasStart !== hasEnd || (hasStart && (!validStart || !validEnd || start < 0 || end < start))) {
            findings.push({ severity: 'error', code: 'source-span', message: `Node ${node.id} has an invalid source span.`, ids: [node.id] });
        }
    }
    // Enum ladders are vocabulary invariants, enforced unconditionally on both
    // `validateGraph` and `applyPatch`.
    if (node?.salience !== undefined && !SALIENCE.includes(node.salience)) {
        findings.push({ severity: 'error', code: 'node-salience', message: `Node ${node?.id} has invalid salience ${node.salience}.`, ids: [node?.id] });
    }
    if (node?.confidence !== undefined && !CONFIDENCE.includes(node.confidence)) {
        findings.push({ severity: 'error', code: 'node-confidence', message: `Node ${node?.id} has invalid confidence ${node.confidence}.`, ids: [node?.id] });
    }
    if (node?.tier !== undefined && !TIERS.includes(node.tier)) {
        findings.push({ severity: 'error', code: 'node-tier', message: `Node ${node?.id} has invalid tier ${node.tier}.`, ids: [node?.id] });
    }
    if (node?.derived !== undefined && typeof node.derived !== 'boolean') {
        findings.push({ severity: 'error', code: 'node-derived', message: `Node ${node.id} declares derived as ${typeof node.derived}, not a boolean.`, ids: [node.id] });
    }
    if (node?.derived && !((node.derivedFrom?.length ?? 0) > 0)) {
        findings.push({ severity: 'warning', code: 'node-derived', message: `Derived node ${node.id} names no source node.`, ids: [node.id] });
    }
    if (node?.origin !== undefined && !EDGE_ORIGINS.includes(node.origin)) {
        findings.push({ severity: 'error', code: 'node-origin', message: `Node ${node.id} has invalid origin ${node.origin}.`, ids: [node.id] });
    }
    if (node?.annotations !== undefined && (!Array.isArray(node.annotations) || node.annotations.some((field) => typeof field !== 'string'))) {
        findings.push({ severity: 'error', code: 'node-annotations', message: `Node ${node.id} has an annotations ledger that is not a string array.`, ids: [node.id] });
    }
    if (node?.status !== undefined && !OKF_STATUSES.includes(node.status)) {
        findings.push({ severity: 'error', code: 'node-status', message: `Node ${node.id} has status ${node.status}; expected draft, stable or deprecated.`, ids: [node.id] });
    }
    for (const field of /** @type {const} */ (['staleAfter', 'supersededBy', 'validFrom', 'validTo', 'generatedAt'])) {
        const value = node?.[field];
        if (value !== undefined && typeof value !== 'string') {
            findings.push({ severity: 'error', code: `node-${field}`, message: `Node ${node.id} has ${field} as ${typeof value}, not a string.`, ids: [node.id] });
        }
    }
    const from = typeof node?.validFrom === 'string' ? Date.parse(node.validFrom) : NaN;
    const to = typeof node?.validTo === 'string' ? Date.parse(node.validTo) : NaN;
    if (Number.isFinite(from) && Number.isFinite(to) && from >= to) {
        findings.push({ severity: 'error', code: 'node-validity', message: `Node ${node.id} has a validity window that ends before it starts.`, ids: [node.id] });
    }
    if (node?.verified !== undefined && (!Array.isArray(node.verified) || node.verified.some((event) => typeof event?.by !== 'string' || typeof event?.at !== 'string'))) {
        findings.push({ severity: 'error', code: 'node-verified', message: `Node ${node.id} has verification events without a string by and at.`, ids: [node.id] });
    }
    // The names inside `fields` are open; the container is not, because the
    // renderer, the index and the store all walk it.
    if (node?.fields !== undefined && (node.fields === null || typeof node.fields !== 'object' || Array.isArray(node.fields))) {
        findings.push({ severity: 'error', code: 'node-fields', message: `Node ${node.id} has fields that are not an object.`, ids: [node.id] });
    }
    for (const notice of Array.isArray(node?.notices) ? node.notices : []) {
        findings.push({ severity: 'warning', code: 'source-incomplete', message: `Source ${node.source?.sourceId}: ${notice}`, ids: [node.id] });
    }
    const slice = sourceSlice({ node, sources });
    if (slice !== null && typeof node?.text === 'string' && node.text && slice !== node.text) {
        findings.push({ severity: 'warning', code: 'node-roundtrip', message: `Node ${node.id} text does not match its source span.`, ids: [node.id] });
    }
    return findings;
}

/**
 * Derived provenance must name nodes that exist in the same graph. The caller
 * supplies the complete id set so forward references are valid.
 * @param {{node: KnowledgeNode, ids: Set<string>}} arg0 -
 * @returns {Array<KnowledgeFinding>}
 */
function derivedRefErrors({ node, ids }) {
    if (!node?.derived || !Array.isArray(node.derivedFrom)) return [];
    return node.derivedFrom
        .filter((id) => !ids.has(id))
        .map((id) => ({
            severity: 'error',
            code: 'node-derived-ref',
            message: `Derived node ${node.id} names unknown node ${id}.`,
            ids: [node.id, id]
        }));
}

/**
 * The per-edge checks of `validateGraph`, in its order. `edgeIds` accumulates
 * the ids seen, which is how a duplicate is caught.
 * @param {{edge: KnowledgeEdge, ids: Set<string>, edgeIds: Set<string>, profile: KnowledgeProfile}} arg0 -
 * @returns {Array<KnowledgeFinding>}
 */
export function edgeErrors({ edge, ids, edgeIds, profile }) {
    /** @type {Array<KnowledgeFinding>} */
    const findings = [];
    if (!edge?.id) findings.push({ severity: 'error', code: 'edge-id', message: 'Edge without id.' });
    else if (edgeIds.has(edge.id)) findings.push({ severity: 'error', code: 'edge-duplicate', message: `Duplicate edge id ${edge.id}.`, ids: [edge.id] });
    else edgeIds.add(edge.id);
    if (!ids.has(edge?.from) || !ids.has(edge?.to)) {
        findings.push({ severity: 'error', code: 'edge-endpoint', message: `Edge ${edge?.id} has a dangling endpoint.`, ids: [edge?.from, edge?.to] });
    }
    if (!isKnownRel({ profile, rel: edge?.rel })) {
        findings.push({ severity: 'error', code: 'edge-rel', message: `Edge ${edge?.id} uses unknown relation ${edge?.rel}.`, ids: [edge?.id] });
    }
    if (isCustomRel({ rel: edge?.rel }) && !hasNote({ edge })) {
        findings.push({ severity: 'error', code: 'edge-custom-note', message: `Custom edge ${edge.id} needs a note that defines the relation.`, ids: [edge.id] });
    }
    if (isSemanticRel({ rel: edge?.rel }) && !hasNote({ edge })) {
        findings.push({ severity: 'warning', code: 'edge-note', message: `Semantic edge ${edge.id} (${edge.rel}) has no note.`, ids: [edge.id] });
    }
    if (edge?.polarity !== undefined && !EDGE_POLARITIES.includes(edge.polarity)) {
        findings.push({ severity: 'error', code: 'edge-polarity', message: `Edge ${edge.id} has polarity ${edge.polarity}; expected positive or negative.`, ids: [edge.id] });
    }
    if (edge?.condition !== undefined && !ids.has(edge.condition)) {
        findings.push({ severity: 'error', code: 'edge-condition', message: `Edge ${edge.id} is conditioned on unknown node ${edge.condition}.`, ids: [edge.id] });
    }
    if (edge?.origin !== undefined && !EDGE_ORIGINS.includes(edge.origin)) {
        findings.push({ severity: 'error', code: 'edge-origin', message: `Edge ${edge?.id} has invalid origin ${edge.origin}.`, ids: [edge?.id] });
    }
    if (edge?.confidence !== undefined && !CONFIDENCE.includes(edge.confidence)) {
        findings.push({ severity: 'error', code: 'edge-confidence', message: `Edge ${edge?.id} has invalid confidence ${edge.confidence}.`, ids: [edge?.id] });
    }
    if (edge?.evidence !== undefined) {
        const ok = Array.isArray(edge.evidence) && edge.evidence.length > 0 && edge.evidence.every((item) => typeof item?.sourceId === 'string' && item.sourceId.length > 0);
        if (!ok) findings.push({ severity: 'error', code: 'edge-evidence', message: `Edge ${edge.id} has an evidence list without source ids.`, ids: [edge.id] });
    }
    return findings;
}

/**
 * Resolves a dot-separated own-property path (e.g. `meta.owner`) on `node` and
 * verifies the value is present and non-empty.
 * @param {{node: unknown, path: string}} arg0 -
 * @returns {boolean}
 */
function hasRequiredField({ node, path }) {
    if (!node || typeof node !== 'object') return false;
    /** @type {unknown} */
    let current = node;
    for (const segment of path.split('.')) {
        if (current === null || typeof current !== 'object' || Array.isArray(current)) return false;
        if (!Object.prototype.hasOwnProperty.call(current, segment)) return false;
        current = /** @type {Record<string, unknown>} */ (current)[segment];
    }
    if (current === undefined || current === null) return false;
    if (typeof current === 'string') return current.trim().length > 0;
    if (Array.isArray(current)) return current.length > 0;
    if (typeof current === 'number') return Number.isFinite(current);
    if (typeof current === 'boolean') return true;
    if (typeof current === 'object') return Object.keys(current).length > 0;
    return false;
}

/**
 * Enforces declarative `profile.constraints` over the graph's nodes and edges:
 * per-kind required fields and per-relation domain, range and cardinality.
 * @param {{nodes: Array<KnowledgeNode>, edges: Array<KnowledgeEdge>, profile: KnowledgeProfile}} arg0 -
 * @returns {Array<KnowledgeFinding>}
 */
function constraintFindings({ nodes, edges, profile }) {
    const constraints = profile.constraints;
    if (!constraints) return [];
    /** @type {Array<KnowledgeFinding>} */
    const findings = [];
    /** @type {Map<string, KnowledgeNode>} */
    const nodeById = new Map();
    const kindConstraints = constraints.kinds;
    for (const node of nodes) {
        if (node && typeof node.id === 'string' && !nodeById.has(node.id)) {
            nodeById.set(node.id, node);
        }
        const required = kindConstraints && typeof node?.kind === 'string' ? kindConstraints[node.kind]?.required : undefined;
        if (!required || required.length === 0) continue;
        for (const field of required) {
            if (!hasRequiredField({ node, path: field })) {
                findings.push({
                    severity: 'error',
                    code: 'kind-required',
                    message: `Node ${node?.id} (${node?.kind}) is missing required field '${field}'.`,
                    ids: node?.id ? [node.id] : []
                });
            }
        }
    }

    const relationConstraints = constraints.relations;
    if (!relationConstraints) return findings;
    /** @type {Map<string, Array<string>>} */
    const outgoingByPair = new Map();
    for (const edge of edges) {
        if (!edge || typeof edge.rel !== 'string') continue;
        const rule = relationConstraints[edge.rel];
        if (!rule) continue;
        if (rule.domain && rule.domain.length > 0) {
            const fromNode = nodeById.get(edge.from);
            if (fromNode && !rule.domain.includes(fromNode.kind)) {
                findings.push({
                    severity: 'error',
                    code: 'relation-domain',
                    message: `Edge ${edge.id} (${edge.rel}) has source ${edge.from} of kind '${fromNode.kind}', outside allowed domain [${rule.domain.join(', ')}].`,
                    ids: [edge.id, edge.from]
                });
            }
        }
        if (rule.range && rule.range.length > 0) {
            const toNode = nodeById.get(edge.to);
            if (toNode && !rule.range.includes(toNode.kind)) {
                findings.push({
                    severity: 'error',
                    code: 'relation-range',
                    message: `Edge ${edge.id} (${edge.rel}) has target ${edge.to} of kind '${toNode.kind}', outside allowed range [${rule.range.join(', ')}].`,
                    ids: [edge.id, edge.to]
                });
            }
        }
        if (rule.cardinality === 'one' && typeof edge.from === 'string' && edge.from) {
            const key = `${edge.from}\u0000${edge.rel}`;
            const list = outgoingByPair.get(key) ?? [];
            list.push(String(edge.id ?? ''));
            outgoingByPair.set(key, list);
        }
    }
    for (const [key, pairEdgeIds] of outgoingByPair) {
        if (pairEdgeIds.length <= 1) continue;
        const sep = key.indexOf('\u0000');
        const from = key.slice(0, sep);
        const rel = key.slice(sep + 1);
        const namedIds = pairEdgeIds.filter(Boolean);
        findings.push({
            severity: 'error',
            code: 'relation-cardinality',
            message: `Node ${from} has ${pairEdgeIds.length} outgoing '${rel}' edges (${namedIds.join(', ')}); cardinality is 'one'.`,
            ids: [from, ...namedIds]
        });
    }
    return findings;
}

/**
 * Validates a graph. Returns findings and a `pass|warn|fail` status; never
 * throws for content problems, so a caller can gate on the result.
 * @param {{graph?: KnowledgeGraph|null, profile?: string|object|null, strict?: boolean, wikiSha?: string|null, sources?: Record<string, string>|null, promoteAfter?: number, sourcePolicy?: 'none'|'warn'|'error'}} arg0 -
 * @returns {{schema: string, status: 'pass'|'warn'|'fail', ok: boolean, strict: boolean, graphSha: string, summary: {nodes: number, edges: number, errors: number, warnings: number}, findings: Array<KnowledgeFinding>}}
 */
export function validateGraph({ graph = null, profile = null, strict = false, wikiSha = null, sources = null, promoteAfter = LIMITS.knowledge_promote_after, sourcePolicy = 'none' } = {}) {
    if (!['none', 'warn', 'error'].includes(sourcePolicy)) throw new Error(`Unknown source policy '${sourcePolicy}'.`);
    const resolved = resolveProfile({ profile: profile ?? storedProfile({ graph }) });
    /** @type {Array<KnowledgeFinding>} */
    const findings = [];
    if (!Array.isArray(graph?.nodes) || !Array.isArray(graph?.edges)) {
        return {
            schema: `${KNOWLEDGE_SCHEMA}/validate`,
            status: 'fail',
            ok: false,
            strict: Boolean(strict),
            graphSha: graphSha({ graph }),
            summary: { nodes: 0, edges: 0, errors: 1, warnings: 0 },
            findings: [{ severity: 'error', code: 'graph-shape', message: 'A graph needs nodes[] and edges[] arrays.' }]
        };
    }
    const nodes = graph.nodes;
    const edges = graph.edges;
    const ids = new Set();

    const sourceRecords = Array.isArray(graph?.sources) ? graph.sources : [];
    const checkSourceRegistry = sourcePolicy !== 'none' || sourceRecords.length > 0;
    const sourceSeverity = sourcePolicy === 'warn' ? 'warning' : 'error';
    const sourceById = new Map();
    if (checkSourceRegistry) {
        if (graph?.sources !== undefined && !Array.isArray(graph.sources)) {
            findings.push({ severity: sourceSeverity, code: 'source-collection', message: 'Graph sources must be an array.' });
        }
        for (const source of sourceRecords) {
            if (!source || typeof source.id !== 'string' || !source.id) {
                findings.push({ severity: sourceSeverity, code: 'source-record', message: 'A source record needs a non-empty string id.' });
                continue;
            }
            if (sourceById.has(source.id)) {
                findings.push({ severity: sourceSeverity, code: 'source-duplicate', message: `Duplicate source id ${source.id}.`, ids: [source.id] });
            }
            sourceById.set(source.id, source);
        }
    }
    for (const node of nodes) {
        findings.push(...nodeErrors({ node, ids, profile: resolved, sources }));
        if (sourcePolicy === 'error' && sources && node?.source && typeof node.text === 'string' && node.text) {
            const slice = sourceSlice({ node, sources });
            if (slice !== null && slice !== node.text) {
                findings.push({ severity: 'error', code: 'node-roundtrip', message: `Node ${node.id} text does not match its source span.`, ids: [node.id] });
            }
        }
        if (checkSourceRegistry) {
            const ref = node?.source;
            if (ref && typeof ref.sourceId === 'string' && ref.sourceId) {
                const source = sourceById.get(ref.sourceId);
                if (!source) {
                    findings.push({ severity: sourceSeverity, code: 'source-registry', message: `Node ${node.id} names unknown source ${ref.sourceId}.`, ids: [node.id] });
                }
                const start = ref.start;
                const end = ref.end;
                const validStart = typeof start === 'number' && Number.isFinite(start);
                const validEnd = typeof end === 'number' && Number.isFinite(end);
                if (validStart && validEnd && start >= 0 && end >= start) {
                    if (source && typeof source.chars === 'number' && end > source.chars) {
                        findings.push({ severity: sourceSeverity, code: 'source-span', message: `Node ${node.id} source span exceeds source ${ref.sourceId}.`, ids: [node.id] });
                    }
                    if (sources && typeof sources[ref.sourceId] === 'string' && end > normalizeText({ text: sources[ref.sourceId] }).length) {
                        findings.push({ severity: sourceSeverity, code: 'source-span', message: `Node ${node.id} source span exceeds source text ${ref.sourceId}.`, ids: [node.id] });
                    }
                    if (sourcePolicy === 'error' && sources && typeof sources[ref.sourceId] !== 'string') {
                        findings.push({ severity: 'error', code: 'source-text-missing', message: `Node ${node.id} needs source text to validate its span.`, ids: [node.id] });
                    }
                }
            }
        }
    }
    for (const node of nodes) findings.push(...derivedRefErrors({ node, ids }));

    const edgeIds = new Set();
    /** @type {Map<string, Set<string>>} */
    const customNotes = new Map();
    for (const edge of edges) {
        findings.push(...edgeErrors({ edge, ids, edgeIds, profile: resolved }));
        if (checkSourceRegistry && Array.isArray(edge?.evidence)) {
            for (const item of edge.evidence) {
                if (item?.sourceId && !sourceById.has(item.sourceId)) {
                    findings.push({ severity: sourceSeverity, code: 'source-registry', message: `Edge ${edge?.id} names unknown evidence source ${item.sourceId}.`, ids: [edge?.id] });
                }
            }
        }
        if (isCustomRel({ rel: edge?.rel }) && hasNote({ edge }) && !resolved.relations.includes(edge.rel)) {
            const notes = customNotes.get(edge.rel) ?? new Set();
            notes.add(String(edge.note));
            customNotes.set(edge.rel, notes);
        }
    }

    findings.push(...constraintFindings({ nodes, edges, profile: resolved }));

    for (const rel of HIERARCHY_RELATIONS) {
        if (!edges.some((edge) => edge?.rel === rel)) continue;
        const hierarchy = hierarchyOf({ graph, rel, maxNodes: nodes.length });
        if (hierarchy.cycles.length > 0) {
            findings.push({
                severity: 'warning',
                code: 'hierarchy-cycle',
                message: `${rel} hierarchy contains ${hierarchy.cycles.length} cycle(s).`,
                ids: [...new Set(hierarchy.cycles.flat())].slice(0, 10)
            });
        }
        const shared = hierarchy.nodes.filter((entry) => entry.shared).map((entry) => entry.id);
        if (shared.length > 0) {
            findings.push({
                severity: 'warning',
                code: 'hierarchy-multiple-parents',
                message: `${shared.length} node(s) have multiple ${rel} parents.`,
                ids: shared.slice(0, 10)
            });
        }
    }

    for (const [rel, notes] of customNotes) {
        if (notes.size >= promoteAfter) {
            findings.push({ severity: 'warning', code: 'ontology-unpromoted', message: `Custom relation ${rel} is used in ${notes.size} distinct notes; promote it in ontology.json or split it.`, ids: [rel] });
        }
    }

    const paragraphKinds = new Set(['paragraph']);
    const contained = new Set(edges.filter((edge) => edge?.rel === 'contains').map((edge) => edge.to));
    const uncontained = nodes.filter((node) => paragraphKinds.has(node?.kind) && !contained.has(node.id));
    if (uncontained.length) {
        findings.push({ severity: 'warning', code: 'coverage', message: `${uncontained.length} paragraph(s) have no contains edge.`, ids: uncontained.slice(0, 10).map((node) => node.id) });
    }
    // Records whose data already links them across files, or replaces its older
    // version in another file, need no bridge.
    const sourceOf = new Map(nodes.map((node) => [node?.id, node?.source?.sourceId]));
    const bridged = edges.some((edge) => edge?.rel === 'same_as'
        || (edge?.origin === 'mechanical' && sourceOf.get(edge.from) !== sourceOf.get(edge.to)))
        || nodes.some((node) => node?.supersededBy && sourceOf.has(node.supersededBy) && sourceOf.get(node.supersededBy) !== node.source?.sourceId);
    if ((graph?.sources ?? []).length > 1 && !bridged) {
        findings.push({ severity: 'warning', code: 'multi-source', message: 'Multiple sources but no same_as edge. Link equivalent nodes or explain why not.' });
    }
    if (wikiSha && wikiSha !== graphSha({ graph })) {
        findings.push({ severity: 'warning', code: 'wiki-stale', message: 'The rendered wiki does not match the graph. Run render.' });
    }

    const errors = findings.filter((finding) => finding.severity === 'error');
    const warnings = findings.filter((finding) => finding.severity === 'warning');
    const status = errors.length ? 'fail' : (warnings.length && strict) ? 'fail' : warnings.length ? 'warn' : 'pass';
    return {
        schema: `${KNOWLEDGE_SCHEMA}/validate`,
        status,
        ok: status !== 'fail',
        strict: Boolean(strict),
        graphSha: graphSha({ graph }),
        summary: { nodes: nodes.length, edges: edges.length, errors: errors.length, warnings: warnings.length },
        findings
    };
}

/**
 * Whether a node's internal validity window contains an instant. A missing
 * bound is open; `validTo` is exclusive. An unparseable bound is treated as
 * absent, because a malformed window must not hide a node forever.
 * @param {{node?: {validFrom?: string, validTo?: string}|null, at?: Date|string|number}} arg0 -
 * @returns {boolean}
 */
export function isValidAt({ node = null, at = new Date() } = {}) {
    const time = at instanceof Date ? at.getTime() : (typeof at === 'number' ? at : Date.parse(String(at)));
    if (!Number.isFinite(time)) return false;
    const from = typeof node?.validFrom === 'string' ? Date.parse(node.validFrom) : NaN;
    const to = typeof node?.validTo === 'string' ? Date.parse(node.validTo) : NaN;
    return (!Number.isFinite(from) || time >= from) && (!Number.isFinite(to) || time < to);
}

/**
 * Whether a node is stale at an instant. OKF §5.5: a malformed `stale_after`
 * is never fresh, because the consumer cannot prove it is current.
 * @param {{node?: {staleAfter?: string}|null, at?: Date|string|number}} arg0 -
 * @returns {boolean}
 */
export function isStale({ node = null, at = new Date() } = {}) {
    if (typeof node?.staleAfter !== 'string') return false;
    const time = at instanceof Date ? at.getTime() : (typeof at === 'number' ? at : Date.parse(String(at)));
    if (!Number.isFinite(time)) return true;
    const stale = Date.parse(node.staleAfter);
    return !Number.isFinite(stale) || time >= stale;
}

/**
 * The graph as it stood at one instant: nodes outside their validity window are
 * dropped with every edge that touches them. A graph with no temporal fields is
 * returned unchanged, so the default path is untouched.
 * @param {{graph?: KnowledgeGraph|null, at?: Date|string|number}} arg0 -
 * @returns {KnowledgeGraph}
 */
export function temporalView({ graph = null, at = new Date() } = {}) {
    const nodes = (graph?.nodes ?? []).filter((node) => isValidAt({ node, at }));
    if (nodes.length === (graph?.nodes ?? []).length) return /** @type {KnowledgeGraph} */ (graph);
    const live = new Set(nodes.map((node) => node.id));
    const edges = (graph?.edges ?? []).filter((edge) => live.has(edge.from) && live.has(edge.to) && (edge.condition === undefined || live.has(edge.condition)));
    return /** @type {KnowledgeGraph} */ ({ ...graph, nodes, edges });
}

/**
 * The exact source text a node points at, when the caller supplied the sources.
 * @param {{node?: KnowledgeNode|null, sources: Record<string, string>|null}} arg0 -
 * @returns {string|null} `null` when unavailable, so the check is opt-in.
 */
export function sourceSlice({ node, sources }) {
    if (!sources || !node?.source) return null;
    const raw = sources[node.source.sourceId];
    if (typeof raw !== 'string') return null;
    // Spans are offsets into the text `buildGraph` normalised, so the slice must
    // use the same normalisation or a CRLF/BOM document shifts every span.
    const text = normalizeText({ text: raw });
    const { start, end } = node.source;
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    return text.slice(start, end);
}

/**
 * sha256 of a cited slice, after the same BOM/line-ending normalisation the
 * builder applies.
 * @param {{text: string}} arg0 -
 * @returns {string}
 */
export function sliceSha({ text }) {
    return createHash('sha256').update(normalizeText({ text }), 'utf8').digest('hex');
}

/**
 * Normalises line endings and strips a BOM. Offsets and slice hashes are
 * computed after this.
 * @param {{text: string}} arg0 -
 * @returns {string}
 */
export function normalizeText({ text }) {
    return String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

/**
 * Applies a patch: add nodes/edges, update node fields, remove by id.
 *
 * Refusals are deliberate and typed by message, because an agent writes these:
 * a dangling endpoint, an unknown kind or relation, a custom relation with no
 * note, or a patch larger than the cap is rejected before anything is written.
 * A patch can never change the vocabulary — that lives in `ontology.json`.
 * @param {{graph?: KnowledgeGraph|null, patch?: KnowledgePatch|null, profile?: string|object|null, now?: Date, sources?: Record<string, string>|null, restoreTombstoned?: boolean}} arg0 -
 * @returns {KnowledgeGraph} the same graph object, updated
 */
export function applyPatch({ graph = null, patch = null, profile = null, now = new Date(), sources = null, restoreTombstoned = false } = {}) {
    if (!graph) throw new Error('applyPatch needs a graph.');
    const resolved = resolveProfile({ profile: profile ?? storedProfile({ graph }) });
    if (!patch || typeof patch !== 'object') throw new Error('A knowledge patch must be an object.');
    const allowRestore = restoreTombstoned === true || patch.restoreTombstoned === true;
    const addNodes = Array.isArray(patch.nodes) ? patch.nodes : [];
    const addedNodeIds = new Set(addNodes.map((node) => node?.id));
    const updateNodes = Array.isArray(patch.updateNodes) ? patch.updateNodes : [];
    const cap = LIMITS.knowledge_patch_max_nodes;
    if (addNodes.length + updateNodes.length > cap) {
        throw new Error(`A knowledge patch may touch at most ${cap} nodes; this one has ${addNodes.length + updateNodes.length}.`);
    }
    const edgeCap = LIMITS.knowledge_patch_max_edges;
    const addedEdges = Array.isArray(patch.edges) ? patch.edges : [];
    if (addedEdges.length > edgeCap) {
        throw new Error(`A knowledge patch may add at most ${edgeCap} edges; this one adds ${addedEdges.length}.`);
    }

    const removeNodes = new Set(patch.removeNodes ?? []);
    const removeEdges = new Set(patch.removeEdges ?? []);
    const graphNodes = graph?.nodes ?? [];
    const graphEdges = graph?.edges ?? [];
    // The builder owns its nodes: removing one only makes the next sync restore
    // it, so the refusal is honest and the graph stays untouched. A node with no
    // source pointer cannot be restored by a sync, so it stays removable — that
    // is how a botched hand-written node is cleaned up.
    if (removeNodes.size > 0) {
        const builderOwned = [...removeNodes].filter((id) => graphNodes.some((candidate) => candidate?.id === id && candidate?.source && isMechanicalNode({ node: candidate })));
        if (builderOwned.length > 0) {
            throw new Error(`removeNodes may not remove builder-owned nodes: ${builderOwned.join(', ')}. The next sync would restore them.`);
        }
    }
    // Same rationale as removeNodes: the builder owns the edge, so a sync would
    // restore it and the caller would have silently changed nothing. An
    // origin-less edge is a v1 builder edge (V3), so it counts as mechanical.
    if (removeEdges.size > 0) {
        const builderOwned = [...removeEdges].filter((id) => graphEdges.some((candidate) => candidate?.id === id && (candidate?.origin ?? 'mechanical') === 'mechanical'));
        if (builderOwned.length > 0) {
            throw new Error(`removeEdges may not remove builder-owned edges: ${builderOwned.join(', ')}. The next sync would restore them.`);
        }
    }
    /** @type {KnowledgeTombstone[]} */
    const tombstones = Array.isArray(graph.tombstones) ? graph.tombstones.map((entry) => ({ ...entry })) : [];
    /** @type {Map<string, KnowledgeTombstone>} */
    const tombstoneById = new Map(tombstones.map((entry) => [entry.id, entry]));
    const nowIso = now.toISOString();
    if (removeNodes.size > 0) {
        for (const node of graphNodes) {
            if (!node || !removeNodes.has(node.id)) continue;
            if (nodeOrigin({ node }) === 'authored' && !tombstoneById.has(node.id)) {
                /** @type {KnowledgeTombstone} */
                const record = {
                    id: node.id,
                    deletedAt: nowIso,
                    ...(node.kind ? { kind: node.kind } : {}),
                    reason: 'removed'
                };
                tombstones.push(record);
                tombstoneById.set(node.id, record);
            }
        }
    }
    const nodes = graphNodes.filter((node) => !removeNodes.has(node.id));
    const edges = graphEdges.filter((edge) => !removeEdges.has(edge.id) && !removeNodes.has(edge.from) && !removeNodes.has(edge.to) && (edge.condition === undefined || !removeNodes.has(edge.condition)));
    const nodeIds = new Set(nodes.map((node) => node.id));

    for (const node of addNodes) {
        if (!node?.id) throw new Error('Every patch node needs an id.');
        if (!isSafeId({ id: node.id })) throw new Error(`Patch node id ${node.id} is not a safe path segment.`);
        if (nodeIds.has(node.id)) throw new Error(`Patch node ${node.id} already exists; use updateNodes or a new id.`);
        if (tombstoneById.has(node.id)) {
            if (!allowRestore) {
                throw new Error(`Patch node ${node.id} was previously tombstoned; pass restoreTombstoned: true to restore it.`);
            }
            tombstoneById.delete(node.id);
        }
        if (!isKnownKind({ profile: resolved, kind: node.kind })) {
            throw new Error(`Patch node ${node.id} has unknown kind ${node.kind} (profile ${resolved.name}).`);
        }
        // A node the agent writes is its own: the builder never produces it, so
        // it is authored unless the caller declares a computed derivation.
        const requestedOrigin = node.origin;
        if (requestedOrigin !== undefined && requestedOrigin !== 'authored' && requestedOrigin !== 'computed') {
            throw new Error(requestedOrigin === 'mechanical'
                ? `Patch node ${node.id} cannot be mechanical: the builder owns mechanical nodes.`
                : `Patch node ${node.id} has unknown origin ${String(requestedOrigin)}; expected authored or computed.`);
        }
        // A patch node is agent-derived unless it carries its own source pointer.
        /** @type {KnowledgeNode} */
        const merged = { origin: 'authored', derived: true, derivedFrom: [], confidence: 'medium', ...node };
        if (!merged.source && !merged.derived) throw new Error(`Patch node ${node.id} needs a source pointer or derived:true.`);
        // Stamp the cited slice at authorship: a later sync can then tell that
        // the bytes changed, not merely that the offsets still fit.
        if (merged.source && sources) {
            const slice = sourceSlice({ node: merged, sources });
            if (slice !== null) merged.source = { ...merged.source, sha: sliceSha({ text: slice }) };
        }
        // The validator has the last word: a patch must not persist a node that
        // `validateGraph` would refuse.
        const refused = nodeErrors({ node: merged, ids: nodeIds, profile: resolved }).find((finding) => finding.severity === 'error');
        if (refused) throw new Error(refused.message);
        nodes.push(merged);
    }

    for (const update of updateNodes) {
        const index = nodes.findIndex((candidate) => candidate.id === update.id);
        if (index < 0) throw new Error(`updateNodes names unknown node ${update.id}.`);
        // Copy, never mutate in place: a later edge rejection must leave the
        // caller's graph byte-identical.
        const node = { ...nodes[index] };
        /** @type {Set<string>} */
        const ledger = new Set(Array.isArray(node.annotations) ? node.annotations.filter((field) => typeof field === 'string') : []);
        /**
         * Applies a field, and records it only when the value actually moved.
         * @param {{field: string, current: unknown, next: unknown}} arg0 -
         * @returns {unknown}
         */
        const touched = ({ field, current, next }) => {
            if (JSON.stringify(current) === JSON.stringify(next)) return current;
            ledger.add(field);
            return next;
        };
        if (update.origin !== undefined) {
            if (isMechanicalNode({ node })) {
                throw new Error(`updateNodes may not set origin on builder-owned node ${node.id}: the next sync would overwrite it.`);
            }
            if (update.origin !== 'authored' && update.origin !== 'computed') {
                throw new Error(`updateNodes may set origin only to authored or computed, not ${String(update.origin)}.`);
            }
            node.origin = /** @type {'authored'|'computed'} */ (touched({ field: 'origin', current: node.origin, next: update.origin }));
        }
        if (update.tags) node.tags = /** @type {string[]} */ (touched({ field: 'tags', current: node.tags, next: [...new Set([...(node.tags ?? []), ...update.tags])] }));
        if (update.terms) node.terms = /** @type {string[]} */ (touched({ field: 'terms', current: node.terms, next: [...new Set([...(node.terms ?? []), ...update.terms])] }));
        if (update.salience !== undefined) {
            if (!SALIENCE.includes(update.salience)) throw new Error(`updateNodes node ${node.id} has invalid salience ${update.salience}.`);
            node.salience = /** @type {string} */ (touched({ field: 'salience', current: node.salience, next: update.salience }));
        }
        if (update.label) node.label = /** @type {string} */ (touched({ field: 'label', current: node.label, next: update.label }));
        if (update.confidence !== undefined) {
            if (!CONFIDENCE.includes(update.confidence)) throw new Error(`updateNodes node ${node.id} has invalid confidence ${update.confidence}.`);
            node.confidence = /** @type {string} */ (touched({ field: 'confidence', current: node.confidence, next: update.confidence }));
        }
        if (update.tier !== undefined) {
            if (!TIERS.includes(update.tier)) throw new Error(`updateNodes node ${node.id} has invalid tier ${update.tier}.`);
            node.tier = /** @type {string} */ (touched({ field: 'tier', current: node.tier, next: update.tier }));
        }
        if (update.boundaries) node.boundaries = /** @type {string[]} */ (touched({ field: 'boundaries', current: node.boundaries, next: [...new Set([...(node.boundaries ?? []), ...update.boundaries])] }));
        if (update.supersededBy !== undefined) {
            if (typeof update.supersededBy !== 'string' || !update.supersededBy.trim()) {
                throw new Error(`updateNodes node ${node.id} has invalid supersededBy ${String(update.supersededBy)}.`);
            }
            const target = update.supersededBy.trim();
            if (target === node.id) throw new Error(`updateNodes node ${node.id} cannot be supersededBy itself.`);
            node.supersededBy = /** @type {string} */ (touched({ field: 'supersededBy', current: node.supersededBy, next: target }));
        }
        if (ledger.size > 0) node.annotations = [...ledger];
        nodes[index] = node;
    }
    for (const node of nodes) {
        if (!addedNodeIds.has(node.id)) continue;
        const refused = derivedRefErrors({ node, ids: nodeIds }).find((finding) => finding.severity === 'error');
        if (refused) throw new Error(refused.message);
    }

    const edgeIds = new Set(edges.map((edge) => edge.id));
    for (const edge of addedEdges) {
        if (!isKnownRel({ profile: resolved, rel: edge?.rel })) throw new Error(`Patch edge uses unknown relation ${edge?.rel} (profile ${resolved.name}).`);
        if (isCustomRel({ rel: edge.rel }) && !hasNote({ edge })) throw new Error(`Custom edge ${edge.rel} needs a note that defines the relation.`);
        if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) throw new Error(`Patch edge ${edge.from} -> ${edge.to} has a dangling endpoint.`);
        if (edge.polarity !== undefined && !EDGE_POLARITIES.includes(edge.polarity)) throw new Error(`Patch edge polarity ${edge.polarity} is not positive or negative.`);
        if (edge.condition !== undefined && !nodeIds.has(edge.condition)) throw new Error(`Patch edge is conditioned on unknown node ${edge.condition}.`);
        if (edge.evidence !== undefined) {
            const ok = Array.isArray(edge.evidence) && edge.evidence.length > 0 && edge.evidence.every((item) => typeof item?.sourceId === 'string' && item.sourceId.length > 0);
            if (!ok) throw new Error('Patch edge evidence needs at least one {sourceId}.');
        }
        // A caller's id is its identity: a collision is a mistake, not something
        // to rename behind its back. An absent id gets one.
        let id = edge.id;
        if (id === undefined) id = nextEdgeId({ edgeIds, start: edges.length + 1 });
        else if (edgeIds.has(id)) throw new Error(`Patch edge id ${id} already exists.`);
        // Keep the caller's provenance when it names one; only an unlabelled edge
        // is the agent's own reading.
        const next = { confidence: 'medium', origin: 'authored', ...edge, id };
        // The explicit refusals above keep their wording; this is the parity
        // backstop, so a check added to `validateGraph` is also a check here.
        const refused = edgeErrors({ edge: /** @type {import('./model.mjs').KnowledgeEdge} */ (next), ids: nodeIds, edgeIds, profile: resolved }).find((finding) => finding.severity === 'error');
        if (refused) throw new Error(refused.message);
        edges.push(next);
    }

    if (resolved.constraints) {
        const violations = constraintFindings({ nodes, edges, profile: resolved });
        if (violations.length > 0) {
            const codes = [...new Set(violations.map((finding) => finding.code))];
            throw new ConfigurationError({
                message: `Patch violates ontology constraints (${codes.join(', ')}): ${violations[0].message}`,
                options: { option: 'patch' }
            });
        }
    }

    const remainingTombstones = tombstones.filter((entry) => tombstoneById.has(entry.id));
    if (patch.title) graph.title = patch.title;
    graph.schema = graph.schema ?? KNOWLEDGE_SCHEMA;
    graph.nodes = nodes;
    graph.edges = edges;
    if (remainingTombstones.length > 0) graph.tombstones = remainingTombstones;
    else if ('tombstones' in graph) delete graph.tombstones;
    graph.stats = statsOf({ nodes, edges });
    graph.updatedAt = nowIso;
    return graph;
}

/**
 * Extracts string items from an optional unknown metadata array.
 * @param {{value: unknown}} arg0 -
 * @returns {string[]}
 */
function stringList({ value }) {
    if (!Array.isArray(value)) return [];
    return value.filter((item) => typeof item === 'string' && item.trim().length > 0);
}

/**
 * Deterministically merges one or more source entities into `targetId`.
 * Re-points incident edges (`from`, `to`, `condition`), `derivedFrom`, and
 * `supersededBy`, drops resulting self-loops and intra-merge `same_as` edges,
 * deduplicates edges via `mergeEdges`, merges aliases and provenance onto
 * `target.meta`, records `mergedInto` tombstones, and validates the resulting
 * graph before returning. Does not mutate the caller's graph.
 * @param {{
 *   graph?: KnowledgeGraph|null,
 *   targetId?: string,
 *   sourceIds?: ReadonlyArray<string>,
 *   reason?: string,
 *   mergedAt?: Date|string|number,
 *   profile?: string|object|null,
 *   sources?: Record<string, string>|null
 * }} [arg0] -
 * @returns {{graph: KnowledgeGraph, mergedIds: string[], redirectedEdges: number, removedSelfLoops: number}}
 */
export function mergeEntities({
    graph = null,
    targetId = '',
    sourceIds = [],
    reason = 'merged',
    mergedAt = new Date(),
    profile = null,
    sources = null
} = {}) {
    if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
        throw new ConfigurationError({ message: 'mergeEntities requires a valid graph with nodes and edges.', options: { option: 'graph' } });
    }
    if (typeof targetId !== 'string' || !targetId.trim()) {
        throw new ConfigurationError({ message: 'mergeEntities requires a non-empty targetId.', options: { option: 'targetId' } });
    }
    if (!Array.isArray(sourceIds) || sourceIds.length === 0) {
        throw new ConfigurationError({ message: 'mergeEntities requires a non-empty sourceIds array.', options: { option: 'sourceIds' } });
    }

    /** @type {Map<string, KnowledgeNode>} */
    const inputById = new Map(graph.nodes.map((node) => [node.id, node]));
    if (!inputById.has(targetId)) {
        throw new ConfigurationError({ message: `mergeEntities targetId '${targetId}' does not exist in graph.`, options: { option: 'targetId' } });
    }
    /** @type {string[]} */
    const mergedIds = [];
    /** @type {Set<string>} */
    const sourceSet = new Set();
    for (const id of sourceIds) {
        if (typeof id !== 'string' || !id.trim()) {
            throw new ConfigurationError({ message: 'mergeEntities sourceIds must contain non-empty strings.', options: { option: 'sourceIds' } });
        }
        if (id === targetId) {
            throw new ConfigurationError({ message: `mergeEntities cannot merge targetId '${targetId}' into itself.`, options: { option: 'sourceIds' } });
        }
        if (!inputById.has(id)) {
            throw new ConfigurationError({ message: `mergeEntities sourceId '${id}' does not exist in graph.`, options: { option: 'sourceIds' } });
        }
        if (!sourceSet.has(id)) {
            sourceSet.add(id);
            mergedIds.push(id);
        }
    }

    const parsedDate = mergedAt instanceof Date ? mergedAt : new Date(mergedAt);
    const deletedAt = Number.isFinite(parsedDate.getTime()) ? parsedDate.toISOString() : new Date().toISOString();
    const mergeReason = typeof reason === 'string' && reason.trim().length > 0 ? reason.trim() : 'merged';

    const nextGraph = /** @type {KnowledgeGraph} */ (structuredClone(graph));
    /** @type {Map<string, KnowledgeNode>} */
    const clonedById = new Map(nextGraph.nodes.map((node) => [node.id, node]));
    const targetNode = /** @type {KnowledgeNode} */ (clonedById.get(targetId));

    /** @type {string[]} */
    const collectedAliases = [...stringList({ value: targetNode.meta?.aliases })];
    /** @type {string[]} */
    const collectedMergedFrom = [...stringList({ value: targetNode.meta?.mergedFrom })];
    for (const sourceId of mergedIds) {
        const src = /** @type {KnowledgeNode} */ (clonedById.get(sourceId));
        collectedAliases.push(sourceId);
        if (typeof src.label === 'string' && src.label.trim().length > 0) collectedAliases.push(src.label.trim());
        collectedAliases.push(...stringList({ value: src.meta?.aliases }));
        collectedMergedFrom.push(sourceId, ...stringList({ value: src.meta?.mergedFrom }));
    }
    // The target's own values win; a merged record only fills what was missing.
    const mergedFields = Object.assign({}, ...[...mergedIds].reverse().map((id) => clonedById.get(id)?.fields), targetNode.fields);
    if (Object.keys(mergedFields).length > 0) targetNode.fields = mergedFields;
    targetNode.meta = {
        ...(targetNode.meta ?? {}),
        aliases: [...new Set(collectedAliases)],
        mergedFrom: [...new Set(collectedMergedFrom)]
    };

    /** @param {string} id @returns {string} */
    const remap = (id) => (sourceSet.has(id) ? targetId : id);

    /** @type {KnowledgeNode[]} */
    const remainingNodes = [];
    for (const node of nextGraph.nodes) {
        if (sourceSet.has(node.id)) continue;
        if (Array.isArray(node.derivedFrom)) {
            const remapped = node.derivedFrom.map(remap).filter((id) => node.id !== targetId || id !== targetId);
            node.derivedFrom = [...new Set(remapped)];
        }
        if (typeof node.supersededBy === 'string' && sourceSet.has(node.supersededBy)) {
            if (node.id === targetId) delete node.supersededBy;
            else node.supersededBy = targetId;
        }
        remainingNodes.push(node);
    }
    const survivingIds = new Set(remainingNodes.map((node) => node.id));

    /** @type {KnowledgeEdge[]} */
    const untouchedEdges = [];
    /** @type {KnowledgeEdge[]} */
    const redirectedSurviving = [];
    let redirectedEdges = 0;
    let removedSelfLoops = 0;
    for (const edge of nextGraph.edges) {
        const touchesFrom = sourceSet.has(edge.from);
        const touchesTo = sourceSet.has(edge.to);
        const touchesCondition = edge.condition !== undefined && sourceSet.has(edge.condition);
        if (!touchesFrom && !touchesTo && !touchesCondition) {
            if (edge.rel === 'same_as' && edge.from === targetId && edge.to === targetId) {
                removedSelfLoops++;
                continue;
            }
            untouchedEdges.push(edge);
            continue;
        }
        const nextFrom = remap(edge.from);
        const nextTo = remap(edge.to);
        const nextCondition = edge.condition !== undefined ? remap(edge.condition) : undefined;
        if (nextFrom === nextTo) {
            removedSelfLoops++;
            continue;
        }
        redirectedEdges++;
        redirectedSurviving.push({
            ...edge,
            from: nextFrom,
            to: nextTo,
            ...(nextCondition !== undefined ? { condition: nextCondition } : {})
        });
    }

    nextGraph.nodes = remainingNodes;
    nextGraph.edges = mergeEdges({
        existing: untouchedEdges,
        incoming: redirectedSurviving,
        validNodeIds: survivingIds
    });

    /** @type {KnowledgeTombstone[]} */
    const tombstones = Array.isArray(nextGraph.tombstones)
        ? nextGraph.tombstones.map((entry) => (
            entry.mergedInto && sourceSet.has(entry.mergedInto)
                ? { ...entry, mergedInto: targetId }
                : { ...entry }
        ))
        : [];
    /** @type {Map<string, number>} */
    const tombstoneIndex = new Map(tombstones.map((entry, idx) => [entry.id, idx]));
    for (const sourceId of mergedIds) {
        const src = /** @type {KnowledgeNode} */ (clonedById.get(sourceId));
        /** @type {KnowledgeTombstone} */
        const record = {
            id: sourceId,
            deletedAt,
            ...(src.kind ? { kind: src.kind } : {}),
            reason: mergeReason,
            mergedInto: targetId
        };
        const existingIdx = tombstoneIndex.get(sourceId);
        if (existingIdx !== undefined) {
            tombstones[existingIdx] = record;
        } else {
            tombstoneIndex.set(sourceId, tombstones.length);
            tombstones.push(record);
        }
    }
    nextGraph.tombstones = tombstones;
    nextGraph.stats = statsOf({ nodes: nextGraph.nodes, edges: nextGraph.edges });
    nextGraph.updatedAt = deletedAt;
    if ('sha' in nextGraph) nextGraph.sha = graphSha({ graph: nextGraph });

    const validation = validateGraph({ graph: nextGraph, profile: profile ?? storedProfile({ graph: nextGraph }), sources });
    if (validation.status === 'fail') {
        const codes = validation.findings.filter((finding) => finding.severity === 'error').map((finding) => finding.code);
        throw new ConfigurationError({
            message: `mergeEntities produced a graph the validator refuses: ${codes.join(', ')}.`,
            options: { option: 'mergeEntities' }
        });
    }

    return { graph: nextGraph, mergedIds, redirectedEdges, removedSelfLoops };
}

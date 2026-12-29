// @ts-check
/**
 * @file Corpus cache — persist a built graph, detect a delta, rebuild only what moved.
 * @version 0.27.0
 *
 * @description
 * A large corpus is expensive to read once and much more expensive to enrich.
 * The mechanical pass is cheap and deterministic; the agent's work is the part
 * worth keeping. This module makes both reusable:
 *
 *   manifest.json   the source fingerprints a build was made from
 *   graph.json      the graph itself (already the canonical store)
 *
 * `syncCorpus()` is load-or-build in one call: identical corpus and identical
 * shape means no work at all; a changed corpus rebuilds the mechanical layer and
 * **re-anchors the agent's nodes by aligning both graphs per source identity**,
 * the way a diff aligns two files, so enrichment survives an edit, a deletion or
 * a reorder it does not depend on and is dropped where its evidence is gone. A
 * hit is proved before it is trusted — the manifest must still describe the
 * stored graph's mechanical layer and shape — and a store that fails is rebuilt.
 *
 * Why a content key and not the node id: ids are line-based (`S1-p-12`), so a
 * single inserted line renames every paragraph below it. `node.key` is a hash of
 * the node's own text, which is stable when the file moves around it.
 */

import { realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ConfigurationError } from '../../core/errors.mjs';
import { readStoredJson, writeJsonAtomic } from '../../support/fs-store.mjs';
import { withFileLock } from '../../support/file-lock.mjs';
import { buildGraph, nodeKey, sourceSha, KNOWLEDGE_BUILD_VERSION } from './build.mjs';
import { GENERIC_PROFILE, KNOWLEDGE_SCHEMA, CORE_RELATIONS, assertionOf, edgeErrors, graphSha, isMechanicalNode, mergeEdges, nodeErrors, normalizeConstraints, normalizeText, profileDefinitionOf, resolveProfile, sliceSha, statsOf, storedProfile, validateGraph, sourceIdentity } from './model.mjs';
export { assertionOf, sourceIdentity } from './model.mjs';
import { appendKnowledgeLog, readWikiSha, renderWiki } from './render.mjs';
import { DEFAULT_KNOWLEDGE_DIR, adoptedProfile, knowledgePaths, loadGraph } from './store.mjs';
import { coverShape, decomposeSources, proposeExtension, proposeShape, shapeFor } from './shape.mjs';
import { keepRemainder, readDocuments } from './documents.mjs';
import { linkDocuments, statedVersions } from './link.mjs';

/** The file that records what a build was made from. */
export const MANIFEST_FILE = 'manifest.json';

/**
 * @typedef {(arg: {sources: Array<{id: string, path?: string|null, name: string, text: string}>, profile: import('./model.mjs').KnowledgeProfile, title: string, hierarchy?: {levels?: string[], levelKinds?: Record<number, string>}|null}) => import('./model.mjs').KnowledgeGraph|Promise<import('./model.mjs').KnowledgeGraph>} KnowledgeBuilder
 */

/**
 * @typedef {{dir?: string, paths?: Array<string>, sources?: Array<{id: string, path?: string|null, name: string, text: string}>|null, profile?: string|object|null, now?: Date, hierarchy?: {levels?: string[], levelKinds?: Record<number, string>}|null, scope?: string, ontology?: 'auto'|null, shape?: import('./shape.mjs').KnowledgeShape|null, versions?: ReadonlyArray<ReadonlyArray<string>>|null}} SyncCorpusBase
 *
 * `versions` lists documents that replace one another, oldest first. It is kept
 * with the store: leave it out to keep what was stated, pass `[]` to take it back.
 *
 * `shape` decomposes the corpus as given, e.g. one `refineShape` settled. Without
 * it an adopted ontology's shape applies, and without that the corpus is
 * inspected: structured files are always shaped, prose too under `ontology: 'auto'`.
 */

/**
 * @typedef {(SyncCorpusBase & {build?: undefined, buildVersion?: number})|(SyncCorpusBase & {build: KnowledgeBuilder, buildVersion: number})} SyncCorpusOptions
 */

/**
 * One source's identity: what it was called, where it lives, and what it held.
 * @typedef {Object} SourceFingerprint
 * @property {string} id
 * @property {string|null} path
 * @property {string} name
 * @property {number} chars
 * @property {string} sha256
 */

/**
 * One corpus scope's record: the build proof for one corpus within the store.
 * @typedef {Object} CorpusScopeRecord
 * @property {string} key
 * @property {number} [buildVersion] - the extractor version the key was made with
 * @property {string} profile
 * @property {{name: string, kinds: Array<string>, relations: Array<string>, levels?: Array<string>, constraints?: import('./model.mjs').ProfileConstraints}} [profileDefinition]
 * @property {{levels?: string[], levelKinds?: Record<number, string>}} [hierarchy]
 * @property {Array<SourceFingerprint>} sources
 * @property {string} [mechanicalSha] - sha256 of the graph's mechanical layer
 * @property {{added: Array<string>, changed: Array<string>, removed: Array<string>, unchanged: Array<string>, clean: boolean}} [delta]
 * @property {{kept: number, dropped: number, droppedEdges: number}} [derived]
 * @property {string} [builtAt]
 * @property {boolean} [shaped] - the profile was derived from the data, so the next sync derives it again
 */

/**
 * What a build was made from, one record per corpus scope.
 * @typedef {Object} CorpusManifest
 * @property {string} schema
 * @property {number} version
 * @property {Record<string, CorpusScopeRecord>} [scopes]
 * @property {string} [key] - v1 single-corpus record (read as the default scope)
 * @property {number} [buildVersion]
 * @property {string} [profile]
 * @property {{name: string, kinds: Array<string>, relations: Array<string>, levels?: Array<string>, constraints?: import('./model.mjs').ProfileConstraints}} [profileDefinition]
 * @property {{levels?: string[], levelKinds?: Record<number, string>}} [hierarchy]
 * @property {Array<SourceFingerprint>} [sources]
 * @property {string} [mechanicalSha]
 * @property {{added: Array<string>, changed: Array<string>, removed: Array<string>, unchanged: Array<string>, clean: boolean}} [delta]
 * @property {{kept: number, dropped: number, droppedEdges: number}} [derived]
 * @property {string} [builtAt]
 */

/**
 * @param {{dir?: string}} [arg0] -
 * @returns {string}
 */
export function manifestPath({ dir = DEFAULT_KNOWLEDGE_DIR } = {}) {
    return join(knowledgePaths({ dir }).dir, MANIFEST_FILE);
}

/**
 * Reads the sources from disk, in the order given (the order is part of the key).
 * @param {{paths?: Array<string>}} arg0 -
 * @returns {Array<{id: string, path: string, name: string, text: string}>}
 */
export function readSources({ paths = [] } = {}) {
    return readDocuments({ paths });
}

/**
 * @param {{sources?: Array<{id: string, path?: string|null, name?: string, text: string}>}} arg0 -
 * @returns {Array<SourceFingerprint>}
 */
export function fingerprintSources({ sources = [] } = {}) {
    return sources.map((source) => ({
        id: source.id,
        path: source.path ?? null,
        name: source.name ?? '',
        chars: String(source.text ?? '').length,
        sha256: sourceSha({ text: source.text })
    }));
}

/**
 * The file a source path actually names, for the duplicate check only — a
 * symlink and its target, or a case variant on a case-insensitive volume, are
 * one file even though their spellings differ. Never stored: the identity stays
 * portable.
 * @param {{path?: string|null}} arg0 -
 * @returns {string|null}
 */
function canonicalPath({ path } = {}) {
    if (typeof path !== 'string' || !path.trim()) return null;
    try {
        return realpathSync.native(path.trim());
    } catch {
        // A missing file is `readSources`' error to report, not identity's.
        return null;
    }
}

/**
 * A corpus that lists the same document twice cannot be fingerprinted, keyed or
 * deltaed honestly: one identity, one source. Nor may two sources share an id,
 * because node provenance carries only the id. Refused before anything is built
 * or written, so a refusal cannot leave a half-written store behind.
 * @param {{sources?: Array<SourceFingerprint>}} arg0 -
 * @returns {void}
 */
function assertDistinctIdentities({ sources = [] } = {}) {
    /** @type {Map<string, SourceFingerprint>} */
    const seenIds = new Map();
    /** @type {Map<string, SourceFingerprint>} */
    const seenIdentities = new Map();
    /** @type {Map<string, SourceFingerprint>} */
    const seenFiles = new Map();
    for (const source of sources) {
        const id = String(source?.id ?? '');
        const sameId = seenIds.get(id);
        if (sameId) throw new Error(`Two corpus sources share the id ${id}: provenance names only the id, so it must be unique.`);
        seenIds.set(id, source);

        const identity = sourceIdentity({ source });
        const previous = seenIdentities.get(identity);
        if (previous) throw new Error(`Two corpus sources share the identity ${identity}: ${previous.id} and ${source.id}.`);
        seenIdentities.set(identity, source);

        const file = canonicalPath({ path: source?.path });
        if (!file) continue;
        const clash = seenFiles.get(file);
        if (clash) throw new Error(`Two corpus sources resolve to the same file ${file}: ${clash.id} and ${source.id}.`);
        seenFiles.set(file, source);
    }
}

/**
 * What changed between the corpus a graph was built from and the one on disk.
 *
 * Matched by source identity when both sides have one (a renamed file is a
 * remove + add, which is honest), otherwise by `id`. The reported keys are
 * identity strings, e.g. `/x/a.md`.
 * @param {{stored?: Array<SourceFingerprint>, current?: Array<SourceFingerprint>}} arg0 -
 * @returns {{added: Array<string>, changed: Array<string>, removed: Array<string>, unchanged: Array<string>, clean: boolean}}
 */
export function sourceDelta({ stored = [], current = [] } = {}) {
    const keyOf = (/** @type {SourceFingerprint} */ source) => sourceIdentity({ source });
    const before = new Map(stored.map((source) => [keyOf(source), source]));
    const after = new Map(current.map((source) => [keyOf(source), source]));
    /** @type {Array<string>} */
    const added = [];
    const changed = [];
    const unchanged = [];
    for (const [key, source] of after) {
        const previous = before.get(key);
        if (!previous) added.push(key);
        else if (previous.sha256 !== source.sha256) changed.push(key);
        else unchanged.push(key);
    }
    const removed = [...before.keys()].filter((key) => !after.has(key));
    return { added, changed, removed, unchanged, clean: added.length === 0 && changed.length === 0 && removed.length === 0 };
}

/**
 * The build identity: sources by identity and content, plus the vocabulary that
 * shaped them and the extractor version. Two runs with the same key cannot
 * produce a different mechanical graph, which is what makes reuse safe.
 *
 * `name` is part of the profile: two same-shape vocabularies with different
 * names are different builds, so a rename is recorded instead of hidden.
 * @param {{sources?: Array<SourceFingerprint>, profile?: string|object|null, buildVersion?: number, hierarchy?: {levels?: string[], levelKinds?: Record<number, string>}|null, shape?: import('./shape.mjs').KnowledgeShape|null, versions?: ReadonlyArray<ReadonlyArray<string>>|null}} arg0 -
 * @returns {string}
 */
export function corpusKey({ sources = [], profile = null, buildVersion = KNOWLEDGE_BUILD_VERSION, hierarchy = null, shape = null, versions = null } = {}) {
    const resolved = resolveProfile({ profile: profile ?? null });
    const declaredLevelKinds = hierarchy?.levelKinds;
    const levelKinds = declaredLevelKinds
        ? Object.keys(declaredLevelKinds).map(Number).filter((level) => Number.isFinite(level)).sort((a, b) => a - b).map((level) => [level, String(declaredLevelKinds[level])])
        : null;
    const hierarchyDescription = hierarchy && (hierarchy.levels || levelKinds)
        ? { ...(hierarchy.levels ? { levels: [...hierarchy.levels] } : {}), ...(levelKinds ? { levelKinds } : {}) }
        : null;
    const stable = JSON.stringify({
        schema: KNOWLEDGE_SCHEMA,
        buildVersion,
        profile: {
            name: resolved.name,
            kinds: [...resolved.kinds].sort(),
            relations: [...resolved.relations].sort(),
            ...(resolved.levels ? { levels: [...resolved.levels] } : {}),
            ...(resolved.constraints ? { constraints: resolved.constraints } : {})
        },
        hierarchy: hierarchyDescription,
        // What decides the reading, not the evidence beside it.
        ...(shape ? { shape: { collections: shape.collections.map(({ count, why, confidence, doubts, ...plan }) => plan), outline: shape.outline } } : {}),
        ...(versions?.length ? { versions } : {}),
        sources: sources
            .map((source) => ({ path: sourceIdentity({ source }), sha256: source.sha256 }))
            .sort((a, b) => String(a.path).localeCompare(String(b.path)))
    });
    return createHash('sha256').update(stable, 'utf8').digest('hex');
}

/**
 * @param {{dir?: string}} [arg0] -
 * @returns {Promise<CorpusManifest|null>}
 */
export async function loadManifest({ dir = DEFAULT_KNOWLEDGE_DIR } = {}) {
    const read = await readStoredJson({ filePath: manifestPath({ dir }) });
    return read.status === 'ok' ? read.value : null;
}

/**
 * Loads the persisted graph and its manifest. Neither existing is normal.
 * @param {{dir?: string}} [arg0] -
 * @returns {Promise<{graph: import('./model.mjs').KnowledgeGraph|null, manifest: CorpusManifest|null}>}
 */
export async function loadCorpus({ dir = DEFAULT_KNOWLEDGE_DIR } = {}) {
    const [graphRead, manifest] = await Promise.all([loadGraph({ dir }), loadManifest({ dir })]);
    return { graph: graphRead.status === 'ok' ? /** @type {import('./model.mjs').KnowledgeGraph} */ (graphRead.graph) : null, manifest };
}

/**
 * The per-scope records a manifest carries. A v1 manifest is one record, and
 * that record is the `default` scope.
 * @param {{manifest?: any}} arg0 -
 * @returns {Record<string, CorpusScopeRecord>}
 */
function manifestScopes({ manifest } = {}) {
    if (!manifest || typeof manifest !== 'object') return {};
    if (Number(manifest.version) >= 2 && manifest.scopes && typeof manifest.scopes === 'object' && !Array.isArray(manifest.scopes)) {
        return manifest.scopes;
    }
    if (manifest.key) return { default: manifest };
    return {};
}

/**
 * Allocates a source id that does not collide with `reserved` or `used`,
 * keeping `preferred` when it is free and otherwise choosing the lowest
 * unused `S{n}`. Marks the chosen id in `used`.
 * @param {{preferred: string, reserved: Set<string>, used: Set<string>}} arg0 -
 * @returns {string}
 */
export function allocateSourceId({ preferred, reserved, used }) {
    let id = String(preferred);
    if (reserved.has(id) || used.has(id)) {
        let n = 1;
        while (reserved.has(`S${n}`) || used.has(`S${n}`)) n++;
        id = `S${n}`;
    }
    used.add(id);
    return id;
}

/**
 * Source identities owned by `scope`: its manifest record plus any source on
 * `graph.sources` stamped with `scope` (recovering from a crash between writing
 * `graph.json` and `manifest.json`), excluding identities claimed by another
 * scope's manifest record.
 * @param {{stored: import('./model.mjs').KnowledgeGraph|null, scopes: Record<string, CorpusScopeRecord>, scope: string}} arg0 -
 * @returns {Set<string>}
 */
function scopeOwnedIdentities({ stored, scopes, scope }) {
    /** @type {Set<string>} */
    const otherIdentities = new Set();
    for (const [name, record] of Object.entries(scopes)) {
        if (name === scope) continue;
        for (const source of record?.sources ?? []) otherIdentities.add(sourceIdentity({ source }));
    }
    const owned = new Set((scopes[scope]?.sources ?? []).map((source) => sourceIdentity({ source })));
    for (const source of stored?.sources ?? []) {
        if (/** @type {any} */ (source)?.scope !== scope) continue;
        const identity = sourceIdentity({ source });
        if (!otherIdentities.has(identity)) owned.add(identity);
    }
    return owned;
}

/**
 * Source ids this scope may use. Two corpora each read as `S1` must not collide
 * in one graph, so another scope's ids are reserved; this scope's own previous
 * ids are kept, which keeps its node ids stable.
 * @param {{sources: Array<{id: string, path?: string|null, name?: string, text: string}>, stored: import('./model.mjs').KnowledgeGraph|null, scopes: Record<string, CorpusScopeRecord>, scope: string}} arg0 -
 * @returns {Array<{id: string, path?: string|null, name?: string, text: string}>}
 */
function scopeSources({ sources, stored, scopes, scope }) {
    /** @type {Map<string, string>} */
    const storedByIdentity = new Map();
    for (const source of stored?.sources ?? []) {
        const identity = sourceIdentity({ source });
        if (!storedByIdentity.has(identity)) storedByIdentity.set(identity, String(source.id));
    }
    const ownIdentities = scopeOwnedIdentities({ stored, scopes, scope });
    /** @type {Set<string>} */
    const reserved = new Set();
    for (const [name, record] of Object.entries(scopes)) {
        if (name === scope) continue;
        for (const source of record?.sources ?? []) reserved.add(String(source.id));
    }
    for (const source of stored?.sources ?? []) {
        const identity = sourceIdentity({ source });
        const current = sources.some((candidate) => sourceIdentity({ source: candidate }) === identity);
        if (!ownIdentities.has(identity) && !current) reserved.add(String(source.id));
    }
    /** @type {Set<string>} */
    const used = new Set();
    return sources.map((source) => {
        const identity = sourceIdentity({ source });
        const existing = storedByIdentity.get(identity);
        if (existing && !reserved.has(existing) && !used.has(existing)) {
            used.add(existing);
            return { ...source, id: existing };
        }
        const id = allocateSourceId({ preferred: String(source.id), reserved, used });
        return { ...source, id };
    });
}

/**
 * The builder-owned projection of one mechanical node.
 *
 * `applyPatch.updateNodes` annotates a mechanical node (`label`, `tags`, …) and
 * that annotation is the agent's, not the builder's: hashing the whole object
 * would make the cache miss and lose it. So only builder-owned fields are hashed,
 * and a builder change is caught by `buildVersion` in the corpus key.
 * @param {{node: any}} arg0 -
 * @returns {Record<string, unknown>}
 */
function mechanicalNode({ node }) {
    /** @type {Record<string, unknown>} */
    const projection = {};
    for (const field of ['id', 'kind', 'text', 'source', 'key', 'headingPath', 'surface', 'derived', 'origin', 'fields', 'notices']) {
        if (node?.[field] !== undefined) projection[field] = node[field];
    }
    return projection;
}

/**
 * sha256 of the part of the graph the builder owns: the sources in scope, the
 * builder's projection of the mechanical nodes in scope and the mechanical edges
 * whose both endpoints are in that node set, in stored order.
 *
 * `identities` is the corpus a sync is responsible for. Scoping matters because
 * a store may also hold surfaces this sync does not own (memory facts, todos):
 * a no-op sync must not rebuild them away, so the proof is a proof about its own
 * layer only. Without `identities` the whole graph is hashed.
 *
 * This is the proof the manifest carries. A patch moves authored work only, so
 * it does not change this hash; a builder field removed or altered behind the
 * manifest's back does, and the next sync rebuilds instead of trusting the
 * store. It cannot stand in for `graphSha` — a patch changes that one, and then
 * no store would ever be reusable.
 * @param {{graph?: import('./model.mjs').KnowledgeGraph|null, identities?: Iterable<string>|null}} arg0 -
 * @returns {string}
 */
export function mechanicalSha({ graph, identities = null } = {}) {
    const scope = identities ? new Set(identities) : null;
    const registered = sourceIdentities({ graph });
    const sources = (graph?.sources ?? []).filter((source) => !scope || scope.has(sourceIdentity({ source })));
    const nodes = (graph?.nodes ?? [])
        .filter((node) => isMechanicalNode({ node }))
        .filter((node) => {
            if (!scope) return true;
            const identity = identityOfNode({ node, identities: registered });
            return identity !== null && scope.has(identity);
        })
        .map((node) => mechanicalNode({ node }));
    const nodeIds = new Set(nodes.map((node) => node.id));
    // An edge id is store bookkeeping (`E1`, `E2`, …), not builder output: a
    // second scope's build renumbers it, and hashing it would make that scope's
    // sync invalidate this one's proof.
    const edges = (graph?.edges ?? []).filter((edge) => (edge?.origin ?? 'mechanical') === 'mechanical'
        && (!scope || (nodeIds.has(edge.from) && nodeIds.has(edge.to))))
        .map((/** @type {any} */ edge) => {
            const projection = { ...edge };
            delete projection.id;
            return projection;
        });
    const payload = JSON.stringify({ sources, nodes, edges });
    return createHash('sha256').update(payload, 'utf8').digest('hex');
}

/**
 * The vocabulary a record describes, normalised for comparison, or `null` when
 * the record carries no definition at all.
 * @param {{record?: any}} arg0 -
 * @returns {{name: string, kinds: Array<string>, relations: Array<string>, levels: Array<string>|null, constraints: import('./model.mjs').ProfileConstraints|null}|null}
 */
function profileShape({ record }) {
    const definition = record?.profileDefinition;
    if (!definition || !Array.isArray(definition.kinds) || definition.kinds.length === 0) return null;
    const kinds = [...definition.kinds].map(String).sort();
    const relations = [...(definition.relations ?? CORE_RELATIONS)].map(String).sort();
    /** @type {import('./model.mjs').ProfileConstraints|null} */
    let constraints = null;
    if (definition.constraints !== undefined) {
        try {
            constraints = normalizeConstraints({ constraints: definition.constraints, kinds, relations }) ?? null;
        } catch {
            // A malformed stored constraint cannot prove a match; force a healing rebuild.
            return null;
        }
    }
    return {
        name: String(definition.name ?? record?.profile ?? ''),
        kinds,
        relations,
        levels: Array.isArray(definition.levels) ? definition.levels.map(String) : null,
        constraints
    };
}

/**
 * Do a graph and its manifest describe the same shape? Both must carry a
 * definition: the definition is what makes a graph re-validatable and the name
 * alone cannot tell two shapes apart, so a missing one forces one healing
 * rebuild instead of blessing the record as reusable.
 * @param {{graph?: any, manifest?: any}} arg0 -
 * @returns {boolean}
 */
function sameShape({ graph, manifest }) {
    const fromGraph = profileShape({ record: graph });
    const fromManifest = profileShape({ record: manifest });
    if (!fromGraph || !fromManifest) return false;
    return fromGraph.name === fromManifest.name
        && JSON.stringify(fromGraph.kinds) === JSON.stringify(fromManifest.kinds)
        && JSON.stringify(fromGraph.relations) === JSON.stringify(fromManifest.relations)
        && JSON.stringify(fromGraph.levels) === JSON.stringify(fromManifest.levels)
        && JSON.stringify(fromGraph.constraints) === JSON.stringify(fromManifest.constraints);
}

/**
 * Deterministically merges constraints across heterogeneous scopes so alternating
 * syncs converge on the same store-wide schema.
 * @param {{profiles: Array<import('./model.mjs').KnowledgeProfile>}} arg0 -
 * @returns {import('./model.mjs').ProfileConstraints|undefined}
 */
function mergeConstraints({ profiles }) {
    if (!Array.isArray(profiles) || profiles.length === 0) return undefined;
    if (profiles.length === 1) return profiles[0]?.constraints;
    const allRelations = [...new Set(profiles.flatMap((profile) => profile.relations ?? []))].sort();
    const allKinds = [...new Set(profiles.flatMap((profile) => profile.kinds ?? []))].sort();
    /** @type {Record<string, {domain?: Array<string>, range?: Array<string>, cardinality?: 'one'|'many'}>} */
    const relations = {};
    for (const rel of allRelations) {
        const owners = profiles.filter((profile) => (profile.relations ?? []).includes(rel));
        if (owners.length === 0) continue;
        const rules = owners.map((profile) => profile.constraints?.relations?.[rel]);
        /** @type {{domain?: Array<string>, range?: Array<string>, cardinality?: 'one'|'many'}} */
        const entry = {};
        if (rules.every((rule) => Array.isArray(rule?.domain) && rule.domain.length > 0)) {
            entry.domain = [...new Set(rules.flatMap((rule) => rule?.domain ?? []))].sort();
        }
        if (rules.every((rule) => Array.isArray(rule?.range) && rule.range.length > 0)) {
            entry.range = [...new Set(rules.flatMap((rule) => rule?.range ?? []))].sort();
        }
        if (rules.every((rule) => rule?.cardinality === 'one')) {
            entry.cardinality = 'one';
        } else if (rules.every((rule) => rule?.cardinality === 'one' || rule?.cardinality === 'many')) {
            entry.cardinality = 'many';
        }
        if (Object.keys(entry).length > 0) relations[rel] = entry;
    }
    /** @type {Record<string, {required: Array<string>}>} */
    const kinds = {};
    for (const kind of allKinds) {
        const owners = profiles.filter((profile) => (profile.kinds ?? []).includes(kind));
        if (owners.length === 0) continue;
        const requiredLists = owners.map((profile) => profile.constraints?.kinds?.[kind]?.required ?? []);
        if (requiredLists.some((list) => list.length === 0)) continue;
        const shared = [...new Set(requiredLists[0].filter((field) => requiredLists.every((list) => list.includes(field))))].sort();
        if (shared.length > 0) kinds[kind] = { required: shared };
    }
    const hasRelations = Object.keys(relations).length > 0;
    const hasKinds = Object.keys(kinds).length > 0;
    if (!hasRelations && !hasKinds) return undefined;
    return {
        ...(hasRelations ? { relations } : {}),
        ...(hasKinds ? { kinds } : {})
    };
}

/**
 * The store-wide profile that validates every active scope in the graph.
 * Single-profile stores keep `resolved` verbatim; heterogeneous multi-scope
 * stores use a deterministic union so no scope's nodes are dropped and
 * alternating syncs stabilize on the same shape.
 * @param {{resolved: import('./model.mjs').KnowledgeProfile, scopes: Record<string, CorpusScopeRecord>, scope: string}} arg0 -
 * @returns {import('./model.mjs').KnowledgeProfile}
 */
function effectiveStoreProfile({ resolved, scopes, scope }) {
    /** @type {Array<import('./model.mjs').KnowledgeProfile>} */
    const profiles = [resolved];
    for (const [name, record] of Object.entries(scopes)) {
        if (name === scope) continue;
        const raw = record?.profileDefinition ?? record?.profile ?? null;
        if (!raw) continue;
        try {
            profiles.push(resolveProfile({ profile: raw }));
        } catch {
            // An unresolvable sibling scope is surfaced when that scope syncs.
        }
    }
    const base = { profileDefinition: profileDefinitionOf({ profile: resolved }) };
    const homogeneous = profiles.every((candidate) => sameShape({
        graph: base,
        manifest: { profileDefinition: profileDefinitionOf({ profile: candidate }) }
    }));
    if (homogeneous) return resolved;
    const names = [...new Set(profiles.map((item) => item.name))].sort();
    const kinds = [...new Set(profiles.flatMap((item) => item.kinds))].sort();
    const relations = [...new Set(profiles.flatMap((item) => item.relations))].sort();
    const levels = [...new Set(profiles.flatMap((item) => item.levels ?? []))].sort();
    const constraints = mergeConstraints({ profiles });
    return resolveProfile({
        profile: {
            name: names.join('+'),
            kinds,
            relations,
            ...(levels.length > 0 ? { levels } : {}),
            ...(constraints ? { constraints } : {})
        }
    });
}

/**
 * The identity each registered source id stands for on one graph: its normalised
 * path, or the id when the graph records no path.
 * @param {{graph?: any}} arg0 -
 * @returns {Map<string, string>}
 */
function sourceIdentities({ graph }) {
    /** @type {Map<string, string>} */
    const identities = new Map();
    for (const source of graph?.sources ?? []) {
        if (!source?.id) continue;
        identities.set(String(source.id), sourceIdentity({ source }));
    }
    return identities;
}

/**
 * The identity a node belongs to. A node whose sourceId is not registered on
 * this graph falls back to that id, so an incomplete sources array still aligns.
 * @param {{node: any, identities: Map<string, string>}} arg0 -
 * @returns {string|null}
 */
function identityOfNode({ node, identities }) {
    const sourceId = node?.source?.sourceId;
    if (typeof sourceId !== 'string' && typeof sourceId !== 'number') return null;
    const key = String(sourceId);
    if (!key) return null;
    return identities.get(key) ?? key;
}

/**
 * The nodes of one source identity in document order — the sequence in which
 * occurrences are identified. Selecting by identity rather than by input index
 * is what keeps an anchor on its document when the corpus is reordered.
 * @param {{graph: any, identity: string, identities: Map<string, string>}} arg0 -
 * @returns {Array<any>}
 */
function sourceSequence({ graph, identity, identities }) {
    return (graph?.nodes ?? [])
        .filter((/** @type {any} */ node) => node?.source && identityOfNode({ node, identities }) === identity)
        .map((/** @type {any} */ node) => node.key ? node : { ...node, key: nodeKey({ node }) })
        .sort((/** @type {any} */ left, /** @type {any} */ right) => Number(left.source.start) - Number(right.source.start));
}

/**
 * Groups indices of both sequences by node key.
 * @param {{stored: Array<any>, fresh: Array<any>, storedIndices: Array<number>, freshIndices: Array<number>}} arg0 -
 * @returns {Map<string, {stored: Array<number>, fresh: Array<number>}>}
 */
function groupByKey({ stored, fresh, storedIndices, freshIndices }) {
    /** @type {Map<string, {stored: Array<number>, fresh: Array<number>}>} */
    const groups = new Map();
    for (const index of storedIndices) {
        const key = stored[index].key;
        const group = groups.get(key) ?? { stored: [], fresh: [] };
        group.stored.push(index);
        groups.set(key, group);
    }
    for (const index of freshIndices) {
        const key = fresh[index].key;
        const group = groups.get(key) ?? { stored: [], fresh: [] };
        group.fresh.push(index);
        groups.set(key, group);
    }
    return groups;
}

/**
 * Keys that occur exactly once on each side, reduced to the longest run that is
 * in the same order on both. These are the diff's fixed points: everything
 * between them is aligned locally, so one edit cannot shift the rest.
 * @param {{stored: Array<any>, fresh: Array<any>}} arg0 -
 * @returns {Array<[number, number]>} stored index → fresh index, in order
 */
function uniqueAnchors({ stored, fresh }) {
    /** @type {Map<string, number>} */
    const freshIndex = new Map();
    /** @type {Map<string, number>} */
    const freshCount = new Map();
    for (let index = 0; index < fresh.length; index++) {
        const key = fresh[index].key;
        freshCount.set(key, (freshCount.get(key) ?? 0) + 1);
        freshIndex.set(key, index);
    }
    /** @type {Map<string, number>} */
    const storedCount = new Map();
    for (const node of stored) storedCount.set(node.key, (storedCount.get(node.key) ?? 0) + 1);

    /** @type {Array<[number, number]>} */
    const candidates = [];
    for (let index = 0; index < stored.length; index++) {
        const key = stored[index].key;
        if ((storedCount.get(key) ?? 0) !== 1 || (freshCount.get(key) ?? 0) !== 1) continue;
        candidates.push([index, /** @type {number} */ (freshIndex.get(key))]);
    }

    // Longest increasing subsequence of the fresh positions.
    /** @type {Array<number>} */
    const tails = [];
    /** @type {Array<number>} */
    const previous = new Array(candidates.length).fill(-1);
    for (let index = 0; index < candidates.length; index++) {
        let low = 0;
        let high = tails.length;
        while (low < high) {
            const middle = (low + high) >> 1;
            if (candidates[tails[middle]][1] < candidates[index][1]) low = middle + 1;
            else high = middle;
        }
        if (low > 0) previous[index] = tails[low - 1];
        if (low === tails.length) tails.push(index);
        else tails[low] = index;
    }
    /** @type {Array<[number, number]>} */
    const anchors = [];
    let cursor = tails.length > 0 ? tails[tails.length - 1] : -1;
    while (cursor >= 0) {
        anchors.push(candidates[cursor]);
        cursor = previous[cursor];
    }
    return anchors.reverse();
}

/**
 * Maps every stored node of one source to the fresh node that is the same
 * occurrence, in four steps:
 *
 *  1. a key that occurs once on each side is an anchor;
 *  2. between anchors, same-key occurrences pair in order;
 *  3. a key left over on both sides pairs in order — the block moved;
 *  4. a surplus occurrence in a segment that still holds its key attaches to it,
 *     because the text survives even though its position does not.
 *
 * Step 4 is scoped to the segment, not the whole source: that is what stops a
 * deleted clause from borrowing an identical clause in another section.
 * @param {{stored: Array<any>, fresh: Array<any>}} arg0 -
 * @returns {Map<string, string>} stored node id → fresh node id
 */
function alignSource({ stored, fresh }) {
    /** @type {Map<string, string>} */
    const idMap = new Map();
    /** @type {Set<number>} */
    const pairedStored = new Set();
    /** @type {Set<number>} */
    const pairedFresh = new Set();

    /** @type {number} */
    let storedFrom = 0;
    /** @type {number} */
    let freshFrom = 0;

    /**
     * Pairs the two index ranges between anchors.
     * @param {{storedTo: number, freshTo: number}} arg0 -
     * @returns {void}
     */
    const alignSegment = ({ storedTo, freshTo }) => {
        /** @type {Array<number>} */
        const storedIndices = [];
        for (let index = storedFrom; index < storedTo; index++) if (!pairedStored.has(index)) storedIndices.push(index);
        /** @type {Array<number>} */
        const freshIndices = [];
        for (let index = freshFrom; index < freshTo; index++) if (!pairedFresh.has(index)) freshIndices.push(index);
        for (const group of groupByKey({ stored, fresh, storedIndices, freshIndices }).values()) {
            const count = Math.min(group.stored.length, group.fresh.length);
            for (let index = 0; index < count; index++) {
                idMap.set(stored[group.stored[index]].id, fresh[group.fresh[index]].id);
                pairedStored.add(group.stored[index]);
                pairedFresh.add(group.fresh[index]);
            }
            if (group.fresh.length === 0) continue;
            const survivorId = fresh[group.fresh[group.fresh.length - 1]].id;
            for (let index = count; index < group.stored.length; index++) {
                idMap.set(stored[group.stored[index]].id, survivorId);
                pairedStored.add(group.stored[index]);
            }
        }
        storedFrom = storedTo;
        freshFrom = freshTo;
    };

    for (const [storedIndex, freshIndex] of uniqueAnchors({ stored, fresh })) {
        alignSegment({ storedTo: storedIndex, freshTo: freshIndex });
        idMap.set(stored[storedIndex].id, fresh[freshIndex].id);
        pairedStored.add(storedIndex);
        pairedFresh.add(freshIndex);
        storedFrom = storedIndex + 1;
        freshFrom = freshIndex + 1;
    }
    alignSegment({ storedTo: stored.length, freshTo: fresh.length });

    /** @type {Array<number>} */
    const storedLeft = [];
    for (let index = 0; index < stored.length; index++) if (!pairedStored.has(index)) storedLeft.push(index);
    /** @type {Array<number>} */
    const freshLeft = [];
    for (let index = 0; index < fresh.length; index++) if (!pairedFresh.has(index)) freshLeft.push(index);
    for (const group of groupByKey({ stored, fresh, storedIndices: storedLeft, freshIndices: freshLeft }).values()) {
        const count = Math.min(group.stored.length, group.fresh.length);
        for (let index = 0; index < count; index++) idMap.set(stored[group.stored[index]].id, fresh[group.fresh[index]].id);
    }
    return idMap;
}

/** The fields `applyPatch.updateNodes` may write, and `carryAnnotations` copies. */
export const ANNOTATION_FIELDS = Object.freeze(['label', 'tags', 'terms', 'salience', 'confidence', 'tier', 'boundaries']);

/**
 * Fresh nodes per source identity, each with a content key guaranteed.
 * @param {{graph?: any, identities: Map<string, string>}} arg0 -
 * @returns {Map<string, Array<any>>}
 */
function freshNodesByIdentity({ graph, identities }) {
    /** @type {Map<string, Array<any>>} */
    const byIdentity = new Map();
    for (const node of graph?.nodes ?? []) {
        if (!node?.source) continue;
        const identity = identityOfNode({ node, identities });
        if (!identity) continue;
        const entry = node.key ? node : { ...node, key: nodeKey({ node }) };
        const list = byIdentity.get(identity);
        if (list) list.push(entry);
        else byIdentity.set(identity, [entry]);
    }
    return byIdentity;
}

/**
 * Fresh source records per identity. `chars` bounds a carried span; an unknown
 * length is treated as unbounded, so a missing record never deletes evidence.
 * @param {{graph?: any}} arg0 -
 * @returns {Map<string, {id: string, chars?: number}>}
 */
function freshSourceByIdentity({ graph }) {
    /** @type {Map<string, {id: string, chars?: number}>} */
    const byIdentity = new Map();
    for (const source of graph?.sources ?? []) {
        if (!source) continue;
        const identity = sourceIdentity({ source });
        const chars = Number.isFinite(source.chars) ? Number(source.chars) : undefined;
        const previous = byIdentity.get(identity);
        if (!previous) byIdentity.set(identity, chars === undefined ? { id: String(source.id) } : { id: String(source.id), chars });
        else if (chars !== undefined && (previous.chars === undefined || chars > previous.chars)) previous.chars = chars;
    }
    return byIdentity;
}

/**
 * Rewrites `edge.evidence[].sourceId` by source identity so a source reorder
 * keeps each citation on its own document.
 * @param {{evidence?: Array<{sourceId: string, note?: string}>, storedIdentities: Map<string, string>, freshSources: Map<string, {id: string, chars?: number}>}} arg0 -
 * @returns {Array<{sourceId: string, note?: string}>|undefined}
 */
function rewriteEvidence({ evidence, storedIdentities, freshSources }) {
    if (!Array.isArray(evidence)) return undefined;
    return evidence.map((item) => {
        if (!item || typeof item.sourceId !== 'string') return item;
        const identity = storedIdentities.get(item.sourceId) ?? item.sourceId;
        const target = freshSources.get(identity)?.id;
        return target && target !== item.sourceId ? { ...item, sourceId: target } : item;
    });
}

/**
 * Moves the agent's nodes from an old graph onto a freshly built one.
 *
 * Ownership decides first: a node the builder owns is replaced, and a v1 store
 * (no `origin`) is read through the same markers — a reproduced builder node is
 * skipped, and `derived` is the only author claim a v1 node carries.
 *
 * Then evidence, in order: `derivedFrom` maps, a source span still fits its
 * document, a content key still occurs, the source identity still exists, or the
 * node is a free note. Both graphs are aligned per source identity the way a diff
 * aligns two files, so an edit, a deletion or a reorder is localised.
 *
 * A carried node's `source.sourceId` is rewritten by identity — a reorder changes
 * which input index a document has — and its span follows a fresh key match.
 *
 * An authored edge survives when both endpoints do, and is deduped against the
 * fresh layer by `(from, rel, to, note)`. An `external` set names nodes the caller
 * keeps outside this carry (other surfaces in the same graph), so an edge that
 * reaches them is not mistaken for a dropped endpoint.
 * @param {{stored?: import('./model.mjs').KnowledgeGraph|null, fresh?: import('./model.mjs').KnowledgeGraph|null, external?: Set<string>|null, sourceTexts?: Map<string, string>|null}} arg0 -
 *   `sourceTexts` maps a source identity to the normalised text the fresh build
 *   saw; when it is absent a hashed span falls back to the bounds rule.
 * @returns {{nodes: Array<import('./model.mjs').KnowledgeNode>, edges: Array<import('./model.mjs').KnowledgeEdge>, kept: number, dropped: number, droppedEdges: number, idMap: Map<string, string>}}
 */
export function reanchorDerived({ stored = null, fresh = null, external = null, sourceTexts = null } = {}) {
    const storedIdentities = sourceIdentities({ graph: stored });
    const freshIdentities = sourceIdentities({ graph: fresh });
    const freshNodes = freshNodesByIdentity({ graph: fresh, identities: freshIdentities });
    const freshSources = freshSourceByIdentity({ graph: fresh });
    /** @type {Set<string>} */
    const sourceIdentitiesSeen = new Set();
    for (const node of stored?.nodes ?? []) {
        const identity = identityOfNode({ node, identities: storedIdentities });
        if (identity) sourceIdentitiesSeen.add(identity);
    }
    for (const node of fresh?.nodes ?? []) {
        const identity = identityOfNode({ node, identities: freshIdentities });
        if (identity) sourceIdentitiesSeen.add(identity);
    }

    /** @type {Map<string, string>} */
    const idMap = new Map();
    for (const identity of sourceIdentitiesSeen) {
        const storedSequence = sourceSequence({ graph: stored, identity, identities: storedIdentities });
        const freshSequence = sourceSequence({ graph: fresh, identity, identities: freshIdentities });
        if (freshSequence.length === 0) continue;
        for (const [from, to] of alignSource({ stored: storedSequence, fresh: freshSequence })) idMap.set(from, to);
    }

    // Pre-seed only non-mechanical fresh assertions so a stored authored edge
    // survives alongside its mechanical twin and wins on merge.
    /** @type {Set<string>} */
    const assertions = new Set(
        (fresh?.edges ?? [])
            .filter((edge) => edge && (edge.origin ?? 'mechanical') !== 'mechanical')
            .map((edge) => assertionOf(edge))
    );
    /** @type {Array<any>} */
    const candidates = [];
    for (const node of stored?.nodes ?? []) {
        if (!node) continue;
        // 0. the builder says it owns the node.
        if (node.origin === 'mechanical') continue;
        if (node.origin === undefined) {
            // 0b. a v1 builder node the fresh build reproduced.
            if (idMap.has(node.id)) continue;
            // 1. a v1 node with no author claim at all: `derived` is the marker a
            // v1 agent node has, and `derived:false` is an explicit claim (F2).
            // Anything else is the old builder layer.
            if (node.derived !== true && node.derived !== false) continue;
        }
        candidates.push(node);
    }

    const agentIds = new Set(candidates.map((node) => node.id));
    /** @type {Set<string>} */
    const live = new Set();
    /** @param {string} id an endpoint or provenance id as the stored graph named it */
    const resolve = (id) => {
        if (agentIds.has(id)) return live.has(id) ? id : undefined;
        return live.has(id) || (external !== null && external.has(id)) ? id : idMap.get(id);
    };

    /** @type {Array<any>} */
    const nodes = [];
    /** @param {{node: any, rewritten?: Array<string>|null}} arg0 */
    const carryNode = ({ node, rewritten = null }) => {
        const identity = identityOfNode({ node, identities: storedIdentities });
        const key = node.key ?? nodeKey({ node });
        const match = identity === null ? undefined : (freshNodes.get(identity) ?? []).find((candidate) => candidate.key === key);
        const sourceText = identity === null ? undefined : sourceTexts?.get(identity);
        /** @type {any} */
        const next = { ...node, key };
        if (rewritten) next.derivedFrom = rewritten;
        if (node.source) {
            // Rewrite the pointer by identity even when the id did not move: after
            // a reorder the stored sourceId can name another document.
            const record = identity === null ? undefined : freshSources.get(identity);
            const sourceId = record?.id ?? (match?.source?.sourceId === undefined ? null : String(match.source.sourceId));
            if (sourceId) {
                next.source = { ...node.source, sourceId };
                if (match?.source && Number.isFinite(match.source.start) && Number.isFinite(match.source.end)) {
                    next.source.start = match.source.start;
                    next.source.end = match.source.end;
                    if (match.source.line !== undefined) next.source.line = match.source.line;
                    if (match.source.anchor !== undefined) next.source.anchor = match.source.anchor;
                    if (match.source.path !== undefined) next.source.path = match.source.path;
                }
                // Re-stamp against the bytes this build saw, so the next sync
                // compares the same span with the same hash.
                if (typeof sourceText === 'string' && Number.isFinite(next.source.start) && Number.isFinite(next.source.end)) {
                    next.source.sha = sliceSha({ text: sourceText.slice(next.source.start, next.source.end) });
                } else if (typeof match?.source?.sha === 'string') {
                    next.source.sha = match.source.sha;
                }
            }
        }
        nodes.push(next);
        live.add(node.id);
    };

    let dropped = 0;
    /** @type {Array<any>} */
    const pendingDerived = [];
    for (const node of candidates) {
        const derivedFrom = Array.isArray(node.derivedFrom) ? node.derivedFrom : [];
        if (derivedFrom.length > 0) {
            pendingDerived.push(node);
            continue;
        }
        const identity = identityOfNode({ node, identities: storedIdentities });
        const known = identity !== null && (freshSources.has(identity) || freshNodes.has(identity));
        const key = node.key ?? nodeKey({ node });
        const match = identity === null ? undefined : (freshNodes.get(identity) ?? []).find((candidate) => candidate.key === key);
        const span = node.source ? { start: node.source.start, end: node.source.end } : null;
        const sourceText = identity === null ? undefined : sourceTexts?.get(identity);
        let carried = false;
        if (span && Number.isFinite(span.start) && Number.isFinite(span.end)) {
            // A span is a pointer to evidence: keep it while the document still
            // holds those bytes. A stamped slice is stronger than the bounds
            // check — the same offsets may now hold different text.
            const chars = identity === null ? undefined : freshSources.get(identity)?.chars;
            const bounds = known && Number(span.end) >= Number(span.start) && (chars === undefined || Number(span.end) <= chars);
            const sha = node.source && typeof node.source.sha === 'string' ? node.source.sha : null;
            carried = sha !== null && typeof sourceText === 'string'
                ? bounds && sliceSha({ text: sourceText.slice(Number(span.start), Number(span.end)) }) === sha
                : bounds;
        } else if (node.source && typeof node.text === 'string' && node.text.trim().length > 0) {
            carried = Boolean(match);
        } else if (node.source) {
            carried = known;
        } else {
            carried = true;
        }
        if (!carried) { dropped++; continue; }
        carryNode({ node });
    }

    // Fixed-point carry for derived nodes so derived-on-derived chains
    // (`A2 -> A1 -> corpus`) survive regardless of node order.
    let remaining = pendingDerived;
    let progressed = true;
    while (progressed && remaining.length > 0) {
        progressed = false;
        /** @type {Array<any>} */
        const unresolved = [];
        for (const node of remaining) {
            /** @type {Array<string>} */
            const rewritten = [];
            let ok = true;
            for (const id of node.derivedFrom) {
                const mapped = resolve(id);
                if (!mapped) { ok = false; break; }
                rewritten.push(mapped);
            }
            if (ok) {
                carryNode({ node, rewritten });
                progressed = true;
            } else {
                unresolved.push(node);
            }
        }
        remaining = unresolved;
    }
    dropped += remaining.length;

    /** @type {Array<import('./model.mjs').KnowledgeEdge>} */
    const edges = [];
    let droppedEdges = 0;
    for (const edge of stored?.edges ?? []) {
        // A v1 store and a hand-built fragment can omit origin; the same rule
        // as mechanicalSha: an absent origin is the builder's (V3).
        if (!edge || (edge.origin ?? 'mechanical') === 'mechanical') continue;
        const from = resolve(edge.from);
        const to = resolve(edge.to);
        if (!from || !to) { droppedEdges++; continue; }
        let condition = edge.condition;
        if (condition !== undefined) {
            condition = resolve(condition);
            if (!condition) { droppedEdges++; continue; }
        }
        const evidence = rewriteEvidence({ evidence: edge.evidence, storedIdentities, freshSources });
        const next = {
            ...edge,
            from,
            to,
            ...(condition !== undefined ? { condition } : {}),
            ...(evidence !== undefined ? { evidence } : {})
        };
        const assertion = assertionOf(next);
        if (assertions.has(assertion)) continue;
        assertions.add(assertion);
        edges.push(next);
    }
    return { nodes, edges, kept: nodes.length, dropped, droppedEdges, idMap };
}

/**
 * A weak identity check for the same-id fallback: a clause that kept its text
 * (or grew by an edit) may inherit its annotation; a different clause that took
 * the id may not.
 * @param {{left: any, right: any}} arg0 -
 * @returns {boolean}
 */
function sameContent({ left, right }) {
    const before = String(left?.text ?? left?.label ?? '').trim();
    const after = String(right?.text ?? right?.label ?? '').trim();
    if (!before || !after) return false;
    if (before === after) return true;
    const [short, long] = before.length <= after.length ? [before, after] : [after, before];
    if (long.startsWith(short)) return true;
    let common = 0;
    while (common < short.length && short[common] === long[common]) common++;
    return common / long.length >= 0.5;
}

/**
 * Carries an agent annotation back onto the rebuilt builder node.
 *
 * `applyPatch.updateNodes` records the fields it actually changed in
 * `node.annotations`; only those are copied, because a rebuild may legitimately
 * move a label or a salience and the stored value must not override the builder's
 * new truth. Arrays union by design (A1): the ledger names fields, not the
 * values the agent added, so a value the builder dropped can come back with the
 * union. An empty array never replaces a value; the content key is the
 * builder's and is not recomputed here.
 * @param {{stored?: Partial<import('./model.mjs').KnowledgeGraph>|null, fresh?: Partial<import('./model.mjs').KnowledgeGraph>|null, idMap?: Map<string, string>|null}} arg0 -
 * @returns {{carried: number, dropped: number}}
 */
export function carryAnnotations({ stored = null, fresh = null, idMap = null } = {}) {
    if (!stored || !fresh) return { carried: 0, dropped: 0 };
    const mappedIds = idMap instanceof Map ? idMap : null;
    const storedIdentities = sourceIdentities({ graph: stored });
    const freshIdentities = sourceIdentities({ graph: fresh });
    /** @type {Map<string, Record<string, unknown>>} */
    const freshById = new Map((fresh.nodes ?? []).map((node) => [node.id, /** @type {Record<string, unknown>} */ (node)]));
    let carried = 0;
    let dropped = 0;
    for (const node of stored.nodes ?? []) {
        const ledger = Array.isArray(node?.annotations) ? node.annotations : [];
        if (ledger.length === 0) continue;
        // Only a node the builder replaces has annotations to carry.
        if (node.origin !== undefined && node.origin !== 'mechanical') continue;
        /** @type {Record<string, unknown>|undefined} */
        let target = mappedIds ? freshById.get(/** @type {string} */ (mappedIds.get(node.id))) : undefined;
        if (!target && freshById.has(node.id)) {
            // Edited in place: the content key changed, so the alignment has no
            // pair, but the builder's successor sits at the same id in the same
            // document. The identity check keeps a reorder from misattributing it;
            // the content signal keeps a deleted clause from handing its
            // annotation to the clause that took its positional id (AB-4).
            const candidate = freshById.get(node.id);
            const before = identityOfNode({ node, identities: storedIdentities });
            const after = identityOfNode({ node: candidate, identities: freshIdentities });
            if (before !== null && before === after && sameContent({ left: node, right: candidate })) target = candidate;
        }
        if (!target) { dropped++; continue; }
        /** @type {Record<string, unknown>} */
        const source = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (node));
        for (const field of ANNOTATION_FIELDS) {
            if (!ledger.includes(field)) continue;
            const value = source[field];
            if (Array.isArray(value)) {
                const previous = Array.isArray(target[field]) ? /** @type {Array<unknown>} */ (target[field]) : [];
                const union = [...new Set([...previous, ...value])];
                if (union.length > 0) target[field] = union;
            } else if (value !== undefined && value !== null && value !== '') {
                target[field] = value;
            }
        }
        // Re-stamp: the annotation is now the rebuilt node's own, so the next
        // rebuild still sees a ledger and carries it again.
        const stamped = new Set([
            ...(Array.isArray(target.annotations) ? /** @type {Array<string>} */ (target.annotations) : []),
            ...ledger.filter((field) => ANNOTATION_FIELDS.includes(field))
        ]);
        if (stamped.size > 0) target.annotations = [...stamped];
        carried++;
    }
    return { carried, dropped };
}

/**
 * Load-or-build. The one call a large-corpus job needs.
 *
 * - the corpus and the vocabulary are unchanged → the stored graph comes back
 *   validated and untouched (`reused: true`, no rebuild, no model);
 * - a stored graph that no longer validates, or whose mechanical layer no longer
 *   matches the manifest, is not reused: it is rebuilt from the sources
 *   (`repaired: true` when the stored copy had failed validation);
 * - anything changed → the mechanical layer is rebuilt and the agent's nodes are
 *   re-anchored by content key and source identity.
 * @param {SyncCorpusOptions} [options] -
 * @returns {Promise<{graph: import('./model.mjs').KnowledgeGraph, delta: {added: Array<string>, changed: Array<string>, removed: Array<string>, unchanged: Array<string>, clean: boolean}, reused: boolean, key: string, mechanicalSha: string, derived: {kept: number, dropped: number, droppedEdges: number, preserved: number}, written: boolean, repaired: boolean, validation: ReturnType<typeof validateGraph>, proposal: import('./profile.mjs').OntologyProposal|null}>}
 *   `proposal` is the shape this run derived, ready to review and adopt; null
 *   when a caller's profile, an adopted ontology or plain prose decided it.
 */
export async function syncCorpus(options = /** @type {SyncCorpusOptions} */ ({})) {
    const { dir = DEFAULT_KNOWLEDGE_DIR } = options;
    const { graphPath } = knowledgePaths({ dir });
    // The same lock `KnowledgeComponent.save()` takes. A sync and a patch can
    // therefore not both read the store, then each write back a graph that no
    // longer contains the other's work.
    return withFileLock({ path: graphPath, fn: () => syncCorpusUnlocked(options), option: 'dir' });
}

/**
 * The body of `syncCorpus`, run while the store's graph lock is held.
 * @param {SyncCorpusOptions} [options] -
 * @returns {ReturnType<typeof syncCorpus>}
 */
async function syncCorpusUnlocked(options = {}) {
    const { dir = DEFAULT_KNOWLEDGE_DIR, paths = [], sources = null, profile = null, hierarchy = null, now = new Date(), build = buildGraph, buildVersion, scope = 'default', ontology = null, shape: givenShape = null } = options;
    if (typeof scope !== 'string' || scope.length === 0) throw new Error('syncCorpus scope must be a non-empty string.');
    /** @type {Array<{id: string, path?: string|null, name?: string, text: string}>} */
    const current = /** @type {any} */ (sources) ?? readSources({ paths });
    if (current.length === 0) throw new Error('syncCorpus needs paths or sources.');
    if (typeof build !== 'function') throw new Error('syncCorpus build must be a function.');
    if (build !== buildGraph && buildVersion == null) throw new Error('A custom syncCorpus builder needs an explicit buildVersion.');
    const resolvedBuildVersion = buildVersion ?? KNOWLEDGE_BUILD_VERSION;
    // A caller-supplied corpus must not repeat an id or an identity, even though
    // scope assignment would otherwise renumber the duplicate.
    assertDistinctIdentities({ sources: fingerprintSources({ sources: current }) });

    // The profile is resolved once, from the caller, the adopted ontology,
    // this scope's record, or the stored graph. One profile drives the key,
    // the build and the scope record; `storeProfile` spans all active scopes.
    const { graph: stored, manifest } = await loadCorpus({ dir });
    const scopes = manifestScopes({ manifest });
    const scopeRecord = scopes[scope] ?? null;
    const recordedProfile = scopeRecord?.profileDefinition ?? scopeRecord?.profile ?? null;
    const adopted = profile == null ? await adoptedProfile({ dir }) : null;
    const remembered = recordedProfile ?? storedProfile({ graph: stored });
    // A derived shape is re-derived from today's data; a vocabulary somebody
    // chose (an explicit profile, an adoption, a recorded custom shape) is kept.
    const open = profile == null && !adopted && build === buildGraph
        && (remembered === null || scopeRecord?.shaped === true || (!scopeRecord && stored?.ontology?.status === 'proposed')
            || (typeof remembered === 'string' ? remembered : remembered.name) === GENERIC_PROFILE.name);
    const uncovered = !givenShape && adopted?.shape && build === buildGraph;
    const decided = givenShape || !(open || uncovered) ? null : shapeFor({ sources: current.map((source) => ({ ...source, name: source.name ?? source.id })), outline: ontology === 'auto' || Boolean(adopted?.shape?.outline) });
    // Data the adopted shape does not describe is read as measured and proposed;
    // refusing it would leave the rest of the corpus out as well.
    const extension = adopted?.shape && decided ? coverShape({ base: adopted.shape, shape: decided.shape }) : null;
    const shape = build === buildGraph ? givenShape ?? extension?.shape ?? adopted?.shape ?? decided?.shape ?? null : null;
    const proposal = extension && adopted && decided ? proposeExtension({ adopted, shape: extension.shape, report: decided.report, text: true })
        : shape && !adopted ? proposeShape({ shape, report: decided?.report, base: GENERIC_PROFILE }) : null;
    const chosenProfile = /** @type {string|object|null} */ (profile ?? (extension ? proposal?.profile : null) ?? adopted ?? proposal?.profile ?? (open ? null : remembered));
    /** @type {import('./model.mjs').KnowledgeProfile} */
    let resolved;
    try {
        resolved = resolveProfile({ profile: chosenProfile });
    } catch (error) {
        if (profile != null) throw error;
        // A name-only record that names an unshipped shape cannot be resolved;
        // falling back to generic would silently rewrite the corpus as another
        // vocabulary.
        throw new Error(`The store records the knowledge profile '${String(chosenProfile)}', which this build cannot resolve. Pass the profile explicitly.`);
    }
    const definition = profileDefinitionOf({ profile: resolved });
    const storeProfile = effectiveStoreProfile({ resolved, scopes, scope });
    const storeDefinition = profileDefinitionOf({ profile: storeProfile });
    const scopedSources = scopeSources({ sources: current, stored, scopes, scope });
    const fingerprints = fingerprintSources({ sources: scopedSources });
    // The text this build saw, by identity, for the span-evidence hash check.
    const sourceTexts = new Map(
        scopedSources
            .filter((source) => typeof source.text === 'string')
            .map((source) => [sourceIdentity({ source }), normalizeText({ text: source.text })])
    );
    // One identity, one source — refused before anything is built or written.
    assertDistinctIdentities({ sources: fingerprints });
    const versions = options.versions ? statedVersions({ sources: fingerprints, versions: options.versions }) : null;
    const key = corpusKey({ sources: fingerprints, profile: resolved, buildVersion: resolvedBuildVersion, hierarchy, shape, versions: versions ?? stored?.versions ?? null });
    const delta = sourceDelta({ stored: scopeRecord?.sources ?? [], current: fingerprints });
    // The proof is about the corpus being synced, not about surfaces the store
    // also holds: scoping it is what lets a mixed-surface store reuse its
    // out-of-scope layer instead of rebuilding it away.
    const corpusIdentities = fingerprints.map((source) => sourceIdentity({ source }));
    const ownedIdentities = scopeOwnedIdentities({ stored, scopes, scope });
    const corpusIdentitySet = new Set(corpusIdentities);
    const hasOrphanedScopeSources = [...ownedIdentities].some((identity) => !corpusIdentitySet.has(identity));
    const storedMechanicalSha = stored ? mechanicalSha({ graph: stored, identities: corpusIdentities }) : null;
    // A broken store is reported even when the corpus changed in the same run.
    const storedValidation = stored ? validateGraph({ graph: stored, profile: storeProfile }) : null;

    if (stored && scopeRecord && storedValidation && scopeRecord.key === key && delta.clean && !hasOrphanedScopeSources) {
        // Reuse is a proof, not a guess: this scope's record must still describe
        // the stored graph's mechanical layer and shape. Another scope's build
        // does not move either, so its change cannot invalidate this hit.
        const proof = Boolean(storedMechanicalSha)
            && scopeRecord.mechanicalSha === storedMechanicalSha
            && sameShape({ graph: { profileDefinition: definition }, manifest: scopeRecord })
            && sameShape({ graph: stored, manifest: { profileDefinition: storeDefinition } });
        if (proof && storedValidation.status !== 'fail') {
            let validation = storedValidation;
            if (readWikiSha({ dir }) !== graphSha({ graph: stored })) {
                renderWiki({ graph: stored, dir });
                validation = validateGraph({ graph: stored, profile: storeProfile, wikiSha: readWikiSha({ dir }) });
                await writeJsonAtomic({ filePath: join(dir, 'validate.json'), data: validation });
                await appendKnowledgeLog({
                    dir,
                    action: 'wiki-render',
                    summary: `Refreshed stale wiki for corpus scope '${scope}' (${stored.nodes.length} nodes, ${stored.edges.length} edges)`,
                    details: { scope, sha: graphSha({ graph: stored }) },
                    timestamp: now
                });
            }
            return { graph: stored, delta, reused: true, key, mechanicalSha: storedMechanicalSha, derived: { kept: 0, dropped: 0, droppedEdges: 0, preserved: 0 }, written: false, repaired: false, validation, proposal };
        }
    }

    // A stored graph that failed validation is not trusted whole: keep the nodes
    // and edges that pass their own check, so one malformed field cannot destroy
    // every other agent node at the next sync.
    /** @type {import('./model.mjs').KnowledgeGraph|null} */
    let reusable = stored;
    let lost = 0;
    let lostEdges = 0;
    if (storedValidation?.status === 'fail' && stored) {
        const ids = new Set();
        const nodes = (stored.nodes ?? []).filter((node) => nodeErrors({ node, ids, profile: storeProfile }).every((finding) => finding.severity !== 'error'));
        const edgeIds = new Set();
        const edges = (stored.edges ?? []).filter((edge) => edgeErrors({ edge, ids, edgeIds, profile: storeProfile }).every((finding) => finding.severity !== 'error'));
        lost = (stored.nodes ?? []).length - nodes.length;
        lostEdges = (stored.edges ?? []).length - edges.length;
        reusable = { ...stored, nodes, edges };
    }
    const input = { sources: scopedSources.map((source) => ({ ...source, name: source.name ?? '' })), profile: resolved, title: reusable?.title ?? '', hierarchy };
    const fresh = shape ? decomposeSources({ ...input, shape }) : await build(input);
    if (!shape && build === buildGraph) linkDocuments({ graph: keepRemainder({ graph: fresh, sources: input.sources }) });
    // What was stated about documents outlives the build that heard it.
    if (!versions && stored?.versions) fresh.versions = stored.versions;
    if (versions || fresh.versions) linkDocuments({ graph: fresh, shape, versions });
    // B1: the builder's output is mechanical unless it says otherwise. Stamping
    // here (not in `buildGraph`) keeps the extractor ignorant of ownership and
    // lets the carry rule read one field instead of guessing.
    for (const node of fresh.nodes ?? []) if (node && node.origin === undefined) node.origin = 'mechanical';
    // Preserve authored tombstones across rebuilds, dropping one only if a fresh
    // mechanical node genuinely owns that ID.
    const freshMechanicalIds = new Set(
        (fresh.nodes ?? [])
            .filter((/** @type {any} */ node) => node && isMechanicalNode({ node }))
            .map((/** @type {any} */ node) => node.id)
    );
    const keptTombstones = (Array.isArray(reusable?.tombstones) ? reusable.tombstones : [])
        .filter((entry) => entry && typeof entry.id === 'string' && !freshMechanicalIds.has(entry.id))
        .map((entry) => ({ ...entry }));
    const tombstoneIds = new Set(keptTombstones.map((entry) => entry.id));

    // B6/B7: this sync owns one scope, not the store. Nodes of this scope's
    // corpus (now, in its manifest record, or stamped with its scope on
    // `graph.sources`) are rebuilt; another scope's nodes, another surface's
    // nodes and the agent's nodes anchored outside this scope are kept verbatim.
    // A document this scope dropped is still this scope's, so it goes.
    const ownIdentities = new Set([...corpusIdentities, ...ownedIdentities]);
    const storedIdentityMap = sourceIdentities({ graph: reusable });
    /** @type {Set<string>} */
    const foreignIds = new Set();
    /** @type {Set<string>} */
    const ownIds = new Set();
    for (const node of reusable?.nodes ?? []) {
        const identity = identityOfNode({ node, identities: storedIdentityMap });
        if (identity === null) continue;
        if (ownIdentities.has(identity)) ownIds.add(node.id);
        else foreignIds.add(node.id);
    }
    // An agent node anchored to a kept node is kept too: a pointer outside this
    // scope wins, so its other pointers are rewritten by `endpoint` below rather
    // than the whole node being dropped by the evidence rule.
    let grew = true;
    while (grew) {
        grew = false;
        for (const node of reusable?.nodes ?? []) {
            if (ownIds.has(node.id) || foreignIds.has(node.id)) continue;
            const refs = Array.isArray(node.derivedFrom) ? node.derivedFrom : [];
            if (refs.some((/** @type {string} */ id) => foreignIds.has(id))) { foreignIds.add(node.id); grew = true; }
            else if (refs.some((/** @type {string} */ id) => ownIds.has(id))) { ownIds.add(node.id); grew = true; }
        }
    }
    /** @type {Array<any>} */
    const corpusNodes = (reusable?.nodes ?? []).filter((node) => !foreignIds.has(node.id));
    /** @type {Array<any>} */
    const foreignNodes = (reusable?.nodes ?? []).filter((node) => foreignIds.has(node.id));
    /** @type {Array<any>} */
    const corpusEdges = [];
    /** @type {Array<any>} */
    const foreignEdges = [];
    for (const edge of reusable?.edges ?? []) {
        if (foreignIds.has(edge.from) || foreignIds.has(edge.to) || (edge.condition !== undefined && foreignIds.has(edge.condition))) foreignEdges.push(edge);
        else corpusEdges.push(edge);
    }

    // V7: a custom builder may omit `sources`; the carry aligns by identity, so
    // the corpus records must exist on the fresh graph before it runs. Stamping
    // `scope` lets a later sync reclaim sources written before a manifest crash.
    const corpusSources = fingerprints.map((source) => ({ ...source, scope }));
    const foreignSources = (reusable?.sources ?? []).filter((source) => !ownIdentities.has(sourceIdentity({ source })));
    fresh.sources = [...corpusSources, ...foreignSources.filter((source) => !corpusSources.some((/** @type {any} */ current) => String(current.id) === String(source.id)))];

    const carried = reusable
        ? reanchorDerived({ stored: { ...reusable, nodes: corpusNodes, edges: corpusEdges }, fresh, sourceTexts })
        : { nodes: /** @type {Array<import('./model.mjs').KnowledgeNode>} */ ([]), edges: /** @type {Array<import('./model.mjs').KnowledgeEdge>} */ ([]), kept: 0, dropped: 0, droppedEdges: 0, idMap: new Map() };
    // B2b: annotations the agent put on a rebuilt builder node come back with it.
    const annotations = reusable ? carryAnnotations({ stored: { nodes: corpusNodes, sources: reusable.sources }, fresh, idMap: carried.idMap }) : { carried: 0, dropped: 0 };
    const annotationsDropped = annotations.dropped;

    const taken = new Set(fresh.nodes.map((/** @type {any} */ node) => node.id));
    for (const node of carried.nodes) {
        if (taken.has(node.id) || tombstoneIds.has(node.id)) continue;
        taken.add(node.id);
        fresh.nodes.push(node);
    }

    // A kept node keeps its place, but its provenance must point at nodes that
    // still exist. The kept edges below resolve endpoints the same way; a
    // dangling pointer would fail validation and block every later sync.
    let droppedForeignEdges = 0;
    const storedById = new Map((reusable?.nodes ?? []).map((node) => [node.id, node]));
    const carriedIds = new Set(carried.nodes.map((node) => node.id));
    /** @param {string} id @returns {string|undefined} */
    const endpoint = (id) => {
        if (foreignIds.has(id)) return id;
        const stored = storedById.get(id);
        if (!stored) return taken.has(id) ? id : undefined;
        if (carriedIds.has(id)) return id;
        return carried.idMap.get(id);
    };
    // A fresh node with the same id wins.
    let preserved = 0;
    for (const node of foreignNodes) {
        if (taken.has(node.id)) continue;
        taken.add(node.id);
        const derivedFrom = Array.isArray(node.derivedFrom)
            ? node.derivedFrom.map((/** @type {string} */ id) => endpoint(id)).filter((/** @type {string|undefined} */ id) => typeof id === 'string')
            : node.derivedFrom;
        fresh.nodes.push(derivedFrom === node.derivedFrom ? node : { ...node, derivedFrom });
        preserved++;
    }
    const freshSources = freshSourceByIdentity({ graph: fresh });
    /** @type {Array<import('./model.mjs').KnowledgeEdge>} */
    const resolvedForeignEdges = [];
    for (const edge of foreignEdges) {
        const from = endpoint(edge.from);
        const to = endpoint(edge.to);
        if (!from || !to) { droppedForeignEdges++; continue; }
        let condition = edge.condition;
        if (condition !== undefined) {
            condition = endpoint(condition);
            if (!condition) { droppedForeignEdges++; continue; }
        }
        const evidence = rewriteEvidence({ evidence: edge.evidence, storedIdentities: storedIdentityMap, freshSources });
        resolvedForeignEdges.push({
            ...edge,
            from,
            to,
            ...(condition !== undefined ? { condition } : {}),
            ...(evidence !== undefined ? { evidence } : {})
        });
    }
    fresh.edges = mergeEdges({
        existing: fresh.edges,
        incoming: [...carried.edges, ...resolvedForeignEdges],
        validNodeIds: taken
    });

    const derivedReport = {
        kept: carried.kept,
        dropped: carried.dropped + lost,
        droppedEdges: carried.droppedEdges + lostEdges + droppedForeignEdges,
        preserved,
        annotationsDropped: annotationsDropped
    };

    // The effective store profile covers every active scope: a custom builder
    // receives this scope's profile and cannot override the store shape.
    fresh.profile = storeProfile.name;
    fresh.profileDefinition = storeDefinition;
    fresh.ontology = proposal
        ? { status: extension ? 'extended' : 'proposed', sha: proposal.sha, kinds: resolved.kinds.length, relations: resolved.relations.length }
        : reusable?.ontology ?? fresh.ontology;
    if (keptTombstones.length > 0) fresh.tombstones = keptTombstones;
    fresh.stats = statsOf({ nodes: fresh.nodes, edges: fresh.edges });
    fresh.updatedAt = now.toISOString();
    fresh.createdAt = reusable?.createdAt ?? fresh.createdAt;
    fresh.builtAt = now.toISOString();
    fresh.sha = graphSha({ graph: fresh });
    fresh.cacheKey = key;
    const writtenMechanicalSha = mechanicalSha({ graph: fresh, identities: corpusIdentities });
    // Validate what was just written; `repaired` says the stored copy had failed.
    const report = validateGraph({ graph: fresh, profile: storeProfile });
    if (report.status === 'fail') {
        // A build the validator refuses is a configuration mistake (a builder
        // emitting an unknown kind, a profile narrower than its extractor). Write
        // nothing: a half-trusted store is worse than none.
        const codes = [...new Set(report.findings.filter((finding) => finding.severity === 'error').map((finding) => finding.code))];
        throw new ConfigurationError({ message: `The knowledge build produced a graph the validator refuses: ${codes.join(', ')}.`, options: { option: 'build' } });
    }

    await writeJsonAtomic({ filePath: knowledgePaths({ dir }).graphPath, data: fresh });
    await writeJsonAtomic({ filePath: manifestPath({ dir }), data: {
        schema: `${KNOWLEDGE_SCHEMA}/manifest`,
        version: 2,
        scopes: {
            ...scopes,
            [scope]: {
                key,
                buildVersion: resolvedBuildVersion,
                profile: resolved.name,
                profileDefinition: definition,
                ...(hierarchy ? { hierarchy } : {}),
                ...(proposal ? { shaped: true } : {}),
                sources: fingerprints,
                mechanicalSha: writtenMechanicalSha,
                delta,
                derived: derivedReport,
                builtAt: now.toISOString()
            }
        }
    } });
    // A synced corpus is readable as a wiki, and the recorded evidence must be
    // about the wiki that now exists, not one rendered before this build.
    renderWiki({ graph: fresh, dir });
    const validation = validateGraph({ graph: fresh, profile: storeProfile, wikiSha: readWikiSha({ dir }) });
    await writeJsonAtomic({ filePath: join(dir, 'validate.json'), data: validation });
    await appendKnowledgeLog({
        dir,
        action: 'sync',
        summary: `Synced corpus scope '${scope}' (${fingerprints.length} source(s), ${fresh.nodes.length} nodes, ${fresh.edges.length} edges)`,
        details: {
            scope,
            added: delta.added.length,
            changed: delta.changed.length,
            removed: delta.removed.length,
            derivedKept: derivedReport.kept,
            derivedDropped: derivedReport.dropped,
            repaired: storedValidation?.status === 'fail'
        },
        timestamp: now
    });
    return { graph: fresh, delta, reused: false, key, mechanicalSha: writtenMechanicalSha, derived: derivedReport, written: true, repaired: storedValidation?.status === 'fail', validation, proposal };
}

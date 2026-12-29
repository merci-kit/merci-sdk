// @ts-check
/**
 * @file Knowledge surface adapters — document, data, wiki corpus, memory bank,
 * todo store, plan DAG.
 * @version 0.25.0
 *
 * @description
 * One graph, many read-only surfaces. An adapter only *reads*: it materialises
 * nodes and edges from a thing the session already owns. Two rules hold across
 * all of them:
 *
 *   1. nothing is written back to the surface, so a graph can never change a
 *      todo's state or a plan's order;
 *   2. an adapter never invents meaning. The wiki importer emits pages, their
 *      text, structure and references; salience is not read from front-matter, because a
 *      document must not be able to promote itself.
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, extname, join, posix, relative, sep } from 'node:path';
import { ConfigurationError } from '../../core/errors.mjs';
import { buildGraph } from './build.mjs';
import { decomposeSources, inferPages, inferShape, proposeShape, shapeFor, shapePages } from './shape.mjs';
import { inspectSources } from './inspect.mjs';
import { keepRemainder, readDocuments } from './documents.mjs';
import { GENERIC_PROFILE, isMechanicalNode, isSafeId, levelKindsFor, mergeEdges, nextEdgeId, profileDefinitionOf, resolveProfile, statsOf } from './model.mjs';
import { allocateSourceId, carryAnnotations, reanchorDerived, sourceIdentity } from './cache.mjs';

/**
 * Reads a text-like file. Binary formats are refused with an instruction rather
 * than decoded into noise: a bad extraction is worse than no graph.
 * @param {{path: string}} arg0 -
 * @returns {string}
 */
export function readTextFile({ path }) {
    const ext = extname(path).toLowerCase();
    if (['.docx', '.pdf', '.doc'].includes(ext)) {
        throw new Error(`${ext} needs extraction first (ingestDocument, or pdftotext/textutil); knowledge reads text files only.`);
    }
    return readFileSync(path, 'utf8');
}


/**
 * The `document` surface: one graph from one or more text files. With a `shape`
 * the files are read the way the shape says; without one they are read as prose.
 * A path may be a folder. `sources` passes documents that were read already.
 * @param {{paths?: Array<string>, sources?: Array<import('./documents.mjs').DocumentSource>|null, encoding?: string|null, profile?: string|object|null, title?: string, shape?: import('./shape.mjs').KnowledgeShape|null}} arg0 -
 * @returns {import('./model.mjs').KnowledgeGraph}
 */
export function documentSurface({ paths = [], sources: read = null, encoding = null, profile = null, title = '', shape = null }) {
    const sources = read ?? readDocuments({ paths, encoding });
    return shape ? decomposeSources({ sources, shape, profile, title }) : keepRemainder({ graph: buildGraph({ sources, profile, title }), sources });
}

/**
 * The sources of the `data` surface: values the session already holds — an API
 * response, a query result, a tool output — as named, inspectable text.
 * @param {{input: unknown}} arg0 -
 * @returns {Array<{id: string, name: string, path: string, text: string}>}
 */
function dataSources({ input }) {
    const list = Array.isArray(input) ? input : [input];
    return list.map((entry, index) => {
        const { name, data, text } = /** @type {{name?: unknown, data?: unknown, text?: unknown}} */ (entry ?? {});
        if (typeof name !== 'string' || !name.trim() || (data === undefined) === (typeof text !== 'string')) {
            throw new ConfigurationError({ message: 'The data surface takes {name, data} or {name, text}, or an array of them.', options: { option: 'input' } });
        }
        // `path` is the source identity, so re-ingesting a name refreshes it.
        return { id: `D${index + 1}`, name, path: `data:${name}`, text: typeof text === 'string' ? text : JSON.stringify(data, null, 1) };
    });
}

/** @param {{input: unknown}} arg0 @returns {{paths?: string[], sources?: Array<import('./documents.mjs').DocumentSource>, encoding?: string|null, profile?: string|object|null, title?: string}} */
export function documentInput({ input }) {
    if (typeof input === 'string') return { paths: [input] };
    return Array.isArray(input) ? { paths: input } : /** @type {{paths?: string[]}} */ (input ?? {});
}

/** @param {{input: unknown}} arg0 @returns {{dir?: string, profile?: string|object|null, title?: string, hierarchy?: {levels?: string[], levelKinds?: Record<number, string>}, nested?: 'auto'|'true'|'false'}} */
const wikiInput = ({ input }) => (typeof input === 'string' ? { dir: input } : /** @type {{dir?: string}} */ (input ?? {}));

/**
 * Looks at one surface's input and decides its shape, or null when the input
 * already has one: a session-owned store, a caller's own profile, or — unless
 * `prose` asks for more — plain text, which the generic reading covers.
 * @param {{surface: string, input: unknown, prose?: boolean}} arg0 -
 * @returns {{shape: import('./shape.mjs').KnowledgeShape, report: import('./inspect.mjs').StructureReport}|null}
 */
export function surfaceShape({ surface, input, prose = false }) {
    if (surface === 'data') {
        const report = inspectSources({ sources: dataSources({ input }) });
        return { report, shape: inferShape({ report }) };
    }
    if (surface === 'document') {
        const options = documentInput({ input });
        return options.profile ? null : shapeFor({ sources: options.sources ?? readDocuments({ paths: options.paths ?? [], encoding: options.encoding }), outline: prose });
    }
    if (surface === 'wiki' && prose) {
        const { dir = '.', profile } = wikiInput({ input });
        if (profile) return null;
        const pages = markdownFiles({ dir }).map((file) => ({ path: relative(dir, file).split(sep).join('/'), text: readFileSync(file, 'utf8') }));
        return { report: inspectSources(), shape: inferPages({ pages }) };
    }
    return null;
}

/**
 * Markdown files under a directory, at any depth. A folder reached twice through
 * links is read once. `skipped` collects what this surface cannot read.
 * @param {{dir: string, skipped?: Array<string>}} arg0 -
 * @returns {Array<string>}
 */
export function markdownFiles({ dir, skipped = [] }) {
    /** @type {Array<string>} */
    const out = [];
    const visited = new Set();
    const walk = (/** @type {{current: string}} */ { current }) => {
        const real = realpathSync(current);
        if (visited.has(real)) return;
        visited.add(real);
        for (const entry of readdirSync(current)) {
            if (entry.startsWith('.')) continue;
            const full = join(current, entry);
            if (existsSync(full) && statSync(full).isDirectory()) walk({ current: full });
            else if (extname(entry).toLowerCase() === '.md' && existsSync(full)) out.push(full);
            else skipped.push(full);
        }
    };
    walk({ current: dir });
    return out.sort();
}

/**
 * The `wiki` surface: an existing markdown corpus becomes a reference graph.
 *
 * One-way. Each page keeps its text; path nesting becomes `contains`, links
 * become `references`, and there is **no semantic edge**. Auto nesting needs at least
 * two relative directory levels; flat and one-directory corpora keep their old
 * shape. A link with zero or multiple targets becomes an unresolved self-edge.
 * A pages `shape` then gives pages the kinds, fields and links they declare.
 * @param {{dir: string, shape?: import('./shape.mjs').KnowledgeShape|null, profile?: string|object|null, title?: string, hierarchy?: {levels?: string[], levelKinds?: Record<number, string>}|null, nested?: 'auto'|'true'|'false'}} arg0 -
 * @returns {import('./model.mjs').KnowledgeGraph}
 */
export function wikiSurface({ dir, profile = null, title = '', hierarchy = null, nested = 'auto', shape = null }) {
    if (!['auto', 'true', 'false'].includes(nested)) throw new Error(`Unknown wiki nesting mode '${nested}'.`);
    const files = markdownFiles({ dir });
    const resolved = resolveProfile({ profile });
    const relativeFiles = files.map((file) => relative(dir, file).split(sep).join('/'));
    const useNesting = nested === 'true' || (nested === 'auto' && relativeFiles.some((file) => file.split('/').length - 1 >= 2));
    const textByFile = new Map(files.map((file) => [file, readFileSync(file, 'utf8')]));
    /** @type {import('./model.mjs').KnowledgeNode[]} */
    const nodes = [];
    /** @type {import('./model.mjs').KnowledgeEdge[]} */
    const edges = [];
    /** @type {Map<string, string[]>} */
    const byStem = new Map();
    /** @type {Map<string, string>} */
    const byPath = new Map();
    /** @type {Map<string, string>} */
    const containerByPath = new Map();
    const seen = new Set();
    const unique = (/** @type {string} */ base) => {
        let id = base;
        let n = 2;
        while (seen.has(id.toLowerCase())) id = `${base}-${n++}`;
        seen.add(id.toLowerCase());
        return id;
    };
    const edge = (/** @type {Partial<import('./model.mjs').KnowledgeEdge>} */ value) => {
        edges.push(/** @type {import('./model.mjs').KnowledgeEdge} */ ({ id: `E${edges.length + 1}`, confidence: 'high', origin: 'mechanical', ...value }));
    };
    /** @param {{stem: string, id: string}} arg0 */
    const addStem = ({ stem, id }) => {
        const matches = byStem.get(stem) ?? [];
        matches.push(id);
        byStem.set(stem, matches);
    };

    for (let index = 0; index < files.length; index++) {
        const file = files[index];
        const relativeFile = relativeFiles[index];
        const text = textByFile.get(file) ?? '';
        const stem = basename(file, '.md');
        const directories = relativeFile.split('/').slice(0, -1);
        if (useNesting) {
            for (let depth = 0; depth < directories.length; depth++) {
                const parts = directories.slice(0, depth + 1);
                const relativeDir = parts.join('/');
                if (containerByPath.has(relativeDir)) continue;
                const id = unique(safePathId({ value: relativeDir }));
                containerByPath.set(relativeDir, id);
                nodes.push({
                    id,
                    kind: levelKindsFor({ profile: resolved, hierarchy, level: depth + 1 }),
                    label: parts[parts.length - 1],
                    text: '',
                    salience: 'scope',
                    confidence: 'high',
                    source: { sourceId: 'W', path: join(dir, ...parts), anchor: relativeDir, line: 1 },
                    terms: [],
                    tags: [],
                    surface: 'wiki'
                });
                if (depth > 0) edge({ from: containerByPath.get(directories.slice(0, depth).join('/')), to: id, rel: 'contains', note: 'directory nesting', surface: 'wiki' });
            }
        }
        const id = unique(safePathId({ value: useNesting ? relativeFile.replace(/\.md$/i, '') : stem }));
        byPath.set(relativeFile.replace(/\.md$/i, ''), id);
        addStem({ stem, id });
        const when = text.match(/^Read when:\s*(.+)$/m)?.[1]?.trim() ?? '';
        const notFor = text.match(/^Not for:\s*(.+)$/m)?.[1]?.split(/[;,]/).map((value) => value.trim()).filter(Boolean) ?? [];
        const epoch = text.match(/^Epoch:\s*(.+)$/m)?.[1]?.trim() ?? '';
        const boundaries = sectionBullets({ text, heading: 'Negative boundaries' });
        const procedure = sectionBullets({ text, heading: 'Procedure' });
        const heading = text.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? stem;
        nodes.push({
            id,
            kind: levelKindsFor({ profile: resolved, hierarchy, level: useNesting ? directories.length + 1 : 1 }),
            label: heading,
            // A graph that names a page but not what it says would lose the page.
            text,
            salience: 'scope',
            confidence: 'medium',
            // Deliberately no `salience` from front-matter: a document cannot promote itself.
            source: { sourceId: 'W', path: file, anchor: stem, line: 1 },
            terms: [],
            tags: [],
            surface: 'wiki',
            ...(when ? { when } : {}),
            ...(notFor.length ? { notFor } : {}),
            ...(epoch ? { epoch } : {}),
            ...(boundaries.length ? { boundaries } : {}),
            ...(procedure.length ? { procedure } : {})
        });
        if (useNesting && directories.length > 0) {
            edge({ from: containerByPath.get(directories.join('/')), to: id, rel: 'contains', note: 'page in directory', surface: 'wiki' });
        }
    }

    /** @param {{target: string, fromFile: string}} arg0 */
    const targetsOf = ({ target, fromFile }) => {
        const clean = target.trim().replace(/\\/g, '/').replace(/^\.\//, '').split('#')[0].replace(/\.md$/i, '');
        if (clean.includes('/')) {
            const resolved = posix.normalize(posix.join(posix.dirname(fromFile), clean));
            const id = byPath.get(resolved);
            return id ? [id] : [];
        }
        return byStem.get(basename(clean)) ?? [];
    };
    for (let index = 0; index < files.length; index++) {
        const file = files[index];
        const stem = basename(file, '.md');
        const from = byPath.get(relativeFiles[index].replace(/\.md$/i, ''));
        if (!from) continue;
        const text = textByFile.get(file) ?? '';
        const links = new Set();
        for (const match of text.matchAll(/\[\[([^\]]+)\]\]/g)) links.add(match[1].trim());
        for (const match of text.matchAll(/\]\(([^)#]+?)(?:\.md)?\)/g)) {
            const target = match[1].trim();
            if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target)) continue;
            links.add(target);
        }
        for (const target of links) {
            const matches = targetsOf({ target, fromFile: relativeFiles[index] });
            const to = matches.length === 1 ? matches[0] : null;
            if (to === from) continue;
            edge({
                from,
                to: to ?? from,
                rel: 'references',
                note: `link to ${target}`,
                confidence: to ? 'high' : 'low',
                surface: 'wiki',
                ...(to ? {} : { unresolved: true, targetAnchor: target })
            });
        }
    }

    /** @type {import('./model.mjs').KnowledgeGraph} */
    const graph = {
        schema: 'merci.knowledge/v1',
        version: 1,
        tool: 'knowledge',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        title: title || basename(dir),
        profile: resolved.name,
        profileDefinition: profileDefinitionOf({ profile: resolved }),
        ...(hierarchy ? { hierarchy: { ...(hierarchy.levels ? { levels: [...hierarchy.levels] } : {}), ...(hierarchy.levelKinds ? { levelKinds: { ...hierarchy.levelKinds } } : {}) } } : {}),
        sources: [{ id: 'W', path: dir, name: basename(dir), chars: files.reduce((sum, file) => sum + (textByFile.get(file)?.length ?? 0), 0) }],
        nodes,
        edges,
        stats: statsOf({ nodes, edges })
    };
    if (!shape?.pages) return graph;
    const pages = files.map((file, index) => ({ file, path: relativeFiles[index], text: textByFile.get(file) ?? '' }));
    return shapePages({ graph, pages, shape: shape.pages });
}

/**
 * A path-derived id that remains safe as one wiki filename. Ordinary stems are
 * preserved, so existing flat corpora keep their ids.
 * @param {{value: string}} arg0
 * @returns {string}
 */
function safePathId({ value }) {
    const candidate = String(value ?? '')
        .replace(/[\\/]+/g, '-')
        .replace(/[^A-Za-z0-9._:-]+/g, '-')
        .replace(/^-+|-+$/g, '');
    if (isSafeId({ id: candidate })) return candidate;
    return `wiki-${createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex')}`;
}

/**
 * Bullet or numbered items under one heading.
 * @param {{text: string, heading: string}} arg0 -
 * @returns {Array<string>}
 */
function sectionBullets({ text, heading }) {
    const match = text.match(new RegExp(`^##+\\s*${heading}\\s*$`, 'm'));
    if (!match || match.index === undefined) return [];
    const rest = text.slice(match.index + match[0].length);
    const stop = rest.search(/^##+\s/m);
    const block = stop === -1 ? rest : rest.slice(0, stop);
    return block.split('\n')
        .map((line) => line.match(/^\s*(?:[-*]|\d+\.)\s+(.+)$/)?.[1]?.trim() ?? '')
        .filter(Boolean);
}

/**
 * The `memory` surface: bank facts become `fact` nodes. No edges are invented
 * between facts — similarity is not a relation.
 * @param {{facts: Array<{id: string, content: string, category?: string, timestamp?: number, embedding?: Array<number>}>}} arg0 -
 * @returns {{nodes: import('./model.mjs').KnowledgeNode[], edges: import('./model.mjs').KnowledgeEdge[]}}
 */
export function memorySurface({ facts }) {
    const nodes = (facts ?? []).filter((fact) => fact?.content).map((fact) => ({
        id: `F-${fact.id}`,
        kind: 'fact',
        label: String(fact.content).slice(0, 120),
        text: String(fact.content),
        salience: 'scope',
        confidence: 'medium',
        source: { sourceId: 'memory', anchor: fact.id },
        terms: [],
        tags: fact.category ? [String(fact.category)] : [],
        surface: 'memory',
        ...(fact.timestamp ? { timestamp: fact.timestamp } : {}),
        ...(Array.isArray(fact.embedding) ? { embedding: fact.embedding } : {})
    }));
    return { nodes, edges: [] };
}

/**
 * The `todos` surface: tasks and their declared dependencies.
 * @param {{store: Map<string, {id?: string, description?: string, content?: string, title?: string, status?: string, dependsOn?: string[]}>}} arg0 -
 * @returns {{nodes: import('./model.mjs').KnowledgeNode[], edges: import('./model.mjs').KnowledgeEdge[]}}
 */
export function todosSurface({ store }) {
    const list = store instanceof Map ? [...store.values()] : [];
    /** @type {import('./model.mjs').KnowledgeNode[]} */
    const nodes = [];
    /** @type {import('./model.mjs').KnowledgeEdge[]} */
    const edges = [];
    for (const todo of list) {
        if (!todo?.id) continue;
        nodes.push({
            id: `T-${todo.id}`,
            kind: 'task',
            label: String(todo.description ?? todo.content ?? todo.title ?? todo.id).slice(0, 120),
            text: '',
            salience: todo.status === 'completed' ? 'support' : 'scope',
            confidence: 'high',
            source: { sourceId: 'todos', anchor: String(todo.id) },
            terms: [],
            tags: todo.status ? [String(todo.status)] : [],
            surface: 'todos'
        });
        for (const dep of todo.dependsOn ?? []) {
            edges.push({ id: `E${edges.length + 1}`, from: `T-${todo.id}`, to: `T-${dep}`, rel: 'depends_on', note: 'todo dependency', confidence: 'high', origin: 'mechanical', surface: 'todos' });
        }
    }
    return { nodes, edges };
}

/**
 * The `plan` surface: a task DAG becomes `step` nodes. Read-only and one-way —
 * planning must never import from the knowledge graph, or a knowledge edit
 * would change execution order.
 * @param {{plan: {nodes?: Array<{id?: string, brief?: string, kind?: string, dependsOn?: string[]}>}}} arg0 -
 * @returns {{nodes: import('./model.mjs').KnowledgeNode[], edges: import('./model.mjs').KnowledgeEdge[]}}
 */
export function planSurface({ plan }) {
    const steps = Array.isArray(plan?.nodes) ? plan.nodes : [];
    /** @type {import('./model.mjs').KnowledgeNode[]} */
    const nodes = [];
    /** @type {import('./model.mjs').KnowledgeEdge[]} */
    const edges = [];
    for (const step of steps) {
        if (!step?.id) continue;
        nodes.push({
            id: `P-${step.id}`,
            kind: 'step',
            label: String(step.brief ?? step.id).slice(0, 120),
            text: '',
            salience: step.kind === 'gate' ? 'core' : 'scope',
            confidence: 'high',
            source: { sourceId: 'plan', anchor: String(step.id) },
            terms: [],
            tags: step.kind ? [String(step.kind)] : [],
            surface: 'plan'
        });
        for (const dep of step.dependsOn ?? []) {
            edges.push({ id: `E${edges.length + 1}`, from: `P-${step.id}`, to: `P-${dep}`, rel: 'depends_on', note: 'plan dependency', confidence: 'high', origin: 'mechanical', surface: 'plan' });
        }
    }
    return { nodes, edges };
}

/**
 * Runs one surface's adapter. This is what makes `surfaces` real: the component
 * calls it for each named surface that has a seed, instead of only storing the
 * list.
 *
 * With neither a `profile` nor a `shape` the input is inspected first, so a CSV
 * or a JSON file becomes records rather than one paragraph.
 * @param {{surface: string, input: unknown, profile?: string|object|null, shape?: import('./shape.mjs').KnowledgeShape|null}} arg0 -
 * @returns {{nodes: Array<import('./model.mjs').KnowledgeNode>, edges: Array<import('./model.mjs').KnowledgeEdge>, sources: Array<import('./model.mjs').KnowledgeSourceRecord>, surface?: string, profile?: string, profileDefinition?: import('./model.mjs').KnowledgeGraph['profileDefinition'], hierarchy?: import('./model.mjs').KnowledgeGraph['hierarchy']}}
 */
export function surfaceFragment({ surface, input, profile = null, shape = undefined }) {
    if (input === null || input === undefined) throw new Error(`Surface '${surface}' has no input.`);
    if (shape === undefined) {
        const decided = profile ? null : surfaceShape({ surface, input });
        return surfaceFragment({ surface, input, shape: decided?.shape ?? null, profile: decided ? proposeShape({ ...decided, base: GENERIC_PROFILE }).profile : profile });
    }
    switch (surface) {
        case 'document': {
            const options = documentInput({ input });
            const graph = documentSurface({ paths: options.paths ?? [], sources: options.sources ?? null, encoding: options.encoding, profile: profile ?? options.profile ?? null, title: options.title ?? '', shape });
            return {
                surface: 'document',
                nodes: graph.nodes, edges: graph.edges, sources: graph.sources ?? [],
                profile: graph.profile, profileDefinition: graph.profileDefinition, hierarchy: graph.hierarchy
            };
        }
        case 'data': {
            if (!shape) throw new ConfigurationError({ message: 'The data surface needs a shape: omit `profile`, or adopt a proposal that carries one.', options: { option: 'surface' } });
            const graph = decomposeSources({ sources: dataSources({ input }), shape, profile });
            const mine = (/** @type {import('./model.mjs').KnowledgeNode|import('./model.mjs').KnowledgeEdge} */ entry) => { entry.surface = 'data'; };
            graph.nodes.forEach(mine);
            graph.edges.forEach(mine);
            return {
                surface: 'data',
                nodes: graph.nodes, edges: graph.edges, sources: graph.sources,
                profile: graph.profile, profileDefinition: graph.profileDefinition
            };
        }
        case 'wiki': {
            const options = wikiInput({ input });
            const graph = wikiSurface({
                dir: options.dir ?? '.',
                profile: profile ?? options.profile ?? null,
                title: options.title ?? '',
                hierarchy: options.hierarchy,
                nested: options.nested,
                shape
            });
            return {
                surface: 'wiki',
                nodes: graph.nodes, edges: graph.edges, sources: graph.sources ?? [],
                profile: graph.profile, profileDefinition: graph.profileDefinition, hierarchy: graph.hierarchy
            };
        }
        case 'memory':
            return { surface: 'memory', ...memorySurface(/** @type {{facts: Array<{id: string, content: string, category?: string, timestamp?: number, embedding?: number[]}>}} */ (input)), sources: [{ id: 'memory', name: 'memory', chars: 0 }] };
        case 'todos':
            return { surface: 'todos', ...todosSurface(/** @type {{store: Map<string, {id?: string, description?: string, content?: string, title?: string, status?: string, dependsOn?: string[]}>}} */ (input)), sources: [{ id: 'todos', name: 'todos', chars: 0 }] };
        case 'plan':
            return { surface: 'plan', ...planSurface(/** @type {{plan: {nodes?: Array<{id?: string, brief?: string, kind?: string, dependsOn?: string[]}>}}} */ (input)), sources: [{ id: 'plan', name: 'plan', chars: 0 }] };
        default:
            throw new Error(`Unknown knowledge surface '${surface}'. Known: document, data, wiki, memory, todos, plan.`);
    }
}

/**
 * Rewrites a fragment's source ids to the ids this graph already uses for the
 * same document. A one-file refresh is built as `S1`, but the file may be `S2`
 * in the store; keeping the fragment's own ids would make its nodes collide
 * with the first document's.
 * @param {{fragment: any, sourceIds: Map<string, string>}} arg0 -
 * @returns {any}
 */
function renumberFragment({ fragment, sourceIds }) {
    if (sourceIds.size === 0) return fragment;
    /** @type {Map<string, string>} */
    const nodeIds = new Map();
    for (const node of fragment.nodes ?? []) {
        const prefix = String(node?.source?.sourceId ?? '');
        const target = sourceIds.get(prefix);
        if (target && String(node.id).startsWith(`${prefix}-`)) nodeIds.set(String(node.id), `${target}${String(node.id).slice(prefix.length)}`);
    }
    /** @param {string} id @returns {string} */
    const idOf = (id) => nodeIds.get(id) ?? id;
    return {
        ...fragment,
        sources: (fragment.sources ?? []).map((/** @type {any} */ source) => {
            const target = sourceIds.get(String(source.id));
            return target ? { ...source, id: target } : source;
        }),
        nodes: (fragment.nodes ?? []).map((/** @type {any} */ node) => {
            const target = sourceIds.get(String(node?.source?.sourceId ?? ''));
            return {
                ...node,
                id: idOf(node.id),
                ...(node.source && target ? { source: { ...node.source, sourceId: target } } : {}),
                ...(Array.isArray(node.derivedFrom) ? { derivedFrom: node.derivedFrom.map(idOf) } : {}),
                ...(typeof node.supersededBy === 'string' ? { supersededBy: idOf(node.supersededBy) } : {})
            };
        }),
        edges: (fragment.edges ?? []).map((/** @type {any} */ edge) => ({
            ...edge,
            from: idOf(edge.from),
            to: idOf(edge.to),
            ...(edge.condition ? { condition: idOf(edge.condition) } : {}),
            ...(Array.isArray(edge.evidence) ? { evidence: edge.evidence.map((/** @type {any} */ item) => {
                const target = sourceIds.get(String(item?.sourceId ?? ''));
                return target ? { ...item, sourceId: target } : item;
            }) } : {})
        }))
    };
}

/**
 * Replaces one surface's mechanical layer with a new fragment, in place.
 *
 * A surface is re-read as a whole: its old builder nodes are removed, the agent's
 * nodes anchored to them are carried through the same evidence rule the corpus
 * sync uses (so a surviving clause keeps its reading and a vanished one loses
 * it), and the fragment's own sources replace the old records. Edges dedupe by
 * assertion, preferring an authored edge over the mechanical twin.
 * @param {{graph: any, fragment: any, allowResurrect?: boolean}} arg0 -
 * @returns {any} the same graph, updated
 */
function reconcileSurface({ graph, fragment, allowResurrect = false }) {
    const surface = String(fragment.surface);
    const graphSources = graph.sources ?? [];
    if ((fragment.sources ?? []).length === 0) {
        throw new ConfigurationError({ message: `Surface '${surface}' re-ingest needs source records: without them it cannot tell which nodes it replaces.` });
    }
    /** @type {Map<string, string>} */
    const graphIdByIdentity = new Map(graphSources.map((/** @type {any} */ source) => [sourceIdentity({ source }), String(source.id)]));
    /** @type {Set<string>} */
    const reserved = new Set(graphSources.map((/** @type {any} */ source) => String(source.id)));
    /** @type {Set<string>} */
    const used = new Set();
    /** @type {Map<string, string>} */
    const sourceIds = new Map();
    for (const source of fragment.sources ?? []) {
        const existing = graphIdByIdentity.get(sourceIdentity({ source }));
        if (!existing) continue;
        used.add(existing);
        if (existing !== String(source.id)) sourceIds.set(String(source.id), existing);
    }
    for (const source of fragment.sources ?? []) {
        if (graphIdByIdentity.has(sourceIdentity({ source }))) continue;
        const target = allocateSourceId({ preferred: String(source.id), reserved, used });
        if (target !== String(source.id)) sourceIds.set(String(source.id), target);
    }
    const renumbered = renumberFragment({ fragment, sourceIds });
    const wasEmpty = (graph.nodes ?? []).length === 0;
    const fragmentNodes = renumbered.nodes ?? [];
    const fragmentEdges = renumbered.edges ?? [];
    const fragmentSources = renumbered.sources ?? [];
    const fragmentSourceIds = new Set(fragmentSources.map((/** @type {any} */ source) => String(source.id)));
    const fragmentSourceIdentities = new Set(fragmentSources.map((/** @type {any} */ source) => sourceIdentity({ source })));
    /** @type {Map<string, string>} */
    const graphIdentities = new Map(graphSources.map((/** @type {any} */ source) => [String(source.id), sourceIdentity({ source })]));
    /** @param {any} node @returns {string} */
    const nodeIdentity = (node) => graphIdentities.get(String(node?.source?.sourceId ?? '')) ?? String(node?.source?.sourceId ?? '');

    // Only the fragment's own documents are replaced. Matching on `surface`
    // alone deleted every sibling document the graph already held.
    const oldNodes = (graph.nodes ?? []).filter((/** @type {any} */ node) => isMechanicalNode({ node })
        && fragmentSourceIdentities.has(nodeIdentity(node)));
    const oldIds = new Set(oldNodes.map((/** @type {any} */ node) => node.id));

    // Agent work anchored to this surface (including transitive derived chains
    // `C -> B -> oldNode`) is carried with its pointers rewritten: a surviving
    // anchor keeps the chain, a vanished one prunes every dependent cleanly.
    const removeIds = new Set(oldIds);
    /** @type {Array<any>} */
    const anchored = [];
    let grew = true;
    while (grew) {
        grew = false;
        for (const node of graph.nodes ?? []) {
            if (removeIds.has(node.id)) continue;
            if ((node.derivedFrom ?? []).some((/** @type {string} */ id) => removeIds.has(id))) {
                removeIds.add(node.id);
                anchored.push(node);
                grew = true;
            }
        }
    }
    // Everything the graph keeps: another surface, an unrelated reading. An edge
    // that reaches one of these is not dangling, so the carry must not drop it.
    const external = new Set((graph.nodes ?? []).filter((/** @type {any} */ node) => !removeIds.has(node.id)).map((/** @type {any} */ node) => node.id));
    // An edge belongs to this reconcile when it touches a removed node (anchored
    // nodes and condition targets included, or edges would outlive them).
    const oldEdges = (graph.edges ?? []).filter((/** @type {any} */ edge) => removeIds.has(edge.from) || removeIds.has(edge.to) || (edge.condition !== undefined && removeIds.has(edge.condition)));

    const carried = reanchorDerived({
        stored: {
            nodes: [...oldNodes, ...anchored],
            edges: oldEdges,
            sources: (graph.sources ?? []).filter((/** @type {any} */ source) => fragmentSourceIds.has(String(source.id)) || fragmentSourceIdentities.has(sourceIdentity({ source }))),
            profile: graph.profile,
            profileDefinition: graph.profileDefinition
        },
        fresh: renumbered,
        external
        // No sourceTexts: a fragment source carries no document text, so a
        // hashed span falls back to the bounds rule here (AB-5).
    });
    // The annotation ledger is the only thing a rebuild may copy back.
    carryAnnotations({ stored: { nodes: oldNodes, sources: graph.sources }, fresh: { nodes: fragmentNodes, sources: fragmentSources }, idMap: carried.idMap });

    graph.nodes = (graph.nodes ?? []).filter((/** @type {any} */ node) => !removeIds.has(node.id));
    // An edge whose endpoint went with the removed layer goes too; `carried.edges`
    // re-adds it when both endpoints survived.
    graph.edges = (graph.edges ?? []).filter((/** @type {any} */ edge) => !oldEdges.includes(edge) && !removeIds.has(edge.from) && !removeIds.has(edge.to) && !(edge.condition !== undefined && removeIds.has(edge.condition)));
    const have = new Set(graph.nodes.map((/** @type {any} */ node) => node.id));
    /** @type {Set<string>} */
    const tombstoned = new Set((graph.tombstones ?? []).map((/** @type {any} */ entry) => String(entry?.id ?? '')));
    /** @type {Set<string>} */
    const resurrected = new Set();
    for (const node of fragmentNodes) {
        if (!node || have.has(node.id)) continue;
        if (tombstoned.has(node.id)) {
            if (!allowResurrect) continue;
            resurrected.add(node.id);
        }
        graph.nodes.push(node.origin === undefined ? { ...node, origin: 'mechanical' } : node);
        have.add(node.id);
    }
    // Carried nodes land before carried edges: an edge between two surviving
    // readings needs both endpoints present when it is re-added.
    for (const node of carried.nodes) {
        if (!node || have.has(node.id)) continue;
        if (tombstoned.has(node.id)) {
            if (!allowResurrect) continue;
            resurrected.add(node.id);
        }
        graph.nodes.push(node);
        have.add(node.id);
    }
    if (resurrected.size > 0 && Array.isArray(graph.tombstones)) {
        const remaining = graph.tombstones.filter((/** @type {any} */ entry) => !resurrected.has(entry?.id));
        if (remaining.length > 0) graph.tombstones = remaining;
        else delete graph.tombstones;
    }

    // One assertion, one edge. An authored reading wins over its mechanical twin.
    // A fragment edge is authored unless the caller declared otherwise.
    graph.edges = mergeEdges({
        existing: graph.edges ?? [],
        incoming: [...carried.edges, ...fragmentEdges],
        validNodeIds: have,
        defaultOrigin: 'authored'
    });

    const sources = (graph.sources ?? []).filter((/** @type {any} */ source) => !fragmentSourceIds.has(String(source.id)) && !fragmentSourceIdentities.has(sourceIdentity({ source })));
    for (const source of fragmentSources) {
        if (!sources.some((/** @type {any} */ candidate) => String(candidate.id) === String(source.id))) sources.push(source);
    }
    graph.sources = sources;

    // A first surface on an empty graph may bring its vocabulary with it; an
    // established graph keeps the profile it validates under.
    if (wasEmpty && fragment.profileDefinition) {
        graph.profile = fragment.profile ?? graph.profile;
        graph.profileDefinition = fragment.profileDefinition;
        if (fragment.hierarchy) graph.hierarchy = fragment.hierarchy;
    }
    graph.stats = statsOf({ nodes: graph.nodes, edges: graph.edges });
    return graph;
}

/**
 * Merges adapter output into a graph.
 *
 * A fragment that names its `surface` replaces that surface's builder layer, so
 * re-ingesting is a refresh, not an append. A fragment without `surface` keeps
 * the historical append behaviour, which is what a hand-built fragment expects:
 * ownership is the caller's, so an absent `origin` stays absent and
 * `nodeOrigin` falls back to `derived`. Only the builder's own paths
 * (`syncCorpus`, `reconcileSurface`) stamp mechanical output.
 * @param {{graph?: import('./model.mjs').KnowledgeGraph|null, fragment?: {nodes?: Array<import('./model.mjs').KnowledgeNode>, edges?: Array<import('./model.mjs').KnowledgeEdge>, sources?: Array<import('./model.mjs').KnowledgeSourceRecord>, surface?: string, profile?: string, profileDefinition?: import('./model.mjs').KnowledgeGraph['profileDefinition'], hierarchy?: import('./model.mjs').KnowledgeGraph['hierarchy']}|null, allowResurrect?: boolean}} arg0 -
 * @returns {import('./model.mjs').KnowledgeGraph}
 */
export function mergeFragment({ graph = null, fragment = null, allowResurrect = false } = {}) {
    if (!graph) throw new Error('mergeFragment needs a graph.');
    if (fragment?.surface) return reconcileSurface({ graph, fragment, allowResurrect });
    const wasEmpty = (graph.nodes ?? []).length === 0;
    const have = new Set((graph.nodes ?? []).map((node) => node.id));
    const tombstoned = new Set((graph.tombstones ?? []).map((entry) => entry.id));
    /** @type {Set<string>} */
    const resurrected = new Set();
    for (const node of fragment?.nodes ?? []) {
        if (!node || have.has(node.id)) continue;
        if (tombstoned.has(node.id)) {
            if (!allowResurrect) continue;
            resurrected.add(node.id);
        }
        // A hand-built append is the caller's; a builder merging its own
        // output passes `origin: 'mechanical'` explicitly (AB-7).
        graph.nodes.push({ origin: 'authored', ...node });
        have.add(node.id);
    }
    if (resurrected.size > 0 && Array.isArray(graph.tombstones)) {
        const remaining = graph.tombstones.filter((entry) => !resurrected.has(entry.id));
        if (remaining.length > 0) graph.tombstones = remaining;
        else delete graph.tombstones;
    }
    const edges = graph.edges ?? [];
    const edgeIds = new Set(edges.map((edge) => edge.id));
    for (const edge of fragment?.edges ?? []) {
        if (!have.has(edge.from) || !have.has(edge.to)) continue;
        if (edge.condition !== undefined && !have.has(edge.condition)) continue;
        const id = nextEdgeId({ edgeIds, start: edges.length + 1 });
        edgeIds.add(id);
        edges.push({ origin: 'authored', ...edge, id });
    }
    graph.edges = edges;
    const sources = graph.sources ?? [];
    for (const source of fragment?.sources ?? []) {
        if (!sources.some((candidate) => candidate.id === source.id)) sources.push(source);
    }
    graph.sources = sources;
    if (wasEmpty && fragment?.profileDefinition) {
        graph.profile = fragment.profile ?? graph.profile;
        graph.profileDefinition = fragment.profileDefinition;
        if (fragment.hierarchy) graph.hierarchy = fragment.hierarchy;
    }
    graph.stats = statsOf({ nodes: graph.nodes, edges: graph.edges });
    return graph;
}

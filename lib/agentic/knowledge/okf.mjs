// @ts-check
/**
 * @file Open Knowledge Format (OKF) v0.3 interop — a bundle in, a bundle out.
 * @version 0.26.0
 *
 * @description
 * OKF is a directory of Markdown files with YAML frontmatter. The graph is the
 * store; this module is the exchange format. It writes one concept per node
 * with the OKF provenance/trust/lifecycle families and reads them back,
 * including bundle-absolute links (`/nodes/x.md`) and relative links.
 *
 * The internal temporal fields `validFrom`/`validTo` are not OKF v0.3 keys
 * (§12.2 defers validity windows), so they travel as `x-merci-valid-*`
 * extension keys and round-trip unchanged.
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import { GENERIC_PROFILE, OKF_STATUSES, PROFILES, graphSha, isSafeId, mergeEdges, normalizeText, profileDefinitionOf, resolveProfile, storedProfile } from './model.mjs';
import { LIMITS } from '../../core/limit-config.mjs';
import { writeText } from './render.mjs';

/** The OKF version this module reads and writes. */
export const OKF_VERSION = '0.3';

/** Reserved filenames that are never concepts. */
const RESERVED = new Set(['index.md', 'log.md']);

/**
 * A concept's bundle path. A node id that collides with a reserved filename
 * gets a non-reserved file; `x-merci-node-id` restores the id on read.
 * @param {{id: string}} arg0 -
 * @returns {string}
 */
function conceptPath({ id }) {
    return `nodes/${RESERVED.has(`${id}.md`) ? `${id}.concept.md` : `${id}.md`}`;
}

/** Frontmatter keys this module interprets; every other key is preserved. */
const KNOWN_OKF_KEYS = new Set([
    'type', 'title', 'description', 'tags', 'sources', 'generated', 'verified',
    'status', 'stale_after', 'superseded_by',
    'x-merci-node-id', 'x-merci-kind', 'x-merci-origin', 'x-merci-derived',
    'x-merci-derived-from', 'x-merci-valid-from', 'x-merci-valid-to', 'x-merci-fields'
]);

/** @typedef {{by: string, at: string}} OkfVerification */
/** @typedef {{type: string, title?: string, description?: string, tags?: string[], sources?: Array<Record<string, unknown>>, generated?: {by?: string, at?: string}, verified?: OkfVerification|OkfVerification[], status?: string, stale_after?: string, superseded_by?: string, [key: string]: unknown}} OkfFrontmatter */

/**
 * Splits a concept document into frontmatter and body. A file without a
 * leading `---` line has no frontmatter and is returned unchanged.
 * @param {{text: string}} arg0 -
 * @returns {{data: Record<string, unknown>|null, body: string}}
 */
export function parseFrontmatter({ text }) {
    const source = normalizeText({ text });
    const lines = source.split('\n');
    if (lines[0] !== '---') return { data: null, body: source };
    const end = lines.indexOf('---', 1);
    if (end < 0) return { data: null, body: source };
    const raw = lines.slice(1, end).join('\n');
    const parsed = parseYaml(raw);
    if (parsed === null || parsed === undefined) return { data: {}, body: lines.slice(end + 1).join('\n') };
    if (typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('OKF frontmatter must parse as a YAML mapping.');
    }
    return { data: /** @type {Record<string, unknown>} */ (parsed), body: lines.slice(end + 1).join('\n') };
}

/**
 * Renders a frontmatter block. `yaml` quotes values that look numeric, which
 * is what OKF requires for `okf_version`.
 * @param {{data: Record<string, unknown>}} arg0 -
 * @returns {string}
 */
export function renderFrontmatter({ data }) {
    return `---\n${stringifyYaml(data, { lineWidth: 0 }).trimEnd()}\n---\n`;
}

/**
 * One value as OKF reads a list: null/empty is absent, a scalar is a list of
 * one, an array stays an array.
 * @template T
 * @param {T|T[]|null|undefined} value -
 * @returns {T[]}
 */
function asList(value) {
    if (value === null || value === undefined || value === '') return [];
    return Array.isArray(value) ? /** @type {T[]} */ (value) : /** @type {T[]} */ ([value]);
}

/**
 * The OKF trust tier. Only verification events at or after `generated.at`
 * count; a `human:` verifier is the only route to `human-reviewed`.
 * @param {{generated?: {by?: string, at?: string}|null, verified?: OkfVerification|OkfVerification[]|null}} arg0 -
 * @returns {'unverified'|'machine-confirmed'|'human-reviewed'}
 */
export function trustTier({ generated = null, verified = null } = {}) {
    const generatedAt = typeof generated?.at === 'string' ? Date.parse(generated.at) : NaN;
    const events = asList(verified).filter((event) => typeof event?.by === 'string' && typeof event?.at === 'string');
    const current = events.filter((event) => {
        const at = Date.parse(event.at);
        if (!Number.isFinite(at)) return false;
        return !Number.isFinite(generatedAt) || at >= generatedAt;
    });
    if (current.some((event) => event.by.startsWith('human:'))) return 'human-reviewed';
    return current.length > 0 ? 'machine-confirmed' : 'unverified';
}

/**
 * Resolves a link or path field against a bundle root. A URI is external; a
 * leading `/` starts at the root; anything else starts at the containing
 * file's directory. A target that escapes the root is external (null).
 * @param {{root: string, from?: string|null, target: string}} arg0 -
 *   `from` is bundle-relative (the concept's own path) unless absolute.
 * @returns {string|null} the bundle-relative target, or null when external
 */
export function resolveBundleTarget({ root, from = null, target }) {
    const value = String(target ?? '').trim();
    if (!value) return null;
    if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//')) return null;
    let clean = value.split('#')[0].split('?')[0];
    if (!clean) return null;
    try {
        clean = decodeURIComponent(clean);
    } catch {
        return null;
    }
    if (clean.startsWith('//')) return null;
    const rootPath = resolve(root);
    const base = clean.startsWith('/')
        ? rootPath
        : dirname(from ? (isAbsolute(from) ? from : join(rootPath, from)) : rootPath);
    const absolute = resolve(base, clean.replace(/^\/+/, ''));
    const rel = relative(rootPath, absolute);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    return rel.split(sep).join('/');
}

/**
 * @param {{root: string}} arg0 -
 * @returns {Array<string>} bundle-relative `.md` files, sorted
 */
function markdownFiles({ root }) {
    /** @type {Array<string>} */
    const files = [];
    /** @param {string} current */
    const walk = (current) => {
        for (const entry of readdirSync(current).sort()) {
            if (entry.startsWith('.')) continue;
            const full = join(current, entry);
            const info = lstatSync(full);
            // OKF consumers do not follow symlinks out of the bundle; skipping
            // them entirely is the safe subset.
            if (info.isSymbolicLink() || !info.isFile()) {
                if (info.isDirectory()) walk(full);
                continue;
            }
            if (extname(entry).toLowerCase() === '.md' && !RESERVED.has(entry)) files.push(relative(root, full).split(sep).join('/'));
        }
    };
    walk(root);
    return files.sort();
}

/** @param {{value: string}} arg0 */
function slugId({ value }) {
    const collapsed = value.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    return collapsed || `concept-${createHash('sha256').update(value).digest('hex').slice(0, 8)}`;
}

/** @param {{body: string}} arg0 @returns {Array<{text: string, target: string, note?: string, rel?: string, polarity?: 'negative', conditionTarget?: string}>} */
function markdownLinks({ body }) {
    const withoutFences = body.replace(/```[\s\S]*?```/g, '');
    /** @type {Array<{text: string, target: string, note?: string, rel?: string, polarity?: 'negative', conditionTarget?: string}>} */
    const links = [];
    for (const fullLine of withoutFences.split('\n')) {
        const relMatch = fullLine.match(/^\s*-\s*(¬?)([\p{L}\p{N}_:-]+)\s*→\s*\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)(.*)$/u);
        if (relMatch) {
            let rest = relMatch[5].trim();
            /** @type {string|undefined} */
            let conditionTarget;
            const condMatch = rest.match(/^\(only when \[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)\)\s*(.*)$/);
            if (condMatch) {
                conditionTarget = condMatch[2];
                rest = condMatch[3].trim();
            }
            const note = /^[—–-]\s+/.test(rest) ? rest.replace(/^[—–-]\s+/, '').trim() : undefined;
            links.push({
                text: relMatch[3],
                target: relMatch[4],
                rel: relMatch[2],
                ...(relMatch[1] ? { polarity: 'negative' } : {}),
                ...(conditionTarget ? { conditionTarget } : {}),
                ...(note ? { note } : {})
            });
            continue;
        }
        for (const match of fullLine.matchAll(/(!?)\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
            if (match[1] === '!') continue;
            const rest = fullLine.slice(match.index + match[0].length).trim();
            const note = /^[—–-]\s+/.test(rest) ? rest.replace(/^[—–-]\s+/, '').trim() : undefined;
            links.push({
                text: match[2],
                target: match[3],
                ...(note ? { note } : {})
            });
        }
    }
    return links;
}

/** @param {{node: any}} arg0 @returns {string} */
function descriptionOf({ node }) {
    if (typeof node?.description === 'string' && node.description.trim()) return node.description.trim();
    const text = String(node?.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text) return '';
    const sentence = text.match(/^.{1,200}?[.!?](?:\s|$)/)?.[0]?.trim();
    return (sentence ?? text).slice(0, LIMITS.knowledge_description_max_chars);
}

/** @param {{node: any, edge: any, byId: Map<string, any>}} arg0 */
function relationLine({ node, edge, byId }) {
    const target = byId.get(edge.to);
    const label = target?.label ?? edge.to;
    const negated = edge.polarity === 'negative' ? '¬' : '';
    const targetPath = `/${conceptPath({ id: String(edge.to) })}`;
    const condition = edge.condition ? ` (only when [${edge.condition}](/${conceptPath({ id: String(edge.condition) })}))` : '';
    const note = edge.note ? ` — ${String(edge.note).replace(/\s+/g, ' ').trim()}` : '';
    return `- ${negated}${edge.rel ?? 'references'} → [${label}](${targetPath})${condition}${note}`;
}

/**
 * Renders an OKF bundle from a graph. Concept files are content-addressed by
 * node id; unchanged files are left alone.
 * @param {{graph: import('./model.mjs').KnowledgeGraph, dir: string, metadata?: {title?: string, description?: string, license?: string}|null}} arg0 -
 * @returns {{dir: string, concepts: number, written: number, sha: string}}
 */
export function renderOkfBundle({ graph, dir, metadata = null }) {
    const byId = new Map((graph?.nodes ?? []).map((/** @type {any} */ node) => [node.id, node]));
    const edgesByFrom = new Map();
    for (const edge of graph?.edges ?? []) {
        const list = edgesByFrom.get(edge.from) ?? [];
        list.push(edge);
        edgesByFrom.set(edge.from, list);
    }
    const indexFile = join(dir, 'index.md');
    const existingIndex = existsSync(indexFile) ? parseFrontmatter({ text: readFileSync(indexFile, 'utf8') }).data ?? {} : {};
    const title = metadata?.title ?? graph?.title ?? (typeof existingIndex.title === 'string' ? existingIndex.title : 'Knowledge graph');
    const description = metadata?.description ?? graph?.okf?.description ?? (typeof existingIndex.description === 'string' ? existingIndex.description : `Knowledge bundle for ${title}.`);
    const license = metadata?.license ?? graph?.okf?.license ?? (typeof existingIndex.license === 'string' ? existingIndex.license : undefined);
    const updatedAt = typeof graph?.updatedAt === 'string' ? graph.updatedAt : new Date().toISOString();
    const generatedAt = Date.parse(updatedAt) ? updatedAt : new Date().toISOString();

    /** @type {Array<{id: string, title: string, description: string}>} */
    const indexEntries = [];
    let written = 0;
    for (const node of graph?.nodes ?? []) {
        if (!isSafeId({ id: node?.id })) continue;
        const descriptionText = descriptionOf({ node });
        const frontmatter = /** @type {Record<string, unknown>} */ ({
            ...(node.okfExtras && typeof node.okfExtras === 'object' && !Array.isArray(node.okfExtras) ? node.okfExtras : {}),
            type: node.okfType || node.kind || 'Concept',
            title: String(node.label ?? node.id).trim() || node.id,
            ...(descriptionText ? { description: descriptionText } : {}),
            ...(Array.isArray(node.tags) && node.tags.length > 0 ? { tags: node.tags } : {}),
            ...((node.okfStatus ?? (node.status && node.status !== 'stable' ? node.status : undefined)) ? { status: node.okfStatus ?? node.status } : {}),
            ...(node.staleAfter ? { stale_after: node.staleAfter } : {}),
            ...(node.supersededBy ? { superseded_by: node.supersededBy } : {}),
            generated: { by: node.generatedBy ?? 'process:merci-sdk', at: node.generatedAt ?? generatedAt },
            ...(Array.isArray(node.verified) && node.verified.length > 0 ? { verified: node.verified } : {}),
            'x-merci-node-id': node.id,
            'x-merci-kind': node.kind ?? 'concept',
            ...(node.origin ? { 'x-merci-origin': node.origin } : {}),
            ...(node.derived !== undefined ? { 'x-merci-derived': node.derived } : {}),
            ...(Array.isArray(node.derivedFrom) && node.derivedFrom.length > 0 ? { 'x-merci-derived-from': node.derivedFrom } : {}),
            ...(node.validFrom ? { 'x-merci-valid-from': node.validFrom } : {}),
            ...(node.validTo ? { 'x-merci-valid-to': node.validTo } : {}),
            ...(node.fields ? { 'x-merci-fields': node.fields } : {})
        });
        const source = node.source;
        if (source) {
            const record = (graph?.sources ?? []).find((/** @type {any} */ candidate) => candidate.id === source.sourceId);
            frontmatter.sources = [{
                id: source.sourceId,
                resource: record?.resource ?? record?.name ?? record?.path ?? source.sourceId,
                ...(record?.name ? { title: record.name } : {}),
                ...(typeof source.start === 'number' ? { 'x-merci-source-start': source.start } : {}),
                ...(typeof source.end === 'number' ? { 'x-merci-source-end': source.end } : {}),
                ...(source.sha ? { 'x-merci-slice-sha': source.sha } : {})
            }];
        }
        const body = [`# ${String(node.label ?? node.id).replace(/\s+/g, ' ').trim()}`, ''];
        if (node.text) body.push(String(node.text).trim(), '');
        if (node.boundaries?.length) body.push('## Boundaries', '', ...node.boundaries.map((/** @type {string} */ value) => `- ${value}`), '');
        const outgoing = edgesByFrom.get(node.id) ?? [];
        if (outgoing.length > 0) {
            body.push('## Relations', '', ...outgoing.map((/** @type {any} */ edge) => relationLine({ node, edge, byId })), '');
        }
        const content = `${renderFrontmatter({ data: frontmatter })}\n${body.join('\n')}`.trimEnd() + '\n';
        const filePath = join(dir, conceptPath({ id: node.id }));
        if (!existsSync(filePath) || readFileSync(filePath, 'utf8') !== content) {
            writeText({ filePath, content });
            written++;
        }
        indexEntries.push({ id: node.id, title: String(node.label ?? node.id), description: descriptionText });
    }

    // A re-render removes a page it generated for a node this graph no longer
    // has; a file without our marker belongs to someone else and is left alone.
    const pagesDir = join(dir, 'nodes');
    const livePages = new Set((graph?.nodes ?? []).filter((node) => isSafeId({ id: node?.id })).map((node) => basename(conceptPath({ id: node.id }))));
    if (existsSync(pagesDir)) {
        for (const name of readdirSync(pagesDir)) {
            if (!name.endsWith('.md') || livePages.has(name)) continue;
            const stale = join(pagesDir, name);
            try {
                if (typeof parseFrontmatter({ text: readFileSync(stale, 'utf8') }).data?.['x-merci-node-id'] === 'string') rmSync(stale, { force: true });
            } catch { /* a file we cannot parse is not ours to delete */ }
        }
    }

    const stored = storedProfile({ graph });
    const shaped = stored && typeof stored !== 'string' && !(stored.name in PROFILES) ? stored : null;
    const indexData = {
        // A regenerating producer must keep bundle frontmatter it does not own.
        ...existingIndex,
        okf_version: OKF_VERSION,
        title,
        description,
        ...(license ? { license } : {}),
        // A derived vocabulary has no shipped name to be looked up by, so the
        // bundle carries it; without it every derived kind reads as `concept`.
        ...(shaped ? { 'x-merci-profile': shaped } : {})
    };
    if (!shaped) delete /** @type {Record<string, unknown>} */ (indexData)['x-merci-profile'];
    const indexLines = ['# Concepts', ''];
    for (const entry of indexEntries) {
        indexLines.push(`* [${entry.title}](${conceptPath({ id: entry.id })})${entry.description ? ` - ${entry.description}` : ''}`);
    }
    indexLines.push('');
    writeText({ filePath: indexFile, content: `${renderFrontmatter({ data: indexData })}\n${indexLines.join('\n')}` });

    const date = generatedAt.slice(0, 10);
    const logFile = join(dir, 'log.md');
    const logEntry = `## ${date}\n* **Update**: Rendered ${indexEntries.length} concept(s).\n`;
    const existingLog = existsSync(logFile) ? readFileSync(logFile, 'utf8').trimEnd() : '';
    writeText({
        filePath: logFile,
        content: existingLog ? `${existingLog}\n\n${logEntry}` : `# Change Log\n\n${logEntry}`
    });

    return { dir, concepts: indexEntries.length, written, sha: graphSha({ graph }) };
}

/**
 * Reads an OKF bundle into a graph. Files without a non-empty `type` are
 * skipped, `index.md`/`log.md` are reserved, and a link that escapes the root
 * is ignored. Malformed frontmatter is a warning, not a failed import.
 * @param {{dir: string}} arg0 -
 * @returns {{graph: import('./model.mjs').KnowledgeGraph, concepts: number, warnings: Array<string>}}
 */
export function readOkfBundle({ dir }) {
    const root = resolve(dir);
    const files = markdownFiles({ root });
    /** @type {Array<string>} */
    const warnings = [];
    /** @type {Array<{file: string, id: string, data: OkfFrontmatter, body: string}>} */
    const concepts = [];
    const usedIds = new Set();

    for (const file of files) {
        let parsed;
        try {
            parsed = parseFrontmatter({ text: readFileSync(join(root, file), 'utf8') });
        } catch (error) {
            warnings.push(`${file}: ${/** @type {Error} */ (error).message}`);
            continue;
        }
        const data = /** @type {OkfFrontmatter|null} */ (parsed.data);
        if (!data || typeof data.type !== 'string' || !data.type.trim()) continue;
        const requested = typeof data['x-merci-node-id'] === 'string' ? data['x-merci-node-id'] : null;
        let id = requested && isSafeId({ id: requested }) ? requested : slugId({ value: file.replace(/\.md$/i, '') });
        while (usedIds.has(id)) id = `${id}-2`;
        usedIds.add(id);
        concepts.push({ file, id, data, body: parsed.body });
    }

    const conceptByFile = new Map(concepts.map((concept) => [concept.file, concept]));
    const conceptByBundlePath = new Map(concepts.map((concept) => [`/${concept.file}`, concept]));
    const indexFile = join(root, 'index.md');
    /** @type {Record<string, unknown>} */
    let index = {};
    if (existsSync(indexFile)) {
        try {
            index = parseFrontmatter({ text: readFileSync(indexFile, 'utf8') }).data ?? {};
        } catch (error) {
            warnings.push(`index.md: ${/** @type {Error} */ (error).message}`);
        }
    }
    /** @type {import('./model.mjs').KnowledgeProfile} */
    let vocabulary = GENERIC_PROFILE;
    if (index['x-merci-profile'] && typeof index['x-merci-profile'] === 'object') {
        try {
            vocabulary = resolveProfile({ profile: index['x-merci-profile'] });
        } catch (error) {
            warnings.push(`index.md: x-merci-profile is ignored: ${/** @type {Error} */ (error).message}`);
        }
    }
    const kinds = new Set(vocabulary.kinds);
    /** @type {any[]} */
    const sources = [];
    const sourceByResource = new Map();
    /** @type {any[]} */
    const nodes = [];
    /** @type {Array<Partial<import('./model.mjs').KnowledgeEdge> & {from: string, to: string, rel: string}>} */
    const rawEdges = [];

    for (const concept of concepts) {
        const data = concept.data;
        const type = data.type.trim();
        const merciKind = typeof data['x-merci-kind'] === 'string' ? data['x-merci-kind'].trim() : '';
        const kindCandidate = type.toLowerCase().replace(/\s+/g, '-');
        const kind = (merciKind && kinds.has(merciKind))
            ? merciKind
            : (kinds.has(kindCandidate) ? kindCandidate : 'concept');
        const sourceEntries = asList(data.sources).filter((entry) => entry && typeof entry === 'object' && typeof (/** @type {any} */ (entry).resource) === 'string');
        /** @type {string|null} */
        let sourceId = null;
        /** @type {{start?: number, end?: number, sha?: string}|null} */
        let sourceSpan = null;
        for (const entry of sourceEntries) {
            const resource = String(/** @type {any} */ (entry).resource);
            const supplied = typeof /** @type {any} */ (entry).id === 'string' ? String(/** @type {any} */ (entry).id) : null;
            const key = supplied ?? resource;
            let record = sourceByResource.get(key);
            if (!record) {
                record = {
                    id: supplied ?? `S${sources.length + 1}`,
                    resource,
                    ...(/^[a-z][a-z0-9+.-]*:/i.test(resource) ? {} : { path: resource, chars: 0 }),
                    name: typeof /** @type {any} */ (entry).title === 'string' ? /** @type {any} */ (entry).title : basename(resource)
                };
                sourceByResource.set(key, record);
                sources.push(record);
            }
            if (sourceId === null) {
                sourceId = record.id;
                const start = /** @type {any} */ (entry)['x-merci-source-start'];
                const end = /** @type {any} */ (entry)['x-merci-source-end'];
                const sha = /** @type {any} */ (entry)['x-merci-slice-sha'];
                if (Number.isFinite(start) && Number.isFinite(end)) {
                    sourceSpan = { start, end, ...(typeof sha === 'string' ? { sha } : {}) };
                }
            }
        }
        const rawStatus = typeof data.status === 'string' ? data.status : undefined;
        const status = rawStatus && OKF_STATUSES.includes(rawStatus) ? rawStatus : (rawStatus ? 'draft' : undefined);
        if (rawStatus && !OKF_STATUSES.includes(rawStatus)) warnings.push(`${concept.file}: unknown status '${rawStatus}' is read as draft.`);
        const verified = asList(data.verified).filter((event) => typeof event?.by === 'string' && typeof event?.at === 'string');
        const relationMatch = concept.body.match(/(?:^|\n)## Relations(?:\n|$)/);
        let prose = relationMatch && relationMatch.index !== undefined ? concept.body.slice(0, relationMatch.index) : concept.body;
        /** @type {Array<string>} */
        const boundaries = [];
        const boundaryMatch = prose.match(/(?:^|\n)## Boundaries(?:\n|$)/);
        if (boundaryMatch && boundaryMatch.index !== undefined) {
            const afterHeading = boundaryMatch.index + boundaryMatch[0].length;
            const nextHeading = prose.slice(afterHeading).search(/\n## /);
            const block = nextHeading >= 0 ? prose.slice(afterHeading, afterHeading + nextHeading) : prose.slice(afterHeading);
            for (const line of block.split('\n')) {
                const bullet = line.match(/^\s*[-*]\s+(.+)$/);
                if (bullet && bullet[1].trim()) boundaries.push(bullet[1].trim());
            }
            const suffix = nextHeading >= 0 ? prose.slice(afterHeading + nextHeading) : '';
            prose = prose.slice(0, boundaryMatch.index) + suffix;
        }
        const text = prose.replace(/^\s*#\s+.*(?:\n+|$)/, '').trim();
        const derivedFrom = Array.isArray(data['x-merci-derived-from'])
            ? data['x-merci-derived-from'].filter((value) => typeof value === 'string')
            : [];
        const origin = data['x-merci-origin'] === 'mechanical' || data['x-merci-origin'] === 'computed' || data['x-merci-origin'] === 'authored'
            ? data['x-merci-origin']
            : undefined;
        const derived = typeof data['x-merci-derived'] === 'boolean' ? data['x-merci-derived'] : undefined;
        const extras = Object.fromEntries(Object.entries(data).filter(([key]) => !KNOWN_OKF_KEYS.has(key)));
        /** @type {any} */
        const node = {
            id: concept.id,
            kind,
            okfType: type,
            ...(Object.keys(extras).length > 0 ? { okfExtras: extras } : {}),
            label: typeof data.title === 'string' && data.title.trim() ? data.title : concept.id,
            ...(typeof data.description === 'string' && data.description.trim() ? { description: data.description.trim() } : {}),
            ...(text ? { text } : {}),
            ...(boundaries.length > 0 ? { boundaries } : {}),
            ...(Array.isArray(data.tags) ? { tags: data.tags.filter((tag) => typeof tag === 'string') } : (typeof data.tags === 'string' ? { tags: [data.tags] } : {})),
            ...(sourceId ? { source: { sourceId, ...(sourceSpan ?? {}) } } : {}),
            ...(origin ? { origin } : {}),
            ...(derived !== undefined ? { derived } : {}),
            ...(data['x-merci-fields'] && typeof data['x-merci-fields'] === 'object' && !Array.isArray(data['x-merci-fields']) ? { fields: data['x-merci-fields'] } : {}),
            ...(derivedFrom.length > 0 ? { derived: true, derivedFrom } : {}),
            ...(!sourceId && derivedFrom.length === 0 && derived !== false ? { derived: true, derivedFrom: [] } : {}),
            ...(status ? { status } : {}),
            ...(rawStatus && !OKF_STATUSES.includes(rawStatus) ? { okfStatus: rawStatus } : {}),
            ...(typeof data.stale_after === 'string' ? { staleAfter: data.stale_after } : {}),
            ...(typeof data.superseded_by === 'string' ? { supersededBy: data.superseded_by } : {}),
            ...(typeof data['x-merci-valid-from'] === 'string' ? { validFrom: data['x-merci-valid-from'] } : {}),
            ...(typeof data['x-merci-valid-to'] === 'string' ? { validTo: data['x-merci-valid-to'] } : {}),
            ...(verified.length > 0 ? { verified } : {}),
            ...(typeof data.generated?.by === 'string' ? { generatedBy: data.generated.by } : {}),
            ...(typeof data.generated?.at === 'string' ? { generatedAt: data.generated.at } : {}),
            confidence: 'medium'
        };
        nodes.push(node);

        for (const link of markdownLinks({ body: concept.body })) {
            const targetPath = resolveBundleTarget({ root, from: concept.file, target: link.target });
            if (!targetPath) continue;
            const target = conceptByFile.get(targetPath) ?? conceptByBundlePath.get(`/${targetPath}`);
            if (!target || target.id === concept.id) continue;
            const note = link.note ?? (link.text.trim() || undefined);
            const rel = link.rel && (vocabulary.relations.includes(link.rel) || link.rel.startsWith('x-')) ? link.rel : 'references';
            /** @type {string|undefined} */
            let condition;
            if (link.conditionTarget) {
                const condPath = resolveBundleTarget({ root, from: concept.file, target: link.conditionTarget });
                const condTarget = condPath ? (conceptByFile.get(condPath) ?? conceptByBundlePath.get(`/${condPath}`)) : null;
                if (condTarget) condition = condTarget.id;
            }
            rawEdges.push({
                from: concept.id,
                to: target.id,
                rel,
                ...(link.polarity === 'negative' ? { polarity: /** @type {'negative'} */ ('negative') } : {}),
                ...(condition ? { condition } : {}),
                note,
                origin: 'authored',
                confidence: 'medium'
            });
        }
    }
    const edges = mergeEdges({ incoming: rawEdges });

    const graph = {
        schema: 'merci.knowledge/v1',
        version: 1,
        tool: 'okf',
        title: typeof index.title === 'string' ? index.title : 'OKF bundle',
        profile: vocabulary.name,
        ...(vocabulary === GENERIC_PROFILE ? {} : { profileDefinition: profileDefinitionOf({ profile: vocabulary }) }),
        okf: {
            version: typeof index.okf_version === 'string' ? index.okf_version : OKF_VERSION,
            ...(typeof index.description === 'string' ? { description: index.description } : {}),
            ...(typeof index.license === 'string' ? { license: index.license } : {})
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        sources,
        nodes,
        edges
    };
    return { graph, concepts: nodes.length, warnings };
}

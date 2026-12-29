// @ts-check
/**
 * @file Documents in, nothing lost — tolerant intake and a word-for-word audit.
 * @version 0.32.0
 *
 * @description
 * Two promises about data nobody has looked at yet:
 *
 *   intake   one file that cannot be read does not stop the others. It stays in
 *            the graph as a document that says so, and a folder means every file
 *            in it;
 *   audit    whatever a parser did, every word and number of a source is counted
 *            against the nodes of its document. What no node holds is kept on the
 *            document node, line by line.
 *
 * The audit reads the raw source with its own small scanner, not with the parser
 * it checks, so a parser that drops something cannot hide it.
 */

import { readFileSync, readdirSync, realpathSync, statSync, existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ConfigurationError } from '../../core/errors.mjs';
import { decodeEntities, leavesOf, parseSource } from './inspect.mjs';
import { normalizeText } from './model.mjs';

/** @typedef {import('./model.mjs').KnowledgeNode} KnowledgeNode */
/** @typedef {import('./model.mjs').KnowledgeGraph} KnowledgeGraph */

/**
 * A document as text. `unread` says why it has none; `note` says what a reader
 * should know about how it was read.
 * @typedef {{id: string, path: string, name: string, text: string, unread?: string, note?: string}} DocumentSource
 */

// ─── Intake ─────────────────────────────────────────────────────────────────

const NEEDS_EXTRACTION = 'needs extraction first (ingestDocument, or pdftotext/textutil); knowledge reads text files only';

/** Letters that only Central European text puts at these bytes, and only Western text at those. */
const CENTRAL = new Set([0x8a, 0x8d, 0x8e, 0x9a, 0x9c, 0x9d, 0x9e, 0x9f, 0xa3, 0xa5, 0xb3, 0xb9, 0xbe, 0xbf, 0xec, 0xf8, 0xf9]);
const WESTERN = new Set([0xe0, 0xe3, 0xe5, 0xe6, 0xea, 0xf1, 0xf5]);

/**
 * Bytes as text. UTF-8 and UTF-16 are recognised; anything else is an older
 * one-byte encoding, whose accents have to be guessed — so that is said.
 * @param {{bytes: Uint8Array, encoding?: string|null}} arg0
 * @returns {{text: string, unread?: string, note?: string}}
 */
export function decodeText({ bytes, encoding = null }) {
    const starts = (/** @type {Array<number>} */ head) => head.every((byte, index) => bytes[index] === byte);
    if (starts([0x25, 0x50, 0x44, 0x46, 0x2d]) || starts([0x50, 0x4b, 0x03, 0x04]) || starts([0xd0, 0xcf, 0x11, 0xe0])) return { text: '', unread: NEEDS_EXTRACTION };
    const read = (/** @type {string} */ label) => new TextDecoder(label).decode(bytes);
    if (encoding) return { text: read(encoding) };
    if (starts([0xff, 0xfe])) return { text: read('utf-16le') };
    if (starts([0xfe, 0xff])) return { text: read('utf-16be') };
    const head = bytes.subarray(0, 4_096);
    const zeros = [0, 1].map((side) => head.filter((byte, index) => byte === 0 && index % 2 === side).length);
    // Text in a Latin script has every other byte zero in UTF-16, on one side only.
    if (zeros[0] + zeros[1] > 0) {
        if (Math.min(...zeros) === 0 && Math.max(...zeros) >= head.length / 4 && head.length >= 8) return { text: read(zeros[1] > 0 ? 'utf-16le' : 'utf-16be'), note: 'read as UTF-16 without a byte order mark' };
        return { text: '', unread: `is binary; ${NEEDS_EXTRACTION}` };
    }
    try {
        return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
    } catch { /* not UTF-8 */ }
    let balance = 0;
    for (const byte of bytes) balance += Number(CENTRAL.has(byte)) - Number(WESTERN.has(byte));
    const guess = balance > 0 ? 'windows-1250' : 'windows-1252';
    return { text: read(guess), note: `is not UTF-8 and was read as ${guess}; check the accents, or pass \`encoding\`` };
}

/** Every file under a folder, in a stable order. Names that start with a dot are
 * the system's, not the owner's. @param {{path: string}} arg0 @returns {Array<string>} */
function filesUnder({ path }) {
    /** @type {Array<string>} */
    const files = [];
    const visited = new Set();
    const walk = (/** @type {string} */ folder) => {
        const real = realpathSync(folder);
        if (visited.has(real)) return;
        visited.add(real);
        for (const name of readdirSync(folder).sort()) {
            if (name.startsWith('.')) continue;
            const full = join(folder, name);
            if (existsSync(full) && statSync(full).isDirectory()) walk(full);
            else files.push(full);
        }
    };
    walk(path);
    return files;
}

/**
 * Reads files and folders. A file that has no text to offer comes back with
 * `unread` instead of ending the batch; only when nothing at all is readable is
 * that an error.
 * @param {{paths: ReadonlyArray<string>, encoding?: string|null, tolerant?: boolean}} arg0 -
 *   `tolerant` also returns when no document is readable, for a caller that can extract text itself.
 * @returns {Array<DocumentSource>}
 */
export function readDocuments({ paths, encoding = null, tolerant = false }) {
    const listed = new Set(paths);
    const files = paths.flatMap((path) => {
        if (!existsSync(path)) throw new Error(`Corpus source not found: ${path}`);
        return statSync(path).isDirectory() ? filesUnder({ path }).filter((file) => !listed.has(file)) : [path];
    });
    const sources = files.map((path, index) => {
        const source = { id: `S${index + 1}`, path, name: basename(path) };
        try {
            // A text cannot be a `.docx`, whatever its first bytes say.
            if (/\.(?:pdf|docx?)$/i.test(path)) return { ...source, text: '', unread: NEEDS_EXTRACTION };
            return { ...source, ...decodeText({ bytes: readFileSync(path), encoding }) };
        } catch (error) {
            return { ...source, text: '', unread: `could not be read (${/** @type {NodeJS.ErrnoException} */ (error).code ?? 'unknown error'})` };
        }
    });
    if (!tolerant) assertReadable({ sources });
    return sources;
}

/** @param {{sources: ReadonlyArray<DocumentSource>}} arg0 @returns {void} */
function assertReadable({ sources }) {
    if (sources.length === 0 || sources.some((source) => source.unread === undefined)) return;
    throw new ConfigurationError({ message: `No document could be read: ${sources.slice(0, 5).map((source) => `'${source.name}' ${source.unread}`).join('; ')}.`, options: { option: 'paths' } });
}

/**
 * Lets the caller turn unreadable documents into text, e.g. with
 * `ingestDocument`. A document it cannot help with stays unread, with the reason.
 * @param {{sources: ReadonlyArray<DocumentSource>, extract: (arg0: {path: string, name: string}) => Promise<string>}} arg0
 * @returns {Promise<Array<DocumentSource>>}
 */
export async function extractUnread({ sources, extract }) {
    /** @type {Array<DocumentSource>} */
    const out = [];
    for (const source of sources) {
        if (source.unread === undefined) { out.push(source); continue; }
        try {
            const text = await extract({ path: source.path, name: source.name });
            if (typeof text !== 'string' || !text.trim()) throw new Error('it returned no text');
            const { unread: _unread, ...rest } = source;
            out.push({ ...rest, text, note: 'its text was extracted, not read; check it against the original' });
        } catch (error) {
            out.push({ ...source, unread: `${source.unread}; extraction failed: ${/** @type {Error} */ (error).message}` });
        }
    }
    assertReadable({ sources: out });
    return out;
}

// ─── Audit ──────────────────────────────────────────────────────────────────

/** Words and numbers, spelled one way: `1.50` in a file is `1.5` once parsed.
 * @param {{value: unknown}} arg0 @returns {Array<string>} */
function wordsOf({ value }) {
    return (String(value).normalize('NFC').match(/\d+(?:\.\d+)?|[\p{L}\p{M}]+/gu) ?? [])
        .map((word) => (/^\d/.test(word) ? (word.length <= 15 ? String(Number(word)) : word) : word.toLowerCase()));
}

/** One piece of a source. A `name` only has to exist somewhere, however often the format repeats it.
 * @typedef {{line: number, text: string, name?: boolean}} Unit */

/** @param {{text: string}} arg0 @returns {(offset: number) => number} */
function lineCounter({ text }) {
    let line = 1;
    let at = 0;
    return (offset) => {
        for (; at < offset; at++) if (text.charCodeAt(at) === 10) line++;
        return line;
    };
}

/** The strings and numbers of JSON text, read without building anything.
 * @param {{text: string, line?: number}} arg0 @returns {Array<Unit>} */
function literalsOf({ text, line = 1 }) {
    const lineAt = lineCounter({ text });
    return [...text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\b(?:true|false)\b/g)].map((match) => {
        const [raw, string, colon] = match;
        const number = string === undefined && /\d/.test(raw) ? Number(raw) : NaN;
        return { line: lineAt(match.index) + line - 1, text: string !== undefined ? String(JSON.parse(string.replace(/[\u0000-\u001f]/g, ' '))) : Number.isSafeInteger(number) || (Number.isFinite(number) && !Number.isInteger(number)) ? String(number) : raw, ...(colon ? { name: true } : {}) };
    });
}

/** Attributes of an HTML element a reader gets to see or follow. */
const VISIBLE = new Set(['alt', 'title', 'content', 'value', 'placeholder', 'aria-label', 'href', 'src', 'label', 'summary']);

/** The text, attribute values and comments of markup.
 * @param {{text: string, html: boolean}} arg0 @returns {Array<Unit>} */
function markupOf({ text, html }) {
    const lineAt = lineCounter({ text });
    /** @type {Array<Unit>} */
    const units = [];
    const add = (/** @type {{at: number, value: string}} */ { at, value }) => {
        const clean = decodeEntities({ text: value.replace(/&nbsp;/gi, ' ') }).replace(/\s+/g, ' ').trim();
        if (clean) units.push({ line: lineAt(at), text: clean });
    };
    const token = /<!--([\s\S]*?)-->|<!\[CDATA\[([\s\S]*?)\]\]>|<(script|style)\b([^>]*)>([\s\S]*?)<\/\3\s*>|<[!?][^>]*>|<\/?[A-Za-z][^\s>/]*((?:"[^"]*"|'[^']*'|[^>"'])*)>|([^<]+|<)/gi;
    for (const match of text.matchAll(token)) {
        const [, comment, cdata, code, codeAttributes, codeText, attributes, plain] = match;
        // Code draws the page; data written into it is content.
        if (html && code !== undefined) { if (/json/i.test(codeAttributes)) add({ at: match.index, value: codeText }); continue; }
        add({ at: match.index, value: comment ?? cdata ?? codeText ?? plain ?? '' });
        for (const [, name, double, single, bare] of (attributes ?? codeAttributes ?? '').matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
            if (html ? VISIBLE.has(name.toLowerCase()) : !/^xmlns(?::|$)/.test(name)) add({ at: match.index, value: double ?? single ?? bare });
        }
    }
    return units;
}

/** @param {{text: string}} arg0 @returns {Array<Unit>} */
const linesOf = ({ text }) => text.split('\n').flatMap((line, index) => (line.trim() ? [{ line: index + 1, text: line.trim() }] : []));

/** @param {{source: {text: string, name: string, id: string, path?: string|null}, structured: boolean}} arg0 @returns {Array<Unit>} */
function unitsOf({ source, structured }) {
    const text = normalizeText({ text: source.text });
    if (!structured) return linesOf({ text });
    const { format, lines } = parseSource({ source });
    if (format === 'json') return literalsOf({ text });
    if (format === 'xml' || format === 'html') return markupOf({ text, html: format === 'html' });
    if (format === 'jsonl') {
        const good = new Set(lines);
        return linesOf({ text }).flatMap((unit) => (good.has(unit.line) ? literalsOf(unit) : [unit]));
    }
    if (format === 'yaml') {
        return linesOf({ text }).flatMap((unit) => {
            const [, name, rest] = unit.text.match(/^(?:-\s+)*((?:"[^"]*"|'[^']*'|[^\s#"'][^:#]*)):(?:\s+(.*)|)$/) ?? [];
            return name === undefined ? [unit] : [{ ...unit, text: name, name: true }, ...(rest ? [{ ...unit, text: rest }] : [])];
        });
    }
    return linesOf({ text });
}

/** Names the log and transcript reader gives columns that have none. */
const GIVEN = /^(?:timestamp|date|time|ip|level|number)(?:_\d+)?$|^(?:message|speaker|text)$/;

/**
 * How often each word occurs in what a document's nodes hold, and which words
 * occur in their names. Copies the builder makes on purpose — a rule taken out
 * of its paragraph, a table row next to its table — are not counted twice.
 * @param {{nodes: ReadonlyArray<KnowledgeNode>, format: string|null}} arg0
 * @returns {{counts: Map<string, number>, names: Set<string>}}
 */
function heldBy({ nodes, format }) {
    /** @type {Map<string, number>} */
    const counts = new Map();
    /** @type {Set<string>} */
    const names = new Set();
    /** @type {Set<string>} */
    const columns = new Set();
    const count = (/** @type {{value: unknown, times?: number}} */ { value, times = 1 }) => { for (const word of wordsOf({ value })) counts.set(word, (counts.get(word) ?? 0) + times); };
    const name = (/** @type {unknown} */ value) => { for (const word of wordsOf({ value })) names.add(word); };
    const values = (/** @type {{value: unknown, times: number}} */ { value, times }) => {
        if (value === null || value === undefined) return;
        if (Array.isArray(value)) for (const entry of value) values({ value: entry, times });
        else if (typeof value === 'object') for (const [key, entry] of Object.entries(value)) { name(key); values({ value: entry, times }); }
        else count({ value, times });
    };
    const prose = format === null || format === 'text' || format === 'html';
    for (const node of nodes) {
        const root = node.source?.anchor === 'document' && !/-p-\d+(?:-\d+)?$/.test(node.id);
        if (prose && !root) {
            if (node.source?.collection !== undefined || /-r\d+(?:-c)?$|-d-/.test(node.id.slice(String(node.source?.sourceId).length))) continue;
            count({ value: node.text || node.label });
            continue;
        }
        if (root) count({ value: node.text ?? '' });
        else {
            const times = Number(node.meta?.mentions ?? 1);
            count({ value: node.text ?? '', times });
            name(node.source?.anchor);
            name(node.source?.key);
            for (const entry of /** @type {Array<string>} */ (node.meta?.empty ?? [])) name(entry);
            for (const [column, value] of leavesOf({ fields: node.fields ?? {} })) {
                name(column);
                if (format === 'delimited') columns.add(column);
                else if (format === 'lines' && !GIVEN.test(column)) count({ value: column, times: Array.isArray(value) ? value.length : 1 });
                values({ value, times });
            }
            continue;
        }
        if (!prose) for (const [column, value] of Object.entries(node.fields ?? {})) { name(column); values({ value, times: 1 }); }
        for (const entry of /** @type {Array<string>} */ (node.meta?.empty ?? [])) name(entry);
    }
    // A header names its columns once for all rows.
    for (const column of columns) count({ value: column });
    return { counts, names };
}

/**
 * What a document says that none of its nodes holds.
 * @param {{source: {id: string, name: string, text: string, path?: string|null}, nodes: ReadonlyArray<KnowledgeNode>}} arg0
 * @returns {{words: number, missing: Array<Unit>}}
 */
function missingFrom({ source, nodes }) {
    const structured = nodes.some((node) => node.source?.collection !== undefined || (node.source?.anchor === 'document' && (node.tags?.length ?? 0) > 0));
    const parsed = structured ? parseSource({ source }) : null;
    const { counts, names } = heldBy({ nodes, format: parsed?.format ?? null });
    /** @type {Map<string, number>} */
    const owed = new Map();
    let words = 0;
    const units = unitsOf({ source, structured }).map((unit) => ({ ...unit, words: wordsOf({ value: unit.text }) }));
    for (const unit of units) {
        words += unit.words.length;
        if (!unit.name) for (const word of unit.words) owed.set(word, (owed.get(word) ?? 0) + 1);
    }
    for (const [word, times] of owed) {
        const left = times - (counts.get(word) ?? 0);
        if (left > 0) owed.set(word, left); else owed.delete(word);
    }
    const missing = new Set(units.filter((unit) => unit.name && unit.words.some((word) => !names.has(word) && !counts.has(word))));
    // A piece that is missing whole explains the most; then whatever is left to explain.
    for (const whole of [true, false]) {
        for (const unit of owed.size > 0 ? units : []) {
            if (unit.name || missing.has(unit) || unit.words.length === 0 || !(whole ? unit.words.every((word) => owed.has(word)) : unit.words.some((word) => owed.has(word)))) continue;
            missing.add(unit);
            for (const word of unit.words) {
                const left = (owed.get(word) ?? 0) - 1;
                if (left > 0) owed.set(word, left); else owed.delete(word);
            }
        }
    }
    return { words, missing: units.filter((unit) => missing.has(unit)).map(({ line, text }) => ({ line, text })) };
}

/** @param {{graph: KnowledgeGraph}} arg0 @returns {Map<string, Array<KnowledgeNode>>} */
function nodesByDocument({ graph }) {
    /** @type {Map<string, Array<KnowledgeNode>>} */
    const documents = new Map();
    for (const node of graph.nodes) {
        const id = String(node.source?.sourceId ?? '');
        const list = documents.get(id);
        if (list) list.push(node);
        else documents.set(id, [node]);
    }
    return documents;
}

/**
 * Checks a graph against the sources it was built from, word for word.
 * `complete` means every word and number of the document is in its nodes.
 * @param {{graph: KnowledgeGraph, sources: ReadonlyArray<{id: string, name: string, text: string, path?: string|null, unread?: string}>}} arg0
 * @returns {{complete: boolean, documents: Array<{id: string, name: string, status: 'complete'|'partial'|'unread', words: number, missing: Array<{line: number, text: string}>, reason?: string}>}}
 */
export function auditDocuments({ graph, sources }) {
    const nodes = nodesByDocument({ graph });
    const documents = sources.map((source) => {
        const { id, name } = source;
        if (source.unread !== undefined) return { id, name, status: /** @type {const} */ ('unread'), words: 0, missing: [], reason: source.unread };
        const { words, missing } = missingFrom({ source, nodes: nodes.get(id) ?? [] });
        return { id, name, status: /** @type {'complete'|'partial'} */ (missing.length === 0 ? 'complete' : 'partial'), words, missing };
    });
    return { complete: documents.every((document) => document.status === 'complete'), documents };
}

/**
 * Keeps on each document node what no other node of the document holds, and says
 * on it when the document could not be read.
 * @param {{graph: KnowledgeGraph, sources: ReadonlyArray<{id: string, name: string, text: string, path?: string|null, unread?: string, note?: string}>}} arg0
 * @returns {KnowledgeGraph} the same graph
 */
export function keepRemainder({ graph, sources }) {
    const documents = nodesByDocument({ graph });
    for (const source of sources) {
        const nodes = documents.get(source.id) ?? [];
        const root = nodes.find((node) => node.source?.anchor === 'document' && !node.text);
        if (!root) continue;
        const about = source.unread ?? source.note;
        if (about && !root.notices?.some((notice) => notice.includes(about))) root.notices = [...(root.notices ?? []), `'${source.name}' ${about}.`];
        // A limit somebody set is a decision; the notice about it counts the records.
        if (source.unread !== undefined || root.notices?.some((notice) => notice.includes('MERCI_LIMIT_KNOWLEDGE_SHAPE_MAX_RECORDS'))) continue;
        const { missing } = missingFrom({ source, nodes });
        if (missing.length > 0) root.text = `Outside the structure of this document:\n${missing.map(({ line, text }) => `line ${line}: ${text}`).join('\n')}`;
    }
    return graph;
}

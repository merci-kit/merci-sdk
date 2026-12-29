// @ts-check
/**
 * @file Data inspection — read any source, measure the structure it really has.
 * @version 0.32.0
 *
 * @description
 * The first half of "look at the data, then decide the shape". Nothing here
 * knows what the data is about: a format is recognised by *parsing* it (a file
 * name only breaks ties), and the result is a measured `StructureReport` —
 * which collections exist, which fields they carry, which fields identify a
 * record, which values point at another collection, and which field splits a
 * mixed collection into variants. `shape.mjs` turns that report into kinds,
 * relations and a decomposition plan.
 *
 * Deterministic and model-free: the same bytes always give the same report.
 */

import { basename, extname } from 'node:path';
import { ConfigurationError } from '../../core/errors.mjs';
import { LIMITS } from '../../core/limit-config.mjs';
import { parseYamlValue } from '../../support/yaml-mapping.mjs';
import { markdownFromHtml } from '../webscrape/engines.mjs';
import { headingList, paragraphList } from './build.mjs';
import { KNOWLEDGE_SCHEMA, normalizeText } from './model.mjs';
import { profileSources } from './profile.mjs';

/** @typedef {'json'|'jsonl'|'yaml'|'delimited'|'xml'|'html'|'lines'|'text'} SourceFormat */
/** `unread` says why a document has no text to inspect.
 * @typedef {{id: string, name: string, text: string, path?: string|null, unread?: string, note?: string}} InspectableSource */
/** @typedef {Record<string, unknown>} PlainRecord */

/**
 * One source after its format was recognised. `value` is set for structured
 * formats, `text` for prose.
 * @typedef {Object} ParsedSource
 * @property {SourceFormat} format
 * @property {string} why
 * @property {unknown} [value]
 * @property {Array<number>} [lines] - 1-based source line of each top-level record
 * @property {string} [text]
 * @property {import('./build.mjs').HeadingStyle} [headingStyle]
 * @property {string} [warning]
 */

/**
 * One record of a collection, with the place it came from.
 * @typedef {Object} RecordRef
 * @property {string} collection
 * @property {string} sourceId
 * @property {PlainRecord} fields
 * @property {string|null} key - the mapping key, when the collection is a dictionary
 * @property {string} pointer
 * @property {number|null} line
 * @property {number|null} offset - text offset of the table row's block, for prose sources
 * @property {RecordRef|null} parent
 * @property {string|null} entity - the parent field that embeds this record as an entity
 * @property {Array<string>} empty - fields the source lists without a value
 */

/** @typedef {{id: string, segments: Array<string>, format: SourceFormat, embedded: boolean, records: Array<RecordRef>}} RecordCollection */

/**
 * @typedef {Object} FieldReport
 * @property {number} present
 * @property {number} presence - share of records carrying the field, 0..1
 * @property {number} distinct
 * @property {Record<string, number>} types
 * @property {number} averageLength
 * @property {number} maxLength
 * @property {boolean} identifies - one value per record inside each document, give or take `KEY_SLACK`
 * @property {boolean} code - the values are built like identifiers, whatever the field is called
 * @property {number} letters - share of letters in the values, 0..1: a name has them, a phone number does not
 * @property {Array<string>} samples - distinct values spread over the data, not its first few
 */

/** @typedef {{field: string, values: Record<string, number>, explains: Array<string>}} PartitionReport */
/** @typedef {{id: string, segments: Array<string>, sources: Array<string>, format: SourceFormat, embedded: boolean, parent: string|null, entity: string|null, keyed: boolean, count: number, fields: Record<string, FieldReport>, partition: PartitionReport|null, returns: Array<ReturnReport>}} CollectionReport */
/** An identifier that several documents use. `same`: their records match, so it is one thing seen more than once.
 * `forward`: the documents in the order a date field of those records moves, when all of them agree on one.
 * @typedef {{key: string, same: boolean, forward: {field: string, sources: Array<string>}|null}} ReturnReport */
/** @typedef {{from: string, field: string, to: string, key: string, inclusion: number, values: number, named: boolean, numeric: boolean, many: boolean}} LinkReport */
/** @typedef {{id: string, name: string, format: SourceFormat, structured: boolean, why: string, chars: number, headingStyle?: string, warning?: string}} SourceReport */

/**
 * What the data contains, as measurements. Plain JSON: it can be stored, diffed
 * or shown to a reviewer or a model.
 * @typedef {Object} StructureReport
 * @property {string} schema
 * @property {Array<SourceReport>} sources
 * @property {Array<CollectionReport>} collections
 * @property {Array<LinkReport>} links
 * @property {OutlineReport} outline
 * @property {import('./profile.mjs').DataProfile} text - prose signals of the text sources
 */

/** @typedef {{families: Array<{level: number, word: string, support: number, via: 'prefix'|'siblings', parent?: string}>, labels: Array<{label: string, support: number}>}} OutlineReport */

/** The dictionary key of a record, addressed like a field. */
export const MAPPING_KEY = '@key';

const ID_FIELD = /^_?(?:id|uuid|guid|uid|key)$/i;
/**
 * Share of records an identifier may be missing or repeated on. The larger an
 * export, the surer it holds a bad row, and one must not cost a collection its
 * identity and every link to it. Below 100 records the rule stays exact.
 */
const KEY_SLACK = 0.01;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** A field may be called `constructor`; an object may not be asked for it. The
 * data stays, under a name that means nothing to the language.
 * @param {{name: string}} arg0 */
const safeName = ({ name }) => (FORBIDDEN_KEYS.has(name) ? `${name.replace(/_/g, '')}_` : name);

/** @param {unknown} value @returns {value is PlainRecord} */
export function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value */
const isBlank = (value) => value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0);

/** @param {unknown} value */
const isRecordList = (value) => Array.isArray(value) && value.length > 0 && value.every(isRecord);

/**
 * A mapping whose values are records of one shape is a collection keyed by its
 * property names, not one record with odd fields.
 * @param {unknown} value
 * @returns {boolean}
 */
function isDictionary(value) {
    if (!isRecord(value)) return false;
    const entries = Object.values(value);
    if (entries.length < 3 || !entries.every(isRecord)) return false;
    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const entry of entries) for (const name of Object.keys(/** @type {PlainRecord} */ (entry))) counts.set(name, (counts.get(name) ?? 0) + 1);
    if (counts.size === 0) return false;
    const coverage = [...counts.values()].reduce((sum, count) => sum + count, 0) / (counts.size * entries.length);
    // One field on every entry is a shared shape; in a long mapping that alone is
    // proof, however many optional fields the entries differ by.
    return Math.max(...counts.values()) === entries.length && (coverage >= 0.5 || entries.length >= 5);
}

/** @param {unknown} value */
const isEntity = (value) => isRecord(value) && Object.keys(value).length > 1
    && Object.entries(value).some(([name, entry]) => ID_FIELD.test(name) && (typeof entry === 'string' || typeof entry === 'number'));

/** @param {{value: unknown, depth?: number}} arg0 @returns {boolean} */
function holdsRecords({ value, depth = 0 }) {
    if (depth > LIMITS.knowledge_shape_max_depth || !isRecord(value)) return false;
    return Object.values(value).some((entry) => isRecordList(entry) || isDictionary(entry) || isEntity(entry) || holdsRecords({ value: entry, depth: depth + 1 }));
}

// ─── Format recognition ─────────────────────────────────────────────────────

/** @typedef {{text: string, trimmed: string, extension: string}} FormatInput */

/** @param {{text: string}} arg0 @returns {unknown} */
function readJson({ text }) {
    if (!/\d{16}/.test(text)) return JSON.parse(text);
    // A 64-bit id does not survive a double: keep its digits.
    return JSON.parse(text, /** @type {(key: string, value: unknown) => unknown} */ ((/** @type {string} */ _key, /** @type {unknown} */ value, /** @type {{source?: string}|undefined} */ context) =>
        (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value) && context?.source ? context.source : value)));
}

/**
 * One JSON document, or one object per line. A line that does not parse — a cut
 * tail, a stray message — costs that line, not the file, as long as most lines
 * are records; it is named in the warning.
 * @param {FormatInput} arg0 @returns {ParsedSource|null}
 */
function parseJson({ text, trimmed, extension }) {
    const declared = extension === '.jsonl' || extension === '.ndjson';
    const opens = /^[[{]/.test(trimmed);
    if (!opens && !declared && !/\n[ \t]*\{/.test(text)) return null;
    if (opens) {
        try {
            return { format: 'json', why: 'the whole text parses as JSON', value: readJson({ text: trimmed }) };
        } catch { /* not one document; it may still be one per line */ }
    }
    /** @type {Array<unknown>} */
    const value = [];
    /** @type {Array<number>} */
    const lines = [];
    /** @type {Array<number>} */
    const bad = [];
    const all = text.split('\n');
    const filled = all.filter((line) => line.trim()).length;
    // Undeclared, half is not enough: the text may as well be about JSON.
    const most = (declared ? filled : filled - 1) / 2;
    for (const [index, line] of all.entries()) {
        if (!line.trim()) continue;
        /** @type {unknown} */
        let entry;
        if (/^\s*\{/.test(line)) try { entry = readJson({ text: line }); } catch { /* counted below */ }
        if (isRecord(entry)) { value.push(entry); lines.push(index + 1); }
        else if (bad.push(index + 1) > most) return null;
    }
    if (value.length === 0) return null;
    return {
        format: 'jsonl', why: `${value.length} lines each parse as a JSON object`, value, lines,
        ...(bad.length > 0 ? { warning: `${bad.length} of ${filled} lines are not JSON objects and were kept as text (line ${bad.slice(0, 5).join(', ')}${bad.length > 5 ? ', …' : ''})` } : {})
    };
}

/** @param {{text: string}} arg0 */
export function decodeEntities({ text }) {
    /** @type {Record<string, string>} */
    const named = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
    return text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(lt|gt|quot|apos|amp));/gi, (whole, decimal, hex, name) => {
        if (name) return named[String(name).toLowerCase()];
        const code = decimal ? Number(decimal) : parseInt(hex, 16);
        return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    });
}

/**
 * Well-formed XML as plain values: attributes and children become fields, a
 * repeated child becomes a list. Returns null when the markup does not balance.
 * No DTD is read and no entity is defined, so nothing external is ever loaded.
 * @param {{text: string}} arg0
 * @returns {{value: unknown, root: string}|null}
 */
function readXml({ text }) {
    const token = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>[]*(?:\[[^\]]*\])?\s*>|<\/([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/gy;
    /** @typedef {{name: string, fields: Map<string, Array<unknown>>, text: string}} Element */
    /** @type {Array<Element>} */
    const stack = [{ name: '', fields: new Map(), text: '' }];
    const add = (/** @type {{to: Element, name: string, value: unknown}} */ { to, name, value }) => {
        const local = safeName({ name: name.replace(/^.*:/, '') });
        to.fields.set(local, [...(to.fields.get(local) ?? []), value]);
    };
    const close = () => {
        const element = /** @type {Element} */ (stack.pop());
        const own = element.text.trim();
        /** @type {unknown} */
        let value = own;
        if (element.fields.size > 0) {
            const entries = [...element.fields].map(([name, list]) => /** @type {[string, unknown]} */ ([name, list.length === 1 ? list[0] : list]));
            value = Object.fromEntries(own ? [...entries, ['text', own]] : entries);
        }
        add({ to: stack[stack.length - 1], name: element.name, value });
    };
    let at = 0;
    while (at < text.length) {
        token.lastIndex = at;
        const match = token.exec(text);
        if (!match) return null;
        at = token.lastIndex;
        const [, cdata, end, start, attributes, selfClosing, chars] = match;
        const top = stack[stack.length - 1];
        if (cdata !== undefined) top.text += cdata;
        else if (chars !== undefined) top.text += decodeEntities({ text: chars });
        else if (end !== undefined) {
            if (stack.length < 2 || top.name !== end) return null;
            close();
        } else if (start !== undefined) {
            /** @type {Element} */
            const element = { name: start, fields: new Map(), text: '' };
            for (const [, name, double, single] of (attributes ?? '').matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
                if (!/^xmlns(?::|$)/.test(name)) add({ to: element, name, value: decodeEntities({ text: double ?? single ?? '' }) });
            }
            stack.push(element);
            if (selfClosing) close();
        }
    }
    const roots = [...stack[0].fields];
    if (stack.length !== 1 || roots.length !== 1 || roots[0][1].length !== 1) return null;
    return { root: roots[0][0], value: roots[0][1][0] };
}

/** HTML tables carry records; the shared converter drops them, so they become pipe tables first.
 * @param {{html: string}} arg0 */
function pipeTables({ html }) {
    return html.replace(/<table[\s\S]*?<\/table>/gi, (table) => {
        const rows = [...table.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)]
            .map(([, row]) => [...row.matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map(([, cell]) => cell.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').replace(/\|/g, '/').trim()))
            .filter((cells) => cells.length > 0)
            .map((cells) => `| ${cells.join(' | ')} |`);
        if (rows.length === 0) return ' ';
        rows.splice(1, 0, rows[0].replace(/[^|]+/g, ' --- '));
        return `<div>\n${rows.join('\n')}\n</div>\n`;
    });
}

/** @param {FormatInput} arg0 @returns {ParsedSource|null} */
function parseMarkup({ trimmed }) {
    if (!trimmed.startsWith('<')) return null;
    if (/^(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<(?:!doctype\s+html|html|head|body)\b/i.test(trimmed)) {
        const body = trimmed.replace(/<head[\s\S]*?<\/head>/i, ' ');
        return { format: 'html', why: 'an HTML document', text: markdownFromHtml({ html: pipeTables({ html: body }) }), headingStyle: 'atx' };
    }
    const xml = readXml({ text: trimmed });
    return xml && isRecord(xml.value) ? { format: 'xml', why: `well-formed XML under <${xml.root}>`, value: xml.value } : null;
}

/** @param {FormatInput} arg0 @returns {ParsedSource|null} */
function parseYaml({ text, extension }) {
    const declared = extension === '.yaml' || extension === '.yml';
    if (!declared) {
        // Undeclared YAML must look like nothing else: every line is a key, an
        // item, a comment or an indented continuation.
        const lines = text.split('\n').filter((line) => line.trim());
        if (lines.length < 3 || /^#{1,6}\s/m.test(text)) return null;
        if (!lines.every((line) => /^(?:\s|- |-$|---$|[^\s:#"'][^:]{0,60}:(?:\s|$))/.test(line))) return null;
    }
    const documents = text.split(/^---[ \t]*$/m).filter((part) => part.replace(/^\s*#.*$/gm, '').trim());
    /** @type {Array<unknown>} */
    const values = [];
    for (const part of documents) {
        const parsed = parseYamlValue({ text: part });
        if (!parsed.ok) return null;
        values.push(parsed.value);
    }
    const value = values.length === 1 ? values[0] : values;
    if (!isRecord(value) && !Array.isArray(value)) return null;
    if (!declared && !Object.values(value).some((entry) => entry !== null && typeof entry === 'object')) return null;
    return { format: 'yaml', why: `${values.length} YAML document(s)`, value };
}

/**
 * RFC 4180 rows: quoted cells may hold the delimiter, a doubled quote or a newline.
 * @param {{text: string, delimiter: string}} arg0
 * @returns {{rows: Array<Array<string>>, lines: Array<number>}}
 */
function delimitedRows({ text, delimiter }) {
    /** @type {Array<Array<string>>} */
    const rows = [];
    /** @type {Array<number>} */
    const lines = [];
    /** @type {Array<string>} */
    let row = [];
    let cell = '';
    let quoted = false;
    let line = 1;
    let rowLine = 1;
    const endRow = () => {
        row.push(cell);
        cell = '';
        if (row.some((value) => value.trim())) { rows.push(row.map((value) => value.trim())); lines.push(rowLine); }
        row = [];
    };
    for (let index = 0; index < text.length; index++) {
        const char = text[index];
        if (char === '\n') line++;
        if (quoted) {
            if (char !== '"') cell += char;
            else if (text[index + 1] === '"') { cell += '"'; index++; } else quoted = false;
        } else if (char === '"' && cell.trim() === '') { quoted = true; cell = ''; }
        else if (char === delimiter) { row.push(cell); cell = ''; }
        else if (char === '\n') { endRow(); rowLine = line; }
        else cell += char;
    }
    endRow();
    return { rows, lines };
}

/** @param {{cells: Array<string>}} arg0 */
function isHeaderRow({ cells }) {
    return new Set(cells).size === cells.length
        && cells.every((cell) => cell.length > 0 && cell.length <= LIMITS.knowledge_shape_name_chars && !/^[-+]?[\d.,\s%]+$|^\d{4}-\d{2}-\d{2}/.test(cell));
}

/** @param {{header: Array<string>, rows: Array<Array<string>>}} arg0 @returns {Array<PlainRecord>} */
function rowsToRecords({ header, rows }) {
    return rows.map((cells) => Object.fromEntries(cells
        .map((cell, index) => /** @type {[string, string]} */ ([safeName({ name: header[index] ?? `column_${index + 1}` }), cell]))
        .filter(([, cell]) => cell !== '')));
}

/** @param {FormatInput} arg0 @returns {ParsedSource|null} */
function parseDelimited({ text, extension }) {
    const declared = ['.csv', '.tsv', '.psv'].includes(extension);
    const most = LIMITS.knowledge_shape_sample_chars;
    const sample = text.length > most ? text.slice(0, text.lastIndexOf('\n', most) + 1) || text : text;
    /** @type {{delimiter: string, width: number}|null} */
    let best = null;
    for (const delimiter of ['\t', ';', '|', ',']) {
        if (!sample.includes(delimiter)) continue;
        const { rows } = delimitedRows({ text: sample, delimiter });
        const width = rows[0]?.length ?? 0;
        if (width < 2 || rows.length < (declared ? 2 : 3)) continue;
        // A declared table may leave trailing cells out; undeclared, that is prose.
        if (rows.filter((row) => row.length === width || (declared && row.length < width && row.length > 1)).length / rows.length < 0.9) continue;
        // Prose with one comma per line is not a table: an undeclared table must
        // open with a header of short, word-like names.
        if (!declared && !(isHeaderRow({ cells: rows[0] }) && rows[0].every((cell) => cell.length <= 40 && cell.split(/\s+/).length <= 4 && !/[.!?]$/.test(cell)))) continue;
        if (!best || width > best.width) best = { delimiter, width };
    }
    if (!best) return null;
    const { rows, lines } = delimitedRows({ text, delimiter: best.delimiter });
    const named = isHeaderRow({ cells: rows[0] });
    const header = named ? rows[0] : rows[0].map((_cell, index) => `column_${index + 1}`);
    const skip = named ? 1 : 0;
    return {
        format: 'delimited',
        why: `${best.width} columns separated by ${JSON.stringify(best.delimiter)} on ${rows.length} rows${named ? '' : ', no header'}`,
        value: rowsToRecords({ header, rows: rows.slice(skip) }),
        lines: lines.slice(skip)
    };
}

/** Token classes a log or trace line can open with, tested in order. */
const LINE_TOKENS = /** @type {Array<[string, RegExp]>} */ ([
    ['timestamp', /^\[?\d{4}-\d{2}-\d{2}[T_]\d{2}:\d{2}[^\s\]]*\]?:?$/],
    ['date', /^\[?(?:\d{4}[-/.]\d{2}[-/.]\d{2}|\d{1,2}[/.]\d{1,2}[/.]\d{2,4})\]?$/],
    ['time', /^\[?\d{1,2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?\]?$/],
    ['ip', /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/],
    ['level', /^\[?(?:[A-Z]{3,9})\]?:?$/],
    ['number', /^-?\d+(?:\.\d+)?$/]
]);

/** @param {{token: string}} arg0 */
const tokenClass = ({ token }) => LINE_TOKENS.find(([, pattern]) => pattern.test(token))?.[0] ?? null;

/**
 * Lines that repeat one pattern: `key=value` pairs, leading typed columns, or
 * `Name: utterance` turns. The columns are read off the lines, not off a known
 * log format; a line that does not open like the others continues the previous one.
 * @param {FormatInput} arg0
 * @returns {ParsedSource|null}
 */
function parseLines({ text }) {
    const rows = text.split('\n').map((line, index) => ({ line: line.trimEnd(), number: index + 1 })).filter(({ line }) => line.trim());
    if (rows.length < 3) return null;

    const turn = /^\s{0,3}(\p{Lu}[\p{L}\d .'’-]{0,40}):\s+(\S.*)$/u;
    const speakers = rows.map(({ line }) => line.match(turn)?.[1]).filter((name) => name !== undefined);
    if (speakers.length / rows.length >= 0.8 && speakers.length >= 1.5 * new Set(speakers).size) {
        /** @type {Array<PlainRecord>} */
        const value = [];
        /** @type {Array<number>} */
        const lines = [];
        for (const { line, number } of rows) {
            const match = line.match(turn);
            if (match) { value.push({ speaker: match[1], text: match[2] }); lines.push(number); }
            else if (value.length > 0) value[value.length - 1].text = `${String(value[value.length - 1].text)}\n${line}`;
        }
        return { format: 'lines', why: `${speakers.length} speaker turns by ${new Set(speakers).size} speakers`, value: { turns: value }, lines };
    }

    const split = rows.map(({ line, number }) => ({ line, number, tokens: line.trim().split(/\s+/) }));
    /** @type {Array<string>} */
    const columns = [];
    let heads = split;
    for (let index = 0; index < 8; index++) {
        /** @type {Map<string, number>} */
        const counts = new Map();
        for (const { tokens } of heads) {
            const type = tokens[index] === undefined ? null : tokenClass({ token: tokens[index] });
            if (type) counts.set(type, (counts.get(type) ?? 0) + 1);
        }
        const [type, count] = [...counts].sort((left, right) => right[1] - left[1])[0] ?? ['', 0];
        // The first column decides which lines open a record; the rest continue one.
        if (count < 3 || count / heads.length < (index === 0 ? 0.5 : 0.8)) break;
        if (index === 0) heads = heads.filter(({ tokens }) => tokenClass({ token: tokens[0] }) === type);
        columns.push(columns.includes(type) ? `${type}_${index + 1}` : type);
    }
    const pairs = /(?:^|\s)([A-Za-z_][\w.-]*)=("(?:[^"\\]|\\.)*"|[^\s,;]+)/g;
    const paired = rows.filter(({ line }) => [...line.matchAll(pairs)].length > 0).length / rows.length;
    const typed = columns.some((column) => /^(?:timestamp|date|time|ip)/.test(column));
    if (!typed && !(paired >= 0.8 && [...rows[0].line.matchAll(pairs)].length >= 2)) return null;

    const opens = new Set(heads.map(({ number }) => number));
    /** @type {Array<PlainRecord>} */
    const value = [];
    /** @type {Array<number>} */
    const lines = [];
    for (const { line, number, tokens } of split) {
        if (!opens.has(number)) {
            const last = value[value.length - 1];
            if (last) last.message = `${String(last.message ?? '')}\n${line}`.trim();
            continue;
        }
        /** @type {Array<[string, unknown]>} */
        const entries = columns.map((column, index) => [column, (tokens[index] ?? '').replace(/^\[|\]?:?$/g, '')]);
        const rest = tokens.slice(columns.length).join(' ');
        /** @type {Map<string, Array<string>>} */
        const named = new Map();
        for (const [, name, raw] of rest.matchAll(pairs)) named.set(safeName({ name }), [...(named.get(safeName({ name })) ?? []), raw.replace(/^"|"$/g, '')]);
        // A pair written twice on a line has two values.
        for (const [name, list] of named) entries.push([columns.includes(name) ? `${name}_` : name, list.length === 1 ? list[0] : list]);
        const message = rest.replace(pairs, ' ').replace(/\s+/g, ' ').trim();
        if (message) entries.push(['message', message]);
        value.push(Object.fromEntries(entries.filter(([, entry]) => entry !== '')));
        lines.push(number);
    }
    return { format: 'lines', why: `${value.length} lines open with ${columns.join(', ') || 'key=value pairs'}`, value, lines };
}

/**
 * The heading convention a text uses. Markdown wins when present; otherwise the
 * style that yields the most headings, and it needs at least two.
 * @param {{text: string}} arg0
 * @returns {import('./build.mjs').HeadingStyle}
 */
function headingStyleOf({ text }) {
    if (headingList({ text }).length > 0) return 'atx';
    /** @type {import('./build.mjs').HeadingStyle} */
    let best = 'atx';
    let most = 1;
    for (const style of /** @type {const} */ (['setext', 'asciidoc', 'numbered', 'caps'])) {
        const found = headingList({ text, style }).length;
        if (found > most) { best = style; most = found; }
    }
    return best;
}

/** @type {WeakMap<InspectableSource, {text: string, parsed: ParsedSource}>} */
const PARSED = new WeakMap();

/**
 * Recognises one source's format by parsing it. A binary file is refused: a bad
 * extraction is worse than no graph.
 * @param {{source: InspectableSource}} arg0
 * @returns {ParsedSource}
 */
export function parseSource({ source }) {
    const cached = PARSED.get(source);
    if (cached && cached.text === source.text) return cached.parsed;
    if (source.unread !== undefined) return { format: 'text', why: 'it was not read', text: '', headingStyle: 'atx', warning: source.unread };
    const text = normalizeText({ text: source.text });
    if (text.includes('\u0000') || text.startsWith('%PDF-')) {
        throw new ConfigurationError({ message: `Source '${source.name}' is binary; extract its text first (ingestDocument, or pdftotext/textutil).`, options: { option: 'sources' } });
    }
    const extension = extname(source.path ?? source.name ?? '').toLowerCase();
    const input = { text, trimmed: text.trim(), extension };
    const prose = extension === '.md' || extension === '.markdown';
    /** @type {ParsedSource|null} */
    let parsed = null;
    for (const parse of prose ? [] : [parseJson, parseMarkup, parseYaml, parseDelimited, parseLines]) {
        parsed = parse(input);
        if (parsed) break;
    }
    if (parsed && !isRecord(parsed.value) && !Array.isArray(parsed.value) && parsed.text === undefined) parsed = null;
    if (!parsed) {
        const declared = ['.json', '.jsonl', '.ndjson', '.yaml', '.yml', '.xml', '.csv', '.tsv'].includes(extension);
        parsed = {
            format: 'text', why: 'no structured format parses it', text, headingStyle: headingStyleOf({ text }),
            ...(declared && input.trimmed ? { warning: `named ${extension} but does not parse as ${extension.slice(1)}; read as text` } : {})
        };
    }
    PARSED.set(source, { text: source.text, parsed });
    return parsed;
}

// ─── Records ────────────────────────────────────────────────────────────────

/**
 * A source's own name without its extension, dates and counters, so
 * `orders-2026-01.csv` and `orders-2026-02.csv` are one collection.
 * @param {{source: InspectableSource}} arg0
 */
function stemOf({ source }) {
    const stem = basename(source.name || source.path || 'record').replace(/(?:\.[A-Za-z][A-Za-z0-9]{0,8})+$/, '');
    const clean = stem.replace(/(?:[-_. ]*(?:v?\d+))+$/i, '').replace(/^(?:\d+[-_. ]+)+/, '');
    return clean || stem || 'record';
}

/**
 * Markdown tables of a prose source as records, with the offset of their block.
 * @param {{text: string, style?: import('./build.mjs').HeadingStyle}} arg0
 * @returns {Array<{title: string, start: number, records: Array<PlainRecord>}>}
 */
export function proseTables({ text, style = 'atx' }) {
    /** @type {Array<{title: string, start: number, records: Array<PlainRecord>}>} */
    const out = [];
    for (const block of paragraphList({ text, headings: headingList({ text, style }) })) {
        const lines = block.text.split('\n').map((line) => line.trim());
        const at = lines.findIndex((line) => /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?$/.test(line) && line.includes('|'));
        if (at < 1) continue;
        const cells = (/** @type {string} */ line) => line.replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((cell) => cell.replace(/\\\|/g, '|').trim());
        const header = cells(lines[at - 1]);
        if (!isHeaderRow({ cells: header })) continue;
        const rows = lines.slice(at + 1).filter((line) => line.includes('|')).map(cells);
        if (rows.length > 0) out.push({ title: block.section?.title ?? '', start: block.start, records: rowsToRecords({ header, rows }) });
    }
    return out;
}

/**
 * Every record of every source, grouped by collection. A collection id is the
 * path of names that leads to it (`orders/items`); sources that share a stem and
 * a field set share the collection.
 * @param {{sources: ReadonlyArray<InspectableSource>}} arg0
 * @returns {{collections: Map<string, RecordCollection>, roots: Map<string, PlainRecord>, parsed: Map<string, ParsedSource>}}
 */
export function collectRecords({ sources }) {
    /** @type {Map<string, RecordCollection>} */
    const collections = new Map();
    /** @type {Map<string, PlainRecord>} */
    const roots = new Map();
    /** @type {Map<string, ParsedSource>} */
    const parsed = new Map();
    /** @type {Map<string, Set<string>>} */
    const stems = new Map();

    /** @param {{ref: Omit<RecordRef, 'collection'|'fields'|'empty'>, value: PlainRecord, segments: Array<string>, format: SourceFormat, depth?: number}} arg0 */
    const addRecord = ({ ref, value, segments, format, depth = 0 }) => {
        const id = segments.join('/');
        /** @type {RecordRef} */
        const record = { ...ref, collection: id, fields: {}, empty: [] };
        let collection = collections.get(id);
        if (!collection) {
            collection = { id, segments, format, embedded: format === 'text' || format === 'html', records: [] };
            collections.set(id, collection);
        }
        collection.records.push(record);
        record.fields = splitFields({ value, parent: record, segments, format, depth });
        return record;
    };

    /** Scalars and plain nested objects stay on the record; collections and entities leave it.
     * @param {{value: PlainRecord, parent: RecordRef|null, sourceId?: string, segments: Array<string>, format: SourceFormat, depth: number, pointer?: string}} arg0 @returns {PlainRecord} */
    const splitFields = ({ value, parent, sourceId = parent?.sourceId ?? '', segments, format, depth, pointer = parent?.pointer ?? '' }) => {
        /** @type {Array<[string, unknown]>} */
        const fields = [];
        for (const [raw, entry] of Object.entries(value)) {
            const name = safeName({ name: raw });
            if (isBlank(entry)) {
                // Listed without a value is not the same as not listed.
                if (parent) parent.empty.push(name);
                else fields.push([name, null]);
                continue;
            }
            const at = `${pointer}/${name}`;
            const next = [...segments, name];
            /** @param {{value: PlainRecord, key?: string|null, pointer: string, entity?: string|null}} arg0 */
            const child = ({ value: record, key = null, pointer: place, entity = null }) => addRecord({
                ref: { sourceId, key, pointer: place, line: null, offset: null, parent, entity }, value: record, segments: next, format, depth: depth + 1
            });
            if (depth >= LIMITS.knowledge_shape_max_depth) fields.push([name, entry]);
            else if (isRecordList(entry)) for (const [index, item] of /** @type {Array<PlainRecord>} */ (entry).entries()) child({ value: item, pointer: `${at}/${index}` });
            else if (isDictionary(entry)) for (const [key, item] of Object.entries(/** @type {PlainRecord} */ (entry))) child({ value: /** @type {PlainRecord} */ (item), key, pointer: `${at}/${key}` });
            else if (isEntity(entry)) child({ value: /** @type {PlainRecord} */ (entry), pointer: at, entity: name });
            else if (holdsRecords({ value: entry })) child({ value: /** @type {PlainRecord} */ (entry), pointer: at });
            else fields.push([name, entry]);
        }
        return Object.fromEntries(fields);
    };

    for (const source of sources) {
        const result = parseSource({ source });
        parsed.set(source.id, result);
        const { format, value, lines } = result;
        let stem = stemOf({ source });
        if (value === undefined) {
            for (const table of proseTables({ text: result.text ?? '', style: result.headingStyle })) {
                for (const [index, record] of table.records.entries()) {
                    addRecord({
                        ref: { sourceId: source.id, key: null, pointer: `table@${table.start}/${index}`, line: null, offset: table.start, parent: null, entity: null },
                        value: record, // `3. Fees` holds fees; the number is its place in the document.
                        segments: [stem, table.title.replace(/^[§\d.)\s]+/, '') || 'table'], format
                    });
                }
            }
            continue;
        }
        // Two files that only share a generic name (`a/index.json`, `b/index.json`)
        // are different collections: tell them apart by directory.
        const shape = new Set(Object.keys((Array.isArray(value) ? value.find(isRecord) : value) ?? {}));
        const known = stems.get(stem);
        if (known && overlap({ left: known, right: shape }) < 0.3) stem = `${basename((source.path ?? '').replace(/[\\/][^\\/]*$/, '')) || source.id}-${stem}`;
        stems.set(stem, stems.get(stem) ?? shape);

        const entries = Array.isArray(value)
            ? value.map((item, index) => ({ item, key: /** @type {string|null} */ (null), pointer: `/${index}`, line: lines?.[index] ?? null }))
            : (isDictionary(value) ? Object.entries(/** @type {PlainRecord} */ (value)).map(([key, item]) => ({ item, key, pointer: `/${key}`, line: null })) : null);
        if (entries) {
            for (const { item, key, pointer, line } of entries) {
                addRecord({ ref: { sourceId: source.id, key, pointer, line, offset: null, parent: null, entity: null }, value: isRecord(item) ? item : { value: item }, segments: [stem], format });
            }
            continue;
        }
        roots.set(source.id, splitFields({ value: /** @type {PlainRecord} */ (value), parent: null, sourceId: source.id, segments: [stem], format, depth: 0 }));
        if (format === 'lines' && lines) {
            for (const [index, record] of (collections.get(`${stem}/turns`)?.records.filter((entry) => entry.sourceId === source.id) ?? []).entries()) record.line = lines[index] ?? null;
        }
    }
    return { collections: groupCollections({ collections }), roots, parsed };
}

/** Shared names over the smaller set: a sparse record still matches its collection.
 * @param {{left: Iterable<string>, right: Iterable<string>}} arg0 @returns {number} */
export function overlap({ left, right }) {
    const a = new Set(left);
    const b = new Set(right);
    if (a.size === 0 || b.size === 0) return a.size === b.size ? 1 : 0;
    return [...a].filter((name) => b.has(name)).length / Math.min(a.size, b.size);
}

/**
 * The id a shape already has for a collection whose file is only called a little
 * differently: `customers-mar` is `customers` when it has its fields.
 * @param {{id: string, fields: ReadonlyArray<string>, collections: ReadonlyArray<{id: string, fields: ReadonlyArray<string>}>}} arg0 @returns {string}
 */
export function knownId({ id, fields, collections }) {
    if (collections.some((entry) => entry.id === id)) return id;
    const [stem, ...rest] = id.split('/');
    return collections.find((entry) => {
        const [name, ...path] = entry.id.split('/');
        return path.join('/') === rest.join('/') && stem.startsWith(name) && /^[^\p{L}\p{N}]/u.test(stem.slice(name.length)) && overlap({ left: entry.fields, right: fields }) >= 0.8;
    })?.id ?? id;
}

// ─── Measurement ────────────────────────────────────────────────────────────

/** Names that say "here are records" but not of what. */
export const WRAPPER = /^(?:data|items?|results?|records?|rows?|entries|entry|list|values?|objects?|nodes|elements?|content|response|payload|export|dump|output|file|untitled|sheet|table|query|download|report)$/i;

/** How strongly a name claims to identify the records of its collection, 0..5.
 * @param {{name: string, collection: {segments: ReadonlyArray<string>}}} arg0 */
export function keyScore({ name, collection }) {
    const word = wordKey({ value: name });
    const own = singular({ word: wordKey({ value: collection.segments[collection.segments.length - 1] }) });
    if (/^(?:id|uuid|guid|uid|key)$/.test(word)) return 5;
    if (word === `${own}_id`) return 4;
    return /_(?:id|uuid|key|code|no|number|nr|ref)$|^(?:code|slug|sku|isbn|ean|email|url|path|no|nr|number)$/.test(word) ? 3 : 0;
}

/**
 * A record's leaf values by dotted path (`address.city`).
 * @param {{fields: PlainRecord, prefix?: string, depth?: number}} arg0
 * @returns {Array<[string, unknown]>}
 */
export function leafFields({ fields, prefix = '', depth = 0 }) {
    return Object.entries(fields).flatMap(([name, value]) => {
        const path = prefix ? `${prefix}.${name}` : name;
        return isRecord(value) && depth < LIMITS.knowledge_shape_max_depth ? leafFields({ fields: value, prefix: path, depth: depth + 1 }) : [/** @type {[string, unknown]} */ ([path, value])];
    });
}

/** @type {WeakMap<PlainRecord, Map<string, unknown>>} */
const LEAVES = new WeakMap();

/** One record's leaves, flattened once however many measurements read them.
 * @param {{fields: PlainRecord}} arg0 @returns {Map<string, unknown>} */
export function leavesOf({ fields }) {
    let leaves = LEAVES.get(fields);
    if (!leaves) { leaves = new Map(leafFields({ fields })); LEAVES.set(fields, leaves); }
    return leaves;
}

/** @param {{value: unknown}} arg0 @returns {string} */
function typeOf({ value }) {
    if (Array.isArray(value)) return 'list';
    if (typeof value === 'boolean') return 'boolean';
    if (typeof value === 'number') return 'number';
    const text = String(value);
    if (/^-?\d+(?:[.,]\d+)?$/.test(text)) return 'number';
    if (/^(?:true|false)$/i.test(text)) return 'boolean';
    if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}\S*)?$/.test(text)) return 'date';
    if (/^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(text)) return 'url';
    return text.length > LIMITS.knowledge_shape_prose_chars || text.includes('\n') ? 'prose' : 'string';
}

/** Values taken at even steps, first and last included: the start of a sorted or
 * dated export does not speak for the rest of it.
 * @param {{values: ReadonlyArray<string>, count?: number}} arg0 @returns {Array<string>} */
const spread = ({ values, count = 5 }) => (values.length <= count ? [...values]
    : Array.from({ length: count }, (_, index) => values[Math.round(index * (values.length - 1) / (count - 1))]));

/**
 * Whether values are built like identifiers: one form of letters and digits
 * without spaces (`K-17`, `甲1`, a hash), or whole numbers without a gap.
 * @param {{values: ReadonlySet<string>, types: ReadonlyMap<string, number>}} arg0 @returns {boolean}
 */
function isCode({ values, types }) {
    if (values.size < 3 || types.size > 1) return false;
    if (types.has('number')) {
        let [low, high] = [Infinity, -Infinity];
        for (const value of values) {
            if (!/^\d{1,15}$/.test(value)) return false;
            low = Math.min(low, Number(value));
            high = Math.max(high, Number(value));
        }
        return high - low + 1 === values.size;
    }
    if (!types.has('string')) return false;
    /** @type {Map<string, number>} */
    const forms = new Map();
    for (const value of values) {
        const form = /^[\da-f-]{8,}$/i.test(value) && /\d/.test(value) ? `hex ${value.length}` : value.replace(/\p{L}+/gu, 'a').replace(/\d+/g, '9');
        if (/\s/.test(value) || !/\d/.test(value) || !/[a-]|^hex/.test(form)) return false;
        forms.set(form, (forms.get(form) ?? 0) + 1);
    }
    return Math.max(...forms.values()) >= 0.9 * values.size;
}

/** @param {{records: ReadonlyArray<RecordRef>}} arg0 @returns {Record<string, FieldReport>} */
function measureFields({ records }) {
    const enough = records.length - Math.floor(records.length * KEY_SLACK);
    /** @type {Map<string, {present: number, chars: number, letters: number, max: number, types: Map<string, number>, distinct: Set<string>}>} */
    const stats = new Map();
    for (const { fields } of records) {
        for (const [name, value] of leavesOf({ fields })) {
            let stat = stats.get(name);
            if (!stat) { stat = { present: 0, chars: 0, letters: 0, max: 0, types: new Map(), distinct: new Set() }; stats.set(name, stat); }
            const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
            const type = typeOf({ value });
            stat.present++;
            stat.chars += text.length;
            if (type === 'string') stat.letters += (text.match(/\p{L}/gu) ?? []).length;
            stat.max = Math.max(stat.max, text.length);
            stat.types.set(type, (stat.types.get(type) ?? 0) + 1);
            stat.distinct.add(text);
        }
    }
    return Object.fromEntries([...stats].map(([name, stat]) => [name, {
        present: stat.present,
        presence: round(stat.present / records.length),
        distinct: stat.distinct.size,
        types: Object.fromEntries([...stat.types].sort((left, right) => right[1] - left[1])),
        averageLength: Math.round(stat.chars / stat.present),
        maxLength: stat.max,
        identifies: stat.present >= enough && stat.distinct.size >= enough && !stat.types.has('list') && !stat.types.has('prose'),
        code: isCode({ values: stat.distinct, types: stat.types }),
        letters: round(stat.letters / Math.max(1, stat.chars)),
        samples: spread({ values: [...stat.distinct] }).map((value) => value.slice(0, LIMITS.knowledge_shape_prose_chars))
    }]));
}

/** @param {number} value */
const round = (value) => Math.round(value * 1000) / 1000;

/**
 * The records of different documents that carry one value of `key`, each paired
 * with the document before it. Null when the key repeats inside a document, and
 * then it identifies nothing there.
 * @param {{records: ReadonlyArray<RecordRef>, key: string}} arg0
 * @returns {{keys: Array<string>, pairs: Array<[RecordRef, RecordRef]>}|null}
 */
function pairsAcross({ records, key }) {
    /** @type {Set<string>} */
    const seen = new Set();
    /** @type {Map<string, RecordRef>} */
    const last = new Map();
    /** @type {Array<string>} */
    const keys = [];
    /** @type {Array<[RecordRef, RecordRef]>} */
    const pairs = [];
    const spare = Math.floor(records.length * KEY_SLACK);
    let wrong = 0;
    for (const record of records) {
        const value = key === MAPPING_KEY ? record.key : leavesOf({ fields: record.fields }).get(key);
        const place = `${record.sourceId}\u0000${value}`;
        if (value === null || value === undefined || typeof value === 'object' || seen.has(place)) {
            if (++wrong > spare) return null;
            continue;
        }
        seen.add(place);
        const before = last.get(String(value));
        if (before) { pairs.push([before, record]); keys.push(String(value)); }
        last.set(String(value), record);
    }
    return { keys, pairs };
}

/** @param {{key: string, pairs: ReadonlyArray<[RecordRef, RecordRef]>}} arg0 @returns {Array<[Map<string, unknown>, Map<string, unknown>]>} */
const contentsOf = ({ key, pairs }) => pairs.map((pair) => {
    const [left, right] = pair.map(({ fields }) => { const content = new Map(leavesOf({ fields })); content.delete(key); return content; });
    return [left, right];
});

/**
 * Whether records that share an id in two documents are the same thing. The id
 * alone says nothing — counters start at 1 everywhere — so the records must agree
 * on what else tells them apart: a matching status does not outvote titles that
 * differ. No field name plays a part.
 * @param {{keys: ReadonlyArray<string>, pairs: ReadonlyArray<[ReadonlyMap<string, unknown>, ReadonlyMap<string, unknown>]>}} arg0 @returns {boolean}
 */
export function sameRecords({ keys, pairs }) {
    if (pairs.length === 0) return false;
    const numeric = keys.every((value) => typeOf({ value }) === 'number');
    const distinct = new Set(keys).size;
    const names = new Set(pairs.flatMap(([left, right]) => [...left.keys(), ...right.keys()]));
    /** @type {Array<{pairs: number, agreed: number, chance: number, telling: boolean}>} */
    const evidence = [];
    for (const name of names) {
        /** @type {Map<string, number>} */
        const counts = new Map();
        let both = 0;
        let same = 0;
        let numbers = true;
        let text = false;
        for (const pair of pairs) {
            const values = pair.map((content) => content.get(name));
            if (values.some((value) => value === undefined || value === null)) continue;
            const [left, right] = values.map((value) => (typeof value === 'object' ? JSON.stringify(value) : String(value)));
            numbers &&= values.every((value) => typeOf({ value }) === 'number');
            text ||= values.some((value) => ['string', 'prose', 'url'].includes(typeOf({ value })));
            both++;
            if (left === right) same++;
            for (const value of [left, right]) counts.set(value, (counts.get(value) ?? 0) + 1);
        }
        // A constant agrees whatever the records are, and a second counter agrees
        // with the first. A single pair has nothing to be constant over.
        if (both === 0 || (counts.size < 2 && distinct > 1) || (numeric && numbers)) continue;
        evidence.push({ pairs: both, agreed: same / both, chance: [...counts.values()].reduce((sum, count) => sum + (count / (2 * both)) ** 2, 0), telling: text && counts.size >= distinct / 2 });
    }
    if (evidence.length === 0) return !numeric;
    if (distinct === 1) return !numeric && evidence.filter((entry) => entry.telling).every((entry) => entry.agreed >= 0.5);
    const agrees = (/** @type {typeof evidence[number]} */ { agreed, chance }) => (agreed - chance) / (1 - chance) >= 0.5;
    // Chernoff: the most likely chance is to produce this much agreement.
    const unlikely = (/** @type {typeof evidence[number]} */ { pairs: n, agreed, chance }) => Math.exp(-n * (agreed * Math.log(agreed / chance)
        + (agreed === 1 ? 0 : (1 - agreed) * Math.log((1 - agreed) / (1 - chance))))) <= 0.05 / (numeric ? evidence.length : 1);
    const telling = evidence.filter((entry) => entry.telling).sort((left, right) => left.chance - right.chance);
    // Small integers coincide by themselves, so they need proof. An id with letters
    // returns on purpose: the field that tells the records apart best is enough.
    if (telling.length > 0) return telling.some((entry) => agrees(entry) && unlikely(entry)) || (!numeric && agrees(telling[0]));
    return !numeric && evidence.some((entry) => agrees(entry) && unlikely(entry));
}

/**
 * The order a date field puts the documents in, when every record that moved
 * moved the same way. It is a hint for whoever states the versions.
 * @param {{pairs: ReadonlyArray<[RecordRef, RecordRef]>}} arg0 @returns {ReturnReport['forward']}
 */
function forwardOf({ pairs }) {
    const names = new Set(pairs.flat().flatMap(({ fields }) => [...leavesOf({ fields })].filter(([, value]) => typeOf({ value }) === 'date').map(([name]) => name)));
    for (const field of names) {
        const read = (/** @type {RecordRef} */ { fields }) => leavesOf({ fields }).get(field);
        /** @type {Map<string, string>} */
        const latest = new Map();
        for (const record of pairs.flat()) {
            const value = read(record);
            if (typeOf({ value }) === 'date' && String(value) > (latest.get(record.sourceId) ?? '')) latest.set(record.sourceId, String(value));
        }
        const sources = [...latest.keys()].sort((left, right) => (String(latest.get(left)) < String(latest.get(right)) ? -1 : 1));
        const rank = new Map(sources.map((id, index) => [id, index]));
        const consistent = pairs.every(([before, after]) => {
            const [left, right] = [String(read(before)), String(read(after))];
            return left === right || (left < right) === ((rank.get(before.sourceId) ?? 0) < (rank.get(after.sourceId) ?? 0));
        });
        if (consistent && sources.length > 1 && new Set(latest.values()).size === sources.length) return { field, sources };
    }
    return null;
}

/** @param {{stem: string}} arg0 */
const tokensOf = ({ stem }) => stem.split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** The words two names share at their start, or else at their end.
 * @param {{left: string, right: string}} arg0 @returns {string} */
function sharedName({ left, right }) {
    const [a, b] = [left, right].map((stem) => tokensOf({ stem }));
    let start = 0;
    while (start < Math.min(a.length, b.length) && a[start] === b[start]) start++;
    if (start > 0) return a.slice(0, start).join('_');
    let end = 0;
    while (end < Math.min(a.length, b.length) && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
    return a.slice(a.length - end).join('_');
}

/**
 * Files that hold the same records are one collection whatever they are called:
 * `customers-jan` and `customers-feb` as much as `customers-1` and `customers-2`.
 * The records decide; the names only have to have a word in common, or else the
 * fields have to be the same ones.
 * @param {{collections: Map<string, RecordCollection>}} arg0 @returns {Map<string, RecordCollection>}
 */
function groupCollections({ collections }) {
    /** @type {Map<string, Array<RecordCollection>>} */
    const stems = new Map();
    for (const collection of collections.values()) {
        const list = stems.get(collection.segments[0]);
        if (list) list.push(collection);
        else stems.set(collection.segments[0], [collection]);
    }
    if (stems.size < 2) return collections;
    /** @type {Map<string, Set<string>>} */
    const names = new Map();
    /** @type {Map<string, Map<string, Map<string, RecordRef>>>} */
    const indexes = new Map();
    for (const { id, records } of collections.values()) names.set(id, new Set(records.flatMap(({ fields }) => [...leavesOf({ fields }).keys()])));
    const indexOf = (/** @type {{of: RecordCollection, field: string}} */ { of: { id, records }, field }) => {
        const fields = indexes.get(id) ?? new Map();
        indexes.set(id, fields);
        let index = fields.get(field);
        if (!index) {
            index = new Map();
            const pairs = pairsAcross({ records, key: field });
            if (pairs) for (const record of records) index.set(String(field === MAPPING_KEY ? record.key : leavesOf({ fields: record.fields }).get(field)), record);
            fields.set(field, index);
        }
        return index;
    };
    const alike = (/** @type {{left: string, right: string}} */ { left, right }) => (stems.get(left) ?? []).some((one) => {
        const other = (stems.get(right) ?? []).find((entry) => entry.segments.slice(1).join('/') === one.segments.slice(1).join('/'));
        if (!other || one.records[0].entity !== null || other.records[0].entity !== null) return false;
        const [a, b] = [one, other].map(({ id }) => /** @type {Set<string>} */ (names.get(id)));
        const common = [...a].filter((name) => b.has(name));
        const union = a.size + b.size - common.length;
        if (common.length < (sharedName({ left, right }) ? 0.5 : 0.9) * union) return false;
        const keyed = [one, other].every(({ records }) => records.every((record) => record.key !== null));
        return [...(keyed ? [MAPPING_KEY] : []), ...common].some((field) => {
            const [mine, theirs] = [indexOf({ of: one, field }), indexOf({ of: other, field })];
            const keys = [...mine.keys()].filter((value) => theirs.has(value) && value !== 'undefined');
            const pairs = keys.map((value) => /** @type {[RecordRef, RecordRef]} */ ([mine.get(value), theirs.get(value)]));
            return keys.length > 0 && !['date', 'boolean', 'list', 'prose'].includes(typeOf({ value: keys[0] })) && sameRecords({ keys, pairs: contentsOf({ key: field, pairs }) });
        });
    });
    /** @type {Array<{name: string, stems: Array<string>}>} */
    const groups = [];
    for (const stem of stems.keys()) {
        const group = groups.find((entry) => alike({ left: entry.stems[entry.stems.length - 1], right: stem }) || alike({ left: entry.stems[0], right: stem }));
        if (!group) { groups.push({ name: stem, stems: [stem] }); continue; }
        group.stems.push(stem);
        group.name = sharedName({ left: group.name, right: stem }) || group.name;
    }
    if (groups.length === stems.size) return collections;
    const renamed = new Map(groups.flatMap((group) => (group.stems.length > 1 ? group.stems.map((stem) => [stem, group.name]) : [])));
    /** @type {Map<string, RecordCollection>} */
    const out = new Map();
    for (const collection of collections.values()) {
        const segments = [renamed.get(collection.segments[0]) ?? collection.segments[0], ...collection.segments.slice(1)];
        const id = segments.join('/');
        for (const record of collection.records) record.collection = id;
        const held = out.get(id);
        if (held) held.records.push(...collection.records);
        else out.set(id, { ...collection, id, segments });
    }
    return out;
}

/**
 * The field whose value decides which *other* fields a record has. That is what
 * makes a collection mixed — an event stream, a feed — whatever the field is called.
 * @param {{records: ReadonlyArray<RecordRef>, fields: Record<string, FieldReport>}} arg0
 * @returns {PartitionReport|null}
 */
function partitionOf({ records, fields }) {
    const partial = Object.entries(fields).filter(([, field]) => field.presence < 0.95).map(([name]) => name);
    if (partial.length === 0 || records.length < 4) return null;
    /** @type {PartitionReport|null} */
    let best = null;
    for (const [field, report] of Object.entries(fields)) {
        if (report.presence < 1 || report.distinct < 2 || report.distinct > 12 || report.distinct * 2 > records.length || !report.types.string || report.maxLength > 40) continue;
        /** @type {Map<string, {count: number, present: Map<string, number>}>} */
        const groups = new Map();
        for (const record of records) {
            const leaves = leavesOf({ fields: record.fields });
            const value = String(leaves.get(field));
            const group = groups.get(value) ?? { count: 0, present: new Map() };
            group.count++;
            for (const name of leaves.keys()) group.present.set(name, (group.present.get(name) ?? 0) + 1);
            groups.set(value, group);
        }
        const explains = partial.filter((name) => [...groups.values()].every((group) => {
            const share = (group.present.get(name) ?? 0) / group.count;
            return share >= 0.95 || share <= 0.05;
        }));
        if (explains.length / partial.length < 0.8 || explains.length <= (best?.explains.length ?? 0)) continue;
        best = { field, values: Object.fromEntries([...groups].map(([value, group]) => [value, group.count])), explains };
    }
    return best;
}

/** @param {{value: string}} arg0 @returns {string} */
export const wordKey = ({ value }) => value.replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1_$2').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '');

/** @param {{word: string}} arg0 @returns {string} */
export function singular({ word }) {
    if (word.length < 4 || /(?:ss|us|is|news|series|data)$/i.test(word)) return word;
    if (/ies$/i.test(word)) return word.replace(/ies$/i, 'y');
    if (/(?:x|z|ch|sh|ss)es$/i.test(word)) return word.slice(0, -2);
    return word.replace(/s$/i, '');
}

/**
 * Fields whose values are another collection's identifiers. A string match is
 * evidence by itself; small integers match anything, so a numeric link also
 * needs the field to be named after its target.
 * @param {{collections: ReadonlyArray<RecordCollection>, reports: Map<string, CollectionReport>}} arg0
 * @returns {Array<LinkReport>}
 */
function measureLinks({ collections, reports }) {
    /** @type {Array<{id: string, key: string, name: string, values: Set<string>, numeric: boolean}>} */
    const targets = [];
    for (const collection of collections) {
        const report = /** @type {CollectionReport} */ (reports.get(collection.id));
        const name = singular({ word: wordKey({ value: collection.segments[collection.segments.length - 1] }) });
        if (report.keyed) targets.push({ id: collection.id, key: MAPPING_KEY, name, numeric: false, values: new Set(collection.records.map((record) => String(record.key))) });
        for (const [key, field] of Object.entries(report.fields)) {
            // An embedded entity repeats on purpose, so its own id counts even when not unique.
            const own = report.entity !== null && ID_FIELD.test(key) && field.presence === 1;
            if (!own && (!field.identifies || field.types.date || field.types.boolean || field.maxLength > 64)) continue;
            targets.push({
                id: collection.id, key, name, numeric: (field.types.number ?? 0) === field.present,
                values: new Set(collection.records.flatMap((record) => { const value = leavesOf({ fields: record.fields }).get(key); return value === undefined || value === null ? [] : [String(value)]; }))
            });
        }
    }
    /** @type {Array<LinkReport>} */
    const links = [];
    for (const collection of collections) {
        const report = /** @type {CollectionReport} */ (reports.get(collection.id));
        for (const [field, measured] of Object.entries(report.fields)) {
            if (measured.types.date || measured.types.boolean || measured.types.prose || measured.types.url) continue;
            const values = new Set(collection.records.flatMap((record) => {
                const value = leavesOf({ fields: record.fields }).get(field);
                return (Array.isArray(value) ? value : [value]).filter((entry) => typeof entry === 'string' || typeof entry === 'number').map(String);
            }));
            if (values.size === 0) continue;
            const fieldKey = wordKey({ value: field.split('.').pop() ?? field });
            for (const target of targets) {
                if (target.id === collection.id && target.key === field) continue;
                const base = singular({ word: fieldKey.replace(/_(?:ids?|refs?|keys?|codes?|uuid)$/, '') });
                const named = base === target.name || target.name.endsWith(`_${base}`) || base.endsWith(`_${target.name}`)
                    || (fieldKey === wordKey({ value: target.key }) && !ID_FIELD.test(field) && target.id !== collection.id);
                // Self links by position (`parent_id`) are named after the role, not the target.
                const reference = /_(?:ids?|refs?)$/.test(fieldKey) && target.id === collection.id;
                if (target.numeric && !named && !reference) continue;
                // Half the values must match. Stop only once that is out of reach:
                // which values come first says nothing about the rest.
                const most = values.size / 2;
                let misses = target.values.size < most ? values.size : 0;
                if (misses === 0) for (const value of values) if (!target.values.has(value) && ++misses > most) break;
                if (misses > most) continue;
                const inclusion = round(1 - misses / values.size);
                if (!named && !reference && (values.size < 2 || (measured.identifies && target.id !== collection.id && !target.numeric && inclusion < 1))) continue;
                links.push({ from: collection.id, field, to: target.id, key: target.key, inclusion, values: values.size, named: named || reference, numeric: target.numeric, many: Boolean(measured.types.list) });
            }
        }
    }
    return links;
}

/** `Label: value` lines, plain, bulleted or bold. */
export const LABEL_LINE = /^\s*(?:[-*]\s+)?(?:\*\*)?(\p{L}[\p{L}\d /_-]{0,30}?)(?:\*\*)?:(?:\*\*)?[ \t]+(\S.*?)\s*$/u;

/**
 * Repetition inside prose: headings that share a leading word (`ADR-12`,
 * `Meeting 2026-01-04`), siblings that share their sub-headings, and
 * `Label: value` lines that recur across sections.
 * @param {{texts: ReadonlyArray<{name: string, text: string, style?: import('./build.mjs').HeadingStyle}>}} arg0
 * @returns {OutlineReport}
 */
function measureOutline({ texts }) {
    /** @type {Map<string, {level: number, word: string, support: number, via: 'prefix'|'siblings', parent?: string}>} */
    const families = new Map();
    /** @type {Map<string, {sections: Set<string>, lines: number}>} */
    const labels = new Map();
    for (const { name, text, style } of texts) {
        const headings = headingList({ text, style });
        for (const { level, title } of headings) {
            const word = title.match(/^(\p{L}{2,30})(?:\s*[-#:–]\s*\S|\s+[#№]?\d)/u)?.[1];
            if (!word) continue;
            const id = `${level}:${wordKey({ value: word })}`;
            const family = families.get(id) ?? { level, word: wordKey({ value: word }), support: 0, via: /** @type {'prefix'} */ ('prefix') };
            family.support++;
            families.set(id, family);
        }
        // Siblings with the same sub-headings are records of one kind, named
        // after what holds them: `# Recipes` → recipe.
        /** @type {Map<number, Array<{level: number, children: Set<string>}>>} */
        const byParent = new Map();
        for (const [index, heading] of headings.entries()) {
            let above = index - 1;
            while (above >= 0 && headings[above].level >= heading.level) above--;
            const children = new Set();
            for (let below = index + 1; below < headings.length && headings[below].level > heading.level; below++) if (headings[below].level === heading.level + 1) children.add(headings[below].title.toLowerCase());
            byParent.set(above, [...(byParent.get(above) ?? []), { level: heading.level, children }]);
        }
        for (const [above, siblings] of byParent) {
            const first = siblings.find(({ children }) => children.size > 0);
            if (!first) continue;
            const shared = [...first.children].map((title) => siblings.filter(({ children }) => children.has(title)).length);
            const support = Math.max(0, ...shared);
            const parent = above >= 0 ? headings[above].title : stemOf({ source: { id: '', name, text: '' } });
            const word = singular({ word: wordKey({ value: parent.split(/\s+/).pop() ?? parent }) });
            if (support < 2 || support / siblings.length < 0.6 || !word) continue;
            const id = `${first.level}:${name}:${above}`;
            families.set(id, { level: first.level, word, support, via: 'siblings', parent: above >= 0 ? headings[above].title : '' });
        }
        for (const block of paragraphList({ text, headings })) {
            for (const line of block.text.split('\n')) {
                const label = line.match(LABEL_LINE)?.[1];
                if (!label) continue;
                const entry = labels.get(label) ?? { sections: new Set(), lines: 0 };
                entry.sections.add(`${name}#${block.section?.start ?? -1}`);
                entry.lines++;
                labels.set(label, entry);
            }
        }
    }
    return {
        families: [...families.values()].sort((left, right) => left.level - right.level || right.support - left.support),
        // A label repeated inside one section is a speaker or a list, not a field.
        labels: [...labels].filter(([, entry]) => entry.lines <= 1.2 * entry.sections.size).map(([label, entry]) => ({ label, support: entry.sections.size }))
    };
}

/**
 * Measures the structure of any set of sources. This is the step the shape is
 * decided from; it proposes nothing by itself.
 * @param {{sources?: ReadonlyArray<InspectableSource>}} [arg0]
 * @returns {StructureReport}
 */
export function inspectSources({ sources = [] } = {}) {
    const { collections, parsed } = collectRecords({ sources });
    const list = [...collections.values()];
    /** @type {Map<string, CollectionReport>} */
    const reports = new Map();
    for (const { id, segments, format, embedded, records } of list) {
        const fields = measureFields({ records });
        const keyed = records.every((record) => record.key !== null);
        const held = new Set(records.map((record) => record.sourceId));
        /** @type {Array<ReturnReport>} */
        const returns = [];
        // An id is unique in its document. Several documents using it is normal,
        // and says nothing yet about whether they mean the same record.
        for (const key of held.size > 1 ? [...(keyed ? [MAPPING_KEY] : []), ...Object.keys(fields)] : []) {
            const field = fields[key];
            if (field && ['date', 'boolean', 'list', 'prose'].some((type) => field.types[type])) continue;
            const across = pairsAcross({ records, key });
            if (!across || across.pairs.length === 0) continue;
            const same = sameRecords({ keys: across.keys, pairs: contentsOf({ key, pairs: across.pairs }) });
            // With one record per document everything is unique there.
            if (field && !field.identifies) field.identifies = keyScore({ name: key, collection: { segments } }) >= 3 || (records.length >= 2 * held.size && (same || field.code));
            if (!field || field.identifies) returns.push({ key, same, forward: same ? forwardOf({ pairs: across.pairs }) : null });
        }
        const parents = new Set(records.map((record) => record.parent?.collection ?? null));
        reports.set(id, {
            id, segments, format, embedded,
            sources: [...held],
            parent: parents.size === 1 ? [...parents][0] : null,
            // One field may hold a record here and a list of them there.
            entity: records.find((record) => record.entity !== null)?.entity ?? null,
            keyed,
            count: records.length,
            fields,
            partition: partitionOf({ records, fields }),
            returns
        });
    }
    const texts = sources.flatMap((source) => {
        const result = /** @type {ParsedSource} */ (parsed.get(source.id));
        return result.text === undefined ? [] : [{ id: source.id, name: source.name, text: result.text, style: result.headingStyle }];
    });
    return {
        schema: `${KNOWLEDGE_SCHEMA}/structure`,
        sources: sources.map((source) => {
            const result = /** @type {ParsedSource} */ (parsed.get(source.id));
            return {
                id: source.id, name: source.name, format: result.format, structured: result.value !== undefined, why: result.why, chars: source.text.length,
                ...(result.headingStyle ? { headingStyle: result.headingStyle } : {}),
                ...(result.warning ? { warning: result.warning } : {})
            };
        }),
        collections: [...reports.values()],
        links: measureLinks({ collections: list, reports }),
        outline: measureOutline({ texts }),
        text: profileSources({ sources: texts })
    };
}

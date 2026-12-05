#!/usr/bin/env node
/**
 * @file Type-surface ratchet for published declarations (`dist/types/**`) and
 * internal JSDoc `any` annotations (`lib/**\/*.mjs`).
 * @version 0.8.0
 *
 * Every file with `any` has a ceiling in `type-surface-budget.json`. Ceilings
 * may only go down, a new file carrying `any` fails, suppressions fail, and
 * unparseable `lib/` modules fail loudly.
 *
 * Run: `node scripts/check-type-surface.mjs [--json] [--update] [--root <dir>]`
 * `--update` rewrites the budget monotonically (manual, reviewed).
 *
 * Exit 1 when any declaration or internal JSDoc file exceeds its ceiling, a
 * new file carries `any`, a total exceeds its ceiling, a suppression appears,
 * or a `lib/` file fails to parse.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const SUPPRESSION_RE = /@ts-ignore|@ts-expect-error|@ts-nocheck|eslint-disable/g;
const ANY_RE = /\bany\b/g;
const JSDOC_TYPE_TAG_RE = /@(?:type|param|arg|argument|returns?|typedef|property|prop|template|callback|extends|augments|implements|satisfies|this|var|const|member|enum|throws?)\b/g;
const BRACELESS_TYPE_TAGS = new Set(['@template', '@extends', '@augments', '@implements']);
const PROP_KEY_BEFORE_RE = /(?:^|[{,;\n])\s*(?:readonly\s+)?$/;
const PROP_KEY_AFTER_RE = /^\s*\??:/;

/** Recursively list files under `dir` whose name ends with `suffix`. @param {{ dir: string, suffix: string }} arg0 */
function listFiles({ dir, suffix }) {
    if (!existsSync(dir)) return [];
    /** @type {string[]} */
    const out = [];
    for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) out.push(...listFiles({ dir: full, suffix }));
        else if (name.endsWith(suffix)) out.push(full);
    }
    return out;
}

/** Comments are prose, not types: strip them before measuring `.d.mts`. @param {string} text */
const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

/**
 * Strip single/double-quoted string literals and backtick template literal text
 * chunks while keeping `${...}` interpolation expressions intact.
 * @param {string} text
 * @returns {string}
 */
function stripStringLiterals(text) {
    let out = '';
    let depth = 0;
    /** @type {number[]} */
    const interpDepths = [];
    let inTemplate = false;
    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        if (inTemplate) {
            if (ch === '\\') {
                out += text[i + 1] === '\n' ? ' \n' : '  ';
                i += 1;
                continue;
            }
            if (ch === '$' && text[i + 1] === '{') {
                interpDepths.push(depth);
                depth += 1;
                inTemplate = false;
                out += '  ';
                i += 1;
                continue;
            }
            if (ch === '`') {
                inTemplate = false;
                out += ' ';
                continue;
            }
            out += ch === '\n' ? '\n' : ' ';
            continue;
        }
        if (ch === "'" || ch === '"') {
            let j = i + 1;
            while (j < text.length && text[j] !== ch && text[j] !== '\n') {
                j += text[j] === '\\' ? 2 : 1;
            }
            if (j < text.length && text[j] === ch) {
                out += '""';
                i = j;
                continue;
            }
            out += ch;
            continue;
        }
        if (ch === '`') {
            inTemplate = true;
            out += ' ';
            continue;
        }
        if (ch === '{') {
            depth += 1;
            out += ch;
            continue;
        }
        if (ch === '}') {
            if (interpDepths.length > 0 && interpDepths[interpDepths.length - 1] === depth - 1) {
                depth -= 1;
                interpDepths.pop();
                inTemplate = true;
                out += ' ';
                continue;
            }
            if (depth > 0) depth -= 1;
            out += ch;
            continue;
        }
        out += ch;
    }
    return out;
}

/** @param {{ file: string }} arg0 */
const countAny = ({ file }) => (stripStringLiterals(stripComments(readFileSync(file, 'utf8'))).match(ANY_RE) ?? []).length;

/** @param {{ file: string }} arg0 */
const countSuppressions = ({ file }) => (readFileSync(file, 'utf8').match(SUPPRESSION_RE) ?? []).length;

/**
 * Scan from `text[openIndex] === '{'` to its balanced `}`, skipping string
 * literals, backslash escapes, and backtick template chunks while tracking
 * nested `{`/`}` inside `${...}` template interpolations. Returns `null` if unbalanced.
 * @param {{ text: string, openIndex: number }} arg0
 */
function extractBalancedBrace({ text, openIndex }) {
    let depth = 0;
    /** @type {string | null} */
    let quote = null;
    /** @type {number[]} */
    const interpDepths = [];
    for (let i = openIndex; i < text.length; i += 1) {
        const ch = text[i];
        if (quote !== null) {
            if (ch === '\\') { i += 1; continue; }
            if (quote === '`' && ch === '$' && text[i + 1] === '{') {
                interpDepths.push(depth);
                depth += 1;
                quote = null;
                i += 1;
                continue;
            }
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
        if (ch === '{') {
            depth += 1;
        } else if (ch === '}') {
            depth -= 1;
            if (interpDepths.length > 0 && interpDepths[interpDepths.length - 1] === depth) {
                interpDepths.pop();
                quote = '`';
                continue;
            }
            if (depth === 0) return { expr: text.slice(openIndex + 1, i), endIndex: i };
        }
    }
    return null;
}

/**
 * Scan from `text[openIndex] === openCh` to its matching `closeCh`, skipping
 * quoted strings, escapes, `=>` arrows (for `<...>`), and nested delimiters.
 * Returns the index of `closeCh`, or `-1` if unbalanced.
 * @param {{ text: string, openIndex: number, openCh: string, closeCh: string }} arg0
 */
function findMatchingDelimiter({ text, openIndex, openCh, closeCh }) {
    let depth = 0;
    let brace = 0;
    let paren = 0;
    let bracket = 0;
    /** @type {string | null} */
    let quote = null;
    /** @type {number[]} */
    const interpDepths = [];
    for (let i = openIndex; i < text.length; i += 1) {
        const ch = text[i];
        if (quote !== null) {
            if (ch === '\\') { i += 1; continue; }
            if (quote === '`' && ch === '$' && text[i + 1] === '{') {
                interpDepths.push(brace);
                brace += 1;
                quote = null;
                i += 1;
                continue;
            }
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
        if (openCh === '<' && ch === '=' && text[i + 1] === '>') { i += 1; continue; }
        if (ch === openCh && brace === 0 && paren === 0 && (openCh === '[' || bracket === 0)) {
            depth += 1;
            continue;
        }
        if (ch === closeCh && brace === 0 && paren === 0 && (openCh === '[' || bracket === 0)) {
            depth -= 1;
            if (depth === 0) return i;
            continue;
        }
        if (ch === '{') {
            brace += 1;
        } else if (ch === '}') {
            if (brace > 0) brace -= 1;
            if (interpDepths.length > 0 && interpDepths[interpDepths.length - 1] === brace) {
                interpDepths.pop();
                quote = '`';
            }
        } else if (ch === '(') {
            paren += 1;
        } else if (ch === ')' && paren > 0) {
            paren -= 1;
        } else if (ch === '[') {
            bracket += 1;
        } else if (ch === ']' && bracket > 0) {
            bracket -= 1;
        }
    }
    return -1;
}

/**
 * Decide whether a matched `any` token sits in an object-type property key
 * position (`{ any?: T }`, `{ readonly any: T }`) rather than a value/type
 * position such as a multiline conditional branch (`T extends U ?\n any : V`).
 * @param {{ before: string, after: string }} arg0
 * @returns {boolean}
 */
function isObjectPropertyKey({ before, after }) {
    if (!PROP_KEY_BEFORE_RE.test(before) || !PROP_KEY_AFTER_RE.test(after)) return false;

    /** @type {Array<{ ch: string, index: number }>} */
    const stack = [];
    for (let i = 0; i < before.length; i += 1) {
        const ch = before[i];
        if (ch === '{' || ch === '(' || ch === '[') {
            stack.push({ ch, index: i });
        } else if (ch === '}' || ch === ')' || ch === ']') {
            if (stack.length > 0) stack.pop();
        }
    }
    const top = stack[stack.length - 1];
    if (!top || top.ch !== '{') return false;

    const trimmed = before.replace(/(?:^|[\s{,;])readonly\s+$/, (m) => (m[0] === 'r' ? '' : m[0])).trimEnd();
    const lastCh = trimmed[trimmed.length - 1];
    if (lastCh === '{' || lastCh === ',' || lastCh === ';') return true;
    if (/[?:|&=<+\-([!~.]/.test(lastCh ?? '') || trimmed.endsWith('=>')) return false;

    const scope = trimmed.slice(top.index + 1);
    let nest = 0;
    let ternaryDepth = 0;
    for (let i = 0; i < scope.length; i += 1) {
        const ch = scope[i];
        if (ch === '{' || ch === '(' || ch === '[') { nest += 1; continue; }
        if (ch === '}' || ch === ')' || ch === ']') { if (nest > 0) nest -= 1; continue; }
        if (nest > 0) continue;
        if (ch === ',' || ch === ';') { ternaryDepth = 0; continue; }
        if (ch === '?') {
            const prev = scope.slice(0, i).trimEnd().slice(-1);
            const next = scope.slice(i + 1).trimStart()[0];
            if (next !== ':' && !'{,;:(&|=?'.includes(prev)) ternaryDepth += 1;
        } else if (ch === ':' && ternaryDepth > 0) {
            ternaryDepth -= 1;
        }
    }
    return ternaryDepth === 0;
}

/**
 * Count `any` type references inside a single JSDoc `{...}` type expression,
 * skipping string literals and object-type property keys (`{ any?: T }`).
 * @param {{ expr: string }} arg0
 * @returns {number}
 */
function countAnyInTypeExpr({ expr }) {
    const cleaned = stripStringLiterals(expr).replace(/\r?\n[ \t]*\*+/g, '\n');
    let count = 0;
    ANY_RE.lastIndex = 0;
    let match;
    while ((match = ANY_RE.exec(cleaned)) !== null) {
        const before = cleaned.slice(0, match.index);
        const after = cleaned.slice(match.index + match[0].length);
        if (isObjectPropertyKey({ before, after })) continue;
        count += 1;
    }
    return count;
}

/**
 * Extract type expressions from a brace-less `@template` parameter list
 * (e.g. `[T=any]`, `T, [U=Record<string, any>]`), stopping before prose.
 * @param {{ line: string }} arg0
 * @returns {{ exprs: string[], consumed: number }}
 */
function extractTemplateDefaultExprs({ line }) {
    /** @type {string[]} */
    const exprs = [];
    let i = 0;
    while (i < line.length) {
        while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
        if (i >= line.length) break;
        if (line[i] === '[') {
            const close = findMatchingDelimiter({ text: line, openIndex: i, openCh: '[', closeCh: ']' });
            if (close === -1) break;
            const inner = line.slice(i + 1, close);
            const eq = inner.indexOf('=');
            if (eq !== -1) exprs.push(inner.slice(eq + 1));
            i = close + 1;
        } else {
            const id = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(line.slice(i));
            if (!id) break;
            i += id[0].length;
        }
        while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
        if (line[i] === ',') {
            i += 1;
            continue;
        }
        break;
    }
    return { exprs, consumed: i };
}

/**
 * Extract the leading type clause from a brace-less `@extends`, `@augments`, or
 * `@implements` tag (e.g. `Foo<any>`, `ns.Bar<string, any>`), stopping before prose.
 * @param {{ line: string }} arg0
 * @returns {{ expr: string, consumed: number } | null}
 */
function extractHeritageTypeClause({ line }) {
    const id = /^[A-Za-z_$][A-Za-z0-9_$.]*/.exec(line);
    if (!id) return null;
    let end = id[0].length;
    if (line[end] === '<') {
        const close = findMatchingDelimiter({ text: line, openIndex: end, openCh: '<', closeCh: '>' });
        if (close !== -1) end = close + 1;
    }
    return { expr: line.slice(0, end), consumed: end };
}

/**
 * AST-backed counter for internal JSDoc `any` type expressions in an ESM source
 * file. Lets Acorn parse errors throw so malformed JS fails loudly.
 * @param {{ source: string }} arg0
 * @returns {number}
 */
export function countInternalJsdocAny({ source }) {
    /** @type {Array<{ type: string, value: string }>} */
    const comments = [];
    parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true, locations: true, onComment: comments });

    let count = 0;
    for (const c of comments) {
        if (c.type !== 'Block' || !c.value.startsWith('*')) continue;
        const body = c.value;
        JSDOC_TYPE_TAG_RE.lastIndex = 0;
        let match;
        while ((match = JSDOC_TYPE_TAG_RE.exec(body)) !== null) {
            if (match.index > 0 && /[A-Za-z0-9_$]/.test(body[match.index - 1])) continue;
            const tag = match[0];
            let pos = match.index + tag.length;
            while (pos < body.length && (/[\s*]/.test(body[pos]))) pos += 1;
            if (body[pos] === '{') {
                const extracted = extractBalancedBrace({ text: body, openIndex: pos });
                if (!extracted) continue;
                count += countAnyInTypeExpr({ expr: extracted.expr });
                let nextIndex = extracted.endIndex + 1;
                if (tag === '@template') {
                    let tailStart = nextIndex;
                    while (tailStart < body.length && (body[tailStart] === ' ' || body[tailStart] === '\t')) tailStart += 1;
                    const nl = body.indexOf('\n', tailStart);
                    const line = body.slice(tailStart, nl === -1 ? body.length : nl);
                    const defaults = extractTemplateDefaultExprs({ line });
                    for (const expr of defaults.exprs) count += countAnyInTypeExpr({ expr });
                    nextIndex = tailStart + defaults.consumed;
                }
                JSDOC_TYPE_TAG_RE.lastIndex = nextIndex;
                continue;
            }
            if (!BRACELESS_TYPE_TAGS.has(tag)) continue;
            let start = match.index + tag.length;
            while (start < body.length && (body[start] === ' ' || body[start] === '\t')) start += 1;
            const nl = body.indexOf('\n', start);
            const line = body.slice(start, nl === -1 ? body.length : nl);
            if (tag === '@template') {
                const { exprs, consumed } = extractTemplateDefaultExprs({ line });
                for (const expr of exprs) count += countAnyInTypeExpr({ expr });
                JSDOC_TYPE_TAG_RE.lastIndex = start + consumed;
            } else {
                const clause = extractHeritageTypeClause({ line });
                if (clause) {
                    count += countAnyInTypeExpr({ expr: clause.expr });
                    JSDOC_TYPE_TAG_RE.lastIndex = start + clause.consumed;
                }
            }
        }
    }
    return count;
}

/**
 * Measure declaration `any`, suppressions, and internal JSDoc `any` under `root`.
 * @param {{ root: string }} arg0
 */
function measureTypeSurface({ root }) {
    const declRoot = join(root, 'dist', 'types');
    const libRoot = join(root, 'lib');
    if (!existsSync(declRoot)) {
        throw new Error('type-surface: dist/types is missing — run `pnpm run build:types` first.');
    }

    /** @type {Record<string, number>} */
    const measured = {};
    const declarationFiles = listFiles({ dir: declRoot, suffix: '.d.mts' }).sort();
    for (const file of declarationFiles) {
        const key = relative(declRoot, file).split(sep).join('/');
        const n = countAny({ file });
        if (n > 0) measured[key] = n;
    }
    const total = Object.values(measured).reduce((a, b) => a + b, 0);

    const libFiles = listFiles({ dir: libRoot, suffix: '.mjs' }).sort();
    let suppressions = 0;
    /** @type {Record<string, number>} */
    const measuredInternal = {};
    /** @type {Array<{ file: string, line: number, detail: string }>} */
    const parseErrors = [];

    for (const file of libFiles) {
        suppressions += countSuppressions({ file });
        const key = relative(root, file).split(sep).join('/');
        const source = readFileSync(file, 'utf8');
        try {
            const n = countInternalJsdocAny({ source });
            if (n > 0) measuredInternal[key] = n;
        } catch (error) {
            const err = /** @type {{ loc?: { line?: number }, message?: string }} */ (error);
            parseErrors.push({ file: key, line: err?.loc?.line ?? 0, detail: String(err?.message ?? error) });
        }
    }
    const internalTotal = Object.values(measuredInternal).reduce((a, b) => a + b, 0);

    return {
        declarationFiles,
        measured,
        total,
        libFiles,
        measuredInternal,
        internalTotal,
        parseErrors,
        suppressions,
    };
}

/**
 * Check that a parsed budget object carries a valid `internal` section.
 * @param {unknown} budget
 * @returns {boolean}
 */
function hasValidInternalBudget(budget) {
    if (!budget || typeof budget !== 'object' || Array.isArray(budget)) return false;
    const b = /** @type {{ internal?: unknown }} */ (budget);
    if (!b.internal || typeof b.internal !== 'object' || Array.isArray(b.internal)) return false;
    const internal = /** @type {{ total?: unknown, files?: unknown }} */ (b.internal);
    return typeof internal.total === 'number'
        && Boolean(internal.files)
        && typeof internal.files === 'object'
        && !Array.isArray(internal.files);
}

/**
 * Analyze published declarations (`dist/types/**`), suppressions, and internal
 * JSDoc `any` (`lib/**\/*.mjs`) against `budgetFile`.
 * @param {{ root?: string, budgetFile?: string }} [arg0]
 */
export function analyzeTypeSurface({ root = ROOT, budgetFile } = {}) {
    const resolvedRoot = resolve(root);
    const resolvedBudget = budgetFile ? resolve(budgetFile) : join(resolvedRoot, 'scripts', 'type-surface-budget.json');
    const data = measureTypeSurface({ root: resolvedRoot });

    if (!existsSync(resolvedBudget)) {
        throw new Error('type-surface: scripts/type-surface-budget.json is missing — run with --update and review the diff.');
    }
    const budget = JSON.parse(readFileSync(resolvedBudget, 'utf8'));
    if (!hasValidInternalBudget(budget)) {
        throw new Error('type-surface: budget file is missing a valid `internal` section — refusing to proceed.');
    }

    /** @type {Array<{ file: string, kind: string, ceiling: number, actual: number, detail?: string }>} */
    const violations = [];
    for (const [key, actual] of Object.entries(data.measured)) {
        const ceiling = budget.files?.[key] ?? 0;
        if (actual > ceiling) violations.push({ file: key, kind: ceiling === 0 ? 'new file' : 'over ceiling', ceiling, actual });
    }
    for (const key of Object.keys(budget.files ?? {})) {
        if (data.measured[key] === undefined) violations.push({ file: key, kind: 'file gone (budget can be pruned with --update)', ceiling: budget.files[key], actual: 0 });
    }
    if (data.total > (budget.total ?? 0)) violations.push({ file: '(total)', kind: 'over total', ceiling: budget.total ?? 0, actual: data.total });
    if (data.suppressions > (budget.suppressions ?? 0)) {
        violations.push({ file: '(suppressions in lib)', kind: 'type suppression added', ceiling: budget.suppressions ?? 0, actual: data.suppressions });
    }

    const parseFailed = new Set(data.parseErrors.map((e) => e.file));
    for (const err of data.parseErrors) {
        violations.push({ file: err.file, kind: 'internal parse error', ceiling: 0, actual: 1, detail: err.detail });
    }

    const internalBudgetFiles = budget.internal?.files ?? {};
    const internalBudgetTotal = budget.internal?.total ?? 0;
    for (const [key, actual] of Object.entries(data.measuredInternal)) {
        const ceiling = internalBudgetFiles[key] ?? 0;
        if (actual > ceiling) {
            violations.push({ file: key, kind: ceiling === 0 ? 'internal new file' : 'internal over ceiling', ceiling, actual });
        }
    }
    for (const key of Object.keys(internalBudgetFiles)) {
        if (parseFailed.has(key)) continue;
        if (data.measuredInternal[key] === undefined) {
            violations.push({ file: key, kind: 'internal file gone (budget can be pruned with --update)', ceiling: internalBudgetFiles[key], actual: 0 });
        }
    }
    if (data.internalTotal > internalBudgetTotal) {
        violations.push({ file: '(internal total)', kind: 'internal over total', ceiling: internalBudgetTotal, actual: data.internalTotal });
    }

    return {
        total: data.total,
        declarations: data.declarationFiles.length,
        files: data.measured,
        suppressions: data.suppressions,
        internal: {
            total: data.internalTotal,
            scanned: data.libFiles.length,
            files: data.measuredInternal,
        },
        budget: {
            total: budget.total ?? 0,
            suppressions: budget.suppressions ?? 0,
            internalTotal: internalBudgetTotal,
        },
        violations,
    };
}

/**
 * Rewrite `budgetFile` monotonically from the measured tree. Returns `false`
 * (without writing) when growth or parse errors are detected.
 * @param {{ root: string, budgetFile: string }} arg0
 */
function runUpdate({ root, budgetFile }) {
    const data = measureTypeSurface({ root });
    if (data.parseErrors.length > 0) {
        for (const e of data.parseErrors) console.error(`type-surface: internal parse error in ${e.file}: ${e.detail}`);
        return false;
    }

    const hadBudgetFile = existsSync(budgetFile);
    const previous = hadBudgetFile ? JSON.parse(readFileSync(budgetFile, 'utf8')) : { files: {} };
    if (hadBudgetFile && !hasValidInternalBudget(previous)) {
        console.error('type-surface: refusing to update — existing budget file is missing a valid `internal` section.');
        return false;
    }
    // A ceiling may only go down: `--update` takes the lower of the two, so a
    // regeneration can never launder growth into the budget.
    /** @type {Record<string, number>} */
    const files = {};
    for (const key of [...new Set([...Object.keys(previous.files ?? {}), ...Object.keys(data.measured)])].sort()) {
        const before = previous.files?.[key] ?? 0;
        const now = data.measured[key] ?? 0;
        if (now === 0) continue;
        files[key] = before > 0 ? Math.min(before, now) : now;
    }
    const newTotal = Object.values(files).reduce((a, b) => a + b, 0);
    if (typeof previous.total === 'number' && newTotal > previous.total) {
        console.error(`type-surface: refusing to raise the total (${previous.total} -> ${newTotal}). Fix the types; a rename is not a reduction.`);
        return false;
    }

    /** @type {Record<string, number>} */
    const internalFiles = {};
    if (hadBudgetFile) {
        const prevInternalFiles = previous.internal.files;
        const unbaselined = Object.keys(data.measuredInternal).filter((k) => !(k in prevInternalFiles));
        if (unbaselined.length > 0) {
            console.error(`type-surface: refusing to baseline new internal JSDoc \`any\` in ${unbaselined.join(', ')}.`);
            return false;
        }
        /** @type {Array<{ file: string, before: number, now: number }>} */
        const grown = [];
        for (const key of Object.keys(prevInternalFiles).sort()) {
            const before = prevInternalFiles[key];
            const now = data.measuredInternal[key] ?? 0;
            if (now > before) {
                grown.push({ file: key, before, now });
                continue;
            }
            if (now === 0) continue;
            internalFiles[key] = now;
        }
        if (grown.length > 0) {
            const details = grown.map((g) => `${g.file} (${g.before} -> ${g.now})`).join(', ');
            console.error(`type-surface: refusing to raise per-file internal JSDoc \`any\` ceiling(s) in ${details}.`);
            return false;
        }
        const newInternalTotal = Object.values(internalFiles).reduce((a, b) => a + b, 0);
        if (newInternalTotal > previous.internal.total) {
            console.error(`type-surface: refusing to raise internal total (${previous.internal.total} -> ${newInternalTotal}).`);
            return false;
        }
    } else {
        for (const key of Object.keys(data.measuredInternal).sort()) {
            internalFiles[key] = data.measuredInternal[key];
        }
    }
    const newInternalTotal = Object.values(internalFiles).reduce((a, b) => a + b, 0);

    const budget = {
        generated: new Date().toISOString().slice(0, 10),
        note: 'A ceiling may only go down. Measured by scripts/check-type-surface.mjs on dist/types and lib JSDoc.',
        total: newTotal,
        suppressions: 0,
        files,
        internal: {
            total: newInternalTotal,
            files: internalFiles,
        },
    };
    mkdirSync(dirname(budgetFile), { recursive: true });
    writeFileSync(budgetFile, `${JSON.stringify(budget, null, 2)}\n`);
    console.log(
        `type-surface: budget written — ${budget.total} any across ${Object.keys(files).length} declaration file(s); `
        + `${budget.internal.total} internal JSDoc any across ${Object.keys(internalFiles).length} lib file(s)`
    );
    return true;
}

function main() {
    const argv = process.argv.slice(2);
    const asJson = argv.includes('--json');
    const update = argv.includes('--update');
    const rootIdx = argv.indexOf('--root');
    const root = rootIdx !== -1 && argv[rootIdx + 1] ? resolve(argv[rootIdx + 1]) : ROOT;
    const budgetFile = join(root, 'scripts', 'type-surface-budget.json');

    try {
        if (update) {
            process.exit(runUpdate({ root, budgetFile }) ? 0 : 1);
        }
        const report = analyzeTypeSurface({ root, budgetFile });
        if (asJson) {
            console.log(JSON.stringify({
                total: report.total,
                declarations: report.declarations,
                files: report.files,
                suppressions: report.suppressions,
                internal: report.internal,
                violations: report.violations,
            }, null, 2));
            process.exit(report.violations.length === 0 ? 0 : 1);
        }
        if (report.violations.length > 0) {
            console.error(`type-surface gate — ${report.violations.length} violation(s): the \`any\` surface may only shrink.`);
            for (const v of report.violations) {
                const extra = v.detail ? ` — ${v.detail}` : ` (ceiling ${v.ceiling}, actual ${v.actual})`;
                console.error(`  ${v.kind}: ${v.file}${extra}`);
            }
            console.error('  fix the types, or narrow the claim; do not raise a ceiling.');
            process.exit(1);
        }
        console.log(
            `type-surface gate — ${report.total} any across ${Object.keys(report.files).length} of ${report.declarations} declarations (ceiling ${report.budget.total}); `
            + `${report.internal.total} internal JSDoc any across ${Object.keys(report.internal.files).length} of ${report.internal.scanned} lib files (ceiling ${report.budget.internalTotal}); `
            + `${report.suppressions} suppression(s)`
        );
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

const canonical = (p) => { try { return realpathSync(resolve(p)); } catch { return resolve(p); } };
if (process.argv[1] && canonical(process.argv[1]) === canonical(fileURLToPath(import.meta.url))) main();

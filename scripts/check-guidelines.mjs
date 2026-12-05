#!/usr/bin/env node


/**
 * @file GUIDELINES.md conformance gate for `lib/**`.
 * @version 0.12.0
 *
 * Encodes each clause of GUIDELINES.md as a structural check over the AST:
 *   R1 destructured named args — no named function / method / constructor /
 *      object-method with >1 parameter unless it takes a single `{ ... } = {}`.
 *      Anonymous inline callbacks are not callables-with-a-name and are exempt.
 *   R2 fluent chaining — `*Builder` classes: each fluent method (with, add,
 *      register, use, as prefixes) returns `this` (directly or via a
 *      `this.*(...)` delegation), and the builder exposes a terminal method.
 *   R3 event-driven — `emit` names come from the EVENTS registry, never bare
 *      string literals (except the Node `'error'` convention).
 *   R4 core/adapters separation — no forbidden cross-area import edges
 *      (including `backends/adapters → agentic`, `backends → tools`, and JSDoc `core → agentic`).
 *   R5 acyclic module graph — Tarjan SCC check over static `lib/**`
 *      import/re-export edges; zero static runtime cycles allowed.
 *
 * Run: `node scripts/check-guidelines.mjs [--json] [--all] [--root <dir>]`
 * Exit 1 when any non-allowlisted violation remains.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const EXCEPTIONS_FILE = join(HERE, 'guideline-exceptions.json');

/** Areas that may only import from themselves and lower layers. */
const FORBIDDEN_EDGES = new Set([
    'core → tools', 'core → agentic', 'core → backends', 'core → messaging', 'core → support',
    'support → agentic', 'support → backends', 'support → tools',
    'messaging → agentic', 'messaging → backends', 'messaging → tools',
    'backends/adapters → agentic', 'backends → tools',
]);

/** JSDoc `import('...')` edges forbidden across layers. */
const FORBIDDEN_JSDOC_EDGES = new Set([
    'core → agentic',
]);

const JSDOC_IMPORT_RE = /\bimport\s*\(\s*(['"])(\.[^'"]+)\1\s*\)/g;

const toPosix = (p) => p.split(sep).join('/');
const relFrom = ({ root, abs }) => toPosix(relative(root, abs));

function walk({ dir, out = [] } = {}) {
    if (!existsSync(dir)) return out;
    for (const name of readdirSync(dir)) {
        const abs = join(dir, name);
        if (statSync(abs).isDirectory()) walk({ dir: abs, out });
        else if (name.endsWith('.mjs')) out.push(abs);
    }
    return out;
}

const isSingleObjectPattern = (params) =>
    params.length === 1 &&
    (params[0].type === 'ObjectPattern' ||
        (params[0].type === 'AssignmentPattern' && params[0].left.type === 'ObjectPattern'));

const violatesR1 = (params) => params.length > 1 && !isSingleObjectPattern(params);

const isFn = (n) =>
    n && (n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression');


/** Walk with parent + property key so we can name every declared callable. */
function eachNode({ node, parent = null, key = null, cb } = {}) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
        for (const child of node) eachNode({ node: child, parent, key, cb });
        return;
    }
    if (typeof node.type !== 'string') return;
    cb({ node, parent, key });
    for (const k of Object.keys(node)) {
        if (k === 'start' || k === 'end' || k === 'loc' || k === 'type') continue;
        eachNode({ node: node[k], parent: node, key: k, cb });
    }
}


/** Resolve the declared name of a callable node, or null when anonymous. */
function callableName({ node, parent, key } = {}) {
    if (node.type === 'FunctionDeclaration') return node.id ? node.id.name : null;
    if (!parent) return null;
    if (parent.type === 'VariableDeclarator' && key === 'init' && parent.id.type === 'Identifier') return parent.id.name;
    if (parent.type === 'AssignmentExpression' && key === 'right' && parent.left.type === 'Identifier') return parent.left.name;
    if (parent.type === 'Property' && key === 'value' && !parent.computed && parent.key.type === 'Identifier') return parent.key.name;
    if (parent.type === 'Property' && key === 'value' && !parent.computed && parent.key.type === 'Literal') return String(parent.key.value);
    return null;
}

function methodReturnsThis(method) {
    const body = method.value.body;
    if (!body || body.type !== 'BlockStatement') return false;
    let ok = false;
    eachNode({
        node: body, parent: method.value, key: 'body',
        cb: ({ node }) => {
            if (node.type !== 'ReturnStatement' || !node.argument) return;
            if (node.argument.type === 'ThisExpression') { ok = true; return; }
            if (node.argument.type === 'CallExpression' &&
                node.argument.callee.type === 'MemberExpression' &&
                node.argument.callee.object.type === 'ThisExpression') {
                ok = true;
            }
        }
    });
    return ok;
}

const FLUENT_METHOD = /^(with|add|register|use|as)[A-Z]/;
const TERMINAL_METHOD = /^(build|execute|run|toResult|toJSON|start|close|complete|finalize|finish|step|drain|resolve)$/;

/**
 * Returns the candidate layer keys for a repo-relative path: top-level area
 * (`core`, `backends`, ...) plus sub-area (`backends/adapters`) when inside `lib/`.
 */
function sourceAreas({ rel }) {
    const parts = rel.split('/');
    const area = parts[1] || 'root';
    if (parts[0] === 'lib' && parts.length >= 4) return [area, `${parts[1]}/${parts[2]}`];
    return [area];
}

/** Checks a relative import target against a forbidden-edge set. */
function forbiddenEdgeFor({ root, rel, specifier, edgeSet }) {
    const targetAbs = resolve(dirname(join(root, rel)), specifier);
    const targetRel = relFrom({ root, abs: targetAbs });
    if (!targetRel.startsWith('lib/')) return null;
    const to = targetRel.split('/')[1] || targetRel;
    for (const from of sourceAreas({ rel })) {
        const edge = `${from} → ${to}`;
        if (edgeSet.has(edge)) return { edge, to };
    }
    return null;
}

function scanFile({ root, abs, violations, staticGraph } = {}) {
    const src = readFileSync(abs, 'utf8');
    const rel = relFrom({ root, abs });
    const comments = [];
    let ast;
    try {
        ast = parse(src, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true, locations: true, onComment: comments });
    } catch (error) {
        violations.push({ rule: 'PARSE', file: rel, symbol: null, line: error?.loc?.line ?? 0, detail: String(error && error.message) });
        return;
    }

    eachNode({
        node: ast,
        cb: ({ node, parent, key }) => {
            if (!isFn(node)) return;
            if (parent && (parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition')) return;
            if (parent && parent.type === 'Property' && key === 'value') return;
            const name = callableName({ node, parent, key });
            if (!name || !violatesR1(node.params)) return;
            violations.push({ rule: 'R1', file: rel, symbol: name, kind: 'function', arity: node.params.length, line: node.loc.start.line });
        }
    });

    eachNode({
        node: ast,
        cb: ({ node }) => {
            if (node.type === 'Property' && !node.computed && node.value && isFn(node.value)) {
                const name = node.key.type === 'Identifier' ? node.key.name
                    : node.key.type === 'Literal' ? String(node.key.value) : null;
                if (name && violatesR1(node.value.params)) {
                    violations.push({ rule: 'R1', file: rel, symbol: name, kind: 'object-method', arity: node.value.params.length, line: node.value.loc.start.line });
                }
                return;
            }
            if (node.type !== 'ClassDeclaration' && node.type !== 'ClassExpression') return;
            const cls = node.id ? node.id.name : '(anonymous class)';
            let fluentCount = 0;
            let terminalCount = 0;
            for (const m of node.body.body) {
                if (m.type !== 'MethodDefinition' && m.type !== 'PropertyDefinition') continue;
                const value = m.value;
                if (!value || (value.type !== 'FunctionExpression' && value.type !== 'ArrowFunctionExpression')) continue;
                if (m.kind === 'get' || m.kind === 'set') continue;
                const name = m.key && (m.key.name !== undefined ? m.key.name : m.key.value);
                if (violatesR1(value.params)) {
                    violations.push({
                        rule: 'R1', file: rel,
                        symbol: name === 'constructor' ? `${cls}.constructor` : `${cls}.${name}`,
                        kind: name === 'constructor' ? 'constructor' : 'method',
                        arity: value.params.length, line: value.loc.start.line
                    });
                }
                if (typeof name === 'string' && FLUENT_METHOD.test(name)) {
                    fluentCount += 1;
                    if (m.type === 'MethodDefinition' && !methodReturnsThis(m)) {
                        violations.push({ rule: 'R2', file: rel, symbol: `${cls}.${name}`, line: m.loc.start.line, detail: 'fluent method does not return this' });
                    }
                }
                if (typeof name === 'string' && TERMINAL_METHOD.test(name)) terminalCount += 1;
            }
            if (/Builder$/.test(cls) && fluentCount >= 1 && terminalCount === 0) {
                violations.push({ rule: 'R2', file: rel, symbol: cls, line: node.loc.start.line, detail: 'builder has fluent methods but no terminal method' });
            }
        }
    });

    scanForImportEdges({ root, ast, rel, violations, staticGraph });
    scanForJsdocImportEdges({ root, comments, rel, violations });

    eachNode({
        node: ast,
        cb: ({ node }) => {
            if (node.type === 'ImportExpression' && node.source && node.source.type === 'Literal' && String(node.source.value).startsWith('.')) {
                const hit = forbiddenEdgeFor({ root, rel, specifier: String(node.source.value), edgeSet: FORBIDDEN_EDGES });
                if (hit) {
                    violations.push({ rule: 'R4', file: rel, symbol: hit.to, line: node.loc.start.line, detail: `forbidden dynamic import edge ${hit.edge}` });
                }
            }
            if (node.type !== 'CallExpression') return;
            const callee = node.callee;
            if (!callee || callee.type !== 'MemberExpression' || callee.property.type !== 'Identifier') return;
            if (callee.property.name !== 'emit') return;
            const first = node.arguments[0];
            if (first && first.type === 'Literal' && typeof first.value === 'string' && first.value !== 'error') {
                violations.push({ rule: 'R3', file: rel, symbol: first.value, line: first.loc.start.line, detail: 'bare emit name; use EVENTS' });
            }
        }
    });
}

function scanForImportEdges({ root, ast, rel, violations, staticGraph } = {}) {
    const deps = [];
    for (const node of ast.body) {
        if (node.type !== 'ImportDeclaration' && node.type !== 'ExportNamedDeclaration' && node.type !== 'ExportAllDeclaration') continue;
        if (!node.source || !String(node.source.value).startsWith('.')) continue;
        const specifier = String(node.source.value);
        const targetAbs = resolve(dirname(join(root, rel)), specifier);
        const targetRel = relFrom({ root, abs: targetAbs });
        if (rel.startsWith('lib/') && targetRel.startsWith('lib/')) deps.push(targetRel);
        const hit = forbiddenEdgeFor({ root, rel, specifier, edgeSet: FORBIDDEN_EDGES });
        if (hit) {
            violations.push({ rule: 'R4', file: rel, symbol: hit.to, line: node.loc.start.line, detail: `forbidden import edge ${hit.edge}` });
        }
    }
    if (rel.startsWith('lib/')) staticGraph.set(rel, deps);
}

function scanForJsdocImportEdges({ root, comments, rel, violations } = {}) {
    if (!rel.startsWith('lib/')) return;
    for (const comment of comments) {
        if (comment.type !== 'Block' || !comment.value.startsWith('*')) continue;
        JSDOC_IMPORT_RE.lastIndex = 0;
        let match;
        while ((match = JSDOC_IMPORT_RE.exec(comment.value)) !== null) {
            const hit = forbiddenEdgeFor({ root, rel, specifier: match[2], edgeSet: FORBIDDEN_JSDOC_EDGES });
            if (!hit) continue;
            const lineOffset = comment.value.slice(0, match.index).split('\n').length - 1;
            const line = (comment.loc?.start?.line ?? 0) + lineOffset;
            violations.push({ rule: 'R4', file: rel, symbol: hit.to, line, detail: `forbidden JSDoc import edge ${hit.edge}` });
        }
    }
}

/**
 * Tarjan's strongly connected components algorithm over a directed adjacency map.
 * Returns every SCC with >=2 nodes or a self-loop, deterministically sorted.
 * @param {{graph: Map<string, Array<string>>}} arg0
 * @returns {Array<Array<string>>}
 */
export function findImportCycles({ graph }) {
    let nextIndex = 0;
    const indices = new Map();
    const lowlink = new Map();
    const onStack = new Set();
    const stack = [];
    const cycles = [];

    const strongConnect = (v) => {
        indices.set(v, nextIndex);
        lowlink.set(v, nextIndex);
        nextIndex += 1;
        stack.push(v);
        onStack.add(v);

        for (const w of graph.get(v) || []) {
            if (!graph.has(w)) continue;
            if (!indices.has(w)) {
                strongConnect(w);
                lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
            } else if (onStack.has(w)) {
                lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
            }
        }

        if (lowlink.get(v) === indices.get(v)) {
            const component = [];
            let w;
            do {
                w = stack.pop();
                onStack.delete(w);
                component.push(w);
            } while (w !== v);
            const hasSelfLoop = component.length === 1 && (graph.get(v) || []).includes(v);
            if (component.length > 1 || hasSelfLoop) {
                component.sort();
                cycles.push(component);
            }
        }
    };

    for (const v of [...graph.keys()].sort()) {
        if (!indices.has(v)) strongConnect(v);
    }
    cycles.sort((a, b) => a[0].localeCompare(b[0]));
    return cycles;
}

function loadAllowlist({ file = EXCEPTIONS_FILE } = {}) {
    if (!existsSync(file)) return [];
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        return Array.isArray(parsed.exceptions) ? parsed.exceptions : [];
    } catch {
        return [];
    }
}

/**
 * Runs the guidelines gate over `scanRoots` under `root` and returns the full report.
 * @param {{root?: string, scanRoots?: Array<string>, allowlist?: Array<{rule: string, file: string, symbol: string}>}} [arg0]
 */
export function analyzeGuidelines({ root = ROOT, scanRoots = ['lib'], allowlist = [] } = {}) {
    const files = scanRoots.flatMap((r) => walk({ dir: join(root, r) })).sort();
    const violations = [];
    const staticGraph = new Map();
    for (const abs of files) scanFile({ root, abs, violations, staticGraph });

    for (const cycle of findImportCycles({ graph: staticGraph })) {
        violations.push({
            rule: 'R5',
            file: cycle[0],
            symbol: cycle.join(' <-> '),
            line: 1,
            detail: `static import cycle: ${[...cycle, cycle[0]].join(' -> ')}`
        });
    }

    const allowed = new Set(allowlist.map((e) => `${e.rule}|${e.file}|${e.symbol}`));
    const remaining = violations.filter((v) => !allowed.has(`${v.rule}|${v.file}|${v.symbol}`));
    const byRule = remaining.reduce((acc, v) => { acc[v.rule] = (acc[v.rule] || 0) + 1; return acc; }, {});
    return { roots: scanRoots, files: files.length, counts: byRule, total: remaining.length, violations: remaining };
}

function main() {
    const argv = process.argv.slice(2);
    const asJson = argv.includes('--json');
    const scanAll = argv.includes('--all');
    const rootIdx = argv.indexOf('--root');
    const root = rootIdx !== -1 && argv[rootIdx + 1] ? resolve(argv[rootIdx + 1]) : ROOT;
    const scanRoots = scanAll ? ['lib', 'examples', 'apps', 'scripts'] : ['lib'];
    const allowlist = root === ROOT ? loadAllowlist() : [];

    const report = analyzeGuidelines({ root, scanRoots, allowlist });
    const { files, counts: byRule, total, violations: remaining } = report;

    if (asJson) {
        process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    } else {
        process.stdout.write(`guidelines gate — ${files} files, ${total} violation(s)${Object.keys(byRule).length ? ' ' + JSON.stringify(byRule) : ''}\n`);
        for (const v of remaining.slice(0, 200)) {
            process.stdout.write(`  [${v.rule}] ${v.file}:${v.line} ${v.symbol}${v.detail ? ' — ' + v.detail : ''}\n`);
        }
        if (remaining.length > 200) process.stdout.write(`  … ${remaining.length - 200} more\n`);
    }
    process.exit(total ? 1 : 0);
}

const canonical = (p) => { try { return realpathSync(resolve(p)); } catch { return resolve(p); } };
if (process.argv[1] && canonical(process.argv[1]) === canonical(fileURLToPath(import.meta.url))) main();

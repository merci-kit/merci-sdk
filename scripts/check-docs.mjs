#!/usr/bin/env node


/**
 * @file Docs consistency gate.
 * @version 0.7.2
 *
 * Network-free, deterministic checks over `docs/**` (the unlinked `docs/back/`
 * archive is skipped):
 *   D1 example references — every `examples/<file>.mjs` cited in docs exists.
 *   D2 example inventory — every `examples/*.mjs` is listed in examples/README.md.
 *   D3 version parity — no doc cites a version other than package.json's.
 *   D4 lesson-count parity — a "N lessons/tutorials" claim matches docs/lessons/.
 *   D5 no hardcoded test count — a stale "N passing tests" outside the badge is drift.
 *   D6 (with --with-tests) the docs/README badge count equals the suite total.
 *   D7 event-count parity — an "N-event(s)" / "N typed events" / "N events" claim,
 *      in the root README or any doc, equals the leaf count of the EVENTS registry
 *      (HTML comments are masked: a lesson label is not a claim).
 *   D8 limit-count parity — an "N bounded numbers" claim equals the limit registry
 *      size reported by `lib/core/constants/limits.mjs`.
 *   D9 model-agnostic quickstart — the root README's quickstart (the block every
 *      npm visitor reads) resolves the model with `getDefaultModel()` and never
 *      passes a model literal to `client.session()`, so it cannot drift stale.
 *   D10 public doc-silence — no published documentation file names the
 *      gateway backend (`jai` / `JAI` / `Jai*` / `*JAI` / `Grazie` /
 *      `JetBrains AI` / `jetbrains.ai`) or its `merci-sdk/jai` subpath unless
 *      it opts into third-party credit with `<!-- d10-allow-credit -->`;
 *      internal-only references are rejected everywhere, credit or not:
 *      issue/doc ids such as `JBAI-A-1658` and internal `intellij.net`
 *      hostnames.
 *
 * Run: `node scripts/check-docs.mjs [--with-tests] [--json] [--root <dir>]`
 * Exit 1 when any violation remains.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { EVENTS } from '../lib/core/events.mjs';
import { LIMIT_REGISTRY } from '../lib/core/constants/limits.mjs';
import { EXCLUDED_PATHS, PUBLIC_DOCS } from './export-public.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const SKIP_DIRS = new Set(['back']);
const DOC_EXT = new Set(['.md', '.html']);
const PUBLIC_DOC_EXT = new Set(['.md', '.html', '.css', '.js', '.txt', '.xml']);

/** Top-level published documentation files checked by D10. */
const PUBLIC_TOP_DOCS = [
    'README.md', 'CHANGELOG.md', 'STRUCTURE.md', 'GUIDELINES.md', 'TRADEMARK.md', 'LICENSE', 'secret.env.example',
];

/** Forbidden public-doc references for D10 (case-insensitive word/URL forms). */
export const PUBLIC_DOC_SILENCE_RE = /(?<![a-z0-9])jai(?![a-z0-9])|grazie|jetbrains[.\s_-]*ai/i;

/** Forbidden public-doc references for D10 (case-sensitive camelCase/PascalCase JAI identifiers). */
export const PUBLIC_DOC_SILENCE_CASE_RE = /[A-Za-z0-9_]*[a-z](?:Jai|JAI)(?:[A-Z][A-Za-z0-9_]*|(?![a-z0-9]))|(?<![a-z0-9])(?:Jai|JAI)[A-Z][A-Za-z0-9_]*/;

/**
 * Opt-in marker: a published file that credits a third party may name the
 * gateway backend. HTML and `#` comment forms; it never un-bans internal-only
 * references.
 */
export const PUBLIC_DOC_CREDIT_MARKER = /(?:<!--|#)\s*d10-allow-credit\b/i;

/** Internal-only references D10 rejects in every published file, credit or not. */
export const PUBLIC_DOC_INTERNAL_MATCHERS = Object.freeze([
    /(?<![A-Za-z0-9])(?:JBAI|JAI)-[A-Z]?-?\d+/g,
    /\b(?:[a-z0-9-]+\.)*intellij\.net\b/gi,
]);

const toPosix = (p) => p.split(sep).join('/');
const relFrom = ({ root, abs }) => toPosix(relative(root, abs));
const isExcludedPath = (rel) => EXCLUDED_PATHS.some((excluded) => rel === excluded || rel.startsWith(`${excluded}/`));

/** @param {{ dir: string, extSet?: Set<string>, out?: string[] }} [arg0] */
function walkDocs({ dir, extSet = DOC_EXT, out = [] } = {}) {
    if (!existsSync(dir)) return out;
    for (const name of readdirSync(dir)) {
        if (name.startsWith('.')) continue;
        const abs = join(dir, name);
        if (statSync(abs).isDirectory()) {
            if (!SKIP_DIRS.has(name)) walkDocs({ dir: abs, extSet, out });
        } else if (extSet.has(extname(name))) out.push(abs);
    }
    return out;
}

/**
 * Lists every published documentation file under `root`, aligned with
 * `scripts/export-public.mjs` (`PUBLIC_PATHS` / `PUBLIC_DOCS` / `EXCLUDED_PATHS`).
 * @param {{ root?: string }} [arg0]
 * @returns {string[]}
 */
export function collectPublicDocFiles({ root = ROOT } = {}) {
    /** @type {Set<string>} */
    const out = new Set();
    for (const rel of PUBLIC_TOP_DOCS) {
        if (isExcludedPath(rel)) continue;
        const abs = join(root, rel);
        if (existsSync(abs) && statSync(abs).isFile()) out.add(abs);
    }
    for (const dirName of ['skills', 'examples']) {
        for (const abs of walkDocs({ dir: join(root, dirName), extSet: new Set(['.md']) })) {
            if (!isExcludedPath(relFrom({ root, abs }))) out.add(abs);
        }
    }
    const docsDir = join(root, 'docs');
    for (const abs of walkDocs({ dir: docsDir, extSet: PUBLIC_DOC_EXT })) {
        const rel = toPosix(relative(docsDir, abs));
        if (isExcludedPath(`docs/${rel}`)) continue;
        const base = rel.split('/').pop() || '';
        if (base.startsWith('.')) continue;
        if (rel.endsWith('.md')) {
            if (PUBLIC_DOCS.has(rel)) out.add(abs);
        } else {
            out.add(abs);
        }
    }
    return [...out].sort();
}

/** @param {{ text: string, index: number }} arg0 */
function lineAt({ text, index } = {}) {
    let line = 1;
    for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
    return line;
}

/** @param {{ violations: Array<{rule: string, file: string, line: number, detail: string}>, rule: string, root?: string, file: string, text: string, index: number, detail: string }} arg0 */
function push({ violations, rule, root = ROOT, file, text, index, detail } = {}) {
    violations.push({ rule, file: relFrom({ root, abs: file }), line: lineAt({ text, index }), detail });
}

/**
 * Scans every published documentation file under `root` (D10): the gateway
 * backend may be named only in a file that carries the credit marker;
 * internal-only references are rejected everywhere.
 * @param {{ root?: string }} [arg0]
 * @returns {{ files: number, violations: Array<{rule: string, file: string, line: number, detail: string}> }}
 */
export function checkPublicDocsSilence({ root = ROOT } = {}) {
    const files = collectPublicDocFiles({ root });
    /** @type {Array<{rule: string, file: string, line: number, detail: string}>} */
    const violations = [];
    const brandMatchers = [
        new RegExp(PUBLIC_DOC_SILENCE_RE.source, 'gi'),
        new RegExp(PUBLIC_DOC_SILENCE_CASE_RE.source, 'g'),
    ];
    for (const abs of files) {
        const text = readFileSync(abs, 'utf8');
        const matchers = PUBLIC_DOC_CREDIT_MARKER.test(text)
            ? PUBLIC_DOC_INTERNAL_MATCHERS
            : [...brandMatchers, ...PUBLIC_DOC_INTERNAL_MATCHERS];
        const hits = [];
        for (const matcher of matchers) {
            const re = new RegExp(matcher.source, matcher.flags);
            for (const m of text.matchAll(re)) {
                hits.push({ index: m.index ?? 0, text: m[0] });
            }
        }
        hits.sort((a, b) => a.index - b.index);
        for (const hit of hits) {
            push({
                violations,
                rule: 'D10',
                root,
                file: abs,
                text,
                index: hit.index,
                detail: `published doc carries a forbidden reference "${hit.text}"`,
            });
        }
    }
    return { files: files.length, violations };
}

/**
 * Collects every distinct string leaf of a nested object/array registry.
 * @param {{ value: unknown, out: Set<string> }} arg0
 */
function collectStrings({ value, out } = {}) {
    if (typeof value === 'string') { out.add(value); return; }
    if (value && typeof value === 'object') for (const child of Object.values(value)) collectStrings({ value: child, out });
}

/** @param {{ argv?: string[] }} [arg0] */
function parseArgs({ argv = process.argv.slice(2) } = {}) {
    const rootIdx = argv.indexOf('--root');
    const root = rootIdx !== -1 && argv[rootIdx + 1] ? resolve(argv[rootIdx + 1]) : ROOT;
    return {
        root,
        asJson: argv.includes('--json'),
        withTests: argv.includes('--with-tests'),
    };
}

function main() {
    const { root, asJson, withTests } = parseArgs();
    const DOCS = join(root, 'docs');
    const EXAMPLES = join(root, 'examples');
    const relRoot = (abs) => relFrom({ root, abs });

    /** @type {Array<{rule: string, file: string, line: number, detail: string}>} */
    const violations = [];
    const files = walkDocs({ dir: DOCS });
    const texts = files.map((abs) => ({ abs, text: readFileSync(abs, 'utf8') }));

    const pkgPath = join(root, 'package.json');
    const pkg = existsSync(pkgPath) ? JSON.parse(readFileSync(pkgPath, 'utf8')) : null;
    const version = pkg ? String(pkg.version) : '';

    // D1 — example references resolve. A `test/examples/…` path is an audit,
    // not a showcase: it is checked by the test runner, not by this inventory.
    const EXAMPLE_REF = /(?<!test\/)examples\/[0-9A-Za-z_./-]+\.mjs/g;
    for (const { abs, text } of texts) {
        for (const m of text.matchAll(EXAMPLE_REF)) {
            if (!existsSync(join(root, m[0]))) push({ violations, rule: 'D1', root, file: abs, text, index: m.index ?? 0, detail: `missing example: ${m[0]}` });
        }
    }

    // D2 — example inventory parity with examples/README.md.
    const examplesReadme = join(EXAMPLES, 'README.md');
    if (existsSync(examplesReadme)) {
        const readme = readFileSync(examplesReadme, 'utf8');
        for (const name of readdirSync(EXAMPLES)) {
            if (!name.endsWith('.mjs')) continue;
            if (!readme.includes(name)) push({ violations, rule: 'D2', root, file: examplesReadme, text: readme, index: 0, detail: `examples/${name} is not listed` });
        }
    }

    // D3 — version parity (skip dotted numbers like 127.0.0.1). A migration
    // guide cites the historical versions by definition, so it is exempt: the
    // rule exists to catch a doc that claims to describe the CURRENT release.
    const VERSION = /(?<![\d.])0\.\d+\.\d+(?![\d.])/g;
    const VERSION_EXEMPT = new Set(['docs/MIGRATION.md']);
    if (version) {
        for (const { abs, text } of texts) {
            if (VERSION_EXEMPT.has(relRoot(abs))) {
                // The exemption covers the HISTORICAL versions a migration guide
                // cites; the guide must still name the CURRENT one, or it drifts
                // out of the release it documents.
                if (!text.includes(version)) {
                    push({ violations, rule: 'D3', root, file: abs, text, index: 0, detail: `the migration guide does not mention the current version ${version}` });
                }
                continue;
            }
            for (const m of text.matchAll(VERSION)) {
                if (m[0] !== version) push({ violations, rule: 'D3', root, file: abs, text, index: m.index ?? 0, detail: `version ${m[0]} != package.json ${version}` });
            }
        }
    }

    // D4 — lesson-count parity.
    const lessonCount = existsSync(join(DOCS, 'lessons'))
        ? readdirSync(join(DOCS, 'lessons')).filter((f) => /^lesson_\d+\.html$/.test(f)).length
        : 0;
    const COUNT_CLAIM = /(\d+)\s+(?:Tutorials|tutorials|lessons|Lessons)/g;
    // ...and the nav/cta form, which reads "Tutorials (42)".
    const PAREN_CLAIM = /(?:Tutorials|tutorials|Lessons|lessons)\s*\((\d+)\)/g;
    // The root README makes the same claim, so it is scanned here too.
    const lessonClaimTexts = existsSync(join(root, 'README.md'))
        ? [{ abs: join(root, 'README.md'), text: readFileSync(join(root, 'README.md'), 'utf8') }, ...texts]
        : texts;
    for (const { abs, text } of lessonClaimTexts) {
        for (const m of text.matchAll(COUNT_CLAIM)) {
            if (Number(m[1]) !== lessonCount) push({ violations, rule: 'D4', root, file: abs, text, index: m.index ?? 0, detail: `${m[1]} lessons claimed, ${lessonCount} exist` });
        }
        for (const m of text.matchAll(PAREN_CLAIM)) {
            if (Number(m[1]) !== lessonCount) push({ violations, rule: 'D4', root, file: abs, text, index: m.index ?? 0, detail: `nav claims Tutorials (${m[1]}), ${lessonCount} exist` });
        }
    }

    // D9 — example-count and range parity. "N examples" and an
    // `examples/ (01–NN)` range describe the numbered examples, not the file
    // count: two numbers ship a client/server pair.
    const exampleNumbers = existsSync(EXAMPLES)
        ? readdirSync(EXAMPLES).filter((f) => /^\d{2}_.+\.mjs$/.test(f)).map((f) => Number(f.slice(0, 2)))
        : [];
    const exampleCount = new Set(exampleNumbers).size;
    const exampleMax = exampleNumbers.length ? Math.max(...exampleNumbers) : 0;
    const exampleClaimTexts = existsSync(join(root, 'README.md'))
        ? [{ abs: join(root, 'README.md'), text: readFileSync(join(root, 'README.md'), 'utf8') }, ...texts]
        : texts;
    const EXAMPLE_COUNT_CLAIM = /(\d+)\s+examples\b/gi;
    const EXAMPLE_RANGE_CLAIM = /examples\/?\s*\(0\d\s*[–-]\s*(\d{2})\)/g;
    for (const { abs, text } of exampleClaimTexts) {
        for (const m of text.matchAll(EXAMPLE_COUNT_CLAIM)) {
            if (Number(m[1]) !== exampleCount) push({ violations, rule: 'D9', root, file: abs, text, index: m.index ?? 0, detail: `${m[1]} examples claimed, ${exampleCount} numbered examples exist` });
        }
        for (const m of text.matchAll(EXAMPLE_RANGE_CLAIM)) {
            if (Number(m[1]) !== exampleMax) push({ violations, rule: 'D9', root, file: abs, text, index: m.index ?? 0, detail: `the examples range ends at ${m[1]}, the last is ${exampleMax}` });
        }
    }
    // ...and the tutorials page is the only index a reader has, so every
    // example file must appear on it (34 files behind 32 numbers).
    const tutorialsAbs = join(DOCS, 'tutorials.html');
    if (existsSync(tutorialsAbs) && existsSync(EXAMPLES)) {
        const tutorialsText = readFileSync(tutorialsAbs, 'utf8');
        const exampleFiles = readdirSync(EXAMPLES).filter((f) => /^\d{2}_.+\.mjs$/.test(f)).sort();
        for (const name of exampleFiles) {
            if (!tutorialsText.includes(name)) push({ violations, rule: 'D9', root, file: tutorialsAbs, text: tutorialsText, index: 0, detail: `examples/${name} is not indexed on the tutorials page` });
        }
    }

    // D5 — no hardcoded stale test count (the README badge is checked by D6).
    const HARD_COUNT = /(\d[\d,]*)\s+passing tests/g;
    for (const { abs, text } of texts) {
        for (const m of text.matchAll(HARD_COUNT)) push({ violations, rule: 'D5', root, file: abs, text, index: m.index ?? 0, detail: `hardcoded test count "${m[0]}"` });
    }

    // D6 — the test-count badge (opt-in; runs the suite).
    let testSummary = null;
    if (withTests) {
        const run = spawnSync(process.execPath, ['--test', 'test/*.test.mjs'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
        const m = String(run.stdout).match(/tests\s+(\d+)/);
        const actual = m ? Number(m[1]) : null;
        const docsReadmeAbs = join(DOCS, 'README.md');
        const docsReadmeText = readFileSync(docsReadmeAbs, 'utf8');
        const badge = docsReadmeText.match(/badge\/tests-(\d+)/);
        const claimed = badge ? Number(badge[1]) : null;
        testSummary = { actual, claimed, exitCode: run.status };
        if (actual === null) push({ violations, rule: 'D6', root, file: docsReadmeAbs, text: docsReadmeText, index: 0, detail: 'could not read the test count from the suite' });
        else if (claimed === null) push({ violations, rule: 'D6', root, file: docsReadmeAbs, text: docsReadmeText, index: 0, detail: 'docs/README.md has no numeric test badge' });
        else if (claimed !== actual) push({ violations, rule: 'D6', root, file: docsReadmeAbs, text: docsReadmeText, index: 0, detail: `badge says ${claimed} tests, suite ran ${actual}` });
        // The badge matching the count is not enough: a suite that ran the right
        // number of tests but failed some of them must fail this gate too.
        if (run.status !== 0) {
            const failed = String(run.stdout).match(/fail\s+(\d+)/);
            push({ violations, rule: 'D6', root, file: docsReadmeAbs, text: docsReadmeText, index: 0, detail: `the suite exited ${run.status}${failed ? ` (${failed[1]} failing)` : ''} — a docs gate is not a substitute for a green suite` });
        }
    }

    // D7 — the prose event-count claim equals the EVENTS registry. The root
    // README is prose too, so it is scanned here even though the rules above
    // only walk docs/.
    const eventNames = new Set();
    collectStrings({ value: EVENTS, out: eventNames });
    const eventCount = eventNames.size;
    const readmeAbs = join(root, 'README.md');
    const claimTexts = existsSync(readmeAbs)
        ? [{ abs: readmeAbs, text: readFileSync(readmeAbs, 'utf8') }, ...texts]
        : texts;
    const EVENT_CLAIM = /(\d[\d,]*)(?:-|\s+(?:typed\s+)?)events?\b/gi;
    for (const { abs, text } of claimTexts) {
        // A number inside an HTML comment is a label, not a prose claim (the
        // lesson pages carry `<!-- 28 Events -->`). Mask the comments with
        // spaces so a reported line index still points at the right line.
        const prose = text.replace(/<!--[\s\S]*?-->/g, (comment) => ' '.repeat(comment.length));
        for (const m of prose.matchAll(EVENT_CLAIM)) {
            if (Number(m[1].replace(/,/g, '')) !== eventCount) {
                push({ violations, rule: 'D7', root, file: abs, text, index: m.index ?? 0, detail: `claims ${m[1]} events; the registry has ${eventCount}` });
            }
        }
    }

    // D8 — the "ships N bounded numbers" claim equals the registry, so adding a
    // limit without updating the doc cannot slip through.
    const limitCount = Object.keys(LIMIT_REGISTRY).length;
    const LIMIT_CLAIM = /(\d[\d,]*)\s+bounded numbers/g;
    for (const { abs, text } of texts) {
        for (const m of text.matchAll(LIMIT_CLAIM)) {
            if (Number(m[1].replace(/,/g, '')) !== limitCount) {
                push({ violations, rule: 'D8', root, file: abs, text, index: m.index ?? 0, detail: `claims ${m[1]} bounded numbers; the registry has ${limitCount}` });
            }
        }
    }

    // D9 — the root README quickstart derives the model from the provider. A
    // literal there is the one snippet every npm visitor reads: it drifts (a
    // stale model id) and it contradicts the provider-agnostic API.
    const rootReadme = join(root, 'README.md');
    if (existsSync(rootReadme)) {
        const readmeText = readFileSync(rootReadme, 'utf8');
        const quickstartAt = readmeText.indexOf('## Quickstart');
        if (quickstartAt !== -1) {
            const section = readmeText.slice(quickstartAt + '## Quickstart'.length).split(/^## /m)[0];
            const code = [...section.matchAll(/```js\n([\s\S]*?)```/g)].map((m) => m[1]).join('\n');
            if (!code.includes('getDefaultModel(')) {
                push({ violations, rule: 'D9', root, file: rootReadme, text: readmeText, index: quickstartAt, detail: 'the quickstart does not resolve the model with getDefaultModel()' });
            }
            for (const m of code.matchAll(/\.session\(\s*['"][^'"]+['"]\s*\)/g)) {
                push({ violations, rule: 'D9', root, file: rootReadme, text: readmeText, index: quickstartAt, detail: `the quickstart hardcodes a model: ${m[0].replace(/\s+/g, ' ')}` });
            }
        }
    }

    // D10 — public doc-silence policy: published docs never mention JAI / Grazie / JetBrains AI.
    const silence = checkPublicDocsSilence({ root });
    violations.push(...silence.violations);

    const counts = violations.reduce((acc, v) => { acc[v.rule] = (acc[v.rule] || 0) + 1; return acc; }, {});
    if (asJson) {
        process.stdout.write(JSON.stringify({ files: files.length, publicDocFiles: silence.files, lessonCount, version, testSummary, counts, total: violations.length, violations }, null, 2) + '\n');
    } else {
        process.stdout.write(`docs gate — ${files.length} doc file(s), ${silence.files} public doc(s), ${violations.length} violation(s)${Object.keys(counts).length ? ' ' + JSON.stringify(counts) : ''}${testSummary ? ` [tests claimed=${testSummary.claimed} actual=${testSummary.actual}]` : ''}\n`);
        for (const v of violations.slice(0, 200)) process.stdout.write(`  [${v.rule}] ${v.file}:${v.line} — ${v.detail}\n`);
        if (violations.length > 200) process.stdout.write(`  … ${violations.length - 200} more\n`);
    }
    process.exit(violations.length ? 1 : 0);
}

/**
 * `argv[1]` may be a symlinked or vanished path; compare real paths without throwing.
 * @type {(p: string) => string}
 */
const canonical = (p) => { try { return realpathSync(resolve(p)); } catch { return resolve(p); } };

const isCli = Boolean(process.argv[1]) && canonical(process.argv[1]) === canonical(fileURLToPath(import.meta.url));
if (isCli) main();

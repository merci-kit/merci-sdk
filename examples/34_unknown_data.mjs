// @ts-check
/**
 * Example 34 — Unknown data: a folder nobody described becomes a graph.
 *
 * An account team leaves and hands over its folder: exports, a CRM dump, a log,
 * a call transcript, a Czech contact list out of an old Excel, a contract annex in
 * two versions, a signed PDF, and one file that was cut off on the way. Nobody
 * says what is in it. No schema is declared anywhere in this program: the SDK
 * reads the bytes, measures what they hold, and derives the kinds, the fields and
 * the links. Nothing may get lost, and two documents may never be mixed up.
 *
 * What this shows:
 *   A — read      : `readDocuments()` takes the folder. A file without text is
 *       named, an old encoding is recognised, `inspectSources()` tells formats by
 *       parsing. No model.
 *   B — decide    : `inferShape()` derives what one record is, what identifies it
 *       and what it refers to — in any language — and says how sure that is.
 *   C — settle    : `refineShape()` lets a live model answer the open points, from
 *       the measured candidates only.
 *   D — build     : `decomposeSources()` makes one node per record; `auditDocuments()`
 *       proves that every word of every file arrived; `renderWiki()` writes it down.
 *   E — ask       : the way an application does it — `withKnowledge({ paths })` on
 *       the folder, `extract` for the PDF — and two questions no single file answers.
 *   F — promise   : adopt the shape, then add next month's file on its own: it links
 *       to last month's customers. A file of an unknown kind is read and marked;
 *       `evolve()` proposes to make it part of the promise.
 *   G — sync      : `syncCorpus()` on the folder; an edit drops only the note whose
 *       record changed.
 *   H — two versions of one annex: the same clause numbers, different values. Each
 *       document keeps its own, a link says what differs, and the old one is retired
 *       only when somebody says so.
 *   I — the rest  : values already in memory, repeated headings in prose, and a
 *       folder of wiki pages.
 *
 * The guide to all of this is docs/KNOWLEDGE.md. Example 13 covers the prose
 * corpus, a custom builder and the OKF exchange.
 *
 * Run: `node examples/34_unknown_data.mjs`
 * Needs: `PROVIDER` plus its credentials in `secret.env`.
 *
 * @version 0.32.0
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createDecisionGate, defaultDisplay, getDecisionModel, ingestDocument, initializeClient, loadCredentials, log, providerDescriptorFor } from 'merci-sdk';
import {
    auditDocuments, COUNTERPART, decomposeSources, GENERIC_PROFILE, inferShape, inspectSources, KnowledgeComponent, proposeShape, readDocuments,
    recordKinds, refineShape, renderWiki, saveGraph, syncCorpus, validateGraph,
} from 'merci-sdk/knowledge';
import { extractAndParseJson } from 'merci-sdk/json';
import { reportUsage, resolveExample, runMain, trackUsage, warnEmptyAnswer, wireClient } from './_shared/example-utils.mjs';
import { SCRATCH_DIR } from './_shared/real-tools.mjs';

const STATE_DIR = join(SCRATCH_DIR, '34-unknown-data');
const DROP_DIR = join(STATE_DIR, 'handover');
const LATER_DIR = join(STATE_DIR, 'february');
const STORE_DIR = join(STATE_DIR, 'store');
const SYNC_DIR = join(STATE_DIR, 'sync');

/** The annex as agreed, and as amended: the same clauses, two of them different.
 * @param {{days: number, fee: string}} arg0 */
const annex = ({ days, fee }) => `# Annex 2 to the Service Agreement

Between Relay Ltd. (the "Provider") and Northwind Labs (the "Customer").

## 1. Definitions

"Quota" means the number of requests the Customer may send per minute.

## 2. Payment

The Customer shall pay each invoice within ${days} days of its receipt. The fees are set out in Section 3.

## 3. Fees

| id | item | amount |
|---|---|---|
| F-1 | Monthly fee | ${fee} |
| F-2 | Extra seat | 15 EUR |
| F-3 | Setup | 400 EUR |

## 4. Termination

Either party may terminate this Annex with three months' notice.
`;

/**
 * A one-page PDF, the way a signed scan sits in such a folder: its text is not
 * readable as text.
 * @param {{lines: Array<string>}} arg0
 */
function pdfOf({ lines }) {
    const page = `BT /F1 14 Tf 60 760 Td 24 TL ${lines.map((line) => `(${line}) Tj T*`).join(' ')} ET`;
    const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>', `<< /Length ${page.length} >>\nstream\n${page}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
    let body = '%PDF-1.4\n';
    const offsets = objects.map((object, index) => { const at = body.length; body += `${index + 1} 0 obj\n${object}\nendobj\n`; return at; });
    return `${body}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`;
}

/** Text in the encoding a Czech Excel still exports. @param {{text: string}} arg0 */
function windows1250({ text }) {
    const table = new Map(Array.from({ length: 128 }, (_, index) => [new TextDecoder('windows-1250').decode(Uint8Array.of(index + 128)), index + 128]));
    return Uint8Array.from([...text].map((char) => table.get(char) ?? char.charCodeAt(0)));
}

/** The handover folder. Nothing below is described to the SDK.
 * @type {Record<string, string|Uint8Array>} */
const DROP = {
    // A ticket export whose name says nothing. T-105 points at a customer nobody has.
    'exports/export-2026-01.csv': `ticket_id,customer_id,state,subject,summary
T-101,C-7,open,Quota errors,Requests are rejected at noon
T-102,C-3,closed,Wrong invoice,The total is off by one
T-103,C-9,open,Slow exports,The nightly job overruns
T-104,C-7,closed,Password reset,The mail never arrives
T-105,C-404,open,Unknown caller,No contract could be found
T-106,C-3,open,Quota errors,Bursts are cut off early
T-107,C-9,closed,New seat,Please add one more user
T-108,C-5,open,Broken link,The status page is gone
T-109,C-7,open,Audit request,Who changed the plan
T-110,C-5,closed,Refund,The seat was billed twice
`,
    // An API dump: a wrapper object, and an account manager embedded in every row.
    'exports/crm.json': JSON.stringify({
        generated: '2026-01-31', customers: [
            { id: 'C-3', name: 'Halden Freight', tier: 'silver', manager: { id: 'M-1', name: 'Ines Okafor' } },
            { id: 'C-5', name: 'Birch & Lowe', tier: 'silver', manager: { id: 'M-2', name: 'Tomas Reyl' } },
            { id: 'C-7', name: 'Northwind Labs', tier: 'gold', manager: { id: 'M-2', name: 'Tomas Reyl' } },
            { id: 'C-9', name: 'Orrery Books', tier: 'gold', manager: { id: 'M-1', name: 'Ines Okafor' } },
        ],
    }, null, 2),
    // Czech headings, semicolons, and an encoding from before UTF-8.
    'exports/kontakty.csv': windows1250({ text: `číslo;jméno;telefon;firma
K-01;Jiří Dvořák;+420 601 111 222;Halden Freight
K-02;Žaneta Šťastná;+420 602 333 444;Northwind Labs
K-03;Tomáš Říha;+420 603 555 666;Orrery Books
K-04;Pavel Němec;+420 604 777 888;Northwind Labs
` }),
    // Truncated on the way.
    'exports/partners.json': '[{"id": "P-1", "mail": "partner@example.com"},',
    // Somebody noted the rollout above the first entry; one error brought a stack trace.
    'operations/gateway.log': `Gateway 4.2 rolled out at 11:40, change CHG-2207: burst limit lowered
2026-01-30T11:58:02Z WARN limit reached customer=C-7 status=429 service=ingest
2026-01-30T11:58:09Z INFO request served customer=C-3 status=200 service=ingest
2026-01-30T12:01:44Z WARN limit reached customer=C-7 status=429 service=ingest
2026-01-30T12:03:10Z ERROR upstream timeout customer=C-9 status=504 service=reports
    at ReportsClient.fetch (reports.js:88)
2026-01-30T12:07:31Z INFO request served customer=C-5 status=200 service=reports
`,
    // A mapping, keyed by service name, with the one thing people look for in a comment.
    'operations/services.yaml': `# On call since January: Petra Novak
ingest:
  owner: Platform
  quota: 600
reports:
  owner: Analytics
  quota: 60
billing:
  owner: Finance
  quota: 120
`,
    'notes/call-northwind.txt': `Call with Northwind Labs, 30 January
Tomas: Your exports stopped at noon?
Zaneta: Yes, every request came back with 429.
Tomas: We lowered a limit that morning.
Zaneta: Then please raise it, we pay for more.
Tomas: I will open a ticket today.
Zaneta: Thank you.
`,
    'contracts/annex-2-signed.md': annex({ days: 30, fee: '900 EUR' }),
    'contracts/annex-2-amended.md': annex({ days: 14, fee: '1050 EUR' }),
    'contracts/master-agreement.pdf': pdfOf({ lines: ['Master Service Agreement MSA-4471', 'Guaranteed monthly availability: 99.95 percent.', 'Signed in Prague on 12 January 2026.'] }),
    // What a Mac leaves in every folder.
    '.DS_Store': Uint8Array.of(0, 0, 0, 1),
};
const FILES = Object.keys(DROP).filter((name) => !name.startsWith('.'));
const QUESTIONS = {
    trail: 'Which gold-tier customer was rejected with status 429, who is their account manager, which team owns the service that rejected them, and what are the ids of their open tickets?',
    margins: 'What monthly availability does the signed master agreement guarantee, and which change number was rolled out on the gateway shortly before the first request was rejected?',
};

/** @param {{files: Record<string, string|Uint8Array>, dir: string}} arg0 */
async function writeAll({ files, dir }) {
    for (const [name, data] of Object.entries(files)) {
        await mkdir(dirname(join(dir, name)), { recursive: true });
        await writeFile(join(dir, name), data);
    }
}

/**
 * Text for a document that has none. A provider that accepts PDFs transcribes
 * it; elsewhere a converter does — here a few lines that read this simple PDF,
 * in an application `pdftotext` or a library.
 * @param {{client: any, provider: any, model: string}} arg0
 * @returns {(arg0: {path: string, name: string}) => Promise<string>}
 */
function extractor({ client, provider, model }) {
    /** @type {Map<string, Promise<string>>} */
    const done = new Map();
    const convert = async (/** @type {{path: string}} */ { path }) => [...(await readFile(path, 'latin1')).matchAll(/\(([^()]*)\) Tj/g)].map((match) => match[1]).join('\n\n');
    const read = async (/** @type {{path: string, name: string}} */ { path, name }) => {
        if (providerDescriptorFor({ provider })?.capabilities.pdfMedia) {
            try {
                const text = await ingestDocument({ client, model, path });
                log.event({ type: 'extracted', payload: { name, by: `ingestDocument(${model})`, chars: text.length } });
                return text;
            } catch (error) {
                log.warn({ m: `${model} could not read ${name} (${/** @type {Error} */ (error).message}); converting it locally` });
            }
        }
        const text = await convert({ path });
        log.event({ type: 'extracted', payload: { name, by: 'a local converter', chars: text.length } });
        return text;
    };
    // Every component below meets the same PDF; it is read once.
    return ({ path, name }) => { if (!done.has(path)) done.set(path, read({ path, name })); return /** @type {Promise<string>} */ (done.get(path)); };
}

/**
 * The model that settles open points. `refineShape` needs one method, `choose`:
 * a `DecisionGate` has it, and a chat model stands in where the provider has no
 * decision wire or refuses the call (decision models are often billed apart from
 * chat). Either way an answer outside the options changes nothing.
 * @param {{client: any, provider: any, model: string, asked: Array<string>}} arg0
 * @returns {Parameters<typeof refineShape>[0]['gate']}
 */
function shapeGate({ client, provider, model, asked }) {
    const decisionModel = getDecisionModel({ provider });
    const live = Boolean(providerDescriptorFor({ provider })?.models.decision) && typeof client.decisions?.ask === 'function';
    log.option({ name: 'shape.gate', value: live ? decisionModel : model, source: live ? 'createDecisionGate({ ask })' : 'a chat model behind choose()' });
    let gate = live ? createDecisionGate({ seam: 'example-34', ask: async ({ state, questions }) => client.decisions.ask({ model: decisionModel, state, questions }) }) : null;
    return {
        choose: async ({ state, question }) => {
            const options = Object.keys(question.criteria ?? {});
            /** @type {{choice: string|null, escalated?: boolean, reason?: string|null}} */
            let answer = { choice: null };
            if (gate) {
                answer = await gate.choose({ state, question });
                if (answer.reason === 'error') {
                    log.warn({ m: `the decision model ${decisionModel} refused the call (see decisions_error above); asking ${model} instead` });
                    gate = null;
                }
            }
            if (!gate) {
                const reply = String(await client.session(model)
                    .withSystemMessage('You name things in data. Reply with ONE JSON object and nothing else: {"choice": "<one of the options, verbatim>"}')
                    .run({ initialInput: JSON.stringify({ question: question.instructions, options, evidence: state }), options: defaultDisplay() }));
                const parsed = extractAndParseJson({ input: reply });
                const choice = parsed.success ? /** @type {{choice?: unknown}} */ (parsed.data ?? {}).choice : null;
                answer = { choice: typeof choice === 'string' ? choice : null };
            }
            asked.push(`${question.instructions} → ${answer.choice ?? 'no usable answer'}${answer.escalated ? ' (not certain enough, measured choice kept)' : ''}`);
            return answer;
        },
    };
}

async function main() {
    const { provider, defaultModel } = resolveExample();
    const { client } = await initializeClient({ provider, options: loadCredentials({ provider }) });
    wireClient({ client });
    const usage = trackUsage({ client });

    log.header({ t: `Example 34 — Unknown data: a folder nobody described becomes a graph (${provider})` });
    await rm(STATE_DIR, { recursive: true, force: true });
    await writeAll({ files: DROP, dir: DROP_DIR });
    log.option({ name: 'handover', value: DROP_DIR, source: `${FILES.length} files in ${new Set(FILES.map((name) => dirname(name))).size} folders, no schema` });
    log.option({ name: 'store', value: STORE_DIR, source: 'saveGraph({ dir }) + renderWiki({ dir })' });

    let checks = 0;
    let failures = 0;
    /** @param {{name: string, ok: boolean, detail?: string}} arg0 */
    const check = ({ name, ok, detail = '' }) => {
        checks++;
        if (!ok) failures++;
        log.check({ name, passed: ok, detail });
    };

    // ── A: what is in this folder? ──────────────────────────────────────────
    log.section({ t: 'A — read: the folder, every file in it, and what each one is' });
    const sources = readDocuments({ paths: [DROP_DIR] });
    const report = inspectSources({ sources });
    for (const source of report.sources) log.event({ type: 'source', payload: { name: source.name, format: source.format, why: source.warning ?? source.why } });
    for (const { name, note } of sources) if (note) log.event({ type: 'note', payload: { name, note } });
    for (const entry of report.collections) log.event({ type: 'collection', payload: { id: entry.id, records: entry.count, fields: Object.keys(entry.fields).join(',') } });
    for (const link of report.links.filter((entry) => entry.named)) log.event({ type: 'link', payload: { from: `${link.from}.${link.field}`, to: `${link.to}.${link.key}`, matched: `${Math.round(link.inclusion * 100)}%` } });
    const formats = Object.fromEntries(report.sources.map((source) => [source.name, source.format]));
    const named = (/** @type {string} */ name) => sources.find((source) => source.name === name);
    check({ name: 'A: the folder means every file in it, at any depth', ok: sources.map((source) => source.name).sort().join() === FILES.map((name) => basename(name)).sort().join(), detail: `${sources.length} documents; .DS_Store is the system's` });
    check({ name: 'A: every format was recognised by parsing it', ok: Object.entries({ 'export-2026-01.csv': 'delimited', 'kontakty.csv': 'delimited', 'crm.json': 'json', 'gateway.log': 'lines', 'call-northwind.txt': 'lines', 'services.yaml': 'yaml', 'annex-2-signed.md': 'text' }).every(([name, format]) => formats[name] === format), detail: Object.entries(formats).map((entry) => entry.join('=')).join(' ') });
    check({ name: 'A: the PDF does not stop the batch; it is named as unread', ok: Boolean(named('master-agreement.pdf')?.unread) && sources.filter((source) => source.unread).length === 1, detail: named('master-agreement.pdf')?.unread });
    check({ name: 'A: an old encoding is read with its accents, and flagged', ok: Boolean(named('kontakty.csv')?.text.includes('Žaneta Šťastná')) && Boolean(named('kontakty.csv')?.note), detail: named('kontakty.csv')?.note });
    check({ name: 'A: the file that was cut off is named, not guessed at', ok: Boolean(report.sources.find((source) => source.name === 'partners.json')?.warning), detail: report.sources.find((source) => source.name === 'partners.json')?.warning });
    check({ name: 'A: a link across two files was measured', ok: report.links.some((link) => link.field === 'customer_id' && link.to === 'crm/customers'), detail: 'export.customer_id → crm/customers.id' });

    // ── B: what shape fits it? ──────────────────────────────────────────────
    log.section({ t: 'B — decide: what one record is, what identifies it, what it refers to, and how sure that is' });
    const inferred = inferShape({ report });
    for (const entry of inferred.collections) log.event({ type: 'shape', payload: { data: entry.id, kind: entry.kind, identity: entry.key ?? '—', label: entry.label ?? '—', relations: entry.relations.map((relation) => `${relation.rel}→${relation.to}`).join(',') || '—', records: entry.count, confidence: entry.confidence } });
    for (const { id, doubts } of inferred.collections) for (const doubt of doubts) log.event({ type: 'doubt', payload: { about: id, doubt } });
    const shapeOf = (/** @type {string} */ id) => inferred.collections.find((entry) => entry.id === id);
    const kinds = new Set(inferred.collections.map((entry) => entry.kind));
    check({ name: 'B: kinds are named by the data', ok: ['ticket', 'customer', 'manager', 'service', 'fee'].every((kind) => kinds.has(kind)), detail: [...kinds].join(',') });
    check({ name: 'B: an uninformative file name is overruled by the key', ok: shapeOf('export')?.kind === 'ticket', detail: 'export-2026-01.csv holds ticket_id, so its records are tickets' });
    check({ name: 'B: Czech columns are understood by what they hold', ok: shapeOf('kontakty')?.key === 'číslo' && shapeOf('kontakty')?.label === 'jméno' && Boolean(shapeOf('kontakty')?.relations.some((relation) => relation.field === 'firma' && relation.to === 'crm/customers')), detail: 'číslo identifies a contact, jméno names it, firma is a customer' });
    check({ name: 'B: a shape read from few records says so', ok: inferred.collections.every((entry) => entry.confidence !== 'high'), detail: inferred.collections.map((entry) => `${entry.kind}=${entry.confidence}(${entry.count})`).join(' ') });

    // ── C: a model settles what is left ─────────────────────────────────────
    log.section({ t: 'C — settle: a live model answers the open points, from the measured candidates only' });
    /** @type {Array<string>} */
    const asked = [];
    for (const open of inferred.decisions) log.event({ type: 'open point', payload: { about: open.collection, aspect: open.aspect, options: open.options.join(' | '), measured: open.chosen } });
    const shape = await refineShape({ shape: inferred, report, gate: shapeGate({ client, provider, model: defaultModel, asked }) });
    for (const line of asked) log.event({ type: 'settled', payload: { answer: line } });
    check({ name: 'C: the model was asked only about open points', ok: asked.length >= 1 && asked.length <= inferred.decisions.length, detail: `${asked.length} question(s)` });
    const settled = shape.decisions.filter((decision) => decision.settled).length;
    const answered = asked.filter((line) => !line.includes('no usable answer')).length;
    check({ name: 'C: the model really answered', ok: answered >= 1, detail: `${answered} of ${asked.length} answered; ${settled} settled, ${asked.length - settled} kept the measured choice` });
    check({ name: 'C: every settled value is a measured candidate', ok: shape.decisions.every((decision) => decision.options.includes(decision.chosen)), detail: shape.decisions.map((decision) => `${decision.aspect}=${decision.chosen}`).join(' ') });
    const invented = await refineShape({ shape: inferred, report, gate: { choose: async () => ({ choice: 'something_else' }) } });
    check({ name: 'C: an invented answer changes nothing', ok: JSON.stringify(invented) === JSON.stringify(inferred) });

    // ── D: graph, proof and wiki ────────────────────────────────────────────
    log.section({ t: 'D — build: one node per record, every word accounted for, one wiki table per kind' });
    const proposal = proposeShape({ shape, report, base: GENERIC_PROFILE });
    for (const warning of proposal.warnings ?? []) log.event({ type: 'warning', payload: { message: warning } });
    const graph = decomposeSources({ sources, shape, profile: proposal.profile, title: 'Account handover' });
    const validation = validateGraph({ graph });
    for (const entry of recordKinds({ graph })) log.event({ type: 'record kind', payload: { kind: entry.kind, records: entry.nodes.length, fields: entry.fields.join(','), relations: entry.relations.map(({ rel, to }) => `${rel}→${to}`).join(',') || '—' } });
    for (const finding of validation.findings) log.event({ type: finding.code, payload: { severity: finding.severity, message: finding.message } });
    const audit = auditDocuments({ graph, sources });
    for (const document of audit.documents) log.event({ type: 'audit', payload: { name: document.name, status: document.status, words: document.words, missing: document.missing.length } });
    check({ name: 'D: every word of every readable file is in the graph', ok: audit.documents.every((document) => document.status === (document.name.endsWith('.pdf') ? 'unread' : 'complete')), detail: `${audit.documents.reduce((sum, document) => sum + document.words, 0)} words; the PDF is reported, not forgotten` });
    const margin = (/** @type {string} */ name) => graph.nodes.find((node) => node.kind === 'document' && node.source?.sourceId === named(name)?.id)?.text ?? '';
    check({ name: 'D: what fits no record is kept with its line', ok: margin('gateway.log').includes('line 1: Gateway 4.2') && margin('services.yaml').includes('Petra Novak') && margin('call-northwind.txt').includes('30 January'), detail: margin('gateway.log').split('\n').at(-1) });
    const ticket = graph.nodes.find((node) => node.fields?.ticket_id === 'T-101');
    check({ name: 'D: a record keeps its data, and knows its document', ok: ticket?.fields?.state === 'open' && ticket.fields.customer_id === 'C-7' && ticket.source?.sourceId === named('export-2026-01.csv')?.id, detail: `${ticket?.source?.key} in ${named('export-2026-01.csv')?.name}: ${JSON.stringify(ticket?.fields)}` });
    check({ name: 'D: a manager embedded in four rows became two people', ok: graph.nodes.filter((node) => node.kind === 'manager').length === 2 });
    check({ name: 'D: a reference to nobody stays visible', ok: graph.edges.some((edge) => edge.unresolved && edge.targetAnchor === 'C-404'), detail: 'T-105 → C-404 is an unresolved edge' });
    check({ name: 'D: the graph is valid, and says which files need a look', ok: validation.summary.errors === 0 && ['master-agreement.pdf', 'kontakty.csv', 'partners.json'].every((name) => validation.findings.some((finding) => finding.code === 'source-incomplete' && finding.message.includes(name))), detail: `status=${validation.status}` });
    await saveGraph({ dir: STORE_DIR, graph });
    renderWiki({ graph, dir: STORE_DIR });
    const table = await readFile(join(STORE_DIR, 'wiki', 'kinds', 'ticket.md'), 'utf8');
    log.info({ m: `wiki/kinds/ticket.md\n${log.indent({ text: table.split('\n').slice(0, 8).join('\n') })}` });
    check({ name: 'D: the wiki table has the columns this data has', ok: ['ticket_id', 'customer_id', 'state', 'subject'].every((name) => table.includes(name)) });

    // ── E: the same in an application ───────────────────────────────────────
    log.section({ t: 'E — ask: a session on the folder, and two questions no single file answers' });
    const extract = extractor({ client, provider, model: defaultModel });
    /** @param {{question: string, label: string}} arg0 */
    const ask = async ({ question, label }) => {
        const session = client.session(defaultModel)
            .withKnowledge({ dir: join(STATE_DIR, 'session'), paths: [DROP_DIR], extract, preload: true })
            .withSystemMessage('Answer only from the knowledge graph. Use knowledge_query to follow links between records until every part is answered; a record lists its relations, and a document node holds what stands outside its records. Then answer in one short paragraph with names and ids.')
            .withExecute({ options: { rules: { task: 'deny' } } });
        log.user({ m: question });
        const answer = String(await session.run({ initialInput: question, options: { ...defaultDisplay(), maxConsecutiveEmpty: 4 } }));
        warnEmptyAnswer({ answer, label });
        return answer;
    };
    const trail = await ask({ question: QUESTIONS.trail, label: 'the trail through four files' });
    check({ name: 'E: the customer comes from the log and the CRM', ok: /Northwind/i.test(trail), detail: log.truncate({ text: trail, n: 200 }) });
    check({ name: 'E: the manager comes from the embedded entity', ok: /Reyl/i.test(trail) });
    check({ name: 'E: the owner comes from the YAML mapping', ok: /Platform/i.test(trail) });
    check({ name: 'E: the open tickets come from the CSV', ok: /T-101/.test(trail) && /T-109/.test(trail) });
    const margins = await ask({ question: QUESTIONS.margins, label: 'the PDF and the note above the log' });
    check({ name: 'E: the availability comes from the PDF', ok: /99[.,]95/.test(margins), detail: log.truncate({ text: margins, n: 200 }) });
    check({ name: 'E: the change comes from a line no record holds', ok: /CHG-2207/.test(margins) });

    // ── F: turn the measurement into a promise ──────────────────────────────
    log.section({ t: 'F — promise: adopt the shape, then add what comes later, one file at a time' });
    const component = new KnowledgeComponent({ dir: join(STATE_DIR, 'adopted'), extract });
    const { unread, nodes } = await component.ingest({ surface: 'document', input: DROP_DIR });
    check({ name: 'F: with `extract` no document is left unread', ok: unread.length === 0, detail: `${nodes} nodes from ${FILES.length} files` });
    await component.save();
    const adopted = await component.adopt();
    log.option({ name: 'ontology.version', value: adopted.version, source: 'component.adopt() — kinds, relations and the shape' });

    const later = new KnowledgeComponent({ dir: join(STATE_DIR, 'adopted'), ontology: 'adopted' });
    await writeAll({ files: {
        'export-2026-02.csv': 'ticket_id,customer_id,state,subject,summary,channel\nT-201,C-5,open,Login loop,The page reloads forever,phone\nT-202,C-7,open,Quota errors,Still rejected at noon,mail\n',
        'fleet.csv': 'plate,model,mileage\nAB-1,Van,12000\nAB-2,Truck,88000\n',
    }, dir: LATER_DIR });
    await later.ingest({ surface: 'document', input: join(LATER_DIR, 'export-2026-02.csv') });
    const grown = await later.graph();
    const fresh = grown.nodes.find((node) => node.fields?.ticket_id === 'T-202');
    const customer = grown.nodes.find((node) => node.id === grown.edges.find((edge) => edge.from === fresh?.id && edge.rel === 'customer' && !edge.unresolved)?.to);
    check({ name: 'F: next month’s file alone links to last month’s customer', ok: fresh?.kind === 'ticket' && customer?.fields?.name === 'Northwind Labs', detail: `${fresh?.id} → ${customer?.id}` });
    check({ name: 'F: a new column is data, not a schema change', ok: fresh?.fields?.channel === 'mail' && (await later.save()).status !== 'fail' });
    await later.ingest({ surface: 'document', input: join(LATER_DIR, 'fleet.csv') });
    const widened = await later.graph();
    check({ name: 'F: a file of an unknown kind is read all the same, and marked', ok: widened.nodes.filter((node) => node.kind === 'fleet').length === 2 && widened.ontology?.status === 'extended', detail: `ontology.status=${widened.ontology?.status}` });
    const { changes, expected } = await later.evolve({ sources: readDocuments({ paths: [DROP_DIR, LATER_DIR] }) });
    for (const entry of changes) log.event({ type: `shape ${entry.change}`, payload: { data: entry.collection, detail: entry.detail } });
    check({ name: 'F: the review lists the new column and the new kind', ok: changes.some((entry) => entry.collection === 'export' && entry.detail.includes("'channel'")) && changes.some((entry) => entry.collection === 'fleet' && entry.change === 'added'), detail: `${changes.length} change(s)` });
    const extended = await later.adopt({ expected });
    check({ name: 'F: adopting makes them part of the promise', ok: extended.version === adopted.version + 1 && (await later.save()).status !== 'fail', detail: `ontology version ${extended.version}` });

    // ── G: the folder changes ───────────────────────────────────────────────
    log.section({ t: 'G — sync: an edited record drops the note about it, and only that note' });
    const first = await syncCorpus({ dir: SYNC_DIR, paths: [DROP_DIR] });
    const idOf = (/** @type {string} */ id) => String(first.graph.nodes.find((node) => node.fields?.ticket_id === id)?.id);
    await new KnowledgeComponent({ dir: SYNC_DIR }).save({ args: { nodes: ['T-101', 'T-103'].map((id) => ({ id: `note-${id}`, kind: 'note', label: `call back about ${id}`, derivedFrom: [idOf(id)] })) } });
    check({ name: 'G: an unchanged folder costs nothing', ok: (await syncCorpus({ dir: SYNC_DIR, paths: [DROP_DIR] })).reused === true });
    const ledger = 'exports/export-2026-01.csv';
    await writeAll({ files: { [ledger]: String(DROP[ledger]).replace('T-101,C-7,open', 'T-101,C-7,closed') }, dir: DROP_DIR });
    const second = await syncCorpus({ dir: SYNC_DIR, paths: [DROP_DIR] });
    const notes = second.graph.nodes.filter((node) => node.kind === 'note').map((node) => node.id);
    check({ name: 'G: the note on the closed ticket is gone, the other survives', ok: notes.join() === 'note-T-103', detail: `kept=${second.derived.kept} dropped=${second.derived.dropped}` });

    // ── H: one annex, two documents ─────────────────────────────────────────
    log.section({ t: 'H — documents: the same clause numbers, different values, never mixed' });
    const annexes = ['signed', 'amended'].map((name) => join(DROP_DIR, 'contracts', `annex-2-${name}.md`));
    const contract = new KnowledgeComponent({ persist: false, ontology: 'auto' });
    await contract.ingest({ surface: 'document', input: annexes });
    const both = await contract.graph();
    const documentOf = (/** @type {{source?: {sourceId: string}}|undefined} */ node) => both.sources.find((source) => source.id === node?.source?.sourceId)?.name;
    const fees = both.nodes.filter((node) => node.source?.key === 'F-1');
    check({ name: 'H: F-1 is one fee in each document', ok: fees.map((node) => `${documentOf(node)}=${node.fields?.amount}`).join() === 'annex-2-signed.md=900 EUR,annex-2-amended.md=1050 EUR', detail: fees.map((node) => `${documentOf(node)}: ${node.fields?.amount}`).join('; ') });
    const byId = new Map(both.nodes.map((node) => [node.id, node]));
    const references = both.edges.filter((edge) => edge.rel === 'references');
    check({ name: 'H: "Section 3" means the section of the same document', ok: references.length === 2 && references.every((edge) => !edge.unresolved && documentOf(byId.get(edge.from)) === documentOf(byId.get(edge.to))), detail: references.map((edge) => `${edge.from} → ${edge.to}`).join('; ') });
    const counterparts = both.edges.filter((edge) => edge.rel === COUNTERPART);
    for (const edge of counterparts) log.event({ type: COUNTERPART, payload: { from: edge.from, to: edge.to, note: edge.note } });
    const noteOn = (/** @type {string} */ start) => counterparts.find((edge) => edge.note?.startsWith(start))?.note ?? '';
    check({ name: 'H: a table row is linked to its counterpart, with what differs', ok: noteOn('F-1').includes('1050 EUR here, 900 EUR there'), detail: noteOn('F-1') });
    check({ name: 'H: so is a clause of plain text', ok: noteOn('2. Payment').includes('within 14 days') && noteOn('2. Payment').includes('within 30 days') && noteOn('4. Termination').endsWith('the same'), detail: log.truncate({ text: noteOn('2. Payment'), n: 160 }) });
    const current = both.nodes.filter((node) => node.supersededBy || node.status === 'deprecated').length;
    const { retired } = await contract.supersede({ versions: [annexes] });
    check({ name: 'H: a document is retired only once somebody says it was replaced', ok: current === 0 && retired === both.nodes.filter((node) => documentOf(node) === 'annex-2-signed.md').length, detail: `${retired} node(s) of annex-2-signed.md` });

    // ── I: not only files ───────────────────────────────────────────────────
    log.section({ t: 'I — the rest: values in memory, prose, and a folder of pages' });
    const live = new KnowledgeComponent({ persist: false });
    // A tool result or an API response needs no file.
    await live.ingest({ surface: 'data', input: { name: 'deployments', data: [{ id: 'D-1', env: 'prod', ok: true }, { id: 'D-2', env: 'test', ok: false }] } });
    check({ name: 'I: a value the session holds is shaped like a file', ok: (await live.graph()).nodes.filter((node) => node.kind === 'deployment').length === 2 });

    await writeAll({ files: {
        'decisions.md': ['Queue', 'Cache', 'Region'].map((topic, index) => `## ADR-${index + 1}: ${topic}\nStatus: ${index === 1 ? 'rejected' : 'accepted'}\n\nWhy the ${topic.toLowerCase()} matters.\n`).join('\n'),
        'pages/people/ines.md': '---\nrole: manager\nteam: "[[support]]"\n---\n# Ines Okafor\n',
        'pages/people/tomas.md': '---\nrole: manager\nteam: "[[support]]"\n---\n# Tomas Reyl\n',
        'pages/teams/support.md': '# Support\nLead: [[ines]]\n',
        'pages/teams/platform.md': '# Platform\nLead: [[tomas]]\n',
    }, dir: STATE_DIR });
    const prose = await new KnowledgeComponent({
        persist: false, ontology: 'auto', surfaces: ['document', 'wiki'],
        seed: { document: join(STATE_DIR, 'decisions.md'), wiki: { dir: join(STATE_DIR, 'pages') } },
    }).graph();
    const records = prose.nodes.filter((node) => node.kind === 'adr');
    check({ name: 'I: repeated headings became a kind, repeated labels its fields', ok: records.length === 3 && records[1].fields?.Status === 'rejected', detail: records.map((node) => `${node.label} (${node.fields?.Status})`).join('; ') });
    check({ name: 'I: page kinds and links come from the folders and the front matter', ok: prose.nodes.filter((node) => node.kind === 'team').length === 2 && prose.edges.filter((edge) => edge.rel === 'lead' && !edge.unresolved).length === 2, detail: [...new Set(prose.edges.map((edge) => edge.rel))].join(',') });

    reportUsage({ provider, usage });
    log.totals({ entries: { checks, failed: failures } });
    if (failures === 0) log.success({ m: 'Nobody described the folder. The graph, the wiki and the answers came from what was in it, and nothing of it is missing.' });
    else log.warn({ m: `${failures}/${checks} live check(s) failed — inspect the log above.` });
}

runMain({ mainFn: main });

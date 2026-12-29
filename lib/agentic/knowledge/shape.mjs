// @ts-check
/**
 * @file Shape — decide how measured data becomes a graph, then decompose it.
 * @version 0.32.0
 *
 * @description
 * The second half of "look at the data, then decide the shape":
 *
 *   inspectSources()   measures (inspect.mjs)
 *   inferShape()       adapts a template to each measured collection: its kind,
 *                      key, label, prose and relations all come from the report
 *   refineShape()      optionally lets a model settle what the measurement left
 *                      open, and only among the measured candidates
 *   decomposeSources() applies the shape and returns an ordinary graph
 *
 * The templates are three ways of reading, not three schemas:
 *   records   collections of records — tables, JSON, YAML, XML, logs;
 *   outline   prose — headings, blocks, recurring labels (over `buildGraph`);
 *   pages     a markdown directory — page kinds, page fields, page links.
 *
 * A shape is plain JSON. It is recorded with the ontology when adopted, so later
 * data is decomposed the way that was reviewed, and data that no longer fits is
 * refused by name instead of being bent into the old vocabulary. `evolveShape`
 * extends an adopted shape from newer data; the result is again only a proposal.
 */

import { createHash } from 'node:crypto';
import { ConfigurationError } from '../../core/errors.mjs';
import { LIMITS } from '../../core/limit-config.mjs';
import { choiceQuestion } from '../../messaging/decision.mjs';
import { buildGraph, headingList, nodeKey, slug, sourceSha } from './build.mjs';
import { LABEL_LINE, MAPPING_KEY, WRAPPER, collectRecords, inspectSources, keyScore, knownId, leavesOf, overlap, proseTables, singular, wordKey } from './inspect.mjs';
import { COUNTERPART, linkDocuments } from './link.mjs';
import { keepRemainder } from './documents.mjs';
import { GENERIC_PROFILE, KNOWLEDGE_SCHEMA, normalizeText, statsOf } from './model.mjs';
import { parseFrontmatter } from './okf.mjs';
import { ontologySha, profileSources, proposeOntology } from './profile.mjs';

/** @typedef {import('./model.mjs').KnowledgeNode} KnowledgeNode */
/** @typedef {import('./model.mjs').KnowledgeEdge} KnowledgeEdge */
/** @typedef {import('./model.mjs').KnowledgeGraph} KnowledgeGraph */
/** @typedef {import('./inspect.mjs').StructureReport} StructureReport */
/** @typedef {import('./inspect.mjs').CollectionReport} CollectionReport */
/** @typedef {import('./inspect.mjs').InspectableSource} InspectableSource */
/** @typedef {import('./inspect.mjs').RecordRef} RecordRef */

/** The ways of reading a shape can choose from. */
export const SHAPE_TEMPLATES = Object.freeze(['records', 'outline', 'pages']);

/**
 * How one collection becomes nodes.
 * @typedef {Object} CollectionShape
 * @property {string} id - the collection's path in the data
 * @property {'records'} template
 * @property {string} kind
 * @property {number} count
 * @property {string|null} key - the identifying field, or `@key` for a dictionary
 * @property {string|null} label
 * @property {string|null} entity - the parent field that embeds these records, which names the relation to them
 * @property {Array<string>} text - prose fields, which become the node text
 * @property {Array<string>} fields
 * @property {{field: string, kinds: Record<string, string>}|null} variants - a field that splits the collection into kinds
 * @property {Array<RelationShape>} relations
 * @property {'high'|'medium'|'low'} confidence - how much data stands behind this reading, not how good the data is
 * @property {Array<string>} doubts - what a reviewer should check before trusting it
 * @property {string} why
 */

/** `inclusion` is the matching share of `values` distinct values.
 * @typedef {{field: string, rel: string, to: string, key: string, inclusion: number, values: number}} RelationShape */

/** @typedef {{families: Array<{level: number, word: string, kind: string, support: number, via: 'prefix'|'siblings', parent?: string}>, labels: Array<string>, blocks: Array<string>}} OutlineShape */
/** @typedef {{kinds: Record<string, string>, by: string, support: Record<string, number>, fields: Array<string>, relations: Record<string, string>}} PagesShape */

/** One point the measurement left open, with the only answers allowed. `settled`
 * marks a point a model really answered; without it `chosen` is the measurement's
 * own default, also when the call failed. `skipped` marks one never asked because
 * the pass had reached its limit. `relation` is what 'reference' would add.
 * @typedef {{collection: string, aspect: 'kind'|'label'|'relation', field?: string, relation?: RelationShape, question: string, options: Array<string>, chosen: string, settled?: boolean, skipped?: boolean}} ShapeDecision */

/** One way newer data moved an adopted shape. `differs` is reported, not applied.
 * @typedef {{collection: string, change: 'added'|'refitted'|'extended'|'differs', detail: string}} ShapeChange */

/**
 * @typedef {Object} KnowledgeShape
 * @property {string} schema
 * @property {Array<{name: string, format: string, template: string, why: string, warning?: string}>} sources
 * @property {Array<CollectionShape>} collections
 * @property {OutlineShape|null} outline
 * @property {PagesShape|null} pages
 * @property {Array<ShapeDecision>} decisions
 */

/** Kinds the SDK gives a structural meaning; a record may not take one. */
const RESERVED_KINDS = new Set(['document', 'section', 'subsection', 'paragraph']);
/** Names that usually hold a human title. A hint: any distinct short text can win. */
const TITLE_FIELD = /(?:^|[._])(?:name|title|label|subject|headline|summary|question)$/;

/** @param {{name: string}} arg0 */
const kindOf = ({ name }) => {
    const kind = singular({ word: wordKey({ value: name }) });
    return RESERVED_KINDS.has(kind) ? `${kind}_record` : kind;
};

/** Open points by what a wrong answer costs: a kind names every node, a relation
 * decides edges, a label only what a reader sees. */
const ASPECTS = ['kind', 'relation', 'label'];

/**
 * The field that identifies a record inside its document. Being unique is not
 * enough — in a short table most columns are. It must also be named like an
 * identifier, or show it: other data refers to it, its values are built like
 * codes, or other documents use it for the same records.
 * @param {{collection: CollectionReport, links: ReadonlyArray<import('./inspect.mjs').LinkReport>}} arg0
 * @returns {string|null}
 */
function keyOf({ collection, links }) {
    if (collection.keyed) return MAPPING_KEY;
    const ranked = Object.entries(collection.fields)
        .filter(([name, field]) => !field.types.date && !field.types.boolean && field.maxLength <= 64
            && (field.identifies || (collection.entity !== null && field.presence === 1 && /^_?(?:id|uuid|guid|uid|key)$/i.test(name))))
        .map(([name, field], index) => {
            // Codes first: other data mentions a company's name as often as its number.
            const referred = links.some((link) => link.to === collection.id && link.from !== collection.id && link.key === name && link.inclusion >= 0.9);
            const score = keyScore({ name, collection })
                || (field.code ? 2.5 + Number(referred) * 0.4 : 0) || (referred ? 2 : 0) || (collection.returns.some((entry) => entry.key === name && entry.same) ? 1 : 0);
            // A field named after another collection refers to it: an identity
            // borrowed from there is not this record's own.
            const borrowed = score < 5 && links.some((link) => link.from === collection.id && link.field === name && link.to !== collection.id && link.named);
            return { name, score: borrowed ? score - 2 : score, index };
        })
        .filter(({ score }) => score > 0)
        .sort((left, right) => right.score - left.score || left.index - right.index);
    return ranked[0]?.name ?? null;
}

/**
 * What the count alone does not say about a collection: too few records to tell
 * a rule from a coincidence, and an identifier that is dirty or does not identify.
 * @param {{collection: CollectionReport, key: string|null, minSupport: number, sources: StructureReport['sources']}} arg0 @returns {Array<string>}
 */
function doubtsOf({ collection, key, minSupport, sources }) {
    const { count, entity, fields } = collection;
    const doubts = count < minSupport ? [`only ${count} record(s): the key, the label and the links may be coincidence`] : [];
    const again = collection.returns.find((entry) => entry.key === key);
    if (again) {
        const name = (/** @type {string|undefined} */ source) => sources.find((entry) => entry.id === source)?.name;
        doubts.push(!again.same ? `'${again.key}' is reused in ${collection.sources.length} documents for records that do not match; each document keeps its own, and a reference from elsewhere is linked to every document that holds the id`
            : `the same records are in ${collection.sources.length} documents; each keeps its own, linked as '${COUNTERPART}'. ${again.forward
                ? `By '${again.forward.field}' the newest is '${name(again.forward.sources[again.forward.sources.length - 1])}'` : 'Nothing in the data says which is newest'}; if one replaces the others, state it with \`versions\``);
        return doubts;
    }
    const id = key ?? Object.keys(fields).find((name) => keyScore({ name, collection }) >= 4);
    const field = id === undefined ? undefined : fields[id];
    // An embedded entity repeats on purpose.
    if (!field || entity !== null || (field.present === count && field.distinct === count)) return doubts;
    const flaw = `'${id}' is missing on ${count - field.present} and repeats on ${field.present - field.distinct} of ${count} records`;
    return [...doubts, key ? flaw : `${flaw}, so it does not identify them and nothing links to them by it`];
}

/**
 * A property no record of `count` broke may still fail on up to about 3/count of
 * later ones (the rule of three): with ten times the minimum that is a tenth.
 * @param {{count: number, minSupport: number}} arg0 @returns {CollectionShape['confidence']}
 */
const confidenceOf = ({ count, minSupport }) => (count < minSupport ? 'low' : count < 10 * minSupport ? 'medium' : 'high');

/**
 * `kind`, or a longer name when differently shaped records already hold it. An
 * embedded entity needs only one field in common to join the kind it repeats.
 * @param {{kind: string, parent?: string, entity: string|null, fields: ReadonlyArray<string>, kinds: ReadonlyMap<string, ReadonlyArray<string>>}} arg0
 * @returns {string}
 */
function freeKind({ kind, parent, entity, fields, kinds }) {
    const holder = kinds.get(kind);
    if (!holder) return kind;
    const shared = overlap({ left: holder, right: fields });
    if (shared >= 0.5 || (entity !== null && shared > 0)) return kind;
    const stem = `${parent ? kindOf({ name: parent }) : 'other'}_${kind}`;
    let free = stem;
    for (let n = 2; kinds.has(free); n++) free = `${stem}_${n}`;
    return free;
}

/** Label candidates, best first. Without a key every record needs some handle,
 * so the most telling text field is taken even when its values repeat.
 * @param {{collection: CollectionReport, key: string|null, links: ReadonlyArray<import('./inspect.mjs').LinkReport>}} arg0 @returns {Array<{name: string, score: number}>} */
function labelsOf({ collection, key, links }) {
    return Object.entries(collection.fields)
        .filter(([name]) => name !== key && !links.some((link) => link.from === collection.id && link.field === name && link.named))
        .filter(([, field]) => field.presence >= 0.8 && ((field.types.string ?? 0) + (field.types.prose ?? 0) * Number(collection.format === 'lines')) >= field.present * 0.8)
        .map(([name, field]) => ({
            name,
            score: (TITLE_FIELD.test(wordKey({ value: name }).replace(/^.*_(?=name$|title$)/, '')) ? 2 : 0) + field.distinct / field.present + Math.min(field.averageLength, 40) / 100 + (name.includes('.') ? -0.5 : 0) + (field.code || field.letters < 0.5 ? -0.5 : 0)
                // A value that names another record does not name this one.
                - (links.some((link) => link.from === collection.id && link.field === name && link.inclusion >= 0.9) ? 0.5 : 0)
        }))
        .filter(({ score }) => score >= (key === null ? 0 : 1))
        .sort((left, right) => right.score - left.score);
}

/**
 * Derives a shape from a measured report. No kind, field or relation name is
 * known here: each comes from the data, and carries the reason it was chosen.
 *
 * `outline: false` leaves prose to the generic text reading, which is how a
 * caller mixes structured files into an existing prose vocabulary.
 * @param {{report: StructureReport, outline?: boolean, minSupport?: number}} arg0
 * @returns {KnowledgeShape}
 */
export function inferShape({ report, outline = true, minSupport = LIMITS.knowledge_propose_min_support }) {
    /** @type {Array<ShapeDecision>} */
    const decisions = [];
    /** @type {Map<string, Array<string>>} */
    const kinds = new Map();
    /** @type {Array<CollectionShape>} */
    const collections = [];
    const measured = report.collections.filter((collection) => outline || !collection.embedded);
    // Embedded entities come last: `orders[].customer` joins the `customer` kind
    // a customers file already established instead of competing with it.
    for (const collection of [...measured].sort((left, right) => Number(left.entity !== null) - Number(right.entity !== null))) {
        const key = keyOf({ collection, links: report.links });
        const segments = collection.segments;
        const named = [...segments].reverse().filter((segment) => !WRAPPER.test(wordKey({ value: segment })));
        const fromKey = key && key !== MAPPING_KEY ? wordKey({ value: key }).match(/^(.+)_(?:id|uuid|key|code|no|number|nr)$/)?.[1] : undefined;
        const own = segments[segments.length - 1];
        const generic = WRAPPER.test(wordKey({ value: own }));
        const candidates = [...new Set([
            ...(generic && fromKey ? [kindOf({ name: fromKey })] : []),
            ...named.map((name) => kindOf({ name })),
            ...(fromKey ? [kindOf({ name: fromKey })] : []),
            ...(generic ? [] : [kindOf({ name: own })])
        ])].filter(Boolean);
        const kind = freeKind({ kind: candidates[0] ?? 'record', parent: segments[segments.length - 2], entity: collection.entity, fields: Object.keys(collection.fields), kinds });
        if (!kinds.has(kind)) kinds.set(kind, Object.keys(collection.fields));
        if (generic && candidates.length > 1) decisions.push({ collection: collection.id, aspect: 'kind', question: `What is one record of '${collection.id}' (fields: ${Object.keys(collection.fields).slice(0, 12).join(', ')})?`, options: [...new Set([kind, ...candidates])], chosen: kind });

        const labels = labelsOf({ collection, key, links: report.links });
        const label = labels[0]?.name ?? null;
        if (labels.length > 1 && labels[0].score - labels[1].score < 0.25) decisions.push({ collection: collection.id, aspect: 'label', question: `Which field names one '${kind}' record for a human reader?`, options: labels.slice(0, 4).map(({ name }) => name), chosen: /** @type {string} */ (label) });

        // One field links to one place: the best-named, best-covered target.
        /** @type {Map<string, Array<import('./inspect.mjs').LinkReport>>} */
        const links = new Map();
        for (const link of report.links.filter((entry) => entry.from === collection.id && (entry.field !== key || (entry.named && entry.to !== collection.id)))) links.set(link.field, [...(links.get(link.field) ?? []), link]);
        /** @type {CollectionShape['relations']} */
        const relations = [];
        for (const [field, options] of links) {
            const usable = options.filter((link) => measured.some((entry) => entry.id === link.to)
                && !(link.to === collection.parent && link.field === key));
            const rank = (/** @type {import('./inspect.mjs').LinkReport} */ link) => Number(link.named) * 2 + link.inclusion - Number(report.collections.find((entry) => entry.id === link.to)?.entity !== null) * 0.5;
            const best = usable.sort((left, right) => rank(right) - rank(left))[0];
            if (!best) continue;
            const target = /** @type {CollectionReport} */ (report.collections.find((entry) => entry.id === best.to));
            const stem = wordKey({ value: field.split('.').join('_') }).replace(/_(?:ids?|refs?|keys?|codes?|uuids?)$/, '');
            const rel = (best.many ? singular({ word: stem }) : stem) || kindOf({ name: target.segments[target.segments.length - 1] });
            const relation = { field, rel, to: best.to, key: best.key, inclusion: best.inclusion, values: best.values };
            // A field named after its target is a reference even when some targets
            // are missing: real exports have gaps, and each gap stays visible as an
            // unresolved edge. An unnamed match has only its values to go by. Either
            // way, anything short of clear is worth asking about.
            const linked = best.named || (best.inclusion >= 0.9 && best.values >= minSupport);
            if (linked) relations.push(relation);
            if (!best.named || best.inclusion < 0.9) decisions.push({
                collection: collection.id, aspect: 'relation', field, relation,
                question: `${Math.round(best.inclusion * 100)}% of the ${best.values} '${field}' values in '${collection.id}' are '${best.key}' values of '${best.to}'. Is '${field}' a reference to it, or a plain attribute?`,
                options: ['reference', 'attribute'], chosen: linked ? 'reference' : 'attribute'
            });
        }
        const variants = collection.partition
            ? { field: collection.partition.field, kinds: Object.fromEntries(Object.keys(collection.partition.values).map((value) => [value, kindOf({ name: value }) || kind])) }
            : null;
        collections.push({
            id: collection.id, template: 'records', kind, count: collection.count, key, label, entity: collection.entity,
            text: Object.entries(collection.fields).filter(([name, field]) => name !== key && !name.includes('.')
                && ((field.types.prose ?? 0) * 2 >= field.present || (collection.format === 'lines' && (name === 'message' || name === 'text')))).map(([name]) => name),
            fields: Object.keys(collection.fields),
            variants, relations,
            confidence: confidenceOf({ count: collection.count, minSupport }), doubts: doubtsOf({ collection, key, minSupport, sources: report.sources }),
            why: `${collection.count} record(s) at '${collection.id}' in ${collection.sources.length} source(s)${variants ? `; '${variants.field}' decides the fields` : ''}`
        });
    }

    const families = report.outline.families
        .filter((family) => family.support >= (family.via === 'siblings' ? 2 : minSupport))
        .map((family) => ({ ...family, kind: kindOf({ name: family.word }) }));
    const { codeBlocks, tables, questions } = report.text;
    const blocks = [...(codeBlocks ? ['code'] : []), ...(tables ? ['table'] : []), ...(questions ? ['question', 'answer'] : [])];
    return {
        schema: `${KNOWLEDGE_SCHEMA}/shape`,
        sources: report.sources.map(({ name, format, structured, why, warning }) => ({ name, format, template: structured ? 'records' : 'outline', why, ...(warning ? { warning } : {}) })),
        collections,
        outline: outline && report.sources.some((source) => !source.structured)
            ? { families, labels: report.outline.labels.filter((entry) => entry.support >= minSupport).map((entry) => entry.label), blocks }
            : null,
        pages: null,
        decisions
    };
}

/**
 * The part of a decision gate the shape layer reads: one closed-world choice.
 * @typedef {{choose: (arg0: {state: unknown, question: import('../../messaging/decision.mjs').ChoiceQuestion, escape?: string}) => Promise<{choice: string|null, escaped?: boolean, escalated?: boolean}>}} ShapeGate
 */

/**
 * What one open point is judged on. The fields it is about come first, so a wide
 * record cannot push them past the gate's state limit, and a relation also shows
 * the values it would point at.
 * @param {{decision: ShapeDecision, measured: CollectionReport, report: StructureReport}} arg0
 */
function evidenceFor({ decision, measured, report }) {
    const { relation, aspect, options } = decision;
    const about = relation ? [relation.field] : aspect === 'label' ? options : [];
    const target = relation && report.collections.find((entry) => entry.id === relation.to)?.fields[relation.key];
    return {
        collection: measured.id, records: measured.count,
        ...(relation && target ? { target: { collection: relation.to, field: relation.key, samples: target.samples } } : {}),
        fields: Object.fromEntries([...new Set([...about, ...Object.keys(measured.fields)])].flatMap((name) => (measured.fields[name] ? [[name, measured.fields[name].samples]] : [])))
    };
}

/**
 * Lets a model settle what the measurement left open. It can only pick one of
 * the listed candidates: an unlisted, unsure or failed answer keeps the measured
 * choice, so a refined shape is never less grounded than the inferred one.
 *
 * One pass asks at most `maxDecisions`, the most consequential first, and marks
 * the rest `skipped`; refining the result again continues with those.
 * @param {{shape: KnowledgeShape, report: StructureReport, gate: ShapeGate, maxDecisions?: number}} arg0
 * @returns {Promise<KnowledgeShape>}
 */
export async function refineShape({ shape, report, gate, maxDecisions = LIMITS.knowledge_shape_max_decisions }) {
    const next = structuredClone(shape);
    const open = next.decisions.filter((decision) => !decision.settled).flatMap((decision) => {
        const collection = next.collections.find((entry) => entry.id === decision.collection);
        const measured = report.collections.find((entry) => entry.id === decision.collection);
        return collection && measured ? [{ decision, collection, measured }] : [];
    }).sort((left, right) => Number(right.decision.skipped ?? false) - Number(left.decision.skipped ?? false)
        || ASPECTS.indexOf(left.decision.aspect) - ASPECTS.indexOf(right.decision.aspect)
        || right.measured.count - left.measured.count);
    for (const [index, { decision, collection, measured }] of open.entries()) {
        if (index >= maxDecisions) { decision.skipped = true; continue; }
        delete decision.skipped;
        const { aspect, field, relation } = decision;
        const answer = await gate.choose({
            state: evidenceFor({ decision, measured, report }),
            question: choiceQuestion({ instructions: decision.question, criteria: { ...Object.fromEntries(decision.options.map((option) => [option, option])), other: 'none of these, or not sure' } })
        });
        const choice = answer?.choice;
        if (!choice || answer.escalated || !decision.options.includes(choice)) continue;
        if (choice === decision.chosen) { decision.settled = true; continue; }
        if (aspect === 'kind') {
            if (next.collections.some((entry) => entry !== collection && entry.kind === choice)) continue;
            collection.kind = choice;
        } else if (aspect === 'label') collection.label = choice;
        else if (choice === 'attribute') collection.relations = collection.relations.filter((entry) => entry.field !== field);
        else if (relation && !collection.relations.some((entry) => entry.field === field)) collection.relations.push(relation);
        decision.chosen = choice;
        decision.settled = true;
    }
    return next;
}

/** @param {{entity: string}} arg0 */
const entityRel = ({ entity }) => wordKey({ value: entity }) || 'references';

/** Kinds and relations a shape introduces, each with its evidence.
 * @param {{shape: KnowledgeShape}} arg0
 * @returns {{kinds: Array<{kind: string, support: number, why: string}>, relations: Array<{rel: string, support: number, why: string}>}} */
export function shapeVocabulary({ shape }) {
    /** @type {Map<string, {kind: string, support: number, why: string}>} */
    const kinds = new Map();
    /** @type {Map<string, {rel: string, support: number, why: string}>} */
    const relations = new Map();
    const kind = (/** @type {{kind: string, support: number, why: string}} */ entry) => { if (!kinds.has(entry.kind)) kinds.set(entry.kind, entry); };
    const rel = (/** @type {{rel: string, support: number, why: string}} */ entry) => { if (!relations.has(entry.rel)) relations.set(entry.rel, entry); };
    for (const collection of shape.collections) {
        kind({ kind: collection.kind, support: collection.count, why: collection.why });
        for (const [value, variant] of Object.entries(collection.variants?.kinds ?? {})) kind({ kind: variant, support: 1, why: `records of '${collection.id}' whose ${collection.variants?.field} is ${value}` });
        for (const relation of collection.relations) rel({ rel: relation.rel, support: Math.round(collection.count * relation.inclusion), why: `${Math.round(relation.inclusion * 100)}% of ${relation.values} distinct '${collection.id}.${relation.field}' value(s) are '${relation.to}' ids` });
        if (collection.entity !== null) rel({ rel: entityRel({ entity: collection.entity }), support: collection.count, why: `'${collection.id}' embeds an identified record` });
    }
    if (shape.collections.length > 0) rel({ rel: COUNTERPART, support: 1, why: 'connects one id across documents' });
    for (const family of shape.outline?.families ?? []) kind({ kind: family.kind, support: family.support, why: family.via === 'prefix' ? `${family.support} level-${family.level} headings start with '${family.word}'` : `${family.support} sibling headings share sub-headings` });
    for (const block of shape.outline?.blocks ?? []) kind({ kind: block, support: 1, why: `prose holds ${block} blocks` });
    for (const [group, name] of Object.entries(shape.pages?.kinds ?? {})) kind({ kind: name, support: shape.pages?.support[group] ?? 1, why: `pages whose ${shape.pages?.by} is ${group}` });
    for (const [field, name] of Object.entries(shape.pages?.relations ?? {})) rel({ rel: name, support: 1, why: `page field '${field}' names other pages` });
    return { kinds: [...kinds.values()], relations: [...relations.values()] };
}

/**
 * One collection read twice. `base` keeps every reading it has; `other` adds only
 * what `base` never saw: fields, with their links and their role as text, and
 * further values of the same variant field.
 * @param {{base: CollectionShape, other: CollectionShape}} arg0 @returns {CollectionShape}
 */
function extendCollection({ base, other }) {
    const unseen = (/** @type {string} */ name) => !base.fields.includes(name);
    const { count, confidence, doubts, why } = other.count > base.count ? other : base;
    return {
        ...base, count, confidence, doubts, why,
        fields: [...base.fields, ...other.fields.filter(unseen)],
        text: [...base.text, ...other.text.filter(unseen)],
        relations: [...base.relations, ...other.relations.filter((relation) => unseen(relation.field))],
        variants: base.variants && other.variants?.field === base.variants.field
            ? { field: base.variants.field, kinds: { ...other.variants.kinds, ...base.variants.kinds } } : base.variants
    };
}

/** Open points of a second reading that the first did not already decide.
 * @param {{base: CollectionShape, decisions: ReadonlyArray<ShapeDecision>}} arg0 */
const undecided = ({ base, decisions }) => decisions.filter(({ collection, field }) => collection === base.id && field !== undefined && !base.fields.includes(field));

/** @param {{left: OutlineShape|null, right: OutlineShape|null}} arg0 @returns {OutlineShape|null} */
function joinOutlines({ left, right }) {
    if (!left || !right) return left ?? right;
    const id = (/** @type {OutlineShape['families'][number]} */ { level, word, via, parent }) => JSON.stringify([level, word, via, parent]);
    const known = new Set(left.families.map(id));
    return {
        families: [...left.families, ...right.families.filter((family) => !known.has(id(family)))],
        labels: [...new Set([...left.labels, ...right.labels])],
        blocks: [...new Set([...left.blocks, ...right.blocks])]
    };
}

/**
 * Joins the shapes of several surfaces into one reviewable shape. A collection
 * read twice is led by the reading more records stand behind — the newer one on
 * a tie — so a first tiny batch does not decide for all that follow.
 * @param {{left: KnowledgeShape|null, right: KnowledgeShape}} arg0 @returns {KnowledgeShape}
 */
export function mergeShapes({ left, right }) {
    if (!left) return right;
    /** @type {Array<CollectionShape>} */
    const collections = [];
    /** @type {Array<ShapeDecision>} */
    const decisions = [];
    for (const id of new Set([...left.collections, ...right.collections].map((entry) => entry.id))) {
        const [held, came] = [left, right].map((shape) => shape.collections.find((entry) => entry.id === id));
        const [lead, rest] = held && (!came || held.count > came.count) ? [left, right] : [right, left];
        const [base, other] = lead === left ? [held, came] : [came, held];
        if (!base) continue;
        collections.push(other ? extendCollection({ base, other }) : base);
        decisions.push(...lead.decisions.filter((decision) => decision.collection === id), ...undecided({ base, decisions: rest.decisions }));
    }
    return { ...left, sources: [...left.sources, ...right.sources], collections, outline: joinOutlines({ left: left.outline, right: right.outline }), pages: left.pages ?? right.pages, decisions };
}

/**
 * Where a newer measurement contradicts a reading, on fields both have seen. A
 * point a model settled is not reopened by a measurement that left it open.
 * @param {{base: CollectionShape, came: CollectionShape, measured: ReadonlySet<string>, settled: ReadonlyArray<ShapeDecision>}} arg0 @returns {Array<string>}
 */
function contradictions({ base, came, measured, settled }) {
    const target = (/** @type {{of: CollectionShape, name: string}} */ { of, name }) => of.relations.find((entry) => entry.field === name)?.to ?? null;
    const role = (/** @type {string|null} */ to) => (to === null ? 'a plain attribute' : `a reference to '${to}'`);
    const links = base.fields.filter((name) => came.fields.includes(name) && !settled.some((decision) => decision.field === name)).flatMap((name) => {
        const [was, is] = [target({ of: base, name }), target({ of: came, name })];
        // A link is only missing when the data it points at was measured too.
        return was === is || (was !== null && !measured.has(was)) ? [] : [`'${name}' measures as ${role(is)}, not ${role(was)}`];
    });
    return [
        ...(base.key === came.key ? [] : [`the key measures as ${came.key ?? 'none'}, not ${base.key ?? 'none'}`]),
        ...(base.label === came.label || settled.some((decision) => decision.aspect === 'label') ? [] : [`the label measures as ${came.label ?? 'none'}, not ${base.label ?? 'none'}`]),
        ...links
    ];
}

/** @param {{collections: ReadonlyArray<CollectionShape>, decisions: ReadonlyArray<ShapeDecision>, from: string, to: string}} arg0 @returns {void} */
function renameCollection({ collections, decisions, from, to }) {
    for (const entry of collections) if (entry.id === from) entry.id = to;
    for (const relation of [...collections.flatMap((entry) => entry.relations), ...decisions.flatMap((decision) => decision.relation ?? [])]) if (relation.to === from) relation.to = to;
    for (const decision of decisions) if (decision.collection === from) decision.collection = to;
}

/**
 * Extends an adopted shape with what newer data shows. What was promised stays:
 * a known collection keeps its kind, key, label and links and gains only fields
 * nobody had seen, and an unknown collection is added. The exception is a reading
 * made from too few records to mean anything, which is measured afresh under its
 * kind once there are enough — unless a model settled part of it. Everything else
 * the data disagrees with is reported as `differs` and left for a full proposal.
 * @param {{base: KnowledgeShape, shape: KnowledgeShape}} arg0
 * @returns {{shape: KnowledgeShape, changes: Array<ShapeChange>}}
 */
export function evolveShape({ base, shape }) {
    /** @type {Array<ShapeChange>} */
    const changes = [];
    const next = structuredClone(shape);
    const collections = structuredClone(base.collections);
    /** @type {Array<ShapeDecision>} */
    const decisions = structuredClone(base.decisions.filter((decision) => decision.settled));
    // Seen beside its sibling, `customers-jan` turns out to be one of the
    // `customers` files: the promised collection takes the wider name.
    for (const entry of [...collections]) {
        const id = knownId({ id: entry.id, fields: entry.fields, collections: next.collections });
        if (id === entry.id || collections.some((other) => other.id === id)) continue;
        changes.push({ collection: id, change: 'extended', detail: `'${entry.id}' and files named like it are one collection` });
        renameCollection({ collections, decisions, from: entry.id, to: id });
    }
    for (const entry of [...next.collections]) {
        const id = knownId({ id: entry.id, fields: entry.fields, collections });
        if (id !== entry.id && !next.collections.some((other) => other.id === id)) renameCollection({ collections: next.collections, decisions: next.decisions, from: entry.id, to: id });
    }
    const measured = new Set(next.collections.map((entry) => entry.id));
    const kinds = new Map(collections.map((entry) => [entry.kind, entry.fields]));
    for (const came of next.collections) {
        const { id } = came;
        const at = collections.findIndex((entry) => entry.id === id);
        const open = next.decisions.filter((decision) => decision.collection === id);
        if (at < 0) {
            const kind = freeKind({ kind: came.kind, parent: id.split('/').slice(-2, -1)[0], entity: came.entity, fields: came.fields, kinds });
            for (const decision of open) if (decision.aspect === 'kind') { decision.options = [...new Set([kind, ...decision.options])]; decision.chosen = kind; }
            came.kind = kind;
            if (!kinds.has(kind)) kinds.set(kind, came.fields);
            collections.push(came);
            decisions.push(...open);
            changes.push({ collection: id, change: 'added', detail: `new kind of record '${kind}', from ${came.count} record(s)` });
            continue;
        }
        const held = collections[at];
        const settled = decisions.filter((decision) => decision.collection === id);
        const found = contradictions({ base: held, came, measured, settled });
        if (held.confidence === 'low' && came.confidence !== 'low' && settled.length === 0) {
            collections[at] = { ...extendCollection({ base: came, other: held }), kind: held.kind };
            decisions.push(...open.filter((decision) => decision.aspect !== 'kind'));
            changes.push({ collection: id, change: 'refitted', detail: [`read from ${held.count} record(s), now from ${came.count}`, ...found].join('; ') });
            continue;
        }
        const grown = extendCollection({ base: held, other: came });
        collections[at] = grown;
        decisions.push(...undecided({ base: held, decisions: open }));
        const news = [
            ...grown.fields.slice(held.fields.length).map((name) => `field '${name}'`),
            ...grown.relations.slice(held.relations.length).map((relation) => `link '${relation.rel}' to '${relation.to}'`),
            ...Object.keys(grown.variants?.kinds ?? {}).filter((value) => !Object.hasOwn(held.variants?.kinds ?? {}, value)).map((value) => `variant '${value}'`)
        ];
        if (news.length > 0) changes.push({ collection: id, change: 'extended', detail: news.join(', ') });
        for (const detail of found) changes.push({ collection: id, change: 'differs', detail });
    }
    const outline = joinOutlines({ left: base.outline, right: next.outline });
    if (outline && JSON.stringify(outline) !== JSON.stringify(base.outline)) changes.push({ collection: 'outline', change: base.outline ? 'extended' : 'added', detail: `prose is read as ${[...outline.families.map((family) => family.kind), ...outline.labels, ...outline.blocks].join(', ') || 'plain sections'}` });
    const listed = new Set(base.sources.map((source) => source.name));
    return { changes, shape: { ...base, sources: [...base.sources, ...next.sources.filter((source) => !listed.has(source.name))], collections, outline, decisions } };
}

/**
 * An adopted shape made to cover data it does not describe: every promised
 * collection reads exactly as before, and unknown ones are added as measured.
 * Null when it already covers everything.
 * @param {{base: KnowledgeShape, shape: KnowledgeShape}} arg0
 * @returns {{shape: KnowledgeShape, added: Array<string>}|null}
 */
export function coverShape({ base, shape }) {
    const { shape: evolved, changes } = evolveShape({ base, shape });
    const added = changes.filter(({ collection, change }) => change === 'added' && evolved.collections.some((entry) => entry.id === collection)).map(({ collection }) => collection);
    if (added.length === 0) return null;
    return {
        added,
        shape: {
            ...base, collections: [...base.collections, ...evolved.collections.filter((entry) => added.includes(entry.id))],
            decisions: [...base.decisions, ...evolved.decisions.filter((decision) => added.includes(decision.collection))]
        }
    };
}

/**
 * The proposal that would make an extension of an adopted shape a promise. The
 * promised vocabulary stays whole, also where these sources show none of it.
 * @param {{adopted: {name: string, kinds: ReadonlyArray<string>, relations: ReadonlyArray<string>, levels?: Array<string>, constraints?: import('./model.mjs').ProfileConstraints, version: number}, shape: KnowledgeShape, report: StructureReport, text?: boolean}} arg0 -
 *   `text` adds the generic text kinds, for a graph that is built with it now.
 * @returns {import('./profile.mjs').OntologyProposal}
 */
export function proposeExtension({ adopted, shape, report, text = false }) {
    const proposal = proposeShape({ shape, report, base: text ? GENERIC_PROFILE : null });
    const { name, levels, constraints } = adopted;
    for (const kind of adopted.kinds) if (!proposal.kinds.some((entry) => entry.kind === kind)) proposal.kinds.push({ kind, support: 0, why: `adopted in version ${adopted.version}, not in these sources` });
    proposal.name = name;
    proposal.profile = {
        name, ...(levels ? { levels } : {}), ...(constraints ? { constraints } : {}),
        kinds: [...new Set([...adopted.kinds, ...proposal.profile.kinds])],
        relations: [...new Set([...adopted.relations, ...proposal.profile.relations])]
    };
    proposal.warnings = shapeWarnings({ shape, kinds: proposal.profile.kinds });
    proposal.sha = ontologySha({ proposal });
    return proposal;
}

/**
 * What a reviewer should know before promising a shape. Read off the shape
 * itself, so it holds for a merged or a stored one too.
 * @param {{shape: KnowledgeShape, kinds: ReadonlyArray<string>}} arg0 @returns {Array<string>}
 */
export function shapeWarnings({ shape, kinds }) {
    const { knowledge_shape_max_records: records, knowledge_propose_max_kinds: most } = LIMITS;
    const skipped = shape.decisions.filter((decision) => decision.skipped);
    const derived = kinds.filter((kind) => !GENERIC_PROFILE.kinds.includes(kind)).length;
    return [
        ...(derived > most ? [`${derived} kinds exceed the ${most} an adoption accepts; raise MERCI_LIMIT_KNOWLEDGE_PROPOSE_MAX_KINDS or shape fewer collections together`] : []),
        ...(skipped.length > 0 ? [`${skipped.length} open point(s) were never asked and keep their measured default (${skipped.slice(0, 3).map(({ collection, aspect, field }) => `${aspect} of '${collection}${field ? `.${field}` : ''}'`).join(', ')}${skipped.length > 3 ? ', …' : ''}); refine again or raise MERCI_LIMIT_KNOWLEDGE_SHAPE_MAX_DECISIONS`] : []),
        ...shape.sources.flatMap(({ name, warning }) => (warning ? [`'${name}': ${warning}`] : [])),
        ...shape.collections.flatMap(({ id, doubts, count, entity }) => [
            ...(doubts ?? []),
            ...(entity === null && count > records ? [`${count - records} of ${count} records exceed MERCI_LIMIT_KNOWLEDGE_SHAPE_MAX_RECORDS and will not become nodes`] : [])
        ].map((doubt) => `'${id}': ${doubt}`))
    ];
}

// ─── Decomposition ──────────────────────────────────────────────────────────

/** @param {{fields: Record<string, unknown>, path: string|null}} arg0 */
const leaf = ({ fields, path }) => (path === null ? undefined : leavesOf({ fields }).get(path));

/** An id segment that stays readable, is a safe filename, and never merges two keys.
 * @param {{value: string}} arg0 */
function idPart({ value }) {
    const clean = value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|-+$/g, '').slice(0, LIMITS.knowledge_shape_name_chars);
    return clean === value ? clean : `${clean ? `${clean}-` : ''}${createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 8)}`;
}

/** @param {{shape: KnowledgeShape, id: string, name: string}} arg0 @returns {never} */
function refuseUnknown({ shape, id, name }) {
    throw new ConfigurationError({
        message: `Source '${name}' holds records at '${id}' that the shape does not describe (it knows: ${shape.collections.map((entry) => entry.id).join(', ') || 'no collections'}). KnowledgeComponent.evolve() proposes an extension of an adopted shape; adopt it to accept this data.`,
        options: { option: 'shape' }
    });
}

/**
 * Applies a shape to its sources and returns an ordinary knowledge graph.
 *
 * Structured sources become one node per record, with every field kept on
 * `node.fields`; prose goes through `buildGraph` and is then enriched with what
 * the outline found. A relation that names a missing record is kept as an
 * unresolved edge, the way an unresolved text reference is.
 *
 * Every record belongs to one document and is identified there: the node carries
 * `source.sourceId`, `source.collection` and `source.key`. What connects
 * documents is added by `linkDocuments`; `versions` lists documents that replace
 * one another, oldest first.
 * @param {{sources?: ReadonlyArray<InspectableSource>, shape: KnowledgeShape, profile?: string|object|null, title?: string, now?: Date, hierarchy?: {levels?: string[], levelKinds?: Record<number, string>}|null, versions?: ReadonlyArray<ReadonlyArray<string>>|null}} arg0
 * @returns {KnowledgeGraph}
 */
export function decomposeSources({ sources = [], shape, profile = null, title = '', now = new Date(), hierarchy = null, versions = null }) {
    const { collections, roots, parsed } = collectRecords({ sources });
    const prose = sources.flatMap((source) => {
        const result = parsed.get(source.id);
        return result?.text === undefined ? [] : [{ id: source.id, name: source.name, path: source.path ?? null, text: result.text, headingStyle: result.headingStyle }];
    });
    const graph = buildGraph({ sources: prose, profile, title: title || sources[0]?.name || '', now, hierarchy });
    /** @type {Array<KnowledgeNode>} */
    const nodes = graph.nodes;
    /** @type {Array<Omit<KnowledgeEdge, 'id'>>} */
    const edges = [];
    // Ids become file names, and `C-1` and `c-1` are one file on many disks.
    const taken = new Set(nodes.map((node) => node.id.toLowerCase()));
    const unique = (/** @type {string} */ base) => {
        let id = base;
        for (let n = 2; taken.has(id.toLowerCase()); n++) id = `${base}-${n}`;
        taken.add(id.toLowerCase());
        return id;
    };
    const link = (/** @type {Omit<KnowledgeEdge, 'id'>} */ edge) => edges.push({ confidence: 'high', origin: 'mechanical', ...edge });
    const names = new Map(sources.map((source) => [source.id, source.name]));

    /** @type {Map<string, KnowledgeNode>} */
    const documents = new Map();
    for (const node of nodes) if (node.source?.anchor === 'document' && !documents.has(node.source.sourceId)) documents.set(node.source.sourceId, node);
    for (const source of sources) {
        const result = parsed.get(source.id);
        if (result?.value === undefined) continue;
        const fields = roots.get(source.id) ?? {};
        /** @type {KnowledgeNode} */
        const node = {
            id: unique(`${source.id}-doc`), kind: 'document', label: source.name, text: '', salience: 'core', confidence: 'high',
            source: { sourceId: source.id, line: 1, anchor: 'document' }, terms: [], tags: [result.format], surface: 'document',
            ...(Object.keys(fields).length > 0 ? { fields } : {})
        };
        nodes.push(node);
        documents.set(source.id, node);
    }

    const notice = (/** @type {{sourceId: string, text: string}} */ { sourceId, text }) => {
        const node = documents.get(sourceId);
        if (node) node.notices = [...(node.notices ?? []), text];
    };
    const unread = new Set(sources.filter((source) => source.unread !== undefined).map((source) => source.id));
    for (const [sourceId, { format, warning }] of parsed) {
        const node = documents.get(sourceId);
        if (format === 'html' && node?.tags) node.tags.push(format);
        // `keepRemainder` says it, by name, when a document was not read.
        if (warning && !unread.has(sourceId)) notice({ sourceId, text: `'${names.get(sourceId)}': ${warning}` });
    }

    // Tables inside prose belong to the block that shows them.
    const blocks = new Map(nodes.filter((node) => Number.isFinite(node.source?.start)).map((node) => [`${node.source?.sourceId}@${node.source?.start}`, node]));

    /** @type {Map<RecordRef, KnowledgeNode>} */
    const nodeOf = new Map();
    /** @type {Map<string, Array<KnowledgeNode>>} */
    const entities = new Map();
    const plans = new Map(shape.collections.map((entry) => [entry.id, entry]));
    const cap = LIMITS.knowledge_shape_max_records;
    const ordered = [...collections.values()].sort((left, right) => Number(left.records[0].entity !== null) - Number(right.records[0].entity !== null));
    for (const { id: found, embedded, records } of ordered) {
        const id = knownId({ id: found, fields: [...new Set(records.flatMap(({ fields }) => [...leavesOf({ fields }).keys()]))], collections: shape.collections });
        const plan = plans.get(id);
        if (!plan) {
            if (embedded) continue;
            refuseUnknown({ shape, id, name: names.get(records[0].sourceId) ?? id });
        }
        /** @type {Map<string, number>} */
        const beyond = new Map();
        const quota = shares({ records, cap });
        /** @type {Map<string, number>} */
        const used = new Map();
        for (const [index, record] of records.entries()) {
            const { fields, sourceId } = record;
            const variant = plan.variants ? plan.variants.kinds[String(leaf({ fields, path: plan.variants.field }))] : undefined;
            const kind = variant ?? plan.kind;
            const key = plan.key === MAPPING_KEY ? record.key : leaf({ fields, path: plan.key });
            const identity = key === undefined || key === null ? null : String(key);
            const known = `${sourceId}\u0000${plan.kind}\u0000${identity}`;
            const same = identity === null ? undefined : entities.get(known)?.find((entry) => agree({ left: entry.fields ?? {}, right: fields }));
            if (record.entity !== null && same) {
                // The same entity embedded again: one node, with any field the
                // first mention lacked. A mention that says something else is
                // not the same: it stays a node of its own.
                same.meta = { ...(same.meta ?? {}), mentions: Number(same.meta?.mentions ?? 1) + 1 };
                same.fields = { ...fields, ...(same.fields ?? {}) };
                nodeOf.set(record, same);
                continue;
            }
            if ((used.get(sourceId) ?? 0) >= (quota.get(sourceId) ?? 0)) {
                beyond.set(sourceId, (beyond.get(sourceId) ?? 0) + 1);
                continue;
            }
            used.set(sourceId, (used.get(sourceId) ?? 0) + 1);
            const prosaic = plan.text.flatMap((name) => { const value = leaf({ fields, path: name }); return typeof value === 'string' ? [{ name, value }] : []; });
            const text = prosaic.map(({ name, value }) => (prosaic.length > 1 ? `${name}: ${value}` : value)).join('\n\n');
            const label = leaf({ fields, path: plan.label });
            const kept = Object.fromEntries(Object.entries(fields).filter(([name, value]) => !plan.text.includes(name) || typeof value !== 'string'));
            const place = record.line ?? (record.offset === null ? null : blocks.get(`${sourceId}@${record.offset}`)?.source?.line ?? null);
            /** @type {KnowledgeNode} */
            const node = {
                id: unique(`${sourceId}-${idPart({ value: slug({ value: kind }) || kind })}-${idPart({ value: identity ?? String(index + 1) })}`),
                kind,
                label: String(label ?? identity ?? (firstText({ fields }) || `${kind} ${index + 1}`)).replace(/\s+/g, ' ').trim().slice(0, LIMITS.knowledge_shape_label_chars),
                text, salience: 'scope', confidence: 'high',
                source: { sourceId, anchor: record.pointer, collection: id, ...(identity === null ? {} : { key: identity }), ...(place === null ? {} : { line: place }) },
                terms: [...new Set([kind, plan.kind])].map((name) => name.replace(/_/g, ' ')), tags: [], surface: 'document',
                ...(Object.keys(kept).length > 0 ? { fields: kept } : {}),
                ...(record.empty.length > 0 ? { meta: { empty: record.empty } } : {})
            };
            nodes.push(node);
            nodeOf.set(record, node);
            if (identity !== null) entities.set(known, [...(entities.get(known) ?? []), node]);
        }
        for (const [sourceId, count] of beyond) notice({ sourceId, text: `${count} '${plan.kind}' record(s) at '${id}' are beyond the limit of ${cap} and did not become nodes; raise MERCI_LIMIT_KNOWLEDGE_SHAPE_MAX_RECORDS to keep them.` });
    }

    /** @type {Set<string>} */
    const contained = new Set();
    for (const [record, node] of nodeOf) {
        const root = /** @type {KnowledgeNode} */ (documents.get(record.sourceId));
        const parent = record.parent ? nodeOf.get(record.parent) ?? root : root;
        const block = record.offset === null ? undefined : blocks.get(`${record.sourceId}@${record.offset}`);
        if (record.entity !== null) link({ from: parent.id, to: node.id, rel: entityRel({ entity: record.entity }), note: `${record.entity} of ${parent.label}` });
        const container = record.entity !== null ? root : block ?? parent;
        // One container per node: a shared entity belongs to where it was first seen.
        if (!contained.has(node.id)) {
            contained.add(node.id);
            link({ from: container.id, to: node.id, rel: 'contains', note: `${node.kind} at ${record.pointer}` });
        }
    }
    if (shape.outline) applyOutline({ nodes, edges: graph.edges, prose, outline: shape.outline, link });

    // Converted HTML has no offsets into the file the reader can open.
    for (const node of nodes) {
        if (node.source && parsed.get(node.source.sourceId)?.format === 'html') { delete node.source.start; delete node.source.end; delete node.source.line; }
        node.key = nodeKey({ node });
    }
    graph.edges = [...graph.edges, ...edges.map((edge, index) => ({ id: `E${graph.edges.length + index + 1}`, ...edge }))];
    graph.sources = sources.map((source) => ({ id: source.id, path: source.path ?? null, name: source.name, chars: normalizeText({ text: source.text }).length, sha256: sourceSha({ text: source.text }) }));
    graph.stats = statsOf({ nodes, edges: graph.edges });
    return linkDocuments({ graph: keepRemainder({ graph, sources }), shape, versions });
}

/** Whether two readings of one id say nothing different.
 * @param {{left: Record<string, unknown>, right: Record<string, unknown>}} arg0 @returns {boolean} */
function agree({ left, right }) {
    const held = leavesOf({ fields: left });
    return [...leavesOf({ fields: right })].every(([name, value]) => !held.has(name) || JSON.stringify(held.get(name)) === JSON.stringify(value));
}

/**
 * How many records of a collection each document may turn into nodes. A document
 * is never crowded out by a larger one: what small ones leave is shared again.
 * @param {{records: ReadonlyArray<RecordRef>, cap: number}} arg0 @returns {Map<string, number>}
 */
function shares({ records, cap }) {
    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const { sourceId } of records) counts.set(sourceId, (counts.get(sourceId) ?? 0) + 1);
    let left = cap;
    return new Map([...counts].sort((one, other) => one[1] - other[1]).map(([sourceId, count], index) => {
        const share = Math.min(count, Math.ceil(left / (counts.size - index)));
        left -= share;
        return [sourceId, share];
    }));
}

/** @param {{fields: Record<string, unknown>}} arg0 */
function firstText({ fields }) {
    for (const value of leavesOf({ fields }).values()) if (typeof value === 'string' && value.trim() && !/^[\d\s.,:TZ+-]+$/.test(value)) return value;
    return '';
}

/**
 * Enriches the generic text reading with what this corpus repeats: heading
 * families become kinds, recurring labels become section fields, and code,
 * tables and questions stop being anonymous paragraphs.
 * @param {{nodes: Array<KnowledgeNode>, edges: ReadonlyArray<KnowledgeEdge>, prose: ReadonlyArray<{id: string, text: string, headingStyle?: import('./build.mjs').HeadingStyle}>, outline: OutlineShape, link: (edge: Omit<KnowledgeEdge, 'id'>) => unknown}} arg0
 * @returns {void}
 */
function applyOutline({ nodes, edges, prose, outline, link }) {
    const ids = new Set(prose.map((source) => source.id));
    /** @type {Map<string, number>} */
    const levels = new Map();
    /** @type {Set<string>} */
    const tables = new Set();
    for (const { id, text, headingStyle } of prose) {
        for (const heading of headingList({ text, style: headingStyle })) levels.set(`${id}@${heading.start}`, heading.level);
        for (const table of proseTables({ text, style: headingStyle })) tables.add(`${id}@${table.start}`);
    }
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const parents = new Map(edges.filter((edge) => edge.rel === 'contains').map((edge) => [edge.to, edge.from]));
    const labels = new Set(outline.labels);
    const blocks = new Set(outline.blocks);
    /** @type {KnowledgeNode|null} */
    let question = null;
    for (const node of nodes) {
        const source = node.source;
        if (!source || !ids.has(source.sourceId) || source.anchor === 'document' && !node.text) continue;
        const place = `${source.sourceId}@${source.start}`;
        const level = levels.get(place);
        if (level !== undefined && !node.text) {
            const title = String(node.label);
            const above = byId.get(parents.get(node.id) ?? '');
            const family = outline.families.find((entry) => entry.level === level && (entry.via === 'prefix'
                ? wordKey({ value: title.match(/^\p{L}{2,30}(?=\s*[-#:–]|\s+[#№]?\d)/u)?.[0] ?? '' }) === entry.word
                : (entry.parent ? above?.label === entry.parent : above?.source?.anchor === 'document')));
            if (family) node.kind = family.kind;
            question = null;
            continue;
        }
        if (node.id.includes('-r') || node.id.includes('-d-') || !/-p-\d+(?:-\d+)?$/.test(node.id)) continue;
        const text = String(node.text);
        if (blocks.has('table') && tables.has(place)) node.kind = 'table';
        else if (blocks.has('code') && text.startsWith('```')) node.kind = 'code';
        else if (blocks.has('question') && text.trimEnd().endsWith('?') && !text.includes('\n')) { node.kind = 'question'; question = node; continue; }
        else if (question && parents.get(question.id) === parents.get(node.id)) {
            node.kind = 'answer';
            link({ from: node.id, to: question.id, rel: 'answers', note: 'the block after the question' });
        }
        question = null;
        const owner = byId.get(parents.get(node.id) ?? '');
        if (!owner || labels.size === 0) continue;
        for (const line of text.split('\n')) {
            const match = line.match(LABEL_LINE);
            if (match && labels.has(match[1]) && owner.fields?.[match[1]] === undefined) owner.fields = { ...(owner.fields ?? {}), [match[1]]: match[2] };
        }
    }
}

// ─── Pages: a markdown directory ────────────────────────────────────────────

/** @typedef {{path: string, text: string}} WikiPage */

/** Lines the wiki importer already gives a dedicated field. */
const PAGE_MARKERS = new Set(['Read when', 'Not for', 'Epoch']);

/** @param {{page: WikiPage, labels?: ReadonlySet<string>|null}} arg0 @returns {Record<string, unknown>} */
function pageFields({ page, labels = null }) {
    /** @type {Record<string, unknown>} */
    let data = {};
    let body = page.text;
    try {
        const parsed = parseFrontmatter({ text: page.text });
        if (parsed.data) { data = parsed.data; body = parsed.body; }
    } catch { /* malformed front matter is page text, not a reason to lose the page */ }
    const lines = body.split('\n').flatMap((line) => {
        const match = line.match(LABEL_LINE);
        return match && !PAGE_MARKERS.has(match[1]) && (!labels || labels.has(match[1])) ? [/** @type {[string, unknown]} */ ([match[1], match[2]])] : [];
    });
    return Object.fromEntries([...lines.reverse(), ...Object.entries(data)].filter(([name, value]) => value !== null && value !== '' && !['__proto__', 'constructor', 'prototype'].includes(name)));
}

/** @param {{value: unknown}} arg0 @returns {Array<string>} */
const pageRefs = ({ value }) => (Array.isArray(value) ? value : [value]).filter((entry) => typeof entry === 'string')
    .flatMap((entry) => {
        const links = [...String(entry).matchAll(/\[\[([^\]|#]+)[^\]]*\]\]/g)].map((match) => match[1].trim());
        return links.length > 0 ? links : [String(entry).trim()];
    });

/** @param {{pages: ReadonlyArray<WikiPage>}} arg0 */
function pageIndex({ pages }) {
    /** @type {Map<string, string|null>} */
    const index = new Map();
    for (const { path } of pages) {
        const full = path.replace(/\.md$/i, '');
        index.set(full.toLowerCase(), path);
        const stem = (full.split('/').pop() ?? full).toLowerCase();
        // An ambiguous stem names no page.
        if (stem !== full.toLowerCase()) index.set(stem, index.has(stem) ? null : path);
    }
    return index;
}

/**
 * Derives page kinds from what the pages themselves declare — a front-matter
 * `type`/`kind` most pages carry — or from the directories they were sorted
 * into, plus the fields they share and the fields that name other pages.
 * @param {{pages: ReadonlyArray<WikiPage>, minSupport?: number}} arg0
 * @returns {KnowledgeShape}
 */
export function inferPages({ pages, minSupport = LIMITS.knowledge_propose_min_support }) {
    const all = pages.map((page) => ({ page, fields: pageFields({ page }), folder: page.path.split('/').slice(-2, -1)[0] ?? '' }));
    /** @type {Map<string, number>} */
    const names = new Map();
    for (const { fields } of all) for (const name of Object.keys(fields)) names.set(name, (names.get(name) ?? 0) + 1);
    const declared = ['type', 'kind', 'category'].find((name) => all.filter(({ fields }) => typeof fields[name] === 'string').length >= 0.5 * all.length && all.length > 0);
    /** @type {Record<string, number>} */
    const support = {};
    for (const { fields, folder } of all) {
        const group = declared ? String(fields[declared] ?? '') : folder;
        if (group) support[group] = (support[group] ?? 0) + 1;
    }
    const kinds = Object.fromEntries(Object.entries(support)
        .filter(([, count]) => declared || count >= 2)
        .map(([group]) => [group, kindOf({ name: group })]).filter(([, kind]) => kind));
    // A field is shared when enough pages have it, or when most pages of one
    // group do: `Status` belongs to projects even if people never carry it.
    const groupOf = (/** @type {typeof all[number]} */ { fields, folder }) => (declared ? String(fields[declared] ?? '') : folder);
    const shared = [...names].filter(([name, count]) => count >= minSupport || Object.entries(support).some(([group, size]) => size >= 2
        && all.filter((entry) => groupOf(entry) === group && entry.fields[name] !== undefined).length >= 0.6 * size)).map(([name]) => name);
    const index = pageIndex({ pages });
    /** @type {Record<string, string>} */
    const relations = {};
    for (const name of names.keys()) {
        const refs = all.flatMap(({ fields }) => (fields[name] === undefined ? [] : pageRefs({ value: fields[name] })));
        const hits = refs.filter((ref) => index.get(ref.toLowerCase().replace(/\.md$/i, ''))).length;
        if (hits > 0 && hits / refs.length >= 0.5) relations[name] = singular({ word: wordKey({ value: name }) });
    }
    return {
        schema: `${KNOWLEDGE_SCHEMA}/shape`,
        sources: [{ name: `${pages.length} page(s)`, format: 'markdown', template: 'pages', why: declared ? `pages declare '${declared}'` : 'pages are sorted into directories' }],
        collections: [], outline: null, decisions: [],
        pages: { kinds, by: declared ?? 'directory', support, fields: [...new Set([...shared, ...Object.keys(relations)])], relations }
    };
}

/**
 * Applies a pages shape to an imported wiki: page kinds, page fields, and a
 * typed edge for each field that names another page.
 * @param {{graph: KnowledgeGraph, pages: ReadonlyArray<WikiPage & {file: string}>, shape: PagesShape}} arg0
 * @returns {KnowledgeGraph} the same graph
 */
export function shapePages({ graph, pages, shape }) {
    const nodeByFile = new Map(graph.nodes.map((node) => [node.source?.path, node]));
    const nodeByPath = new Map(pages.map((page) => [page.path, nodeByFile.get(page.file)]));
    const index = pageIndex({ pages });
    const labels = new Set(shape.fields);
    for (const page of pages) {
        const node = nodeByPath.get(page.path);
        if (!node) continue;
        const fields = Object.fromEntries(Object.entries(pageFields({ page, labels })).filter(([name]) => labels.has(name) || page.text.startsWith('---')));
        const group = shape.by === 'directory' ? page.path.split('/').slice(-2, -1)[0] ?? '' : String(fields[shape.by] ?? '');
        if (shape.kinds[group]) { node.kind = shape.kinds[group]; node.terms = [node.kind.replace(/_/g, ' ')]; }
        if (typeof fields.title === 'string' && !/^#\s/m.test(page.text)) node.label = fields.title;
        if (Object.keys(fields).length > 0) node.fields = fields;
        for (const [name, rel] of Object.entries(shape.relations)) {
            for (const ref of fields[name] === undefined ? [] : pageRefs({ value: fields[name] })) {
                const target = nodeByPath.get(index.get(ref.toLowerCase().replace(/\.md$/i, '')) ?? '');
                if (target === node) continue;
                graph.edges.push({
                    id: `E${graph.edges.length + 1}`, from: node.id, to: target?.id ?? node.id, rel, note: `${name} = ${ref}`, origin: 'mechanical', surface: 'wiki',
                    confidence: target ? 'high' : 'low', ...(target ? {} : { unresolved: true, targetAnchor: ref })
                });
            }
        }
    }
    graph.stats = statsOf({ nodes: graph.nodes, edges: graph.edges });
    return graph;
}

/**
 * Inspect, then decide: the shape for a set of sources, or null when they are
 * all prose and the caller did not ask for prose to be shaped. A file that
 * claims a format it does not parse as is not plain prose: it gets a shape, so
 * the graph says what was lost.
 * @param {{sources: ReadonlyArray<InspectableSource>, outline?: boolean}} arg0
 * @returns {{shape: KnowledgeShape, report: StructureReport}|null}
 */
export function shapeFor({ sources, outline = false }) {
    const report = inspectSources({ sources });
    if (!outline && !report.sources.some((source) => source.structured || source.warning)) return null;
    return { report, shape: inferShape({ report, outline }) };
}

/**
 * The reviewable proposal for a shape: its vocabulary with the evidence for
 * each entry, and the shape itself, so adopting one adopts both.
 * @param {{shape: KnowledgeShape, report?: StructureReport|null, base?: {kinds: ReadonlyArray<string>}|null}} arg0 -
 *   `base` adds kinds a mixed corpus also needs, e.g. the generic text kinds.
 * @returns {import('./profile.mjs').OntologyProposal}
 */
export function proposeShape({ shape, report = null, base = null }) {
    const vocabulary = shapeVocabulary({ shape });
    if (base) vocabulary.kinds.push(...base.kinds.map((kind) => ({ kind, support: 1, why: 'base vocabulary' })));
    const proposal = proposeOntology({ profile: report?.text ?? profileSources(), vocabulary, shape });
    return { ...proposal, warnings: shapeWarnings({ shape, kinds: proposal.profile.kinds }) };
}

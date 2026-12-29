# Knowledge graph — documents in, entities and links out

Hand over a folder. Nobody has to say what is in it: the SDK reads every file,
measures what it holds, and builds **one typed graph** of the entities and the
links between them. A person reads it as a wiki; an agent queries it.

```
read → inspect → shape → decompose → link → audit
```

No step needs a model. One may help with points the data leaves open, and only by
choosing between answers that were measured.

Two promises hold for every build:

1. **Nothing is left out.** Every word and number of a document is in the graph,
   or the document is named as unread (§3).
2. **Ids never mix.** A record belongs to one document, and its id is unique
   there (§5).

This page covers building a graph from documents. Patches, retrieval, the
decision gate and the OKF exchange are shown in `examples/12_knowledge_graph.mjs`
and `examples/13_knowledge_corpus.mjs`.

---

## 1. Quick start

In a session, point `paths` at files or folders:

```js
const session = client.session(model)
  .withKnowledge({ dir: './store', paths: ['./inbox'], preload: true });

await session.run({ initialInput: 'Which customers have an unpaid invoice?' });
```

Seeding happens only while the store is empty. To keep a store in step with
changing files, use `syncCorpus()`; it rebuilds when something changed and reuses
the store when nothing did:

```js
import { syncCorpus } from 'merci-sdk/knowledge';

const { graph, validation, proposal } = await syncCorpus({ dir: './store', paths: ['./inbox'] });
console.log(graph.stats.kinds);      // what was found, and how much of it
console.log(validation.findings);    // what needs a look, unread files included
console.log(proposal?.warnings);     // how far the derived shape can be trusted
```

`./store/wiki/index.md` is the readable view: one page per node and one table per
kind of record.

To add documents later, use the component:

```js
import { KnowledgeComponent } from 'merci-sdk/knowledge';

const component = new KnowledgeComponent({ dir: './store' });
const { nodes, unread } = await component.ingest({ surface: 'document', input: ['./more'] });
await component.save();
```

---

## 2. What is read

A format is recognised by **parsing** the content; the file name only breaks ties.

| Content | Becomes |
|---|---|
| JSON, JSONL, YAML, XML | one node per record; nested lists are records of their own, an embedded object with an id is an entity |
| CSV, TSV and other delimited text | one node per row |
| Logs, `key=value` lines, `Name: text` transcripts | one node per entry or turn |
| HTML | text with its headings; every table row is also a record |
| Markdown and plain text | sections, paragraphs, definitions, obligations; table rows are records when the shape covers prose |

- **Folders** are read at any depth. Names that start with a dot are skipped.
- **Encodings:** UTF-8 and UTF-16 are recognised. Older one-byte encodings are
  read as a best guess and flagged; `input: { paths, encoding: 'windows-1250' }`
  settles it.
- **Values already in memory** need no file:
  `ingest({ surface: 'data', input: { name: 'orders', data: rows } })`.
- **Prose** keeps the generic reading above. `ontology: 'auto'` also looks for
  repetition in it: headings such as `ADR-12` become a kind, recurring
  `Label: value` lines become fields.

### Files without text

A PDF, a Word file, an image or a binary has no text to read. It does not stop
the batch: the document stays in the graph, `ingest()` lists it in `unread`, and
the validator reports `source-incomplete`. Only when *no* file can be read is that
an error.

Pass `extract` to turn such files into text. `ingestDocument()` transcribes
images with a vision model, and PDFs on providers that accept them; any other
format needs its own converter:

```js
import { ingestDocument } from 'merci-sdk';

const session = client.session(model).withKnowledge({
  paths: ['./inbox'],
  extract: ({ path }) => ingestDocument({ client, model, path }),
});
```

Extracted text is marked as such on its document, and a file `extract` fails on
stays in `unread` with the reason. `syncCorpus()` has no `extract`: give it
`sources` whose text you extracted yourself.

---

## 3. Nothing is left out

After every build, each document is compared with its source word for word, by a
scanner that shares no code with the parsers. What no record or paragraph holds —
a preamble above a log, a broken JSONL line, a comment, a page title — is kept on
the document's own node, with its line number.

Run the same check yourself:

```js
import { auditDocuments, decomposeSources, proposeShape, readDocuments, shapeFor } from 'merci-sdk/knowledge';

const sources = readDocuments({ paths: ['./inbox'] });
const { shape, report } = shapeFor({ sources, outline: true });
const graph = decomposeSources({ sources, shape, profile: proposeShape({ shape, report }).profile });

const audit = auditDocuments({ graph, sources });
for (const { name, status, words, missing } of audit.documents) console.log(name, status, words, missing);
```

`status` is `complete`, `partial` (see `missing`) or `unread` (see `reason`).

What is left out **on purpose**: scripts and styles in HTML (JSON inside a script
is kept) and hidden files. What the check does **not** cover: punctuation and
signs — it compares words and numbers.

---

## 4. The shape

The shape says how measured data becomes a graph: which collections exist, what
one record is called, which field identifies it, what a reader sees as its name,
and which fields refer to other records. It is plain JSON and nothing in it is
configured — it is derived, whatever language the names are in.

```js
import { inferShape, inspectSources, readDocuments } from 'merci-sdk/knowledge';

const report = inspectSources({ sources: readDocuments({ paths: ['./inbox'] }) });
const shape = inferShape({ report });
for (const { id, kind, key, label, relations, confidence, doubts } of shape.collections) {
  console.log(id, kind, key, label, relations.map(({ rel, to }) => `${rel} → ${to}`), confidence, doubts);
}
```

**How far to trust it.** `confidence` says how much data stands behind a reading:
`low` below 3 records, `medium` below 30, `high` from there. `doubts` says what to
check. `proposal.warnings` collects both, plus questions nobody answered and
limits that were hit.

| Data | What happens |
|---|---|
| Very large | everything is measured, nothing is sampled away; an identifier may be missing or repeated on 1% of the records |
| Very small | a shape is still derived, marked `low`; more data leads it as soon as it arrives |

**Open points.** Where the data allows several answers, the measured default is
used. With `ontology: 'auto'` and a decision gate — or with `refineShape()` — a
model picks one of the listed candidates; an unlisted or unsure answer changes
nothing. One pass asks up to 24 questions, the most consequential first, marks
the rest `skipped`, and continues with them when called again.

---

## 5. Documents, ids and links

Every record node carries its identity: `source.sourceId` (the document),
`source.collection` and `source.key`. `T-1` in one annex and `T-1` in another are
two nodes with two values.

What connects them is always an edge:

| Edge | Meaning |
|---|---|
| `contains` | the document, section or record that holds a node |
| a relation named by the data, e.g. `customer` | a field that refers to another record |
| `counterpart` | the same id, or the same section of a text, in another document whose content matches; the note says what differs |

A reference resolves inside its own document first. If only other documents hold
the id, each of them is linked and named, with a lower `confidence`; none is
picked. A reference to nothing stays visible as an `unresolved` edge. A shared id
is no evidence by itself: records that share a number and nothing else get no
`counterpart`.

Documents ingested one by one are linked like documents ingested together, as long
as the shape knows the relation — so measure files that refer to each other
together once.

### When one document replaces another

The graph maps entities and links; it does not track history. It never decides on
its own that a document is outdated. If you know it, say so, oldest first:

```js
await component.supersede({ versions: [['./more/annex-signed.json', './more/annex-amended.json']] });
await component.save();
```

The older document is retired as a whole: queries skip it unless
`includeDeprecated` is set. The statement is kept with the store, and an empty
list takes it back. `syncCorpus({ versions })` does the same.

---

## 6. Review, then promise

A derived shape is a *proposal*, and it follows the data on every sync. Adopt it
to hold later data to it:

```js
import { KnowledgeComponent, readDocuments } from 'merci-sdk/knowledge';

const keeper = new KnowledgeComponent({ dir: './reviewed', ontology: 'adopted' });
const reviewed = keeper.propose({ sources: readDocuments({ paths: ['./inbox'] }) });
console.log(reviewed.kinds, reviewed.warnings);   // read this first
await keeper.adopt();
```

An adopted collection keeps its kind, key, label and links. A new column is data,
not a schema change. A collection the shape does not know is still read: it is
marked `graph.ontology.status: 'extended'` and proposed, and `adopt()` makes it
part of the promise.

`evolve()` compares newer data with the promise and lists every difference before
anything changes:

```js
const { changes, expected } = await keeper.evolve({ sources: readDocuments({ paths: ['./inbox', './more'] }) });
for (const { collection, change, detail } of changes) console.log(collection, change, detail);
await keeper.adopt({ expected });   // refused if somebody adopted in between
```

| `change` | Meaning |
|---|---|
| `added` | a collection the shape did not know |
| `extended` | new fields, links or variants of a known one |
| `refitted` | a `low` reading, measured again on enough data |
| `differs` | the data contradicts the promise; reported, **not** applied |

To replace a promise instead of extending it, `propose()` from all the data and
`adopt()` the result.

---

## 7. Limits

| Limit | Default | Effect |
|---|---|---|
| `MERCI_LIMIT_KNOWLEDGE_SHAPE_MAX_RECORDS` | no practical limit | records per collection that become nodes; if lowered, the rest are counted in a finding |
| `MERCI_LIMIT_KNOWLEDGE_SHAPE_MAX_DECISIONS` | 24 | questions one `refineShape()` pass may ask |
| `MERCI_LIMIT_KNOWLEDGE_PROPOSE_MIN_SUPPORT` | 3 | occurrences a pattern needs, and the records below which a reading is `low` |
| `MERCI_LIMIT_KNOWLEDGE_PROPOSE_MAX_KINDS` | 24 | derived kinds an adoption accepts; nothing is lost above it, but adopting needs a higher limit |
| `MERCI_LIMIT_KNOWLEDGE_SHAPE_MAX_DEPTH` | 32 | nesting followed before a value stays inline on its record |

A prompt never receives the whole graph: the block and every query answer have a
budget (`MERCI_LIMIT_KNOWLEDGE_QUERY_BUDGET_CHARS`), and the agent asks for more with
`knowledge_query`. All of them are ordinary [limits](LIMITS.md).

---

## 8. Where to look next

- `examples/34_unknown_data.mjs` — this page as one live program.
- `examples/12_knowledge_graph.mjs` — enrichment by a model, the decision gate, a
  budgeted answer.
- `examples/13_knowledge_corpus.mjs` — wiki, ontology, corpus cache, OKF exchange.
- [`docs/MIGRATION.md`](MIGRATION.md) — what changes for an existing store.

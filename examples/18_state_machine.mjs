// @ts-check
/**
 * Example 18 — State machine: a node verify gate + a contract completion gate.
 *
 * A hand-built 3-node graph (`outline → draft → finalize`) executed with the
 * shared StateContext:
 *
 *   A — node verify : the `draft` node owns the gate — an LLM judge checks the
 *       artifact against explicit criteria; a rejection re-runs the node with
 *       the judge's evidence fed back, bounded by `contract.maxRetries`.
 *   B — completion gate : `run({ contract })` adds deterministic criteria over
 *       the final context; a failed criterion marks the run `failed` instead of
 *       reporting done, and the example proves the criterion rejects an empty
 *       artifact without spending an API call.
 *   C — durability : `save()` / `StateMachine.load()` round-trips phase,
 *       current node, visited counts, history, context and verify attempts, so
 *       a restart resumes the machine where it stopped.
 *   REA — trajectory : the run persists a kernel REA trajectory under
 *       `scratchpad/examples/18-state-machine/rea-runs/`; `save()` carries its
 *       `reaRunId` and `StateMachine.load()` restores that provenance while a
 *       resumed run creates its own kernel run.
 *
 * Public API: `StateMachine`, `wireStateMachineEvents`, `judgeArtifact`,
 * `LocalFileRunTrajectoryStore`.
 *
 * Run: `node examples/18_state_machine.mjs`
 * Needs: `PROVIDER` + provider credentials in `secret.env`.
 *
 * @version 0.23.0
 */
import { join } from 'node:path';
import { EVENTS, LocalFileRunTrajectoryStore, REA_RECORD_TYPE, REA_RUN_STATUS, REA_STOP_REASON, StateMachine, initializeClient, loadCredentials, log } from 'merci-sdk';
import { SCRATCH_DIR } from './_shared/real-tools.mjs';
import { judgeArtifact, logReaSnapshot, reportUsage, resolveExample, runMain, trackUsage, warnEmptyAnswer, wireClient, wireReaEvents, wireStateMachineEvents } from './_shared/example-utils.mjs';

const OBJECTIVE = 'Write a database-migration preflight checklist with exactly three bullet items, plus a one-line risk note.';
const REA_DIR = join(SCRATCH_DIR, '18-state-machine', 'rea-runs');
const PROVENANCE_GRAPH = {
    entry: 'first',
    nodes: [
        { id: 'first', execute: () => 'first' },
        { id: 'second', execute: () => 'second', terminal: true },
    ],
    edges: [{ from: 'first', to: 'second' }],
};

const DRAFT_CRITERIA = [
    { name: 'the artifact is a preflight checklist with exactly three bullet items' },
    { name: 'the artifact states the migration risk in one line' },
];

/** Hand-built graph; the draft's verify gate is attached in main() (it needs the client). */
/** @param {{model: string}} arg0 */
function buildGraph({ model }) {
    return {
        entry: 'outline',
        nodes: [
            { id: 'outline', model, systemPrompt: 'You are a migration planner. Output a plain 3-line outline of the preflight checklist.', userPromptTemplate: OBJECTIVE },
            { id: 'draft', model, systemPrompt: 'You are a precise technical writer. Produce the final artifact: exactly three bullet lines (each starting with "- ") and one closing risk line. No preamble.', userPromptTemplate: 'Outline:\n{{context.outline}}' },
            { id: 'finalize', model, terminal: true, systemPrompt: 'Normalize the draft: keep the three bullet items and the risk line exactly as written and add nothing.', userPromptTemplate: 'Draft:\n{{context.draft}}' },
        ],
        edges: [
            { from: 'outline', to: 'draft' },
            { from: 'draft', to: 'finalize' },
        ],
    };
}

let failures = 0;
/** @param {{name: string, passed: boolean, detail?: string}} arg0 */
function check({ name, passed, detail }) {
    if (!passed) failures += 1;
    log.check({ name, passed, detail });
}

async function main() {
    const { provider, defaultModel, toolModel } = resolveExample();
    const model = defaultModel || toolModel;
    log.header({ t: `Example 18 — State Machine (${provider})` });

    const { client } = await initializeClient({ provider, options: loadCredentials({ provider }) });
    wireClient({ client });
    const usage = trackUsage({ client });

    const contract = {
        maxRetries: 2,
        criteria: [
            {
                name: 'a draft artifact exists',
                /** @param {{getAll: () => Record<string, any>}} ctx */
                check: (ctx) => {
                    const draft = String(ctx.getAll()?.draft ?? '').trim();
                    return { passed: draft.length > 0, evidence: draft ? `${draft.length} char(s)` : 'context.draft is empty' };
                },
            },
            {
                name: 'the artifact carries three bullet lines',
                /** @param {{getAll: () => Record<string, any>}} ctx */
                check: (ctx) => {
                    const bullets = String(ctx.getAll()?.draft ?? '').split('\n').filter((l) => l.trim().startsWith('- ')).length;
                    return { passed: bullets >= 3, evidence: `${bullets} bullet line(s)` };
                },
            },
        ],
    };

    const graph = buildGraph({ model });
    const draftNode = /** @type {Record<string, any>} */ (graph.nodes.find((n) => n.id === 'draft'));
    let gateCalls = 0;
    let gatePassed = false;
    draftNode.verify = async (/** @type {any} */ output) => {
        gateCalls += 1;
        const verdict = await judgeArtifact({ client, model, criteria: DRAFT_CRITERIA, state: { objective: OBJECTIVE, artifact: String(output ?? '') } });
        gatePassed = verdict.passed;
        return verdict;
    };

    const trajectoryStore = new LocalFileRunTrajectoryStore({ dir: REA_DIR });
    log.option({ name: 'REA trajectory dir', value: REA_DIR, source: 'new LocalFileRunTrajectoryStore({ dir })' });
    const sm = new StateMachine({ graph, options: { client, defaultModel: model, rea: { trajectoryStore } } });
    wireStateMachineEvents({ sm });
    wireReaEvents({ emitter: sm });
    /** @type {string[]} */
    const reaRunIds = [];
    sm.on(EVENTS.REA.RUN_STARTED, (e) => { reaRunIds.push(String(e.runId)); });

    // ── A/B: run with the node gate + the contract completion gate ──────────
    log.section({ t: 'A/B · run with verify gate + completion criteria' });
    log.user({ m: OBJECTIVE });
    const finalContext = await sm.run({ contract: contract });
    const draft = String(finalContext.getAll().draft ?? '');
    warnEmptyAnswer({ answer: draft, label: 'the state machine' });
    check({ name: 'the machine reached its terminal node', passed: sm.phase === 'done', detail: `phase=${sm.phase} history=${sm.history.length}` });
    check({ name: 'the draft verify gate ran and passed', passed: gateCalls >= 1 && gatePassed, detail: `calls=${gateCalls} lastPassed=${gatePassed}` });

    const recheck = await contract.criteria[1].check(sm.context);
    check({ name: 'the completion criteria accept the final context', passed: recheck.passed, detail: recheck.evidence });

    // ── C: durability — save/load round-trip ────────────────────────────────
    log.section({ t: 'C · save() → StateMachine.load() + REA trajectory' });
    const json = sm.save();
    const savedPayload = /** @type {Record<string, any>} */ (JSON.parse(json));
    const reaRunId = savedPayload.reaRunId;
    check({
        name: 'save() records a string reaRunId for the kernel run',
        passed: typeof reaRunId === 'string' && reaRunId.length > 0 && reaRunIds[0] === reaRunId,
        detail: `reaRunId=${String(reaRunId ?? 'null')} rootRuns=${reaRunIds.length}`,
    });
    const trajectory = typeof reaRunId === 'string' ? await trajectoryStore.load(reaRunId) : null;
    logReaSnapshot({ label: '18 state machine', snapshot: trajectory });
    const trajectoryRecords = trajectory ? trajectory.records : [];
    const hasVerificationReflection = trajectoryRecords.some((r) => {
        const record = /** @type {Record<string, any>} */ (r);
        const kind = record.kind ?? record.reflection?.kind;
        const passed = record.passed ?? record.reflection?.passed;
        return record.type === REA_RECORD_TYPE.REFLECTION && kind === 'verification' && passed === true;
    });
    const hasStopDecision = trajectoryRecords.some((r) => {
        const record = /** @type {Record<string, any>} */ (r);
        return record.type === REA_RECORD_TYPE.DECISION && (record.decisionKind === 'stop' || record.kind === 'stop');
    });
    const hasRunEnded = trajectoryRecords.some((r) => r.type === REA_RECORD_TYPE.RUN_ENDED);
    check({
        name: 'the run persisted a done/completed REA trajectory',
        passed: Boolean(trajectory) && trajectory?.state.status === REA_RUN_STATUS.DONE && trajectory?.state.stopReason === REA_STOP_REASON.COMPLETED,
        detail: trajectory ? `status=${String(trajectory.state.status)}/${String(trajectory.state.stopReason)} records=${trajectory.records.length}` : 'no trajectory',
    });
    check({
        name: 'the REA trajectory records a passing verification reflection, stop decision and run.ended',
        passed: hasVerificationReflection && hasStopDecision && hasRunEnded,
        detail: `verification=${hasVerificationReflection} stopDecision=${hasStopDecision} runEnded=${hasRunEnded}`,
    });

    const resumed = StateMachine.load({ json, graph: sm.graph, options: { client, defaultModel: model, rea: { trajectoryStore } } });
    check({
        name: 'load() restores phase, current node and context',
        passed: resumed.phase === sm.phase && resumed.current === sm.current && String(resumed.context.getAll().draft ?? '') === draft,
        detail: `phase=${resumed.phase} current=${resumed.current} history=${resumed.history.length}`,
    });
    check({
        name: 'load() preserves saved reaRunId provenance in save()',
        passed: /** @type {Record<string, any>} */ (JSON.parse(resumed.save())).reaRunId === reaRunId,
        detail: `saved=${String(reaRunId)} restored=${String(/** @type {Record<string, any>} */ (JSON.parse(resumed.save())).reaRunId)}`,
    });

    const provenance = new StateMachine({ graph: PROVENANCE_GRAPH, options: { rea: { trajectoryStore } } });
    await provenance.step();
    const midJson = provenance.save();
    const midPayload = /** @type {Record<string, any>} */ (JSON.parse(midJson));
    const midResumed = StateMachine.load({ json: midJson, graph: PROVENANCE_GRAPH, options: { rea: { trajectoryStore } } });
    /** @type {string[]} */
    const resumedRunIds = [];
    midResumed.on(EVENTS.REA.RUN_STARTED, (e) => { resumedRunIds.push(String(e.runId)); });
    const provenanceBeforeRun = /** @type {Record<string, any>} */ (JSON.parse(midResumed.save())).reaRunId;
    await midResumed.run();
    const provenanceAfterRun = /** @type {Record<string, any>} */ (JSON.parse(midResumed.save())).reaRunId;
    check({
        name: 'a resumed run keeps saved provenance and uses its own kernel run id',
        passed: typeof midPayload.reaRunId === 'string'
            && provenanceBeforeRun === midPayload.reaRunId
            && typeof provenanceAfterRun === 'string'
            && provenanceAfterRun !== midPayload.reaRunId
            && resumedRunIds.includes(provenanceAfterRun),
        detail: `saved=${String(midPayload.reaRunId)} before=${String(provenanceBeforeRun)} after=${String(provenanceAfterRun)} runs=${resumedRunIds.length}`,
    });

    const rejected = await contract.criteria[0].check({ getAll: () => ({}) });
    check({ name: 'the completion gate rejects an empty artifact', passed: rejected.passed === false, detail: rejected.evidence });

    reportUsage({ provider, usage });
    if (failures > 0) throw new Error(`${failures} check(s) failed`);
    log.success({ m: 'Verify gate, completion criteria and durability verified.' });
}

runMain({ mainFn: main });

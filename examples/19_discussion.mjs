// @ts-check
/**
 * Example 19 — A decision group: task DAG → debate → judge → conclude.
 *
 * One DiscussionSession, three named roles, one real decision (ship the v2
 * billing API on Friday or not). The ledger is the single source of truth, so
 * every phase builds on the previous one:
 *
 *   A — runTasks : a dependsOn DAG seeds the ledger in dependency order.
 *   B — discuss  : one sequential debate turn (allowPass + a termination
 *                  predicate that stops the run at the ledger cap).
 *   C — judge    : an asVerdict judge scores the strongest contribution.
 *   D — conclude : discuss → judge → bounded replan → aggregate, `accepted`.
 *   E — ledger   : the cap is deliberately tiny (5) so eviction fires; every
 *                  drop is announced via `discussion:ledger_pruned`, the next
 *                  turn sees an explicit "[Earlier discussion entries omitted]"
 *                  marker, and appended − retained must equal the announced
 *                  drops — eviction is never silent.
 *   F — save/load + REA : `save()` is version 1 with a `reaRunId`; `load()`
 *                  restores the ledger/pruning state and that run provenance,
 *                  while the trajectory under
 *                  `scratchpad/examples/19-discussion/rea-runs/` holds plan,
 *                  action, observation, reflection, decision and run.ended.
 *
 * Public API: `DiscussionSession`, `LocalFileRunTrajectoryStore`, `EVENTS`,
 * `initializeClient`, `loadCredentials`, `log`.
 *
 * Run: `node examples/19_discussion.mjs`
 * Needs: `PROVIDER` + provider credentials in `secret.env`.
 *
 * @version 0.23.0
 */
import { join } from 'node:path';
import {
    DiscussionSession, EVENTS, LocalFileRunTrajectoryStore,
    REA_RECORD_TYPE, REA_RUN_STATUS, REA_STOP_REASON,
    initializeClient, loadCredentials, log,
} from 'merci-sdk';
import { SCRATCH_DIR } from './_shared/real-tools.mjs';
import { logReaSnapshot, reportUsage, resolveExample, runMain, trackUsage, warnEmptyAnswer, wireClient, wireDiscussionEvents, wireReaEvents } from './_shared/example-utils.mjs';

const OBJECTIVE = 'Decide whether the v2 billing API ships this Friday and name the conditions that must hold before it does.';
const REA_DIR = join(SCRATCH_DIR, '19-discussion', 'rea-runs');

/** Deliberately tiny — section E exists to watch the memory-safety valve fire. */
const LEDGER_CAP = 5;

const TASKS = [
    { title: 'collect constraints', assignee: 'sre', description: 'List the top three operational constraints for a Friday ship. At most 50 words.' },
    { title: 'assess impact', assignee: 'product', dependsOn: ['collect constraints'], description: 'Given the constraints already on the ledger, state the customer impact of a one-week delay. At most 50 words.' },
    { title: 'draft go/no-go', assignee: 'lead', dependsOn: ['assess impact'], description: 'Draft the go/no-go recommendation with exactly one condition. At most 50 words.' },
];

/**
 * Prints the check and fails the run (non-zero exit) when it does not hold.
 * @param {{name: string, ok: boolean, detail?: string}} arg0
 */
function check({ name, ok, detail = '' }) {
    log.check({ name, passed: ok, detail });
    if (!ok) throw new Error(`check failed: ${name}${detail ? ` — ${detail}` : ''}`);
}

async function main() {
    const { provider, defaultModel, toolModel } = resolveExample();

    log.header({ t: `Example 19 — Multi-agent decision group (${provider})` });
    log.option({ name: 'provider', value: provider, source: 'resolveProvider()' });
    log.option({ name: 'objective', value: OBJECTIVE, source: 'DiscussionSession options.objective' });
    log.option({ name: 'ledger cap', value: LEDGER_CAP, source: "options.maxLedgerEntries + ledgerPruneMode: 'marker'" });

    const { client } = await initializeClient({ provider, options: loadCredentials({ provider }) });
    wireClient({ client });
    const usage = trackUsage({ client });

    const AGENT_CONFIGS = [
        { name: 'product', persona: 'You are the product lead. Argue from customer value; at most 50 words.', model: defaultModel, provider },
        { name: 'sre', persona: 'You are the SRE. Attack operational risk with concrete constraints; at most 50 words.', model: toolModel, provider },
        { name: 'lead', persona: 'You are the engineering lead and mediator. Weigh both sides and drive to a decision; at most 50 words.', model: defaultModel, provider },
    ];
    const trajectoryStore = new LocalFileRunTrajectoryStore({ dir: REA_DIR });
    const rea = { trajectoryStore };
    log.option({ name: 'REA trajectory dir', value: REA_DIR, source: 'new LocalFileRunTrajectoryStore({ dir })' });
    const group = new DiscussionSession({
        client,
        options: { objective: OBJECTIVE, maxLedgerEntries: LEDGER_CAP, ledgerPruneMode: 'marker', rea },
    });
    wireDiscussionEvents({ group });
    wireReaEvents({ emitter: group });
    /** @type {string[]} */
    const reaRunIds = [];
    group.on(EVENTS.REA.RUN_STARTED, (e) => { reaRunIds.push(String(e.runId)); });

    /** @type {Array<{ dropped: number, prunedTotal: number, cap: number, summarized: boolean }>} */
    const prunes = [];
    /** @type {string[]} */
    const dagOrder = [];
    let appended = 0;
    group.on('discussion:dag_order', (e) => { dagOrder.push(...e.order); });
    group.on('discussion:ledger_entry', () => { appended++; });
    group.on('discussion:ledger_pruned', (e) => {
        prunes.push(e);
        log.warn({ m: `ledger eviction announced: dropped ${e.dropped} (total ${e.prunedTotal}/${e.cap}, summarized=${e.summarized}) — the next turn sees the omission marker` });
    });

    for (const agent of AGENT_CONFIGS) group.addAgent(agent);
    log.list({ title: 'agents', items: group.getAgents().map((a) => a.name) });

    // ── A: the task DAG seeds the ledger ─────────────────────────────────────
    log.section({ t: 'A — runTasks: dependency-ordered seeding' });
    await group.runTasks({ tasks: TASKS, sequential: true });
    const seeded = /** @type {Array<any>} */ (group.getLedger());
    check({
        name: 'runTasks followed dependsOn order and every task produced text',
        ok: dagOrder.join(' → ') === TASKS.map((t) => t.title).join(' → ')
            && seeded.length === TASKS.length
            && seeded.every((e) => e.type === 'task' && !String(e.content).startsWith('[error:')),
        detail: `order=${dagOrder.join(' → ')} entries=${seeded.length} authors=${seeded.map((e) => e.author).join(',')}`,
    });
    log.list({ title: 'seeded ledger', items: seeded.map((e) => `${e.author} (${e.type}): ${log.truncate({ text: String(e.content).replace(/\s+/g, ' '), n: 70 })}`) });

    // ── B: one debate turn, bounded by the termination predicate ─────────────
    log.section({ t: 'B — discuss: one sequential turn, allowPass, termination' });
    const debate = await group.discuss({
        instruction: 'Debate the go/no-go draft: challenge its weakest assumption and defend your strongest condition.',
        turns: 2,
        sequential: true,
        allowPass: true,
        /** @param {{ledger: Array<any>}} arg0 */
        termination: ({ ledger }) => ledger.length >= LEDGER_CAP,
    });
    check({
        name: 'discuss stopped on the termination predicate after one turn',
        ok: debate.stopped === true && debate.reason === 'termination condition met' && debate.turns === 1,
        detail: JSON.stringify(debate),
    });

    // ── C: the judge returns a machine-readable verdict ──────────────────────
    log.section({ t: 'C — judge: asVerdict' });
    const verdict = /** @type {any} */ (await group.judge({
        instruction: 'Judge the debate: is the go/no-go defensible and specific?',
        options: { asVerdict: true },
    }));
    check({
        name: 'judge returned a structured verdict',
        ok: typeof verdict?.passed === 'boolean' && Number.isFinite(verdict?.score) && (verdict?.revision === 'minor' || verdict?.revision === 'full'),
        detail: `passed=${verdict?.passed} score=${verdict?.score} revision=${verdict?.revision} reason=${log.truncate({ text: String(verdict?.reason ?? ''), n: 90 })}`,
    });

    // ── D: the closed loop — conclude ────────────────────────────────────────
    log.section({ t: 'D — conclude: discuss → judge → replan* → aggregate' });
    const conclusion = /** @type {any} */ (await group.conclude({
        instruction: 'Produce the final go/no-go decision and the conditions that must hold before Friday.',
        options: {
            maxRounds: 1,
            discuss: { turns: 1, instruction: 'Re-examine the strongest remaining objection.' },
            judge: { minScore: 70, instruction: 'Judge whether the decision is defensible, specific, and its conditions are explicit.' },
            aggregate: { persona: 'You are the decision owner. State the final go/no-go and its conditions in at most 80 words.' },
        },
    }));
    warnEmptyAnswer({ answer: conclusion?.content, label: 'the discussion' });
    check({
        name: 'conclude aggregated a final decision',
        ok: typeof conclusion?.content === 'string' && conclusion.content.trim().length > 0 && !conclusion.content.startsWith('[error:'),
        detail: `accepted=${conclusion?.accepted} score=${conclusion?.verdict?.score ?? 'n/a'} content=${log.truncate({ text: String(conclusion?.content ?? '').replace(/\s+/g, ' '), n: 120 })}`,
    });

    // ── E: every eviction is announced ───────────────────────────────────────
    log.section({ t: 'E — ledger valve: announced evictions, no silent drops' });
    const finalLedger = /** @type {Array<any>} */ (group.getLedger());
    const retained = finalLedger.length;
    const dropped = prunes.reduce((n, e) => n + e.dropped, 0);
    check({
        name: 'ledger evictions are announced and add up',
        ok: prunes.length > 0
            && dropped === appended - retained
            && retained <= LEDGER_CAP
            && prunes.every((e) => e.dropped > 0 && e.summarized === false && e.cap === LEDGER_CAP),
        detail: `appended=${appended} retained=${retained} announced=${dropped} events=${prunes.length} cap=${LEDGER_CAP}`,
    });
    log.list({ title: 'retained ledger', items: finalLedger.map((e) => `${e.author} (${e.type}): ${log.truncate({ text: String(e.content).replace(/\s+/g, ' '), n: 70 })}`) });

    // ── F: save/load restores ledger/prune state and REA provenance ─────────
    log.section({ t: 'F — save()/load() + REA trajectory' });
    const savedJson = group.save();
    const saved = /** @type {Record<string, any>} */ (JSON.parse(savedJson));
    const reaRunId = saved.reaRunId;
    check({
        name: 'save() is version 1 with a string reaRunId',
        ok: saved.version === 1 && typeof reaRunId === 'string' && reaRunId.length > 0 && reaRunIds.at(-1) === reaRunId,
        detail: `version=${saved.version} reaRunId=${String(reaRunId ?? 'null')} rootRuns=${reaRunIds.length}`,
    });
    const restored = DiscussionSession.load({
        json: savedJson,
        options: { client, objective: OBJECTIVE, maxLedgerEntries: LEDGER_CAP, ledgerPruneMode: 'marker', rea },
        agents: AGENT_CONFIGS,
    });
    const restoredLedger = /** @type {Array<any>} */ (restored.getLedger());
    const restoredSaved = /** @type {Record<string, any>} */ (JSON.parse(restored.save()));
    check({
        name: 'load() restores the ledger, pruning state and saved reaRunId',
        ok: restoredLedger.length === retained
            && restoredLedger.every((e, i) => e.author === finalLedger[i].author && e.content === finalLedger[i].content && e.type === finalLedger[i].type)
            && restoredSaved.version === 1
            && restoredSaved.prunedCount === saved.prunedCount
            && restoredSaved.prunedCap === saved.prunedCap
            && restoredSaved.ledgerPruneMode === saved.ledgerPruneMode
            && restoredSaved.reaRunId === saved.reaRunId,
        detail: `ledger=${restoredLedger.length} pruned=${String(restoredSaved.prunedCount)}/${String(restoredSaved.prunedCap)} mode=${String(restoredSaved.ledgerPruneMode)} reaRunId=${String(restoredSaved.reaRunId)}`,
    });
    const trajectory = typeof reaRunId === 'string' ? await trajectoryStore.load(reaRunId) : null;
    logReaSnapshot({ label: '19 discussion', snapshot: trajectory });
    const recordTypes = trajectory ? trajectory.records.map((r) => String(r.type)) : [];
    const requiredTypes = [
        REA_RECORD_TYPE.PLAN_UPDATED,
        REA_RECORD_TYPE.ACTION_SELECTED,
        REA_RECORD_TYPE.ACTION_STARTED,
        REA_RECORD_TYPE.OBSERVATION,
        REA_RECORD_TYPE.REFLECTION,
        REA_RECORD_TYPE.DECISION,
        REA_RECORD_TYPE.RUN_ENDED,
    ];
    check({
        name: 'the conclude run persisted a REA trajectory matching the judge outcome with plan/action/observation/reflection/decision/run.ended',
        ok: Boolean(trajectory)
            && (conclusion?.accepted === true
                ? trajectory?.state.status === REA_RUN_STATUS.DONE && trajectory?.state.stopReason === REA_STOP_REASON.COMPLETED
                : trajectory?.state.status === REA_RUN_STATUS.FAILED
                    && (trajectory?.state.stopReason === REA_STOP_REASON.VERIFICATION || trajectory?.state.stopReason === REA_STOP_REASON.ERROR))
            && requiredTypes.every((type) => recordTypes.includes(type)),
        detail: trajectory
            ? `accepted=${conclusion?.accepted} status=${String(trajectory.state.status)}/${String(trajectory.state.stopReason)} records=${trajectory.records.length} missing=${requiredTypes.filter((type) => !recordTypes.includes(type)).join(', ') || 'none'}`
            : 'no trajectory',
    });

    reportUsage({ provider, usage });
    log.success({ m: 'Discussion decision group complete.' });
}

runMain({ mainFn: main });

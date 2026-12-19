// @ts-check
/**
 * Example 21 — Observability: correlation, custom observers, typed errors, abort.
 *
 *   1–3 — deterministic, NO provider: the `{ runId, parentRunId, sessionId, ts }`
 *          envelope (`RunContext`/`stampEvent`/`stampStreamEvent`), a custom
 *          `EventEmitterApiObserver` driven by hand, the typed-error layer
 *          (`isAbortError`, `wrapError` → `AbortedError` / `BackendError`), and
 *          a REA kernel run proving record/event correlation, trajectory
 *          persistence and `evaluateStop` first-match precedence.
 *   4–7 — LIVE (needs a backend): subscribe to the client event families and
 *          read the run→step correlation trail, including REA events and the
 *          `getLastReaRun()` snapshot; route one session through a custom
 *          observer via `.withApiObserver({ observer })`; watch an unknown
 *          model become a typed `BackendError`; abort a run and collect the
 *          `aborted` event.
 *
 * Public API: `EVENTS`, `RunContext`, `stampEvent`, `stampStreamEvent`,
 * `EventEmitterApiObserver`, `BackendError`, `AbortedError`, `isAbortError`,
 * `wrapError`, `.withApiObserver({ observer })`, `MerciEventEmitter`,
 * `createHooks`, `STOP`, `PHASES`, `enterPhase`, `createReaRun`,
 * `InMemoryRunTrajectoryStore`, `evaluateStop`, `REA_RECORD_TYPE`,
 * `REA_RUN_STATUS`, `REA_STOP_REASON`, `getLastReaRun`.
 *
 * Run: `node examples/21_observability.mjs`
 * Needs: `PROVIDER` + provider credentials in `secret.env` (only for sections 4–7).
 *
 * @version 0.23.0
 */
import { EventEmitter } from 'node:events';
import {
    AbortedError, BackendError, EVENTS, EventEmitterApiObserver, InMemoryRunTrajectoryStore, MerciEventEmitter,
    PHASES, REA_RECORD_TYPE, REA_RUN_STATUS, REA_STOP_REASON, RunContext, STOP, createHooks, createReaRun,
    enterPhase, evaluateStop, initializeClient, isAbortError, loadCredentials, log, stampEvent, stampStreamEvent,
    wrapError,
} from 'merci-sdk';
import { logReaSnapshot, resolveExample, reportUsage, runMain, trackUsage, warnEmptyAnswer, wireClient } from './_shared/example-utils.mjs';

let failures = 0;
/** @param {{name: string, passed: boolean, detail?: string}} arg0 */
function check({ name, passed, detail }) {
    if (!passed) failures += 1;
    log.check({ name, passed, detail });
}

/** @param {unknown} id - An envelope field (runId, parentRunId, …). */
const short = (id) => String(id ?? '—').slice(0, 8);

async function main() {
    log.header({ t: 'Example 21 — Observability' });

    // ── 1 · correlation envelope (deterministic, no backend) ─────────────────
    log.section({ t: '1 · { runId, parentRunId, sessionId, ts }' });
    const parent = new RunContext({ sessionId: 'observability-demo' });
    const child = RunContext.child(parent);
    const rootEvent = parent.wrap({ name: EVENTS.CLIENT.RUN_START, payload: { provider: 'demo', model: 'demo' } });
    const childEvent = child.wrap({ name: EVENTS.CLIENT.API_REQUEST, payload: { model: 'demo' } });
    const streamed = stampStreamEvent({ event: { type: 'text', content: 'hi' }, runContext: child });
    const standalone = stampEvent({ name: EVENTS.CLIENT.WARNING, payload: { message: 'demo' }, runContext: child });
    check({ name: 'root event: parentRunId is null', passed: rootEvent.runId === parent.runId && rootEvent.parentRunId === null && rootEvent.sessionId === 'observability-demo', detail: `runId=${short(rootEvent.runId)} parentRunId=${rootEvent.parentRunId}` });
    check({ name: 'child event points at the parent run', passed: childEvent.runId === child.runId && childEvent.parentRunId === parent.runId, detail: `${short(childEvent.runId)} → parent ${short(childEvent.parentRunId)}` });
    check({ name: 'stream events gain runId + ts, keep their type', passed: streamed.type === 'text' && streamed.runId === child.runId && typeof streamed.ts === 'number', detail: `type=${streamed.type} runId=${short(streamed.runId)} ts=${streamed.ts}` });
    check({ name: 'stampEvent wraps outside a run', passed: standalone.event === EVENTS.CLIENT.WARNING && standalone.parentRunId === parent.runId, detail: `event=${standalone.event} parent=${short(standalone.parentRunId)}` });

    // ── 2 · custom observer, driven by hand (deterministic, no backend) ──────
    log.section({ t: '2 · EventEmitterApiObserver → your own emitter' });
    const bus = new EventEmitter();
    const seen = { requests: /** @type {any[]} */ ([]), responses: /** @type {any[]} */ ([]), retries: /** @type {any[]} */ ([]), errors: /** @type {any[]} */ ([]) };
    bus.on(EVENTS.CLIENT.API_REQUEST, (m) => seen.requests.push(m));
    bus.on(EVENTS.CLIENT.API_RESPONSE, (m) => seen.responses.push(m));
    bus.on(EVENTS.CLIENT.API_RETRY, (m) => seen.retries.push(m));
    bus.on('error', (err) => seen.errors.push(err));
    const observer = new EventEmitterApiObserver({ emitter: bus });
    observer.onRequest({ meta: { model: 'demo-model', messages: [{ role: 'user', content: 'hi' }], params: { temperature: 0.2 } }, runContext: null });
    observer.onResponse({ meta: { status: 200, ok: true }, runContext: null });
    observer.onRetry({ meta: { vendor: 'demo', attempt: 1, nextDelayMs: 250, error: new Error('connection reset by peer') } });
    observer.setRunContext({ runContext: child });
    observer.onRequest({ meta: { model: 'demo-model' }, runContext: null });
    observer.onError({ meta: { error: new Error('demo failure') } });
    check({ name: 'observer mapped request/response/retry/error', passed: seen.requests.length === 2 && seen.responses.length === 1 && seen.retries.length === 1 && seen.errors.length === 1, detail: `requests=${seen.requests.length} responses=${seen.responses.length} retries=${seen.retries.length} errors=${seen.errors.length}` });
    check({ name: 'setRunContext stamps later calls', passed: seen.requests[1]?.runId === child.runId && seen.requests[1]?.parentRunId === parent.runId, detail: `runId=${short(seen.requests[1]?.runId)} parent=${short(seen.requests[1]?.parentRunId)}` });

    // ── 3 · typed errors (deterministic, no backend) ─────────────────────────
    log.section({ t: '3 · typed errors: isAbortError + wrapError' });
    const abortShaped = Object.assign(new Error('observer pressed stop'), { name: 'AbortError' });
    check({ name: 'isAbortError detects abort-shaped errors', passed: isAbortError({ err: abortShaped }) && !isAbortError({ err: new Error('boom') }), detail: `abort=${isAbortError({ err: abortShaped })} plain=${isAbortError({ err: new Error('boom') })}` });
    const wrappedAbort = wrapError({ err: abortShaped });
    check({ name: 'wrapError → AbortedError', passed: wrappedAbort instanceof AbortedError, detail: wrappedAbort.name });
    const vendorErr = Object.assign(new Error('model `no-such-model` not found'), { status: 404, code: 'model_not_found' });
    const wrappedVendor = /** @type {any} */ (wrapError({ err: vendorErr, hints: { provider: 'demo' } }));
    check({ name: 'wrapError → BackendError when the vendor carried a status', passed: wrappedVendor instanceof BackendError && wrappedVendor.status === 404 && wrappedVendor.provider === 'demo', detail: `${wrappedVendor.name} status=${wrappedVendor.status} backend=${wrappedVendor.provider}` });
    check({ name: 'wrapError passes MerciErrors through unchanged', passed: wrapError({ err: wrappedVendor }) === wrappedVendor, detail: 'same instance' });

    // ── 3b · phases, hooks, and a wildcard emitter (deterministic, no backend) ─
    log.section({ t: '3b · phases + hooks + MerciEventEmitter' });
    const wild = new MerciEventEmitter({ strict: true });
    /** @type {string[]} */
    const phaseTrail = [];
    /** @type {string[]} */
    const unhandled = [];
    wild.on('phase:*', (/** @type {any} */ e) => phaseTrail.push(`${e.phase}:${e.status ?? 'start'}`));
    wild.on(EVENTS.ERRORS.UNHANDLED, (/** @type {any} */ e) => unhandled.push(e.event));
    const phased = await enterPhase({ ctx: { emitter: wild }, phase: PHASES.STEP, fn: async () => 7 });
    wild.emit('nobody:listens', {});
    check({ name: 'phase:* glob sees the step umbrella (start + end)', passed: phased === 7 && phaseTrail.length === 2 && phaseTrail[0] === 'step:start' && phaseTrail[1] === 'step:success', detail: phaseTrail.join(' → ') });
    check({ name: 'strict emitter surfaces event:unhandled', passed: unhandled.length === 1 && unhandled[0] === 'nobody:listens', detail: unhandled.join(', ') });

    const hooks = createHooks();
    /** @type {string[]} */
    const hookOrder = [];
    hooks.add({ name: 'demo', fn: (/** @type {any} */ v) => { hookOrder.push('low'); return v + 1; }, priority: 1 });
    hooks.add({ name: 'demo', fn: (/** @type {any} */ v) => { hookOrder.push('high'); return v + 10; }, priority: 10 });
    hooks.add({ name: 'demo', fn: () => STOP });
    const hooked = await hooks.runWaterfall({ name: 'demo', value: 0 });
    check({ name: 'hooks run in priority order; STOP vetoes', passed: hooked === STOP && hookOrder.join(',') === 'high,low', detail: `order=${hookOrder.join(' → ')} veto=${hooked === STOP}` });

    // ── 3c · REA kernel: records, trajectory and stop precedence (deterministic) ─
    log.section({ t: '3c · REA kernel: correlated records, trajectory, stop precedence' });
    const kernelRunId = 'example-21-rea-kernel';
    const kernelContext = new RunContext({ runId: kernelRunId, sessionId: 'example-21-rea-kernel-session' });
    const kernelStore = new InMemoryRunTrajectoryStore();
    const kernelEmitter = new MerciEventEmitter();
    /** @type {Array<Record<string, any>>} */
    const kernelEvents = [];
    kernelEmitter.on('rea:*', (/** @type {any} */ e) => kernelEvents.push(e));
    const kernelRun = createReaRun({
        runId: kernelRunId,
        sessionId: kernelContext.sessionId,
        runContext: kernelContext,
        emitter: kernelEmitter,
        trajectoryStore: kernelStore,
        verifiers: [{ name: 'kernel-verifier', verify: () => ({ passed: true }) }],
    });
    await kernelRun.start({ input: { goal: 'verify REA kernel correlation' } });
    await kernelRun.setPlan({ plan: { steps: ['act', 'observe', 'verify'] }, reason: 'kernel demo' });
    const kernelAction = { type: 'tool_call', tool: 'kernel_probe' };
    await kernelRun.selectAction({ action: kernelAction });
    await kernelRun.startAction({ action: kernelAction });
    await kernelRun.observe({ observation: { actionType: kernelAction.type, tool: kernelAction.tool, ok: true, usage: { prompt_tokens: 3, completion_tokens: 2 } } });
    const kernelVerification = await kernelRun.runVerifiers({ context: { ok: true } });
    const kernelDecision = /** @type {any} */ (await kernelRun.decide({ proposal: { kind: 'stop', reason: 'done', verified: true } }));
    const kernelSnapshot = /** @type {any} */ (kernelRun.snapshot());
    const kernelTrajectory = await kernelStore.load(kernelRunId);
    const kernelRecords = /** @type {Array<Record<string, any>>} */ (kernelSnapshot.records ?? []);
    const kernelTypes = new Set(kernelRecords.map((r) => String(r.type)));
    const expectedKernelTypes = [
        REA_RECORD_TYPE.RUN_STARTED, REA_RECORD_TYPE.INTENT_CAPTURED, REA_RECORD_TYPE.PLAN_UPDATED,
        REA_RECORD_TYPE.ACTION_SELECTED, REA_RECORD_TYPE.ACTION_STARTED, REA_RECORD_TYPE.OBSERVATION,
        REA_RECORD_TYPE.REFLECTION, REA_RECORD_TYPE.DECISION, REA_RECORD_TYPE.RUN_ENDED,
    ];
    logReaSnapshot({ label: 'REA kernel', snapshot: kernelSnapshot });
    check({
        name: 'REA kernel: records and events share the run context',
        passed: kernelRecords.length > 0
            && kernelRecords.every((r) => r.runId === kernelContext.runId && r.sessionId === kernelContext.sessionId)
            && kernelEvents.length > 0
            && kernelEvents.every((e) => e?.runId === kernelContext.runId && e?.sessionId === kernelContext.sessionId),
        detail: `${kernelRecords.length} record(s) · ${kernelEvents.length} event(s) · runId=${short(kernelContext.runId)}`,
    });
    check({
        name: 'REA kernel: verified stop ends done/completed with expected records and trajectory',
        passed: kernelDecision.stop === true && kernelVerification.passed === true
            && kernelSnapshot.state.status === REA_RUN_STATUS.DONE
            && kernelSnapshot.state.stopReason === REA_STOP_REASON.COMPLETED
            && kernelTrajectory?.state?.status === REA_RUN_STATUS.DONE
            && kernelTrajectory?.state?.stopReason === REA_STOP_REASON.COMPLETED
            && expectedKernelTypes.every((type) => kernelTypes.has(type)),
        detail: `status=${String(kernelSnapshot.state.status)}/${String(kernelSnapshot.state.stopReason)} records=${[...kernelTypes].join(',')}`,
    });
    const precedence = /** @type {any} */ (evaluateStop({
        run: {},
        signals: { aborted: true, safetyBlocked: true, budgetExceeded: true, proposal: { kind: 'stop', verified: true } },
    }));
    check({
        name: 'REA kernel: evaluateStop first-match precedence (abort wins)',
        passed: precedence.stop === true && precedence.status === REA_RUN_STATUS.ABORTED && precedence.stopReason === REA_STOP_REASON.ABORTED,
        detail: `status=${String(precedence.status)}/${String(precedence.stopReason)}`,
    });

    // ══ LIVE sections 4–7 (need a backend) ══════════════════════════════════
    const { provider, defaultModel } = resolveExample();
    log.header({ t: `Example 21 — Live observability (${provider})` });
    const { client } = await initializeClient({ provider, options: loadCredentials({ provider }) });
    wireClient({ client });
    const usage = trackUsage({ client });

    // ── 4 · event families + run→step correlation ────────────────────────────
    log.section({ t: '4 · client event families in a live run' });
    /** @type {Array<{event: string, runId: string|null, parentRunId: string|null}>} */
    const trail = [];
    const TRACKED = [
        EVENTS.CLIENT.RUN_START, EVENTS.CLIENT.SESSION_STEP_START, EVENTS.CLIENT.API_REQUEST,
        EVENTS.CLIENT.STREAM_FIRST_TOKEN, EVENTS.CLIENT.API_RESPONSE, EVENTS.CLIENT.SESSION_STEP_END, EVENTS.CLIENT.RUN_END,
        EVENTS.REA.RUN_STARTED, EVENTS.REA.ACTION_SELECTED, EVENTS.REA.DECISION, EVENTS.REA.RUN_ENDED,
    ];
    for (const name of TRACKED) client.on(name, (/** @type {any} */ e) => trail.push({ event: e?.event ?? name, runId: e?.runId ?? null, parentRunId: e?.parentRunId ?? null }));
    const liveSession = client.session(defaultModel)
        .withSystemMessage('Answer in one short sentence.');
    const answer = await liveSession.run({ initialInput: 'Name the capital of France.', options: { maxIterations: 2 } });
    log.assistant({ m: String(answer) });
    warnEmptyAnswer({ answer, label: 'the correlation run' });
    const root = trail.find((e) => e.event === EVENTS.CLIENT.RUN_START);
    const stepChild = trail.find((e) => e.event === EVENTS.CLIENT.SESSION_STEP_START);
    const apiCall = trail.find((e) => e.event === EVENTS.CLIENT.API_REQUEST);
    log.list({ title: 'event trail · event · runId · parentRunId', items: trail.map((e) => `${e.event} · ${short(e.runId)} · ${short(e.parentRunId)}`) });
    check({ name: 'root run has parentRunId=null', passed: Boolean(root) && root?.parentRunId === null, detail: `runId=${short(root?.runId)}` });
    check({ name: 'run-scoped events carry the run correlation', passed: Boolean(root && stepChild) && root?.parentRunId === null && stepChild?.parentRunId === root?.runId, detail: `run=${short(root?.runId)} step=${short(stepChild?.runId)} parent=${short(stepChild?.parentRunId)}` });
    // api events are emitted with the ambient run context, so their runId is
    // the step's or the run's — never absent, never another run's.
    check({
        name: 'api events correlate to the run tree',
        passed: Boolean(apiCall) && apiCall?.runId != null && (apiCall?.runId === stepChild?.runId || apiCall?.runId === root?.runId),
        detail: `api=${short(apiCall?.runId)} step=${short(stepChild?.runId)} run=${short(root?.runId)}`,
    });
    const runScoped = trail.filter((e) => !e.event.startsWith('api_'));
    check({ name: 'every run-scoped tracked event carries a runId', passed: runScoped.length > 0 && runScoped.every((e) => typeof e.runId === 'string'), detail: `${trail.length} event(s)` });
    check({ name: 'the live run answered', passed: answer.trim().length > 0, detail: log.truncate({ text: answer.trim(), n: 80 }) });
    const liveRea = /** @type {any} */ (liveSession.getLastReaRun());
    const liveReaRecords = Array.isArray(liveRea?.records) ? liveRea.records : [];
    const liveReaTypes = new Set(liveReaRecords.map((/** @type {any} */ r) => String(r?.type)));
    const liveReaEvents = trail.filter((e) => e.event.startsWith('rea:'));
    const expectedLiveReaEvents = [EVENTS.REA.RUN_STARTED, EVENTS.REA.ACTION_SELECTED, EVENTS.REA.DECISION, EVENTS.REA.RUN_ENDED];
    logReaSnapshot({ label: 'live REA', snapshot: liveRea });
    check({
        name: '4 · REA events join the run correlation trail',
        passed: expectedLiveReaEvents.every((name) => liveReaEvents.some((e) => e.event === name))
            && liveReaEvents.every((e) => e.runId === root?.runId),
        detail: liveReaEvents.map((e) => `${e.event}·${short(e.runId)}`).join(', '),
    });
    check({
        name: '4 · getLastReaRun matches the live run (default unverified completion)',
        passed: Boolean(liveRea)
            && liveRea?.state?.runId === root?.runId
            && liveRea?.state?.status === REA_RUN_STATUS.UNVERIFIED
            && liveRea?.state?.stopReason === REA_STOP_REASON.UNVERIFIED_COMPLETION,
        detail: `runId=${short(liveRea?.state?.runId)} status=${String(liveRea?.state?.status)}/${String(liveRea?.state?.stopReason)}`,
    });
    check({
        name: '4 · live REA records cover start, action, observation, decision and end',
        passed: [REA_RECORD_TYPE.RUN_STARTED, REA_RECORD_TYPE.INTENT_CAPTURED, REA_RECORD_TYPE.ACTION_SELECTED, REA_RECORD_TYPE.ACTION_STARTED, REA_RECORD_TYPE.OBSERVATION, REA_RECORD_TYPE.DECISION, REA_RECORD_TYPE.RUN_ENDED].every((type) => liveReaTypes.has(type))
            && liveReaRecords.every((/** @type {any} */ r) => r?.runId === liveRea?.state?.runId),
        detail: `${liveReaRecords.length} record(s): ${[...liveReaTypes].join(',')}`,
    });

    // ── 5 · a custom observer on a live session ──────────────────────────────
    log.section({ t: '5 · .withApiObserver: swap the telemetry sink' });
    const sessionBus = new EventEmitter();
    let reqs = 0;
    let resps = 0;
    /** @type {any} */
    let lastReq = null;
    sessionBus.on(EVENTS.CLIENT.API_REQUEST, (m) => { reqs += 1; lastReq = m; });
    sessionBus.on(EVENTS.CLIENT.API_RESPONSE, () => { resps += 1; });
    sessionBus.on('error', (err) => log.error({ m: '[observer] error', d: err?.message ?? err }));
    const observed = await client.session(defaultModel)
        .withSystemMessage('Answer in one word.')
        .withApiObserver({ observer: new EventEmitterApiObserver({ emitter: sessionBus }) })
        .run({ initialInput: 'Say hello.', options: { maxIterations: 2 } });
    check({ name: 'custom observer saw the request/response', passed: reqs >= 1 && resps >= 1, detail: `requests=${reqs} responses=${resps}` });
    check({ name: 'observer payloads keep runId correlation', passed: typeof lastReq?.runId === 'string' && lastReq.runId.length > 0, detail: `runId=${short(lastReq?.runId)}` });
    log.assistant({ m: observed.trim() });
    warnEmptyAnswer({ answer: observed, label: 'the observed run' });

    // ── 6 · unknown model → typed backend error ──────────────────────────────
    log.section({ t: '6 · unknown model → typed BackendError' });
    /** @type {Error|null} */
    let typedVendorErr = null;
    try {
        await client.session('model-that-does-not-exist-xyz').run({ initialInput: 'hi', options: { maxIterations: 1 } });
    } catch (err) { typedVendorErr = wrapError({ err, hints: { provider } }); }
    check({ name: 'unknown model surfaces as BackendError', passed: typedVendorErr instanceof BackendError, detail: typedVendorErr ? `${typedVendorErr.name} status=${/** @type {any} */ (typedVendorErr).status ?? '?'} — ${log.truncate({ text: typedVendorErr.message, n: 90 })}` : 'no error thrown' });

    // ── 7 · abort: the `aborted` event explains the stop ─────────────────────
    log.section({ t: '7 · abort: the `aborted` client event' });
    const ac = new AbortController();
    /** @type {string|null} */
    let abortReason = /** @type {string|null} */ (null);
    client.once(EVENTS.CLIENT.ABORTED, (/** @type {any} */ e) => { abortReason = e?.reason ?? ''; });
    /** @type {any} */
    let abortErr = null;
    try {
        await client.session(defaultModel).run({
            initialInput: 'Count from 1 to 200, one number per line.',
            options: { maxIterations: 3, signal: ac.signal, onEvent: (/** @type {any} */ e) => { if (!ac.signal.aborted && (e?.type === 'text' || e?.type === 'thought')) ac.abort(new Error('demo stop')); } },
        });
    } catch (err) { abortErr = err; }
    check({ name: 'the run surfaced an abort-shaped error', passed: isAbortError({ err: abortErr }), detail: `err=${abortErr?.name ?? 'none'}` });
    check({ name: 'the `aborted` event explained why', passed: typeof abortReason === 'string' && abortReason.length > 0, detail: `reason="${log.truncate({ text: String(abortReason ?? ''), n: 60 })}"` });

    reportUsage({ provider, usage });
    if (failures > 0) throw new Error(`${failures} check(s) failed`);
    log.success({ m: 'Observability surfaces verified.' });
}

runMain({ mainFn: main });

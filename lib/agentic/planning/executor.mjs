// @ts-check
import { EventEmitter } from 'node:events';
import { sdkWarn } from '../../support/utils.mjs';
import { LIMITS } from '../../core/limit-config.mjs';
import { sortDagNodes, stepFingerprint, stepFnSources, fnSourcesDiffer, ancestorIds } from './graph-utils.mjs';
import { TaskState } from './task-state.mjs';
import { resolveExhaustionOpts, assertNotInFlight } from '../agentic-core.mjs';
import { RetryLedger } from '../loops/policy.mjs';
import { ConfigurationError } from '../../core/errors.mjs';
import { EVENTS, RunContext, emitEvent, currentRunContext, runWithRunContext } from '../../core/events.mjs';
import { enterPhase, PHASES } from '../../core/lifecycle.mjs';
import { normalizeEngineReaOptions } from '../rea/chat-adapter.mjs';
import { forgetSessionRows, sharedSessionGroupKey, sessionGroupGate } from './executor-session.mjs';
import { rejectPlan, validateStepTemplates, currentPlan, assertNoDanglingDependencies, resetInvalidatedStep } from './executor-plan.mjs';
import { executeStepNodeNaive, executeStepNodeSM, executeStepNodeDiscussion, executeStepNodeDag, recordWorkflowTokens } from './executor-strategies.mjs';
import {
    selectIntakeTargets,
    outputsForNode,
    buildIntakeContextBlock,
    buildIntakeRows,
    prepareStepPrompts,
    openApprovalGate,
    resolveHitl,
    resolveApproval,
    buildStepVerify,
    claimReplan,
} from './executor-intake.mjs';
import {
    mirrorStepTodo,
    recordStepOutput,
    recordStepError,
    markHitlGated,
    executeUnlocked,
} from './executor-loop.mjs';

/**
 * @file WorkflowExecutor — DAG step execution + evaluator replan + HITL gates.
 * @version 0.12.0
 *
 * @description
 * Executes a planned DAG of steps (Kahn-sorted, parallel-ready), each through
 * one of three engines ('naive' fresh session, 'stateMachine' verified SM, or
 * 'discussion' swarm). Handles step failure/iteration-limit detection, the
 * evaluator-driven replan loop (bounded by maxReplanCount), operator HITL
 * gates via serializable approval ids, and model-roster validation for
 * step-level model overrides.
 */

/**
 * The payload tag `WorkflowExecutor.save()` writes. A DAG payload is a
 * TaskState snapshot, whose own version stays 1; `version: 2` is the durable
 * checkpoint's tag. `load` also accepts v1 (absent or 1) — see `load`.
 */
const WORKFLOW_PAYLOAD_VERSION = 2;

/**
 * The client an executor drives. Structural: the real Merci client and a test
 * double that only answers `session()` both satisfy it.
 * @typedef {Object} ExecutorClient
 * @property {Function} [session]
 * @property {Function} [sessionWithId]
 * @property {Function} [getProfiles]
 * @property {string} [provider]
 */

/** The verdict a plan evaluator returns.
 * @typedef {Object} PlanVerdict
 * @property {string} verdict
 * @property {string} [reason]
 * @property {Object} [patch]
 */

/**
 * The plan-level evaluator the executor asks at a wave boundary (PL2b).
 * @typedef {Object} PlanEvaluator
 * @property {Function} evaluate
 */

/** The verdict a step evaluator returns.
 * @typedef {Object} StepVerdict
 * @property {boolean} [replanRequired]
 * @property {string} [reason]
 */

/**
 * The step evaluator `execute()` may hand in (per-node verdicts).
 * @typedef {Object} StepEvaluator
 * @property {Function} evaluate
 */

/**
 * The planner the executor runs a nested DAG or a `decompose` node through.
 * @typedef {Object} ExecutorPlanner
 * @property {Function} [plan]
 * @property {Function} [replan]
 */

/**
 * The verify contract a step inherits from the executor: retries, criteria and
 * an optional judge. Absent parts fall back to the step's own `verify`.
 * @typedef {Object} StepVerifyContract
 * @property {number} [maxRetries]
 * @property {Array<import('../agentic-core.mjs').Criterion>} [criteria]
 * @property {Function|null} [judge]
 */

/**
 * `new WorkflowExecutor({ options })`. Every member is optional: a checkpoint
 * restore passes only what the checkpoint did not carry.
 * @typedef {Object} WorkflowExecutorOptions
 * @property {ExecutorClient|null} [client]
 * @property {string} [defaultModel]
 * @property {Array<import('../../messaging/unified-parameter.mjs').Tool|string>} [tools]
 * @property {Array<Object>|null} [contextProcessors]
 * @property {string|Object|null} [transfer] - Preset name or a partial policy.
 * @property {boolean|number|Object|null} [promptCache]
 * @property {number} [intakeArtifactThreshold]
 * @property {string} [artifactDir]
 * @property {Object|null} [memoryProvider]
 * @property {Object} [memoryOptions]
 * @property {Array<Object>|null} [skills]
 * @property {boolean} [skillsPreload]
 * @property {number} [hitlTimeoutMs]
 * @property {number} [maxIterations]
 * @property {number} [maxReplanCount]
 * @property {PlanEvaluator|null} [planEvaluator]
 * @property {number} [planEvaluateEvery]
 * @property {number} [maxPlanReplans]
 * @property {number|null} [stepTimeoutMs]
 * @property {number|null} [maxConcurrency]
 * @property {import('../budget-accounting.mjs').TokenBudget|null} [budget]
 * @property {AbortSignal|null} [signal]
 * @property {Function|null} [followUp]
 * @property {boolean|Object} [autoExtend]
 * @property {Object|null} [errorHandlers]
 * @property {string} [engine]
 * @property {number} [maxDepth]
 * @property {number} [_dagDepth]
 * @property {import('../agent-context.mjs').AgentContext|null} [agentContext]
 * @property {string} [_approvalIdPrefix]
 * @property {string} [_journalScope]
 * @property {StepVerifyContract|null} [contract]
 * @property {Array<import('../discussion-session.mjs').DiscussionAgent>} [agents]
 * @property {{callback: Function, timeoutMs?: number}|null} [approval] - The engine's approval policy (the HITL coordinator's callback).
 * @property {Partial<import('../session-policy.mjs').SessionPolicy>|null} [sessionPolicy]
 * @property {'plan'|'branch'|'step'} [sessionScope]
 * @property {string|null} [sessionSystemPrompt]
 * @property {number} [sessionHistoryMaxChars]
 * @property {boolean} [allowLostStepFunctions] - Run a resumed step whose `verify` gate (or per-step `tools`) the checkpoint could not carry instead of failing closed (C-3). Off by default: a gate that vanishes silently is a weaker plan, not an option.
 * @property {boolean} [validateTemplateRefs]
 * @property {Object|null} [stateSchema]
 * @property {Map<string|number, import('../todos/component.mjs').TodoTask>|null} [todoStore] - Host-owned Map a DAG mirrors its steps into as `dag:<stepId>` rows. One-way: on resume the rows already in the Map are the host's, and the mirror only updates its own ids.
 * @property {Object} [todoOptions]
 * @property {import('../journal.mjs').ExecutionJournal|null} [journal]
 * @property {import('../decision-gate.mjs').DecisionGate|null} [decisionGate] - Optional System One gate for the evaluator-outage and replan seams.
 * @property {RunContext|null} [runContext] - The enclosing run (the scheduler's work-item context); `execute()` parents this run's events to it.
 * @property {((arg0: {executor: WorkflowExecutor, step: WorkflowStep}) => unknown)|null} [onStepSettled] - Awaited once per wave for each step that settled this run (completed/failed), before the next wave: the scheduler's per-step checkpoint seam.
 * @property {import('../knowledge/port.mjs').KnowledgePort|null} [knowledgePort] - Opt-in write-back port; when `recordOutcome` is present, verified completed steps record their outcomes.
 * @property {boolean} [strictWriteBack] - When true, a knowledge write-back failure fails the workflow instead of emitting a warning.
 * @property {import('../session-service.mjs').SessionService|null} [sessionService] - Optional service used to attach the borrowed session lease to shared group sessions.
 * @property {Object|null} [reaLease] - Borrowed session-lease descriptor forwarded to shared groups, steps and child engines.
 * @property {Record<string, unknown>|null} [rea] - Optional REA kernel config ({ trajectoryStore, trajectoryDir, completionPolicy, verifiers }).
 */

/**
 * One conversation shared by the steps the scope groups together. The group owns
 * the system prompt, the tool set and the growing row history; a member that would
 * change the first two opens a boundary group instead.
 * @typedef {Object} GroupSession
 * @property {string} provider
 * @property {string} [model]
 * @property {Object} [eventEmitter]
 * @property {{total_tokens?: number}} [_lastRunUsage]
 * @property {Array<import('../chat-session.mjs').ChatRow>} [_lastStepMessages]
 * @property {Function} [run]
 * @property {Function} [withTools]
 * @property {Function} [withSystemMessage]
 */

/**
 * @typedef {Object} SessionGroup
 * @property {string} key
 * @property {GroupSession} session
 * @property {string|undefined} systemPrompt
 * @property {string|undefined} toolsSignature
 * @property {string|undefined} model
 * @property {string|undefined} cacheSignature
 * @property {Array<{stepId: string, rows: Array<import('../chat-session.mjs').ChatRow>}>} history
 * @property {Set<string>} members
 * @property {Set<string>} completed
 */

/**
 * @typedef {Object} WorkflowStep
 * @property {string} id
 * @property {string} [name]
 * @property {string} [title]
 * @property {string} [brief] - The acceptance statement for a plan node (PL1); `title` is the fallback.
 * @property {string[]} [successCriteria] - Observable done checks the step evaluator audits.
 * @property {'work'|'gate'} [kind] - A gate node's output is evidence: completing one triggers the plan gate.
 * @property {'atomic'|'static'|'decompose'} [expansion] - How the node is planned (PL1c: `decompose` plans at run time).
 * @property {string} [systemPrompt]
 * @property {string} [userPromptTemplate]
 * @property {string[]} [dependencies]
 * @property {string|string[]} [replaces] - The step id(s) this step replaces in a replan: a dropped, evaluator-rejected step's surviving references are rewired onto this step (C-2). A patch directive, stripped once applied; never part of the installed definition.
 * @property {string} [model]
 * @property {string} [escalateModel] - Model for a retry that follows a schema or verify failure (never a transient `STEP_RETRY`); the first attempt always uses `model`.
 * @property {number} [maxIterations]
 * @property {string} [engine]
 * @property {string} [subEngine] - Engine for a nested-DAG step's child executor (default 'naive').
 * @property {string} [subObjective] - Nested-DAG objective; defaults to the resolved user prompt.
 * @property {Array<WorkflowStep>} [subSteps] - Static nested plan; when absent the child is planned from subObjective.
 * @property {string} [_childState] - Serialized nested-DAG child state (S14/R3); rides the parent checkpoint so a resume does not re-run completed child steps.
 * @property {Array<WorkflowStep>} [_decomposedSteps] - The sub-plan a `decompose` node was planned into (PL1c); rides the checkpoint so a retry or resume reuses it instead of re-planning.
 * @property {Object[]} [tools]
 * @property {string} [session] - session grouping: 'inherit' (default), 'new', or a group id.
 * @property {string[]} [intakeSteps]
 * @property {string} [intakeMode]
 * @property {string|Object} [transfer] - Cross-step transfer policy (preset name or { mode, select, compact, tail }). Defaults to the executor's.
 * @property {boolean|number|Object} [promptCache] - Prompt-cache policy for this step's session (wave 4); defaults to the executor's.
 * @property {Object} [hitl]
 * @property {number} [turns]
 * @property {Function} [verify]
 * @property {number} [maxRetries]
 * @property {Object} [autoExtend]
 * @property {Object} [errorHandlers]
 * @property {Object} [handoff]
 * @property {string} [status]
 * @property {Object|null} [output]
 * @property {Array<import('../chat-session.mjs').ChatRow>} [messages]
 * @property {Array<import('../chat-session.mjs').ChatRow>} [deltaMessages] - The rows this step ADDED (the transfer unit, D1). `messages` keeps the cumulative transcript for retry continuity.
 * @property {Record<string, number>} [usage] - Tokens this step's attempts reported (B7), summed across attempts; rides the checkpoint.
 * @property {string} [_backend] - Backend the step's rows were shaped for (set on success; guides ledger replay).
 * @property {boolean} [hasVerify] - A checkpoint could not carry this step's `verify` function; the marker rides every later checkpoint so a resume fails closed instead of running ungated (C-3).
 * @property {boolean} [hasTools] - The same, for a per-step `tools` array.
 * @property {boolean} [historical]
 * @property {boolean} [rejected] - A replanner dropped this node: the run refused its output, so it satisfies no dependency, feeds no intake, and is kept as history only (C-2). Persisted with the step record; `setSteps` clears it when the id is re-admitted.
 * @property {number} [stepTimeoutMs] - Per-step deadline (D7); falls back to the executor option.
 * @property {string} [lastArtifact] - Last assistant text a failed attempt produced (D14).
 * @property {number} [_stepStartedAt]
 * @property {boolean} [_hitlGated]
 * @property {boolean} [_timedOut]
 * @property {AbortSignal} [_stepSignal]
 * @property {string} [_sessionGroupKey]
 * @property {string} [_stepFingerprint]
 * @property {Record<string,string>} [_stepFnSources] - Source text of the definition's functions (a checkpoint drops the functions themselves).
 * @property {boolean} [_restored]
 * @property {{approvalId: string, gateEvent: string, systemPrompt: string|null, userPrompt: string|null, extensionRound: number|null}} [_hitlGate] - Pending HITL gate, persisted so a mid-gate checkpoint re-opens the SAME gate (D16).
 * @property {{approved: boolean, systemPrompt: string|null, userPrompt: string|null}} [_hitlDecision] - Step-gate decision, persisted so a crash before the output is recorded never re-asks (D16).
 * @property {Record<number, boolean>} [_iterDecisions] - Iteration-limit extension decisions by round, persisted for resume (D16).
 */

/**
 * @typedef {Object} WorkflowOutput
 * @property {Object|null} output
 * @property {Object|null} data
 */

/**
 * @typedef {{total_tokens?: number, prompt_tokens?: number, completion_tokens?: number}} WorkflowUsageReport
 */

/**
 * @typedef {{host: WorkflowExecutor, hostSink: ((usage: WorkflowUsageReport) => void)|null}} WorkflowUsageBinding
 */

/**
 * Marks a usage sink this module installed, so a shared planner re-binds to the
 * executor that is calling it instead of staying on the first host (W2-9).
 */
const WORKFLOW_USAGE_SINK = Symbol('merci.workflowUsageSink');

/**
 * Gives a planner or evaluator the workflow's usage sink (C-7): a planning or
 * evaluation call is real model spend. A sink the caller provided is chained
 * after ours — both run exactly once — so host metering never disables the cap
 * (W2-9). Read live, so the instance can be bound after construction; a nested
 * DAG child executor receives the parent's planner, so the planner keeps the
 * parent's binding unless that child re-binds it — the planning spend is
 * charged once, to the cap of the executor that planned under it.
 * @param {{instance: unknown, host: WorkflowExecutor}} arg0
 * @returns {void}
 */
function bindWorkflowUsage({ instance, host }) {
    if (!instance || typeof instance !== 'object') return;
    const target = /** @type {{onUsage?: (usage: WorkflowUsageReport) => void}} */ (instance);
    const current = /** @type {WorkflowUsageBinding|undefined} */ (Reflect.get(target, WORKFLOW_USAGE_SINK));
    // The caller's own sink: the one present before we ever touched the field.
    const hostSink = current ? current.hostSink : (typeof target.onUsage === 'function' ? target.onUsage : null);
    if (current && current.host === host && current.hostSink === hostSink) return;
    target.onUsage = (/** @type {WorkflowUsageReport} */ usage) => {
        // The adapter's quota object carries `spent.amount` and the two halves;
        // `total_tokens` is the test/relay shape.
        const tokens = Number(usage?.total_tokens)
            || (Number(usage?.prompt_tokens ?? 0) + Number(usage?.completion_tokens ?? 0));
        /** @type {unknown} */
        let failure = null;
        try {
            if (Number.isFinite(tokens) && tokens > 0) recordWorkflowTokens({ host, tokens });
        } catch (err) {
            failure = err;
        }
        if (hostSink) {
            // The host's metering runs once even when the cap stopped us, and
            // its own throw never replaces the budget stop.
            try { hostSink(usage); } catch (err) { if (failure === null) failure = err; }
        }
        if (failure !== null) throw failure;
    };
    // Non-enumerable so a checkpoint or a spread copy of the options is clean.
    Object.defineProperty(target, WORKFLOW_USAGE_SINK, { value: { host, hostSink }, configurable: true });
}

/**
 * Executes a DAG of steps to completion, emitting `workflow:*` events on its
 * EventEmitter. Steps can be re-planned (evaluator-rejected or failed) within
 * maxReplanCount; HITL gates resolve via resolveApproval(). Rerunnable —
 * execute() resets non-historical steps and re-runs the whole plan.
 * @extends {EventEmitter}
 */
export class WorkflowExecutor extends EventEmitter {
    /**
     * @param {{options?: WorkflowExecutorOptions}} [arg0]
     */
    constructor({ options = {} } = {}) {
        super();
        this.client = options.client ?? null;
        this.defaultModel = options.defaultModel;
        this.tools = options.tools || [];
        this.contextProcessors = options.contextProcessors ?? null;
        this.transfer = options.transfer ?? null;
        /** Prompt-cache policy handed to every step's session (wave 4, 4.4). */
        this.promptCache = options.promptCache ?? null;
        this.intakeArtifactThreshold = Number(options.intakeArtifactThreshold) > 0 ? Number(options.intakeArtifactThreshold) : LIMITS.intake_artifact_threshold;
        this.artifactDir = options.artifactDir || 'artifacts';
        /** @type {import('../artifacts.mjs').SaveArtifactTool|null} */
        this._artifactTool = null;
        this.memoryProvider = options.memoryProvider || null;
        this.memoryOptions = options.memoryOptions || {};
        this.skills = options.skills || null;
        this.skillsPreload = options.skillsPreload === true;
        this.hitlTimeoutMs = options.hitlTimeoutMs || LIMITS.dag_hitl_timeout_ms;
        this.maxIterations = options.maxIterations ?? LIMITS.max_iterations;
        this.maxReplanCount = options.maxReplanCount ?? LIMITS.max_replan_count;
        /**
         * The plan-level evaluator (PL2b): it sees the whole plan and where the run
         * actually is, and answers `continue` / `replan` (with a patch) / `done` /
         * `abort`. Absent by default — no evaluator, no plan gate.
         */
        this.planEvaluator = options.planEvaluator ?? null;
        /** Evaluate after this many completed nodes (a gate node always triggers one). */
        this.planEvaluateEvery = Math.max(1, Number(options.planEvaluateEvery)) || LIMITS.plan_evaluate_every;
        /** How many plan patches a single run may apply. */
        // Plan patches are their own budget; step replans (`maxReplanCount`)
        // govern the inner loop, not how often the whole plan may be rewritten.
        this.maxPlanReplans = typeof options.maxPlanReplans === 'number' && Number.isInteger(options.maxPlanReplans)
            ? Math.max(0, options.maxPlanReplans)
            : LIMITS.plan_max_replans;
        this.stepTimeoutMs = options.stepTimeoutMs ?? null;
        this.maxConcurrency = options.maxConcurrency ?? (LIMITS.plan_max_concurrency || null);
        this.budget = options.budget ?? null;
        this.signal = options.signal || null;
        this.followUp = typeof options.followUp === 'function' ? options.followUp : null;
        this.onStepSettled = typeof options.onStepSettled === 'function' ? options.onStepSettled : null;
        this.knowledgePort = options.knowledgePort ?? null;
        this.strictWriteBack = options.strictWriteBack === true;
        this.autoExtend = options.autoExtend ?? false;
        this.errorHandlers = options.errorHandlers || null;
        this.engine = options.engine || 'naive';
        this.maxDepth = options.maxDepth ?? LIMITS.dag_max_depth;
        this._dagDepth = options._dagDepth ?? 0;
        this._seedAgentContext = options.agentContext ?? null;
        /** @type {RunContext|null} */
        this._runCtxSeed = options.runContext ?? null;
        /** @type {RunContext|undefined} */
        this._runCtx = undefined;
        this._executing = false;
        this._approvalIdPrefix = options._approvalIdPrefix ?? '';
        this._journalScope = options._journalScope ?? '';
        this.contract = options.contract || null;
        this.agents = options.agents || [];
        this._approvalPolicy = options.approval || null;
        this.sessionPolicy = options.sessionPolicy ?? null;
        const sessionScope = options.sessionScope ?? 'step';
        if (!['plan', 'branch', 'step'].includes(sessionScope)) {
            throw new ConfigurationError({ message: `WorkflowExecutor: unknown sessionScope '${String(sessionScope)}' (expected plan, branch or step).` });
        }
        /** How steps share a conversation: a plan-wide group, per branch, or per step attempt (default). */
        this.sessionScope = sessionScope;
        /** A plan-level system prompt shared by every group; each node's own prompt becomes a step focus. */
        this.sessionSystemPrompt = typeof options.sessionSystemPrompt === 'string' && options.sessionSystemPrompt.length > 0
            ? options.sessionSystemPrompt
            : null;
        /** How many characters of inherited conversation a shared group may carry. */
        this.sessionHistoryMaxChars = Number(options.sessionHistoryMaxChars) > 0
            ? Number(options.sessionHistoryMaxChars)
            : LIMITS.shared_session_history_chars;
        /**
         * Opt out of the fail-closed gate: a resumed step whose `verify` function
         * the checkpoint could not carry runs without it instead of stopping the
         * run (C-3). Off by default — a gate that vanishes silently is a weaker
         * plan, not an option.
         */
        this.allowLostStepFunctions = options.allowLostStepFunctions === true;
        this.validateTemplateRefs = options.validateTemplateRefs !== false;
        this.stateSchema = options.stateSchema ?? null;

        this.steps = /** @type {Map<string, WorkflowStep>} */ (new Map());
        this.outputs = /** @type {Record<string, WorkflowOutput>} */ ({});
        this.globalObjective = '';
        /** @type {Record<string, unknown>} */
        this.context = {};
        this._replanCount = 0;
        this._planReplans = 0;
        this._planEvalNoops = 0;
        this._planEvalStopped = false;
        this._planSettled = false;
        this._completedSincePlanEval = 0;
        this._taskResume = false;
        /** @type {import('../agent-context.mjs').AgentContext|null} */
        this._agentContext = null;
        this._pendingApprovals = /** @type {Map<string, import('./approval.mjs').ApprovalCoordinator>} */ (new Map());
        this._approvalSeq = 0;
        this._nestedApprovals = /** @type {Map<string, WorkflowExecutor>} */ (new Map());
        this._planner = /** @type {ExecutorPlanner|null} */ (null);
        this._resumingRun = false;
        this._replayedStepDecisions = /** @type {Set<string>} */ (new Set());
        this._iterReplayQueue = /** @type {Map<string, boolean[]>} */ (new Map());
        this._pendingEvaluations = /** @type {Map<string, number>} */ (new Map());
        this._verifiedIds = /** @type {Set<string>} */ (new Set());
        this._knowledgeRecordedIds = /** @type {Set<string>} */ (new Set());
        this._failureLedger = new RetryLedger({ perFingerprintLimit: LIMITS.plan_fingerprint_replans });
        /** Per-step decision-gate retries already spent (one per step; the replan budget still caps the run). */
        this._decisionRetries = /** @type {Map<string, number>} */ (new Map());
        /** Optional System One gate; absent by default, so the run is unchanged. */
        this.decisionGate = options.decisionGate ?? null;
        this._sessionService = options.sessionService ?? null;
        this._reaLease = options.reaLease ?? null;
        /** @type {ReturnType<typeof normalizeEngineReaOptions>} */
        this._rea = normalizeEngineReaOptions({ rea: options.rea ?? null });
        /** @type {import('../rea/controller.mjs').ReaRun|null} */
        this._reaRun = null;
        /** @type {string|null} */
        this._reaRunId = null;
        /** @type {Map<string, {kind: 'verification'|'error', message: string}>} */
        this._reaStepFailures = new Map();

        this.todoStore = options.todoStore || null;
        this._todoOptions = options.todoOptions || {};
        /** @type {Promise<unknown>|null} The serialized mirror writes, awaited on the settle seam. */
        this._todoMirror = null;
        this._modelRosterCache = /** @type {Set<string>|null} */ (null);
        /** @type {import('../todos/component.mjs').TodoComponent|null} */
        this._todoMirrorComp = null;
        this._journal = options.journal ?? null;
        this._journalInjected = options.journal != null;
        this._workflowTokensSpent = 0;
        /** USD the backend reported for this workflow (B-2); 0 until one reports. */
        this._workflowUsdSpent = 0;
        /** How many steps the current wave will run — the cap is split between them (C2). */
        this._waveSize = 1;
        /** @type {Set<string>} */
        this._intakeWarned = new Set();
        /** @type {Map<string, SessionGroup>} */
        this._sessionGroups = new Map();
        /** @type {Map<string, Promise<unknown>>} FIFO chain per shared session group (C-1). */
        this._sessionGroupChains = new Map();
        /** @type {Map<string, number>} Monotonic per-node visit counter (isolated steps). */
        this._stepVisits = new Map();
        /** @type {Set<string>} boundary warnings already emitted this run. */
        this._sessionBoundaryWarned = new Set();
        /** @type {Map<string, number>|null} topological index for a stable history order. */
        this._sessionOrder = null;
    }

    /**
     * Best-effort additive kernel record; a kernel error never changes the legacy workflow.
     * @param {{ method: 'setPlan'|'selectAction'|'startAction'|'observe'|'reflect'|'decide'|'requestApproval'|'resolveApproval'|'runVerifiers', payload?: Record<string, unknown> }} arg0
     * @returns {Promise<unknown>}
     */
    async _reaCall({ method, payload = {} }) {
        const run = this._reaRun;
        if (!run || run.isEnded) return null;
        const fn = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (run))[method];
        if (typeof fn !== 'function') return null;
        try {
            return await /** @type {(arg0: Record<string, unknown>) => unknown} */ (fn).call(run, payload);
        } catch {
            return null;
        }
    }

    /** @returns {Record<string, unknown>|null} the raw child-engine rea config, null when unset. */
    _reaChildConfig() {
        const rea = this._rea;
        if (!rea.hasReaConfig) return null;
        return {
            ...(rea.trajectoryStore ? { trajectoryStore: rea.trajectoryStore } : {}),
            ...(rea.trajectoryDir ? { trajectoryDir: rea.trajectoryDir } : {}),
            ...(rea.completionPolicy ? { completionPolicy: rea.completionPolicy } : {}),
            ...(rea.verifiers ? { verifiers: rea.verifiers } : {}),
        };
    }

    /**
     * @param {string|symbol} event
     * @param {...Object} args
     * @returns {boolean}
     */
    emit(event, ...args) {
        try {
            return super.emit(event, ...args);
        } catch (error) {
            sdkWarn({ prefix: 'WORKFLOW-EXECUTOR', args: [`Listener for '${String(event)}' threw: ${/** @type {Error} */ (error).message}`] });
            try {
                super.emit(EVENTS.WORKFLOW.LISTENER_ERROR, {
                    event: String(event),
                    error: /** @type {Error} */ (error).message,
                });
            } catch { }
            return false;
        }
    }

    /** @param {WorkflowStep} node */
    async _stepModel(node) {
        return this._resolveModel({ node, requested: node.model });
    }

    /**
     * Resolves one requested model against the backend roster. The single
     * resolver both the step model and `escalateModel` go through.
     * @param {{node: WorkflowStep, requested?: string|null}} arg0
     * @returns {Promise<string>}
     */
    async _resolveModel({ node, requested }) {
        /** The executor requires a default model; the cast keeps the resolver's contract `string`. */
        const fallback = /** @type {string} */ (this.defaultModel);
        const wanted = typeof requested === 'string' ? requested : '';
        if (!wanted || wanted === fallback) return fallback;
        const client = /** @type {ExecutorClient} */ (this.client);
        if (typeof client.getProfiles !== 'function') {
            sdkWarn({ prefix: 'WORKFLOW-EXECUTOR', args: [`Step [${node.id}] requests model "${requested}" but the client exposes no getProfiles() — using default "${fallback}".`] });
            return fallback;
        }
        if (!this._modelRosterCache) {
            try {
                const profiles = /** @type {Array<{id: string}>|null|undefined} */ (await client.getProfiles());
                this._modelRosterCache = new Set((profiles || []).map((p) => p.id));
            } catch (error) {
                sdkWarn({ prefix: 'WORKFLOW-EXECUTOR', args: [`Could not fetch the model roster to verify step model "${requested}" (${/** @type {Error} */ (error).message}) — using default "${fallback}".`] });
                return fallback;
            }
        }
        if (!this._modelRosterCache.has(wanted)) {
            sdkWarn({ prefix: 'WORKFLOW-EXECUTOR', args: [`Step [${node.id}] requests model "${requested}" which is not in the backend's model roster — using default "${fallback}".`] });
            return fallback;
        }
        return wanted;
    }

    /**
     * Loads a new step list, re-queuing steps whose definition changed (and
     * transitively their dependents) while keeping identical steps and
     * historical context steps.
     * @param {{stepsList: Array<WorkflowStep>}} arg0
     * @returns {WorkflowExecutor}
     */
    setSteps({ stepsList }) {
        if (!Array.isArray(stepsList) || stepsList.length === 0) {
            rejectPlan({ host: this, message: 'WorkflowExecutor.setSteps() received an empty plan — a workflow needs at least one step.' });
        }
        const seenIds = new Set();
        const duplicateIds = new Set();
        for (const s of stepsList) {
            if (!s || typeof s.id !== 'string' || !s.id.trim()) {
                rejectPlan({ host: this, message: 'WorkflowExecutor.setSteps() requires every step to have a non-empty string id.' });
            }
            if (seenIds.has(s.id)) duplicateIds.add(s.id);
            seenIds.add(s.id);
        }
        if (duplicateIds.size > 0) {
            rejectPlan({ host: this, message: `WorkflowExecutor.setSteps() received duplicate step ids: ${[...duplicateIds].join(', ')}.` });
        }

        const incomingIds = new Set(stepsList.map((s) => s.id));
        const retainedHistorical = [];
        for (const [id, existing] of this.steps.entries()) {
            const isHistorical = existing && (existing.status === 'completed' || existing.status === 'failed');
            if (!incomingIds.has(id) && isHistorical) {
                retainedHistorical.push(existing);
            }
        }
        // C7: a dependency that names no step in the plan and no retained completed
        // step is a plan error, not a deadlock twenty tokens later. Validated here, on
        // every plan and rewrite, before anything is mutated.
        assertNoDanglingDependencies({ host: this, steps: stepsList });
        this.#assertTemplateAncestry({ steps: stepsList, retained: retainedHistorical });
        try {
            sortDagNodes({ steps: [...stepsList, ...retainedHistorical] });
        } catch (error) {
            rejectPlan({ host: this, message: `Invalid DAG plan: ${/** @type {Error} */ (error).message}` });
        }

        // N1: adding work to a settled plan reopens it — but only once the new plan has
        // passed validation, so a rejected edit leaves the settlement alone. Re-supplying
        // the same plan (the documented restore path) does not reopen it.
        if (this._planSettled && [...incomingIds].some((id) => !this.steps.has(id))) {
            this._planSettled = false;
            sdkWarn({ prefix: 'WORKFLOW-EXECUTOR', args: ['setSteps() added work to a plan the evaluator had settled — the plan is open again.'] });
        }

        for (const s of stepsList) {
            const existing = this.steps.get(s.id);
            // The fingerprint ignores function-valued fields (a checkpoint drops
            // them); the function SOURCES decide whether a function changed.
            // Both are compared against the SAVED definition, so a plan
            // re-supplied from a checkpoint still matches — and keeps its
            // durable HITL decision (D6/D16).
            const fingerprint = stepFingerprint({ step: s });
            const fnSources = stepFnSources({ step: s });
            const restored = existing?._restored === true;
            const changed = !!existing && (
                existing._stepFingerprint !== fingerprint
                || fnSourcesDiffer({
                    saved: existing._stepFnSources ?? {},
                    next: fnSources,
                    // Across a restore a missing function is indistinguishable
                    // from a checkpoint that dropped it — the durable approval
                    // wins there. On a live re-plan it is a removal.
                    missingIsChange: !restored,
                })
            );
            // C-2: a step the run dropped is history, not a definition. Re-admitting
            // its id puts it back in the plan, so it runs: a completed status and a
            // refused output are not resurrected from history.
            const readmitted = existing?.historical === true;
            const reset = changed || readmitted;
            const restoredMatch = existing?._restored === true && !reset;
            const restoredState = restoredMatch ? {
                _hitlGate: existing._hitlGate,
                _hitlDecision: existing._hitlDecision,
                _iterDecisions: existing._iterDecisions,
                _childState: existing._childState,
                _backend: existing._backend,
                _decomposedSteps: existing._decomposedSteps,
            } : (!reset && existing ? {
                ...(existing._childState ? { _childState: existing._childState } : {}),
                ...(existing._backend ? { _backend: existing._backend } : {}),
                // A learned sub-plan belongs to the definition it was planned for; a
                // re-supplied identical plan (the documented restore path) keeps it.
                ...(existing._decomposedSteps ? { _decomposedSteps: existing._decomposedSteps } : {}),
            } : {});
            this.steps.set(s.id, {
                ...s,
                // C-3: the checkpoint's record that a function existed survives a
                // re-supplied plan that does not re-attach it. Spreading only when
                // the function is still absent is what clears the marker: setSteps
                // re-attaching `verify` (or `tools`) drops it here.
                ...(existing?.hasVerify === true && typeof s.verify !== 'function' ? { hasVerify: true } : {}),
                ...(existing?.hasTools === true && !Array.isArray(s.tools) ? { hasTools: true } : {}),
                ...restoredState,
                status: reset ? 'pending' : (existing ? existing.status : 'pending'),
                output: reset ? null : (existing ? existing.output : null),
                messages: reset ? [] : (existing ? existing.messages : []),
                // B7: a restored executor keeps the spend it already reported; a
                // changed definition starts a fresh ledger.
                ...(existing && !reset && existing.usage ? { usage: existing.usage } : {}),
                historical: false,
                _stepFingerprint: fingerprint,
                _stepFnSources: Object.keys(fnSources).length > 0 ? fnSources : (existing?._stepFnSources ?? fnSources),
            });
            if (!existing) this._mirrorStepTodo({ node: this.steps.get(s.id), status: 'pending' });
            if (reset) resetInvalidatedStep({ host: this, stepId: s.id });
        }

        this._sessionOrder = null;
        /** @type {Array<string>} */
        const droppedIds = [];
        for (const id of this.steps.keys()) {
            const existing = this.steps.get(id);
            const isHistorical = existing && (existing.status === 'completed' || existing.status === 'failed');

            if (!incomingIds.has(id) && !isHistorical) {
                droppedIds.push(id);
                this.steps.delete(id);
                delete this.outputs[id];
                forgetSessionRows({ host: this, stepId: id });
            } else if (!incomingIds.has(id)) {
                this.steps.set(id, /** @type {WorkflowStep} */ ({ ...existing, historical: true }));
                forgetSessionRows({ host: this, stepId: id });
            }
        }

        if (droppedIds.length > 0) {
            sdkWarn({ prefix: 'WORKFLOW-EXECUTOR', args: [`Plan rewrite dropped pending step(s) not present in the new plan: ${droppedIds.join(', ')}.`] });
            emitEvent({ emitter: this, name: EVENTS.WORKFLOW.STEPS_DROPPED, payload: { stepIds: droppedIds, reason: 'not_in_updated_plan' }, runContext: this._runCtx ?? null });
        }

        return this;
    }

    /**
     * The C1 rule as a plan-time error: a `{{step.output}}` reference to a step the
     * step does not depend on (transitively) would render `[UNRESOLVED: …]` at run
     * time. Checked when a plan is installed, before anything is mutated.
     * @param {{steps: Array<WorkflowStep>, retained?: Array<WorkflowStep>}} arg0
     */
    #assertTemplateAncestry({ steps, retained = [] }) {
        const graph = [...steps, ...retained].map((s) => ({ id: s.id, dependencies: s.dependencies ?? [] }));
        try {
            validateStepTemplates({
                host: this,
                steps,
                graph,
                knownIds: retained.map((s) => s.id),
                quiet: true,
                ancestryOnly: true,
            });
        } catch (error) {
            rejectPlan({ host: this, message: `Plan rejected: ${/** @type {Error} */ (error).message}` });
        }
    }

    /**
     * JSON string of the completed step outputs.
     * @returns {string}
     */
    toPayloadString() { return JSON.stringify(this.outputs); }

    /**
     * Serializes the run's cross-stage state (objective, shared context,
     * agent-context direction, step statuses/outputs, replan budget).
     * @returns {string} JSON string.
     */
    save() {
        return JSON.stringify({ ...TaskState.fromExecutor({ executor: this }).toJSON(), version: WORKFLOW_PAYLOAD_VERSION });
    }

    /**
     * Resets failed (non-historical) steps to `pending` so a resumed checkpoint can
     * retry them (C6: a checkpoint that carries a failed step aborts before
     * scheduling). Completed steps are untouched. Returns the ids reset.
     * @returns {string[]}
     */
    retryFailedSteps() {
        /** @type {string[]} */
        const ids = [];
        for (const node of this.steps.values()) {
            if (node.historical || node.status !== 'failed') continue;
            node.status = 'pending';
            node.output = null;
            node.messages = [];
            node._timedOut = false;
            delete node.lastArtifact;
            delete this.outputs[node.id];
            ids.push(node.id);
        }
        return ids;
    }

    /**
     * Rehydrates an executor from a save() JSON string. The restored instance
     * resumes with its step statuses/outputs/context intact.
     * @param {{json: string, options?: WorkflowExecutorOptions}} arg0
     * @returns {WorkflowExecutor}
     */
    static load({ json, options = {} }) {
        // Legacy v1 (absent or 1) keeps the same shape and loads as-is: a store
        // written before the tag moved must stay resumable.
        /** @type {unknown} */
        let data = json;
        try { data = typeof json === 'string' ? JSON.parse(json) : json; } catch { /* TaskState reports the bad JSON below */ }
        const record = data && typeof data === 'object' ? /** @type {Record<string, unknown>} */ (data) : null;
        const version = record ? record.version : undefined;
        if (version != null && version !== 1 && version !== WORKFLOW_PAYLOAD_VERSION) {
            throw new ConfigurationError({ message: `Unsupported workflow checkpoint version ${version} (expected 1 or ${WORKFLOW_PAYLOAD_VERSION}).` });
        }
        const normalized = version === WORKFLOW_PAYLOAD_VERSION && record ? JSON.stringify({ ...record, version: 1 }) : json;
        const executor = new WorkflowExecutor({ options });
        TaskState.fromJSON(normalized).applyTo({ executor: /** @type {import('./task-state.mjs').TaskStateExecutor} */ (/** @type {unknown} */ (executor)) });
        for (const node of executor.steps.values()) {
            if (node.status !== 'running') continue;
            if (node.historical) {
                node.status = 'failed';
                node._stepStartedAt = undefined;
                node._timedOut = false;
                continue;
            }
            node.status = 'pending';
            node._stepStartedAt = undefined;
            node._timedOut = false;
            node._hitlGated = false;
        }
        let maxApprovalSeq = -1;
        for (const node of executor.steps.values()) {
            const match = /approval_(\d+)$/.exec(node._hitlGate?.approvalId ?? '');
            if (match) maxApprovalSeq = Math.max(maxApprovalSeq, Number(match[1]));
        }
        if (maxApprovalSeq >= 0) executor._approvalSeq = Math.max(executor._approvalSeq, maxApprovalSeq + 1);
        return executor;
    }

    /**
     * How many distinct conversations (and therefore cache prefixes) the last run
     * used. `1` means "one session per plan"; the per-step default reports the
     * number of steps that ran.
     * @returns {number}
     */
    get cacheGroups() {
        return this._sessionGroups.size;
    }

    /**
     * The guiding plan as the caller can inspect it (a deep copy).
     * @returns {import('./plan.mjs').Plan}
     */
    currentPlan() {
        return currentPlan({ host: this });
    }

    /**
     * Resolves a pending HITL gate by its serializable approvalId (emitted on
     * workflow:hitl_pending / workflow:hitl_iteration_limit).
     * @param {{approvalId: string, approved: boolean, details?: Record<string, unknown>}} arg0
     * @returns {boolean}
     */
    resolveApproval({ approvalId, approved, details = {} }) {
        return resolveApproval({ host: this, approvalId, approved, details });
    }

    /**
     * Executes the DAG to completion. Runs pending steps (parallel when
     * independent), applies the evaluator's verdicts (replan or defer), fails
     * loudly on unrecoverable steps, and returns the step outputs.
     * @param {{userGoal: string, planner?: ExecutorPlanner|null, evaluator?: StepEvaluator|null, context?: Record<string, unknown>, objectiveOptions?: import('../objective.mjs').ObjectivePolicyOptions}} arg0
     * @returns {Promise<Record<string, WorkflowOutput>>} stepId → { output, data }.
     */
    async execute({ userGoal, planner = null, evaluator = null, context = {}, objectiveOptions = {} }) {
        assertNotInFlight({ flag: this._executing, label: 'WorkflowExecutor.execute() is already in flight on this instance; concurrent executions are not supported.' });
        this._executing = true;
        // The scheduler's work-item context (or enclosing ambient RunContext) is the
        // parent of this run, so every workflow event is reachable from the caller (SCH-22).
        const parentCtx = this._runCtxSeed ?? currentRunContext();
        this._runCtx = parentCtx ? RunContext.child(parentCtx) : new RunContext();
        try {
            return await runWithRunContext({
                runContext: this._runCtx,
                fn: () => enterPhase({
                    ctx: { emitter: this, runContext: this._runCtx },
                    phase: PHASES.WORKFLOW,
                    fn: () => executeUnlocked({
                        host: this,
                        userGoal,
                        planner,
                        evaluator,
                        context,
                        objectiveOptions,
                        bindUsage: bindWorkflowUsage,
                        recordTokens: recordWorkflowTokens,
                    }),
                }),
            });
        } finally {
            this._executing = false;
        }
    }

    /**
     * The transitive dependency set of a step — the only steps whose outputs it
     * may read. A sibling that finishes first is not an input (C1).
     * @param {{node: WorkflowStep}} arg0
     * @returns {Set<string>}
     */
    _ancestorIds({ node }) {
        return ancestorIds({ nodes: this.steps, dependencies: node.dependencies });
    }

    /** @param {{node: WorkflowStep}} arg0 @returns {Array<WorkflowStep>} */
    _selectIntakeTargets({ node }) {
        return selectIntakeTargets({ host: this, node });
    }

    /** @param {{node: WorkflowStep}} arg0 @returns {Record<string, WorkflowOutput>} */
    _outputsForNode({ node }) {
        return outputsForNode({ host: this, node });
    }

    /** @param {{node: WorkflowStep, compact?: boolean}} arg0 @returns {Promise<string>} */
    _buildIntakeContextBlock({ node, compact = false }) {
        return buildIntakeContextBlock({ host: this, node, compact });
    }

    /** @param {{node: WorkflowStep, provider: string}} arg0 @returns {Promise<Array<import('../chat-session.mjs').ChatRow>>} */
    _buildIntakeRows({ node, provider }) {
        return buildIntakeRows({ host: this, node, provider });
    }

    /** @param {{node: WorkflowStep, stepCtx?: RunContext}} arg0 */
    async _executeStepNode({ node, stepCtx = this._runCtx }) {
        const engine = node.engine ?? this.engine;
        // PL1c: a `decompose` node is planned when it becomes runnable. The nested
        // engine already carries the depth limit, the child checkpoint and the shared
        // journal, so "plan it later" is a routing decision, not a second engine.
        if (!node.engine && node.expansion === 'decompose') return this._executeStepNodeDag({ node, stepCtx });
        if (engine === 'stateMachine') return this._executeStepNodeSM({ node, stepCtx });
        if (engine === 'discussion') return this._executeStepNodeDiscussion({ node, stepCtx });
        if (engine === 'dag') return this._executeStepNodeDag({ node, stepCtx });
        if (node.engine && engine !== 'naive') {
            sdkWarn({ prefix: 'WORKFLOW-EXECUTOR', args: [`Step [${node.id}] requests unknown engine "${node.engine}" — falling back to the naive engine.`] });
        }
        return this._executeStepNodeNaive({ node, stepCtx });
    }

    /** @param {{node: WorkflowStep, stepCtx?: RunContext}} arg0 */
    async _executeStepNodeNaive({ node, stepCtx = this._runCtx }) {
        // C-1: one shared conversation runs one attempt at a time.
        const key = sharedSessionGroupKey({ host: this, node });
        if (key === null) return executeStepNodeNaive({ host: this, node, stepCtx });
        // W2D-4: the deadline can expire while this attempt is queued for its group.
        const stepSignal = node._stepSignal ?? null;
        const release = await sessionGroupGate({ host: this, key });
        try {
            if (node._timedOut === true || node.status !== 'running' || stepSignal?.aborted) return;
            return await executeStepNodeNaive({ host: this, node, stepCtx });
        } finally {
            release();
        }
    }

    /** @param {{node: WorkflowStep, stepCtx?: RunContext}} arg0 */
    async _executeStepNodeSM({ node, stepCtx = this._runCtx }) {
        return executeStepNodeSM({ host: this, node, stepCtx });
    }

    /** @param {{node: WorkflowStep, stepCtx?: RunContext}} arg0 */
    async _executeStepNodeDiscussion({ node, stepCtx = this._runCtx }) {
        return executeStepNodeDiscussion({ host: this, node, stepCtx });
    }

    /** @param {{node: WorkflowStep, stepCtx?: RunContext}} arg0 */
    async _executeStepNodeDag({ node, stepCtx = this._runCtx }) {
        return executeStepNodeDag({ host: this, node, stepCtx, ExecutorClass: WorkflowExecutor });
    }

    /** @param {{node: WorkflowStep}} arg0 @returns {{autoExtend?: boolean|Object, errorHandlers?: Object|null}} */
    _exhaustionOpts({ node }) {
        return resolveExhaustionOpts({ source: node, autoExtend: this.autoExtend, errorHandlers: this.errorHandlers });
    }

    /** @returns {import('../agent-context.mjs').AgentContext|null} */
    _stepAgentContext() {
        return this._agentContext ? this._agentContext.snapshot() : null;
    }

    /** @param {{node: WorkflowStep, preStep?: boolean, stepCtx?: RunContext|null, model?: string|null, provider?: string|null}} arg0 */
    _prepareStepPrompts({ node, preStep = false, stepCtx = null, model = null, provider = null }) {
        return prepareStepPrompts({ host: this, node, preStep, stepCtx, model, provider });
    }

    /** @param {{stepCtx: RunContext, gateEvent: string, payload: {systemPrompt?: string|null, userPrompt?: string|null, extensionRound?: number|null, [key: string]: unknown}, onTimeout?: Function|null, node?: WorkflowStep|null, restoredId?: string|null}} arg0 */
    _openApprovalGate({ stepCtx, gateEvent, payload, onTimeout = null, node = null, restoredId = null }) {
        return openApprovalGate({ host: this, stepCtx, gateEvent, payload, onTimeout, node, restoredId });
    }

    /** @param {{node: WorkflowStep, resolvedSystem: string, resolvedUser: string, stepCtx?: RunContext}} arg0 */
    _resolveHitl({ node, resolvedSystem, resolvedUser, stepCtx = this._runCtx }) {
        return resolveHitl({ host: this, node, resolvedSystem, resolvedUser, stepCtx });
    }

    /** @param {{contract: StepVerifyContract|null}} arg0 */
    _buildStepVerify({ contract }) {
        return buildStepVerify({ host: this, contract });
    }

    /** @param {{stepId: string, reason: string|undefined}} arg0 @returns {string} */
    _claimReplan({ stepId, reason }) {
        return claimReplan({ host: this, stepId, reason });
    }

    /** @param {{node: WorkflowStep|undefined, status: string}} arg0 */
    _mirrorStepTodo({ node, status }) {
        return mirrorStepTodo({ host: this, node, status });
    }

    /** @param {{node: WorkflowStep, result: Object, stepCtx?: RunContext}} arg0 */
    _recordStepOutput({ node, result, stepCtx = this._runCtx }) {
        return recordStepOutput({ host: this, node, result, stepCtx });
    }

    /** @param {{node: WorkflowStep, err: unknown, stepCtx?: RunContext}} arg0 */
    _recordStepError({ node, err, stepCtx = this._runCtx }) {
        return recordStepError({ host: this, node, err, stepCtx });
    }

    /** @param {{node: WorkflowStep}} arg0 @returns {WorkflowStep} */
    _markHitlGated({ node }) {
        return markHitlGated({ node });
    }
}

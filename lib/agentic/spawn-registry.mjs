// @ts-check

/**
 * The spawn registry (wave 6 / SP1).
 *
 * A spawn is a **session with an identity**, not a call: it has an id, a parent,
 * a lineage, a status, the session it runs in and its own usage ledger. The
 * client owns transport only — the roster, the backend→client registry, the
 * resolver, the depth cap, the counter, the in-flight background map and the spawn
 * records all live here (keyed by the transport client, so two clients never
 * share orchestration state).
 *
 * The client is a transport (D2, SP5): it carries NO orchestration field. The
 * seven legacy fields (`_taskAgents`, `_taskClients`, `_taskClientResolver`,
 * `_taskMaxDepth`, `_taskCounter`, `_backgroundTasks`, `_agentDelegation`) are
 * adopted ONCE if a host preset them before the first SDK call, then deleted from
 * the client. A write after that is a plain property the registry never reads —
 * the deprecation notice says so.
 */

import { log, baseClientOf, sdkWarn } from '../support/utils.mjs';
import { sumNumericUsage } from './budget-accounting.mjs';
import { threadIdFor } from './thread-ids.mjs';
import { LIMITS } from '../core/limit-config.mjs';
import { AbortedError, isAbortError } from '../core/errors.mjs';
import { detachSessionPool } from './pooled-client.mjs';

/** @type {WeakMap<object, SpawnRegistry>} */
const REGISTRIES = new WeakMap();

/** @type {WeakMap<SpawnRegistry, Map<string, unknown>>} */
const POST_ADOPT_WARNED = new WeakMap();

/** @type {WeakMap<SpawnRecord, AbortController>} */
const SPAWN_CONTROLLERS = new WeakMap();

/** @type {WeakMap<SpawnRecord, Map<SpawnSession, SpawnUsage>>} */
const BANKED_USAGE_BY_SESSION = new WeakMap();

/** Snapshot of each session's raw usage when banked, copied so live mutation is diffable. */
/** @type {WeakMap<SpawnSession, SpawnUsage|null>} */
const BANKED_RAW_USAGE_BY_SESSION = new WeakMap();

/** Live usage object/snapshot already folded or banked before an un-bank. */
/** @type {WeakMap<SpawnSession, { ref: SpawnUsage, snapshot: SpawnUsage|null }>} */
const UNBANK_BASELINE_BY_SESSION = new WeakMap();

/** Last live usage object reference banked or folded for a session. */
/** @type {WeakMap<SpawnSession, SpawnUsage>} */
const BANKED_LIVE_REF_BY_SESSION = new WeakMap();

/** Count of estimated banked turn contributions per session and per record. */
/** @type {WeakMap<SpawnSession, number>} */
const BANKED_ESTIMATED_COUNT_BY_SESSION = new WeakMap();
/** @type {WeakMap<SpawnRecord, number>} */
const BANKED_ESTIMATED_COUNT_BY_RECORD = new WeakMap();

/** The legacy client fields and the registry slot each feeds. */
const LEGACY_FIELDS = [
    ['_taskAgents', 'agents'],
    ['_taskClients', 'clients'],
    ['_taskClientResolver', 'resolver'],
    ['_taskMaxDepth', 'maxDepth'],
    ['_taskCounter', 'counter'],
    ['_backgroundTasks', 'background'],
    ['_agentDelegation', 'delegation'],
];

/** @type {SpawnContinuation|null} */
let CONTINUE_IMPL = null;

/**
 * Continues one spawn's conversation with another turn. Registered by task.mjs
 * (which owns the step engine) so this module does not import it and cycle.
 * @typedef {(arg0: {record: SpawnRecord, prompt: string, signal?: AbortSignal|null, origin?: string}) => Promise<Object>} SpawnContinuation
 */

/**
 * The shared tree counter a spawn tree carries.
 * @typedef {Object} SpawnTree
 * @property {string|null} root
 * @property {number} count
 * @property {SpawnRegistry|null} [registry]
 * @property {SpawnDelegation|null} [delegation]
 */

/**
 * The child session a spawn runs in. Structural: the registry reads its spawn
 * stamps, its durable thread and the usage its last turn reported.
 * @typedef {Object} SpawnSession
 * @property {string|null} [sessionId]
 * @property {string} [provider]
 * @property {string} [model]
 * @property {string} [_spawnId]
 * @property {string|null} [_spawnParentId]
 * @property {string[]} [_spawnLineage]
 * @property {SpawnTree} [_spawnTree]
 * @property {SpawnUsage|null} [_lastRunUsage]
 * @property {{fork?: Function}|null} [_sessionStore]
 * @property {string|null} [_threadId]
 * @property {string|null} [_sessionServiceId]
 * @property {string|null} [_explicitSessionId]
 * @property {string|null} [_leadId]
 * @property {Function} [forkCheckpoint]
 * @property {Object|null} [client]
 * @property {Array<Object>} [_lastStepMessages]
 * @property {import('../core/events.mjs').RunContext|null} [lastRunContext]
 * @property {Function} [run]
 */

/**
 * The host's delegation declaration (`withAgentDelegation`), before it is
 * normalised into a `DelegationEnvelope`.
 * @typedef {Object} SpawnDelegation
 * @property {'any'|Array<Object|string>} [agents]
 * @property {'fixed'|'any'} [models]
 * @property {'fixed'|'any'} [transports]
 * @property {'fixed'|'any'} [system]
 * @property {'fixed'|'inherit'} [tools]
 * @property {'fixed'|'any'} [handoff]
 * @property {number} [maxDepth]
 * @property {number} [maxSpawns]
 */

/**
 * The registry for one transport client (created once).
 * @typedef {Object} SpawnRegistry
 * @property {Object} client
 * @property {Map<string, import('./task.mjs').TaskAgent>} agents
 * @property {Map<string, Object>} clients
 * @property {((provider: string) => import('./task.mjs').TaskClient|null|undefined)|null} resolver
 * @property {number} maxDepth
 * @property {number} counter
 * @property {number} spawnSeq
 * @property {Map<string, Promise<unknown>>} background
 * @property {SpawnDelegation|null} delegation
 * @property {string[]} legacyAdopted
 * @property {Map<string, SpawnRecord>} spawns
 */

/**
 * Registers the continuation implementation (task.mjs owns the step engine, so
 * the registry does not import it and create a cycle).
 * @param {{fn: SpawnContinuation}} arg0
 */
export function setSpawnContinuation({ fn }) {
    CONTINUE_IMPL = fn;
}

/**
 * A spawn's own spend, summed over its turns and attempts. The keys are the
 * ones the engine reports (`budgetUsage`), so a record reads like a run usage:
 * `prompt_tokens`, `completion_tokens`, `total_tokens`, the cache counters,
 * `cost_usd` when the backend reported one, and `estimated` when any turn had
 * to be estimated. SP4's tree pool (`getBudgetPool`) is the other half: this is
 * the child's ledger, the pool is the tree's.
 * @typedef {Object} SpawnUsage
 * @property {number} [prompt_tokens]
 * @property {number} [completion_tokens]
 * @property {number} [total_tokens]
 * @property {number} [cache_creation_input_tokens]
 * @property {number} [cache_read_input_tokens]
 * @property {number} [reasoning_tokens]
 * @property {number|null} [cost_usd]
 * @property {number} [estimated_tokens]
 * @property {boolean} [estimated]
 */

/**
 * @typedef {'running'|'done'|'error'|'aborted'} SpawnStatus
 */

/**
 * @typedef {Object} SpawnRecord
 * @property {string} id
 * @property {string|null} parentId
 * @property {string[]} lineage
 * @property {string|null} treeRoot - The root id of the spawn tree (D9).
 * @property {number|null} treeIndex - This spawn's ordinal in its tree.
 * @property {SpawnTree} tree - The shared tree counter.
 * @property {string|null} [threadId] - The durable thread when the host opted into
 *   a SessionStore (D10); null for an in-memory spawn or a code agent.
 * @property {string|null} [sessionId] - The SessionRecord id of the child session
 *   when a SessionService recorded it (Phase 2); absent otherwise.
 * @property {string|null} [parentSessionId] - The parent session's SessionRecord
 *   id when known (Phase 3); hydrated from the spawning session synchronously.
 * @property {string|null} [leadId] - The TeamService lead id owning this spawn
 *   when known (Phase 3); hydrated from the spawning session synchronously.
 * @property {string} [checkpointError] - Why the last durability write failed, if
 *   it did. A failed write never fails the spawn; the host reads this instead.
 * @property {string} agent
 * @property {string} origin - Who started the spawn: 'model', 'host', or a host label.
 * @property {string|null} model
 * @property {string|null} provider
 * @property {SpawnStatus} status
 * @property {unknown} result
 * @property {string|null} error
 * @property {unknown} [_error] - Raw failure value for symmetric `handle.wait()` rejection.
 * @property {SpawnUsage|null} usage
 * @property {Map<string, SpawnUsage|null>} [usageBySession] - Additive per-session spend
 *   (keyed by attempt SessionRecord id / child session id); `usage` stays the aggregate.
 * @property {SpawnSession|null} session
 * @property {string} createdAt
 * @property {string|null} finishedAt
 * @property {Promise<unknown>|null} promise
 * @property {Array<SpawnUsage>} [attempts] - One usage entry per attempt (a failed primary still spent).
 * @property {Array<SpawnSession>} [sessions] - Every child session an attempt built (hedge-safe usage).
 * @property {SpawnSession|null} [winner] - The attempt whose result the ladder kept.
 * @property {SpawnUsage|null} banked - Usage of closed turns.
 * @property {Set<SpawnSession>} bankedSessions - Sessions whose usage is already banked.
 * @property {import('./task.mjs').TaskAgent} [profile] - The profile a continuation re-runs with.
 * @property {import('./task.mjs').TaskEventEmitter|null} [eventEmitter] - Where continuation events are emitted.
 * @property {import('../core/events.mjs').RunContext|null} [runContext] - The spawning step's context; a continuation hangs off it (N5).
 * @property {SpawnSession|null} [parent] - The spawning session (for a background result row).
 * @property {number} [settles] - How many turns settled on this record.
 * @property {import('./task.mjs').TaskClient|null} [parentClient] - The transport client the spawn belongs to.
 * @property {Promise<unknown>} [turnQueue] - Continuation chain: one turn at a time per conversation.
 * @property {Array<Object>} [history] - The rows the last continuation sent.
 * @property {string|null} [taskId] - Background task id (`task_1`, ...) when launched with `background: true`.
 */

/**
 * @param {Object} client
 * @returns {SpawnRegistry}
 */
function makeRegistry(client) {
    /** @type {Map<string, SpawnRecord>} */
    const spawns = new Map();
    /** @type {SpawnRegistry} */
    const registry = {
        client,
        agents: new Map(),
        clients: new Map(),
        resolver: null,
        maxDepth: LIMITS.default_delegation_depth,
        counter: 0,
        // Spawn ids and background task ids are different sequences: a spawn id
        // names a record, a task id names an in-flight background call.
        spawnSeq: 0,
        /** @type {Map<string, Promise<any>>} */
        background: new Map(),
        delegation: null,
        /** @type {string[]} */
        legacyAdopted: [],
        spawns,
    };
    // SP5: the client holds no orchestration state. A host that preset a legacy
    // field before the registry existed keeps its data (adopted once), and the
    // field is deleted so the client goes back to being a transport.
    /** @type {string[]} */
    const adopted = [];
    for (const [name, field] of LEGACY_FIELDS) {
        const descriptor = Object.getOwnPropertyDescriptor(client, name);
        if (!descriptor) continue;
        const value = 'value' in descriptor ? descriptor.value : descriptor.get?.();
        if (value !== undefined) {
            /** @type {any} */ (registry)[field] = value;
            adopted.push(name);
        }
        try {
            delete /** @type {any} */ (client)[name];
        } catch {
            // A frozen/sealed client cannot be cleaned; the registry still is.
        }
        // If a frozen/sealed client kept the adopted own property, seed the
        // post-adoption tracker so later reads do not misreport it as a new write.
        if (Object.hasOwn(client, name)) {
            let warned = POST_ADOPT_WARNED.get(registry);
            if (!warned) {
                warned = new Map();
                POST_ADOPT_WARNED.set(registry, warned);
            }
            warned.set(name, value);
        }
    }
    registry.legacyAdopted = adopted;
    if (adopted.length > 0) {
        // A deprecation notice must be visible without `extended` logging.
        log.warn({ m: `[SDK] ${adopted.join(', ')} on the client is deprecated: it has been adopted into the spawn registry and removed from the client. `
            + 'The client is a transport — use withTaskAgents/withAgentDelegation, and getSpawnRegistry({client}) to read the state.' });
    }
    return registry;
}

/**
 * Warns when a host writes a deprecated legacy field onto a client after its
 * registry already exists. Stored in a side-table so the client stays untouched.
 * @param {{client: Object, registry: SpawnRegistry}} arg0
 * @returns {void}
 */
function warnPostAdoptLegacyWrites({ client, registry }) {
    let warned = POST_ADOPT_WARNED.get(registry);
    const record = /** @type {Record<string, unknown>} */ (client);
    for (const [name] of LEGACY_FIELDS) {
        if (!Object.hasOwn(client, name)) continue;
        const value = record[name];
        if (warned?.has(name) && Object.is(warned.get(name), value)) continue;
        if (!warned) {
            warned = new Map();
            POST_ADOPT_WARNED.set(registry, warned);
        }
        warned.set(name, value);
        log.warn({
            m: `[SDK] Post-adoption write to client.${name} is ignored: the spawn registry already owns this state. `
                + 'Use withTaskAgents/withAgentDelegation, or getSpawnRegistry({client}) to read it.',
        });
    }
}

/**
 * The registry for a client (created once). Accepts `{client}`, `{session}`, or
 * the client itself — a bare client used to silently get a throwaway registry,
 * which made every read look empty.
 * @param {{client?: Object|null, session?: {client?: Object|null}|null}|Object} [arg0]
 * @returns {SpawnRegistry}
 */
export function getSpawnRegistry(arg0 = {}) {
    const arg = /** @type {{client?: Object|null, session?: Function|{client?: Object|null}|null}} */ (arg0);
    const bare = arg && typeof arg === 'object' && typeof arg.session === 'function' && !('client' in arg);
    let client = bare ? arg : (arg?.client ?? null);
    if (!bare && !client && arg?.session && typeof arg.session === 'object') {
        const sessionClient = /** @type {{client?: Object|null}} */ (arg.session).client ?? null;
        if (!sessionClient) {
            sdkWarn({ prefix: 'SPAWN', args: ['getSpawnRegistry({ session }) received a session without .client; returning an empty registry.'] });
            return makeRegistry({});
        }
        client = sessionClient;
    }
    if (!client || (typeof client !== 'object' && typeof client !== 'function')) return makeRegistry({});
    // A view shares the registry of the client it wraps: one roster per transport.
    const owner = baseClientOf({ client });
    if (owner !== client) return getSpawnRegistry({ client: owner });
    let registry = REGISTRIES.get(client);
    if (registry) {
        warnPostAdoptLegacyWrites({ client, registry });
        return registry;
    }
    // Resolve derived views created via `Object.create(baseClient)` without
    // setting `[CLIENT_VIEW_BASE]`, stopping before `Object.prototype` so class
    // prototypes are never aliased across instances.
    let proto = Object.getPrototypeOf(client);
    while (proto && proto !== Object.prototype) {
        const inherited = REGISTRIES.get(proto);
        if (inherited) {
            warnPostAdoptLegacyWrites({ client: proto, registry: inherited });
            warnPostAdoptLegacyWrites({ client, registry: inherited });
            return inherited;
        }
        proto = Object.getPrototypeOf(proto);
    }
    registry = makeRegistry(client);
    REGISTRIES.set(client, registry);
    return registry;
}

/** @param {{registry: any, prefix?: string}} arg0 */
function nextId({ registry, prefix = 'sub' }) {
    registry.spawnSeq = (registry.spawnSeq ?? 0) + 1;
    return `${prefix}_${registry.spawnSeq.toString(36).padStart(4, '0')}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Opens a spawn record. `parent` is the spawning session; its spawn id (or
 * session id) becomes `parentId`, and its lineage is extended by one.
 * @param {{registry: SpawnRegistry, parent?: SpawnSession|null, agent?: string, model?: string|null, provider?: string|null, prefix?: string, origin?: string}} arg0
 * @returns {SpawnRecord}
 */
export function openSpawn({ registry, parent = null, agent = 'custom', model = null, provider = null, prefix = 'sub', origin = 'host' }) {
    const parentId = parent?._spawnId ?? parent?.sessionId ?? null;
    // A spawned parent already carries its own id at the end of its lineage; a
    // plain session contributes its conversation id exactly once.
    const parentLineage = parent?._spawnLineage;
    const lineage = (Array.isArray(parentLineage) && parentLineage.length > 0)
        ? [...parentLineage]
        : (parentId ? [String(parentId)] : []);
    // D9: the TREE is bounded, not just the depth. The counter is a shared object
    // carried by the sessions and the records of one tree, not a registry map: a
    // grandchild routed to another transport client still counts against the same
    // tree (a per-client map counted it twice), it survives settled-record
    // eviction, and it disappears with the tree instead of growing forever.
    /** @type {SpawnTree|null} */
    let tree = parent?._spawnTree ?? null;
    if (!tree) {
        tree = {
            root: lineage.length > 0 ? lineage[0] : null,
            count: 0,
            registry,
            delegation: registry?.delegation ? { ...registry.delegation } : null,
        };
        // Stamp the root session too, so its next sibling joins the same tree.
        if (parent) parent._spawnTree = tree;
    } else {
        tree.registry ??= registry;
        tree.delegation ??= (registry?.delegation ? { ...registry.delegation } : null);
    }
    tree.count += 1;
    const targetRegistry = tree.registry ?? registry;
    /** @type {SpawnRecord} */
    const record = {
        id: nextId({ registry: targetRegistry, prefix }),
        parentId: parentId ? String(parentId) : null,
        lineage,
        treeRoot: tree.root,
        treeIndex: tree.count,
        tree: /** @type {SpawnTree} */ (tree),
        agent: String(agent),
        origin,
        model: model ?? null,
        provider: provider ?? null,
        status: 'running',
        result: null,
        error: null,
        usage: null,
        session: null,
        parentSessionId: parent?._sessionServiceId ?? parent?.sessionId ?? parent?._explicitSessionId ?? null,
        leadId: parent?._leadId ?? null,
        createdAt: new Date().toISOString(),
        finishedAt: null,
        settles: 0,
        promise: null,
        attempts: [],
        sessions: [],
        banked: null,
        bankedSessions: new Set(),
    };
    // `usage` is computed on read: a hedged loser reports its spend after the
    // winner settles, and a snapshot would lose it.
    /** @type {any} */
    let usageSnapshot = null;
    Object.defineProperty(record, 'usage', {
        get: () => settleUsage({ record }) ?? usageSnapshot,
        set: (/** @type {any} */ value) => { usageSnapshot = value; },
        enumerable: true,
        configurable: true,
    });
    Object.defineProperty(record, 'usageBySession', {
        get: () => spawnUsageBySession({ record }),
        enumerable: false,
        configurable: true,
    });
    // The parent session is needed to deliver a background result, but it must not
    // be enumerable: `listSpawns` must not expose the parent's conversation.
    Object.defineProperty(record, 'parent', { value: parent, writable: true, configurable: true, enumerable: false });
    targetRegistry.spawns.set(record.id, record);
    // Retention: a long-lived client must not accumulate child sessions forever.
    const retention = LIMITS.spawn_retention;
    if (targetRegistry.spawns.size > retention) {
        for (const [id, old] of targetRegistry.spawns) {
            if (targetRegistry.spawns.size <= retention) break;
            if (old.status !== 'running') {
                targetRegistry.spawns.delete(id);
                detachRecordPools({ record: old, preserveLink: false });
            }
        }
    }
    return record;
}

/**
 * How many spawns this session's tree has already opened. The counter lives on a
 * shared tree object (see `openSpawn`), so every path and every transport sees
 * the same number.
 * @param {{session?: SpawnSession|null}} arg0
 * @returns {number}
 */
export function treeSpawnCount({ session = null } = {}) {
    return session?._spawnTree?.count ?? 0;
}

/**
 * Stamps a child session with its spawn identity, so a nested spawn knows its
 * parent and the lineage grows instead of restarting.
 * @template {SpawnSession} S
 * @param {{session: S, record: SpawnRecord}} arg0
 * @returns {S} the session
 */
export function adoptSpawnIdentity({ session, record }) {
    if (!session) return session;
    session._spawnId = record.id;
    session._spawnParentId = record.parentId;
    session._spawnLineage = [...record.lineage, record.id];
    session._spawnTree = record.tree;
    // The spawn owns its session (SP3 continues this exact session).
    record.session = session;
    return session;
}

/**
 * Sums the numeric usage fields of every attempt. A primary that spent tokens and
 * then failed still cost money, so a fallback's ledger is the sum, not the last.
 * @param {Array<SpawnUsage|null|undefined>} list
 * @returns {SpawnUsage|null}
 */
export function sumSpawnUsage(list) {
    const entries = /** @type {Array<SpawnUsage>} */ ((Array.isArray(list) ? list : []).filter((u) => u && typeof u === 'object'));
    if (entries.length === 0) return null;
    /** @type {Record<string, any>} */
    const total = {};
    let estimated = false;
    for (const usage of entries) {
        sumNumericUsage({ usage, into: total });
        if (usage.estimated === true || (usage.estimated_tokens ?? 0) > 0) estimated = true;
    }
    // The flag is a property of the sum, not a numeric field: a child whose
    // backend reported no usage must not read as exact just because the numbers
    // were summed.
    if (estimated) total.estimated = true;
    return Object.keys(total).length > 0 ? total : null;
}

/**
 * Remembers an attempt's session. Usage is read at settle time, not now: a
 * hedge builds the second attempt before the first reports its spend.
 * @param {{record: SpawnRecord, session?: SpawnSession|null}} arg0
 */
export function pushAttempt({ record, session }) {
    if (!session) return;
    const list = record.sessions ?? [];
    if (list.includes(session)) return;
    record.sessions = [...list, session];
}

/** @param {SpawnSession} session @returns {string|null} */
function sessionIdOf(session) {
    for (const value of [session._sessionServiceId, session._explicitSessionId, session.sessionId]) {
        if (typeof value === 'string' && value.trim() !== '') return value;
    }
    return null;
}

/**
 * @param {{ usage: SpawnUsage|null|undefined }} arg0
 * @returns {boolean}
 */
function usageIsEstimated({ usage }) {
    if (!usage || typeof usage !== 'object') return false;
    return usage.estimated === true || (usage.estimated_tokens ?? 0) > 0;
}

/**
 * @param {{ left: SpawnUsage|null, right: SpawnUsage|null }} arg0
 * @returns {boolean}
 */
function sameUsageSnapshot({ left, right }) {
    if (left === right) return true;
    if (!left || !right) return false;
    const leftNumbers = sumNumericUsage({ usage: left });
    const rightNumbers = sumNumericUsage({ usage: right });
    const keys = Object.keys(leftNumbers);
    if (keys.length !== Object.keys(rightNumbers).length) return false;
    if (!keys.every((key) => Object.hasOwn(rightNumbers, key) && leftNumbers[key] === rightNumbers[key])) return false;
    return (left.estimated === true) === (right.estimated === true);
}

/**
 * Replaces each changed banked contribution with its live raw usage: base minus
 * last plus live, leaving the numeric fields of other sessions untouched.
 * `estimatedCount` tracks how many estimated contributions the base holds so a
 * replacement can clear the flag when the last estimated one becomes exact.
 * @param {{ base: SpawnUsage|null|undefined, deltas: Array<{ last: SpawnUsage|null, live: SpawnUsage|null }>, estimatedCount?: number }} arg0
 * @returns {SpawnUsage|null}
 */
function adjustBankedUsage({ base, deltas, estimatedCount }) {
    const adjusted = sumNumericUsage({ usage: base ?? {} });
    let estimatedLeft = typeof estimatedCount === 'number'
        ? estimatedCount
        : (base?.estimated === true ? 1 : 0);
    for (const delta of deltas) {
        if (delta.last) {
            for (const [key, value] of Object.entries(sumNumericUsage({ usage: delta.last }))) {
                adjusted[key] = (adjusted[key] ?? 0) - value;
            }
            if (usageIsEstimated({ usage: delta.last })) estimatedLeft -= 1;
        }
        if (delta.live) {
            for (const [key, value] of Object.entries(sumNumericUsage({ usage: delta.live }))) {
                adjusted[key] = (adjusted[key] ?? 0) + value;
            }
            if (usageIsEstimated({ usage: delta.live })) estimatedLeft += 1;
        }
    }
    /** @type {Record<string, unknown>} */
    const out = { ...adjusted };
    if (estimatedLeft > 0) out.estimated = true;
    if (Object.keys(out).length === 0) return null;
    return /** @type {SpawnUsage} */ (/** @type {unknown} */ (out));
}

/**
 * @typedef {{ kind: 'none' }
 *   | { kind: 'unchanged' }
 *   | { kind: 'replace', ref: SpawnUsage, last: SpawnUsage|null, snapshot: SpawnUsage|null }
 *   | { kind: 'new', ref: SpawnUsage, snapshot: SpawnUsage|null, pending: { last: SpawnUsage|null, live: SpawnUsage|null } | null }} UnbankLiveClass
 */

/**
 * Classifies an un-banked session's live usage against its un-bank baseline:
 * an unchanged baseline object is suppressed, the same object mutated in place
 * replaces its last banked contribution, and a new object is a new turn (with a
 * pending replacement when the previous baseline object mutated in place).
 * @param {{ session: SpawnSession, live: SpawnUsage|null|undefined }} arg0
 * @returns {UnbankLiveClass}
 */
function classifyUnbankLive({ session, live }) {
    if (!live || typeof live !== 'object') return { kind: 'none' };
    const baseline = UNBANK_BASELINE_BY_SESSION.get(session);
    const liveSnapshot = sumSpawnUsage([live]);
    if (baseline && baseline.ref === live) {
        if (sameUsageSnapshot({ left: baseline.snapshot, right: liveSnapshot })) return { kind: 'unchanged' };
        return { kind: 'replace', ref: live, last: baseline.snapshot, snapshot: liveSnapshot };
    }
    let pending = null;
    if (baseline && baseline.ref && typeof baseline.ref === 'object') {
        const baselineNow = sumSpawnUsage([baseline.ref]);
        if (!sameUsageSnapshot({ left: baseline.snapshot, right: baselineNow })) {
            pending = { last: baseline.snapshot, live: baselineNow };
        }
    }
    return { kind: 'new', ref: live, snapshot: liveSnapshot, pending };
}

/**
 * Applies replacement deltas to one session's banked usage for a read-only getter.
 * @param {{ session: SpawnSession, bankedUsage: SpawnUsage|null, deltas: Array<{last: SpawnUsage|null, live: SpawnUsage|null}> }} arg0
 * @returns {SpawnUsage|null}
 */
function adjustSessionBankedUsage({ session, bankedUsage, deltas }) {
    const estimatedCount = BANKED_ESTIMATED_COUNT_BY_SESSION.get(session)
        ?? (bankedUsage?.estimated === true ? 1 : 0);
    return adjustBankedUsage({ base: bankedUsage, deltas, estimatedCount });
}

/**
 * Replaces one banked contribution in the record aggregate and per-session map,
 * updating estimated counts. Used for in-place mutations of a banked turn.
 * @param {{ record: SpawnRecord, bySession: Map<SpawnSession, SpawnUsage|null>, session: SpawnSession, last: SpawnUsage|null, live: SpawnUsage|null }} arg0
 * @returns {void}
 */
function replaceBankedContribution({ record, bySession, session, last, live }) {
    /** @type {Array<{ last: SpawnUsage|null, live: SpawnUsage|null }>} */
    const deltas = [{ last, live }];
    const lastEstimated = usageIsEstimated({ usage: last }) ? 1 : 0;
    const liveEstimated = usageIsEstimated({ usage: live }) ? 1 : 0;

    const recordCount = BANKED_ESTIMATED_COUNT_BY_RECORD.get(record)
        ?? (record.banked?.estimated === true ? 1 : 0);
    record.banked = adjustBankedUsage({ base: record.banked ?? null, deltas, estimatedCount: recordCount });
    BANKED_ESTIMATED_COUNT_BY_RECORD.set(record, Math.max(0, recordCount - lastEstimated + liveEstimated));

    const sessionBase = bySession.get(session) ?? null;
    const sessionCount = BANKED_ESTIMATED_COUNT_BY_SESSION.get(session)
        ?? (sessionBase?.estimated === true ? 1 : 0);
    const sessionAdjusted = adjustBankedUsage({ base: sessionBase, deltas, estimatedCount: sessionCount });
    if (sessionAdjusted) bySession.set(session, sessionAdjusted);
    else bySession.delete(session);
    BANKED_ESTIMATED_COUNT_BY_SESSION.set(session, Math.max(0, sessionCount - lastEstimated + liveEstimated));
}

/**
 * Banked per-session usage with a post-banking live mutation applied.
 * @param {{ session: SpawnSession, bankedUsage: SpawnUsage|null }} arg0
 * @returns {SpawnUsage|null}
 */
function effectiveBankedSessionUsage({ session, bankedUsage }) {
    if (!BANKED_RAW_USAGE_BY_SESSION.has(session)) return bankedUsage;
    const live = session._lastRunUsage;
    if (!live || typeof live !== 'object') return bankedUsage;
    const last = BANKED_RAW_USAGE_BY_SESSION.get(session) ?? null;
    const liveSnapshot = sumSpawnUsage([live]);
    if (sameUsageSnapshot({ left: last, right: liveSnapshot })) return bankedUsage;
    const estimatedCount = BANKED_ESTIMATED_COUNT_BY_SESSION.get(session)
        ?? (bankedUsage?.estimated === true ? 1 : 0);
    return adjustBankedUsage({ base: bankedUsage, deltas: [{ last, live: liveSnapshot }], estimatedCount });
}

/**
 * Per-session spend for every attempt session a spawn ran. Banked turns stay
 * credited to the session that spent them; a live session adds its current
 * turn. The aggregate `record.usage` is left unchanged.
 * @param {{record: SpawnRecord}} arg0
 * @returns {Map<string, SpawnUsage|null>}
 */
export function spawnUsageBySession({ record }) {
    /** @type {Map<string, SpawnUsage|null>} */
    const out = new Map();
    const banked = BANKED_USAGE_BY_SESSION.get(record) ?? new Map();
    const bankedSessions = record.bankedSessions ?? new Set();
    /** @type {Set<SpawnSession>} */
    const seen = new Set();
    for (const session of [...(record.sessions ?? []), record.session]) {
        if (!session || seen.has(session)) continue;
        seen.add(session);
        const sessionId = sessionIdOf(session);
        if (sessionId === null) continue;
        /** @type {Array<SpawnUsage|null>} */
        const parts = [];
        const rawBanked = banked.get(session) ?? null;
        if (bankedSessions.has(session)) {
            const bankedUsage = effectiveBankedSessionUsage({ session, bankedUsage: rawBanked });
            if (bankedUsage) parts.push(bankedUsage);
        } else {
            const classified = classifyUnbankLive({ session, live: session._lastRunUsage });
            if (classified.kind === 'replace') {
                const adjusted = adjustSessionBankedUsage({
                    session,
                    bankedUsage: rawBanked,
                    deltas: [{ last: classified.last, live: classified.snapshot }],
                });
                if (adjusted) parts.push(adjusted);
            } else if (classified.kind === 'new') {
                let sessionBanked = rawBanked;
                if (classified.pending) {
                    sessionBanked = adjustSessionBankedUsage({
                        session,
                        bankedUsage: sessionBanked,
                        deltas: [classified.pending],
                    });
                }
                if (sessionBanked) parts.push(sessionBanked);
                if (classified.snapshot) parts.push(classified.snapshot);
            } else if (rawBanked) {
                parts.push(rawBanked);
            }
        }
        const usage = sumSpawnUsage(parts);
        const prior = out.get(sessionId) ?? null;
        out.set(sessionId, sumSpawnUsage([prior, usage]));
    }
    if (out.size === 0 && typeof record.sessionId === 'string' && record.sessionId !== '') {
        out.set(record.sessionId, record.usage ?? null);
    }
    return out;
}

/** @param {{record: SpawnRecord}} arg0 @returns {SpawnUsage|null} */
function settleUsage({ record }) {
    // Banked turns are closed; the rest are live (a hedged loser reports late, and
    // a continued session starts a new turn with fresh usage).
    const banked = record.bankedSessions ?? new Set();
    /** @type {Array<{ last: SpawnUsage|null, live: SpawnUsage|null }>} */
    const deltas = [];
    /** @type {SpawnUsage[]} */
    const liveParts = [];
    // The active session is normally also listed in `sessions`; count it once
    // so reading usage before `finishSpawn` does not double the winner.
    const seen = new Set();
    for (const session of [...(record.sessions ?? []), record.session]) {
        if (!session || seen.has(session)) continue;
        seen.add(session);
        if (banked.has(session)) {
            const live = session._lastRunUsage;
            if (!live || typeof live !== 'object' || !BANKED_RAW_USAGE_BY_SESSION.has(session)) continue;
            const last = BANKED_RAW_USAGE_BY_SESSION.get(session) ?? null;
            const liveSnapshot = sumSpawnUsage([live]);
            if (!sameUsageSnapshot({ left: last, right: liveSnapshot })) deltas.push({ last, live: liveSnapshot });
            continue;
        }
        const classified = classifyUnbankLive({ session, live: session._lastRunUsage });
        if (classified.kind === 'replace') {
            deltas.push({ last: classified.last, live: classified.snapshot });
        } else if (classified.kind === 'new') {
            if (classified.pending) deltas.push(classified.pending);
            if (classified.snapshot) liveParts.push(classified.snapshot);
        }
    }
    /** @type {Array<SpawnUsage|null>} */
    const parts = [];
    if (record.banked || deltas.length > 0) {
        const estimatedCount = BANKED_ESTIMATED_COUNT_BY_RECORD.get(record)
            ?? (record.banked?.estimated === true ? 1 : 0);
        const effectiveBanked = deltas.length > 0
            ? adjustBankedUsage({ base: record.banked ?? null, deltas, estimatedCount })
            : record.banked;
        if (effectiveBanked) parts.push(effectiveBanked);
    }
    parts.push(...liveParts);
    return sumSpawnUsage(parts);
}

/** @param {{record: SpawnRecord}} arg0 */
function bankCurrentTurn({ record }) {
    const banked = record.bankedSessions ?? new Set();
    const bySession = BANKED_USAGE_BY_SESSION.get(record) ?? new Map();
    for (const session of record.sessions ?? []) {
        if (!session || banked.has(session)) continue;
        const classified = classifyUnbankLive({ session, live: session._lastRunUsage });
        if (classified.kind === 'none' || classified.kind === 'unchanged') continue;
        if (classified.kind === 'replace') {
            replaceBankedContribution({ record, bySession, session, last: classified.last, live: classified.snapshot });
            banked.add(session);
            BANKED_RAW_USAGE_BY_SESSION.set(session, classified.snapshot);
            BANKED_LIVE_REF_BY_SESSION.set(session, classified.ref);
            UNBANK_BASELINE_BY_SESSION.set(session, { ref: classified.ref, snapshot: classified.snapshot });
            continue;
        }
        if (classified.pending) {
            replaceBankedContribution({
                record,
                bySession,
                session,
                last: classified.pending.last,
                live: classified.pending.live,
            });
        }
        const rawSnapshot = classified.snapshot;
        record.banked = sumSpawnUsage([record.banked, classified.ref]);
        const sessionUsage = sumSpawnUsage([bySession.get(session) ?? null, classified.ref]);
        if (sessionUsage) bySession.set(session, sessionUsage);
        banked.add(session);
        BANKED_RAW_USAGE_BY_SESSION.set(session, rawSnapshot);
        BANKED_LIVE_REF_BY_SESSION.set(session, classified.ref);
        UNBANK_BASELINE_BY_SESSION.delete(session);
        if (usageIsEstimated({ usage: rawSnapshot })) {
            BANKED_ESTIMATED_COUNT_BY_SESSION.set(session, (BANKED_ESTIMATED_COUNT_BY_SESSION.get(session) ?? 0) + 1);
            BANKED_ESTIMATED_COUNT_BY_RECORD.set(record, (BANKED_ESTIMATED_COUNT_BY_RECORD.get(record) ?? 0) + 1);
        }
    }
    BANKED_USAGE_BY_SESSION.set(record, bySession);
    record.bankedSessions = banked;
}

/**
 * Folds a post-completion live `_lastRunUsage` change into the banked totals,
 * per-session usage and raw snapshot before `continueSpawn` un-banks the session
 * and the next turn replaces `_lastRunUsage`. Unchanged live usage is a fold
 * no-op, but still records the un-bank baseline so a failed next turn cannot
 * count or bank the old usage twice.
 * @param {{ record: SpawnRecord|null|undefined, session: SpawnSession|null|undefined }} arg0
 * @returns {void}
 */
export function foldBankedUsageBeforeUnbank({ record, session }) {
    if (!record || !session) return;
    const bankedSessions = record.bankedSessions ?? new Set();
    if (!bankedSessions.has(session) || !BANKED_RAW_USAGE_BY_SESSION.has(session)) return;
    const live = session._lastRunUsage;
    if (!live || typeof live !== 'object') {
        const lastRef = BANKED_LIVE_REF_BY_SESSION.get(session);
        if (lastRef && typeof lastRef === 'object') {
            UNBANK_BASELINE_BY_SESSION.set(session, {
                ref: lastRef,
                snapshot: BANKED_RAW_USAGE_BY_SESSION.get(session) ?? null,
            });
        } else {
            UNBANK_BASELINE_BY_SESSION.delete(session);
        }
        return;
    }
    const last = BANKED_RAW_USAGE_BY_SESSION.get(session) ?? null;
    const liveSnapshot = sumSpawnUsage([live]);
    if (!sameUsageSnapshot({ left: last, right: liveSnapshot })) {
        const bySession = BANKED_USAGE_BY_SESSION.get(record) ?? new Map();
        replaceBankedContribution({ record, bySession, session, last, live: liveSnapshot });
        BANKED_USAGE_BY_SESSION.set(record, bySession);
        BANKED_RAW_USAGE_BY_SESSION.set(session, liveSnapshot);
    }
    BANKED_LIVE_REF_BY_SESSION.set(session, live);
    UNBANK_BASELINE_BY_SESSION.set(session, { ref: live, snapshot: liveSnapshot });
}

/**
 * Detaches every child session belonging to a spawn record from its pool lists.
 * @param {{record: SpawnRecord, preserveLink: boolean}} arg0
 * @returns {void}
 */
function detachRecordPools({ record, preserveLink }) {
    const seen = new Set();
    for (const session of [...(record.sessions ?? []), record.session]) {
        if (!session || seen.has(session)) continue;
        seen.add(session);
        detachSessionPool({ session, preserveLink });
    }
}

/**
 * Binds the active AbortController for a running spawn so `handle.stop()` and
 * `stopSpawn()` can cancel this child without aborting its parent.
 * @param {{record: SpawnRecord|null|undefined, controller: AbortController|null|undefined}} arg0
 * @returns {void}
 */
export function attachSpawnController({ record, controller }) {
    if (!record || !controller) return;
    SPAWN_CONTROLLERS.set(record, controller);
}

/**
 * Releases a spawn's AbortController once its turn settles.
 * @param {{record: SpawnRecord|null|undefined, controller?: AbortController|null}} arg0
 * @returns {void}
 */
export function detachSpawnController({ record, controller = null }) {
    if (!record) return;
    if (controller && SPAWN_CONTROLLERS.get(record) !== controller) return;
    SPAWN_CONTROLLERS.delete(record);
}

/**
 * Requests cancellation of one running spawn. Idempotent: returns `true` once
 * when the abort signal is delivered, `false` if already stopped or settled.
 * @param {{record: SpawnRecord|null|undefined, reason?: unknown}} arg0
 * @returns {boolean}
 */
export function stopSpawnRecord({ record, reason = undefined }) {
    if (!record || record.status !== 'running') return false;
    const controller = SPAWN_CONTROLLERS.get(record);
    if (!controller || controller.signal.aborted) return false;
    let abortReason;
    if (reason === undefined) {
        abortReason = new AbortedError({ message: `Spawn "${record.id}" stopped.` });
    } else if (isAbortError({ err: reason })) {
        abortReason = reason;
    } else if (reason instanceof Error) {
        abortReason = new AbortedError({ message: reason.message || `Spawn "${record.id}" stopped.`, options: { cause: reason } });
    } else {
        abortReason = new AbortedError({ message: String(reason) });
    }
    controller.abort(abortReason);
    return true;
}

/** @param {{record: SpawnRecord, result?: unknown, usage?: SpawnUsage|null}} arg0 */
export function finishSpawn({ record, result = null, usage = null }) {
    record.status = 'done';
    record.result = result;
    record.error = null;
    record._error = undefined;
    if (usage) record.attempts = [...(record.attempts ?? []), usage];
    // The record's session is the WINNING attempt, not the last one built: a
    // hedge builds both, and SP3 continues the winner.
    if (record.winner) record.session = record.winner;
    bankCurrentTurn({ record });
    record.usage = settleUsage({ record });
    record.finishedAt = new Date().toISOString();
    record.settles = (record.settles ?? 0) + 1;
    detachRecordPools({ record, preserveLink: true });
    return record;
}

/** @param {{record: SpawnRecord, error: unknown}} arg0 */
export function failSpawn({ record, error }) {
    record._error = error;
    record.status = isAbortError({ err: error }) ? 'aborted' : 'error';
    record.error = String((/** @type {any} */ (error))?.message ?? error);
    bankCurrentTurn({ record });
    record.usage = settleUsage({ record });
    record.finishedAt = new Date().toISOString();
    record.settles = (record.settles ?? 0) + 1;
    detachRecordPools({ record, preserveLink: true });
    return record;
}

/**
 * The deterministic thread id a durable child is stored under (D10). A host can
 * rebuild it from the spawn id to resume in another process.
 * @param {{id: string}} arg0
 * @returns {string}
 */
export function spawnThreadId({ id }) {
    return threadIdFor({ kind: 'spawn', id });
}

/**
 * The handle a caller (or the model) receives: the identity plus a way to wait.
 * `continueWith` is SP3; the field is absent until then rather than a stub that
 * silently does nothing.
 * @typedef {Object} SpawnHandle
 * @property {string} id
 * @property {string|null} parentId
 * @property {string[]} lineage
 * @property {string} agent
 * @property {string} origin - Who started the spawn: 'model', 'host', or a host label.
 * @property {string|null} model
 * @property {string|null} provider
 * @property {SpawnStatus} status
 * @property {unknown} result
 * @property {string|null} error
 * @property {SpawnUsage|null} usage
 * @property {Map<string, SpawnUsage|null>} usageBySession
 * @property {string} createdAt
 * @property {string|null} finishedAt
 * @property {number} settles
 * @property {string|null} threadId
 * @property {string|null} checkpointError
 * @property {SpawnSession|null} session
 * @property {() => Promise<unknown>} wait
 * @property {(reason?: unknown) => boolean} stop
 * @property {(arg0?: string|{prompt?: string, signal?: AbortSignal, origin?: string}) => Promise<Object>} continueWith
 */

/**
 * The handle a caller (or the model) receives: the identity plus a way to wait.
 * `continueWith` is SP3; the field is absent until then rather than a stub that
 * silently does nothing.
 * @param {{record: SpawnRecord, wait?: (() => Promise<unknown>)|null}} arg0
 * @returns {SpawnHandle}
 */
export function spawnHandle({ record, wait = null }) {
    /** @type {SpawnHandle} */
    const handle = {
        id: record.id,
        parentId: record.parentId,
        lineage: [...record.lineage, record.id],
        agent: record.agent,
        origin: record.origin,
        model: record.model,
        provider: record.provider,
        get status() { return record.status; },
        get result() { return record.result; },
        get error() { return record.error; },
        get usage() { return record.usage; },
        get usageBySession() { return record.usageBySession ?? new Map(); },
        get createdAt() { return record.createdAt; },
        get finishedAt() { return record.finishedAt; },
        get settles() { return record.settles ?? 0; },
        get threadId() { return record.threadId ?? null; },
        get checkpointError() { return record.checkpointError ?? null; },
        get session() { return record.session; },
        wait: wait ?? (async () => {
            const res = record.promise ? await record.promise : record.result;
            if (record._error !== undefined) throw record._error;
            return res;
        }),
        stop: (reason) => stopSpawnRecord({ record, reason }),
        /** @param {string|{prompt?: string, signal?: any, origin?: string}} [arg0] */
        continueWith: (arg0 = {}) => {
            if (!CONTINUE_IMPL) throw new Error('spawn continuation is not wired');
            // Parity §3.2 documents the string form; both are accepted.
            const { prompt = '', signal = undefined, origin = undefined } = typeof arg0 === 'string' ? { prompt: arg0 } : (arg0 ?? {});
            return CONTINUE_IMPL({ record, prompt: String(prompt), signal, origin });
        },
    };
    return handle;
}

/**
 * Lists the spawns of a client, newest first.
 * @param {{client?: Object|null, status?: string, parentId?: string}} [arg0]
 * @returns {Array<SpawnHandle>}
 */
export function listSpawns({ client = null, status = undefined, parentId = undefined } = {}) {
    const registry = getSpawnRegistry({ client });
    return [...registry.spawns.values()]
        .filter((r) => (status === undefined || r.status === status))
        .filter((r) => (parentId === undefined || r.parentId === parentId))
        .map((r) => spawnHandle({ record: r }))
        .reverse();
}

/**
 * Resolves a spawn record by spawn id (`sub_...`) or background task id (`task_...`).
 * @param {{registry: SpawnRegistry, id: string}} arg0
 * @returns {SpawnRecord|null}
 */
export function findSpawnRecord({ registry, id }) {
    const key = String(id);
    const direct = registry.spawns.get(key);
    if (direct) return direct;
    return [...registry.spawns.values()].find((r) => r.taskId === key) ?? null;
}

/**
 * One spawn by spawn id or background task id.
 * @param {{client?: Object|null, id: string}} arg0
 * @returns {SpawnHandle|null}
 */
export function getSpawn({ client = null, id }) {
    const record = findSpawnRecord({ registry: getSpawnRegistry({ client }), id });
    return record ? spawnHandle({ record }) : null;
}

/**
 * Stops one running spawn by spawn id or background task id without aborting
 * its parent. Idempotent: returns `true` when cancellation was delivered,
 * `false` otherwise.
 * @param {{client?: Object|null, id: string, reason?: unknown}} [arg0]
 * @returns {boolean}
 */
export function stopSpawn({ client = null, id = '', reason = undefined } = /** @type {{client?: Object|null, id: string, reason?: unknown}} */ ({})) {
    if (!id) return false;
    const record = findSpawnRecord({ registry: getSpawnRegistry({ client }), id });
    return stopSpawnRecord({ record, reason });
}

// @ts-check
/**
 * @file Chat session runtime: checkpoint persistence, inbox enqueue/mutation, and run/stream execution.
 * @version 0.12.0
 */
import { isDeepStrictEqual } from 'node:util';
import { assertNotInFlight, runAgenticLoop } from './agentic-core.mjs';
import { acquireSessionInboxLease } from './chat-inbox.mjs';
import { ExecutionJournal, attachJournalSink, restoreJournalSibling } from './journal.mjs';
import { sdkWarn } from '../support/utils.mjs';
import { AgentContext } from './agent-context.mjs';
import { createUserMessage } from '../messaging/messages.mjs';
import {
    interleavePendingRows,
    claimInboxRows,
    claimInboxTurn,
    listInboxRows,
    cancelInboxRow,
    setInboxRowDelivery,
    normalizeDelivery,
    restoreInboxRows
} from './pending-inbox.mjs';
import { createPlanStageFollowUp, AGENT_PLAN, AGENT_EXECUTE } from './plan/component.mjs';
import { ERROR_CODES, REVIEW_STAGE_REMINDER } from '../core/constants/index.mjs';
import { LIMITS } from '../core/limit-config.mjs';
import { ConfigurationError, MerciError } from '../core/errors.mjs';
import { EVENTS, emitEvent, runWithRunContext } from '../core/events.mjs';
import { mergeDecisionGate } from './decision-usage.mjs';

/** @typedef {import('./chat-session-builder.mjs').ChatSessionBuilder} SessionBuilder */
/** @typedef {import('./agentic-core.mjs').LoopOptions} LoopOptions */
/** @typedef {LoopOptions & {__seedLoadedHistory?: boolean}} RuntimeLoopOptions */
/** @typedef {import('../messaging/unified-message.mjs').MessageRow} MessageRow */
/** @typedef {import('./chat-inbox.mjs').SessionInboxLeaseHandle} SessionInboxLeaseHandle */

/** @type {WeakMap<SessionBuilder, SessionInboxLeaseHandle>} */
const activeInboxLeases = new WeakMap();
/** @type {WeakSet<SessionBuilder>} */
const checkpointLoadedSessions = new WeakSet();

/**
 * Runs a store callback inside the session's active RunContext when present
 * so store lifecycle events inherit the active `runId` instead of `null`.
 * @template T
 * @param {{session: SessionBuilder, fn: () => T}} arg0
 * @returns {T}
 */
function withSessionRunContext({ session, fn }) {
    return session._sessionRunCtx
        ? runWithRunContext({ runContext: session._sessionRunCtx, fn })
        : fn();
}

/**
 * @param {{ session: SessionBuilder }} arg0
 * @returns {Record<string, unknown>}
 */
function sessionRecordMetadata({ session }) {
    const metadata = session._reaMetadata;
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {};
    return { ...metadata };
}

/**
 * A JSON-safe deep snapshot for metadata change detection.
 * @param {{ metadata: unknown }} arg0
 * @returns {unknown}
 */
function metadataSnapshot({ metadata }) {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {};
    try {
        return JSON.parse(JSON.stringify(metadata));
    } catch {
        return metadata;
    }
}

/**
 * @param {{ baseline: unknown, current: Record<string, unknown> }} arg0
 * @returns {boolean}
 */
function metadataMatchesBaseline({ baseline, current }) {
    return isDeepStrictEqual(baseline, metadataSnapshot({ metadata: current }));
}

/**
 * Safe outcome taxonomy for a SessionRecord (no raw messages, errors or secrets).
 * @param {{ session: SessionBuilder }} arg0
 * @returns {{ runId: string|null, status: string|null, stopReason: string|null, finishReason: string|null }}
 */
function buildSessionOutcome({ session }) {
    const rea = session._lastReaRun;
    const state = rea && typeof rea.state === 'object' && rea.state !== null
        ? /** @type {Record<string, unknown>} */ (rea.state)
        : null;
    return {
        runId: session._sessionRunCtx?.runId ?? null,
        status: typeof state?.status === 'string' ? state.status : null,
        stopReason: typeof state?.stopReason === 'string' ? state.stopReason : null,
        finishReason: typeof session._lastRunFinishReason === 'string' ? session._lastRunFinishReason : null
    };
}

/**
 * @param {{ session: SessionBuilder }} arg0
 * @returns {Promise<boolean>}
 */
async function isRunSessionLeaseHeld({ session }) {
    const service = session._sessionService;
    const lease = session._sessionLease;
    if (!service || !lease) return true;
    if (lease.borrowed === true) {
        const sessionId = typeof lease.sessionId === 'string' ? lease.sessionId : null;
        const leaseId = typeof lease.leaseId === 'string' ? lease.leaseId : null;
        if (!sessionId || !leaseId) return false;
        try {
            return (await service.verifyLease({ sessionId, leaseId, rootRunId: lease.rootRunId ?? null })) === true;
        } catch {
            return false;
        }
    }
    const handle = lease.handle;
    if (!handle) return false;
    if (typeof handle.isLost === 'function' && handle.isLost()) return false;
    if (typeof handle.check !== 'function') return false;
    try {
        return (await handle.check()) === true;
    } catch {
        return false;
    }
}

/**
 * @param {{ session: SessionBuilder }} arg0
 * @returns {Promise<void>}
 */
async function assertRunSessionLeaseHeld({ session }) {
    if (await isRunSessionLeaseHeld({ session })) return;
    const lease = session._sessionLease;
    throw new MerciError({
        message: `Session "${lease?.sessionId ?? session._sessionServiceId ?? session.sessionId ?? 'unknown'}" no longer holds its session lease; another run may own this session.`,
        options: { code: ERROR_CODES.CONCURRENT_RUN }
    });
}

/**
 * @param {{ session: SessionBuilder, sessionId: string|null, action: string, error: unknown }} arg0
 * @returns {void}
 */
function warnSessionRecordFailure({ session, sessionId, action, error }) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const message = `Session "${sessionId ?? 'unknown'}" ${action} failed: ${errorMessage}`;
    sdkWarn({ prefix: 'SESSION', args: [message] });
    emitEvent({
        emitter: session.eventEmitter ?? null,
        name: EVENTS.CLIENT.WARNING,
        payload: {
            code: 'SESSION_RECORD_UPDATE_FAILED',
            sessionId,
            error: errorMessage,
            message
        },
        runContext: session._sessionRunCtx ?? null
    });
}

/**
 * The structured summary returned by `getLastRun()`.
 * @typedef {Object} LastRunSummary
 * @property {string} text
 * @property {Array<Object>} messages
 * @property {Object|null} usage
 * @property {Array<unknown>} citations
 * @property {Array<unknown>} sources
 * @property {string|null} finishReason
 * @property {boolean} truncated
 * @property {'length'|'premature_end'|null} truncatedBy
 * @property {boolean} contentFiltered
 * @property {'max_iterations'|'empty'|'schema'|'filtered'|null} fallbackKind
 * @property {string|null} checkpointError
 */

/**
 * A checkpoint payload returned by `loadCheckpoint()`.
 * @typedef {Object} LoadedCheckpoint
 * @property {number} [schemaVersion]
 * @property {string|null} [provider]
 * @property {string|null} [protocol]
 * @property {Array<Object>} [messages]
 * @property {Object} [agentContext]
 * @property {Object} [journal]
 * @property {string} [sessionId]
 * @property {number} [revision]
 * @property {string} [updatedAt]
 */

/**
 * Whether a value is an async iterable — the shape of a streamed input.
 * @param {{ value: unknown }} arg0
 * @returns {boolean}
 */
export function isAsyncIterable({ value }) {
    return Boolean(value)
        && typeof value !== 'string'
        && (typeof value === 'object' || typeof value === 'function')
        && typeof (/** @type {{[Symbol.asyncIterator]?: unknown}} */ (value))[Symbol.asyncIterator] === 'function';
}

/**
 * Persists the current conversation row + AgentContext. No-op when no store is attached.
 * @param {{session: SessionBuilder, committedMessages?: Array<Object>|undefined}} arg0
 * @returns {Promise<SessionBuilder>}
 */
export async function saveSessionCheckpoint({ session, committedMessages }) {
    if (session._sessionStore && session._threadId) {
        const store = session._sessionStore;
        const threadId = session._threadId;
        // M-14 narrowing (REA-P7-01): delegate only when the service owns this
        // exact store, the session has a service id, and the service record's
        // thread matches this session's thread; otherwise keep direct writes.
        const service = session._sessionService;
        const serviceId = session._sessionServiceId;
        /** @type {{ service: import('./session-service.mjs').SessionService, sessionId: string }|null} */
        let delegate = null;
        if (service !== null
            && typeof service === 'object'
            && typeof serviceId === 'string'
            && serviceId.trim() !== ''
            && typeof service.updateCheckpoint === 'function'
            && typeof service.usesSessionStore === 'function'
            && typeof service.get === 'function'
            && service.usesSessionStore({ store }) === true
        ) {
            try {
                const serviceRecord = await service.get({ sessionId: serviceId });
                if (serviceRecord !== null && serviceRecord !== undefined && serviceRecord.threadId === threadId) {
                    delegate = { service, sessionId: serviceId };
                }
            } catch {
                // Missing/inconsistent service state: preserve direct store writes.
            }
        }
        // A turn that failed before its first transcript snapshot has no rows
        // to write. Saving the empty list would CLOBBER the good checkpoint
        // (a failed continuation used to erase the previous turns); keep the
        // stored conversation instead.
        const messagesGetter = /** @type {{getMessages?: () => Array<Object>}} */ (/** @type {unknown} */ (session)).getMessages;
        /** @type {Array<Object>} */
        let messages = Array.isArray(committedMessages)
            ? committedMessages
            : (session._lastStepMessages ?? (typeof messagesGetter === 'function' ? messagesGetter.call(session) : undefined) ?? []);
        const clientProtocol = /** @type {{protocol?: string|null}|null|undefined} */ (session.client)?.protocol ?? null;
        const protocol = session.protocol ?? clientProtocol ?? null;
        /** @type {string|null|void} */
        let path = null;

        if (typeof store.update === 'function') {
            const expectedRevision = session._checkpointRevision;
            /** @type {{expected: number|string|null|undefined, actual: number|string|null}|null} */
            let conflict = null;
            const updateStore = store.update.bind(store);
            /**
             * @param {{ current: import('./sessions.mjs').SessionCheckpoint|null }} arg0
             * @returns {Record<string, unknown>}
             */
            const updater = ({ current }) => {
                const currentRecord = /** @type {LoadedCheckpoint|null} */ (current ?? null);
                const actualRev = currentRecord ? (currentRecord.revision ?? currentRecord.updatedAt ?? 0) : null;
                const conflicted = expectedRevision !== undefined && actualRev !== null && actualRev !== expectedRevision;
                let nextMessages = Array.isArray(messages) && messages.length > 0
                    ? messages
                    : (Array.isArray(currentRecord?.messages) && currentRecord.messages.length > 0 ? currentRecord.messages : []);
                /** @type {Object|undefined} */
                let nextJournal = session._journal ? session._journal.toJSON() : undefined;

                if (conflicted) {
                    conflict = { expected: expectedRevision, actual: actualRev };
                    if (Array.isArray(currentRecord?.messages)) nextMessages = currentRecord.messages;
                    if (currentRecord?.journal) {
                        const merged = ExecutionJournal.fromJSON(currentRecord.journal);
                        if (session._journal) merged.merge({ other: session._journal });
                        nextJournal = merged.toJSON();
                    }
                } else if (!nextJournal && currentRecord?.journal) {
                    nextJournal = currentRecord.journal;
                }

                return {
                    schemaVersion: 1,
                    provider: conflicted && currentRecord && currentRecord.provider !== undefined ? currentRecord.provider : (session.provider ?? null),
                    protocol: conflicted && currentRecord && currentRecord.protocol !== undefined ? currentRecord.protocol : protocol,
                    messages: nextMessages,
                    agentContext: conflicted && currentRecord && currentRecord.agentContext !== undefined ? currentRecord.agentContext : session._agentContext,
                    sessionId: conflicted && currentRecord && currentRecord.sessionId !== undefined ? currentRecord.sessionId : (session.sessionId ?? session._sessionRunCtx?.runId),
                    ...(nextJournal ? { journal: nextJournal } : {}),
                };
            };
            const updated = await withSessionRunContext({
                session,
                fn: () => (delegate
                    ? /** @type {Promise<{file: string, payload: import('./sessions.mjs').SessionCheckpoint}>} */ (
                        delegate.service.updateCheckpoint({ sessionId: delegate.sessionId, updater })
                    )
                    : updateStore({ threadId, updater })),
            });
            session._checkpointRevision = updated.payload?.revision ?? updated.payload?.updatedAt ?? session._checkpointRevision;
            path = updated.file;
            if (conflict !== null) {
                const { expected, actual } = /** @type {{expected: number|string|null|undefined, actual: number|string|null}} */ (conflict);
                const message = `Concurrent checkpoint write detected for thread "${threadId}" (expected revision ${String(expected)}, found ${String(actual)}); preserved the newer transcript and merged execution journals.`;
                sdkWarn({ prefix: 'CHAT-SESSION', args: [message] });
                emitEvent({
                    emitter: session.eventEmitter ?? null,
                    name: EVENTS.CLIENT.WARNING,
                    payload: {
                        code: 'CHECKPOINT_CONCURRENT_WRITE',
                        threadId,
                        expectedRevision: expected,
                        actualRevision: actual,
                        message,
                    },
                    runContext: session._sessionRunCtx ?? null,
                });
            }
        } else {
            if ((!Array.isArray(messages) || messages.length === 0) && typeof store.load === 'function') {
                // A third-party store may implement `load` synchronously, hence the
                // Promise.resolve. A failed read (EACCES, a broken store) propagates:
                // treating it as "nothing stored" would save the empty list over the
                // good checkpoint. A missing thread already loads as null.
                const existing = await withSessionRunContext({ session, fn: () => Promise.resolve(store.load(threadId)) });
                if (Array.isArray(existing?.messages) && existing.messages.length > 0) messages = existing.messages;
            }
            /** @type {Record<string, unknown>} */
            const data = {
                schemaVersion: 1,
                provider: session.provider ?? null,
                protocol,
                messages,
                agentContext: session._agentContext,
                sessionId: session.sessionId ?? session._sessionRunCtx?.runId,
                ...(session._journal ? { journal: session._journal.toJSON() } : {}),
            };
            path = await withSessionRunContext({
                session,
                fn: () => (delegate && typeof delegate.service.saveCheckpoint === 'function'
                    ? /** @type {Promise<string|null|void>} */ (
                        delegate.service.saveCheckpoint({ sessionId: delegate.sessionId, data })
                    )
                    : store.save({ threadId, data })),
            });
        }
        session._lastRunCheckpointError = null;
        session._sessionRunCtx?.emit({ emitter: session.eventEmitter, name: EVENTS.SESSION.CHECKPOINT_SAVED, payload: {
            threadId,
            ...(path ? { path } : {})
        } });
    }
    return session;
}

/**
 * Branches the current thread by copying the stored checkpoint under a new thread id.
 * @param {{session: SessionBuilder, newThreadId: string, overwrite?: boolean}} arg0
 * @returns {Promise<Object|null>}
 */
export async function forkSessionCheckpoint({ session, newThreadId, overwrite = false }) {
    if (!session._sessionStore || !session._threadId) return null;
    if (typeof session._sessionStore.fork !== 'function') {
        throw new ConfigurationError({ message: 'The configured session store does not support forking.', options: { option: 'withSessionStore' } });
    }
    const forkStore = session._sessionStore.fork.bind(session._sessionStore);
    const threadId = session._threadId;
    return await withSessionRunContext({ session, fn: () => forkStore({ threadId, newThreadId, overwrite }) });
}

/**
 * Loads the checkpoint and restores messages, AgentContext, journal, and sessionId onto the session.
 * @param {{session: SessionBuilder}} arg0
 * @returns {Promise<LoadedCheckpoint|null>}
 */
export async function loadSessionCheckpoint({ session }) {
    if (!session._sessionStore || !session._threadId) return null;
    const store = session._sessionStore;
    const threadId = session._threadId;
    const saved = /** @type {LoadedCheckpoint|null} */ (await withSessionRunContext({ session, fn: () => store.load(threadId) }));
    if (!saved) return null;
    session._checkpointRevision = saved.revision ?? saved.updatedAt ?? 0;
    if (typeof saved.provider === 'string' && saved.provider && typeof session.provider === 'string' && session.provider && saved.provider !== session.provider) {
        const message = `Checkpoint for thread "${session._threadId}" was saved by provider "${saved.provider}", but is being loaded by "${session.provider}". Wire-format rows may need normalization.`;
        sdkWarn({ prefix: 'CHAT-SESSION', args: [message] });
        const payload = {
            code: 'CHECKPOINT_PROVIDER_MISMATCH',
            threadId: session._threadId,
            savedProvider: saved.provider,
            currentProvider: session.provider,
            message
        };
        if (session._sessionRunCtx) {
            session._sessionRunCtx.emit({ emitter: session.eventEmitter, name: EVENTS.CLIENT.WARNING, payload });
        } else {
            session.eventEmitter?.emit(EVENTS.CLIENT.WARNING, payload);
        }
    }
    if (Array.isArray(saved.messages)) {
        session._lastStepMessages = /** @type {Array<import('./chat-session.mjs').ChatRow>} */ (saved.messages);
        if (saved.messages.length > 0) checkpointLoadedSessions.add(session);
        else checkpointLoadedSessions.delete(session);
    } else {
        checkpointLoadedSessions.delete(session);
    }
    if (saved.agentContext) session._agentContext = AgentContext.fromJSON(saved.agentContext);
    if (saved.journal) {
        session._journal = ExecutionJournal.fromJSON(saved.journal);
    }
    if (saved.sessionId) {
        session._explicitSessionId = saved.sessionId;
        try {
            session.sessionId = saved.sessionId;
        } catch {   }
    }
    session._sessionRunCtx?.emit({ emitter: session.eventEmitter, name: EVENTS.SESSION.CHECKPOINT_LOADED, payload: {
        threadId: session._threadId,
        messageCount: Array.isArray(saved.messages) ? saved.messages.length : 0
    } });
    return saved;
}

/**
 * Enqueues a user message or row onto the session's pending inbox.
 * @param {{session: SessionBuilder, input: string|Object, delivery?: 'steer'|'queue'}} arg0
 * @returns {Object|null}
 */
export function enqueueSessionInput({ session, input, delivery = 'steer' }) {
    const mode = normalizeDelivery({ delivery });
    /** @type {Record<string, unknown>|null} */
    let row = null;
    if (typeof input === 'string') {
        row = /** @type {Record<string, unknown>} */ (createUserMessage({ provider: /** @type {string} */ (session.provider), content: input }));
    } else if (input && typeof input === 'object') {
        row = /** @type {Record<string, unknown>} */ (input);
    }
    if (!row) return null;
    row.delivery = mode;
    if (!Array.isArray(session._pendingInputRows)) session._pendingInputRows = [];
    if (!session._pendingInputRows.includes(row)) {
        session._pendingInputRows.push(row);
        session._emitInboxEvent({ name: EVENTS.SESSION.INPUT_ENQUEUED, payload: { inboxId: row.merciId ?? null, delivery: mode } });
        // A send into an idle session that has never run still belongs in the
        // durable queue: load first, which merges and then writes.
        if (session._inboxStore && session._inboxLoaded !== true) {
            void session.loadInbox().catch((/** @type {unknown} */ err) => {
                const errMsg = err instanceof Error ? err.message : String(err);
                const message = `Inbox load failed: ${errMsg}`;
                sdkWarn({ prefix: 'INBOX', args: [message] });
                session._emitInboxEvent({
                    name: EVENTS.CLIENT.WARNING,
                    payload: {
                        code: 'INBOX_LOAD_FAILED',
                        threadId: session._inboxKey?.() ?? null,
                        error: errMsg,
                        message,
                    },
                });
            });
        }
        session._scheduleInboxPersist();
    }
    return row;
}

/**
 * Withdraws a pending message from the session inbox before a turn claims it.
 * @param {{session: SessionBuilder, input: Object|string}} arg0
 * @returns {Object|null}
 */
export function cancelSessionInput({ session, input }) {
    const removed = cancelInboxRow({ session, input });
    if (removed) {
        session._emitInboxEvent({ name: EVENTS.SESSION.INPUT_CANCELLED, payload: { inboxId: removed.merciId ?? null } });
        session._scheduleInboxPersist();
    }
    return removed;
}

/**
 * Switches a pending inbox message between `steer` and `queue`.
 * @param {{session: SessionBuilder, input: Object|string, delivery: 'steer'|'queue'}} arg0
 * @returns {Object|null}
 */
export function setSessionInputDelivery({ session, input, delivery }) {
    const row = setInboxRowDelivery({ session, input, delivery });
    if (row) {
        const record = /** @type {Record<string, unknown>} */ (row);
        session._emitInboxEvent({ name: EVENTS.SESSION.INPUT_DELIVERY_CHANGED, payload: { inboxId: record.merciId ?? null, delivery: record.delivery ?? null } });
        session._scheduleInboxPersist();
    }
    return row;
}

/**
 * Emits the warning event when the run's inbox-turn budget is exhausted.
 * @param {{session: SessionBuilder, pending: number}} arg0
 * @returns {void}
 */
export function warnSessionInboxExhausted({ session, pending }) {
    session._emitInboxEvent({ name: EVENTS.CLIENT.WARNING, payload: {
        code: 'INBOX_TURNS_EXHAUSTED',
        message: `The run's inbox-turn cap (${LIMITS.max_inbox_turns}) is spent; ${pending} submitted message(s) stay pending on the session inbox.`
    } });
}

/**
 * Returns the structured summary of the last attempted run on the session.
 * @param {{session: SessionBuilder}} arg0
 * @returns {LastRunSummary}
 */
export function getSessionLastRun({ session }) {
    return {
        text: typeof session._lastRunText === 'string' ? session._lastRunText : '',
        messages: Array.isArray(session._lastStepMessages) ? [...session._lastStepMessages] : [],
        usage: session._lastRunUsage ?? null,
        citations: Array.isArray(session._lastRunCitations) ? [...session._lastRunCitations] : [],
        sources: Array.isArray(session._lastRunSources) ? [...session._lastRunSources] : [],
        finishReason: typeof session._lastRunFinishReason === 'string' ? session._lastRunFinishReason : null,
        truncated: session._lastRunTruncated === true,
        truncatedBy: session._lastRunTruncatedBy ?? null,
        contentFiltered: session._lastRunContentFiltered === true,
        fallbackKind: typeof session._lastRunFallbackKind === 'string' ? session._lastRunFallbackKind : null,
        checkpointError: typeof session._lastRunCheckpointError === 'string' ? session._lastRunCheckpointError : null
    };
}

/**
 * Builds the `onClaim` callback that emits `INPUT_DELIVERED` for claimed inbox rows.
 * @param {{session: SessionBuilder}} arg0
 * @returns {(row: MessageRow) => void}
 */
function createOnClaim({ session }) {
    return (row) => {
        const record = /** @type {Record<string, unknown>} */ (row);
        session._emitInboxEvent({
            name: EVENTS.SESSION.INPUT_DELIVERED,
            payload: { inboxId: record?.merciId ?? null, delivery: record?.delivery ?? null }
        });
    };
}

/**
 * Runs the session for a prompt, message list, or streamed async iterable,
 * draining durable/in-memory inbox rows across turns.
 * @param {{session: SessionBuilder, initialInput: string|Array<Object>|AsyncIterable<string|Object>, options?: LoopOptions}} arg0
 * @returns {Promise<string>}
 */
export async function runSession({ session, initialInput, options = {} }) {
    assertNotInFlight({
        flag: session._runInFlight,
        label: 'This session already has a run in flight; concurrent runs on one session are not supported.'
    });
    const token = Symbol('session-run');
    session._runInFlight = true;
    session._runToken = token;
    /** @type {SessionInboxLeaseHandle|null} */
    let leaseHandle = null;
    /** @type {Awaited<ReturnType<import('./session-service.mjs').SessionService['ensureSession']>>|null} */
    let serviceRecord = null;
    /** @type {unknown} */
    let metadataBaseline = null;
    /** @type {Awaited<ReturnType<import('./session-service.mjs').SessionService['acquireLease']>>|null} */
    let ownedSessionLease = null;
    /** @type {{ sessionId: string, leaseId: string, rootRunId: string, ownerRunId: string, owner: string, borrowed: false, handle: Awaited<ReturnType<import('./session-service.mjs').SessionService['acquireLease']>> }|null} */
    let ownedSessionLeaseToken = null;
    try {
        // A registry-attached workspace binds asynchronously; surface a bind
        // rejection before any lease, inbox, or engine work. Never cleared here:
        // a retry needs a new `withWorkspace()` binding.
        if (session._workspaceBinding) await session._workspaceBinding;
        const service = session._sessionService;
        if (service) {
            const borrowedLease = session._sessionLease;
            if (borrowedLease?.borrowed === true) {
                session._sessionServiceId = typeof borrowedLease.sessionId === 'string' ? borrowedLease.sessionId : null;
                await assertRunSessionLeaseHeld({ session });
            } else {
                serviceRecord = await service.ensureSession({
                    sessionId: session.sessionId ?? session._explicitSessionId ?? null,
                    threadId: session._threadId ?? null,
                    metadata: sessionRecordMetadata({ session })
                });
                metadataBaseline = metadataSnapshot({ metadata: sessionRecordMetadata({ session }) });
                session._sessionServiceId = serviceRecord.id;
                const acquired = await service.acquireLease({
                    sessionId: serviceRecord.id,
                    rootRunId: session._sessionRunCtx?.runId ?? null
                });
                if (!acquired.acquired) {
                    throw new MerciError({
                        message: `Session "${serviceRecord.id}" already holds an active lease; concurrent runs on one session are not supported.`,
                        options: { code: ERROR_CODES.CONCURRENT_RUN }
                    });
                }
                ownedSessionLease = acquired;
                ownedSessionLeaseToken = {
                    sessionId: serviceRecord.id,
                    leaseId: acquired.leaseId,
                    rootRunId: acquired.rootRunId,
                    ownerRunId: acquired.rootRunId,
                    owner: acquired.owner,
                    borrowed: false,
                    handle: acquired
                };
                session._sessionLease = ownedSessionLeaseToken;
            }
        }
        leaseHandle = await acquireSessionInboxLease({ session });
        if (leaseHandle && !leaseHandle.acquired) {
            throw new MerciError({
                message: `Thread "${leaseHandle.key}" already holds an active inbox lease; concurrent runs on one thread are not supported.`,
                options: { code: ERROR_CODES.CONCURRENT_RUN }
            });
        }
        if (leaseHandle) activeInboxLeases.set(session, leaseHandle);
        // The durable queue is loaded before the first turn of this process; a
        // no-op without `withInboxStore()`.
        await session.loadInbox();
        const hasLoadedCheckpoint = checkpointLoadedSessions.delete(session);
        // A streamed input is an async iterable: each chunk is one user turn and
        // the conversation accumulates, so the caller can feed the agent while it
        // is already working. Each chunk drains the inbox (`_runStreamed`).
        if (isAsyncIterable({ value: initialInput })) {
            /** @type {RuntimeLoopOptions} */
            const streamedOptions = {
                ...options,
                __runToken: token,
                __seedLoadedHistory: hasLoadedCheckpoint && options.resume !== false
            };
            return await session._runStreamed({
                input: /** @type {AsyncIterable<string|Object>} */ (initialInput),
                options: streamedOptions
            });
        }
        const inboxBudget = { left: Number(options.maxInboxTurns ?? LIMITS.max_inbox_turns) };
        const opts = { ...options, __inboxBudget: inboxBudget, __runToken: token };
        const onClaim = createOnClaim({ session });
        const priorRows = !Array.isArray(initialInput)
            && hasLoadedCheckpoint
            && options.resume !== false
            && Array.isArray(session._lastStepMessages)
            && session._lastStepMessages.length > 0
            ? /** @type {Array<MessageRow>} */ (session._lastStepMessages)
            : null;
        /** @type {Array<MessageRow>} */
        let input = Array.isArray(initialInput)
            ? /** @type {Array<MessageRow>} */ (initialInput)
            : [
                ...(priorRows ?? []),
                /** @type {MessageRow} */ (createUserMessage({ provider: /** @type {string} */ (session.provider), content: String(initialInput ?? '') }))
            ];
        /** @type {Array<Object>} rows a previous turn claimed for THIS one */
        let carried = [];
        while (true) {
            // Claim BEFORE the turn (`runStep`'s protocol): the loop must not see
            // a row twice, and a failed turn puts it back, so delivery is
            // at-least-once. Only rows that arrive DURING the turn are the loop's.
            // Pre-run `queue` rows stay pending for their own turns; slipped
            // iterations (`carried.length > 0`) never re-peek the inbox.
            const peeked = carried.length === 0
                ? listInboxRows({ session }).filter((row) => row?.delivery !== 'queue')
                : [];
            if (peeked.length > 0) claimInboxRows({ session, rows: peeked, onClaim });
            // `carried` is already interleaved into `input`; only the newcomers are.
            const turn = peeked.length > 0
                ? interleavePendingRows({ rows: input, pending: peeked })
                : input;
            const opening = { committed: false };
            /** @type {string} */
            let result;
            try {
                result = await session._runOnce({ initialInput: turn, options: { ...opts, __openingCommitted: opening } });
            } catch (err) {
                // Only re-queue opening rows when the first turn never committed;
                // if Turn 1 committed and Turn 2 failed inside the loop, the loop
                // already restored Turn 2's rows and flushing persists them.
                if (!opening.committed) {
                    restoreInboxRows({ session, rows: [...carried, ...peeked] });
                }
                if ((!leaseHandle || (await leaseHandle.check())) && await isRunSessionLeaseHeld({ session })) {
                    await session._flushInbox();
                }
                throw err;
            }
            // The turn committed: verify the lease is still held BEFORE flushing
            // so a displaced owner never overwrites the new owner's durable inbox.
            if (leaseHandle && !(await leaseHandle.check())) return result;
            await assertRunSessionLeaseHeld({ session });
            await session._flushInbox();
            // A message that landed after the loop's last turn boundary (during an
            // output guardrail or the checkpoint write) must not be stranded: the
            // run answers it before this promise resolves.
            const slipped = claimInboxTurn({ session, budget: inboxBudget, onClaim, onExhausted: ({ pending }) => session._warnInboxExhausted({ pending }) });
            if (slipped.length === 0) return result;
            carried = slipped;
            input = interleavePendingRows({
                rows: /** @type {Array<MessageRow>} */ (Array.isArray(session._lastStepMessages) ? session._lastStepMessages : turn),
                pending: slipped
            });
        }
    } finally {
        activeInboxLeases.delete(session);
        try {
            if (leaseHandle) {
                try {
                    await leaseHandle.release();
                } catch (err) {
                    warnSessionRecordFailure({ session, sessionId: serviceRecord?.id ?? null, action: 'inbox lease release', error: err });
                }
            }
        } finally {
            try {
                if (serviceRecord && ownedSessionLease && session._sessionService) {
                    try {
                        const currentMetadata = sessionRecordMetadata({ session });
                        const metadataChanged = !metadataMatchesBaseline({ baseline: metadataBaseline, current: currentMetadata });
                        const updateArgs = {
                            sessionId: serviceRecord.id,
                            leaseId: ownedSessionLease.leaseId,
                            patch: {
                                status: 'idle',
                                outcome: buildSessionOutcome({ session }),
                                ...(metadataChanged ? { metadata: currentMetadata } : {})
                            }
                        };
                        await session._sessionService.update(updateArgs);
                        if (metadataChanged) metadataBaseline = metadataSnapshot({ metadata: currentMetadata });
                    } catch (err) {
                        warnSessionRecordFailure({ session, sessionId: serviceRecord.id, action: 'record update', error: err });
                    }
                }
                if (ownedSessionLease) {
                    try {
                        await ownedSessionLease.release();
                    } catch (err) {
                        warnSessionRecordFailure({ session, sessionId: serviceRecord?.id ?? null, action: 'session lease release', error: err });
                    }
                }
                if (ownedSessionLeaseToken && session._sessionLease === ownedSessionLeaseToken) {
                    session._sessionLease = null;
                }
            } finally {
                if (session._runToken === token) {
                    session._runInFlight = false;
                    session._runToken = null;
                }
            }
        }
    }
}

/**
 * Runs the session once for a single (non-streamed) input, resetting per-run
 * outcome fields, attaching journal sinks, running `runAgenticLoop`, and
 * saving the checkpoint on completion or failure.
 * @param {{session: SessionBuilder, initialInput: string|Array<Object>, options?: LoopOptions}} arg0
 * @returns {Promise<string>}
 */
export async function runSessionOnce({ session, initialInput, options = {} }) {
    const ownsLock = !(options.__runToken && session._runToken === options.__runToken);
    /** @type {symbol|null} */
    let ownedToken = null;
    if (ownsLock) {
        assertNotInFlight({
            flag: session._runInFlight,
            label: 'This session already has a run in flight; concurrent runs on one session are not supported.'
        });
        ownedToken = Symbol('session-run-once');
        session._runInFlight = true;
        session._runToken = ownedToken;
        options = { ...options, __runToken: ownedToken };
    }
    try {
        // Direct `_runOnce` entry points cannot bypass the binding check.
        if (session._workspaceBinding) await session._workspaceBinding;
        const loadedPrior = ownsLock
            && checkpointLoadedSessions.delete(session)
            && options.resume !== false
            && !Array.isArray(initialInput)
            && Array.isArray(session._lastStepMessages)
            && session._lastStepMessages.length > 0
            ? [...session._lastStepMessages]
            : null;
        // Every field describes THIS attempt; a failed attempt leaves no stale
        // deliverable or metadata from the previous run. `step()` clears the
        // same state before its own turn.
        session._lastRunText = '';
        session._lastStepMessages = [];
        session._lastRunUsage = null;
        session._lastRunCitations = [];
        session._lastRunSources = [];
        session._lastRunFinishReason = null;
        session._lastRunTruncated = false;
        session._lastRunTruncatedBy = null;
        session._lastRunContentFiltered = false;
        session._lastRunFallbackKind = null;
        session._lastRunCheckpointError = null;
        session._lastReaRun = null;
        session._planHandoff = session._agent === AGENT_EXECUTE && session._agentPrev === AGENT_PLAN;
        if (session._planHandoff) session._agentPrev = null;
        session._planExitRequested = false;
        if (session._agent === AGENT_PLAN && typeof options.followUp !== 'function') {
            options = { ...options, followUp: createPlanStageFollowUp({ session: /** @type {import('./plan/component.mjs').PlanSession} */ (session) }) };
        }
        const messages = Array.isArray(initialInput)
            ? [...initialInput]
            : [
                ...(loadedPrior ?? []),
                createUserMessage({ provider: /** @type {string} */ (session.provider), content: initialInput })
            ];
        if (session._compaction && options.compaction === undefined) {
            options = { ...options, compaction: /** @type {LoopOptions['compaction']} */ (session._compaction) };
        }
        if (session._contract && options.contract === undefined) {
            options = { ...options, contract: session._contract };
        }
        const reaFromSession = {
            ...(session._reaTrajectoryStore ? { trajectoryStore: session._reaTrajectoryStore } : {}),
            ...(session._reaCompletionPolicy ? { completionPolicy: session._reaCompletionPolicy } : {}),
            ...(Array.isArray(session._reaVerifiers) ? { verifiers: session._reaVerifiers } : {})
        };
        const runRea = /** @type {Record<string, unknown>|undefined} */ (options.rea);
        if (Object.keys(reaFromSession).length > 0 || runRea !== undefined) {
            options = { ...options, rea: { ...reaFromSession, ...(runRea ?? {}) } };
        }
        const effectiveContract = /** @type {{review?: boolean}|null|undefined} */ (options.contract ?? null);
        if (effectiveContract?.review === true && typeof options.followUp !== 'function') {
            // One self-review turn, then the contract gate judges the result.
            let reviewed = false;
            options = { ...options, followUp: () => {
                if (reviewed) return null;
                reviewed = true;
                return REVIEW_STAGE_REMINDER;
            } };
        }
        // The session-level gate is the default; an explicit per-run one wins.
        const merged = mergeDecisionGate({ options: /** @type {Record<string, unknown>} */ (options), gate: session._decisionGate });
        if (merged) options = /** @type {LoopOptions} */ (/** @type {unknown} */ (merged));
        if (options.resume === false && !options.journal) {
            session._journal = new ExecutionJournal();
        }
        // A failed run must still persist what it committed: a throw after a
        // tool round used to discard the journal rows, and a resume replayed
        // the side effects. `_runStreamed` delegates here per chunk, so this
        // one fix covers both paths.
        // G1-1: the journal persists its INTENT row before a tool runs. The
        // sibling file is written mid-run; the checkpoint still carries the
        // journal for the graceful-stop path.
        if (session._sessionStore && session._threadId) {
            if (session._checkpointRevision === undefined && typeof session._sessionStore.load === 'function') {
                const store = session._sessionStore;
                const threadId = session._threadId;
                try {
                    const existing = await withSessionRunContext({ session, fn: () => Promise.resolve(store.load(threadId)) });
                    session._checkpointRevision = existing ? (existing.revision ?? existing.updatedAt ?? 0) : null;
                } catch {
                    // Leave undefined on unreadable store so direct save/load error paths remain intact.
                }
            }
            const journal = session._journal ?? (session._journal = new ExecutionJournal({ runId: session._sessionRunCtx?.runId ?? null }));
            // Restore the durable sibling by default so crash-replay on the same
            // threadId recovers committed/in-flight effects; explicit `resume: false`
            // starts fresh without folding a stale sibling (ADV-01).
            if (options.resume !== false) {
                const store = session._sessionStore;
                const threadId = session._threadId;
                await withSessionRunContext({ session, fn: () => restoreJournalSibling({ journal, store, threadId }) });
            }
            attachJournalSink({ journal, store: session._sessionStore, threadId: session._threadId });
        }
        /** @type {{lastCommitted: Array<MessageRow>|null}} */
        const boundary = { lastCommitted: null };
        let runFailed = false;
        try {
            return await runAgenticLoop({
                session: /** @type {import('./agentic-core.mjs').Session} */ (/** @type {unknown} */ (session)),
                messages,
                opts: { ...options, __boundary: boundary }
            });
        } catch (error) {
            runFailed = true;
            session._lastRunFinishReason ??= 'error';
            throw error;
        } finally {
            if (session._sessionStore && session._threadId) {
                try {
                    await saveSessionCheckpoint({
                        session,
                        committedMessages: runFailed ? (boundary.lastCommitted ?? []) : undefined
                    });
                } catch (err) {
                    const errRecord = /** @type {{message?: unknown}|null} */ (err && typeof err === 'object' ? err : null);
                    const msg = err instanceof Error
                        ? err.message
                        : String(errRecord?.message ?? err);
                    session._lastRunCheckpointError = msg;
                    const message = `Checkpoint save failed for thread "${session._threadId}": ${msg}`;
                    sdkWarn({ prefix: 'CHAT-SESSION', args: [message] });
                    emitEvent({
                        emitter: session.eventEmitter ?? null,
                        name: EVENTS.CLIENT.WARNING,
                        payload: {
                            code: 'CHECKPOINT_SAVE_FAILED',
                            threadId: session._threadId,
                            error: msg,
                            message,
                        },
                        runContext: session._sessionRunCtx ?? null,
                    });
                }
            }
        }
    } finally {
        if (ownsLock && session._runToken === ownedToken) {
            session._runInFlight = false;
            session._runToken = null;
        }
    }
}

/**
 * Runs the session over a streamed async-iterable input, turning each chunk
 * into a conversation turn and draining pending inbox messages between turns.
 * @param {{session: SessionBuilder, input: AsyncIterable<string|Object>, options?: RuntimeLoopOptions}} arg0
 * @returns {Promise<string>}
 */
export async function runSessionStreamed({ session, input, options = {} }) {
    // Direct `_runStreamed` entry points cannot bypass the binding check; the
    // call from `runSession` awaits the same (already resolved) promise again.
    if (session._workspaceBinding) await session._workspaceBinding;
    const leaseHandle = activeInboxLeases.get(session) ?? null;
    const inboxBudget = { left: Number(options.maxInboxTurns ?? LIMITS.max_inbox_turns) };
    const opts = { ...options, __inboxBudget: inboxBudget };
    const onClaim = createOnClaim({ session });
    const preRunQueued = new Set(listInboxRows({ session }).filter((row) => row?.delivery === 'queue'));
    /** @type {Array<MessageRow>} */
    let messages = options.__seedLoadedHistory && Array.isArray(session._lastStepMessages)
        ? /** @type {Array<MessageRow>} */ ([...session._lastStepMessages])
        : [];
    /** @type {string} */
    let answer = '';
    let chunkIndex = 0;
    for await (const chunk of input) {
        const row = /** @type {MessageRow|null} */ (typeof chunk === 'string'
            ? createUserMessage({ provider: /** @type {string} */ (session.provider), content: chunk })
            : chunk);
        if (!row) continue;
        messages = [...messages, row];
        // The stream's next turn drains the inbox like a plain run(): pre-run
        // `queue` rows never collapse into chunks or bypass `maxInboxTurns`,
        // while messages arriving during a chunk ride the next chunk when budget
        // allows. On chunk 2+, re-check the inbox lease before claiming/flushing.
        const isFirstChunk = chunkIndex === 0;
        await assertRunSessionLeaseHeld({ session });
        const leaseHeld = !leaseHandle || isFirstChunk ? true : await leaseHandle.check();
        chunkIndex += 1;
        const peeked = leaseHeld
            ? listInboxRows({ session }).filter((r) => r?.delivery !== 'queue' || (!isFirstChunk && inboxBudget.left > 0 && !preRunQueued.has(r)))
            : [];
        if (peeked.length > 0) claimInboxRows({ session, rows: peeked, onClaim });
        const turn = peeked.length > 0
            ? interleavePendingRows({ rows: messages, pending: peeked })
            : [...messages];
        const opening = { committed: false };
        const chunkOpts = leaseHeld
            ? { ...opts, __openingCommitted: opening }
            : { ...opts, __openingCommitted: opening, __inboxTurns: /** @type {'caller'} */ ('caller') };
        try {
            answer = await session._runOnce({ initialInput: turn, options: chunkOpts });
        } catch (err) {
            if (!opening.committed && peeked.length > 0) {
                restoreInboxRows({ session, rows: peeked });
            }
            if ((!leaseHandle || (await leaseHandle.check())) && await isRunSessionLeaseHeld({ session })) {
                await session._flushInbox();
            }
            throw err;
        }
        await assertRunSessionLeaseHeld({ session });
        if (!leaseHandle || (await leaseHandle.check())) await session._flushInbox();
        // The conversation keeps the agent's OWN turns: without them the
        // model never sees what it answered in the previous turn.
        const produced = Array.isArray(session._lastStepMessages) ? /** @type {Array<MessageRow>} */ (session._lastStepMessages) : null;
        if (produced && produced.length > 0) messages = [...produced];
    }
    // The stream ended, but a message sent during its last turn (or that
    // turn's checkpoint write) is still pending: it gets a turn of its own,
    // bounded by the same budget, so `run()` never resolves stranding it.
    while (true) {
        if (leaseHandle && !(await leaseHandle.check())) break;
        const slipped = claimInboxTurn({ session, budget: inboxBudget, onClaim, onExhausted: ({ pending }) => session._warnInboxExhausted({ pending }) });
        if (slipped.length === 0) break;
        const turn = interleavePendingRows({ rows: messages, pending: slipped });
        const opening = { committed: false };
        try {
            answer = await session._runOnce({ initialInput: turn, options: { ...opts, __openingCommitted: opening } });
        } catch (err) {
            if (!opening.committed) {
                restoreInboxRows({ session, rows: slipped });
            }
            if ((!leaseHandle || (await leaseHandle.check())) && await isRunSessionLeaseHeld({ session })) {
                await session._flushInbox();
            }
            throw err;
        }
        if (leaseHandle && !(await leaseHandle.check())) break;
        await assertRunSessionLeaseHeld({ session });
        await session._flushInbox();
        const produced = Array.isArray(session._lastStepMessages) ? /** @type {Array<MessageRow>} */ (session._lastStepMessages) : null;
        if (produced && produced.length > 0) messages = [...produced];
    }
    return answer;
}

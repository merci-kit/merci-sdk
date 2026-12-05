// @ts-check

/**
 * @file Chat session inbox lifecycle: drain, lease, background gate, persistence.
 * @version 0.12.0
 */
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

import { EVENTS, emitEvent } from '../core/events.mjs';
import { LIMITS } from '../core/limit-config.mjs';
import { sdkWarn } from '../support/utils.mjs';
import { assertNotInFlight } from './agentic-core.mjs';
import { claimInboxTurn, interleavePendingRows, restoreInboxRows } from './pending-inbox.mjs';
import { getSpawnRegistry } from './spawn-registry.mjs';

/** @typedef {import('./chat-session-builder.mjs').ChatSessionBuilder} SessionBuilder */
/** @typedef {import('./agentic-core.mjs').LoopOptions} LoopOptions */
/** @typedef {SessionBuilder & { _runToken?: symbol|null }} RunTokenSession */
/**
 * @typedef {Object} SessionInboxLeaseHandle
 * @property {boolean} acquired
 * @property {string} key
 * @property {() => boolean} isLost
 * @property {() => Promise<boolean>} check
 * @property {() => Promise<void>} release
 */

/** @type {WeakSet<SessionBuilder>} */
const drainingSessions = new WeakSet();

/**
 * Acquires the thread's inbox lease when the configured store supports leasing,
 * runs an unref'd renewal heartbeat, and exposes loss detection and release.
 * @param {{session: SessionBuilder}} arg0
 * @returns {Promise<SessionInboxLeaseHandle|null>}
 */
export async function acquireSessionInboxLease({ session }) {
    const store = session._inboxStore;
    const key = sessionInboxKey({ session });
    const lease = store?.lease && key ? store.lease : null;
    if (!lease || !key) return null;

    const owner = session._inboxLeaseOwner();
    const acquired = await lease.acquire({ threadId: key, owner });
    if (!acquired) {
        return {
            acquired: false,
            key,
            isLost: () => false,
            check: async () => false,
            release: async () => {}
        };
    }

    let leaseLost = false;
    let warned = false;
    let released = false;
    const warnLost = () => {
        if (warned) return;
        warned = true;
        session._emitInboxEvent({
            name: EVENTS.CLIENT.WARNING,
            payload: {
                code: 'INBOX_LEASE_LOST',
                message: `The inbox lease for "${key}" was lost mid-drain; the current turn finishes and another drainer may now take the queue.`
            }
        });
    };
    const markLost = () => {
        if (released) return;
        leaseLost = true;
        warnLost();
    };

    const renewMs = Math.min(LIMITS.inbox_lease_renew_ms, Math.max(1, Math.floor(Number(lease.ttlMs ?? LIMITS.inbox_lease_stale_ms) / 3)));
    const heartbeat = setInterval(() => {
        lease.refresh({ threadId: key, owner })
            .then((held) => { if (held === false) markLost(); })
            .catch(() => { markLost(); });
    }, renewMs);
    heartbeat.unref?.();

    return {
        acquired: true,
        key,
        isLost: () => leaseLost,
        check: async () => {
            if (leaseLost) return false;
            const held = await lease.refresh({ threadId: key, owner }).catch(() => false);
            if (!held) {
                markLost();
                return false;
            }
            return true;
        },
        release: async () => {
            if (released) return;
            released = true;
            clearInterval(heartbeat);
            await lease.release({ threadId: key, owner }).catch(() => {});
        }
    };
}

/**
 * @param {{session: SessionBuilder, options?: LoopOptions}} arg0
 * @returns {Promise<{answers: Array<{inboxId: string|null, text: string}>, text: string, skipped?: 'background'|'lease'}|null>}
 */
export async function drainSessionInbox({ session, options = {} }) {
    const self = /** @type {RunTokenSession} */ (session);
    assertNotInFlight({
        flag: session.isRunning() || drainingSessions.has(session),
        label: 'drainInbox() cannot run while a run is in flight on this session; that run is already draining the inbox.'
    });
    const token = Symbol('session-drain');
    drainingSessions.add(session);
    self._runInFlight = true;
    self._runToken = token;

    /** @type {SessionInboxLeaseHandle|null} */
    let leaseHandle = null;
    try {
        await session.loadInbox();
        if (session.getPendingInputs().length === 0) return null;

        const gateTimeout = Number(options.backgroundTimeoutMs ?? LIMITS.inbox_background_wait_ms);
        const idle = await session.waitForBackgroundWork({ timeoutMs: options.waitForBackground === false ? 0 : gateTimeout });
        if (!idle) return { answers: [], text: '', skipped: /** @type {'background'} */ ('background') };

        leaseHandle = await acquireSessionInboxLease({ session });
        if (leaseHandle && !leaseHandle.acquired) {
            return { answers: [], text: '', skipped: /** @type {'lease'} */ ('lease') };
        }

        const budget = { left: Number(options.maxInboxTurns ?? LIMITS.max_inbox_turns) };
        const opts = { ...options, __inboxBudget: budget, __inboxTurns: /** @type {'caller'} */ ('caller'), __runToken: token };
        /** @type {Array<{inboxId: string|null, text: string}>} */
        const answers = [];
        /** @type {'background'|'lease'|null} */
        let skipped = null;
        const onClaim = (/** @type {{merciId?: string|null, delivery?: string|null}} */ row) => session._emitInboxEvent({
            name: EVENTS.SESSION.INPUT_DELIVERED,
            payload: { inboxId: row?.merciId ?? null, delivery: row?.delivery ?? null }
        });

        while (true) {
            if (session.hasLiveBackgroundWork()) { skipped = 'background'; break; }
            if (leaseHandle && (leaseHandle.isLost() || answers.length > 0)) {
                const held = await leaseHandle.check();
                if (!held) {
                    if (session.getPendingInputs().length > 0) skipped = 'lease';
                    break;
                }
            }
            const rows = claimInboxTurn({
                session,
                budget,
                includeBackground: true,
                onClaim,
                onExhausted: ({ pending }) => session._warnInboxExhausted({ pending })
            });
            if (rows.length === 0) break;
            const turn = interleavePendingRows({ rows: [], pending: rows });
            const opening = { committed: false };
            /** @type {string} */
            let text;
            try {
                text = await session._runOnce({ initialInput: turn, options: { ...opts, __openingCommitted: opening } });
            } catch (err) {
                if (!opening.committed) {
                    restoreInboxRows({ session, rows });
                }
                if (!leaseHandle || (await leaseHandle.check())) await session._flushInbox();
                throw err;
            }
            const head = /** @type {{merciId?: string|null, delivery?: string|null}|undefined} */ (rows.find((row) => row?.delivery === 'queue') ?? rows[0]);
            answers.push({ inboxId: head?.merciId ?? null, text });
            const stillHeld = !leaseHandle || (await leaseHandle.check());
            if (!stillHeld) {
                if (session.getPendingInputs().length > 0) skipped = 'lease';
                break;
            }
            await session._flushInbox();
        }
        if (answers.length === 0 && skipped === null) return null;
        return {
            answers,
            text: answers.length > 0 ? answers[answers.length - 1].text : '',
            ...(skipped ? { skipped } : {})
        };
    } finally {
        if (leaseHandle) await leaseHandle.release();
        drainingSessions.delete(session);
        if (self._runToken === token) {
            self._runInFlight = false;
            self._runToken = null;
        }
    }
}

/** @param {{session: SessionBuilder}} arg0 */
export function hasLiveSessionBackgroundWork({ session }) {
    const self = /** @type {any} */ (session);
    const registry = self._spawnTree?.registry ?? (self.client ? getSpawnRegistry({ client: self.client }) : null);
    const background = /** @type {Map<string, Promise<unknown>>|undefined} */ (registry?.background);
    if (!(background instanceof Map) || background.size === 0) return false;
    for (const record of /** @type {Map<string, any>} */ (registry?.spawns ?? new Map()).values()) {
        if (!record?.taskId || !background.has(record.taskId)) continue;
        if (record.parent === self) return true;
    }
    return false;
}

/**
 * @param {{session: SessionBuilder, timeoutMs?: number, recheckMs?: number}} arg0
 * @returns {Promise<boolean>}
 */
export async function waitForSessionBackgroundWork({ session, timeoutMs = LIMITS.inbox_background_wait_ms, recheckMs = LIMITS.inbox_background_recheck_ms }) {
    if (!session.hasLiveBackgroundWork()) return true;
    if (!(timeoutMs > 0)) return false;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const wait = Math.max(1, Math.min(recheckMs, deadline - Date.now()));
        await new Promise((resolve) => setTimeout(resolve, wait));
        if (!session.hasLiveBackgroundWork()) return true;
    }
    return false;
}

/** @returns {string} */
export function createInboxLeaseOwner() {
    return `${hostname()}:${process.pid}:${randomUUID()}`;
}

/** @param {{session: SessionBuilder, name: string, payload: Record<string, unknown>}} arg0 */
export function emitSessionInboxEvent({ session, name, payload }) {
    emitEvent({ emitter: session.eventEmitter ?? null, name, payload, runContext: session._sessionRunCtx ?? null });
}

/** @param {{session: SessionBuilder}} arg0 @returns {string|null} */
export function sessionInboxKey({ session }) {
    const self = /** @type {any} */ (session);
    const key = self._inboxThreadId ?? self._threadId ?? session.sessionId ?? null;
    return typeof key === 'string' && key !== '' ? key : null;
}

/** @param {{session: SessionBuilder}} arg0 @returns {Promise<Array<Object>>} */
export async function loadSessionInbox({ session }) {
    const self = /** @type {any} */ (session);
    if (!self._inboxStore) return session.getPendingInputs();
    if (self._inboxLoaded === true) {
        await session._flushInbox();
        return session.getPendingInputs();
    }
    if (self._inboxLoadPromise) {
        await self._inboxLoadPromise;
        return session.getPendingInputs();
    }
    const key = session._inboxKey();
    if (!key) return session.getPendingInputs();
    self._inboxLoadPromise = (async () => {
        const stored = await self._inboxStore.load({ threadId: key });
        self._inboxLoaded = true;
        if (Array.isArray(stored) && stored.length > 0) {
            const current = session.getPendingInputs();
            const knownIds = new Set(
                current
                    .map((/** @type {{merciId?: unknown}} */ row) => row?.merciId)
                    .filter((id) => id != null && id !== '')
            );
            const knownRefs = new Set(current);
            const older = stored.filter((/** @type {{merciId?: unknown}} */ row) => {
                if (knownRefs.has(row)) return false;
                const id = row?.merciId;
                return !(id != null && id !== '' && knownIds.has(id));
            });
            if (older.length > 0) self._pendingInputRows = [...older, ...current];
        }
        await session._flushInbox();
    })();
    try {
        await self._inboxLoadPromise;
    } finally {
        self._inboxLoadPromise = null;
    }
    return session.getPendingInputs();
}

/** @param {{session: SessionBuilder}} arg0 */
export function scheduleSessionInboxPersist({ session }) {
    const self = /** @type {any} */ (session);
    if (!self._inboxStore || self._inboxLoaded !== true) return;
    const key = session._inboxKey();
    if (!key) return;
    const rows = session.getPendingInputs();
    self._inboxSaveTail = (self._inboxSaveTail ?? Promise.resolve())
        .then(() => self._inboxStore.save({ threadId: key, rows }))
        .catch((/** @type {unknown} */ err) => {
            const errRecord = /** @type {{message?: unknown}|null} */ (err && typeof err === 'object' ? err : null);
            const errMsg = err instanceof Error
                ? err.message
                : String(errRecord?.message ?? err);
            const message = `Inbox save failed for "${key}": ${errMsg}`;
            sdkWarn({ prefix: 'INBOX', args: [message] });
            session._emitInboxEvent({
                name: EVENTS.CLIENT.WARNING,
                payload: {
                    code: 'INBOX_SAVE_FAILED',
                    threadId: key,
                    error: errMsg,
                    message,
                },
            });
        });
}

/** @param {{session: SessionBuilder}} arg0 @returns {Promise<void>} */
export async function flushSessionInbox({ session }) {
    const self = /** @type {any} */ (session);
    if (!self._inboxStore) return;
    if (self._inboxLoaded !== true) {
        if (self._inboxLoadPromise) await self._inboxLoadPromise;
        else if (typeof session.loadInbox === 'function') await session.loadInbox();
    }
    session._scheduleInboxPersist();
    await (self._inboxSaveTail ?? Promise.resolve());
}

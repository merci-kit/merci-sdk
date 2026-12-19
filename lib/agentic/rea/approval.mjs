// @ts-check
/**
 * @file Approval request/response helpers over trajectory records.
 * @version 1.0.0
 *
 * @description
 * A small durable request shape plus record replay helpers. Hosts and engines
 * keep their existing ApprovalCoordinator/callbacks; these helpers only build
 * and replay canonical `approval.requested` / `approval.resolved` payloads.
 */

import { randomUUID } from 'node:crypto';

import { ConfigurationError } from '../../core/errors.mjs';
import { REA_RECORD_TYPE } from './records.mjs';

/**
 * @param {{ value: unknown }} arg0 -
 * @returns {unknown}
 */
function cloneValue({ value }) {
    if (value === undefined) return null;
    try {
        return structuredClone(value);
    } catch {
        return value;
    }
}

/**
 * Creates a pending approval request tied to a run.
 * @param {{
 *   run?: { runId?: string }|null,
 *   kind?: string,
 *   payload?: unknown,
 *   timeoutMs?: number|null,
 *   idFactory?: () => string,
 *   now?: () => number
 * }} [arg0]
 * @returns {{ id: string, runId: string, kind: string, payload: unknown, timeoutMs: number|null, status: 'pending', requestedAt: number }}
 */
export function createApprovalRequest({ run, kind, payload = null, timeoutMs = null, idFactory = randomUUID, now = Date.now } = {}) {
    const runId = run && typeof run === 'object' ? run.runId : undefined;
    if (typeof runId !== 'string' || runId === '') {
        throw new ConfigurationError({
            message: 'createApprovalRequest requires a run with a runId.',
            options: { option: 'run' }
        });
    }
    if (typeof kind !== 'string' || kind.trim() === '') {
        throw new ConfigurationError({
            message: 'createApprovalRequest requires a non-empty kind.',
            options: { option: 'kind' }
        });
    }
    const factory = typeof idFactory === 'function' ? idFactory : randomUUID;
    const clock = typeof now === 'function' ? now : Date.now;
    const id = factory();
    return {
        id: typeof id === 'string' ? id : String(id),
        runId,
        kind,
        payload: cloneValue({ value: payload }),
        timeoutMs: timeoutMs === undefined ? null : timeoutMs,
        status: 'pending',
        requestedAt: clock()
    };
}

/**
 * Replays trajectory records and returns unresolved approval requests.
 * @param {{ records?: Array<Record<string, unknown>>, runId?: string|null }} [arg0]
 * @returns {Array<Record<string, unknown>>}
 */
export function findPendingApprovals({ records = [], runId = null } = {}) {
    const list = Array.isArray(records) ? records : [];
    /** @type {Map<string, Record<string, unknown>>} */
    const pending = new Map();
    for (const record of list) {
        if (!record || typeof record !== 'object') continue;
        if (runId != null && record.runId !== runId) continue;
        if (record.type === REA_RECORD_TYPE.APPROVAL_REQUESTED) {
            const request = record.request && typeof record.request === 'object'
                ? markRecordRun({ request: /** @type {Record<string, unknown>} */ (record.request), record })
                : record;
            const id = request?.id ?? record.approvalId;
            if (id === undefined || id === null) continue;
            pending.set(String(id), request);
        } else if (record.type === REA_RECORD_TYPE.APPROVAL_RESOLVED) {
            const request = record.request && typeof record.request === 'object'
                ? /** @type {Record<string, unknown>} */ (record.request)
                : record;
            const id = record.id ?? request?.id ?? record.approvalId ?? request?.approvalId;
            if (id !== undefined && id !== null) pending.delete(String(id));
        }
    }
    return [...pending.values()].map((request) => /** @type {Record<string, unknown>} */ (cloneValue({ value: request })));
}

/**
 * @param {{ request: Record<string, unknown>, record: Record<string, unknown> }} arg0
 * @returns {Record<string, unknown>}
 */
function markRecordRun({ request, record }) {
    if (request.runId === undefined && record.runId !== undefined) {
        return { ...request, runId: record.runId };
    }
    return request;
}

/**
 * Builds the resolved approval payload from a pending request.
 * @param {{ request?: Record<string, unknown>, approved?: boolean, resolution?: unknown, now?: () => number }} [arg0]
 * @returns {Record<string, unknown>}
 */
export function resolveApprovalRecord({ request, approved, resolution = null, now = Date.now } = {}) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
        throw new ConfigurationError({
            message: 'resolveApprovalRecord requires a request object.',
            options: { option: 'request' }
        });
    }
    if (typeof approved !== 'boolean') {
        throw new ConfigurationError({
            message: 'resolveApprovalRecord: approved must be a boolean.',
            options: { option: 'approved' }
        });
    }
    const clock = typeof now === 'function' ? now : Date.now;
    return {
        ...request,
        status: approved ? 'approved' : 'rejected',
        resolution: cloneValue({ value: resolution }),
        resolvedAt: clock()
    };
}

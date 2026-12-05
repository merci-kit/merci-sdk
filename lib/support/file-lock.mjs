// @ts-check
/**
 * @file One exclusive lock for a file a writer replaces as a whole.
 * @version 0.12.0
 *
 * @description
 * The knowledge store's read-check-write is a compare-and-swap: a second writer
 * that read before the first wrote must see the new file and refuse, not
 * overwrite it. An in-instance promise chain cannot see another instance or
 * another process, so the critical section is serialized by a sibling `wx`
 * lock file that names its owner's pid.
 *
 * A live owner is never displaced. A lock whose pid is gone is reclaimed at
 * once; the reclaim itself is exclusive (a second `wx` claim elects one
 * reclaimer), so two reclaimers cannot both delete the dead lock and enter.
 * The pid-liveness check assumes one machine and one pid namespace; a store on
 * a network filesystem shared across containers is not protected by it.
 *
 * ponytail: no mtime heuristic for a token that carries a pid — stealing from a
 * slow live writer is worse than waiting.
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { ConfigurationError } from '../core/errors.mjs';
import { LIMITS } from '../core/limit-config.mjs';
import { isProcessAlive } from './utils.mjs';

/** @param {number} ms @returns {Promise<void>} */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The owner a lock file names: its pid, its raw token and its age. A
 * non-regular file (a FIFO, a directory) is never read — reading it could
 * block forever, and it cannot be a lock we wrote.
 * @param {{lockPath: string}} arg0 -
 * @returns {Promise<{pid: number|null, token: string|null, ageMs: number, regular: boolean}|null>}
 */
async function lockState({ lockPath }) {
    const info = await stat(lockPath).catch(() => null);
    if (info === null) return null;
    const ageMs = Math.max(0, Date.now() - info.mtimeMs);
    if (!info.isFile()) return { pid: null, token: null, ageMs, regular: false };
    const raw = await readFile(lockPath, 'utf8').catch(() => null);
    if (raw === null) return { pid: null, token: null, ageMs, regular: true };
    const pid = Number.parseInt(raw.split(':')[0] ?? '', 10);
    return {
        pid: Number.isFinite(pid) && pid > 0 ? pid : null,
        token: raw,
        ageMs,
        regular: true
    };
}

/**
 * Runs `fn` while holding `<path>.lock` exclusively.
 * @template T
 * @param {{
 *   path: string,
 *   fn: () => Promise<T>|T,
 *   timeoutMs?: number,
 *   retryMs?: number,
 *   staleMs?: number,
 *   label?: string,
 *   option?: string
 * }} arg0 - `label` is the quoted display name in the refusal (defaults to
 *   the quoted path); `option` names the offending option on the error.
 * @returns {Promise<T>}
 */
export async function withFileLock({
    path,
    fn,
    timeoutMs = LIMITS.file_lock_timeout_ms,
    retryMs = LIMITS.file_lock_retry_ms,
    staleMs = LIMITS.file_lock_stale_ms,
    label = `'${path}'`,
    option = 'path'
}) {
    const lockPath = `${path}.lock`;
    const claimPath = `${lockPath}.reclaim`;
    const token = `${process.pid}:${randomUUID()}`;
    const deadline = Date.now() + timeoutMs;
    await mkdir(dirname(lockPath), { recursive: true });
    for (;;) {
        try {
            await writeFile(lockPath, token, { encoding: 'utf8', flag: 'wx' });
            break;
        } catch (err) {
            if (/** @type {any} */ (err)?.code !== 'EEXIST') throw err;
            if (await reclaimIfDead({ lockPath, claimPath, token, staleMs })) break;
            if (Date.now() > deadline) {
                throw new ConfigurationError({
                    message: `${label} is locked by another writer; gave up after ${timeoutMs}ms.`,
                    options: { option }
                });
            }
            await sleep(retryMs);
        }
    }
    try {
        return await fn();
    } finally {
        const state = await lockState({ lockPath });
        if (state?.token === token) await unlink(lockPath).catch(() => {});
    }
}

/**
 * Takes over a lock whose owner process is gone. One reclaimer at a time.
 * @param {{lockPath: string, claimPath: string, token: string, staleMs: number}} arg0 -
 * @returns {Promise<boolean>} true when this caller now holds the lock
 */
async function reclaimIfDead({ lockPath, claimPath, token, staleMs }) {
    try {
        await writeFile(claimPath, token, { encoding: 'utf8', flag: 'wx' });
    } catch (err) {
        if (/** @type {any} */ (err)?.code !== 'EEXIST') throw err;
        const claim = await lockState({ lockPath: claimPath });
        if (claim && claim.regular && (claim.pid === null ? claim.ageMs > staleMs : !isProcessAlive({ pid: claim.pid }))) {
            await unlink(claimPath).catch(() => {});
        }
        return false;
    }
    try {
        const current = await lockState({ lockPath });
        if (!current || !current.regular) return false;
        const abandoned = current.pid !== null ? !isProcessAlive({ pid: current.pid }) : current.ageMs > staleMs;
        if (!abandoned) return false;
        await unlink(lockPath).catch(() => {});
        try {
            await writeFile(lockPath, token, { encoding: 'utf8', flag: 'wx' });
            return true;
        } catch (err) {
            if (/** @type {any} */ (err)?.code !== 'EEXIST') throw err;
            return false;
        }
    } finally {
        await unlink(claimPath).catch(() => {});
    }
}

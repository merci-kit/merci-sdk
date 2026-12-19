// @ts-check
/**
 * @file Safe, deterministic file names for new file-per-entity stores.
 * @version 1.0.0
 *
 * @description
 * Every new store hashes the entity id and appends a readable sanitized tail,
 * so ids that differ only by case, unicode normalization or path characters
 * cannot collide or escape the store directory. Existing stores keep their own
 * filename logic for backward compatibility.
 */

import { createHash } from 'node:crypto';

import { ConfigurationError } from '../core/errors.mjs';

/**
 * Safe deterministic file name for a new file-per-entity store.
 * Uses NFC normalization; rejects empty, '.', '..', non-string/non-number.
 * Always produces `${sha256(id).slice(0,24)}_${cleanTail}.json` where
 * cleanTail = id.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_').slice(0, 48) || 'item'.
 * @param {{ id?: string|number, kind?: string }} [arg0]
 * @returns {string} file name (not a path; callers join it under a validated root)
 */
export function storeFileNameFor({ id, kind = 'item' } = {}) {
    if (typeof id !== 'string' && typeof id !== 'number') {
        throw new ConfigurationError({
            message: `storeFileNameFor: id must be a non-empty string or finite number, got ${id === null ? 'null' : typeof id}.`,
            options: { option: 'id' }
        });
    }
    if (typeof id === 'number' && !Number.isFinite(id)) {
        throw new ConfigurationError({
            message: 'storeFileNameFor: numeric id must be finite.',
            options: { option: 'id' }
        });
    }
    const normalized = String(id).normalize('NFC');
    if (normalized === '' || normalized === '.' || normalized === '..') {
        throw new ConfigurationError({
            message: `storeFileNameFor: id must not be empty, '.', or '..'.`,
            options: { option: 'id' }
        });
    }
    const hash = createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 24);
    const cleanTail = normalized
        .replace(/[^A-Za-z0-9._-]/g, '_')
        .replace(/^\.+/, '_')
        .slice(0, 48) || 'item';
    // `kind` is optional metadata only; the single naming scheme is deliberate.
    void kind;
    return `${hash}_${cleanTail}.json`;
}

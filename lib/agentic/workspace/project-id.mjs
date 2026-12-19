// @ts-check
/**
 * @file Canonical project identity for workspace registry scoping.
 * @version 1.0.0
 *
 * @description
 * Two spellings of one root or repository must not create two project
 * registries: identity is derived from the canonical real path, never from
 * the spelling a caller configured. `directory` hashes the real path of the
 * root (`dir_`); `git-worktree` hashes the real path of the repository's
 * common git dir (`git_`), so the main repository and every linked worktree
 * share one identity. When the manager already resolved the common dir its
 * cached value is reused; otherwise `probeRepo` resolves it.
 *
 * Pure async derivation: no module-level cache lives here. Caching belongs to
 * the registry and must evict rejected promises so a failed probe can retry.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { resolve } from 'node:path';

import { ConfigurationError, WorkspaceError } from '../../core/errors.mjs';
import { probeRepo } from './git.mjs';
import { realpathOrNull } from './paths.mjs';

/**
 * @typedef {Object} WorkspaceIdentity
 * @property {string} projectId - `dir_`/`git_` prefix plus 24 hex chars.
 * @property {string|null} repoRoot - Resolved repository root for git worktrees; `null` for directory strategy.
 * @property {string} canonicalSource - Canonical real path the identity hash was derived from.
 */

/**
 * The manager duck used for repository identity: only its repo root and its
 * optional cached common-dir probe.
 * @typedef {Object} ProjectIdentityManagerLike
 * @property {unknown} [repoRoot]
 * @property {(() => Promise<unknown>)|null} [getCommonDir]
 */

/**
 * @param {{ source: string }} arg0 -
 * @returns {string} First 24 hex chars of the sha256 of `source` (utf8).
 */
function hashSource({ source }) {
    return createHash('sha256').update(source, 'utf8').digest('hex').slice(0, 24);
}

/**
 * Resolve the canonical directory identity.
 * @param {{ root: unknown }} arg0 -
 * @returns {Promise<WorkspaceIdentity>}
 */
async function resolveDirectoryIdentity({ root }) {
    if (typeof root !== 'string' || root.trim() === '') {
        throw new ConfigurationError({
            message: 'root must be a non-empty string.',
            options: { option: 'root' }
        });
    }
    const resolved = resolve(root);
    const canonicalSource = await realpathOrNull({ path: resolved });
    if (canonicalSource === null) {
        throw new WorkspaceError({
            message: `Workspace root does not exist: ${resolved}`,
            options: { reason: 'not_directory', path: resolved }
        });
    }
    const stats = await fs.stat(canonicalSource).catch(() => null);
    if (stats === null || !stats.isDirectory()) {
        throw new WorkspaceError({
            message: `Workspace root is not a directory: ${resolved}`,
            options: { reason: 'not_directory', path: resolved }
        });
    }
    return {
        projectId: `dir_${hashSource({ source: canonicalSource })}`,
        repoRoot: null,
        canonicalSource
    };
}

/**
 * Resolve the canonical git-worktree identity from the common git dir.
 * @param {{ repoRoot: unknown, manager: ProjectIdentityManagerLike|null, signal: AbortSignal|null }} arg0 -
 * @returns {Promise<WorkspaceIdentity>}
 */
async function resolveGitIdentity({ repoRoot, manager, signal }) {
    const managerRepoRoot = manager !== null && typeof manager === 'object' && typeof manager.repoRoot === 'string'
        ? manager.repoRoot
        : null;
    const effectiveRepoRoot = repoRoot ?? managerRepoRoot;
    if (typeof effectiveRepoRoot !== 'string' || effectiveRepoRoot.trim() === '') {
        throw new ConfigurationError({
            message: "strategy 'git-worktree' requires a non-empty repoRoot.",
            options: { option: 'repoRoot' }
        });
    }
    /** @type {unknown} */
    let commonDir;
    if (manager !== null && typeof manager === 'object' && typeof manager.getCommonDir === 'function') {
        commonDir = await manager.getCommonDir();
    } else {
        const probed = await probeRepo({ repoRoot: effectiveRepoRoot, signal });
        commonDir = probed.commonDir;
    }
    const resolvedRepoRoot = resolve(effectiveRepoRoot);
    if (typeof commonDir !== 'string' || commonDir.trim() === '') {
        throw new WorkspaceError({
            message: `Repository common dir is unavailable: ${resolvedRepoRoot}`,
            options: { reason: 'not_repo', path: resolvedRepoRoot }
        });
    }
    const canonicalSource = await realpathOrNull({ path: commonDir });
    if (canonicalSource === null) {
        const missingPath = resolve(commonDir);
        throw new WorkspaceError({
            message: `Repository common dir does not exist: ${missingPath}`,
            options: { reason: 'not_repo', path: missingPath }
        });
    }
    return {
        projectId: `git_${hashSource({ source: canonicalSource })}`,
        repoRoot: resolvedRepoRoot,
        canonicalSource
    };
}

/**
 * Derive the stable project identity for a workspace registry.
 * @param {{
 *   strategy?: unknown,
 *   root?: unknown,
 *   repoRoot?: unknown,
 *   manager?: ProjectIdentityManagerLike|null,
 *   signal?: AbortSignal|null
 * }} [arg0] -
 * @returns {Promise<WorkspaceIdentity>}
 * @throws {ConfigurationError} `strategy`, `root`, or `repoRoot` is invalid.
 * @throws {WorkspaceError} `not_directory` (directory root missing/non-directory) or
 *   `not_repo`/`git_failed` from the repository probe.
 */
export async function resolveProjectIdentity({
    strategy,
    root = null,
    repoRoot = null,
    manager = null,
    signal = null
} = {}) {
    if (strategy === 'directory') return resolveDirectoryIdentity({ root });
    if (strategy === 'git-worktree') return resolveGitIdentity({ repoRoot, manager, signal });
    throw new ConfigurationError({
        message: `Unknown workspace strategy: ${String(strategy)}. Use 'directory' or 'git-worktree'.`,
        options: { option: 'strategy' }
    });
}

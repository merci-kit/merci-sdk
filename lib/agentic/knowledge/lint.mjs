// @ts-check
/**
 * @file Knowledge graph integrity linter — semantic checks beyond schema shape.
 * @version 0.26.0
 *
 * @description
 * Pure analysis over a `KnowledgeGraph`: no I/O, no model calls. Reuses
 * temporal and ownership helpers from `model.mjs` to detect contradictions,
 * disconnected orphans, stale claims and active dependencies on retired nodes,
 * unverified low-confidence authored claims, and broken supersession links.
 */

import { isStale, isValidAt, nodeOrigin } from './model.mjs';

/**
 * All lint finding codes emitted by `lintGraph`.
 * @type {ReadonlyArray<KnowledgeLintCode>}
 */
export const LINT_CODES = Object.freeze([
    'contradiction',
    'orphan',
    'stale_claim',
    'unverified_low_confidence',
    'dangling_supersession'
]);

/** Structural container kinds exempt from orphan checks. */
const BASE_STRUCTURAL_KINDS = Object.freeze([
    'document',
    'section',
    'subsection',
    'part',
    'book',
    'chapter',
    'article'
]);

/**
 * @typedef {'contradiction'|'orphan'|'stale_claim'|'unverified_low_confidence'|'dangling_supersession'} KnowledgeLintCode
 */

/**
 * @typedef {'error'|'warning'} KnowledgeLintSeverity
 */

/**
 * One semantic integrity finding.
 * @typedef {Object} KnowledgeLintFinding
 * @property {KnowledgeLintCode} code
 * @property {KnowledgeLintSeverity} severity
 * @property {string} message
 * @property {string} [nodeId]
 * @property {string} [edgeId]
 * @property {string[]} [relatedIds]
 */

/**
 * Deterministic lint report for a knowledge graph.
 * @typedef {Object} KnowledgeLintReport
 * @property {boolean} ok
 * @property {string} asOf
 * @property {KnowledgeLintFinding[]} findings
 * @property {Record<string, number>} counts
 */

/**
 * @param {{value: Date|string|number}} arg0 -
 * @returns {{iso: string, instant: Date|string|number}}
 */
function normalizeAsOf({ value }) {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isFinite(date.getTime())) {
        return { iso: date.toISOString(), instant: date };
    }
    return { iso: String(value), instant: value };
}

/**
 * @param {{node: import('./model.mjs').KnowledgeNode}} arg0 -
 * @returns {string}
 */
function supersessionTarget({ node }) {
    return typeof node.supersededBy === 'string' ? node.supersededBy.trim() : '';
}

/**
 * @param {{node: import('./model.mjs').KnowledgeNode}} arg0 -
 * @returns {boolean}
 */
function isRetired({ node }) {
    return node.status === 'deprecated' || supersessionTarget({ node }).length > 0;
}

/**
 * @param {{node: import('./model.mjs').KnowledgeNode, at: Date|string|number}} arg0 -
 * @returns {boolean}
 */
function isActiveNode({ node, at }) {
    return !isRetired({ node }) && isValidAt({ node, at });
}

/**
 * @param {{edge: import('./model.mjs').KnowledgeEdge, nodeById: Map<string, import('./model.mjs').KnowledgeNode>, at: Date|string|number}} arg0 -
 * @returns {boolean}
 */
function isActiveEdge({ edge, nodeById, at }) {
    const fromNode = nodeById.get(edge.from);
    const toNode = nodeById.get(edge.to);
    if (!fromNode || !toNode || !isActiveNode({ node: fromNode, at }) || !isActiveNode({ node: toNode, at })) {
        return false;
    }
    if (edge.condition !== undefined) {
        const conditionNode = nodeById.get(edge.condition);
        if (!conditionNode || !isActiveNode({ node: conditionNode, at })) return false;
    }
    return true;
}

/**
 * @param {{graph?: import('./model.mjs').KnowledgeGraph|null}} arg0 -
 * @returns {Set<string>}
 */
function structuralKindsOf({ graph }) {
    const kinds = new Set(BASE_STRUCTURAL_KINDS);
    for (const level of graph?.hierarchy?.levels ?? []) kinds.add(level);
    for (const level of graph?.profileDefinition?.levels ?? []) kinds.add(level);
    for (const kind of Object.values(graph?.hierarchy?.levelKinds ?? {})) kinds.add(kind);
    return kinds;
}

/**
 * Collects active nodes that still depend on `targetId` via edges or `derivedFrom`,
 * excluding archival containment from structural parent nodes.
 * @param {{
 *   targetId: string,
 *   nodes: Array<import('./model.mjs').KnowledgeNode>,
 *   edges: Array<import('./model.mjs').KnowledgeEdge>,
 *   nodeById: Map<string, import('./model.mjs').KnowledgeNode>,
 *   structuralKinds: Set<string>,
 *   at: Date|string|number
 * }} arg0 -
 * @returns {string[]}
 */
function activeDependentsOf({ targetId, nodes, edges, nodeById, structuralKinds, at }) {
    /** @type {Set<string>} */
    const dependents = new Set();
    const targetNode = nodeById.get(targetId);
    const replacementId = targetNode ? supersessionTarget({ node: targetNode }) : '';
    for (const other of nodes) {
        if (!other || other.id === targetId || other.id === replacementId || !isActiveNode({ node: other, at })) continue;
        if (Array.isArray(other.derivedFrom) && other.derivedFrom.includes(targetId)) {
            dependents.add(other.id);
        }
    }
    for (const edge of edges) {
        if (!edge) continue;
        const touchesFrom = edge.from === targetId;
        const touchesTo = edge.to === targetId;
        const touchesCondition = edge.condition === targetId;
        if (!touchesFrom && !touchesTo && !touchesCondition) continue;

        const fromNode = nodeById.get(edge.from);
        const toNode = nodeById.get(edge.to);
        if (touchesCondition) {
            if (fromNode && fromNode.id !== targetId && isActiveNode({ node: fromNode, at })) dependents.add(fromNode.id);
            if (toNode && toNode.id !== targetId && isActiveNode({ node: toNode, at })) dependents.add(toNode.id);
            continue;
        }
        const other = touchesFrom ? toNode : fromNode;
        // What replaced a node may point back at it: that is its history.
        if (!other || other.id === targetId || other.id === replacementId || !isActiveNode({ node: other, at })) continue;
        // Archival containment (`document/section --contains--> retired`) is structural provenance, not an active dependency.
        const archivalContains = edge.rel === 'contains' && touchesTo && structuralKinds.has(other.kind);
        const archivalPartOf = edge.rel === 'part_of' && touchesFrom && structuralKinds.has(other.kind);
        if (archivalContains || archivalPartOf) continue;
        dependents.add(other.id);
    }
    return [...dependents].sort();
}

/**
 * Checks a node's supersession pointer for missing target, self-cycle, multi-node
 * cycle, or pointing at an already-deprecated/superseded node.
 * @param {{node: import('./model.mjs').KnowledgeNode, nodeById: Map<string, import('./model.mjs').KnowledgeNode>}} arg0 -
 * @returns {KnowledgeLintFinding|null}
 */
function checkSupersession({ node, nodeById }) {
    const targetId = supersessionTarget({ node });
    if (!targetId) return null;
    if (targetId === node.id) {
        return {
            code: 'dangling_supersession',
            severity: 'error',
            nodeId: node.id,
            relatedIds: [targetId],
            message: `Node ${node.id} supersedes itself.`
        };
    }
    const target = nodeById.get(targetId);
    if (!target) {
        return {
            code: 'dangling_supersession',
            severity: 'error',
            nodeId: node.id,
            relatedIds: [targetId],
            message: `Node ${node.id} is superseded by missing node ${targetId}.`
        };
    }
    const visited = new Set([node.id]);
    const chain = [node.id];
    /** @type {string} */
    let cursor = targetId;
    while (cursor) {
        chain.push(cursor);
        if (visited.has(cursor)) {
            return {
                code: 'dangling_supersession',
                severity: 'error',
                nodeId: node.id,
                relatedIds: chain,
                message: `Node ${node.id} participates in a supersession cycle (${chain.join(' -> ')}).`
            };
        }
        visited.add(cursor);
        const nextNode = nodeById.get(cursor);
        if (!nextNode) break;
        cursor = supersessionTarget({ node: nextNode });
    }
    if (isRetired({ node: target })) {
        const nextTarget = supersessionTarget({ node: target });
        const reason = target.status === 'deprecated'
            ? 'deprecated'
            : `already superseded by ${nextTarget}`;
        return {
            code: 'dangling_supersession',
            severity: 'error',
            nodeId: node.id,
            relatedIds: [targetId],
            message: `Node ${node.id} is superseded by inactive node ${targetId} (${reason}).`
        };
    }
    return null;
}

/**
 * Deterministic ordering: errors before warnings, then code, nodeId, edgeId, message.
 * @param {{left: KnowledgeLintFinding, right: KnowledgeLintFinding}} arg0 -
 * @returns {number}
 */
function compareFindings({ left, right }) {
    const sev = (left.severity === 'error' ? 0 : 1) - (right.severity === 'error' ? 0 : 1);
    if (sev !== 0) return sev;
    return left.code.localeCompare(right.code)
        || (left.nodeId ?? '').localeCompare(right.nodeId ?? '')
        || (left.edgeId ?? '').localeCompare(right.edgeId ?? '')
        || left.message.localeCompare(right.message);
}

/**
 * Runs semantic integrity checks over a knowledge graph.
 * @param {{graph?: import('./model.mjs').KnowledgeGraph|null, asOf?: Date|string|number, strict?: boolean}} [arg0] -
 * @returns {KnowledgeLintReport}
 */
export function lintGraph({ graph = null, asOf = new Date(), strict = false } = {}) {
    const { iso: asOfIso, instant: at } = normalizeAsOf({ value: asOf });
    /** @type {Record<string, number>} */
    const counts = Object.fromEntries(LINT_CODES.map((code) => [code, 0]));
    const nodes = Array.isArray(graph?.nodes) ? graph.nodes.filter(Boolean) : [];
    const edges = Array.isArray(graph?.edges) ? graph.edges.filter(Boolean) : [];
    /** @type {KnowledgeLintFinding[]} */
    const findings = [];

    if (nodes.length === 0 && edges.length === 0) {
        return { ok: true, asOf: asOfIso, findings, counts };
    }

    /** @type {Map<string, import('./model.mjs').KnowledgeNode>} */
    const nodeById = new Map();
    for (const node of nodes) {
        if (typeof node.id === 'string' && !nodeById.has(node.id)) nodeById.set(node.id, node);
    }
    const structuralKinds = structuralKindsOf({ graph });

    /** @type {Set<string>} */
    const connectedIds = new Set();
    /** @type {Set<string>} */
    const supportedNodeIds = new Set();
    /** @type {Map<string, {from: string, rel: string, to: string, condition: string, positive: import('./model.mjs').KnowledgeEdge[], negative: import('./model.mjs').KnowledgeEdge[]}>} */
    const polarityGroups = new Map();

    for (const node of nodes) {
        if (Array.isArray(node.derivedFrom) && node.derivedFrom.length > 0) {
            connectedIds.add(node.id);
            for (const ref of node.derivedFrom) connectedIds.add(ref);
        }
        const replacement = supersessionTarget({ node });
        if (replacement && nodeById.has(replacement)) connectedIds.add(replacement);
    }

    for (const edge of edges) {
        if (edge.from) connectedIds.add(edge.from);
        if (edge.to) connectedIds.add(edge.to);
        if (edge.condition) connectedIds.add(edge.condition);

        if (!isActiveEdge({ edge, nodeById, at })) continue;

        const isNegative = edge.polarity === 'negative';
        if (edge.rel === 'conflicts_with' && !isNegative) {
            findings.push({
                code: 'contradiction',
                severity: 'error',
                nodeId: edge.from,
                edgeId: edge.id,
                relatedIds: [edge.from, edge.to],
                message: `Active contradiction between ${edge.from} and ${edge.to} via conflicts_with edge ${edge.id}.`
            });
        }

        const key = `${edge.from}\u0000${edge.rel}\u0000${edge.to}\u0000${edge.condition ?? ''}`;
        let group = polarityGroups.get(key);
        if (!group) {
            group = { from: edge.from, rel: edge.rel, to: edge.to, condition: edge.condition ?? '', positive: [], negative: [] };
            polarityGroups.set(key, group);
        }
        if (isNegative) group.negative.push(edge);
        else group.positive.push(edge);

        if (edge.rel === 'supports' && !isNegative) supportedNodeIds.add(edge.to);
        if (Array.isArray(edge.evidence) && edge.evidence.length > 0) {
            supportedNodeIds.add(edge.from);
            supportedNodeIds.add(edge.to);
        }
        if (nodeById.get(edge.from)?.kind === 'evidence') supportedNodeIds.add(edge.to);
        if (nodeById.get(edge.to)?.kind === 'evidence') supportedNodeIds.add(edge.from);
    }

    for (const group of polarityGroups.values()) {
        if (group.positive.length === 0 || group.negative.length === 0) continue;
        const edgeIds = [...group.positive, ...group.negative].map((edge) => edge.id).sort();
        const relatedIds = [...new Set([group.from, group.to, ...edgeIds])];
        findings.push({
            code: 'contradiction',
            severity: 'error',
            nodeId: group.from,
            edgeId: edgeIds[0],
            relatedIds,
            message: `Opposite polarities on (${group.from}, ${group.rel}, ${group.to})${group.condition ? ` under condition ${group.condition}` : ''} across edges ${edgeIds.join(', ')}.`
        });
    }

    for (const node of nodes) {
        const supersessionFinding = checkSupersession({ node, nodeById });
        if (supersessionFinding) findings.push(supersessionFinding);

        const retired = isRetired({ node });
        const active = isActiveNode({ node, at });

        if (active && !structuralKinds.has(node.kind) && !connectedIds.has(node.id)) {
            findings.push({
                code: 'orphan',
                severity: 'warning',
                nodeId: node.id,
                message: `Node ${node.id} (${node.kind}) has no incident edges and is not referenced by derivedFrom.`
            });
        }

        if (active && isStale({ node, at })) {
            const dependents = activeDependentsOf({ targetId: node.id, nodes, edges, nodeById, structuralKinds, at });
            findings.push({
                code: 'stale_claim',
                severity: 'warning',
                nodeId: node.id,
                ...(dependents.length > 0 ? { relatedIds: dependents } : {}),
                message: `Node ${node.id} is stale as of ${asOfIso} (staleAfter: ${node.staleAfter}).`
            });
        } else if (retired) {
            const dependents = activeDependentsOf({ targetId: node.id, nodes, edges, nodeById, structuralKinds, at });
            if (dependents.length > 0) {
                const state = node.status === 'deprecated' ? 'deprecated' : `superseded by ${supersessionTarget({ node })}`;
                findings.push({
                    code: 'stale_claim',
                    severity: 'warning',
                    nodeId: node.id,
                    relatedIds: dependents,
                    message: `Retired node ${node.id} (${state}) still has active dependents: ${dependents.join(', ')}.`
                });
            }
        }

        if (active && nodeOrigin({ node }) === 'authored' && node.confidence === 'low') {
            const hasSource = typeof node.source?.sourceId === 'string' && node.source.sourceId.trim().length > 0;
            const hasDerivedFrom = Array.isArray(node.derivedFrom) && node.derivedFrom.length > 0;
            const hasVerified = Array.isArray(node.verified) && node.verified.length > 0;
            const hasEvidence = supportedNodeIds.has(node.id);
            if (!hasSource && !hasDerivedFrom && !hasVerified && !hasEvidence) {
                findings.push({
                    code: 'unverified_low_confidence',
                    severity: 'warning',
                    nodeId: node.id,
                    message: `Authored node ${node.id} has low confidence with no source, derivedFrom, verification, or supporting evidence.`
                });
            }
        }
    }

    findings.sort((left, right) => compareFindings({ left, right }));
    for (const finding of findings) {
        counts[finding.code] = (counts[finding.code] ?? 0) + 1;
    }
    const ok = strict
        ? findings.length === 0
        : !findings.some((finding) => finding.severity === 'error');

    return { ok, asOf: asOfIso, findings, counts };
}

/**
 * Renders a compact Markdown summary of a `KnowledgeLintReport`, suitable for
 * CLI/agent output or inclusion in `log.md`.
 * @param {{report: KnowledgeLintReport}} arg0 -
 * @returns {string}
 */
export function renderLintReport({ report }) {
    const findings = Array.isArray(report?.findings) ? report.findings : [];
    const errors = findings.filter((item) => item.severity === 'error').length;
    const warnings = findings.filter((item) => item.severity === 'warning').length;
    const lines = [
        '# Knowledge Lint Report',
        '',
        `- **Status**: ${report?.ok ? 'PASS' : 'FAIL'}`,
        `- **As of**: ${report?.asOf ?? ''}`,
        `- **Findings**: ${findings.length} (${errors} ${errors === 1 ? 'error' : 'errors'}, ${warnings} ${warnings === 1 ? 'warning' : 'warnings'})`
    ];
    const countEntries = Object.entries(report?.counts ?? {});
    if (countEntries.length > 0) {
        lines.push(`- **Counts**: ${countEntries.map(([code, count]) => `${code}=${count}`).join(', ')}`);
    }
    lines.push('');
    if (findings.length === 0) {
        lines.push('No integrity issues found.', '');
        return lines.join('\n');
    }
    lines.push('## Findings', '');
    for (const finding of findings) {
        /** @type {string[]} */
        const refs = [];
        if (finding.nodeId) refs.push(`node \`${finding.nodeId}\``);
        if (finding.edgeId) refs.push(`edge \`${finding.edgeId}\``);
        if (finding.relatedIds?.length) refs.push(`related: ${finding.relatedIds.join(', ')}`);
        const suffix = refs.length > 0 ? ` (${refs.join('; ')})` : '';
        lines.push(`- **[${finding.severity}] \`${finding.code}\`**${suffix}: ${finding.message}`);
    }
    lines.push('');
    return lines.join('\n');
}

# REA — the shared reliability kernel

REA (Run / Evaluate / Adjust) is one small, provider-agnostic loop contract shared
by every execution engine in the SDK. It fixes the phases, the canonical record
types, the run state, the stop precedence, and the persistence shape so a chat
run, a DAG workflow, a state machine, a discussion swarm, the CLI launcher, and
the scheduler can all be inspected with the same vocabulary. Nothing in the
kernel makes a model call or chooses a provider.

The kernel is published from `merci-sdk/rea` and its stable names are also on
the root entry. The stateful layers built on it are `merci-sdk/session-service`,
`merci-sdk/team`, and the registry layer of `merci-sdk/workspace`.

---

## 1. The loop contract

### 1.1 Phases

`REA_PHASE` defines six phases. A phase is a **position in the loop**, not a
separate engine or an HTTP status.

| Phase | Meaning | Typical controller operation |
|---|---|---|
| `intent` | Capture the goal before deciding anything | `start()` records `run.started` and `intent.captured`, then moves to `reason` |
| `reason` | Plan, retry, or reconsider | `setPlan()`, retry via `beginAttempt()`, non-stop decisions return here |
| `act` | Select and execute one action | `selectAction()`, `startAction()` |
| `observe` | Record the result and usage/progress | `observe()`; memory updates may record here |
| `adjust` | Verify, reflect, or apply a decision's effect | `reflect()`, `runVerifiers()`, `requestApproval()`, `decide()`, `fail()` |
| `ended` | The run is terminal | a stopping `decide()` or `fail()` ends the run and records `run.ended` |

The normal forward path is `intent → reason → act → observe → adjust → ended`.
`reason` is re-entered for `continue`, `retry`, and `replan`; `adjust` is
re-entered for `compact`, `reground`, and `await_approval`. The phase is stored
on the `RunState` and stamped on every `LoopRecord` unless the record overrides
it.

`createReaRun(options)` is the controller. It owns `runId`, `state`, the
append-only `records` list, pending approvals, trajectory persistence, and the
`status`/`stopReason`/`endedAt` fields. Its public methods are `start`,
`setPlan`, `noteIteration`, `beginAttempt`, `selectAction`, `startAction`,
`observe`, `reflect`, `recordMemoryUpdated`, `runVerifiers`, `hasVerifiers`,
`requestApproval`, `resolveApproval`, `decide`, `fail`, and `snapshot` (plus the
`runId` and `isEnded` getters). `snapshot()` returns a deep copy of
`{ state, records, pendingApprovals }`; nothing in the snapshot is a live
reference.

### 1.2 Canonical record types and event names

`REA_RECORD_TYPE` has exactly twelve record types. Each maps 1:1 to an
`EVENTS.REA` event emitted with the record payload and the active `RunContext`.
The event registry holds 314 events in total; these twelve are the REA names.

| `REA_RECORD_TYPE` value | `EVENTS.REA` name | Recorded when |
|---|---|---|
| `run.started` | `rea:run_started` | `start()` begins a run |
| `intent.captured` | `rea:intent_captured` | the goal/constraints/success criteria are normalized |
| `plan.updated` | `rea:plan_updated` | a plan is set, replaced, or patched |
| `action.selected` | `rea:action_selected` | one action with a string `type` is chosen |
| `action.started` | `rea:action_started` | execution of the chosen action begins |
| `observation` | `rea:observation` | a result, usage, progress, or iteration is observed |
| `reflection` | `rea:reflection` | critique, verification, or a retry reflection is recorded |
| `memory.updated` | `rea:memory_updated` | a memory-distillation schedule/error boundary is recorded (current implementation; `KnowledgeComponent` saves are not yet recorded here) |
| `approval.requested` | `rea:approval_requested` | a human approval request is opened |
| `approval.resolved` | `rea:approval_resolved` | that request is approved or rejected |
| `decision` | `rea:decision` | `evaluateStop`-driven or retry/replan/stop decision is recorded |
| `run.ended` | `rea:run_ended` | the run becomes terminal |

`createLoopRecord({ run, type, payload, phase, seq, now })` validates that
`type` is one of the twelve and that `seq` is a positive integer, then returns
`{ seq, type, runId, parentRunId, sessionId, phase: phase ?? run.phase, at: now(), ...payload }`.
Reserved correlation keys (`seq`, `type`, `runId`, `parentRunId`, `sessionId`,
`phase`, `at`) are supplied by the factory; payload fields are additive.
Records are append-only for the life of a run; the trajectory store applies
retention to persisted snapshots and the controller keeps an in-memory tail
bounded by the same record cap.

### 1.3 `RunState` and `LoopRecord` shapes

`createRunState(options)` fills every default, is plain serializable, and is
the authoritative state object:

```js
{
  version: 1,
  runId, parentRunId, sessionId, threadId, ownerRunId, leaseId,
  leadId, workspaceId, objective,
  intent: { goal, constraints: [], successCriteria: [], origin },
  plan: null,
  phase: 'intent',
  iteration: 0,
  globalIteration: null,
  attempt: 1,
  startedAt, updatedAt, endedAt: null,
  limits: {
    maxIterations, maxFollowUps, maxConsecutiveEmpty, maxSchemaRetries,
    maxInboxTurns, maxElapsedMs, maxTotalTokens, maxBudgetUsd
  },
  completionPolicy: 'allow_unverified',
  usage: null, progress: null, budget: null, verification: null,
  status: 'running',
  stopReason: null, detail: null, failureClass: null,
  deliverableRef: null, trajectoryRef: null, error: null
}
```

`runId` is required and must be a non-empty string; `completionPolicy` must be
one of the two completion policies; timestamps are epoch milliseconds. Unknown
or absent optional values normalize to `null`, `[]`, or the safe default.
`intent.origin` defaults to `'host'`.

A `LoopRecord` is the flat, serializable shape:

```js
{
  seq, type, runId, parentRunId, sessionId, phase, at,
  ...payload // record-specific fields; never contains live objects
}
```

`LoopRecord` fields used by the operator run projection (`LoopRecordProjection`)
are scalar: `seq`, `type`, `runId`, `parentRunId`, `sessionId`, `phase`, `at`,
`reason`, `status`, `stopReason`, `decisionKind`, `failureClass`, `iteration`,
and `attempt`. The log/OTel allowlist is deliberately narrower and excludes
free text such as `reason`: it exports only bounded scalar REA keys (`seq`,
`phase`, `iteration`, `stopReason`, `decisionKind`, `failureClass`), allowlisted
probe statuses, and the technical `rea.action.type` / `rea.action.tool`
attributes for action records. Free-form payloads (action arguments,
observations, proposals, deliverable text, tool evidence) stay on the record
but are not exported through the operator run projection or the safe OTel
field mapping, and `reason` is never exported by OTel telemetry.

### 1.4 Statuses, stop reasons, decisions, completion policies

`REA_RUN_STATUS`:

| Status | Meaning |
|---|---|
| `running` | Active work in progress |
| `done` | Terminal success with required verification satisfied |
| `unverified` | Terminal success accepted without passing verification |
| `failed` | Terminal failure (budget, guardrail, cap, verification, no progress, error) |
| `aborted` | Explicit abort or human stop |
| `awaiting_human` | Blocked on an approval request |

`REA_STOP_REASON` is the closed vocabulary of stop reasons:
`human_stop`, `aborted`, `safety_block`, `budget`, `timeout`, `max_turns`,
`max_steps`, `max_replans`, `max_follow_ups`, `max_inbox_turns`, `verification`,
`no_progress`, `degraded_completion`, `completed`, `unverified_completion`, and
`error`.

`REA_DECISION_KIND` is the closed vocabulary of decisions: `continue`, `retry`,
`replan`, `compact`, `reground`, `await_approval`, and `stop`.

`REA_COMPLETION_POLICY` has two values:

- `verified_required` — a completion proposal that is not verified ends
  `failed` with `stopReason: 'verification'` and detail
  `'completion requires external verification'`.
- `allow_unverified` — a completion proposal that is not verified ends
  `unverified` with `stopReason: 'unverified_completion'`. This is the
  controller default; engines with a real completion gate configure their own
  policy or pass a verified proposal.

A degraded completion (for example a truncated or content-filtered chat answer)
is not a verified success even under `allow_unverified`: step 7 of the stop
policy maps it to `unverified` / `degraded_completion`.

### 1.5 Exact stop precedence (10 steps)

`evaluateStop({ run, signals, verification })` is pure and first-match-wins.
The order is the contract, not an implementation detail:

1. **Human stop / abort.** `signals.humanStopped || signals.aborted` →
   `{ stop: true, status: 'aborted', stopReason: signals.humanStopped ? 'human_stop' : 'aborted' }`.
   This wins even during verification.
2. **Safety block.** `signals.safetyBlocked` → `{ stop: true, status: 'failed', stopReason: 'safety_block' }`.
3. **Budget before deadline.** `signals.budgetExceeded` →
   `{ stop: true, status: 'failed', stopReason: 'budget' }`; otherwise
   `signals.deadlineExceeded` →
   `{ stop: true, status: 'failed', stopReason: 'timeout' }`.
4. **Structural caps.** `signals.structuralCap` →
   `{ stop: true, status: 'failed', stopReason, detail? }`, where `stopReason`
   is one of `max_turns`, `max_steps`, `max_replans`, `max_follow_ups`, or
   `max_inbox_turns`; a non-string or unknown reason maps to `max_turns` with
   the raw reason as `detail`.
5. **Verification failure.** `signals.verificationFailed` →
   `{ stop: true, status: 'failed', stopReason: 'verification' }`.
6. **No progress.** `signals.noProgress` →
   `{ stop: true, status: 'failed', stopReason: 'no_progress' }`.
7. **Completion proposal.** Only when `proposal?.kind === 'stop'` and
   `signals.unrecoverableError` is not set. `verified` is
   `proposal.verified === true || verification?.passed === true`.
   - `verified && !signals.degradedCompletion` → `done` / `completed`.
   - `signals.degradedCompletion` → `unverified` / `degraded_completion` with
     `detail: proposal.detail ?? proposal.reason`.
   - `run.completionPolicy === 'allow_unverified'` → `unverified` /
     `unverified_completion` with that same detail.
   - otherwise → `failed` / `verification` with detail
     `'completion requires external verification'`.
8. **Unrecoverable runtime error.** `signals.unrecoverableError` →
   `{ stop: true, status: 'failed', stopReason: 'error' }`.
9. **Non-stop proposal.** A present proposal whose kind is not `stop` must be
   one of `continue`, `retry`, `replan`, `compact`, `reground`, or
   `await_approval`; an invalid kind throws `ConfigurationError` with option
   `proposal.kind`. Otherwise it returns
   `{ stop: false, decisionKind: proposal.kind }`.
10. **No proposal.** `{ stop: false, decisionKind: 'continue' }`.

`controller.decide(...)` normalizes its inputs into these signals:
its own `signal` sets `aborted` unless `humanStopped` is already set;
`verification` sets `verificationFailed` when `passed === false` unless already
explicit; `progress.noProgress === true` sets `noProgress`;
`budget.exceeded === true` sets `budgetExceeded`; and a supplied `error` is
classified as `aborted`/`abort` signal, `budgetExceeded` for
`BudgetExceededError`, `safetyBlocked` for `GuardrailViolationError`,
`structuralCap { reason: 'max_turns' }` for `MaxTurnsExceededError`,
`verificationFailed` for `VerificationError`, and `unrecoverableError` for any
other error. A stop decision writes `decision` and `run.ended`, sets
`status`, `stopReason`, `detail`, `endedAt`, and enters phase `ended`. A
non-stop decision writes `decision` and updates the phase/status as described
in §1.1. `fail({ error, classification, humanStopped, verificationFailed })`
classifies directly: abort → `aborted`/`human_stop` or `aborted`; budget →
`failed`/`budget`; guardrail → `failed`/`safety_block`; max turns →
`failed`/`max_turns`; verification → `failed`/`verification`; any other error →
`failed`/`error`. `classification` is preserved as `failureClass`.

The chat adapter's `legacyFinishReasonFor({ decision, finishReason })` keeps
the existing finish-reason strings: completion/degraded reasons preserve the
existing `finishReason`; `aborted`/`human_stop` map to `'aborted'`; `budget` to
`'budget'`; `max_turns` to `'max_turns'`; `safety_block`/`timeout`/`no_progress`/
`verification`/`error` map to `'error'`. `throwForReaStop` throws only for hard
stop reasons (`human_stop`/`aborted` → `AbortedError`, `budget` →
`BudgetExceededError`, `safety_block` → `GuardrailViolationError`,
`timeout`/`no_progress` → `OrchestrationExhaustedError`, other hard reasons →
`MerciError` with the stop reason as code); completion, cap, verification, and
generic error stops return `undefined` so the engine keeps its existing error
path.

### 1.6 Verification, approvals, budget handles

Verification (`lib/agentic/rea/verification.mjs`):

- A verifier is `{ name, verify({ run, context, signal }) }`, returning
  `{ passed, failed?, evidence?, tokens? }` synchronously or asynchronously.
- `runVerifiers({ verifiers, run, context, signal })` runs sequentially,
  normalizes failures, and turns a thrown verifier into
  `{ name, passed: false, failed: [name], evidence: message, tokens: 0 }`; a
  verifier error never crashes the run.
- `createContractVerifier({ contract, name = 'contract' })` wraps existing
  `runCriteriaChecks` (criteria + judge) around the verifier contract.
- `createDeliverableVerifier({ session, name = 'deliverable', correctionPrefix })`
  wraps existing `validateDeliverable` / the session output schema.
- `controller.runVerifiers()` stores `state.verification`, enters `adjust`, and
  records a `reflection` with `kind: 'verification'`. A completion proposal
  marked `verified: true` or a passing `verification` feeds step 7 above.

Approvals (`lib/agentic/rea/approval.mjs`):

- `createApprovalRequest({ run, kind, payload, timeoutMs, idFactory, now })`
  returns `{ id, runId, kind, payload, timeoutMs, status: 'pending', requestedAt }`.
- `findPendingApprovals({ records, runId })` replays the request/resolved pairs
  in a record list and returns unresolved copies (used on resume).
- `resolveApprovalRecord({ request, approved, resolution, now })` returns the
  resolved request shape with `status: 'approved'|'rejected'` and `resolvedAt`.
- `controller.requestApproval(...)` sets `status: 'awaiting_human'` and records
  `approval.requested`; `resolveApproval(...)` records `approval.resolved`,
  returns to `running` when approved, and rejects unknown or already-resolved
  ids with `ConfigurationError` option `approvalId`. Existing
  `ApprovalCoordinator` / tool approval paths remain the waiter; engine gates
  bridge their existing coordinator to these records rather than creating a
  second wait loop. Chat tool approvals are not yet bridged into REA approval
  records, so examples do not claim them.

Budget (`lib/agentic/rea/budget.mjs`):

- `createLoopBudgetHandle({ controller, run, onStop })` wraps the existing loop
  budget controller as the single ledger owner. It exposes `admitStep`,
  `settle`, `release`, `chargeFailure`, `enforcePostStepCaps`,
  `assertCompactionBudget`, `recordCompactionUsage`,
  `invalidatePromptFloor`, and `snapshot`. `BudgetExceededError` from a guarded
  call invokes the optional `onStop` hook and is rethrown; the handle never
  keeps a second spend counter.

### 1.7 Trajectory store, limits, and events

`merci-sdk/rea` exports `LocalFileRunTrajectoryStore`,
`InMemoryRunTrajectoryStore`, and `TRAJECTORY_STORE_VERSION` (`1`). The store
contract is:

```js
{
  load(runId) -> Promise<{ version, runId, revision, updatedAt, state, records } | null>,
  append({ runId, record, state }) -> Promise<snapshot>,
  save({ runId, state, records? }) -> Promise<snapshot>,
  clear(runId) -> Promise<void>
}
```

`LocalFileRunTrajectoryStore({ dir = 'rea-runs', eventEmitter, scrubSecrets = true, now })`
writes one snapshot per run at `join(dir, storeFileNameFor({ id: runId, kind: 'run' }))`
with atomic replacement, a per-run file lock, corrupt-file quarantine, and
secret scrubbing before persistence. `InMemoryRunTrajectoryStore` mirrors the
contract with deep copies. A snapshot is
`{ version: 1, runId, revision, updatedAt, state, records }`; `revision`
increments on every append/save; `updatedAt` is an ISO string from the clock.
`append` appends one record and stores the current state; `save` replaces the
state and preserves existing records unless `records` is provided. The
controller currently leaves `RunState.trajectoryRef` as `null`; inspect a
persisted trajectory through `store.load(runId)` as the examples do.

Retention drops the oldest unprotected records until both caps hold while
protecting the opening `run.started`, `intent.captured`, and the latest
`run.ended` record (when present). The governing limits are
`rea_trajectory_max_records` (default 500) and `rea_state_max_bytes` (default
1,000,000; the registry has 327 bounded numbers in total). A truncation emits a
`CLIENT.WARNING` with code `REA_TRAJECTORY_TRUNCATED` and `{ dropped, kept }`; a
trajectory save failure emits `CLIENT.WARNING` code `REA_TRAJECTORY_SAVE_FAILED`
with `{ runId, error }` and never fails the run. The in-memory state remains
authoritative and the next successful write heals the snapshot. Corrupt files
are quarantined and treated as absent. Run ids are never used directly as file
names; `storeFileNameFor` rejects empty, `.`, and `..` ids.

Every record type maps to the corresponding `EVENTS.REA` event as listed in
§1.2. Engines keep emitting their existing legacy events; REA events are
additive and carry the active run context (`runId`, `parentRunId`, `sessionId`).

---

## 2. Sessions, Teams, and Workspaces

### 2.1 `SessionService` (`merci-sdk/session-service`)

`SessionService` is the durable session identity registry, checkpoint
delegator, and execution-lease layer. Construct it with:

```js
new SessionService({
  indexFile = 'sessions/index.json', // null keeps the registry in memory
  sessionStore = null,               // existing SessionStore (save/load, optional update/fork)
  inboxStore = null,                 // existing InboxStore (load/save, optional clear)
  claimStore = null,                 // explicit claim store; otherwise leaseDir or memory
  leaseDir = null,                   // when set, owns a file claim store
  eventEmitter = null,
  now = Date.now,
  leaseStaleMs = LIMITS.session_lease_stale_ms,
  leaseRenewMs = LIMITS.session_lease_renew_ms,
  cleanupCheckpointsOnRemove = false
})
```

`createSessionService(options)` is the factory. `SESSION_ROLE` is
`{ SESSION: 'session', LEAD: 'lead', WORKER: 'worker' }`; `SESSION_STATUS` is
`{ IDLE: 'idle', RUNNING: 'running', INTERRUPTED: 'interrupted', COMPLETED: 'completed', FAILED: 'failed', ARCHIVED: 'archived' }`.
`attachSessionLease({ session, sessionService, lease })`, exported only from
the subpath, attaches a borrowed lease descriptor (it refuses
`acquired === false`, never replaces an owned non-borrowed lease, and resolves
the record id from the descriptor, key, `_sessionServiceId`, or session id).

A `SessionRecord` is:

```js
{
  id, threadId, aliases: [],
  parentId: null, lineage: [],
  role: 'session', leadId: null, workspaceId: null,
  status: 'idle', outcome: null, archivedAt: null,
  createdAt, updatedAt,
  metadata: {},
  lastRevision: null,
  lease: null // or { leaseId, owner, rootRunId, acquiredAt }
}
```

**Identity, aliases, and lineage.** `create({ sessionId, threadId, parentId, role, leadId, workspaceId, metadata, aliases })`
assigns `id = sessionId ?? threadId ?? randomUUID()` and
`threadId = threadId ?? id`; both are registered as aliases along with any
supplied aliases. `ensureSession(...)` is the idempotent boundary used by
runtime and protocol adapters: it trims and validates ids, rejects a selector
that resolves to two different records (`identity_conflict`), registers a new
session/thread id as an alias on an existing record when one side matches, and
creates a new record only when neither matches. If the thread matches an
existing record while a new session id is supplied, that id becomes an alias
and `metadata.lastKnownSessionId` records it. Existing records merge metadata
and aliases without changing parent/role/lead/workspace; no-op calls do not
write or emit. `get`, `resolveId`, and `list` resolve aliases/thread ids to one
record; `list` hides archived records unless `includeArchived: true` or
`status: 'archived'`, sorted deterministically. `relink` validates parent
existence and cycles and recomputes `lineage = [...parent.lineage, parent.id]`.
`setRole`, `move`, `archive`, and `update` keep history/identity immutable:
`update` accepts only `status`, `outcome`, `role`, `leadId`, `workspaceId`,
`metadata` (shallow merge), and `archivedAt`, and an optional `leaseId` guard
turns a mismatched owner update into a no-op. An archived record cannot be
unarchived by an update.

**Metadata boundary and scrubbing.** `_reaMetadata` is the session property
carried into the record `metadata` by `runSession` at `ensureSession`; a plain
object is preserved, and changes made during a run are compared against the
last persisted metadata baseline at the async final update so only real changes
are written. `SessionService` validates that metadata is a plain object, deep
copies it, shallow-merges updates, scrubs secret-shaped values with
`scrubSecretsDeep` on every index write (and scrubs metadata/outcome on write),
and caps the serialized index at `rea_state_max_bytes` (1,000,000 by default,
the total bounded-number registry is 327). A corrupt index is quarantined and
treated as empty with a `SESSION_INDEX_CORRUPT` warning; aliases are rebuilt on
load and a duplicate alias pointing at two records throws `ConfigurationError`
option `alias`. There is no separate metadata length limit beyond the index
byte cap.

**Checkpoint delegation.** `saveCheckpoint`, `loadCheckpoint`,
`updateCheckpoint`, and `forkCheckpoint` delegate to `sessionStore` for the
record's `threadId`; a minimal store with only `save`/`load` works for the
first two and `updateCheckpoint`/`forkCheckpoint` throw `ConfigurationError`
options `update`/`fork` when the store does not expose them. `lastRevision` is
updated when the store result exposes a revision; a missing `sessionStore` on
save throws option `sessionStore`. The session service also adds two helpers:
`usesSessionStore({ store })` reports whether the service is configured with
that exact store (used by runtime checkpoint delegation), and an optional
`SessionStore.remove({ threadId })` lets `SessionService.remove()` best-effort
delete the checkpoint and journal sibling after canonical index finalization
when the service opts in with `cleanupCheckpointsOnRemove: true` (default
`false`); `LocalFileSessionStore` and `InMemorySessionStore` implement it,
while remove-less stores and default callers keep files for host cleanup.
`SessionService.fork()` uses the same optional capability to compensate a
non-overwrite post-fork index failure.

**Leases.** An execution lease uses the claim-store key `session:<canonicalId>`
(distinct from inbox keys and scheduler work-item keys) and the owner token
`<owner>:<leaseId>`. `acquireLease` returns a handle
`{ acquired, key, leaseId, owner, rootRunId, isLost(), check(), release() }`;
a denied acquisition returns the same shape with `acquired: false`. With
`leaseDir` set, the service creates a file claim store configured with
`leaseStaleMs` and `now`; otherwise it uses a single-process memory claim store;
an explicit `claimStore` is the host's policy. The service updates the record
`lease` and `status: 'running'`, emits `session:lease_acquired`, and starts an
unref'd heartbeat at `min(leaseRenewMs, floor(leaseStaleMs / 3))` when the
claim store supports refresh; losing the claim emits `session:lease_lost`.
`verifyLease` checks the record identity plus the claim store, and
`releaseLease` clears only a matching token, returning a `running` record to
`idle` (an archived record stays archived). `recover()` probes stale leases
and returns `{ released, interrupted }`, emitting `session:lease_released`
(reason `recover`) and `session:service_updated`.

**Removal and fork.** `remove({ sessionId, force })` requires an archived
record unless `force`, and refuses an active lease even with `force`
(`option: 'lease'`). Without an inbox store it deletes the record in one index
mutation. With an inbox store it reserves a structured `rm1.<uuid>.<expiresAt>`
token in the index before clearing rows, refuses concurrent removers and
leases while the reservation is active, refreshes the claim immediately before
the clear (a lost claim rolls back only its own marker and returns
`{ removed: false }` without clearing or emitting), and finalizes by reserved
canonical id + `threadId` after the clear. By default checkpoint and journal
files remain on disk for host cleanup; opting in with
`cleanupCheckpointsOnRemove: true` and a remove-capable store deletes them
best-effort after canonical index finalization (journal path uses
`journalThreadId` sanitization; both files are locked and preflight-validated
before deletion; cleanup failure warns and is not retried by the service once
the record is gone). `fork` requires the underlying store's `fork` (else
`ConfigurationError` option `fork`), calls the store fork first, then writes a
new root SessionRecord with `forkedFrom` metadata and inherited lead/workspace
ids; for `overwrite !== true` and a remove-capable store, a post-fork index
failure best-effort removes the newly forked checkpoint/journal and rethrows
the original error (a throwing compensation store may leave the orphan). It is
not a full cross-store transaction.

**Exports.** Root entry exports `SessionService`, `createSessionService`,
`SESSION_ROLE`, and `SESSION_STATUS`. The subpath exports those four plus
`attachSessionLease` (5 names); `attachSessionLease` is not a root export.

### 2.2 `TeamService` (`merci-sdk/team`)

`TeamService` is the lead/worker mechanism only: roster, assignments,
append-only decisions, reports, `objectiveRef`, and namespaced host extensions.
It never ships a policy or brief product. Construct it with
`createTeamService({ store, sessionService = null, eventEmitter = null, now = Date.now })`.

A `TeamRecord` is:

```js
{
  version: 1,
  leadId, revision,
  roster: [{ memberKey, parentSessionId, sessionId, nodeId, title, status,
             settled, tokens, cost, born }],
  assignments: [{ id, member, workRef, sentAt, supersededAt }],
  decisions: [{ id, at, topic, decision, reason, authority, supersedes, refs }],
  reports: [{ id, at, sessionId, state, text, artifacts }],
  objectiveRef: null,
  extensions: {},
  updatedAt
}
```

`TEAM_STATUS` is `{ RUNNING: 'running', DONE: 'done', ERROR: 'error', WAITING: 'waiting' }`.
Report states are `done`, `failed`, `waiting`, and `needs-decision`; decision
authority is `lead` or `user`. `normalizeTeamRecord` validates a plain record
and fills optional defaults; stored revisions increment on every actual write,
and every read returns a deep copy.

`TeamService` methods:

| Method | Contract |
|---|---|
| `getTeam({ leadId })`, `listTeam()`, `rosterFor({ leadId })`, `snapshot({ leadId })` | Read-only copies; `listTeam` returns sorted summaries with roster/report counts and open assignments |
| `createLead({ sessionId })` | With a `sessionService`, the session must exist, not be archived, and be a root session; promotes it to role `lead` and creates the empty TeamRecord if absent (idempotent, emits `team:created`) |
| `handOver({ sessionId, leadId, reparent = true })` | Target lead must exist as a lead; source must exist, not be archived, not already a lead, and not equal the target; relinks via `SessionService` (cycle/lineage checked), upserts the `local:<id>` roster entry, emits `team:handover` then `team:updated` |
| `attachWorker({ leadId, sessionId, parentSessionId = leadId, nodeId, title })` | Existing TeamRecord required; upserts by `memberKey` built as `<nodeId or 'local'>:<sessionId>`; with a service relinks role `worker`/`leadId` without changing `parentId`; emits `team:worker_attached` |
| `recordReport({ leadId, report })` | Validates state/text/artifacts; appends a report; matching roster entries update status/settled; emits `team:report_recorded` |
| `recordUsage({ leadId, sessionId, memberKey, tokens, cost, settled, status })` | Updates a matched roster entry's tokens/cost/settled/status; no match is `ConfigurationError` option `team`; no-op writes/emits nothing; emits `team:updated` |
| `assign({ leadId, member, workRef, id })` | Appends an assignment and supersedes open assignments for the same member; emits `team:assignment_recorded` |
| `addDecision({ leadId, input })` | Validates and appends a decision; `supersedes` must exist and not be superseded; a user-authority decision can only be superseded by another user-authority decision; emits `team:decision_recorded` |
| `updateExtension({ leadId, namespace, patch })` | `patch === null` deletes; otherwise shallow-merges a JSON object; rejects forbidden prototype keys and non-object values; emits `team:updated` |
| `setObjectiveRef({ leadId, objectiveRef })` | Sets or clears `objectiveRef`; emits `team:updated` |
| `resolveOwner({ sessionId })` | With a service, walks from a lead or a worker's `leadId`/`parentId` chain with cycle protection; without a service returns `null` |

Events are metadata-only (`leadId`, `revision`, ids, states, titles; no report
text, decision prose, work content, or extension values). `LocalFileTeamStore`
stores one file per lead via `storeFileNameFor` with atomic writes, a lock,
secret scrubbing, corrupt quarantine, and the `rea_state_max_bytes` cap;
`InMemoryTeamStore` mirrors it. The spawn lifecycle helpers
`registerSpawnWorker` and `settleSpawnServices` (subpath only) are non-fatal
hooks called at existing async spawn boundaries; synchronous spawn functions
keep their return shapes.

**Exports.** Root entry exports exactly `TEAM_STATUS`, `TeamService`,
`createTeamService`, and `LocalFileTeamStore`. `merci-sdk/team` exports those
plus `TEAM_VERSION`, `normalizeTeamRecord`, `TEAM_STORE_VERSION`,
`InMemoryTeamStore`, `registerSpawnWorker`, and `settleSpawnServices` (10
names).

### 2.3 `WorkspaceRegistry` (`merci-sdk/workspace`)

`WorkspaceRegistry` wraps an existing `WorkspaceManager` with a project-keyed
durable record store, cross-process active-run claims, and session binding. It
is additive: the manager's files, markers, and path guards are unchanged. The
registry is exported only from `merci-sdk/workspace`; there are no workspace
registry names on the root entry.

**Project identity.** `resolveProjectIdentity({ strategy, root, repoRoot, manager, signal })`
returns `{ projectId, repoRoot, canonicalSource }`. `directory` hashes the
canonical real path of `root` as `dir_` plus 24 hex characters and reports
`repoRoot: null`. `git-worktree` requires `repoRoot`, resolves the repository's
common git dir (from the manager cache or `probeRepo`), and hashes its canonical
real path as `git_` plus 24 hex characters; the main repository and every
linked worktree share that identity. Missing or invalid paths reuse
`WorkspaceError` reasons `not_directory`, `not_repo`, or `git_failed`.

**Records and methods.** A `WorkspaceRecord` has
`{ workspaceId (= key), projectId, repoRoot, strategy, key, path, workItemId,
identifier, ownerId, ownerSessionId, leadId, branch, baseRef, status,
createdAt, updatedAt }`; status is `pending`, `ready`, or `failed`. Methods:

- `ensure`, `beforeRun`, `afterRun`, `remove` delegate to the manager and keep
  the record aligned. `ensure` upserts `pending`/`ready`/`failed` with derived
  key, owner, baseRef, branch, repoRoot, and the existing bindings preserved;
  `beforeRun` acquires `workspace:<projectId>:<key>` from the claim store and
  fails with `WorkspaceError` reason `in_use` when held; `afterRun` always
  releases its claim even when the manager throws; `remove` serializes per key
  and deletes the record only when the manager reports removed/missing,
  retaining refusals (`in_use`, `dirty`, `not_empty`, `unreachable_head`).
- `list`, `get`, `forSession`, `sessionFor`, `createForSession` are the read and
  convenience entry points, returning deterministic sorted data.
- `bindSession({ workspace, sessionId, leadId })` updates the attached
  `SessionService` `workspaceId` before writing the registry record;
  `unbindSession` clears the session `workspaceId` and matching records;
  `moveSession` re-binds and changes registry/session bindings only (it does
  not move files or create git worktrees for the host).
- `refresh({ projectId, signal })` and `cleanupOrphans` reconcile registered
  records only: they drop missing paths, mark invalid identity/path records
  `failed` and emit `PATH_REJECTED` (`reason: 'record_identity_invalid'`), use
  the filesystem/git union for worktrees, and never adopt unregistered
  directories or worktrees. `recover({ projectId, signal })` releases its own
  claims, probes stale `workspace:<projectId>:<key>` claims, then runs
  `cleanupOrphans` (which calls `manager.prune()`).

`LocalFileWorkspaceRegistryStore` and `InMemoryWorkspaceRegistryStore` follow
the same store pattern as teams: one JSON envelope per project
(`WORKSPACE_REGISTRY_STORE_VERSION = 1`), atomic writes, lock, secret scrubbing,
corrupt quarantine, and `rea_state_max_bytes`. The registry uses the claim
store's `workspace:<projectId>:<key>` namespace; a durable file claim store must
be supplied explicitly (for example under `registryDir/claims`) to coordinate
across processes.

**Exports.** `merci-sdk/workspace` exports exactly 12 names:
`workspaceKeyFor`, `resolveWorkspacePath`, `isInsideRoot`, `WORKSPACE_HOOKS`,
`WorkspaceManager`, `WORKSPACE_STRATEGIES`, `createWorkspaceTools`,
`resolveProjectIdentity`, `WORKSPACE_REGISTRY_STORE_VERSION`,
`LocalFileWorkspaceRegistryStore`, `InMemoryWorkspaceRegistryStore`,
`WorkspaceRegistry`. None is re-exported from the root entry.

---

## 3. Engines, surfaces, and integration inventory

### 3.1 Surface mapping

Every loop in the SDK shares the kernel contract. The classification below
says where the kernel stops and the existing engine or host surface begins.

| Surface | Classification | Kernel contract and integration |
|---|---|---|
| Chat / agentic loop (`agentic-core.mjs`, `chat-runtime.mjs`, `chat-adapter.mjs`) | **kernel adapter** | `createChatReaRun`, `chatIntentFromMessages`, `finishChatRun`, `legacyFinishReasonFor`, `throwForReaStop`; `session._lastReaRun` / `getLastReaRun()` are additive; `run()` return values, finish reasons, legacy events, and checkpoint shape are unchanged |
| DAG / planning (`WorkflowExecutor`, planner, evaluator) | **kernel adapter** | accepts `rea?: { trajectoryStore, trajectoryDir, completionPolicy, verifiers }`; plan updates, per-step action/observe, evaluator reflections and replan decisions, approval bridges, structural caps, and verified completion map to one run; optional `reaRunId` in TaskState |
| StateMachine | **kernel adapter** | accepts `rea`, `sessionService`, `reaLease`; node actions/observations/verify retries, replans, no-progress, caps, abort, and completion gates map to runs; `save`/`load` keep legacy payload compatibility with optional `reaRunId` |
| Discussion (`DiscussionSession`) | **kernel adapter** | accepts `rea`; turns are actions/observations, judge/aggregate are reflections/decisions; `save()` returns versioned JSON and `DiscussionSession.load` restores it; scheduler resume is opt-in via `discussionResume` |
| Scheduler / runner (`WorkScheduler`, `createEngineRunner`) | **outer control plane** | the scheduler owns ticks, claims, retries, parking, budgets, and stop; each attempt's engine run is a child of the attempt `RunContext`; runner options include `reaTrajectoryStore`, `reaCompletionPolicy`, `sessionService`, `teamService`, `workspaceRegistry`, `discussionResume` |
| Orchestration / facade (`createOrchestration`) | **outer control plane** | wires policy, scheduler, workspace, operator, and the optional services/registry; forwards REA options, validates conflicts, and keeps defaults unchanged |
| CLI launcher (`AgentLauncher`) | **kernel adapter** | keeps its interactive tool-request suspend/resume loop; accepts `rea`, exposes `withRea`/`getLastReaRun`, records iterations/actions/observations/decisions; commands and plugin branches create no run |
| Memory distillation (`maybeDistill`, `fireAndForgetDistill`) | **leaf adapter** | accepts an optional `reaRun`; records `memory.updated` scheduled/error boundaries; remains non-fatal and uses the existing memory manager as the bounded sub-step |
| Support planner / StateMachine retries (`structuredLlmCall`, `WorkflowPlanner`, `StateMachine.plan`) | **leaf adapter** | accept optional `reaRun`/`runContext` and record retry reflections under the parent run; retry caps and errors are unchanged |
| Operator HTTP (`createOperatorHttpHandler`) | **transport adapter** | optional synchronous `getReaSnapshot` provider exposes read-only projections over existing operator routes; never imports or calls services; see §3.3 |
| ACP (`createAcpAgent`) | **transport adapter** | optional `sessionService`, `trajectoryStore`, and opt-in `loadSession`; maps protocol ids to `acp:<id>` SessionRecords; protocol behavior is unchanged without options |
| MCP server (`createMcpServer`, `createMcpHttpHandler`) | **transport adapter** | optional `sessionService`/`trajectoryStore`; stateful HTTP lifecycle queue creates/archives `mcp:<id>` records; stateless and stdio create none; wire/task schemas are unchanged |
| A2A server (`createA2AServer`) | **transport adapter** | optional `sessionService`/`trajectoryStore`; task creation ensures `a2a:<taskId>`, state transitions settle the record, cancel is settled, skill context gains additive keys only when supplied |
| Agent YAML (`applyAgentSpec`, `agents`) | **leaf adapter** | `applyAgentSpec` stays synchronous and sets `_reaMetadata.agentName`; `runSession` persists metadata at the async ensure/update boundary |
| Evals (`runEvals`) | **leaf adapter** | optional `rea` option; forwards it only when non-null; adds `runId`, `trajectoryRef`, and `reaStatus` to a case result only when the case session exposes a readable `getLastReaRun()` snapshot |
| OpenTelemetry / event logger (`attachEventLogger`, `createOtlpExporter`, `otelAttribute`) | **unchanged contract** | all twelve `rea:*` names are canonicalized and logged; existing exporter turns them into span events on the active span with unchanged parentage and safe allowlisted attributes; no free text |

### 3.2 Surface inventory checklist

- [ ] Chat adapter: legacy `run()`, `finishReason`, events, and checkpoint shape unchanged; `getLastReaRun()` is additive.
- [ ] DAG/planning: `rea` option accepted; plan/step/evaluator records and replan decisions present; existing approvals remain the single waiter.
- [ ] StateMachine: `rea` option accepted; verify/no-progress/caps/completion records; legacy save/load compatible.
- [ ] Discussion: `rea` option accepted; versioned checkpoint save/load; `discussionResume` defaults off and rejects without prerequisites.
- [ ] Scheduler/runner: attempt child runs carry `parentRunId`; new runner options validated; claims/retries/parking unchanged.
- [ ] Orchestration/facade: REA options forwarded with conflict checks; default wiring unchanged.
- [ ] CLI launcher: interactive loop records phases/decisions; commands unchanged.
- [ ] Memory distillation: `memory.updated` boundaries recorded without becoming fatal or owning a second stop policy.
- [ ] Support planner / StateMachine retries: retry reflections attached to the parent run, caps unchanged.
- [ ] Operator HTTP: provider absent → `404`; provided snapshot validated/projected; no events or service calls; ring prefixes include `rea:` and `team:`.
- [ ] ACP: `acp:` id mapping; new/fork/delete/close/load lifecycle only with `sessionService`; load opt-in and fail-closed.
- [ ] MCP: stateful HTTP lifecycle queue/flush; stateless and stdio create no records; task wire schema unchanged.
- [ ] A2A: `createA2AServer` ensure/mapping/settlement; HTTP handler and task retention unchanged; additive skill ctx keys only when supplied.
- [ ] Agent YAML: `applyAgentSpec` synchronous with `_reaMetadata.agentName`; `runSession` persists changed metadata only.
- [ ] Evals: `rea` forwarded only when set; additive snapshot fields only when available and guarded.
- [ ] OTel/event logger: all `EVENTS.REA` captured; safe scalar/technical attributes only; no parentage or free-text leakage.

### 3.3 Operator HTTP additions

`createOperatorHttpHandler` accepts an optional synchronous
`getReaSnapshot` function. It is additive and read-only:

- **Absent provider.** `getReaSnapshot` omitted or `null` means the REA routes
  are inactive: every deep `{basePath}/rea/...` path is `404 not_found`
  regardless of method. A bare `{basePath}/rea` keeps its existing
  one-segment item-alias behavior.
- **Invalid option.** A supplied non-null non-function value rejects
  construction with `ConfigurationError` and option
  `invalid_get_rea_snapshot`.
- **Routes.** `GET {basePath}/rea/sessions` lists sessions; `GET
  {basePath}/rea/sessions/:id` looks up a session by `id`, `threadId`, or
  alias; `GET {basePath}/rea/runs/:id` looks up a run by provider map key or
  `runId`; `GET {basePath}/rea/workspaces` lists workspaces; `GET
  {basePath}/rea/teams/:id` looks up a team by `leadId`.
- **Precedence and errors.** Host allowlist first (`403 forbidden_host`), then
  route match, then method (`GET` only; wrong method on a recognized REA path
  is `405 method_not_allowed` with `Allow: GET`), then identifier decoding
  (`400 invalid_identifier` for empty, trailing slash, extra `/`, malformed
  percent escape, or decoded `/`), then snapshot read/project/lookup. Missing
  ids return `404 item_not_found`. A provider that throws, returns `null` or a
  non-object/array, returns a Promise/thenable (rejection swallowed), or
  exposes a throwing getter returns `503 snapshot_unavailable`; no partial
  response is written. Unknown paths under `{basePath}/rea/` are `404
  not_found`.
- **Normalization.** Missing top-level `sessions`, `workspaces`, `teams`, and
  `runs` default empty. Non-array lists normalize to `[]`. `runs` accepts an
  array (entries must be plain objects with string `runId`; duplicate ids are
  last-wins) or a plain map (values must be plain objects with string `runId`);
  any other value is malformed → `503`.
- **Exact projections.** Fields are explicit allowlists in
  `lib/agentic/operator/view.mjs`; extra source fields are dropped. Session:
  `id, threadId, aliases, parentId, lineage, role, leadId, workspaceId, status,
  outcome, archivedAt, createdAt, updatedAt`. Run: `runId, parentRunId,
  sessionId, status, stopReason, phase, iteration, attempt, startedAt,
  endedAt, trajectoryRef, records`; each record is scalar-only (`seq, type,
  runId, parentRunId, sessionId, phase, at, reason, status, stopReason,
  decisionKind, failureClass, iteration, attempt`). Workspace: `workspaceId,
  projectId, strategy, key, path, ownerId, ownerSessionId, leadId, branch,
  baseRef, status, createdAt, updatedAt`. Team: `leadId, revision,
  updatedAt, roster, assignments, decisions, reports, objectiveRef` with the
  roster/assignment/decision/report fields from §2.2 (version and extensions
  are never projected). Timestamps use the existing `toIso` conversion; one
  `generatedAt` clock read is used per response. `statusPath` equal to or under
  `{basePath}/rea` is rejected at construction with `status_path_collision`
  while the provider is supplied.
- **Ring prefixes.** The default ring prefixes are the existing eight
  (`scheduler:`, `work_item:`, `workspace:`, `workflow_policy:`, `workflow:`,
  `plan:`, `state_machine:`, `discussion:`) plus `rea:` and `team:`. The
  `rea:`/`team:` additions also extend the operator ring's fixed field
  allowlist with `leadId`, `revision`, `status`, `seq`, `phase`, `stopReason`,
  `decisionKind`, and `iteration` alongside the existing fields; `reason` is
  allowed for non-`plan:` records in the ring but is not exported by OTel
  telemetry. Non-allowlisted payload fields are dropped; the new routes emit
  no events and never call `SessionService`, `TeamService`, or
  `WorkspaceRegistry`.

The full operator route, envelope, error, and security contract is in
[`docs/OPERATOR_API.md`](OPERATOR_API.md).

### 3.4 Protocol adapter additions: ACP, MCP, A2A

**ACP (`createAcpAgent`).** Signature options add `sessionService = null`,
`trajectoryStore = null`, and `loadSession = false` (a non-boolean non-null
value rejects as option `load_session`). Protocol ids stay the raw ACP id;
SessionRecords use `sessionId = threadId = 'acp:' + acpId`. Without
`sessionService`, `createSession` receives the existing raw id and all behavior
is unchanged. With `sessionService`:

- `createSession` receives `{ sessionId: 'acp:' + id, cwd, parentSessionId }`.
- `session/new` awaits `ensureSession({ sessionId: 'acp:' + acpId, threadId:
  'acp:' + acpId, metadata: { acpId, cwd } })`; an ensure failure removes the
  inserted state and rethrows. The response remains `{ sessionId: acpId }`.
- `session/fork` makes one store fork through `sessionService.fork(...)` when
  the service has a store and the store supports fork; stale `metadata.acpId`/
  `cwd` are updated while retaining `forkedFrom`. Without a store or fork
  support it creates the new record with `parentId: 'acp:' + sourceId` and
  `metadata: { acpId, cwd, forkedFrom }`; it never calls `forkCheckpoint`
  separately.
- `session/delete` and `session/close` keep local drop/abort behavior, then
  archive the existing `'acp:' + requested` record when it exists and still
  return `{}` when it does not.
- `session/load` stays advertised `false` and keeps the existing unknown-id
  error by default. It is enabled and advertised `true` only when
  `loadSession === true` **and** `typeof createSession === 'function'` **and**
  `sessionService` is supplied. The opt-in handler resolves the `'acp:' +
  requested` record (missing → `RequestError.invalidParams`), restores state
  from `record.metadata.cwd`/parent, calls `sessionFor`, then awaits
  `loadCheckpoint()`; a missing or throwing checkpoint loader removes the
  inserted state and fails closed with
  `RequestError.invalidParams('Session checkpoint could not be loaded.')`.
- `trajectoryStore` is accepted for surface parity and retained; ACP does not
  create loops or change protocol payloads. `session/list` remains in-process
  only.

**MCP (`createMcpServer`, `createMcpHttpHandler`).** Both accept optional
`sessionService` and `trajectoryStore` validated as null/omitted or a non-array
object (non-object/array rejects with option `sessionService` or
`trajectoryStore`). `createMcpServer` (stdio) accepts them for parity and
creates no records; its wire capabilities/schemas are unchanged. For stateful
Streamable HTTP (the 2025 session model):

- Each handler owns an ordered `lifecycleQueue` initialized to resolved. When a
  session id is initialized it enqueues
  `ensureSession({ sessionId: 'mcp:' + id, threadId: 'mcp:' + id, metadata: { mcpSessionId: id } })`.
  The synchronous MCP callback only enqueues and never awaits.
- Every close path (`evictSession`, `sweepSessions`, `onsessionclosed`,
  `transport.onclose`, and `close()`) enqueues `archive({ sessionId: 'mcp:' + id })`.
  Per-id dedupe prevents duplicate archives from close/onclose; re-ensure after
  an archive clears the archived flag; FIFO ordering keeps ensure before
  archive for the same id.
- A queue-step failure emits an `sdkWarn` with prefix `MCP` and stable code
  text `MCP_SESSION_SYNC_FAILED` (no secrets or prompt text) and keeps the
  chain resolved so no request or flush rejects because of lifecycle sync.
- Returned handles expose `flushLifecycle(): Promise<void>` resolving after the
  current queue tail. Stateful `close()` stops the sweep timer, enqueues
  archives for current sessions, closes transports/servers, then awaits the
  queue before resolving. Modern 2026 stateless and legacy stateless modes
  create no SessionRecords and expose a resolved `flushLifecycle()`.
- MCP task `metadata` wire fields are **not** added; task-store/client wire
  shapes stay unchanged. Tool execution correlation remains via `runContext`.

**A2A (`createA2AServer` only).** `createA2AServer` accepts optional
`sessionService` and `trajectoryStore` with the same validation; the HTTP
handler (`createA2AHttpHandler`) signature and behavior are unchanged and it
creates no tasks. When `sessionService` is supplied:

- A newly created task (after capacity/ownership checks, before the skill runs)
  awaits `ensureSession({ sessionId: 'a2a:' + taskId, threadId: 'a2a:' + taskId,
  metadata: { a2aTaskId: taskId, contextId, skillId } })`. Ensure errors are
  warned via `sdkWarn` prefix `A2A` and never alter task creation.
- Task states map to SessionRecords using case-insensitive uppercase,
  lowercase, hyphen, and underscore aliases: `submitted`/`working` → `running`;
  `input-required`/`auth-required` → `interrupted`; `completed` → `completed`
  with `outcome: 'completed'`; `failed`/`rejected` → `failed` with
  `outcome: 'failed'`; `canceled`/`cancelled` → `interrupted` with
  `outcome: 'canceled'`; unknown states leave the record unchanged.
- Settlement is awaited inside `runSkill` after the task state is stored,
  after cancel marks the task canceled, and after any transition that changes
  state, guarded so a stale in-flight result cannot overwrite a newer terminal
  state. Settlement errors are caught/warned and never change the task result
  or protocol response.
- `skill.execute(args, ctx)` keeps `{ signal, taskId, contextId, agentContext }`
  and adds `sessionService` and `trajectoryStore` only when those options were
  supplied (no `undefined` keys otherwise).
- Task retention (`forgetTask`), cap pruning, and TTL expiry never delete or
  archive SessionRecords; records persist after the task is forgotten. Task
  state never leaks into wire responses.

### 3.5 Agent YAML, evals, and observability additions

**Agent YAML.** `applyAgentSpec({ session, spec, toolbox, allowDangerous })`
remains synchronous and returns the session. It preserves an existing plain
`session._reaMetadata` object and sets `agentName: spec.name` (the normalized
spec's top-level `name`; a non-object value is replaced by `{ agentName }`).
It makes no service call and works on sessions without id/thread or service.
`runSession` passes `metadata: session._reaMetadata` to `ensureSession` and,
at its existing final update, writes changed metadata only when a deep
comparison against the last persisted baseline differs; a borrowed lease or a
run without a service keeps its existing behavior. `toTaskAgent` is unchanged.

**Evals.** `runEvals({ cases, makeSession, scorers, concurrency, signal, rea = null })`
validates that a non-null `rea` is a non-array object (else
`ConfigurationError` option `rea`). When `rea` is non-null, `makeSession`
receives `{ evalCase, index, rea }`; when null, it receives the existing
`{ evalCase, index }` shape. After a case run resolves or rejects, the runner
calls `session.getLastReaRun()` when it is a function, guarded so a throwing
method/getter never fails the case. Only when the result is a non-null
non-array object are three additive top-level case result keys present:
`runId` (state `runId` string, else first record's `runId`, else `null`),
`trajectoryRef` (state `trajectoryRef` string or `null`), and `reaStatus`
(state `status` string or `null`). Without such a snapshot, the existing result
keys are unchanged.

**OpenTelemetry and the event logger.** `canonicalEventNames()` includes all
twelve `EVENTS.REA` names; `attachEventLogger` captures `rea:*` events on plain
and Merci event emitters without changing logger behavior. The OTLP exporter
keeps `rea:*` events as span events on the active span with the same
`traceId`/`spanId`/`parentSpanId` and no new spans; `runId`, `sessionId`,
`status`, and `attempt` flow only through the existing allowlist. Safe REA
scalar metadata (`seq`, `phase`, `iteration`, `stopReason`, `decisionKind`,
`failureClass`) maps through `otelAttribute`; for
`rea:action_selected`/`rea:action_started` records carrying a plain `action`
object, only the technical `action.type` and a technical-shape-valid
`action.tool`/`action.name` are flattened as computed attributes
`rea.action.type` and `rea.action.tool`. Free-text `reason`, prompts, action
arguments/content, URLs, and arbitrary objects are dropped. Live chat emits
its opening (`run.started`/`intent.captured`) and closing
(`decision`/`run.ended`) REA records around its `run:start`/`run:end` hooks;
the exporter can therefore place those outside the `invoke_agent` span as
standalone spans. They keep the same trace and safe allowlisted scalar/action
attributes; example 22 asserts the aggregate exported stream rather than a
fixed span count. The operator ring separately allows scalar `reason` for
non-`plan:` records; that ring field is not an OTel attribute.

---

## 4. Migration and compatibility notes

- **Additive APIs and options.** Every 0.31 addition is additive:
  `rea` options on engines/runner/launcher/evals, `withRea`/`getLastReaRun`,
  `withSessionService`/`withTeam`/`withWorkspaceRegistry`, optional operator
  `getReaSnapshot`, optional protocol `sessionService`/`trajectoryStore`, ACP
  `loadSession` (default `false`), and `reaTrajectoryStore`/
  `reaCompletionPolicy`/`teamService`/`discussionResume` on the runner/
  orchestration facade. Existing callers that omit them see identical behavior.
- **Legacy `run()` / `finishReason` / checkpoints.** The chat `run()` result,
  its `finishReason` values, legacy `run:*`/`step:*`/`tool:*`/`session:*`/`phase:*`
  events, and the legacy checkpoint shape continue to load and behave as
  before. `session._lastReaRun` and `getLastReaRun()` are additive; `rea/*`
  events are additive; optional `reaRunId`/`rea` state in DAG/StateMachine/
  Discussion checkpoints is omitted when unused.
- **Opt-in discussion resume.** `DiscussionSession.save()` now emits a
  versioned JSON string and `DiscussionSession.load({ json, options, agents })`
  restores it. The scheduler keeps `discussion_no_resume` as the default
  rejection when `engine: 'discussion'`, `store`, and `resume: true` are used
  without opt-in; `discussionResume: true` requires `engine: 'discussion'`,
  `store`, and `resume: true` (errors `discussionResume_engine` /
  `discussion_resume_unavailable`), and `resume: false` skips load.
- **Operator routes are opt-in.** The REA routes exist only when
  `getReaSnapshot` is supplied. Without it the route matcher is inactive and
  deep `/rea/...` paths are ordinary `404 not_found`. Existing routes, status
  shapes, refresh behavior, and envelopes are unchanged. Ring defaults append
  `rea:` and `team:` while preserving the existing eight prefixes.
- **Protocol adapters are opt-in.** ACP, MCP, and A2A change no wire payloads
  or schemas; the only observable difference is records and settlement when a
  service is supplied. ACP `session/load` is fail-closed and advertised only
  when all three prerequisites are present. MCP task metadata stays off the
  wire. A2A retention never deletes records. Skill context keys appear only
  when the corresponding option was supplied.
- **Exports and versions.** 0.31 adds three public subpaths — `./rea`,
  `./session-service`, and `./team` — and adds the registry layer
  (`WorkspaceRegistry` and its stores) to `./workspace`. Stable REA,
  `SessionService`, and `TeamService` names are also re-exported from the root
  entry. The event registry holds 314 events (29 added in 0.31: 12 `rea:*`,
  7 `team:*`, 6 `session:*` service/lease, and 4 `workspace:*` registry) and
  327 bounded numbers (4 added in 0.31: `rea_trajectory_max_records`,
  `rea_state_max_bytes`, `session_lease_stale_ms`, and
  `session_lease_renew_ms`). Workspace registry names remain subpath-only, and
  legacy backend subpaths remain importable. `require(esm)` works for the root
  and these subpaths on supported Node versions.
- **Old writers and shared stores.** Session removal protection assumes
  same-version writers sharing the same index file and, for cross-process
  claims, a shared file claim store (`leaseDir` or explicit `claimStore`). Old
  writers or unshared in-memory claim stores are not protected; see §5.
- **Legacy store file names and `index`.** Existing `sessions.mjs` and
  `inbox-store.mjs` files keep their historical names and are not migrated for
  Unicode normalization or case; new stores use hashed `storeFileNameFor`
  names. A thread id called `index` is reserved in a shared `sessions/`
  directory because `sessions/index.json` is the registry index; hosts can
  choose another `indexFile` or store directory. See §5.
- **Workspace registry is optional.** Default orchestration without
  `workspaceRegistry` creates no registry files; the registry wraps the
  existing manager and leaves its markers and path guards unchanged. Session
  binding is explicit (`bindSession`/`unbindSession`/`moveSession`), with no
  automatic close hook.
- **Session and workspace hardening additions.** Additive only: `SessionStore` gains an
  optional `remove({ threadId })` capability implemented by the built-in
  `LocalFileSessionStore`/`InMemorySessionStore` (journal-sanitized sibling
  path, both-file preflight and collision/corrupt fail-closed, concurrent
  key/file locking); `SessionService` gains an opt-in
  `cleanupCheckpointsOnRemove` constructor option (default `false`) so
  `remove()` best-effort cleans up checkpoint + journal files after canonical
  index finalization only when enabled and the store supports it;
  `SessionService.fork()` compensates a failed post-fork index write for
  non-overwrite, remove-capable stores; `SessionService.usesSessionStore({ store })`
  lets `runSession` delegate checkpoint writes to the service (updating
  `lastRevision` for update-capable stores) only when the service owns the
  session's store and its record thread matches the session thread;
  `continueSpawn` / `foldBankedUsageBeforeUnbank` suppress an unchanged
  un-banked live usage baseline, treat same-ref mutation as replacement of the
  prior banked turn (new usage object per turn), and keep new objects additive
  so early continuation failures neither double-count nor re-bank. Beyond the
  three subpaths listed above, these hardening additions introduce no event,
  limit, root/package export, protocol or wire change.

---

## 5. Carried residual caveats

These are the compatibility boundaries carried by the 0.31 REA integration.
Each is safe by default and documented rather than hidden behind a new
protocol; some were narrowed or closed as noted, and the remaining boundaries
are explicit.

- **CL-A — old or unshared-claim writers.** Inbox-backed `remove()` holds the
  shared `session:<canonicalId>` claim key and an index `pendingRemovals` token
  to coordinate with same-version services. Old writers that ignore
  `pendingRemovals`, or services using separate/unshared claim stores, can
  bypass the reservation. Use the same store version and a shared `leaseDir` or
  file claim store (or an explicit shared `claimStore`) for cross-process
  safety. No protocol bump or new marker format was introduced.
- **CL-B — bounded frozen-remover window.** A structured removal token is
  `rm1.<uuid>.<expiresAt>` (epoch-ms expiry from `leaseStaleMs`), with a
  heartbeat while the inbox clear runs. Immediately before clearing,
  `remove()` refreshes the claim; an explicit `false` stops the heartbeat,
  rolls back only its own marker, clears nothing, emits nothing, and returns
  `{ removed: false }`. A remover that freezes between that final refresh and
  the inbox clear can still be overtaken after expiry; this bounded window
  remains documented and is accepted.
- **CL-C — legacy non-`rm1` tokens are non-expiring.** Token classification
  trims surrounding whitespace, so whitespace-prefixed `rm1.*` tokens are
  structured (expire, do not block leases, and are cleaned by `recover()`), and
  malformed `rm1` tokens are non-blocking and recover-cleaned. True legacy
  strings that do not parse as `rm1` remain byte-preserved and non-expiring;
  a retry `remove()` can take over expired or legacy markers.
- **CL-D — post-completion usage reconciliation is manual.** A third-party
  mutation of `_lastRunUsage` after completion, with no later hook or
  settlement, is not intercepted automatically. Reconcile it by calling the
  existing exported `settleSpawnServices` (or `continueSpawn`), which replaces
  per-session usage idempotently and does not double count. No property
  interception was added. 0.31 closed the transient un-bank window: after
  `continueSpawn` un-banks a session, an unchanged old live `_lastRunUsage`
  baseline is not double-counted by getters/settlement and is not re-banked if
  an early failure occurs before the next turn produces new usage; in-place
  mutation of that prior-turn object replaces the last banked contribution,
  a restored old object is suppressed, and a new object (even with identical
  numeric values) counts as a new turn once. SpawnSession implementations must
  allocate a new usage object per new turn; in-place mutation of a previously
  banked object is treated as a reconciliation/replacement of that prior turn.
  0.31 narrowed this boundary as described above; the manual reconciliation
  path remains for third-party mutations after completion.
- **R-6 — `drainInbox()` uses the inbox lease only.** Draining inbox rows does
  not acquire a session lease; changing that would alter existing
  concurrency/event semantics. The inbox lease and its key remain unchanged.
- **D-6 — legacy store file names.** `sessions.mjs` and `inbox-store.mjs`
  keep their historical filenames with no NFC/case-unicode migration. New
  stores (run trajectories, session index, team store, workspace registry)
  use `storeFileNameFor` hashed names. No migration runs automatically.
- **M-1 — reserved `index` thread id.** `sessions/index.json` is the session
  registry index in the default `sessions/` directory, so the thread id
  `index` is reserved there; `LocalFileSessionStore` skips that envelope when
  listing. Hosts needing that id or isolated indexes should configure a
  different `indexFile` or store directory.
- **M-11 — fork has no cross-store transaction (narrowed).**
  `SessionService.fork` calls the underlying store fork first and then writes
  the new index record. For `overwrite !== true` and a store exposing
  `remove({ threadId })`, the service best-effort removes the new checkpoint
  and journal sibling when the post-fork index write fails, then rethrows the
  original error; a throwing compensation store can still leave the orphan.
  `overwrite: true` (the prior target cannot be restored) and minimal/custom
  stores without `remove` retain the cross-store residual; ACP cleans local
  state only and host retry/cleanup is required.
- **M-14 — runtime checkpoint delegation (narrowed).** `runSession`
  delegates update-capable checkpoint writes through
  `SessionService.updateCheckpoint` (and save-only writes through
  `saveCheckpoint`) only when the service exposes `usesSessionStore({ store })`,
  confirms it owns the session's store, the session has a service id, and the
  service record's `threadId` matches `session._threadId`. Update-capable
  stores with a matching thread now advance `lastRevision`. Different-store
  services, wrong-thread `withSessionStore` overrides, missing service records
  (or a failing `get`), service spies without the predicate/method, and
  save/load-only stores keep the previous direct runtime path; path-string
  saves still leave `lastRevision` null.
- **Claim-store limits.** Claims are intended for same-host coordination;
  reclamation is bounded for more than two competing processes (N>2) by the
  claim-store stale/reclaim window, and a torn/corrupt claim may block until a
  host repairs or removes it manually. The memory claim store is single-process
  only. No generational claim-file format was added.
- **`remove()` retention is opt-in cleanup for built-in stores (narrowed).**
  `LocalFileSessionStore` and `InMemorySessionStore` implement
  optional `remove({ threadId })`, deleting the checkpoint and its journal
  sibling using the journal-sanitized path and locking both keys/files
  (file removal preflight-validates both present files and fails closed on
  invalid ids, case-collision owner mismatch, corrupt present files, or a
  journal path that is another thread's real checkpoint). `SessionService`
  defaults `cleanupCheckpointsOnRemove: false`, preserving prior retention;
  when set to `true`, `remove()` calls the store's `remove` best-effort after
  canonical index finalization (cleanup failure warns and never changes
  `{ removed: true }`; the service does not retry cleanup after the index
  record is gone). Minimal/custom `SessionStore` implementations without
  `remove`, and default callers, retain checkpoint/journal files on disk for
  host cleanup.
- **Workspace partial failure and host operations.** `bindSession` updates the
  attached SessionService before writing the registry; if the registry write
  fails after that update, the session remains updated and the caller can
  retry (the operation is idempotent). There is no session close hook, so a
  binding stays until the host calls `unbindSession`/`moveSession`. `refresh`
  is registry-only and never adopts unregistered directories or worktrees;
  `moveSession` changes bindings only — moving files/creating worktrees for a
  host move remains a host-level operation. A registry record whose store
  delete fails on removal can remain stale until a retry/refresh reconciles it.

---

## 6. Examples

The live examples under [`examples/`](../examples/) call the public REA surface
directly; no example adds an offline mode. The curriculum overview is in
[`examples/README.md`](../examples/README.md).

- **Kernel, chat adapter, trajectories and telemetry:** `03_structured_output`
  (`withRea`, `createDeliverableVerifier`, verified `done`/`completed`,
  trajectory round-trip), `05_tool_calling` (tool-round action/observation
  mapping), `06_approvals_and_safety` (safety stop plus opt-in
  `SessionService` cleanup), `07_agent_loop` (follow-up/abort/budget stop
  snapshots), `09_memory_and_todos` (durable trajectory beside memory/todos),
  `21_observability` (direct `createReaRun`, `evaluateStop`, event correlation
  and `getLastReaRun`), `22_telemetry` (safe REA OTel span-event attributes and
  redaction), `23_evals` (`runEvals({ rea })` attribution and trajectory).
- **Services and coordination:** `06` and `20_durability` (`SessionService`
  identity, checkpoint delegation, `fork`/`forkCheckpoint`, opt-in
  `cleanupCheckpointsOnRemove`), `15_delegation` (`TeamService` roster,
  reports/usage and spawn settlement), `16_plan_and_execute` (delegated
  checkpoints), `28_workspace_isolation` (`WorkspaceRegistry` records, claims,
  `withWorkspaceRegistry` session binding, refresh/recover),
  `31_orchestration` (file-backed services, REA snapshot provider and operator
  `/api/v1/rea/*` routes), `32_agent_files` (agent metadata persisted through
  `SessionService`).
- **Engine adoption:** `17_dag_workflow` (`rea` trajectory and
  `TaskState.reaRunId`), `18_state_machine` (`rea` trajectory and save/load
  provenance), `19_discussion` (`rea` trajectory plus versioned `save()`/`load()`
  provenance), `30_scheduler` (runner `reaTrajectoryStore`/
  `reaCompletionPolicy`/`sessionService`, opt-in `discussionResume` and default
  `discussion_no_resume`), `31_orchestration` (top-level orchestration forwarding
  and default `rea:`/`team:` ring prefixes).
- **Protocol adapters:** `25_mcp_server_http` (`mcp:` lifecycle through
  `flushLifecycle`/`close`), `26_a2a`/`26_a2a_server` (shared index and
  `a2a:<taskId>` settlement), `27_acp_agent` (`acp:` records, fork/delete/load/
  close, advertised opt-in `loadSession` and checkpoint delegation).
- **Agent swarm (`33_agent_swarm`):** the web-investigation chat runs and the
  `DiscussionSession` swarm operations persist trajectories in one
  `LocalFileRunTrajectoryStore`; a direct `createReaRun` publication gate
  records all six phases and all twelve canonical record types (including
  verification before approval request/resolution, and a persisted
  stop-precedence probe) and replays its persisted snapshot; `SessionService` supplies role lineage,
  leases, checkpoint delegation, fork and cleanup; `TeamService` records roster,
  assignments, decisions and reports; `WorkspaceRegistry` binds the brief
  session to a project workspace and delivers the brief plus gate receipt.

Examples keep the existing live-only bootstrap (`resolveExample()`, credentials
from `secret.env`, `wireClient`, `reportUsage`, `runMain` and per-example run-log
persistence). The compact trajectory logging helper (`logReaSnapshot`) and
event wiring (`wireReaEvents`) live in `examples/_shared/example-utils.mjs` and
are repo-internal, not SDK API. Where the implementation currently leaves
`trajectoryRef` null, or emits early/late REA telemetry outside a single span,
the examples inspect the trajectory store or the aggregate exported stream
rather than claiming a shape the runtime does not yet produce.

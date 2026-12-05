// @ts-check
import { CAPABILITY, CAPABILITY_REGISTRY, LOAD_TODOS_TOOL_NAME, MANAGE_TODOS_TOOL_NAME } from '../../core/constants/index.mjs';
import { EVENTS } from '../../core/events.mjs';
import { LoadableComponent } from '../../core/loadable.mjs';
import { sdkWarn } from '../../support/utils.mjs';
import { readStoredJson, writeJsonAtomic, quarantineFile } from '../../support/fs-store.mjs';
import { withFileLock } from '../../support/file-lock.mjs';
import { LIMITS } from '../../core/limit-config.mjs';
import { escapePromptField } from '../memory/providers.mjs';
/**
 * @typedef {Object} TodoTask
 * @property {string|number} id
 * @property {string} title
 * @property {string} status
 * @property {number} [createdAt]
 * @property {string|null} [sessionKey]
 */


const TODO_STORE_SCHEMA = {
    type: 'object',
    properties: {
        tasks: { type: 'array' }
    }
};

const TODO_STORE_VERSION = '1.0';


/** @type {WeakMap<Map<string|number, any>, {filePath: string|null, hydratedFrom: string|null, persistChain: Promise<void>}>} */
const TODO_STORE_STATE = new WeakMap();


/**
 * @param {{store: Map<string|number, any>, filePath: string|null}} arg0 -
 */
function storeState({ store, filePath }) {
    let state = TODO_STORE_STATE.get(store);
    if (!state) {
        state = { filePath: filePath || null, hydratedFrom: null, persistChain: Promise.resolve() };
        TODO_STORE_STATE.set(store, state);
    } else if (!state.filePath && filePath) {
        state.filePath = filePath;
    }
    return state;
}






/**
 * The todos capability component: task list management exposed as load/save
 * tools and rendered into the system context. Backed by a shared Map store,
 * with optional JSON file persistence.
 * @extends {LoadableComponent}
 */
export class TodoComponent extends LoadableComponent {
    /** @type {Map<string|number, TodoTask>} */
    _store;
    /** @type {'session'|'shared'} */
    #scope;
    /** @type {string|(() => string|null|undefined)|null} */
    #sessionId;

    /**
     * @param {{store?: Map<string|number, TodoTask>|Map<string, TodoTask>, filePath?: string|null, eventEmitter?: import('node:events').EventEmitter<Record<string, unknown[]>>|null, scope?: 'session'|'shared', sessionId?: string|(() => string|null|undefined)|null}} arg0
     */
        constructor({ store, filePath, eventEmitter = null, scope = 'shared', sessionId = null } = {}) {
        super({
            id: CAPABILITY.TODOS,
            loadToolName: LOAD_TODOS_TOOL_NAME,
            saveToolName: MANAGE_TODOS_TOOL_NAME,
            loadDescription: 'Retrieve current task list with statuses.',
            saveDescription: 'Manage tasks. Actions: add, list, update, complete, delete, prune (removes finished tasks older than 7 days).',
            announce: CAPABILITY_REGISTRY[CAPABILITY.TODOS]?.announce ?? null,
            loadParameters: { type: 'object', properties: { _: { type: 'string' } }, required: [] },
            saveParameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['add', 'list', 'update', 'complete', 'delete', 'prune'], description: 'Operation.' },
                    id: { type: 'string', description: 'Task id (required for update/complete/delete).' },
                    title: { type: 'string', description: 'Task title (required for add).' },
                    status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'failed'], description: 'Task status.' }
                },
                required: ['action']
            },
            eventEmitter:  (eventEmitter)
        });
        this._store = /** @type {Map<string|number, TodoTask>} */ (store || new Map());
        this._filePath = filePath || null;
        this._storeState = storeState({ store: this._store, filePath: this._filePath });
        this.#scope = scope === 'session' ? 'session' : 'shared';
        this.#sessionId = sessionId ?? null;
    }

    /**
     * Active session key when `scope === 'session'`, otherwise `null`.
     * @returns {string|null}
     */
    #resolveSessionKey() {
        if (this.#scope !== 'session') return null;
        const raw = typeof this.#sessionId === 'function' ? this.#sessionId() : this.#sessionId;
        return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
    }

    /**
     * @param {{task: TodoTask, sessionKey: string|null}} arg0
     * @returns {boolean}
     */
    #isVisible({ task, sessionKey }) {
        if (sessionKey === null) return true;
        return task.sessionKey == null || task.sessionKey === sessionKey;
    }

    /** @returns {Array<TodoTask>} */
    #visibleTasks() {
        const sessionKey = this.#resolveSessionKey();
        const all = [...this._store.values()];
        return sessionKey === null ? all : all.filter((task) => this.#isVisible({ task, sessionKey }));
    }

    
    /**
     * @param {Object} [ctx]
     * @param {boolean} [ctx.preload]
     */
        async shouldInjectStep(ctx = {}) {
        return !!ctx?.preload;
    }

    async stepBlock() {
        return this.load();
    }

    get _nextId() {
        let max = 0;
        for (const k of this._store.keys()) {
            const n = Number(k);
            if (Number.isFinite(n) && n > max) max = n;
        }
        return max + 1;
    }

    
    /**
     * Renders the active task list as a system-context block, or null when
     * the store is empty.
     * @returns {Promise<string|null>}
     */
        async load() {
        await this._hydrate();
        const all = this.#visibleTasks();
        if (all.length === 0) return null;
        const shown = all.slice(-LIMITS.todo_preload_max_tasks);
        let block = "=== Active Task List ===\n";
        for (const t of shown) {
            const icon = /** @type {Record<string, string>} */ ({ completed: '[x]', in_progress: '[/]', pending: '[ ]', failed: '[!]' })[t.status] || '[ ]';
            block += `${icon} id:${escapePromptField({ value: t.id })} - ${escapePromptField({ value: t.title })} [${escapePromptField({ value: t.status })}]\n`;
        }
        if (all.length > shown.length) {
            block += `... [${all.length - shown.length} older task(s) omitted — use the list action for the full store]\n`;
        }
        block += "========================\n";
        return block;
    }

    
    /**
     * Applies one mutating action against `this._store` and reports whether
     * disk persistence and a change event are needed.
     * @param {{action: string|undefined, id: string|number|null|undefined, title: string|undefined, status: string|undefined}} arg0 -
     * @returns {{result: Record<string, unknown>, dirty: boolean, eventPayload: Record<string, unknown>|null}}
     */
    #applyAction({ action, id, title, status }) {
        const sessionKey = this.#resolveSessionKey();
        switch (action) {
            case 'add': {
                if (!title) return { result: { success: false, error: 'title required' }, dirty: false, eventPayload: null };
                const tid = id != null ? id : this._nextId;
                if (this._store.has(tid)) return { result: { success: false, error: `task ${tid} exists` }, dirty: false, eventPayload: null };
                /** @type {TodoTask} */
                const task = {
                    id: tid,
                    title,
                    status: status || 'pending',
                    createdAt: Date.now(),
                    ...(sessionKey !== null ? { sessionKey } : {})
                };
                this._store.set(tid, task);
                return {
                    result: { success: true, message: `added task ${tid}`, task },
                    dirty: true,
                    eventPayload: { action: 'add', taskId: tid, status: task.status }
                };
            }
            case 'update': {
                if (id == null) return { result: { success: false, error: 'id required' }, dirty: false, eventPayload: null };
                const t = this._store.get(id);
                if (!t || !this.#isVisible({ task: t, sessionKey })) return { result: { success: false, error: `task ${id} not found` }, dirty: false, eventPayload: null };
                if (title !== undefined) t.title = title;
                if (status !== undefined) t.status = status;
                return {
                    result: { success: true, message: `updated task ${id}`, task: t },
                    dirty: true,
                    eventPayload: { action: 'update', taskId: id, status: t.status }
                };
            }
            case 'complete': {
                if (id == null) return { result: { success: false, error: 'id required' }, dirty: false, eventPayload: null };
                const t = this._store.get(id);
                if (!t || !this.#isVisible({ task: t, sessionKey })) return { result: { success: false, error: `task ${id} not found` }, dirty: false, eventPayload: null };
                t.status = 'completed';
                return {
                    result: { success: true, message: `completed task ${id}`, task: t },
                    dirty: true,
                    eventPayload: { action: 'complete', taskId: id, status: 'completed' }
                };
            }
            case 'delete': {
                if (id == null) return { result: { success: false, error: 'id required' }, dirty: false, eventPayload: null };
                const t = this._store.get(id);
                if (!t || !this.#isVisible({ task: t, sessionKey })) return { result: { success: false, error: `task ${id} not found` }, dirty: false, eventPayload: null };
                this._store.delete(id);
                return {
                    result: { success: true, message: `deleted task ${id}` },
                    dirty: true,
                    eventPayload: { action: 'delete', taskId: id }
                };
            }
            case 'prune': {
                const cutoff = Date.now() - LIMITS.todo_prune_max_age_ms;
                let pruned = 0;
                for (const [tid, t] of [...this._store.entries()]) {
                    if (!this.#isVisible({ task: t, sessionKey })) continue;
                    const finished = t.status === 'completed' || t.status === 'failed';
                    if (finished && typeof t.createdAt === 'number' && t.createdAt < cutoff) {
                        this._store.delete(tid);
                        pruned++;
                    }
                }
                return {
                    result: { success: true, message: `pruned ${pruned} finished task(s)`, pruned },
                    dirty: pruned > 0,
                    eventPayload: pruned > 0 ? { action: 'prune', pruned } : null
                };
            }
            default:
                return { result: { success: false, error: `unknown action '${action}'` }, dirty: false, eventPayload: null };
        }
    }

    /**
     * `{ success, ... }` envelope; errors are reported in-band, never thrown.
     * @param {{args?: {action?: string, id?: string|number, title?: string, status?: string}, options?: {runContext?: import('../../core/events.mjs').RunContext|null}}} arg0 -
     * @returns {Promise<Record<string, unknown>>}
     */
        async save({ args = {}, options = {} } = {}) {
        const rc = options?.runContext ?? null;
        const { action, id: rawId, title, status } = args;
        const id = rawId == null ? rawId
            : (String(rawId).trim() !== '' && Number.isFinite(Number(rawId)) ? Number(rawId) : rawId);
        if (action === 'list') {
            await this._hydrate();
            return { success: true, tasks: this.#visibleTasks() };
        }
        const state = this._storeState;
        const filePath = this._filePath || state.filePath;
        if (!filePath) {
            const { result, eventPayload } = this.#applyAction({ action, id, title, status });
            if (eventPayload) this._emit({ name: EVENTS.TODO.CHANGED, payload: eventPayload, runContext: rc });
            return result;
        }
        // Serialize the full read-modify-write across instances and processes
        // under the shared file lock so concurrent adds/updates never lose rows.
        const outcome = await withFileLock({
            path: filePath,
            option: 'filePath',
            fn: async () => {
                await this._hydrate({ refresh: state.hydratedFrom === filePath, locked: true });
                const applied = this.#applyAction({ action, id, title, status });
                if (applied.dirty) await this.#writeDisk({ filePath });
                return applied;
            }
        });
        if (outcome.eventPayload) this._emit({ name: EVENTS.TODO.CHANGED, payload: outcome.eventPayload, runContext: rc });
        return outcome.result;
    }

    
    /**
     * Hydrates the shared store from the shared file path, once per store+path.
     * Merges file tasks into the in-memory store (in-memory entries win) instead
     * of skipping when the store is already populated. When `refresh` is true
     * (inside a locked write), replaces the in-memory map with the current disk
     * snapshot so another writer's committed changes are not overwritten. When
     * `locked` is false and the file looks corrupt, acquires the per-file lock
     * and re-reads before quarantining.
     * @param {{refresh?: boolean, locked?: boolean}} [arg0] -
     * @returns {Promise<void>}
     */
        async _hydrate({ refresh = false, locked = false } = {}) {
        const state = this._storeState;
        const filePath = this._filePath || state.filePath;
        if (!filePath || (!refresh && state.hydratedFrom === filePath)) return;
        try {
            let read = await readStoredJson({ filePath, schema: TODO_STORE_SCHEMA, version: TODO_STORE_VERSION });
            if (read.status === 'missing') {
                state.hydratedFrom = filePath;
                return;
            }
            if (read.status === 'corrupt') {
                const quarantine = async () => {
                    const current = locked
                        ? read
                        : await readStoredJson({ filePath, schema: TODO_STORE_SCHEMA, version: TODO_STORE_VERSION });
                    if (current.status !== 'corrupt') return current;
                    const reason = current.kind === 'version'
                        ? `has unsupported version ${current.reason}`
                        : `is corrupt (${current.reason})`;
                    await quarantineFile({ filePath, reason, onQuarantine: ({ path, ok, error }) => {
                        if (ok) {
                            sdkWarn({ prefix: 'TODOS', args: [`Todo store '${filePath}' ${reason}; quarantined to '${path}' — starting empty.`] });
                        } else {
                            sdkWarn({ prefix: 'TODOS', args: [`Todo store '${filePath}' ${reason}; quarantine failed: ${error?.message} — starting empty.`] });
                        }
                    } });
                    if (refresh) this._store.clear();
                    state.hydratedFrom = filePath;
                    return null;
                };
                const recovered = locked
                    ? await quarantine()
                    : await withFileLock({ path: filePath, option: 'filePath', fn: quarantine });
                if (!recovered) return;
                if (recovered.status === 'missing') {
                    state.hydratedFrom = filePath;
                    return;
                }
                read = recovered;
            }
            if (Array.isArray(read.value?.tasks)) {
                if (refresh) {
                    this._store.clear();
                    for (const t of read.value.tasks) {
                        if (t && t.id !== undefined) this._store.set(t.id, t);
                    }
                } else {
                    for (const t of read.value.tasks) {
                        if (t && t.id !== undefined && !this._store.has(t.id)) this._store.set(t.id, t);
                    }
                }
            }
            state.hydratedFrom = filePath;
            if (!refresh) this._emit({ name: EVENTS.TODO.LOADED, payload: { filePath, taskCount: this._store.size } });
        } catch (err) {
            const e =  (err);
            sdkWarn({ prefix: 'TODOS', args: [`Todo store hydrate failed (${filePath}): ${/** @type {any} */ (e).message}`] });
        }
    }

    /**
     * Writes the current in-memory tasks to `filePath` atomically. Caller must
     * already hold the file lock on `filePath`.
     * @param {{filePath: string}} arg0 -
     * @returns {Promise<void>}
     */
    async #writeDisk({ filePath }) {
        const data = { version: TODO_STORE_VERSION, updatedAt: Date.now(), tasks: [...this._store.values()] };
        await writeJsonAtomic({ filePath, data });
    }

    
    /**
     * Persists the shared store atomically (tmp + rename) to the shared file
     * path, whichever instance registered it.
     * @returns {Promise<void>}
     */
        async _persist() {
        const state = this._storeState;
        const filePath = this._filePath || state.filePath;
        if (!filePath) return;
        const writeNow = () => withFileLock({
            path: filePath,
            option: 'filePath',
            fn: async () => {
                await this._hydrate({ locked: true });
                await this.#writeDisk({ filePath });
            }
        });
        const task = state.persistChain.then(writeNow, writeNow);
        state.persistChain = task.then(() => {}, () => {});
        return task;
    }
}

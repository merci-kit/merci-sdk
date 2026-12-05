// @ts-check
/**
 * @file Shared server-sent-event line and frame reader for OAI, Anthropic, Google, and JAI transports.
 * @version 0.22.0
 *
 * @description
 * Decodes a WHATWG `ReadableStream<Uint8Array|string>` or `AsyncIterable<Uint8Array|string>`
 * into bounded UTF-8 lines (`iterateSseLines`), blank-line-dispatched events
 * (`iterateSseEvents`), and parsed JSON payloads (`iterateSseJson`). Handles
 * `\n`, `\r\n`, and bare `\r` terminators, multi-byte UTF-8 across chunks, and
 * `sse_max_line_bytes` enforced in UTF-8 bytes.
 */

import { LIMITS } from '../../core/limit-config.mjs';
import { isAbortFailure } from './abort.mjs';
import { createStreamApiError } from './errors.mjs';

/** The end-of-stream sentinel the OAI wire puts in the last `data:` line. */
const DONE_SENTINEL = '[DONE]';

/**
 * One dispatched server-sent event: the `event:` name (or null) and the joined
 * `data:` payload.
 * @typedef {Object} SseEvent
 * @property {string|null} event
 * @property {string} data
 */

/**
 * A byte or text stream accepted by the SSE line and event readers.
 * @typedef {ReadableStream<Uint8Array|string> | AsyncIterable<Uint8Array|string>} SseStreamSource
 */

/**
 * Optional trace bag populated as bytes and trailing segments are observed.
 * @typedef {Object} SseTrace
 * @property {boolean} [sawBytes]
 * @property {string} [trailing]
 * @property {boolean} [hasTrailing]
 * @property {boolean} [hasTrailingData]
 */

/**
 * The fields accumulated for the event currently being read.
 * @typedef {Object} SseState
 * @property {string|null} event
 * @property {Array<string>} data
 * @property {number} dataLength - UTF-8 bytes across `data`, bounded by the caller.
 * @property {boolean} hasContent - Non-whitespace line seen since the last blank line.
 */

/**
 * The incremental line splitter: the text decoded but not yet dispatched and
 * the index the scan resumes at. Each byte is scanned once, never from 0 again.
 * @typedef {Object} LineScanner
 * @property {string} buffer
 * @property {number} scanned
 */

/**
 * The non-retryable failure for a frame above the `sse_max_line_bytes` cap: the
 * stream is unusable, so a retry would replay the same bytes.
 * @param {{maxBytes: number}} arg0
 * @returns {Error & {code: string, nonRetryable: boolean}}
 */
export function sseLineTooLong({ maxBytes }) {
    const error = /** @type {Error & {code: string, nonRetryable: boolean}} */ (
        new Error(`SSE line exceeds the ${maxBytes}-byte limit (sse_max_line_bytes).`)
    );
    error.code = 'SSE_LINE_TOO_LONG';
    error.nonRetryable = true;
    return error;
}

/**
 * Appends the newly decoded text and splits it into complete lines, keeping the
 * unterminated tail as the pending line. A trailing `\r` is held back because it
 * may be the first half of a `\r\n` split across chunks. Handles `\n`, `\r\n`
 * and bare `\r` terminators.
 * @param {{text: string, scanner: LineScanner}} arg0
 * @returns {Array<string>}
 */
function takeLines({ text, scanner }) {
    scanner.buffer += text;
    const buffer = scanner.buffer;
    /** @type {Array<string>} */
    const lines = [];
    let start = 0;
    let i = scanner.scanned;
    for (; i < buffer.length; i++) {
        const ch = buffer[i];
        if (ch === '\n') {
            lines.push(buffer.slice(start, i));
            start = i + 1;
            continue;
        }
        if (ch === '\r') {
            if (i + 1 >= buffer.length) break;
            lines.push(buffer.slice(start, i));
            start = buffer[i + 1] === '\n' ? i + 2 : i + 1;
            i = start - 1;
        }
    }
    scanner.buffer = buffer.slice(start);
    scanner.scanned = i - start;
    return lines;
}

/**
 * Feeds one line into the event state. Returns the event to dispatch on a
 * blank line, or null while the event is still being accumulated. When
 * `joinData` is false, a second `data:` line keeps its `data:` prefix verbatim
 * (strict GAI parity where multi-line `data:` is not joined).
 * @param {{line: string, state: SseState, joinData?: boolean}} arg0
 * @returns {SseEvent|null}
 */
function consumeLine({ line, state, joinData = true }) {
    const text = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (!text) {
        if (state.data.length === 0) {
            state.event = null;
            state.hasContent = false;
            return null;
        }
        const dispatched = { event: state.event, data: state.data.join('\n') };
        state.event = null;
        state.data = [];
        state.dataLength = 0;
        state.hasContent = false;
        return dispatched;
    }
    if (text.trim().length > 0) state.hasContent = true;
    if (text.startsWith(':')) return null;
    const colon = text.indexOf(':');
    const field = colon === -1 ? text : text.slice(0, colon);
    let value = colon === -1 ? '' : text.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') state.event = value;
    else if (field === 'data') {
        const entry = !joinData && state.data.length > 0 ? text : value;
        state.data.push(entry);
        state.dataLength += Buffer.byteLength(entry, 'utf8');
    }
    return null;
}

/**
 * Reads decoded lines from a WHATWG `ReadableStream` or an `AsyncIterable` of
 * bytes/strings. Handles `\n`, `\r\n`, and bare `\r` terminators (including
 * split `\r`/`\n` and split multi-byte UTF-8 across chunks) and enforces
 * `sse_max_line_bytes` in UTF-8 bytes. A trailing unterminated line is flushed
 * only on clean EOF when `flushTrailing` is true; otherwise it is recorded on
 * `trace.trailing`. Cancelling or throwing releases/cancels the reader and runs
 * `cleanup`.
 * @param {{stream: SseStreamSource, cleanup?: () => void, trace?: SseTrace|null, flushTrailing?: boolean}} arg0
 * @returns {AsyncGenerator<string, void, unknown>}
 */
export async function* iterateSseLines({ stream, cleanup, trace = null, flushTrailing = true }) {
    const decoder = new TextDecoder();
    const maxBytes = LIMITS.sse_max_line_bytes;
    /** @type {LineScanner} */
    const scanner = { buffer: '', scanned: 0 };
    let usedDecoder = false;
    let finished = false;
    /** @type {ReadableStreamDefaultReader<Uint8Array|string>|null} */
    const reader = typeof (/** @type {ReadableStream<Uint8Array|string>} */ (stream)).getReader === 'function'
        ? /** @type {ReadableStream<Uint8Array|string>} */ (stream).getReader()
        : null;
    /** @type {AsyncIterator<Uint8Array|string>|null} */
    const iter = reader ? null : /** @type {AsyncIterable<Uint8Array|string>} */ (stream)[Symbol.asyncIterator]();

    try {
        while (!finished) {
            const { value, done } = reader
                ? await reader.read()
                : await /** @type {AsyncIterator<Uint8Array|string>} */ (iter).next();
            if (done) finished = true;
            /** @type {string} */
            let text;
            if (done) {
                text = usedDecoder ? decoder.decode() : '';
            } else if (typeof value === 'string') {
                text = value;
            } else if (value) {
                usedDecoder = true;
                text = decoder.decode(value, { stream: true });
            } else {
                text = '';
            }
            if (trace && text.length > 0) trace.sawBytes = true;
            const lines = takeLines({ text, scanner });
            if (Buffer.byteLength(scanner.buffer, 'utf8') - (scanner.buffer.endsWith('\r') ? 1 : 0) > maxBytes) throw sseLineTooLong({ maxBytes });
            for (const line of lines) {
                if (Buffer.byteLength(line, 'utf8') > maxBytes) throw sseLineTooLong({ maxBytes });
                yield line;
            }
        }
        // A trailing `\r` was held back only because `\n` might follow in the next
        // chunk; at clean EOF it is a completed bare-CR line, not an unterminated tail.
        if (scanner.buffer.endsWith('\r')) {
            const line = scanner.buffer.slice(0, -1);
            scanner.buffer = '';
            if (Buffer.byteLength(line, 'utf8') > maxBytes) throw sseLineTooLong({ maxBytes });
            yield line;
        } else if (scanner.buffer) {
            if (flushTrailing) {
                const line = scanner.buffer;
                scanner.buffer = '';
                if (Buffer.byteLength(line, 'utf8') > maxBytes) throw sseLineTooLong({ maxBytes });
                yield line;
            } else if (trace) {
                trace.trailing = scanner.buffer;
            }
        }
    } finally {
        if (reader) {
            if (!finished) {
                try { await reader.cancel(); } catch { /* the body is already gone */ }
            }
            try { reader.releaseLock(); } catch { /* a pending read still owns the lock */ }
        } else if (iter && !finished) {
            try { await iter.return?.(); } catch { /* the source is already gone */ }
        }
        cleanup?.();
    }
}

/**
 * Reads server-sent events from a response body. The trailing event is flushed
 * once at EOF when `flushTrailing` is true (default); when false, unterminated
 * trailing state is reported on `trace`. Cancelling the iterator cancels the
 * body. A line or event payload above `sse_max_line_bytes` stops the read with
 * a non-retryable `SSE_LINE_TOO_LONG` error. `cleanup` (the transport's signal
 * release) runs once the body is done, cancelled or failed.
 * @param {{stream: SseStreamSource, cleanup?: () => void, trace?: SseTrace|null, flushTrailing?: boolean, joinData?: boolean}} arg0
 * @returns {AsyncGenerator<SseEvent, void, unknown>}
 */
export async function* iterateSseEvents({ stream, cleanup, trace = null, flushTrailing = true, joinData = true }) {
    const maxBytes = LIMITS.sse_max_line_bytes;
    /** @type {SseState} */
    const state = { event: null, data: [], dataLength: 0, hasContent: false };
    for await (const line of iterateSseLines({ stream, cleanup, trace, flushTrailing })) {
        const event = consumeLine({ line, state, joinData });
        if (state.dataLength > maxBytes) throw sseLineTooLong({ maxBytes });
        if (event) yield event;
    }
    if (flushTrailing) {
        const pending = consumeLine({ line: '', state, joinData });
        if (pending) yield pending;
    } else if (trace) {
        const tailTrimmed = (trace.trailing ?? '').trim();
        trace.hasTrailing = state.hasContent || tailTrimmed.length > 0;
        trace.hasTrailingData = state.data.length > 0 || /^\s*data:/.test(tailTrimmed);
    }
}

/**
 * The terminal facts a consumer cannot infer from the events: the stream ended
 * with the `[DONE]` sentinel instead of a clean EOF (a proxy closing the body),
 * and whether the caller's abort ended it.
 * @typedef {{sawDone: boolean, sawAbort?: boolean, sawBytes?: boolean}} SseJsonState
 */

/**
 * Reads server-sent events and yields their parsed JSON payloads. Stops at
 * `doneSentinel` (`[DONE]` by default; `null` disables it, so every frame is
 * parsed and a clean EOF ends the stream), raises error chunks as API errors
 * carrying the response `headers`, and ends cleanly (without throwing) once the
 * caller's abort surfaced. `isErrorPayload` replaces the default
 * `event: error`/parsed-`.error` test; `toError` builds the thrown error from the
 * payload and headers (default {@link createStreamApiError}). The optional
 * `state` records that the sentinel was actually consumed (`sawDone` stays
 * false when the sentinel is disabled).
 * @param {{stream: ReadableStream<Uint8Array>, signal?: AbortSignal, headers?: Headers, cleanup?: () => void, state?: SseJsonState, doneSentinel?: string|null, isErrorPayload?: (parsed: object) => boolean, toError?: (payload: unknown, headers?: Headers) => Error}} arg0
 * @returns {AsyncGenerator<object, void, unknown>}
 */
export async function* iterateSseJson({ stream, signal, headers, cleanup, state, doneSentinel = DONE_SENTINEL, isErrorPayload, toError }) {
    try {
        for await (const sse of iterateSseEvents({ stream, trace: state })) {
            if (signal?.aborted) {
                if (state) state.sawAbort = true;
                return;
            }
            if (doneSentinel !== null && sse.data === doneSentinel) {
                if (state) state.sawDone = true;
                return;
            }
            /** @type {any} */
            let parsed;
            try {
                parsed = JSON.parse(sse.data);
            } catch {
                throw new SyntaxError('Error reading response: malformed server-sent event JSON.');
            }
            const isError = isErrorPayload
                ? isErrorPayload(parsed)
                : sse.event === 'error' || (parsed && typeof parsed === 'object' && parsed.error);
            if (isError) {
                const payload = parsed && typeof parsed === 'object' ? (parsed.error ?? parsed) : parsed;
                throw toError ? toError(payload, headers) : createStreamApiError({ error: payload, headers });
            }
            yield parsed;
        }
    } catch (error) {
        if (isAbortFailure({ error, signal })) {
            if (state) state.sawAbort = true;
            return;
        }
        throw error;
    } finally {
        cleanup?.();
    }
}

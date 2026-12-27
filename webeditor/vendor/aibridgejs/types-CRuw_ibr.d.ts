/** Custom adapters can report `"unknown"` when no built-in label fits. */
type BridgePlatform = "iframe" | "flutter" | "mock" | "unknown";
/** `call()` generates an `id` and posts the request once ready. Use a non-empty method name. */
type RequestEnvelope = {
    kind: "request";
    id: string;
    method: string;
    payload?: unknown;
    timestamp: number;
};
/**
 * The host repeats the request's `id` and sets `ok` to true with a result in `payload`,
 * or false with the failure in `error`. The bridge ignores late or unmatched replies.
 */
type ResponseEnvelope = {
    kind: "response";
    id: string;
    ok: boolean;
    payload?: unknown;
    error?: {
        code: string;
        message: string;
        detail?: unknown;
    };
    timestamp: number;
};
/**
 * Either side can send an event without expecting a reply. `emit()` creates outbound events
 * and the bridge forwards inbound payloads to matching `on()` listeners.
 */
type EventEnvelope = {
    kind: "event";
    event: string;
    payload?: unknown;
    timestamp: number;
};
/**
 * Wire format for JSON-safe messages. The bridge stamps outgoing messages with Unix time in
 * milliseconds and requires a finite timestamp and non-empty names and IDs on receipt.
 * It ignores inbound requests and leaves payload validation to the caller.
 */
type BridgeEnvelope = RequestEnvelope | ResponseEnvelope | EventEnvelope;
/**
 * Receives only the unchecked payload, or `undefined` if omitted. The bridge swallows
 * synchronous exceptions and does not await returned promises.
 */
type BridgeListener<T = unknown> = (payload: T) => void;
/**
 * The iframe adapter passes the sender's origin and source to subscribers after filtering.
 * The mock and Flutter adapters omit this argument.
 */
type SubscribeMeta = {
    origin?: string;
    source?: unknown;
};
/**
 * Transport used by one bridge. The bridge subscribes immediately and waits for readiness
 * before posting outbound messages.
 */
interface BridgeAdapter {
    /** Returned directly by `bridge.platform()` without waiting for readiness. */
    readonly platform: BridgePlatform;
    /**
     * Resolve once the transport can carry messages.
     *
     * Each readiness round has its own signal. While the round is pending,
     * `reset()` aborts it with `BridgeResetError` and `dispose()` aborts it
     * with `BridgeDisposedError`. Release readiness listeners on settlement or abort.
     */
    ready(signal?: AbortSignal): Promise<void>;
    /**
     * Resolves when the transport finishes sending. A request still needs a matching response
     * via `subscribe()`, which may arrive before this promise settles.
     */
    post(message: BridgeEnvelope): Promise<void>;
    /**
     * Delivers whole envelopes and optional sender metadata. Returns an idempotent unsubscribe
     * function that also runs on abort. Built-in adapters skip registration after disposal or
     * if the signal has already aborted.
     */
    subscribe(listener: (message: BridgeEnvelope, meta?: SubscribeMeta) => void, options?: {
        signal?: AbortSignal;
    }): () => void;
    /**
     * Releases subscribers and host listeners. Subsequent `ready()` and `post()` calls on
     * built-in adapters reject with `BridgeDisposedError`.
     */
    dispose(): void;
}
/** Aborting rejects one call with the signal's reason and cannot recall a posted request. */
interface CallOptions {
    /**
     * Per-call deadline in ms, defaulting to the bridge's `timeoutMs` (10 s).
     *
     * `timeoutMs` is measured from `call()` entry and covers the readiness wait,
     * `adapter.post()` and the response wait. Once elapsed the call rejects with
     * `BridgeTimeoutError`. `<= 0` or `Infinity` arms no timer (pair it with
     * `signal`); `NaN` falls back to the default; values above 2,147,483,647
     * are clamped to it.
     */
    timeoutMs?: number;
    /** Abort a single call (its readiness wait, post or response wait). */
    signal?: AbortSignal;
}
/** Limits one event send. The bridge's default call timeout does not apply. */
interface EmitOptions {
    /**
     * Per-call deadline for the readiness wait + adapter `post()`, in ms,
     * measured from `emit()` entry.
     *
     * A positive finite value arms a timer (at most 2,147,483,647 ms) that
     * rejects the emit with `BridgeTimeoutError`. An omitted deadline, `NaN`,
     * a non-positive value or `Infinity` leaves it untimed. The caller's
     * `signal`, `reset()` and `dispose()` can still cancel an untimed emit.
     */
    timeoutMs?: number;
    /**
     * Abort a single in-flight `emit()` (its readiness wait or `post()`) without
     * resetting / disposing the whole bridge. Rejects with the signal's reason.
     */
    signal?: AbortSignal;
}
/** Controls one registration, even when several share the same callback. */
interface OnOptions {
    /** Aborting removes the listener. An already aborted signal prevents registration. */
    signal?: AbortSignal;
    /** Defaults to false. When true, removes the listener before invoking it to prevent re-entry. */
    once?: boolean;
}
/** Applies to one waiter without changing the shared readiness round. */
interface ReadyOptions {
    /** Aborting rejects this wait with the signal's reason, leaving other waiters unaffected. */
    signal?: AbortSignal;
}
/**
 * Calls and events queued before readiness post in invocation order. Both propagate adapter
 * failures and abort reasons, and reject with `BridgeTimeoutError` on expiry, `BridgeResetError`
 * on reset or `BridgeDisposedError` on disposal. The first outcome wins.
 */
interface Bridge {
    /**
     * Resolves without a value when the adapter is ready and caches success or failure until
     * reset. A pending wait rejects with `BridgeResetError` on reset or `BridgeDisposedError`
     * on disposal. Calling after disposal throws `BridgeDisposedError` synchronously.
     */
    ready(options?: ReadyOptions): Promise<void>;
    /**
     * After readiness, posts a request and resolves with the matching reply's unchecked
     * `payload`, or `undefined` if absent. A failed reply rejects with `BridgeRemoteError`.
     * Calls after disposal reject with `BridgeDisposedError`.
     */
    call<T = unknown>(method: string, payload?: unknown, options?: CallOptions): Promise<T>;
    /**
     * Waits for readiness and `post()`, then resolves without a value or acknowledgement.
     * There is no default deadline. Calls after disposal reject with `BridgeDisposedError`.
     */
    emit(event: string, payload?: unknown, options?: EmitOptions): Promise<void>;
    /**
     * Returns an idempotent unsubscribe function. Dispatch passes the unchecked payload
     * synchronously in depth-first order, skips removed listeners and swallows listener throws.
     * Throws `BridgeError` for a non-function listener or `BridgeDisposedError` after disposal.
     */
    on<T = unknown>(event: string, listener: BridgeListener<T>, options?: OnOptions): () => void;
    /** Returns the adapter's label immediately. Throws `BridgeDisposedError` after disposal. */
    platform(): BridgePlatform;
    /**
     * Reject pending `call()`s and in-flight `emit()`s with `BridgeResetError`,
     * cancel the current readiness round, and forget cached readiness so the
     * next `ready()`/`call()`/`emit()` re-awaits `adapter.ready()`. Registered
     * `on()` listeners and the adapter subscription are untouched; only
     * `dispose()` removes them.
     */
    reset(): void;
    /** Permanent, idempotent teardown: rejects in-flight work with `BridgeDisposedError` and removes every listener. */
    dispose(): void;
}
/** Settings read once when the bridge is created. */
interface BridgeOptions {
    /** The bridge subscribes on creation and disposes the adapter on teardown. */
    adapter: BridgeAdapter;
    /**
     * Default call deadline in milliseconds, 10,000 if omitted or `NaN`. Non-positive values
     * and `Infinity` disable it. Larger finite delays are capped at 2,147,483,647 ms.
     */
    timeoutMs?: number;
}

export type { BridgeAdapter as B, CallOptions as C, EmitOptions as E, OnOptions as O, ReadyOptions as R, SubscribeMeta as S, BridgeEnvelope as a, BridgeOptions as b, Bridge as c, BridgeListener as d, BridgePlatform as e, EventEnvelope as f, RequestEnvelope as g, ResponseEnvelope as h };

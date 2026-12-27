import { b as BridgeOptions, c as Bridge } from './types-CRuw_ibr.js';
export { B as BridgeAdapter, a as BridgeEnvelope, d as BridgeListener, e as BridgePlatform, C as CallOptions, E as EmitOptions, f as EventEnvelope, O as OnOptions, R as ReadyOptions, g as RequestEnvelope, h as ResponseEnvelope, S as SubscribeMeta } from './types-CRuw_ibr.js';

/**
 * Returns a bridge subscribed to the adapter. The first `ready()`, `call()` or `emit()`
 * starts the readiness check. Throws `BridgeError` for missing or non-object options or
 * an adapter lacking `ready`, `post`, `subscribe` or `dispose` methods.
 */
declare function createBridge(options: BridgeOptions): Bridge;

/** Base class for bridge failures. Argument checks use the prefix `aibridgejs: `. */
declare class BridgeError extends Error {
    constructor(message: string);
}
/** Permanent teardown rejects pending work and prevents further use of the bridge. */
declare class BridgeDisposedError extends BridgeError {
    constructor(message?: string);
}
/** Reset interrupted a pending wait or send. The next operation can start a new readiness round. */
declare class BridgeResetError extends BridgeError {
    constructor(message?: string);
}
/** A call or emit exceeded its deadline, possibly while still waiting for readiness. */
declare class BridgeTimeoutError extends BridgeError {
    constructor(message?: string);
}
/**
 * A matching response reported failure or the bridge could not read its result. The host's
 * `error.code`, `error.message` and `error.detail` become `code`, `message` and `detail`.
 * Missing or non-string codes and messages default to `"REMOTE_ERROR"` and `"Remote error"`.
 */
declare class BridgeRemoteError extends BridgeError {
    readonly code: string;
    readonly detail: unknown;
    constructor(message: string, code: string, detail?: unknown);
}

export { Bridge, BridgeDisposedError, BridgeError, BridgeOptions, BridgeRemoteError, BridgeResetError, BridgeTimeoutError, createBridge };

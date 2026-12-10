import { b as BridgeOptions, c as Bridge } from './types-C6rhopYw.js';
export { B as BridgeAdapter, a as BridgeEnvelope, d as BridgeListener, e as BridgePlatform, C as CallOptions, E as EmitOptions, f as EventEnvelope, O as OnOptions, R as ReadyOptions, g as RequestEnvelope, h as ResponseEnvelope, S as SubscribeMeta } from './types-C6rhopYw.js';

declare function createBridge(options: BridgeOptions): Bridge;

declare class BridgeError extends Error {
    constructor(message: string);
}
declare class BridgeDisposedError extends BridgeError {
    constructor(message?: string);
}
declare class BridgeResetError extends BridgeError {
    constructor(message?: string);
}
declare class BridgeTimeoutError extends BridgeError {
    constructor(message?: string);
}
declare class BridgeRemoteError extends BridgeError {
    readonly code: string;
    readonly detail: unknown;
    constructor(message: string, code: string, detail?: unknown);
}

export { Bridge, BridgeDisposedError, BridgeError, BridgeOptions, BridgeRemoteError, BridgeResetError, BridgeTimeoutError, createBridge };
